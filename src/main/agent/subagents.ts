import { delegationModels, sameProviderSettings, defaultRoute } from '@shared/delegation'
import { modelProvider, modelEfforts, type Provider } from '@shared/models'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { addUsage, findModel, resolveAllowedModel, ZERO_USAGE, type Effort } from '@shared/models'
import type { AgentEvent, ApiBlock, ApiMessage } from '@shared/types'
import type { DelegationMode, SubagentGitView, SubagentRecord, SubagentSettings, SubagentSummary, WorkStrategy } from '@shared/types'
import { ACTIVE_STATUSES, toSummary } from '../store/subagents'
import type { Agent } from './agent'
import { Semaphore } from './coord'
import { LimitError, abortError, describeApiError, isAbort } from './errors'
import { truncateMiddle } from './exec'
import { gitLog, gitStatus } from './git'
import { systemPrompt } from './prompt'
import type { CustomAgentDef } from './runtime'
import { buildToolSet, type AgentIdentity, type ApprovalAsk, type SpawnArgs, type SubagentToolApi, type ToolOutput } from './tools'
import { createWorktree, integrateWorktree, removeWorktree, repoRoot, worktreeDiff } from './worktree'

/** Lets a blocked subagent give its concurrency slot back (avoids deadlocks) and take it again. */
export interface SlotControl {
  suspend(): void
  resume(signal: AbortSignal): Promise<void>
}

/** Who is delegating. */
export interface CallerContext {
  sessionId: string
  agent: AgentIdentity
  toolUseId: string | null
  /** directory the caller's tools are confined to */
  workDir: string | null
  /** the session's project folder (MCP/plugin permissions are per project) */
  mainProjectDir: string | null
  model: string
  profileId: string | null
  allowedTools?: string[]
  slot?: SlotControl
  onWaiting?(waiting: boolean): void
}

interface Live {
  rec: SubagentRecord
  abort: AbortController
  done: Promise<void>
  /** "main:<sessionId>" or the parent agent id */
  parentKey: string
  slotRelease: (() => void) | null
}

const err = (content: string): ToolOutput => ({ content, isError: true })
/** a serialized writer gives up (with an explanation) if others keep writing this long */
const SERIALIZED_WAIT_MS = 10 * 60_000
const fmtCost = (c: number | null): string => (c === null ? 'unknown cost' : `~$${c.toFixed(c < 0.01 ? 4 : 2)}`)
const attr = (s: string): string => s.replace(/[\u0000-\u001f"<>&]/g, ' ').slice(0, 200)

function describeActivity(name: string, input: Record<string, unknown>): string {
  const arg = input.path ?? input.command ?? input.pattern ?? input.description ?? input.agent_id ?? ''
  return `${name}${arg ? ` ${String(arg)}` : ''}`.replace(/\s+/g, ' ').slice(0, 120)
}

function lastAssistantText(messages: ApiMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role !== 'assistant') continue
    const t = typeof m.content === 'string' ? m.content : m.content.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n')
    if (t.trim()) return t.trim()
  }
  return ''
}

/**
 * Persistent, independently tracked subagents. Each one has its own conversation, usage and
 * lifecycle, runs under the session's API profile with the parent's permissions, and is
 * limited centrally (concurrency, depth, steps, spend).
 */
export class SubagentManager {
  shuttingDown = false
  private live = new Map<string, Live>()
  /** completed background agents whose report the parent has not received yet, by parent key */
  private inbox = new Map<string, string[]>()
  private waiters = new Map<string, Set<() => void>>()
  readonly sem: Semaphore

  constructor(private readonly host: Agent) {
    this.sem = new Semaphore(() => host.deps.settings.get().subagents.maxConcurrent)
  }

  private get store() {
    return this.host.deps.subagentStore
  }

  mainKey(sessionId: string): string {
    return `main:${sessionId}`
  }

  hasActive(sessionId: string): boolean {
    for (const l of this.live.values()) if (l.rec.sessionId === sessionId) return true
    return false
  }

  activeCount(): { running: number; queued: number } {
    return { running: this.sem.running, queued: this.sem.waiting }
  }

  inboxSize(key: string): number {
    return (this.inbox.get(key) ?? []).filter((id) => !this.store.cached(id)?.delivered).length
  }

  emitUpdate(rec: SubagentRecord): void {
    this.host.deps.emit(rec.sessionId, { type: 'subagent_update', agent: toSummary(rec) })
  }

  private async persist(rec: SubagentRecord): Promise<void> {
    await this.store.save(rec)
    this.emitUpdate(rec)
  }

  toolApi(caller: CallerContext): SubagentToolApi {
    return {
      spawn: (args, signal) => this.spawn(caller, args, signal),
      status: (id) => this.status(caller, id),
      wait: (id, t, signal) => this.wait(caller, id, t, signal),
      cancel: (id) => this.cancelTool(caller, id),
      changes: (id) => this.changes(caller, id),
      integrate: (id, approve) => this.integrate(caller, id, approve),
      discard: (id, approve) => this.discard(caller, id, approve),
      retry: (id, mode, signal) => this.retry(caller, id, mode, signal)
    }
  }

  // ------------------------------------------------------------ validation

  findCustomAgent(name: string, projectDir: string | null): CustomAgentDef | undefined {
    const all = this.host.deps.plugins?.customAgents(projectDir) ?? []
    const n = name.trim().toLowerCase()
    return all.find((a) => a.name.toLowerCase() === n) ?? all.find((a) => a.name.toLowerCase().split(':').pop() === n)
  }

  /** Allowlist enforcement: never substitutes a model that was not asked for. */
  async resolveModel(requested: string | undefined, custom: CustomAgentDef | undefined, caller: CallerContext, s: SubagentSettings, targetProvider?: Provider): Promise<{ model: string; profileId: string | null; defaultEffort: Effort } | { error: string }> {
    const source = modelProvider(caller.model)
    const allowed = delegationModels(s, source)
    if (!allowed.length) return { error: 'Delegation is disabled: no subagent models are allowed (Settings → Subagents).' }
    let ref = requested?.trim()
    if (!ref && custom?.model) ref = custom.model === 'inherit' ? caller.model : custom.model
    if (!ref) ref = targetProvider && targetProvider !== source ? (s.crossProvider?.[source] ?? defaultRoute(source)).defaultModel : sameProviderSettings(s, source).defaultModel
    const model = resolveAllowedModel(ref, allowed)
    if (!model) {
      return { error: `"${ref}" is not an allowed subagent model. Allowed models: ${allowed.map((m) => `${m} (${findModel(m)?.label ?? 'custom'})`).join(', ')}. Choose one of those; Forge never substitutes a different model.` }
    }
    const target = modelProvider(model)
    if (targetProvider && target !== targetProvider) return { error: 'The requested provider and model disagree. Choose an allowed model for that provider.' }
    const route = s.crossProvider?.[source] ?? defaultRoute(source)
    const profileId = target === source ? caller.profileId ?? this.host.deps.settings.profiles.defaultId() : route.profileId
    if (target !== source && (!route.enabled || !profileId || !this.host.deps.settings.profiles.exists(profileId) || this.host.deps.settings.profiles.provider(profileId) !== target || !this.host.deps.settings.getApiKey(profileId))) {
      return { error: 'Cross-provider delegation needs an enabled route and a usable matching API profile in Settings → Subagents.' }
    }
    const available = await Promise.resolve(this.host.deps.profileModels?.(profileId) ?? null).catch(() => null)
    if (available && available.length && !available.some((id) => id === model || id.startsWith(`${model}-`))) {
      return { error: `${model} is on the allowlist but this session's API profile cannot use it (it is not in the profile's model list). Choose another allowed model.` }
    }
    return { model, profileId, defaultEffort: target === source ? sameProviderSettings(s, source).defaultEffort : route.defaultEffort }
  }

  private spawnLimitError(sessionId: string): string | null {
    try {
      this.host.checkLimits(sessionId, null)
      const s = this.host.deps.settings.get().subagents
      if (s.limitSubagentsPerSession > 0 && this.host.deps.ledger.committed({ subagentsOf: sessionId }) >= s.limitSubagentsPerSession) {
        return `The subagents of this session already reached their combined spending limit ($${s.limitSubagentsPerSession.toFixed(2)} estimated).`
      }
      return null
    } catch (e) {
      return e instanceof LimitError ? e.message : (e as Error).message
    }
  }

  private parentKey(caller: CallerContext): string {
    return caller.agent.isMain ? this.mainKey(caller.sessionId) : caller.agent.id!
  }

  /** May this caller address that agent? The main agent: any in its session. Subagents: their descendants. */
  private authorized(caller: CallerContext, rec: SubagentRecord | null): rec is SubagentRecord {
    if (!rec || rec.sessionId !== caller.sessionId) return false
    if (caller.agent.isMain) return true
    let cur: SubagentRecord | undefined = rec
    for (let i = 0; cur && i < 20; i++) {
      if (cur.parentId === caller.agent.id) return true
      cur = cur.parentId ? this.store.cached(cur.parentId) : undefined
    }
    return false
  }

  // ------------------------------------------------------------ spawn & run

  async spawn(caller: CallerContext, args: SpawnArgs, signal: AbortSignal, retryOf: string | null = null): Promise<ToolOutput> {
    const s = this.host.deps.settings.get().subagents
    const depth = caller.agent.depth + 1
    if (depth > s.maxDepth) return err(`Nested delegation limit reached (maximum depth ${s.maxDepth}, set in Settings → Subagents). Do this work yourself.`)
    if (!caller.workDir || !caller.mainProjectDir) return err('Subagents need a project folder.')
    let custom: CustomAgentDef | undefined
    if (args.agentType) {
      custom = this.findCustomAgent(args.agentType, caller.mainProjectDir)
      if (!custom) {
        const names = (this.host.deps.plugins?.customAgents(caller.mainProjectDir) ?? []).map((a) => a.name)
        return err(`Unknown agent_type "${args.agentType}".${names.length ? ` Available: ${names.join(', ')}.` : ' No custom agents are installed.'}`)
      }
    }
    const m = await this.resolveModel(args.model, custom, caller, s, args.provider)
    if ('error' in m) return err(m.error)
    const effort = (args.effort ?? m.defaultEffort) as Effort
    if (!s.allowedEfforts.includes(effort) || !modelEfforts(m.model).includes(effort)) return err(`Effort "${effort}" is not allowed for subagents. Allowed: ${s.allowedEfforts.join(', ')}.`)
    if (args.strategy === 'worktree' && !(await repoRoot(caller.workDir))) {
      return err('The worktree strategy needs a git repository, and this project folder is not one. Use "serialized" (exclusive writes in the shared folder) or "shared" instead.')
    }
    const limit = this.spawnLimitError(caller.sessionId)
    if (limit) return err(`Not starting a subagent: ${limit}`)

    const now = Date.now()
    const rec: SubagentRecord = {
      id: randomUUID(),
      sessionId: caller.sessionId,
      parentId: caller.agent.id,
      depth,
      description: args.description.trim().slice(0, 120) || 'subagent',
      agentType: custom?.name ?? null,
      model: m.model,
      effort,
      profileId: m.profileId,
      parentProvider: modelProvider(caller.model),
      toolAllowlist: caller.allowedTools,
      mode: args.mode,
      strategy: args.strategy,
      status: 'queued',
      waitingFor: 'slot',
      createdAt: now,
      startedAt: null,
      endedAt: null,
      workDir: caller.workDir,
      worktree: null,
      usage: { ...ZERO_USAGE },
      cost: 0,
      steps: 0,
      maxSteps: s.maxStepsPerSubagent,
      error: null,
      hasReport: false,
      delivered: false,
      retryOf,
      lastActivity: null,
      prompt: args.prompt,
      parentToolUseId: caller.toolUseId,
      messages: [],
      toolMeta: {},
      usageRecords: [],
      report: null
    }
    await this.persist(rec)
    const live = this.launch(rec, this.parentKey(caller))

    if (args.mode === 'background') {
      return {
        content: `Started background subagent ${rec.id} ("${rec.description}", ${rec.model}, ${rec.effort} effort, ${rec.strategy} strategy). Keep working; its report will arrive as a <subagent-result> notification. Use agent_status or agent_wait with this id.`,
        meta: { agentId: rec.id }
      }
    }
    // Blocking delegation: wait for the result. If the caller is stopped, so is the child.
    const onAbort = (): void => this.cancel(rec.id)
    signal.addEventListener('abort', onAbort, { once: true })
    caller.slot?.suspend()
    caller.onWaiting?.(true)
    try {
      await live.done
    } finally {
      signal.removeEventListener('abort', onAbort)
      caller.onWaiting?.(false)
      await caller.slot?.resume(signal).catch(() => undefined)
    }
    rec.delivered = true
    await this.persist(rec)
    return this.resultOutput(rec)
  }

  private launch(rec: SubagentRecord, parentKey: string): Live {
    let resolveDone!: () => void
    const done = new Promise<void>((r) => (resolveDone = r))
    const l: Live = { rec, abort: new AbortController(), done, parentKey, slotRelease: null }
    this.live.set(rec.id, l)
    void this.execute(l).finally(() => {
      this.live.delete(rec.id)
      resolveDone()
      this.onFinished(l)
    })
    return l
  }

  private async execute(l: Live): Promise<void> {
    const { rec } = l
    const signal = l.abort.signal
    const host = this.host
    let leaseRelease: (() => void) | null = null
    const session = await host.deps.sessions.get(rec.sessionId).catch(() => null)
    try {
      if (!session) throw new Error('Session not found.')
      rec.status = 'queued'
      rec.waitingFor = 'slot'
      await this.persist(rec)
      l.slotRelease = await this.sem.acquire(signal)
      rec.status = 'running'
      rec.waitingFor = null
      rec.startedAt ??= Date.now()
      await this.persist(rec)
      const source = rec.parentProvider ?? modelProvider(rec.model)
      if (source !== modelProvider(rec.model)) {
        const route = host.deps.settings.get().subagents.crossProvider?.[source]
        if (!route?.enabled || route.profileId !== rec.profileId || !route.allowedModels.includes(rec.model)) throw new Error('Cross-provider delegation settings changed while this agent was queued. Retry with the current settings.')
      }
      if (host.deps.settings.profiles.provider(rec.profileId) !== modelProvider(rec.model)) throw new Error('Subagent model and API profile providers do not match.')
      const streamer = host.deps.streamer(rec.profileId)
      if (!streamer) throw new Error(`The API profile "${host.deps.settings.profiles.name(rec.profileId) ?? 'default'}" has no usable key.`)

      let workDir = rec.workDir!
      if (rec.strategy === 'worktree' && !rec.worktree) {
        rec.lastActivity = 'Creating an isolated git worktree…'
        this.emitUpdate(rec)
        const dest = join(host.worktreeRoot, rec.sessionId.slice(0, 8), rec.id)
        const { info, workDir: wd } = await createWorktree(workDir, dest, `forge/agent-${rec.id.slice(0, 8)}`)
        rec.worktree = info
        rec.workDir = workDir = wd
        await this.persist(rec)
      }
      if (rec.strategy === 'serialized') {
        rec.status = 'waiting'
        rec.waitingFor = 'lock'
        await this.persist(rec)
        let lastNote = ''
        leaseRelease = await host.coord.acquireExclusive(workDir, { key: rec.id, label: `subagent "${rec.description}"` }, signal, {
          maxWaitMs: SERIALIZED_WAIT_MS,
          onBlocked: (who) => {
            const note = `Waiting for exclusive write access; blocked by ${who.join('; ')}`.slice(0, 300)
            if (note === lastNote) return
            lastNote = note
            rec.lastActivity = note
            this.emitUpdate(rec)
          }
        })
        rec.lastActivity = null
        rec.status = 'running'
        rec.waitingFor = null
        await this.persist(rec)
      }

      const mainProjectDir = session.projectDir
      const custom = rec.agentType ? this.findCustomAgent(rec.agentType, mainProjectDir) : undefined
      const identity: AgentIdentity = { id: rec.id, key: rec.id, label: `subagent "${rec.description}"`, isMain: false, depth: rec.depth }
      const skills = host.deps.plugins?.skills(mainProjectDir) ?? []
      const slot: SlotControl = {
        suspend: () => {
          l.slotRelease?.()
          l.slotRelease = null
        },
        resume: async (sig) => {
          if (!l.slotRelease) l.slotRelease = await this.sem.acquire(sig)
        }
      }
      const setWaiting = (w: boolean, what: 'approval' | 'subagent'): void => {
        rec.status = w ? 'waiting' : 'running'
        rec.waitingFor = w ? what : null
        this.emitUpdate(rec)
      }
      const canDelegate = (): boolean => {
        const s = host.deps.settings.get().subagents
        return rec.depth < s.maxDepth && delegationModels(s, modelProvider(rec.model)).length > 0
      }
      if (rec.messages.length === 0) {
        const first: ApiMessage = { role: 'user', content: [{ type: 'text', text: rec.prompt }] }
        rec.messages.push(first)
        await this.store.save(rec)
        host.deps.emit(rec.sessionId, { type: 'messages_appended', messages: [first], agentId: rec.id, startIndex: 0 })
      }
      const sid = rec.sessionId
      const effectiveTools = () => buildToolSet({
        isMain: false, hasProject: true, canDelegate: canDelegate(), hasSkills: skills.length > 0,
        mcpTools: host.deps.mcp?.toolsFor(mainProjectDir) ?? [], allow: custom?.tools ?? null
      }).filter(t => !rec.toolAllowlist || rec.toolAllowlist.includes(t.name))
      const result = await host.loop({
        sessionId: sid,
        agent: identity,
        profileId: rec.profileId,
        model: rec.model,
        effort: rec.effort,
        messages: rec.messages,
        tools: effectiveTools,
        toolEnv: () => host.toolEnv(mainProjectDir, rec.depth, false, modelProvider(rec.model)),
        system: systemPrompt({
          projectDir: workDir,
          platform: host.platform,
          skills,
          subagent: {
            id: rec.id,
            depth: rec.depth,
            parentLabel: rec.parentId ? `subagent ${rec.parentId}` : 'the main agent',
            strategy: rec.strategy,
            mainProjectDir: rec.worktree?.repoRoot ?? mainProjectDir,
            canDelegate: canDelegate(),
            customPrompt: custom?.prompt,
            customName: custom?.name
          }
        }),
        projectDir: workDir,
        // plugin hooks are scoped by the session's project, also for agents in a worktree
        scopeDir: mainProjectDir,
        signal,
        maxSteps: rec.maxSteps,
        streamer,
        emit: (ev) => host.deps.emit(sid, { ...ev, agentId: rec.id } as AgentEvent),
        onAppend: async (msgs, usage) => {
          if (usage) rec.usageRecords.push(usage)
          await this.store.save(rec)
          host.deps.emit(sid, { type: 'messages_appended', messages: msgs, usage, agentId: rec.id, startIndex: rec.messages.length - msgs.length })
        },
        onToolMeta: async (id, meta) => {
          rec.toolMeta[id] = meta
          host.deps.emit(sid, { type: 'tool_meta', toolUseId: id, meta, agentId: rec.id })
        },
        onUsage: async (u, c, _model, step) => {
          rec.usage = addUsage(rec.usage, u)
          rec.cost = rec.cost === null || c === null ? null : rec.cost + c
          rec.steps = step
          session.subagentCost = (session.subagentCost ?? 0) + (c ?? 0)
          await host.deps.sessions.save(session)
          await this.persist(rec)
        },
        onToolStart: (name, input) => {
          rec.lastActivity = describeActivity(name, input)
          this.emitUpdate(rec)
        },
        // waiting for the user frees the concurrency slot, so unattended approvals cannot starve the queue
        requestApproval: async (toolUseId, tool, input, ask) => {
          let suspended = false
          try {
            return await host.approve(sid, identity, toolUseId, tool, input, ask, signal, (w) => {
              setWaiting(w, 'approval')
              if (w && !suspended) {
                suspended = true
                slot.suspend()
              }
            })
          } finally {
            if (suspended) await slot.resume(signal).catch(() => undefined)
          }
        },
        toolContext: (toolUseId) => ({
          beginWrite: rec.strategy === 'worktree' ? undefined : () => host.coord.beginWrite(workDir, identity),
          withFileLock: (p, fn) => host.coord.withFileLock(p, fn),
          subagents: this.toolApi({
            sessionId: sid,
            agent: identity,
            toolUseId,
            workDir,
            mainProjectDir,
            model: rec.model,
            profileId: rec.profileId,
            allowedTools: effectiveTools().map(t => t.name),
            slot,
            onWaiting: (w) => setWaiting(w, 'subagent')
          }),
          skills: host.deps.plugins?.skillApi(mainProjectDir),
          // commands run in this agent's own directory (its worktree for the worktree strategy)
          jobs: host.jobs.toolApi(sid, identity)
        }),
        drainInbox: async () => [...this.drainInbox(rec.id), ...(await host.jobs.drainInbox(rec.id))],
        awaitChildren: () => this.awaitChildren(rec.id, slot, signal, (w) => setWaiting(w, 'subagent')),
        stopEvent: 'SubagentStop'
      })
      rec.report = result.finalText || lastAssistantText(rec.messages) || null
      if (result.status === 'completed') rec.status = 'completed'
      else if (result.status === 'stopped') {
        rec.status = this.shuttingDown ? 'interrupted' : 'cancelled'
        rec.error = this.shuttingDown ? 'Forge was closed while this subagent was running.' : 'Stopped.'
      } else {
        rec.status = 'failed'
        rec.error = result.error ?? `Ended early (${result.status}).`
      }
    } catch (e) {
      rec.report ??= lastAssistantText(rec.messages) || null
      if (isAbort(e, signal)) {
        rec.status = this.shuttingDown ? 'interrupted' : 'cancelled'
        rec.error = this.shuttingDown ? 'Forge was closed while this subagent was running.' : 'Stopped.'
      } else {
        rec.status = 'failed'
        rec.error = e instanceof LimitError ? e.message : describeApiError(e)
      }
    } finally {
      l.slotRelease?.()
      l.slotRelease = null
      leaseRelease?.()
      rec.waitingFor = null
      rec.endedAt = Date.now()
      rec.lastActivity = null
      rec.hasReport = !!rec.report
      await this.store.save(rec).catch(() => undefined)
      this.emitUpdate(rec)
    }
  }

  private onFinished(l: Live): void {
    const rec = l.rec
    // Children cannot outlive a failed or cancelled parent.
    for (const c of [...this.live.values()]) if (c.parentKey === rec.id) this.cancel(c.rec.id)
    // A stopped subagent's background commands follow the stop policy; jobs of agents that
    // finished normally keep running and report to the main agent.
    if ((rec.status === 'cancelled' || rec.status === 'interrupted') && !this.shuttingDown) void this.host.jobs.stopForAgent(rec.id)
    if (rec.mode === 'background' && !rec.delivered) {
      // A parent subagent that already ended cannot receive it: the main agent gets it instead.
      let key = l.parentKey
      if (!key.startsWith('main:') && !this.live.has(key)) key = this.mainKey(rec.sessionId)
      const list = this.inbox.get(key) ?? []
      if (!list.includes(rec.id)) list.push(rec.id)
      this.inbox.set(key, list)
      this.wake(key)
      if (key.startsWith('main:') && !this.shuttingDown) this.host.deliverIdle(rec.sessionId)
    } else {
      this.wake(l.parentKey)
    }
    // job results of this agent that arrive from now on (or were not handed over) belong to the main agent
    if (!this.shuttingDown && this.host.jobs.pendingCount(this.mainKey(rec.sessionId), true) > 0) this.host.deliverIdle(rec.sessionId)
  }

  isLive(id: string): boolean {
    return this.live.has(id)
  }

  /** Is `agentId` the agent `ancestorId` or one of its (nested) subagents. */
  isWithin(agentId: string | null, ancestorId: string): boolean {
    let cur = agentId
    for (let i = 0; cur && i < 20; i++) {
      if (cur === ancestorId) return true
      cur = this.store.cached(cur)?.parentId ?? null
    }
    return false
  }

  /** Something arrived for this agent (e.g. a finished command job): wake it if it is waiting. */
  notify(key: string): void {
    this.wake(key)
  }

  private wake(key: string): void {
    const set = this.waiters.get(key)
    this.waiters.delete(key)
    for (const w of set ?? []) w()
  }

  private nextChange(key: string, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortError())
      const set = this.waiters.get(key) ?? new Set<() => void>()
      const onAbort = (): void => {
        set.delete(wake)
        reject(abortError())
      }
      const wake = (): void => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      set.add(wake)
      this.waiters.set(key, set)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Implicit join: a subagent does not finish while its background children are still running. */
  private async awaitChildren(key: string, slot: SlotControl, signal: AbortSignal, setWaiting: (w: boolean) => void): Promise<ApiBlock[] | null> {
    for (;;) {
      const ready = [...this.drainInbox(key), ...(await this.host.jobs.drainInbox(key))]
      if (ready.length) return ready
      const active = [...this.live.values()].some((c) => c.parentKey === key && c.rec.mode === 'background')
      if (!active) return null
      setWaiting(true)
      slot.suspend()
      try {
        await this.nextChange(key, signal)
      } finally {
        setWaiting(false)
      }
      await slot.resume(signal)
    }
  }

  /**
   * Startup: background subagents that ended (or were interrupted by the restart) before their
   * report reached anyone. Their parents are no longer running, so the main agent of their
   * session receives them with its next message / Continue (never auto-started at launch).
   * Returns the session ids that have reports waiting.
   */
  async recoverInbox(): Promise<string[]> {
    const sessions = new Set<string>()
    for (const r of await this.store.listAll()) {
      if (r.mode !== 'background' || r.delivered || ACTIVE_STATUSES.has(r.status)) continue
      const key = this.mainKey(r.sessionId)
      const list = this.inbox.get(key) ?? []
      if (!list.includes(r.id)) list.push(r.id)
      this.inbox.set(key, list)
      sessions.add(r.sessionId)
    }
    return [...sessions]
  }

  /** Hand over completed background reports (each exactly once). */
  drainInbox(key: string): ApiBlock[] {
    const ids = this.inbox.get(key) ?? []
    this.inbox.delete(key)
    const blocks: ApiBlock[] = []
    for (const id of ids) {
      const rec = this.store.cached(id)
      if (!rec || rec.delivered) continue
      rec.delivered = true
      void this.persist(rec).catch(() => undefined)
      blocks.push({ type: 'text', text: this.notificationText(rec) })
    }
    return blocks
  }

  private removeFromInbox(id: string): void {
    for (const [k, ids] of this.inbox) {
      const rest = ids.filter((x) => x !== id)
      if (rest.length) this.inbox.set(k, rest)
      else this.inbox.delete(k)
    }
  }

  private worktreeNote(rec: SubagentRecord): string {
    const w = rec.worktree
    if (!w || w.state !== 'active') return ''
    return `\nIts changes are in the isolated worktree ${w.path} (branch ${w.branch}). Review them with agent_changes and apply them with agent_integrate (or remove them with agent_discard).`
  }

  private notificationText(rec: SubagentRecord): string {
    const head = `Background subagent "${rec.description}" (${rec.model}, ${rec.strategy}) ${rec.status} after ${rec.steps} steps (${fmtCost(rec.cost)}).`
    const body = rec.status === 'completed' ? `Report:\n${truncateMiddle(rec.report ?? '(no report)', 30_000)}` : `Error: ${rec.error ?? rec.status}\n${rec.report ? `Partial report:\n${truncateMiddle(rec.report, 20_000)}` : ''}`
    return `<subagent-result agent_id="${rec.id}" status="${rec.status}" description="${attr(rec.description)}">\n${head}${this.worktreeNote(rec)}\n\n${body}\n</subagent-result>`
  }

  private resultOutput(rec: SubagentRecord): ToolOutput {
    const head = `Subagent ${rec.id} ("${rec.description}", ${rec.model}) ${rec.status} after ${rec.steps} steps (${fmtCost(rec.cost)}).`
    if (rec.status === 'completed') return { content: `${head}${this.worktreeNote(rec)}\n\nReport:\n${truncateMiddle(rec.report ?? '(the subagent returned no text)', 30_000)}`, meta: { agentId: rec.id } }
    return {
      content: `${head}\nError: ${rec.error ?? rec.status}${this.worktreeNote(rec)}${rec.report ? `\n\nPartial report:\n${truncateMiddle(rec.report, 20_000)}` : ''}`,
      isError: true,
      meta: { agentId: rec.id, status: rec.status === 'cancelled' || rec.status === 'interrupted' ? 'interrupted' : 'error' }
    }
  }

  private statusLine(r: SubagentRecord): string {
    const extra = r.waitingFor ? ` (waiting for ${r.waitingFor})` : ''
    return `- ${r.id} · ${r.status}${extra} · ${r.model} · ${r.strategy} · ${r.mode} · ${r.steps}/${r.maxSteps} steps · ${fmtCost(r.cost)} · "${r.description}"${r.parentId ? ` · parent ${r.parentId}` : ''}${r.error ? ` · ${r.error}` : ''}${r.lastActivity ? ` · now: ${r.lastActivity}` : ''}`
  }

  // ------------------------------------------------------------ tool operations

  private async status(caller: CallerContext, id?: string): Promise<ToolOutput> {
    if (id) {
      const rec = await this.store.get(id)
      if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
      let out = this.statusLine(rec)
      if (!ACTIVE_STATUSES.has(rec.status) && rec.mode === 'background' && !rec.delivered) {
        rec.delivered = true
        this.removeFromInbox(rec.id)
        await this.persist(rec)
        out += `\n\n${this.resultOutput(rec).content}`
      }
      return { content: out, meta: { agentId: rec.id } }
    }
    const all = (await this.store.listForSession(caller.sessionId)).filter((r) => this.authorized(caller, r))
    if (!all.length) return { content: 'You have no subagents.' }
    const { running, queued } = this.activeCount()
    const lines = all.map((r) => this.statusLine(r))
    const fresh: string[] = []
    for (const r of all) {
      if (ACTIVE_STATUSES.has(r.status) || r.mode !== 'background' || r.delivered) continue
      r.delivered = true
      this.removeFromInbox(r.id)
      await this.persist(r)
      fresh.push(this.resultOutput(r).content)
    }
    return { content: `Subagents (${running} running, ${queued} queued for a slot across Forge):\n${lines.join('\n')}${fresh.length ? `\n\nNew results:\n\n${fresh.join('\n\n---\n\n')}` : ''}` }
  }

  private async wait(caller: CallerContext, id: string, timeoutSeconds: number, signal: AbortSignal): Promise<ToolOutput> {
    const rec = await this.store.get(id)
    if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
    const l = this.live.get(id)
    if (l) {
      caller.slot?.suspend()
      caller.onWaiting?.(true)
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          l.done,
          new Promise<void>((r) => (timer = setTimeout(r, timeoutSeconds * 1000))),
          new Promise<void>((_r, rej) => {
            if (signal.aborted) rej(abortError())
            signal.addEventListener('abort', () => rej(abortError()), { once: true })
          })
        ])
      } finally {
        clearTimeout(timer)
        caller.onWaiting?.(false)
        await caller.slot?.resume(signal).catch(() => undefined)
      }
      if (this.live.has(id)) return { content: `Subagent ${id} is still ${rec.status} after ${timeoutSeconds}s.\n${this.statusLine(rec)}\nKeep working and check again later, or wait again.`, meta: { agentId: id } }
    }
    rec.delivered = true
    this.removeFromInbox(id)
    await this.persist(rec)
    return this.resultOutput(rec)
  }

  private async cancelTool(caller: CallerContext, id: string): Promise<ToolOutput> {
    const rec = await this.store.get(id)
    if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
    const l = this.live.get(id)
    if (!l) return { content: `Subagent ${id} already ended (${rec.status}).`, meta: { agentId: id } }
    this.cancel(id)
    await l.done
    rec.delivered = true
    this.removeFromInbox(id)
    await this.persist(rec)
    return { content: `Cancelled subagent ${id}. Its history${rec.worktree ? ' and worktree are' : ' is'} kept.`, meta: { agentId: id } }
  }

  private editsSummary(rec: SubagentRecord): string {
    const rows: string[] = []
    for (const [, meta] of Object.entries(rec.toolMeta)) {
      if (meta.status === 'ok' && meta.diff && meta.path) rows.push(meta.diff)
    }
    return rows.length ? truncateMiddle(rows.join('\n'), 30_000) : 'This subagent made no file edits.'
  }

  private async changes(caller: CallerContext, id: string): Promise<ToolOutput> {
    const rec = await this.store.get(id)
    if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
    if (rec.worktree && rec.worktree.state !== 'discarded' && rec.worktree.state !== 'integrated') {
      const [stat, diff] = await Promise.all([worktreeDiff(rec.worktree, { stat: true }), worktreeDiff(rec.worktree)])
      return {
        content: `Worktree ${rec.worktree.path} (branch ${rec.worktree.branch}, state ${rec.worktree.state}) compared with where it started:\n${stat.trim() || 'No changes.'}\n\n${truncateMiddle(diff, 40_000)}`,
        meta: { agentId: id }
      }
    }
    if (rec.worktree) return { content: `The worktree of ${id} was already ${rec.worktree.state}.`, meta: { agentId: id } }
    return { content: `Subagent ${id} worked in the shared folder (${rec.strategy}). File edits it made:\n${this.editsSummary(rec)}`, meta: { agentId: id } }
  }

  private async integrate(caller: CallerContext, id: string, approve: (ask: ApprovalAsk) => Promise<boolean>): Promise<ToolOutput> {
    const rec = await this.store.get(id)
    if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
    const w = rec.worktree
    if (!w) return err(`Subagent ${id} did not use a worktree; its edits are already in the project folder.`)
    if (this.live.has(id)) return err(`Subagent ${id} is still running. Wait for it (agent_wait) before integrating.`)
    if (w.state === 'integrated' || w.state === 'discarded') return err(`The worktree of ${id} was already ${w.state}.`)
    const diff = await worktreeDiff(w)
    if (!diff.trim()) return { content: `Subagent ${id} made no changes; nothing to integrate.`, meta: { agentId: id } }
    const ok = await approve({ summary: `Integrate the changes of subagent "${rec.description}" into ${w.repoRoot}`, diff: diff.length > 200_000 ? diff.slice(0, 200_000) + '\n… (diff truncated)' : diff })
    if (!ok) return { content: 'The user denied integrating these changes.', isError: true, meta: { agentId: id, status: 'denied' } }
    const guard = this.host.coord.beginWrite(w.repoRoot, caller.agent)
    if ('error' in guard) return err(guard.error)
    try {
      const r = await integrateWorktree(w)
      rec.worktree = { ...w, state: r.ok ? 'integrated' : 'conflict', ...(r.ok ? {} : { conflictFiles: r.conflicts }) }
      await this.persist(rec)
      return r.ok ? { content: r.message, meta: { agentId: id } } : { content: `${r.message}\nThe worktree is kept at ${w.path} (branch ${w.branch}). Resolve the conflicts by editing the files yourself (agent_changes shows the full diff), then agent_discard the worktree.`, isError: true, meta: { agentId: id } }
    } finally {
      guard.release()
    }
  }

  private async discard(caller: CallerContext, id: string, approve: (ask: ApprovalAsk) => Promise<boolean>): Promise<ToolOutput> {
    const rec = await this.store.get(id)
    if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
    const w = rec.worktree
    if (!w) return err(`Subagent ${id} has no worktree.`)
    if (this.live.has(id)) return err(`Subagent ${id} is still running. Cancel it first.`)
    if (w.state === 'integrated' || w.state === 'discarded') return { content: `The worktree of ${id} was already ${w.state}.`, meta: { agentId: id } }
    const ok = await approve({ summary: `Remove the worktree of subagent "${rec.description}" (its work is committed to branch ${w.branch} first)` })
    if (!ok) return { content: 'The user denied removing the worktree.', isError: true, meta: { agentId: id, status: 'denied' } }
    const r = await removeWorktree(w, { deleteBranch: false, commitMessage: `Forge subagent ${id}: ${rec.description}` })
    rec.worktree = { ...w, state: 'discarded' }
    await this.persist(rec)
    return { content: `Removed the worktree. ${r.committed ? `The subagent's work is preserved on branch ${w.branch}.` : 'It had no uncommitted changes.'} Delete the branch with git branch -D ${w.branch} if you no longer need it.`, meta: { agentId: id } }
  }

  private async retry(caller: CallerContext, id: string, mode: DelegationMode, signal: AbortSignal): Promise<ToolOutput> {
    const rec = await this.store.get(id)
    if (!this.authorized(caller, rec)) return err(`No subagent ${id} that you can access.`)
    if (!['failed', 'cancelled', 'interrupted'].includes(rec.status)) return err(`Only failed, cancelled or interrupted subagents can be retried (${id} is ${rec.status}).`)
    const route = await this.resolveModel(rec.model, undefined, caller, this.host.deps.settings.get().subagents)
    if ('error' in route) return err(route.error)
    if (route.profileId !== rec.profileId) return err('The billing profile for this retry changed. Start a new delegation explicitly instead.')
    const retryCaller = { ...caller, allowedTools: rec.toolAllowlist ? rec.toolAllowlist.filter(t => !caller.allowedTools || caller.allowedTools.includes(t)) : caller.allowedTools }
    return this.spawn(retryCaller, { description: rec.description, prompt: rec.prompt, model: rec.model, effort: rec.effort, mode, strategy: rec.strategy, agentType: rec.agentType ?? undefined }, signal, rec.id)
  }

  // ------------------------------------------------------------ control

  /** Stop one agent and its descendants (unrelated agents keep running). */
  cancel(id: string): void {
    const l = this.live.get(id)
    if (!l) return
    l.abort.abort()
    for (const c of [...this.live.values()]) if (c.parentKey === id) this.cancel(c.rec.id)
  }

  usesProfile(profileId: string): boolean {
    return [...this.live.values()].some(l => l.rec.profileId === profileId)
  }

  cancelSession(sessionId: string): void {
    for (const l of [...this.live.values()]) if (l.rec.sessionId === sessionId) l.abort.abort()
  }

  cancelAll(): void {
    for (const l of [...this.live.values()]) l.abort.abort()
  }

  // ------------------------------------------------------------ UI / IPC

  async list(sessionId: string): Promise<SubagentSummary[]> {
    return (await this.store.listForSession(sessionId)).map(toSummary)
  }

  async get(id: string): Promise<SubagentRecord | null> {
    return this.store.get(id)
  }

  /** Retry from the UI: runs in the background under the main agent, which receives the report. */
  async uiRetry(id: string): Promise<SubagentSummary> {
    const rec = await this.store.get(id)
    if (!rec) throw new Error('Subagent not found.')
    const session = await this.host.deps.sessions.get(rec.sessionId)
    if (!session?.projectDir) throw new Error('The session has no project folder.')
    const caller: CallerContext = {
      sessionId: rec.sessionId,
      agent: { id: null, key: this.mainKey(rec.sessionId), label: 'the main agent', isMain: true, depth: 0 },
      toolUseId: null,
      workDir: session.projectDir,
      mainProjectDir: session.projectDir,
      model: session.model,
      profileId: session.profileId ?? null
    }
    const out = await this.retry(caller, id, 'background', new AbortController().signal)
    if (out.isError || !out.meta?.agentId) throw new Error(out.content)
    const fresh = await this.store.get(out.meta.agentId)
    return toSummary(fresh!)
  }

  async uiCancel(id: string): Promise<void> {
    this.cancel(id)
  }

  /** The user clicked "Discard worktree" (after a confirmation dialog in the UI). */
  async uiDiscard(id: string): Promise<SubagentSummary> {
    const rec = await this.store.get(id)
    if (!rec) throw new Error('Subagent not found.')
    const caller: CallerContext = { sessionId: rec.sessionId, agent: { id: null, key: this.mainKey(rec.sessionId), label: 'the user', isMain: true, depth: 0 }, toolUseId: null, workDir: null, mainProjectDir: null, model: rec.model, profileId: rec.profileId }
    const out = await this.discard(caller, id, async () => true)
    if (out.isError) throw new Error(out.content)
    return toSummary((await this.store.get(id))!)
  }

  async gitView(id: string): Promise<SubagentGitView> {
    const rec = await this.store.get(id)
    if (!rec) throw new Error('Subagent not found.')
    const activity: SubagentGitView['gitActivity'] = []
    for (const m of rec.messages) {
      if (m.role !== 'assistant' || typeof m.content === 'string') continue
      for (const b of m.content) {
        if (b.type !== 'tool_use') continue
        const input = (b.input ?? {}) as Record<string, unknown>
        const name = String(b.name)
        const cmd = typeof input.command === 'string' ? input.command : ''
        if (name.startsWith('git_') || /(^|[\s;&|])git\s/.test(cmd) || name === 'agent_integrate') {
          activity.push({ tool: name, summary: cmd || name, ok: rec.toolMeta[String(b.id)]?.status === 'ok' })
        }
      }
    }
    const w = rec.worktree
    if (w && w.state !== 'discarded' && w.state !== 'integrated') {
      const [status, diff, log] = await Promise.all([gitStatus(w.path), worktreeDiff(w).catch((e: Error) => `error: ${e.message}`), gitLog(w.path, 15)])
      return { strategy: rec.strategy, worktree: w, status, diff, log, gitActivity: activity }
    }
    return { strategy: rec.strategy, worktree: w, status: null, diff: '', log: [], gitActivity: activity }
  }

  /** Session deleted: stop its agents; worktrees are removed but their work stays on their branches. */
  async deleteSession(sessionId: string): Promise<void> {
    this.cancelSession(sessionId)
    await Promise.all([...this.live.values()].filter((l) => l.rec.sessionId === sessionId).map((l) => l.done))
    for (const rec of await this.store.listForSession(sessionId)) {
      if (rec.worktree && rec.worktree.state !== 'integrated' && rec.worktree.state !== 'discarded') {
        await removeWorktree(rec.worktree, { deleteBranch: false, commitMessage: `Forge subagent ${rec.id}: ${rec.description}` }).catch(() => undefined)
      }
    }
    await this.store.deleteSession(sessionId)
  }

  strategyLabel(s: WorkStrategy): string {
    return s === 'worktree' ? 'isolated worktree' : s === 'serialized' ? 'serialized writer' : 'shared folder'
  }
}
