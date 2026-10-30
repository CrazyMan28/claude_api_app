import { join } from 'node:path'
import { promises as fs } from 'node:fs'
import type { SubagentRecord, SubagentSummary } from '@shared/types'
import { readJson, writeFileAtomic } from './fsutil'

const ID_RE = /^[0-9a-f-]{36}$/

export function toSummary(r: SubagentRecord): SubagentSummary {
  return {
    id: r.id,
    sessionId: r.sessionId,
    parentId: r.parentId,
    depth: r.depth,
    description: r.description,
    agentType: r.agentType,
    model: r.model,
    effort: r.effort,
    profileId: r.profileId,
    mode: r.mode,
    strategy: r.strategy,
    status: r.status,
    waitingFor: r.waitingFor,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    workDir: r.workDir,
    worktree: r.worktree,
    usage: r.usage,
    cost: r.cost,
    steps: r.steps,
    maxSteps: r.maxSteps,
    error: r.error,
    hasReport: !!r.report,
    delivered: r.delivered,
    retryOf: r.retryOf,
    lastActivity: r.lastActivity,
    parentToolUseId: r.parentToolUseId
  }
}

export const ACTIVE_STATUSES = new Set(['queued', 'running', 'waiting'])

/** One JSON file per subagent under <dataDir>/subagents/<sessionId>/<agentId>.json. */
export class SubagentStore {
  private readonly dir: string
  private cache = new Map<string, SubagentRecord>()
  private loadedSessions = new Set<string>()
  private writeChains = new Map<string, Promise<void>>()

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'subagents')
  }

  private sessionDir(sessionId: string): string {
    if (!ID_RE.test(sessionId)) throw new Error('invalid session id')
    return join(this.dir, sessionId)
  }

  private path(r: { id: string; sessionId: string }): string {
    if (!ID_RE.test(r.id)) throw new Error('invalid agent id')
    return join(this.sessionDir(r.sessionId), `${r.id}.json`)
  }

  async save(r: SubagentRecord): Promise<void> {
    this.cache.set(r.id, r)
    const data = JSON.stringify(r)
    const prev = this.writeChains.get(r.id) ?? Promise.resolve()
    const next = prev.catch(() => undefined).then(() => writeFileAtomic(this.path(r), data))
    this.writeChains.set(r.id, next)
    await next
  }

  async listForSession(sessionId: string): Promise<SubagentRecord[]> {
    if (!this.loadedSessions.has(sessionId)) {
      let names: string[] = []
      try {
        names = await fs.readdir(this.sessionDir(sessionId))
      } catch {
        names = []
      }
      for (const n of names) {
        const id = n.replace(/\.json$/, '')
        if (!n.endsWith('.json') || !ID_RE.test(id) || this.cache.has(id)) continue
        try {
          const r = await readJson<SubagentRecord>(join(this.sessionDir(sessionId), n))
          if (r && r.id === id) this.cache.set(id, r)
        } catch {
          // skip a corrupt record rather than hiding the whole list
        }
      }
      this.loadedSessions.add(sessionId)
    }
    return [...this.cache.values()].filter((r) => r.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt)
  }

  async get(id: string): Promise<SubagentRecord | null> {
    if (!ID_RE.test(id)) return null
    const hit = this.cache.get(id)
    if (hit) return hit
    let sessions: string[] = []
    try {
      sessions = await fs.readdir(this.dir)
    } catch {
      return null
    }
    for (const s of sessions) {
      if (!ID_RE.test(s)) continue
      const r = await readJson<SubagentRecord>(join(this.dir, s, `${id}.json`)).catch(() => null)
      if (r) {
        this.cache.set(id, r)
        return r
      }
    }
    return null
  }

  cached(id: string): SubagentRecord | undefined {
    return this.cache.get(id)
  }

  async deleteSession(sessionId: string): Promise<void> {
    for (const r of [...this.cache.values()]) {
      if (r.sessionId !== sessionId) continue
      await this.writeChains.get(r.id)?.catch(() => undefined)
      this.cache.delete(r.id)
      this.writeChains.delete(r.id)
    }
    this.loadedSessions.delete(sessionId)
    await fs.rm(this.sessionDir(sessionId), { recursive: true, force: true })
  }

  /** Every persisted record (all sessions). */
  async listAll(): Promise<SubagentRecord[]> {
    let sessions: string[] = []
    try {
      sessions = await fs.readdir(this.dir)
    } catch {
      return []
    }
    const out: SubagentRecord[] = []
    for (const s of sessions) if (ID_RE.test(s)) out.push(...(await this.listForSession(s)))
    return out
  }

  /**
   * After a restart nothing is running: mark agents that were active as interrupted (their
   * history and worktrees are kept, so they can be inspected and retried).
   */
  async recoverInterrupted(): Promise<SubagentRecord[]> {
    const fixed: SubagentRecord[] = []
    let sessions: string[] = []
    try {
      sessions = await fs.readdir(this.dir)
    } catch {
      return fixed
    }
    for (const s of sessions) {
      if (!ID_RE.test(s)) continue
      for (const r of await this.listForSession(s)) {
        if (!ACTIVE_STATUSES.has(r.status)) continue
        r.status = 'interrupted'
        r.waitingFor = null
        r.endedAt ??= Date.now()
        r.error = 'Forge was closed while this subagent was running. Its history is kept; use Retry to run it again.'
        await this.save(r)
        fixed.push(r)
      }
    }
    return fixed
  }
}
