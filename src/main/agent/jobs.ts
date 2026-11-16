import { randomBytes } from 'node:crypto'
import { createWriteStream, mkdirSync, promises as fs, writeFileSync, type WriteStream } from 'node:fs'
import { join } from 'node:path'
import type { AgentEvent, ApiBlock, JobOutput, JobSettings, JobStatus, JobSummary } from '@shared/types'
import { readJson, writeFileAtomic } from '../store/fsutil'
import { commandEnv, killTree, killTreeSync, redactSecrets, shellFor, spawnSupervised, truncateMiddle, type Supervised, type SupervisedExit } from './exec'
import type { AgentIdentity, JobRunArgs, JobToolApi, ToolOutput } from './tools'

/**
 * Background command jobs: every process the agent starts with run_command is a managed job.
 *
 *  - The tool waits in the foreground for at most `timeout_seconds`. A command still running
 *    then is NOT killed: it keeps running as a background job and the tool call returns a
 *    result with its job id, so the agent loop is never blocked by a process that does not exit.
 *  - `max_runtime_seconds` is the real process deadline: the whole process tree is killed when
 *    it passes (extendable within the Settings cap).
 *  - When a job ends and its result was not handed to the agent yet, a notification is queued
 *    for the agent that launched it (or the main agent once that subagent ended). It is
 *    delivered at the next safe loop boundary, exactly once (the delivery flag is persisted).
 *  - Output is captured incrementally into bounded buffers and a bounded log file, with
 *    credentials redacted.
 *
 * Lifecycle policy: when Forge quits, running jobs are killed (their output can no longer be
 * captured) and recorded as interrupted. If Forge crashed, the records are reconciled at the
 * next start: anything still marked running becomes "interrupted" (Forge never claims a process
 * it no longer supervises is running, and never kills by a stale PID that may have been reused).
 */

const MEM_CAP = 1_000_000
const LOG_CAP = 20_000_000
const KEEP_ENDED = 300
const KEEP_BUFFERS = 40
const LINE_FLUSH = 8192
const KILL_WATCHDOG_MS = 6000
const ID_RE = /^job-[0-9a-f]{8}$/

export class JobLimitError extends Error {}

interface JobRecord extends JobSummary {
  /** "main:<sessionId>" or the launching subagent's id */
  ownerKey: string
  /** ended because the user stopped the run: don't start the idle agent for it */
  quiet: boolean
}

/** A bounded text buffer addressed by absolute character offsets. */
class OutBuf {
  text = ''
  dropped = 0

  get total(): number {
    return this.dropped + this.text.length
  }

  push(s: string): void {
    this.text += s
    if (this.text.length > MEM_CAP) {
      const cut = this.text.length - MEM_CAP
      this.text = this.text.slice(cut)
      this.dropped += cut
    }
  }

  read(offset: number | undefined, max: number): { text: string; offset: number; nextOffset: number; truncatedBefore: boolean } {
    const total = this.total
    const start = offset === undefined ? Math.max(this.dropped, total - max) : Math.max(this.dropped, Math.min(offset, total))
    // tail reads: is there earlier output that is not included; offset reads: was some of it dropped
    const truncatedBefore = offset === undefined ? start > 0 : offset < this.dropped
    const end = Math.min(total, start + max)
    return { text: this.text.slice(start - this.dropped, end - this.dropped), offset: start, nextOffset: end, truncatedBefore }
  }
}

/** Splits output into lines so secrets are redacted whole (not across chunk boundaries). */
class LineRedactor {
  private pending = ''
  constructor(
    private readonly secrets: () => readonly string[],
    private readonly out: (s: string) => void
  ) {}

  push(d: string): void {
    this.pending += d
    const i = this.pending.lastIndexOf('\n')
    if (i >= 0) {
      this.emit(this.pending.slice(0, i + 1))
      this.pending = this.pending.slice(i + 1)
    }
    if (this.pending.length > LINE_FLUSH) this.flush()
  }

  /** emit a partial line (e.g. a prompt without newline) */
  flush(): void {
    if (!this.pending) return
    const p = this.pending
    this.pending = ''
    this.emit(p)
  }

  private emit(s: string): void {
    this.out(redactSecrets(s, this.secrets()))
  }
}

interface Buffers {
  stdout: OutBuf
  stderr: OutBuf
  combined: OutBuf
}

interface LiveJob {
  rec: JobRecord
  sup: Supervised
  buf: Buffers
  red: { out: LineRedactor; err: LineRedactor }
  log: WriteStream | null
  logBytes: number
  deadline: NodeJS.Timeout | null
  done: Promise<void>
  resolveDone: () => void
  /** why the supervisor is killing it */
  killing: JobStatus | null
  onEnd: (() => void)[]
  lastEmittedChars: number
}

export interface JobManagerDeps {
  dataDir: string
  settings(): JobSettings
  emit(sessionId: string, ev: AgentEvent): void
  /** live credentials to redact from output (API keys, OAuth/MCP tokens) */
  secrets(): readonly string[]
  /** a job ended with a result its owner has not received: deliver it (routeKey = agent key) */
  onPending(sessionId: string, routeKey: string, quiet: boolean): void
  /** is this subagent currently running */
  isLiveAgent(agentId: string): boolean
  /** is `agentId` the agent `ancestorId` or nested below it */
  isWithin(agentId: string | null, ancestorId: string): boolean
}

const fmtSecs = (s: number): string => (s >= 3600 ? `${(s / 3600).toFixed(s % 3600 ? 1 : 0)}h` : s >= 60 ? `${Math.round(s / 60)}m` : `${s}s`)
const elapsedSec = (r: JobSummary): number => Math.round(((r.endedAt ?? Date.now()) - r.startedAt) / 1000)

export function toJobSummary(r: JobRecord): JobSummary {
  const out: Partial<JobRecord> = { ...r }
  delete out.ownerKey
  delete out.quiet
  return out as JobSummary
}

export class JobManager {
  private records = new Map<string, JobRecord>()
  private live = new Map<string, LiveJob>()
  /** output of recently ended jobs (older ones are read from their log file) */
  private ended = new Map<string, Buffers>()
  /**
   * Tool calls currently blocked on a job (foreground wait, command_wait), by job id. Kept apart
   * from the live entry so a job that ends is still "claimed" until its waiter has resumed and
   * taken the result (no notification can be drained for it in between).
   */
  private waiters = new Map<string, number>()
  private readonly dir: string
  private saveChain: Promise<void> = Promise.resolve()
  private ticker: NodeJS.Timeout | null = null
  shuttingDown = false

  constructor(private readonly deps: JobManagerDeps) {
    this.dir = join(deps.dataDir, 'jobs')
  }

  private get indexPath(): string {
    return join(this.dir, 'index.json')
  }

  private logPath(id: string): string {
    if (!ID_RE.test(id)) throw new Error('invalid job id')
    return join(this.dir, `${id}.log`)
  }

  /** Startup reconciliation: nothing from a previous run is supervised any more. */
  async load(): Promise<JobSummary[]> {
    let saved: { jobs?: JobRecord[] } | null = null
    try {
      saved = await readJson<{ jobs?: JobRecord[] }>(this.indexPath)
    } catch {
      saved = null
    }
    const fixed: JobSummary[] = []
    for (const r of saved?.jobs ?? []) {
      if (!r || typeof r.id !== 'string' || !ID_RE.test(r.id)) continue
      if (r.status === 'running') {
        r.status = 'interrupted'
        r.endedAt ??= Date.now()
        r.error = 'Forge was closed while this job was running, so it is no longer managed (Forge stops its jobs when it quits). Its captured output is kept.'
        r.quiet = true
        fixed.push(toJobSummary(r))
      }
      this.records.set(r.id, r)
    }
    if (fixed.length) await this.save()
    return fixed
  }

  private save(): Promise<void> {
    // after shutdown() wrote the final state, an older snapshot must never replace it
    if (this.shuttingDown) return this.saveChain.catch(() => undefined)
    const data = JSON.stringify({ jobs: [...this.records.values()] })
    this.saveChain = this.saveChain.catch(() => undefined).then(() => writeFileAtomic(this.indexPath, data))
    return this.saveChain.catch(() => undefined)
  }

  private emitUpdate(r: JobRecord): void {
    this.deps.emit(r.sessionId, { type: 'job_update', job: toJobSummary(r) })
  }

  private prune(): void {
    const endedJobs = [...this.records.values()].filter((r) => r.status !== 'running').sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    for (const r of endedJobs.slice(0, Math.max(0, endedJobs.length - KEEP_ENDED))) {
      if (!r.delivered) continue
      this.records.delete(r.id)
      this.ended.delete(r.id)
      void fs.rm(this.logPath(r.id), { force: true }).catch(() => undefined)
    }
  }

  runningCount(): number {
    return this.live.size
  }

  get(id: string): JobSummary | null {
    const r = this.records.get(id)
    return r ? toJobSummary(r) : null
  }

  list(sessionId: string): JobSummary[] {
    return [...this.records.values()].filter((r) => r.sessionId === sessionId).sort((a, b) => a.startedAt - b.startedAt).map(toJobSummary)
  }

  isRunning(id: string): boolean {
    return this.live.has(id)
  }

  // ------------------------------------------------------------ start / end

  start(o: { sessionId: string; owner: AgentIdentity; command: string; cwd: string; toolUseId: string | null; foregroundTimeoutSec: number; maxRuntimeSec: number; background: boolean; onEnd?: () => void }): JobRecord {
    const s = this.deps.settings()
    if (this.shuttingDown) throw new JobLimitError('Forge is shutting down.')
    if (this.live.size >= s.maxConcurrentJobs) {
      throw new JobLimitError(`${this.live.size} commands are already running (the limit in Settings → Commands is ${s.maxConcurrentJobs}). Wait for one (command_wait) or stop one (command_kill) first.`)
    }
    let id: string
    do id = `job-${randomBytes(4).toString('hex')}`
    while (this.records.has(id))
    const rec: JobRecord = {
      id,
      sessionId: o.sessionId,
      agentId: o.owner.id,
      agentLabel: o.owner.isMain ? 'main agent' : o.owner.label,
      ownerKey: o.owner.key,
      command: o.command,
      cwd: o.cwd,
      toolUseId: o.toolUseId,
      status: 'running',
      pid: null,
      startedAt: Date.now(),
      endedAt: null,
      exitCode: null,
      foregroundTimeoutSec: o.foregroundTimeoutSec,
      maxRuntimeSec: o.maxRuntimeSec,
      background: o.background,
      error: null,
      outputChars: 0,
      delivered: false,
      quiet: false
    }
    const buf: Buffers = { stdout: new OutBuf(), stderr: new OutBuf(), combined: new OutBuf() }
    let live: LiveJob | null = null
    const write = (stream: 'stdout' | 'stderr', text: string): void => {
      buf[stream].push(text)
      buf.combined.push(text)
      rec.outputChars += text.length
      if (live?.log && live.logBytes < LOG_CAP) {
        const b = Buffer.byteLength(text)
        live.logBytes += b
        live.log.write(live.logBytes > LOG_CAP ? '\n[log truncated: the output limit was reached]\n' : text)
      }
    }
    const red = { out: new LineRedactor(this.deps.secrets, (t) => write('stdout', t)), err: new LineRedactor(this.deps.secrets, (t) => write('stderr', t)) }
    const sh = shellFor(o.command)
    let sup: Supervised
    try {
      sup = spawnSupervised(sh.file, sh.args, { cwd: o.cwd, env: commandEnv() }, { stdout: (d) => red.out.push(d), stderr: (d) => red.err.push(d) })
    } catch (err) {
      throw new Error(`Could not start the command: ${(err as Error).message}`)
    }
    rec.pid = sup.pid
    let resolveDone!: () => void
    const done = new Promise<void>((r) => (resolveDone = r))
    let log: WriteStream | null = null
    try {
      mkdirSync(this.dir, { recursive: true })
      log = createWriteStream(this.logPath(id), { flags: 'w' })
      log.on('error', () => {
        if (live) live.log = null
      })
    } catch {
      log = null
    }
    live = { rec, sup, buf, red, log, logBytes: 0, deadline: null, done, resolveDone, killing: null, onEnd: o.onEnd ? [o.onEnd] : [], lastEmittedChars: 0 }
    this.records.set(id, rec)
    this.live.set(id, live)
    this.armDeadline(live)
    void sup.done.then((exit) => this.finish(live!, exit))
    this.ensureTicker()
    void this.save()
    this.emitUpdate(rec)
    return rec
  }

  private armDeadline(l: LiveJob): void {
    if (l.deadline) clearTimeout(l.deadline)
    const ms = l.rec.startedAt + l.rec.maxRuntimeSec * 1000 - Date.now()
    l.deadline = setTimeout(() => void this.terminate(l.rec.id, 'timed_out'), Math.max(0, ms))
  }

  /** live output-size updates for the UI, at most once a second */
  private ensureTicker(): void {
    if (this.ticker) return
    this.ticker = setInterval(() => {
      if (!this.live.size) {
        clearInterval(this.ticker!)
        this.ticker = null
        return
      }
      for (const l of this.live.values()) {
        if (l.rec.outputChars !== l.lastEmittedChars) {
          l.lastEmittedChars = l.rec.outputChars
          this.emitUpdate(l.rec)
        }
      }
    }, 1000)
    this.ticker.unref?.()
  }

  private finish(l: LiveJob, exit: SupervisedExit): void {
    const rec = l.rec
    if (rec.status !== 'running') return
    if (l.deadline) clearTimeout(l.deadline)
    l.red.out.flush()
    l.red.err.flush()
    rec.endedAt = Date.now()
    rec.exitCode = exit.code
    if (l.killing) rec.status = l.killing
    else if (exit.spawnError) rec.status = 'failed'
    else rec.status = exit.code === 0 ? 'completed' : 'failed'
    if (exit.spawnError) rec.error = `Could not start the command: ${exit.spawnError}`
    else if (rec.status === 'timed_out') rec.error = `Exceeded its maximum runtime of ${fmtSecs(rec.maxRuntimeSec)} and was terminated (with its child processes).`
    else if (rec.status === 'cancelled') rec.error ??= 'Cancelled; the process and its child processes were terminated.'
    else if (rec.status === 'interrupted') rec.error ??= 'Forge was closed while this job was running; it was stopped.'
    else if (rec.status === 'failed' && exit.code === null) rec.error = `Ended without an exit code${exit.signal ? ` (signal ${exit.signal})` : ''}.`
    try {
      l.log?.end()
    } catch {
      /* ignore */
    }
    this.live.delete(rec.id)
    this.ended.set(rec.id, l.buf)
    while (this.ended.size > KEEP_BUFFERS) this.ended.delete(this.ended.keys().next().value!)
    for (const f of l.onEnd.splice(0)) {
      try {
        f()
      } catch {
        /* ignore */
      }
    }
    this.prune()
    void this.save()
    this.emitUpdate(rec)
    l.resolveDone()
    if (!rec.delivered && !this.waiters.get(rec.id) && !this.shuttingDown) this.deps.onPending(rec.sessionId, this.route(rec), rec.quiet)
  }

  /** Kill a running job's whole process tree. Bounded: settles even if the OS never reports the exit. */
  async terminate(id: string, reason: 'cancelled' | 'timed_out' | 'interrupted', opts: { quiet?: boolean; note?: string } = {}): Promise<JobSummary | null> {
    const l = this.live.get(id)
    if (!l) return this.get(id)
    l.killing ??= reason
    if (opts.quiet) l.rec.quiet = true
    if (opts.note) l.rec.error = opts.note
    await killTree(l.sup.pid)
    const watchdog = setTimeout(() => l.sup.forceSettle(), KILL_WATCHDOG_MS)
    await l.done
    clearTimeout(watchdog)
    return this.get(id)
  }

  /**
   * Block (bounded) until the job ends, the time passes or the signal aborts. While someone
   * waits, a finishing job is handed to that waiter instead of being queued as a notification:
   * when it ended, its result is claimed (marked delivered) for the caller before the wait is
   * released, so it can never also be drained as a notification. Callers must return the
   * final output of an ended job.
   */
  async waitFor(id: string, ms: number, signal?: AbortSignal): Promise<JobSummary | null> {
    const l = this.live.get(id)
    if (!l) return this.get(id)
    this.waiters.set(id, (this.waiters.get(id) ?? 0) + 1)
    let timer: NodeJS.Timeout | undefined
    let onAbort: (() => void) | undefined
    try {
      await Promise.race([
        l.done,
        new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, ms)))),
        new Promise<void>((r) => {
          if (!signal) return
          if (signal.aborted) return r()
          onAbort = r
          signal.addEventListener('abort', onAbort, { once: true })
        })
      ])
    } finally {
      clearTimeout(timer)
      if (onAbort) signal?.removeEventListener('abort', onAbort)
      // ended while we waited: the result is this caller's (claimed before the wait is released)
      if (l.rec.status !== 'running') this.markDelivered(id)
      const left = (this.waiters.get(id) ?? 1) - 1
      if (left > 0) this.waiters.set(id, left)
      else this.waiters.delete(id)
    }
    return this.get(id)
  }

  /** Kill a job on behalf of a tool call that returns its result (claimed: never also notified). */
  private async terminateClaimed(id: string, reason: 'cancelled', opts: { quiet?: boolean; note?: string }): Promise<JobSummary | null> {
    this.waiters.set(id, (this.waiters.get(id) ?? 0) + 1)
    try {
      const r = await this.terminate(id, reason, opts)
      if (r && r.status !== 'running') this.markDelivered(id)
      return r
    } finally {
      const left = (this.waiters.get(id) ?? 1) - 1
      if (left > 0) this.waiters.set(id, left)
      else this.waiters.delete(id)
    }
  }

  markDelivered(id: string): void {
    const r = this.records.get(id)
    if (!r || r.delivered || r.status === 'running') return
    r.delivered = true
    void this.save()
    this.emitUpdate(r)
  }

  markBackground(id: string): void {
    const r = this.records.get(id)
    if (!r || r.background) return
    r.background = true
    void this.save()
    this.emitUpdate(r)
  }

  /** Change a running job's maximum runtime (seconds from its start), within the Settings cap. */
  extend(id: string, maxRuntimeSec: number): JobSummary {
    const l = this.live.get(id)
    const r = this.records.get(id)
    if (!r) throw new Error(`No job ${id}.`)
    if (!l) throw new Error(`Job ${id} already ended (${r.status}).`)
    const cap = this.deps.settings().maxRuntimeCapSeconds
    const want = Math.round(maxRuntimeSec)
    if (!Number.isFinite(want) || want < 1) throw new Error('The maximum runtime must be a positive number of seconds.')
    if (want > cap) throw new Error(`${want}s is above the maximum runtime allowed in Settings → Commands (${cap}s).`)
    if (r.startedAt + want * 1000 <= Date.now()) throw new Error(`Job ${id} has already run for ${elapsedSec(r)}s; choose a longer maximum runtime.`)
    r.maxRuntimeSec = want
    this.armDeadline(l)
    void this.save()
    this.emitUpdate(r)
    return toJobSummary(r)
  }

  // ------------------------------------------------------------ output

  private flushPartial(id: string): void {
    const l = this.live.get(id)
    l?.red.out.flush()
    l?.red.err.flush()
  }

  async output(id: string, opts: { stream?: 'combined' | 'stdout' | 'stderr'; offset?: number; maxChars?: number } = {}): Promise<JobOutput> {
    const r = this.records.get(id)
    if (!r) throw new Error(`No job ${id}.`)
    this.flushPartial(id)
    const max = Math.max(100, Math.min(opts.maxChars ?? 20_000, 200_000))
    const bufs = this.live.get(id)?.buf ?? this.ended.get(id)
    if (bufs) {
      const b = bufs[opts.stream ?? 'combined']
      return { ...b.read(opts.offset, max), total: b.total, status: r.status }
    }
    // older job: its combined output log on disk
    const b = new OutBuf()
    try {
      const fh = await fs.open(this.logPath(id), 'r')
      try {
        const st = await fh.stat()
        const len = Math.min(st.size, MEM_CAP)
        const data = Buffer.alloc(len)
        await fh.read(data, 0, len, st.size - len)
        b.dropped = st.size - len
        b.push(data.toString('utf8'))
      } finally {
        await fh.close()
      }
    } catch {
      /* no log */
    }
    return { ...b.read(opts.offset, max), total: b.total, status: r.status }
  }

  private async tail(id: string, chars: number): Promise<string> {
    const o = await this.output(id, { maxChars: chars })
    return o.text
  }

  // ------------------------------------------------------------ notifications

  /** the agent that should receive a job's result: its launcher while it runs, else the main agent */
  private route(r: JobRecord): string {
    if (r.agentId && this.deps.isLiveAgent(r.agentId)) return r.ownerKey
    return `main:${r.sessionId}`
  }

  private pending(key: string): JobRecord[] {
    return [...this.records.values()].filter((r) => !r.delivered && r.status !== 'running' && !this.waiters.get(r.id) && this.route(r) === key)
  }

  pendingCount(key: string, loudOnly = false): number {
    return this.pending(key).filter((r) => !loudOnly || !r.quiet).length
  }

  /** Completed-job notifications for this agent, each handed over exactly once. */
  async drainInbox(key: string): Promise<ApiBlock[]> {
    const list = this.pending(key).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    if (!list.length) return []
    // claim them all before any await, so a concurrent drain can never deliver one twice
    for (const r of list) r.delivered = true
    const blocks: ApiBlock[] = []
    for (const r of list) {
      blocks.push({ type: 'text', text: await this.notificationText(r) })
      this.emitUpdate(r)
    }
    await this.save()
    return blocks
  }

  headline(r: JobSummary): string {
    switch (r.status) {
      case 'completed':
        return `Background job ${r.id} completed successfully. Exit code 0.`
      case 'failed':
        return `Background job ${r.id} failed.${r.exitCode !== null ? ` Exit code ${r.exitCode}.` : ''}${r.error ? ` ${r.error}` : ''} Use command_output to inspect the failure.`
      case 'timed_out':
        return `Background job ${r.id} exceeded its maximum runtime (${fmtSecs(r.maxRuntimeSec)}) and was terminated.`
      case 'cancelled':
        return `Background job ${r.id} was cancelled.`
      case 'interrupted':
        return `Background job ${r.id} was interrupted: ${r.error ?? 'Forge stopped supervising it.'}`
      default:
        return `Background job ${r.id} is running.`
    }
  }

  private async notificationText(r: JobRecord): Promise<string> {
    const tail = (await this.tail(r.id, 3000)).trimEnd()
    return `<background-job job_id="${r.id}" status="${r.status}">\n${this.headline(r)}\nCommand: ${r.command.slice(0, 500)}\nRan for ${fmtSecs(elapsedSec(r))} (started by ${r.agentLabel}).${tail ? `\nLast output:\n${tail}` : '\n(no output)'}\n</background-job>`
  }

  // ------------------------------------------------------------ bulk control

  /** Stop pressed: apply the stop policy to the session's running jobs. */
  async stopForSession(sessionId: string): Promise<void> {
    if (this.deps.settings().stopPolicy !== 'kill') return
    await Promise.all([...this.live.values()].filter((l) => l.rec.sessionId === sessionId).map((l) => this.terminate(l.rec.id, 'cancelled', { quiet: true, note: 'Cancelled because the run was stopped (Settings → Commands → when a run is stopped: kill its jobs).' })))
  }

  /** A subagent was cancelled: apply the stop policy to the jobs it (or its children) started. */
  async stopForAgent(agentId: string): Promise<void> {
    if (this.deps.settings().stopPolicy !== 'kill') return
    await Promise.all([...this.live.values()].filter((l) => this.deps.isWithin(l.rec.agentId, agentId)).map((l) => this.terminate(l.rec.id, 'cancelled', { quiet: true, note: 'Cancelled because the subagent that started it was stopped.' })))
  }

  async deleteSession(sessionId: string): Promise<void> {
    await Promise.all([...this.live.values()].filter((l) => l.rec.sessionId === sessionId).map((l) => this.terminate(l.rec.id, 'cancelled', { quiet: true })))
    for (const r of [...this.records.values()]) {
      if (r.sessionId !== sessionId) continue
      this.records.delete(r.id)
      this.ended.delete(r.id)
      await fs.rm(this.logPath(r.id), { force: true }).catch(() => undefined)
    }
    await this.save()
  }

  /** App quit: kill every managed process tree synchronously and record it. */
  shutdown(): void {
    this.shuttingDown = true
    if (this.ticker) clearInterval(this.ticker)
    killTreeSync([...this.live.values()].map((l) => l.sup.pid))
    for (const l of this.live.values()) {
      l.killing = 'interrupted'
      l.rec.quiet = true
      l.sup.forceSettle()
      if (l.deadline) clearTimeout(l.deadline)
      l.red.out.flush()
      l.red.err.flush()
      l.rec.status = 'interrupted'
      l.rec.endedAt = Date.now()
      l.rec.error = 'Forge was closed while this job was running; it was stopped.'
      try {
        l.log?.end()
      } catch {
        /* ignore */
      }
    }
    for (const l of this.live.values()) l.resolveDone()
    this.live.clear()
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(this.indexPath, JSON.stringify({ jobs: [...this.records.values()] }))
    } catch {
      /* best effort */
    }
    // A save queued before shutdown may still be in flight and would land after the synchronous
    // write above with records still marked running: write the final state again after it.
    const final = JSON.stringify({ jobs: [...this.records.values()] })
    this.saveChain = this.saveChain.catch(() => undefined).then(() => writeFileAtomic(this.indexPath, final))
    this.saveChain.catch(() => undefined)
  }

  // ------------------------------------------------------------ tool API

  private canAccess(sessionId: string, agent: AgentIdentity, r: JobRecord | undefined): r is JobRecord {
    if (!r || r.sessionId !== sessionId) return false
    if (agent.isMain) return true
    return r.agentId === agent.id || this.deps.isWithin(r.agentId, agent.id!)
  }

  private statusText(r: JobSummary): string {
    const lines = [
      `Job ID: ${r.id}`,
      `Status: ${r.status}`,
      `Command: ${r.command}`,
      `Started by: ${r.agentLabel}`,
      `Working directory: ${r.cwd}`,
      `Elapsed: ${fmtSecs(elapsedSec(r))}`,
      `Maximum runtime: ${fmtSecs(r.maxRuntimeSec)}${r.status === 'running' ? ` (terminated after that unless extended with command_extend_timeout)` : ''}`,
      `Exit code: ${r.exitCode ?? (r.status === 'running' ? '(still running)' : 'none')}`,
      `Output so far: ${r.outputChars} characters`
    ]
    if (r.error) lines.push(`Note: ${r.error}`)
    return lines.join('\n')
  }

  /** The tool operations of one agent (ownership enforced: subagents see their own jobs and their children's). */
  toolApi(sessionId: string, agent: AgentIdentity): JobToolApi {
    const find = (id: string): JobRecord | undefined => {
      const r = this.records.get(id)
      return this.canAccess(sessionId, agent, r) ? r : undefined
    }
    const notFound = (id: string): ToolOutput => ({ content: `No background job ${id} that you can access. Use command_list to see your jobs.`, isError: true })
    const finalOutput = async (r: JobSummary, header?: string): Promise<ToolOutput> => {
      // claim the result before any await (no notification for it can be queued after this)
      this.markDelivered(r.id)
      const out = await this.output(r.id, { stream: 'stdout', maxChars: 15_000 })
      const err = await this.output(r.id, { stream: 'stderr', maxChars: 15_000 })
      const parts: string[] = []
      if (header) parts.push(header)
      if (out.text.trim()) parts.push(`${out.truncatedBefore || out.offset > 0 ? '[earlier output omitted; use command_output with an offset]\n' : ''}${out.text.trimEnd()}`)
      if (err.text.trim()) parts.push(`[stderr]\n${err.text.trimEnd()}`)
      if (r.status === 'timed_out') parts.push(`[terminated: exceeded the maximum runtime of ${r.maxRuntimeSec}s]`)
      if (r.status === 'cancelled') parts.push('[stopped]')
      parts.push(`[exit code: ${r.exitCode ?? 'none'}]`)
      this.markDelivered(r.id)
      return { content: truncateMiddle(parts.join('\n\n')), isError: r.status !== 'completed', meta: { jobId: r.id } }
    }
    const limits = (): JobSettings => this.deps.settings()

    return {
      limits,
      run: async (a: JobRunArgs, signal: AbortSignal, onEnd?: () => void): Promise<ToolOutput> => {
        const s = limits()
        const fg = Math.min(a.timeoutSeconds ?? s.defaultForegroundSeconds, s.maxForegroundSeconds)
        const maxRt = a.maxRuntimeSeconds ?? Math.min(s.maxRuntimeCapSeconds, Math.max(s.defaultMaxRuntimeSeconds, fg))
        if (maxRt > s.maxRuntimeCapSeconds) {
          onEnd?.()
          return { content: `max_runtime_seconds ${maxRt} is above the limit in Settings → Commands (${s.maxRuntimeCapSeconds}s).`, isError: true }
        }
        let rec: JobRecord
        try {
          rec = this.start({ sessionId, owner: agent, command: a.command, cwd: a.cwd, toolUseId: a.toolUseId, foregroundTimeoutSec: fg, maxRuntimeSec: maxRt, background: !!a.background, onEnd })
        } catch (err) {
          onEnd?.()
          return { content: (err as Error).message, isError: true }
        }
        if (a.background) {
          return {
            content: `Background job started\nJob ID: ${rec.id}\nStatus: running\nCommand: ${rec.command}\nMaximum runtime: ${fmtSecs(maxRt)}\n\nKeep working: you will be notified with a <background-job> message when it finishes. Use command_status, command_output, command_wait or command_kill with this id.`,
            meta: { jobId: rec.id }
          }
        }
        const r = await this.waitFor(rec.id, fg * 1000, signal)
        if (r && r.status !== 'running') return finalOutput(r)
        if (signal.aborted) {
          // the run was stopped while the command ran in the foreground: stop it too (as before)
          const k = await this.terminateClaimed(rec.id, 'cancelled', { quiet: true, note: 'Stopped by the user.' })
          return { ...(await finalOutput(k ?? r!)), meta: { jobId: rec.id, status: 'interrupted' } }
        }
        // Still running after the foreground wait: do NOT kill it; hand it to the background.
        this.markBackground(rec.id)
        this.flushPartial(rec.id)
        const tail = (await this.tail(rec.id, 4000)).trimEnd()
        return {
          content: `The command is still running after ${fg}s, so it was moved to the background (it was NOT stopped).\nJob ID: ${rec.id}\nStatus: running\nCommand: ${rec.command}\nMaximum runtime: ${fmtSecs(maxRt)} (then it is terminated; command_extend_timeout can change that)\n${tail ? `\nOutput so far (last lines):\n${tail}\n` : '\nNo output yet.\n'}\nContinue with other work: you will be notified with a <background-job> message when it finishes. Use command_wait to block on it (bounded), command_output for new output, command_kill to stop it.`,
          meta: { jobId: rec.id }
        }
      },
      status: async (id) => {
        const r = find(id)
        if (!r) return notFound(id)
        let text = this.statusText(r)
        if (r.status !== 'running' && !r.delivered) {
          text = `${this.headline(r)}\n\n${text}`
          this.markDelivered(r.id)
        }
        return { content: text, meta: { jobId: id } }
      },
      output: async (id, o) => {
        const r = find(id)
        if (!r) return notFound(id)
        const out = await this.output(id, o)
        const head = `Job ${id} (${out.status}) ${o.stream ?? 'combined'} output, characters ${out.offset}-${out.nextOffset} of ${out.total}${out.truncatedBefore ? ' (older output was dropped)' : ''}. next_offset=${out.nextOffset}`
        return { content: `${head}\n\n${out.text || '(no new output)'}`, meta: { jobId: id } }
      },
      wait: async (id, seconds, signal) => {
        const r = find(id)
        if (!r) return notFound(id)
        const fgMax = limits().maxForegroundSeconds
        const secs = Math.max(1, Math.min(seconds, fgMax))
        const after = await this.waitFor(id, secs * 1000, signal)
        if (after && after.status !== 'running') return finalOutput(after, this.headline(after))
        this.flushPartial(id)
        const tail = (await this.tail(id, 3000)).trimEnd()
        return { content: `Job ${id} is still running after waiting ${secs}s (it keeps running).\n${this.statusText(after ?? r)}${tail ? `\n\nLatest output:\n${tail}` : ''}`, meta: { jobId: id } }
      },
      kill: async (id) => {
        const r = find(id)
        if (!r) return notFound(id)
        if (r.status !== 'running') return { content: `Job ${id} already ended (${r.status}).`, meta: { jobId: id } }
        const k = await this.terminateClaimed(id, 'cancelled', { note: `Cancelled by ${agent.isMain ? 'the main agent' : agent.label}.` })
        return { content: `Background job ${id} was cancelled; its process and child processes were terminated.${k ? `\n\n${this.statusText(k)}` : ''}`, meta: { jobId: id } }
      },
      extend: async (id, seconds) => {
        const r = find(id)
        if (!r) return notFound(id)
        try {
          const j = this.extend(id, seconds)
          return { content: `Job ${id} may now run for up to ${fmtSecs(j.maxRuntimeSec)} in total (elapsed ${fmtSecs(elapsedSec(j))}).`, meta: { jobId: id } }
        } catch (err) {
          return { content: (err as Error).message, isError: true, meta: { jobId: id } }
        }
      },
      list: async (includeFinished) => {
        const all = [...this.records.values()].filter((r) => this.canAccess(sessionId, agent, r) && (includeFinished || r.status === 'running' || !r.delivered))
        if (!all.length) return { content: includeFinished ? 'You have no background jobs.' : 'No running jobs (pass include_finished for older ones).' }
        return {
          content: all
            .sort((a, b) => a.startedAt - b.startedAt)
            .slice(-50)
            .map((r) => `- ${r.id} · ${r.status}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ''} · ${fmtSecs(elapsedSec(r))} of max ${fmtSecs(r.maxRuntimeSec)} · ${r.agentLabel} · ${r.command.slice(0, 160)}`)
            .join('\n')
        }
      }
    }
  }
}
