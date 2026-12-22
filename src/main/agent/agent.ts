import { delegationModels, sameProviderSettings } from '@shared/delegation'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { anthropicOptions } from '../providers/anthropic'
export { sdkStreamer } from '../providers/anthropic'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateCost, findModel, hasPrice, modelMajor, modelProvider, modelEfforts, ZERO_USAGE, addUsage, type Effort, type TokenUsage } from '@shared/models'
import type {
  AgentEvent,
  ApiBlock,
  ApiMessage,
  ApprovalDecision,
  ApprovalRequest,
  MessageUsageRecord,
  PendingQuestion,
  QuestionAnswer,
  QuestionItem,
  RunEndStatus,
  Session,
  ToolMeta
} from '@shared/types'
import type { SettingsStore } from '../store/settings'
import type { SessionStore } from '../store/sessions'
import type { Ledger } from '../store/ledger'
import type { SubagentStore } from '../store/subagents'
import { systemPrompt } from './prompt'
import {
  apiToolDefs,
  approvalPolicy,
  buildToolSet,
  executeTool,
  toolByName,
  type AgentIdentity,
  type AnyTool,
  type ApprovalAsk,
  type ToolContext,
  type ToolEnv,
  type ToolOutput
} from './tools'
import { RateGate, WriteCoordinator } from './coord'
import { NO_HOOKS, type HookRunner, type McpToolProvider, type PluginRuntime } from './runtime'
import { SubagentManager } from './subagents'
import { JobManager } from './jobs'
import { formatAnswers, validateAnswers } from './questions'
import { LimitError, describeApiError, isAbort } from './errors'

export type ProviderMessage = Anthropic.Beta.BetaMessage & { native?: import('@shared/types').NativeTurn; normalizedUsage?: TokenUsage }
type BetaMessage = ProviderMessage
type BetaParams = Anthropic.Beta.MessageCreateParamsNonStreaming

/** Shared block-stream contract. Its legacy Messages-shaped blocks keep saved chats compatible;
 * provider adapters alone serialize requests and native continuation data onto their API. */
export interface MessageStreamer {
  stream(
    params: BetaParams,
    signal: AbortSignal,
    onEvent: (ev: Anthropic.Beta.BetaRawMessageStreamEvent) => void
  ): Promise<BetaMessage>
}

export interface AgentDeps {
  settings: SettingsStore
  sessions: SessionStore
  ledger: Ledger
  subagentStore: SubagentStore
  /** Returns null when the profile (null = default) has no usable API key. */
  streamer(profileId: string | null): MessageStreamer | null
  emit(sessionId: string, ev: AgentEvent): void
  platform?: string
  /** where subagent worktrees are created (default: the OS temp dir) */
  worktreeRoot?: string
  mcp?: McpToolProvider
  plugins?: PluginRuntime
  /** model ids the profile's key can use (cached, fetched on demand); null when unknown */
  profileModels?(profileId: string | null): string[] | null | Promise<string[] | null>
  /** an ask_user_question card is waiting: notify paired phones */
  onQuestion?(q: PendingQuestion): void
  /** where background job records and output logs live (default: a fresh temp folder) */
  jobsDir?: string
  /** live credentials redacted from command output (API keys, OAuth / MCP tokens) */
  secrets?(): readonly string[]
}

interface ActiveRun {
  abort: AbortController
  /** resolves when the run has fully ended (history saved, run_end emitted) */
  done: Promise<void>
  finish: () => void
}

interface PendingApproval {
  request: ApprovalRequest
  resolve: (ok: boolean) => void
  onAlways: () => void
}

export { LimitError, describeApiError, isAbort }

export function toTokenUsage(u: Anthropic.Beta.BetaUsage | undefined): TokenUsage {
  if (!u) return { ...ZERO_USAGE }
  const cc = u.cache_creation
  const w5 = cc?.ephemeral_5m_input_tokens ?? null
  const w1 = cc?.ephemeral_1h_input_tokens ?? null
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite5m: w5 ?? (w1 === null ? (u.cache_creation_input_tokens ?? 0) : 0),
    cacheWrite1h: w1 ?? 0
  }
}

/** Conservative pre-request estimate so concurrent agents see each other's in-flight spend. */
function estimateRequestCost(model: string, system: string, messages: ApiMessage[]): number {
  let chars = system.length
  for (const m of messages) chars += typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length
  return estimateCost(model, { input: Math.ceil(chars / 4), output: 4000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }) ?? 0
}

/** Extra back-off rounds (on top of the SDK's retries) for 429 / 529 before a run fails. */
const RATE_RETRIES = 4

function isRateLimited(err: unknown): boolean {
  if (err instanceof OpenAI.APIError) return err.status === 429 && err.code !== 'insufficient_quota' || err.status === 503
  return err instanceof Anthropic.RateLimitError || (err instanceof Anthropic.APIError && err.status === 529)
}

/** Honour retry-after (seconds or HTTP date), else exponential back-off; bounded to 2s..120s. */
export function retryAfterMs(err: unknown, round: number): number {
  const h = (err instanceof Anthropic.APIError || err instanceof OpenAI.APIError) ? err.headers : undefined
  const raw = h?.get?.('retry-after') ?? null
  let ms = NaN
  if (raw) {
    const secs = Number(raw)
    ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(raw) - Date.now()
  }
  if (!Number.isFinite(ms) || ms <= 0) ms = 5000 * 2 ** (round - 1)
  return Math.min(120_000, Math.max(2000, ms))
}

/** Text blocks marking a system-generated user turn (subagent results etc.). */
export const NOTIFICATION_TAGS = ['<subagent-result', '<forge-notification>', '<background-job']

export interface LoopOptions {
  sessionId: string
  agent: AgentIdentity
  profileId: string | null
  model: string
  effort: Effort
  messages: ApiMessage[]
  /** recomputed before every request (MCP servers can come and go) */
  tools(): AnyTool[]
  toolEnv(): ToolEnv
  system: string
  /** folder the agent's tools work in (a worktree for worktree subagents) */
  projectDir: string | null
  /** the session's project folder, for plugin/hook scope (default: projectDir) */
  scopeDir?: string | null
  signal: AbortSignal
  maxSteps: number
  streamer: MessageStreamer
  emit(ev: AgentEvent): void
  /** persist appended messages */
  onAppend(msgs: ApiMessage[], usage?: MessageUsageRecord): Promise<void>
  onToolMeta(id: string, meta: ToolMeta): Promise<void>
  onUsage?(u: TokenUsage, cost: number | null, model: string, step: number): Promise<void>
  onToolStart?(name: string, input: Record<string, unknown>): void
  requestApproval(toolUseId: string, tool: AnyTool, input: Record<string, unknown>, ask: ApprovalAsk): Promise<boolean>
  /** tool-context extras for this agent (subagent api, write coordination...) */
  toolContext(toolUseId: string): Partial<ToolContext>
  /** completed background subagent reports and command jobs, as notification blocks */
  drainInbox(): ApiBlock[] | Promise<ApiBlock[]>
  /** subagents: before finishing, wait for running background children; returns their reports */
  awaitChildren?(): Promise<ApiBlock[] | null>
  stopEvent: 'Stop' | 'SubagentStop'
}

export interface LoopResult {
  status: RunEndStatus
  error?: string
  usage: TokenUsage
  cost: number | null
  steps: number
  finalText: string
}

export class Agent {
  private runs = new Map<string, ActiveRun>()
  private approvals = new Map<string, PendingApproval>()
  private alwaysAllow = new Map<string, Set<string>>()
  private questions = new Map<string, { q: PendingQuestion; resolve: (r: { status: 'answered' | 'cancelled'; answers?: QuestionAnswer[]; by?: 'desktop' | 'phone'; stopped?: boolean }) => void }>()
  /** pending questions persisted by a previous app session (answering resumes the run) */
  private orphanQuestions = new Map<string, PendingQuestion>()
  readonly platform: string
  readonly coord = new WriteCoordinator()
  /** shared per-profile API back-off (rate limits / overload) */
  readonly rateGate = new RateGate()
  readonly subagents: SubagentManager
  readonly jobs: JobManager
  readonly worktreeRoot: string
  /** sessions the user stopped: background results then wait for the next message instead of auto-continuing */
  private userStopped = new Set<string>()

  constructor(readonly deps: AgentDeps) {
    this.platform = deps.platform ?? process.platform
    this.worktreeRoot = deps.worktreeRoot ?? join(tmpdir(), 'forge-worktrees')
    this.subagents = new SubagentManager(this)
    this.jobs = new JobManager({
      dataDir: deps.jobsDir ?? mkdtempSync(join(tmpdir(), 'forge-jobs-')),
      settings: () => this.deps.settings.get().jobs,
      emit: (sid, ev) => this.deps.emit(sid, ev),
      secrets: () => this.deps.secrets?.() ?? [],
      onPending: (sid, key, quiet) => {
        if (key.startsWith('main:')) {
          if (!quiet) this.deliverIdle(sid)
        } else this.subagents.notify(key)
      },
      isLiveAgent: (id) => this.subagents.isLive(id),
      isWithin: (agentId, ancestorId) => this.subagents.isWithin(agentId, ancestorId)
    })
  }

  get hooks(): HookRunner {
    return this.deps.plugins?.hooks ?? NO_HOOKS
  }

  /** Startup recovery: interrupted subagents and questions that were waiting when Forge closed. */
  async init(): Promise<void> {
    const fixed = await this.deps.subagentStore.recoverInterrupted()
    for (const r of fixed) this.subagents.emitUpdate(r)
    // undelivered background reports wait for the main agent's next message (no surprise runs at launch)
    for (const sid of await this.subagents.recoverInbox()) {
      const ev: AgentEvent = { type: 'notice', level: 'info', message: 'Background subagent results from before Forge restarted are waiting. They will be handed to the agent with your next message (or press Continue).' }
      this.startupNotices.push({ sessionId: sid, ev })
      this.deps.emit(sid, ev)
    }
    for (const j of await this.jobs.load()) this.deps.emit(j.sessionId, { type: 'job_update', job: j })
    for (const s of await this.deps.sessions.list()) {
      const full = await this.deps.sessions.get(s.id).catch(() => null)
      const q = full?.pendingQuestion
      if (q && q.status === 'pending') this.orphanQuestions.set(q.id, q)
    }
  }

  /** notices produced at startup (before any window could receive them), handed out once */
  private startupNotices: { sessionId: string; ev: AgentEvent }[] = []

  takeStartupNotices(): { sessionId: string; ev: AgentEvent }[] {
    return this.startupNotices.splice(0)
  }

  isRunning(sessionId: string): boolean {
    return this.runs.has(sessionId)
  }

  /** main run or any active subagent */
  isBusy(sessionId: string): boolean {
    return this.runs.has(sessionId) || this.subagents.hasActive(sessionId)
  }

  runningSessionIds(): string[] {
    return [...this.runs.keys()]
  }

  pendingApprovals(): ApprovalRequest[] {
    return [...this.approvals.values()].map((a) => a.request)
  }

  pendingQuestions(): PendingQuestion[] {
    return [...[...this.questions.values()].map((x) => x.q), ...this.orphanQuestions.values()]
  }

  async send(sessionId: string, text: string): Promise<void> {
    const trimmed = text.trim()
    if (!trimmed) return
    this.userStopped.delete(sessionId)
    await this.start(sessionId, async (s) => {
      if (s.messages.length === 0 || s.title === 'New session') {
        s.title = trimmed.replace(/\s+/g, ' ').slice(0, 60) || 'New session'
      }
      const signal = new AbortController().signal
      const context: string[] = []
      if (s.messages.length === 0) {
        const start = await this.hooks.run('SessionStart', { sessionId, projectDir: s.projectDir, agentId: null }, signal)
        for (const n of start.notices) this.deps.emit(sessionId, { type: 'notice', level: 'info', message: n })
        context.push(...start.context)
      }
      const prompt = await this.hooks.run('UserPromptSubmit', { sessionId, projectDir: s.projectDir, agentId: null, prompt: trimmed }, signal)
      for (const n of prompt.notices) this.deps.emit(sessionId, { type: 'notice', level: 'info', message: n })
      if (prompt.block) throw new Error(`A plugin hook blocked this message: ${prompt.block}`)
      context.push(...prompt.context)
      const expanded = await this.deps.plugins?.expandCommand(trimmed, s.projectDir)
      const content: ApiBlock[] = expanded ? expanded.blocks : [{ type: 'text', text: trimmed }]
      for (const c of context) content.push({ type: 'text', text: `<forge-notification>\nContext from a plugin hook:\n${c}\n</forge-notification>` })
      content.push(...(await this.drainMain(sessionId)))
      return [{ role: 'user', content }]
    })
  }

  /** Background results for the main agent: finished subagents and command jobs (each once). */
  private async drainMain(sessionId: string): Promise<ApiBlock[]> {
    const key = this.subagents.mainKey(sessionId)
    return [...this.subagents.drainInbox(key), ...(await this.jobs.drainInbox(key))]
  }

  /** Resume after a stop, max_tokens, limit or error. */
  async continueRun(sessionId: string): Promise<void> {
    this.userStopped.delete(sessionId)
    await this.start(sessionId, async (s) => {
      const inbox = await this.drainMain(sessionId)
      const last = s.messages[s.messages.length - 1]
      if (inbox.length) return [{ role: 'user', content: inbox }]
      // If the last turn is ours (tool results / a user message), just re-run the request.
      if (!last || last.role === 'user') return []
      return [{ role: 'user', content: [{ type: 'text', text: 'Continue from where you left off.' }] }]
    })
  }

  /**
   * A background subagent or command job of the main agent finished. While a run is active the
   * result is delivered at its next loop boundary; when the main agent is idle it is started
   * automatically to handle it (unless the user stopped the session or turned that off).
   */
  deliverIdle(sessionId: string): void {
    if (this.runs.has(sessionId)) return // delivered at the next loop boundary
    if (this.subagents.shuttingDown || this.jobs.shuttingDown) return
    const settings = this.deps.settings.get()
    const key = this.subagents.mainKey(sessionId)
    const subs = this.subagents.inboxSize(key)
    const jobs = this.jobs.pendingCount(key, true)
    if (!subs && !jobs) return
    // after Stop, results wait for the next message (no surprise runs)
    if (this.userStopped.has(sessionId)) return
    // a question from before a restart is still open: starting a run would cancel it; the result
    // is handed over when the question is answered (that resumes the run)
    if ([...this.orphanQuestions.values()].some((q) => q.sessionId === sessionId)) return
    const auto = (subs > 0 && settings.subagents.autoContinue) || (jobs > 0 && settings.jobs.autoContinue)
    if (!auto) {
      this.deps.emit(sessionId, { type: 'notice', level: 'info', message: `A background ${subs ? 'subagent' : 'command'} finished. Its result will be handed to the agent with your next message (or press Continue).` })
      return
    }
    void this.start(sessionId, async () => {
      const blocks = await this.drainMain(sessionId)
      return blocks.length ? [{ role: 'user', content: blocks }] : null
    }).catch((err) => this.deps.emit(sessionId, { type: 'notice', level: 'warn', message: `Could not hand a background result to the agent: ${(err as Error).message}` }))
  }

  /** Stop the main run and every subagent of the session (and, per policy, their background jobs). */
  stop(sessionId: string): void {
    this.userStopped.add(sessionId)
    const run = this.runs.get(sessionId)
    run?.abort.abort()
    this.subagents.cancelSession(sessionId)
    void this.jobs.stopForSession(sessionId)
    for (const [id, a] of [...this.approvals]) {
      if (a.request.sessionId !== sessionId) continue
      this.approvals.delete(id)
      a.resolve(false)
    }
    for (const [id, x] of [...this.questions]) {
      if (x.q.sessionId !== sessionId) continue
      this.questions.delete(id)
      x.resolve({ status: 'cancelled', stopped: true })
    }
  }

  /**
   * The session is being deleted: stop everything, wait until its run has fully unwound (so
   * nothing saves the session afterwards) and forget its per-session state.
   */
  async deleteSession(sessionId: string): Promise<void> {
    this.stop(sessionId)
    await this.runs.get(sessionId)?.done
    this.alwaysAllow.delete(sessionId)
    // userStopped stays set: a deferred background delivery must never start a run on a deleted session
    for (const [id, q] of [...this.orphanQuestions]) if (q.sessionId === sessionId) this.orphanQuestions.delete(id)
    await this.subagents.deleteSession(sessionId)
    await this.jobs.deleteSession(sessionId)
  }

  /** App shutdown: abort everything (child processes are killed through the abort signals). */
  shutdown(): void {
    this.subagents.shuttingDown = true
    // managed processes are killed (synchronously) and recorded as interrupted
    this.jobs.shutdown()
    for (const id of [...this.runs.keys()]) this.stop(id)
    this.subagents.cancelAll()
  }

  respondApproval(requestId: string, decision: ApprovalDecision): void {
    const a = this.approvals.get(requestId)
    if (!a) return
    this.approvals.delete(requestId)
    if (decision === 'always') a.onAlways()
    a.resolve(decision !== 'deny')
  }

  // ------------------------------------------------------------ questions

  private async ask(sessionId: string, toolUseId: string, items: QuestionItem[], signal: AbortSignal): Promise<ToolOutput> {
    const session = await this.deps.sessions.get(sessionId)
    if (!session) return { content: 'Session not found.', isError: true }
    const q: PendingQuestion = { id: randomUUID(), sessionId, toolUseId, questions: items, createdAt: Date.now(), status: 'pending' }
    session.pendingQuestion = q
    await this.deps.sessions.save(session)
    const result = await new Promise<{ status: 'answered' | 'cancelled'; answers?: QuestionAnswer[]; by?: 'desktop' | 'phone'; stopped?: boolean }>((resolve) => {
      const onAbort = (): void => {
        if (this.questions.delete(q.id)) resolve({ status: 'cancelled', stopped: true })
      }
      this.questions.set(q.id, {
        q,
        resolve: (r) => {
          signal.removeEventListener('abort', onAbort)
          resolve(r)
        }
      })
      signal.addEventListener('abort', onAbort, { once: true })
      // Stop may have landed while the question was being saved
      if (signal.aborted) return onAbort()
      this.deps.emit(sessionId, { type: 'question', question: q })
      this.deps.onQuestion?.(q)
    })
    const final: PendingQuestion = { ...q, status: result.status, ...(result.answers ? { answers: result.answers } : {}), ...(result.by ? { answeredBy: result.by } : {}) }
    session.pendingQuestion = null
    await this.deps.sessions.save(session)
    this.deps.emit(sessionId, { type: 'question_resolved', question: final })
    if (result.status === 'answered') return { content: formatAnswers(q.questions, result.answers ?? []) }
    if (result.stopped) return { content: 'The run was stopped before the user answered.', isError: true, meta: { status: 'interrupted' } }
    return { content: 'The user dismissed the question without answering. Continue with your best judgement, or ask differently if it is essential.' }
  }

  /**
   * Answer a pending question from the PC or a phone. The first valid submission wins; later
   * ones get an error, so a question resolves exactly once.
   */
  async answerQuestion(questionId: string, answers: QuestionAnswer[], by: 'desktop' | 'phone'): Promise<PendingQuestion> {
    const live = this.questions.get(questionId)
    if (live) {
      const clean = validateAnswers(live.q.questions, answers)
      if (!this.questions.delete(questionId)) throw new Error('This question was already answered.')
      live.resolve({ status: 'answered', answers: clean, by })
      return { ...live.q, status: 'answered', answers: clean, answeredBy: by }
    }
    const orphan = this.orphanQuestions.get(questionId)
    if (!orphan) throw new Error('This question was already answered or is no longer open.')
    const clean = validateAnswers(orphan.questions, answers)
    this.orphanQuestions.delete(questionId)
    const final: PendingQuestion = { ...orphan, status: 'answered', answers: clean, answeredBy: by }
    // The run that asked was lost when Forge closed: answer its tool call and resume. The
    // submission returns once the resumed run has started (not when it ends), so the card closes
    // on every device right away; failures before the start put the question back.
    await new Promise<void>((resolve, reject) => {
      let started = false
      this.start(
        orphan.sessionId,
        async (s) => {
          s.pendingQuestion = null
          return []
        },
        { [orphan.toolUseId]: formatAnswers(orphan.questions, clean) },
        () => {
          started = true
          resolve()
        }
      ).then(
        () => {
          if (!started) resolve()
        },
        (err) => {
          if (started) this.deps.emit(orphan.sessionId, { type: 'notice', level: 'error', message: (err as Error).message })
          else reject(err)
        }
      )
    }).catch((err) => {
      this.orphanQuestions.set(questionId, orphan)
      throw err
    })
    this.deps.emit(orphan.sessionId, { type: 'question_resolved', question: final })
    return final
  }

  async cancelQuestion(questionId: string): Promise<PendingQuestion> {
    const live = this.questions.get(questionId)
    if (live) {
      this.questions.delete(questionId)
      live.resolve({ status: 'cancelled' })
      return { ...live.q, status: 'cancelled' }
    }
    const orphan = this.orphanQuestions.get(questionId)
    if (!orphan) throw new Error('This question is no longer open.')
    this.orphanQuestions.delete(questionId)
    const s = await this.deps.sessions.get(orphan.sessionId)
    if (s) {
      s.pendingQuestion = null
      await this.deps.sessions.save(s)
    }
    const final: PendingQuestion = { ...orphan, status: 'cancelled' }
    this.deps.emit(orphan.sessionId, { type: 'question_resolved', question: final })
    return final
  }

  // ------------------------------------------------------------ limits

  /** Spending limits, checked before every request. Reservations of other in-flight requests count. */
  checkLimits(sessionId: string, agentId: string | null): void {
    const s = this.deps.settings.get()
    const L = this.deps.ledger
    const fmt = (n: number): string => `$${n.toFixed(2)}`
    if (s.limitPerSession > 0 && L.committed({ sessionId }) >= s.limitPerSession)
      throw new LimitError(`Session spending limit reached (${fmt(s.limitPerSession)} estimated, subagents included). Raise it in Settings to continue.`)
    if (s.limitDaily > 0 && L.committed('today') >= s.limitDaily)
      throw new LimitError(`Daily spending limit reached (${fmt(s.limitDaily)} estimated). Raise it in Settings to continue.`)
    if (s.limitMonthly > 0 && L.committed('month') >= s.limitMonthly)
      throw new LimitError(`Monthly spending limit reached (${fmt(s.limitMonthly)} estimated). Raise it in Settings to continue.`)
    if (agentId) {
      const sub = s.subagents
      if (sub.limitPerSubagent > 0 && L.committed({ agentId }) >= sub.limitPerSubagent)
        throw new LimitError(`This subagent reached its spending limit (${fmt(sub.limitPerSubagent)} estimated).`)
      if (sub.limitSubagentsPerSession > 0 && L.committed({ subagentsOf: sessionId }) >= sub.limitSubagentsPerSession)
        throw new LimitError(`The subagents of this session reached their combined spending limit (${fmt(sub.limitSubagentsPerSession)} estimated).`)
    }
  }

  // ------------------------------------------------------------ runs

  /** Give dangling tool_use blocks (left by a crash or a closed app) a result so history stays valid. */
  private repairDangling(session: Session, answers: Record<string, string> = {}): ApiMessage | null {
    const last = session.messages[session.messages.length - 1]
    if (!last || last.role !== 'assistant' || typeof last.content === 'string') return null
    const uses = last.content.filter((b) => b.type === 'tool_use')
    if (!uses.length) return null
    const content: ApiBlock[] = uses.map((u) => {
      const id = String(u.id)
      if (answers[id] !== undefined) return { type: 'tool_result', tool_use_id: id, content: answers[id] }
      session.toolMeta[id] ??= { status: 'interrupted' }
      return { type: 'tool_result', tool_use_id: id, is_error: true, content: 'This tool call was interrupted (the run stopped or Forge was closed before it finished).' }
    })
    if (session.pendingQuestion && !answers[session.pendingQuestion.toolUseId]) {
      this.orphanQuestions.delete(session.pendingQuestion.id)
      session.pendingQuestion = null
    }
    return { role: 'user', content }
  }

  private async start(sessionId: string, prepare: (s: Session) => Promise<ApiMessage[] | null>, answers?: Record<string, string>, onStarted?: () => void): Promise<void> {
    if (this.runs.has(sessionId)) throw new Error('This session is already running.')
    // Claim the session synchronously so two quick sends can't both start a run.
    let finish!: () => void
    const done = new Promise<void>((r) => (finish = r))
    const run: ActiveRun = { abort: new AbortController(), done, finish }
    this.runs.set(sessionId, run)
    try {
      await this.runClaimed(sessionId, run, prepare, answers, onStarted)
    } finally {
      if (this.runs.get(sessionId) === run) this.runs.delete(sessionId)
      run.finish()
    }
  }

  private async runClaimed(sessionId: string, run: ActiveRun, prepare: (s: Session) => Promise<ApiMessage[] | null>, answers?: Record<string, string>, onStarted?: () => void): Promise<void> {
    const session = await this.deps.sessions.get(sessionId).catch(() => null)
    if (!session) {
      this.runs.delete(sessionId)
      throw new Error('Session not found.')
    }
    // Resolved once per run: sessions from before profiles (null) use the default profile as it
    // is now, and keep using it (main agent and subagents) even if the default changes mid-run.
    const profileId = session.profileId ?? this.deps.settings.profiles.defaultId() ?? null
    if (session.profileId && !this.deps.settings.profiles.exists(session.profileId)) {
      this.runs.delete(sessionId)
      throw new Error("This session's API profile was removed. Choose another profile for it first.")
    }
    const provider = this.deps.settings.profiles.provider(profileId)
    if (modelProvider(session.model) !== provider) throw new Error('The selected model does not belong to this API profile. Select a compatible model.')
    if (!modelEfforts(session.model).includes(session.effort)) throw new Error('This model does not support the selected reasoning effort.')
    const streamer = this.deps.streamer(profileId)
    if (!streamer) {
      this.runs.delete(sessionId)
      throw new Error(profileId ? `The API profile "${this.deps.settings.profiles.name(profileId)}" has no usable key. Fix it in Settings.` : 'Add your API key in Settings first.')
    }
    let fresh: ApiMessage[] | null
    const repair = this.repairDangling(session, answers)
    try {
      fresh = await prepare(session)
    } catch (err) {
      this.runs.delete(sessionId)
      throw err
    }
    if (fresh === null) {
      this.runs.delete(sessionId)
      return
    }
    const emit = (ev: AgentEvent): void => this.deps.emit(sessionId, ev)
    emit({ type: 'run_start' })
    onStarted?.()

    let status: RunEndStatus = 'completed'
    let error: string | undefined
    try {
      const all = [...(repair ? [repair] : []), ...fresh]
      if (all.length) {
        session.messages.push(...all)
        await this.deps.sessions.save(session)
        emit({ type: 'messages_appended', messages: all, startIndex: session.messages.length - all.length })
      }
      if (session.messages.length === 0) return
      const settings = this.deps.settings.get()
      await Promise.all([this.deps.mcp?.ensureConnected?.(session.projectDir).catch(() => undefined), this.deps.plugins?.warmProject?.(session.projectDir).catch(() => undefined)])
      const agent: AgentIdentity = { id: null, key: this.subagents.mainKey(sessionId), label: 'the main agent', isMain: true, depth: 0 }
      const canDelegate = settings.subagents.maxDepth >= 1 && delegationModels(settings.subagents, provider).length > 0
      const skills = this.deps.plugins?.skills(session.projectDir) ?? []
      const result = await this.loop({
        sessionId,
        agent,
        profileId,
        model: session.model,
        effort: session.effort,
        messages: session.messages,
        tools: () =>
          buildToolSet({
            isMain: true,
            hasProject: !!session.projectDir,
            canDelegate: this.deps.settings.get().subagents.maxDepth >= 1 && delegationModels(this.deps.settings.get().subagents, provider).length > 0,
            hasSkills: skills.length > 0,
            mcpTools: this.deps.mcp?.toolsFor(session.projectDir) ?? []
          }),
        toolEnv: () => this.toolEnv(session.projectDir, 0, true, provider),
        system: systemPrompt({ projectDir: session.projectDir, platform: this.platform, skills, canDelegate }),
        projectDir: session.projectDir,
        signal: run.abort.signal,
        maxSteps: settings.maxStepsPerRun,
        streamer,
        emit,
        onAppend: async (msgs, usage) => {
          if (usage) session.usage.push(usage)
          await this.deps.sessions.save(session)
          emit({ type: 'messages_appended', messages: msgs, usage, startIndex: session.messages.length - msgs.length })
        },
        onToolMeta: async (id, meta) => {
          session.toolMeta[id] = meta
          emit({ type: 'tool_meta', toolUseId: id, meta })
        },
        requestApproval: (toolUseId, tool, input, ask) => this.approve(sessionId, agent, toolUseId, tool, input, ask, run.abort.signal),
        toolContext: (toolUseId) => ({
          beginWrite: session.projectDir ? () => this.coord.beginWrite(session.projectDir!, agent) : undefined,
          withFileLock: (p, fn) => this.coord.withFileLock(p, fn),
          subagents: this.subagents.toolApi({ sessionId, agent, toolUseId, workDir: session.projectDir, mainProjectDir: session.projectDir, model: session.model, profileId }),
          skills: this.deps.plugins?.skillApi(session.projectDir),
          jobs: this.jobs.toolApi(sessionId, agent),
          askUser: (qs) => this.ask(sessionId, toolUseId, qs, run.abort.signal),
          setTodos: async (todos) => {
            session.todos = todos
            await this.deps.sessions.save(session)
            emit({ type: 'todos_update', todos })
          }
        }),
        drainInbox: () => this.drainMain(sessionId),
        stopEvent: 'Stop'
      })
      status = result.status
      error = result.error
    } catch (err) {
      if (err instanceof LimitError) {
        status = 'limit'
        error = err.message
      } else if (isAbort(err, run.abort.signal)) {
        status = 'stopped'
      } else {
        status = 'error'
        error = describeApiError(err)
      }
    } finally {
      this.runs.delete(sessionId)
      session.lastStop = status
      await this.deps.sessions.save(session).catch(() => undefined)
      emit({ type: 'run_end', status, error })
      // a background report may have arrived after the last loop boundary
      if (status === 'completed') setImmediate(() => this.deliverIdle(sessionId))
    }
  }

  toolEnv(projectDir: string | null, depth: number, isMain: boolean, provider: import('@shared/models').Provider = 'anthropic'): ToolEnv {
    const sub = this.deps.settings.get().subagents
    return {
      allowedModels: delegationModels(sub, provider),
      allowedEfforts: sub.allowedEfforts,
      defaultModel: sameProviderSettings(sub, provider).defaultModel,
      defaultEffort: sameProviderSettings(sub, provider).defaultEffort,
      customAgents: (this.deps.plugins?.customAgents(projectDir) ?? []).map((a) => ({ name: a.name, description: a.description })),
      canNest: depth + 1 < sub.maxDepth,
      isMain,
      jobs: this.deps.settings.get().jobs
    }
  }

  /** Approval through the session's broker; identifies the requesting agent. */
  async approve(sessionId: string, agent: AgentIdentity, toolUseId: string, tool: AnyTool, input: Record<string, unknown>, ask: ApprovalAsk, signal: AbortSignal, onWaiting?: (waiting: boolean) => void): Promise<boolean> {
    const kind = ask.kind ?? tool.kind
    const policy = approvalPolicy(this.deps.settings.get().approvalMode, kind, { trustedReadOnly: tool.trustedReadOnly })
    if (policy === 'allow') return true
    if (policy === 'deny') {
      this.deps.emit(sessionId, { type: 'notice', level: 'warn', message: `Read-only mode: blocked ${tool.name}${agent.isMain ? '' : ` (${agent.label})`}.` })
      return false
    }
    // "Always allow" covers a whole category for the session, for the main agent and all subagents.
    // MCP tools and agent-management actions (integrate/discard a worktree) are allowed per tool,
    // never as a whole category: "always" on one integration must not allow every file edit
    const alwaysKey = kind === 'mcp' ? `mcp:${tool.name}` : tool.kind === 'agent' ? `tool:${tool.name}` : kind
    if (this.alwaysAllow.get(sessionId)?.has(alwaysKey)) return true
    if (signal.aborted) return false
    const request: ApprovalRequest = {
      requestId: randomUUID(),
      sessionId,
      toolUseId,
      tool: tool.name,
      summary: ask.summary,
      input,
      diff: ask.diff,
      kind,
      ...(agent.isMain ? {} : { agentId: agent.id, agentName: agent.label })
    }
    onWaiting?.(true)
    const ok = await new Promise<boolean>((resolve) => {
      const onAbort = (): void => {
        if (this.approvals.delete(request.requestId)) resolve(false)
      }
      this.approvals.set(request.requestId, {
        request,
        resolve: (v) => {
          signal.removeEventListener('abort', onAbort)
          resolve(v)
        },
        onAlways: () => {
          const set = this.alwaysAllow.get(sessionId) ?? new Set<string>()
          set.add(alwaysKey)
          this.alwaysAllow.set(sessionId, set)
        }
      })
      signal.addEventListener('abort', onAbort, { once: true })
      this.deps.emit(sessionId, { type: 'approval', request })
    })
    onWaiting?.(false)
    this.deps.emit(sessionId, { type: 'approval_resolved', requestId: request.requestId })
    return ok && !signal.aborted
  }

  /** Models for which the API rejected the beta `fallbacks` parameter; we stop sending it. */
  private fallbackRejected = new Set<string>()

  /** Same for the beta thinking `block_binding` option. */
  private blockBindingRejected = new Set<string>()

  private buildParams(o: LoopOptions, tools: AnyTool[]): BetaParams {
    const settings = this.deps.settings.get()
    const info = findModel(o.model)
    const fallback = settings.refusalFallback && !!info?.supportsDefaultFallback && !this.fallbackRejected.has(o.model)
    const params: BetaParams = {
      model: o.model,
      max_tokens: Math.min(64000, info?.maxOutput ?? 64000),
      system: o.system,
      messages: o.messages as Anthropic.Beta.BetaMessageParam[],
      output_config: { effort: o.effort }
    }
    if (tools.length) params.tools = apiToolDefs(tools, o.toolEnv())
    return modelProvider(o.model) === 'anthropic' ? anthropicOptions(params, fallback, modelMajor(o.model) >= 5 && !this.blockBindingRejected.has(o.model)) : params
  }

  /**
   * One streamed request. Retries (max twice) when a tool input arrived as unparseable JSON, and
   * when the API is rate limited / overloaded even after the SDK's own retries: then every agent
   * on the same API profile backs off together (shared RateGate) before trying again.
   */
  private async request(o: LoopOptions, tools: AnyTool[], partial: Map<number, string>): Promise<BetaMessage> {
    let rateRetries = 0
    for (let attempt = 0; ; attempt++) {
      if (this.rateGate.remaining(o.profileId) > 0) {
        o.emit({ type: 'notice', level: 'info', message: `Waiting ${Math.ceil(this.rateGate.remaining(o.profileId) / 1000)}s for the API rate limit${o.agent.isMain ? '' : ` (${o.agent.label})`}…` })
        await this.rateGate.wait(o.profileId, o.signal)
      }
      o.emit({ type: 'stream_start', model: o.model })
      partial.clear()
      try {
        const msg = await o.streamer.stream(this.buildParams(o, tools), o.signal, (ev) => {
          if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
            partial.set(ev.index, (partial.get(ev.index) ?? '') + ev.delta.text)
          }
          if (ev.type === 'content_block_start') {
            const b = ev.content_block as { type: string; name?: string; id?: string }
            o.emit({ type: 'block_start', index: ev.index, blockType: b.type, name: b.name, id: b.id })
          } else if (ev.type === 'content_block_delta') {
            const d = ev.delta
            if (d.type === 'text_delta') o.emit({ type: 'text_delta', index: ev.index, text: d.text })
            else if (d.type === 'thinking_delta') o.emit({ type: 'thinking_delta', index: ev.index, text: d.thinking })
            else if (d.type === 'input_json_delta') o.emit({ type: 'input_delta', index: ev.index, partial: d.partial_json })
          }
        })
        o.emit({ type: 'stream_end' })
        return msg
      } catch (err) {
        o.emit({ type: 'stream_end' })
        // `fallbacks` is a beta parameter: if the API rejects it, drop it rather than failing the run.
        if (err instanceof Anthropic.BadRequestError && /fallback/i.test(err.message) && !this.fallbackRejected.has(o.model) && this.buildParams(o, tools).fallbacks) {
          this.fallbackRejected.add(o.model)
          o.emit({ type: 'notice', level: 'warn', message: 'The API rejected the refusal-fallback option for this model; continuing without it.' })
          continue
        }
        // Likewise `block_binding`: not every model knows it, and none needs it.
        if (err instanceof Anthropic.BadRequestError && /block_binding|thinking-binding-controls/i.test(err.message) && !this.blockBindingRejected.has(o.model)) {
          this.blockBindingRejected.add(o.model)
          continue
        }
        if (!isAbort(err, o.signal) && isRateLimited(err) && rateRetries < RATE_RETRIES) {
          rateRetries++
          attempt--
          const ms = retryAfterMs(err, rateRetries)
          this.rateGate.pause(o.profileId, ms)
          o.emit({ type: 'notice', level: 'warn', message: `The API is ${(err as InstanceType<typeof Anthropic.APIError>).status === 429 ? 'rate limiting requests' : 'overloaded'}; all agents of this API profile pause for ${Math.ceil(ms / 1000)}s, then retry (${rateRetries}/${RATE_RETRIES}).` })
          continue
        }
        if (err instanceof Anthropic.APIError || err instanceof OpenAI.APIError || isAbort(err, o.signal) || attempt >= 2) throw err
        o.emit({ type: 'notice', level: 'warn', message: 'A tool call arrived malformed; retrying the request.' })
      }
    }
  }

  /** The agent loop, shared by the main agent and subagents. */
  async loop(o: LoopOptions): Promise<LoopResult> {
    let usage: TokenUsage = { ...ZERO_USAGE }
    let cost: number | null = 0
    let steps = 0
    let truncatedTools = 0
    let stopHookContinuations = 0
    let finalText = ''
    const done = (status: RunEndStatus, error?: string): LoopResult => ({ status, error, usage, cost, steps, finalText })

    for (;;) {
      if (o.signal.aborted) return done('stopped')
      if (steps >= o.maxSteps) return done('max_steps', `Stopped after ${o.maxSteps} model requests (the per-${o.agent.isMain ? 'run' : 'subagent'} step limit in Settings).${o.agent.isMain ? ' Press Continue to keep going.' : ''}`)
      this.checkLimits(o.sessionId, o.agent.id)
      steps++

      const limits = this.deps.settings.get()
      if (!hasPrice(findModel(o.model)) && [limits.limitPerSession, limits.limitDaily, limits.limitMonthly, limits.subagents.limitPerSubagent, limits.subagents.limitSubagentsPerSession].some(n => n > 0)) throw new LimitError('This model has no published price in Forge. Choose a priced model to enforce your spending limits.')
      const tools = o.tools()
      const partial = new Map<number, string>()
      const release = this.deps.ledger.reserve(o.sessionId, o.agent.id, estimateRequestCost(o.model, o.system, o.messages))
      let msg: BetaMessage
      try {
        msg = await this.request(o, tools, partial)
      } catch (err) {
        release()
        // Stopped mid-stream: keep the text the user already saw (marked as interrupted)
        // instead of silently discarding it. Thinking and partial tool calls are dropped.
        const text = [...partial.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]).join('\n\n').trim()
        if (isAbort(err, o.signal) && text) {
          const kept: ApiMessage = { role: 'assistant', content: [{ type: 'text', text: `${text}\n\n*[stopped by user]*` }] }
          o.messages.push(kept)
          await o.onAppend([kept])
          finalText = text
        }
        throw err
      }
      const u = msg.normalizedUsage ?? toTokenUsage(msg.usage)
      const c = estimateCost(msg.model, u)
      usage = addUsage(usage, u)
      cost = cost === null || c === null ? null : cost + c
      try {
        await this.deps.ledger.record({ ts: Date.now(), sessionId: o.sessionId, model: msg.model, provider: modelProvider(o.model), usage: u, cost: c, profileId: o.profileId, agentId: o.agent.id })
      } finally {
        release()
      }
      await o.onUsage?.(u, c, msg.model, steps)

      const content = msg.content as unknown as ApiBlock[]
      const textNow = content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n').trim()
      if (textNow) finalText = textNow
      const assistant: ApiMessage = { role: 'assistant', content, profileId: o.profileId, provider: modelProvider(o.model), model: o.model, ...(msg.native ? { native: msg.native } : {}) }
      const record: MessageUsageRecord = { index: o.messages.length, profileId: o.profileId, model: msg.model, provider: modelProvider(o.model), usage: u, cost: c, stopReason: msg.stop_reason }

      if (msg.stop_reason === 'refusal') {
        // A refusal can cut content off mid-block: don't keep it in history.
        const why = msg.stop_details && 'explanation' in msg.stop_details ? msg.stop_details.explanation : null
        return done('refusal', `The model declined this request${why ? `: ${why}` : '.'}`)
      }

      const toolUses = content.filter((b) => b.type === 'tool_use') as unknown as Anthropic.Beta.BetaToolUseBlock[]
      o.messages.push(assistant)
      await o.onAppend([assistant], record)

      if (msg.stop_reason === 'pause_turn') continue
      if (toolUses.length === 0) {
        if (msg.stop_reason === 'max_tokens') return done('max_tokens', 'The response hit the output token limit. Press Continue to let the agent keep going.')
        // Background subagent reports that arrived during this turn: hand them over now.
        let inbox = await o.drainInbox()
        if (!inbox.length && o.awaitChildren) inbox = (await o.awaitChildren()) ?? []
        if (inbox.length) {
          const um: ApiMessage = { role: 'user', content: inbox }
          o.messages.push(um)
          await o.onAppend([um])
          continue
        }
        if (stopHookContinuations < 2) {
          const r = await this.hooks.run(o.stopEvent, { sessionId: o.sessionId, projectDir: o.scopeDir ?? o.projectDir, workDir: o.projectDir, agentId: o.agent.id }, o.signal)
          for (const n of r.notices) o.emit({ type: 'notice', level: 'info', message: n })
          if (r.block) {
            stopHookContinuations++
            const um: ApiMessage = { role: 'user', content: [{ type: 'text', text: `<forge-notification>\nA plugin ${o.stopEvent} hook asked you to continue:\n${r.block}\n</forge-notification>` }] }
            o.messages.push(um)
            await o.onAppend([um])
            continue
          }
        }
        return done('completed')
      }

      // Truncated tool input: never run it; tell the model so it can retry with smaller steps.
      if (msg.stop_reason === 'max_tokens') {
        const results = toolUses.map((t) => ({
          type: 'tool_result',
          tool_use_id: t.id,
          is_error: true,
          content: 'This tool call was cut off by the output token limit and was not executed. Retry with a smaller input (e.g. several smaller edits).'
        }))
        const um: ApiMessage = { role: 'user', content: results }
        o.messages.push(um)
        await o.onAppend([um])
        if (++truncatedTools >= 3) return done('max_tokens', 'Tool calls kept exceeding the output token limit.')
        continue
      }

      const results: ApiBlock[] = []
      for (const tu of toolUses) {
        if (o.signal.aborted) {
          results.push({ type: 'tool_result', tool_use_id: tu.id, is_error: true, content: 'Interrupted by the user before this tool ran.' })
          await o.onToolMeta(tu.id, { status: 'interrupted' })
          continue
        }
        const out = await this.runTool(o, tools, tu)
        results.push({ type: 'tool_result', tool_use_id: tu.id, content: out.images?.length ? [{ type: 'text', text: out.content || '(no output)' }, ...out.images] : out.content || '(no output)', ...(out.isError ? { is_error: true } : {}) })
      }
      // Safe boundary: tool results first, then any background reports that came in meanwhile.
      results.push(...(await o.drainInbox()))
      const um: ApiMessage = { role: 'user', content: results }
      o.messages.push(um)
      await o.onAppend([um])
    }
  }

  private async runTool(o: LoopOptions, tools: AnyTool[], tu: Anthropic.Beta.BetaToolUseBlock): Promise<ToolOutput> {
    const started = Date.now()
    const tool = toolByName(tools, tu.name)
    const input = (tu.input ?? {}) as Record<string, unknown>
    o.emit({ type: 'tool_running', toolUseId: tu.id, name: tu.name })
    o.onToolStart?.(tu.name, input)
    let out: ToolOutput
    if (!tool || !o.projectDir) {
      out = { content: `Unknown tool: ${tu.name}`, isError: true }
    } else {
      const pre = await this.hooks.run('PreToolUse', { sessionId: o.sessionId, projectDir: o.scopeDir ?? o.projectDir, workDir: o.projectDir, agentId: o.agent.id, toolName: tool.name, toolInput: input }, o.signal)
      for (const n of pre.notices) o.emit({ type: 'notice', level: 'info', message: n })
      if (pre.block) {
        out = { content: `A plugin hook blocked this tool call: ${pre.block}`, isError: true, meta: { status: 'denied' } }
      } else {
        const ctx: ToolContext = {
          projectDir: o.projectDir,
          signal: o.signal,
          toolUseId: tu.id,
          agent: o.agent,
          requestApproval: (ask) => o.requestApproval(tu.id, tool, input, ask),
          ...o.toolContext(tu.id)
        }
        if (!o.agent.isMain) delete ctx.askUser
        out = await executeTool(tool, input, ctx)
        const post = await this.hooks.run(out.isError ? 'PostToolUseFailure' : 'PostToolUse', { sessionId: o.sessionId, projectDir: o.scopeDir ?? o.projectDir, workDir: o.projectDir, agentId: o.agent.id, toolName: tool.name, toolInput: input, toolResponse: { content: out.content.slice(0, 20_000), isError: !!out.isError } }, o.signal)
        for (const n of post.notices) o.emit({ type: 'notice', level: 'info', message: n })
        if (post.block && !out.isError) out = { ...out, content: `${out.content}\n\n[A plugin hook flagged this result: ${post.block}]` }
      }
    }
    const meta: ToolMeta = {
      status: out.meta?.status ?? (out.isError ? (o.signal.aborted ? 'interrupted' : 'error') : 'ok'),
      durationMs: Date.now() - started,
      ...(out.meta?.diff ? { diff: out.meta.diff } : {}),
      ...(out.meta?.path ? { path: out.meta.path } : {}),
      ...(out.meta?.agentId ? { agentId: out.meta.agentId } : {}),
      ...(out.meta?.jobId ? { jobId: out.meta.jobId } : {})
    }
    await o.onToolMeta(tu.id, meta)
    return out
  }
}
