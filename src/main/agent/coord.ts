import { resolve } from 'node:path'

function abortError(): Error {
  return Object.assign(new Error('aborted'), { name: 'AbortError' })
}

/**
 * Counting semaphore whose limit is read live from settings. Waiters can be aborted, and are
 * served in FIFO order. Used for the "maximum simultaneous subagents" setting.
 */
export class Semaphore {
  private active = 0
  private queue: { resolve: () => void; reject: (e: Error) => void; signal?: AbortSignal; onAbort?: () => void }[] = []

  constructor(private readonly limit: () => number) {}

  get running(): number {
    return this.active
  }

  get waiting(): number {
    return this.queue.length
  }

  /** Resolves with a release function once a slot is free. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(abortError())
    return new Promise((resolvePromise, reject) => {
      const grant = (): void => {
        this.active++
        let released = false
        resolvePromise(() => {
          if (released) return
          released = true
          this.active--
          this.pump()
        })
      }
      if (this.active < Math.max(1, this.limit()) && this.queue.length === 0) return grant()
      const entry = { resolve: grant, reject, signal, onAbort: undefined as (() => void) | undefined }
      entry.onAbort = () => {
        this.queue = this.queue.filter((q) => q !== entry)
        reject(abortError())
      }
      signal?.addEventListener('abort', entry.onAbort, { once: true })
      this.queue.push(entry)
    })
  }

  /** Re-check the queue (e.g. after the limit was raised in Settings). */
  pump(): void {
    while (this.queue.length && this.active < Math.max(1, this.limit())) {
      const next = this.queue.shift()!
      if (next.onAbort) next.signal?.removeEventListener('abort', next.onAbort)
      next.resolve()
    }
  }
}

/**
 * Shared API back-off per profile. When one agent is rate limited (429) or the API is
 * overloaded (529) even after the SDK's own retries, every agent using that profile (the main
 * agent and all its subagents) waits until the back-off ends instead of hammering the API.
 */
export class RateGate {
  private until = new Map<string, number>()

  /** milliseconds until requests on this profile may start again (0 = now) */
  remaining(profile: string | null): number {
    return Math.max(0, (this.until.get(profile ?? '') ?? 0) - Date.now())
  }

  /** Extend the back-off for this profile (never shortens one that is already longer). */
  pause(profile: string | null, ms: number): void {
    const k = profile ?? ''
    this.until.set(k, Math.max(this.until.get(k) ?? 0, Date.now() + ms))
  }

  /** Wait out the current back-off (abortable). Loops if another agent extends it meanwhile. */
  async wait(profile: string | null, signal: AbortSignal): Promise<void> {
    for (let ms = this.remaining(profile); ms > 0; ms = this.remaining(profile)) {
      await new Promise<void>((resolveWait, reject) => {
        if (signal.aborted) return reject(abortError())
        const onAbort = (): void => {
          clearTimeout(t)
          reject(abortError())
        }
        const t = setTimeout(() => {
          signal.removeEventListener('abort', onAbort)
          resolveWait()
        }, ms)
        signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  }
}

const norm = (p: string): string => {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

export interface LeaseHolder {
  /** agent id, or "main:<sessionId>" for a main agent */
  key: string
  label: string
}

/**
 * Write coordination for agents sharing one project directory.
 *  - A "serialized writer" subagent holds an exclusive lease on the project for its whole run:
 *    every other agent's file edits and commands in that directory are refused until it ends
 *    (they get an explicit error instead of silently racing).
 *  - Every file write goes through a per-file lock, and edit tools verify the file did not
 *    change between reading it and writing it (no lost updates between concurrent agents).
 */
export class WriteCoordinator {
  private exclusive = new Map<string, LeaseHolder>()
  private waiters = new Map<string, (() => void)[]>()
  private fileLocks = new Map<string, Promise<void>>()
  /** commands/edits currently running per project, by holder key */
  private activeWrites = new Map<string, Map<string, number>>()
  /** display labels of writers (for "blocked by …" messages) */
  private labels = new Map<string, string>()

  holder(projectDir: string): LeaseHolder | null {
    return this.exclusive.get(norm(projectDir)) ?? null
  }

  /** Who currently prevents `holder` from taking the exclusive lease (labels). */
  blockers(projectDir: string, holder: LeaseHolder): string[] {
    const key = norm(projectDir)
    const out: string[] = []
    const cur = this.exclusive.get(key)
    if (cur && cur.key !== holder.key) out.push(`${cur.label} (exclusive writer)`)
    for (const [k, n] of this.activeWrites.get(key)?.entries() ?? []) {
      if (k !== holder.key && n > 0) out.push(`${this.labels.get(k) ?? k} (${n} running edit/command${n === 1 ? '' : 's'}, background jobs included)`)
    }
    return out
  }

  /**
   * Wait for the exclusive lease (no other holder, no other agent mid-write), then hold it.
   * `onBlocked` hears who is in the way; after `maxWaitMs` it gives up with an explanation
   * instead of waiting forever (e.g. behind another agent's long-running background job).
   */
  async acquireExclusive(projectDir: string, holder: LeaseHolder, signal?: AbortSignal, opts: { onBlocked?(blockers: string[]): void; maxWaitMs?: number } = {}): Promise<() => void> {
    const key = norm(projectDir)
    const deadline = opts.maxWaitMs ? Date.now() + opts.maxWaitMs : null
    for (;;) {
      if (signal?.aborted) throw abortError()
      const blocking = this.blockers(projectDir, holder)
      if (!blocking.length) break
      opts.onBlocked?.(blocking)
      if (deadline !== null && Date.now() >= deadline) {
        throw new Error(`Could not get exclusive write access to ${projectDir} within ${Math.round(opts.maxWaitMs! / 60_000)} min: ${blocking.join('; ')} still writing there. Stop what is blocking (for example a background job with command_kill), or use the worktree strategy.`)
      }
      await new Promise<void>((res) => {
        const list = this.waiters.get(key) ?? []
        let timer: NodeJS.Timeout | undefined
        const wake = (): void => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', wake)
          res()
        }
        if (deadline !== null) timer = setTimeout(wake, Math.max(0, deadline - Date.now()))
        list.push(wake)
        this.waiters.set(key, list)
        signal?.addEventListener('abort', wake, { once: true })
      })
    }
    this.exclusive.set(key, holder)
    let released = false
    return () => {
      if (released) return
      released = true
      if (this.exclusive.get(key)?.key === holder.key) this.exclusive.delete(key)
      this.wake(key)
    }
  }

  private wake(key: string): void {
    const list = this.waiters.get(key) ?? []
    this.waiters.delete(key)
    for (const w of list) w()
  }

  /**
   * Called before a mutating tool runs in a shared directory. Returns an error message when
   * another agent holds the exclusive lease, otherwise marks the write active and returns a
   * release function.
   */
  beginWrite(projectDir: string, writer: LeaseHolder): { error: string } | { release: () => void } {
    const key = norm(projectDir)
    const cur = this.exclusive.get(key)
    if (cur && cur.key !== writer.key) {
      return {
        error: `The project is locked for writing by ${cur.label} (a serialized-writer subagent). Wait for it to finish (agent_wait), or give parallel work its own worktree.`
      }
    }
    const per = this.activeWrites.get(key) ?? new Map<string, number>()
    per.set(writer.key, (per.get(writer.key) ?? 0) + 1)
    this.labels.set(writer.key, writer.label)
    this.activeWrites.set(key, per)
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        const n = (per.get(writer.key) ?? 1) - 1
        if (n <= 0) per.delete(writer.key)
        else per.set(writer.key, n)
        this.wake(key)
      }
    }
  }

  /** Run fn while holding the lock for one file path. */
  async withFileLock<T>(absPath: string, fn: () => Promise<T>): Promise<T> {
    const key = norm(absPath)
    const prev = this.fileLocks.get(key) ?? Promise.resolve()
    let done!: () => void
    const mine = new Promise<void>((r) => (done = r))
    const chained = prev.then(() => mine)
    this.fileLocks.set(key, chained)
    await prev
    try {
      return await fn()
    } finally {
      done()
      if (this.fileLocks.get(key) === chained) this.fileLocks.delete(key)
    }
  }
}
