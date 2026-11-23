import { join } from 'node:path'
import { promises as fs } from 'node:fs'
import { ZERO_USAGE, addUsage, type TokenUsage } from '@shared/models'
import type { SessionUsage, UsageBucket, UsageSummary } from '@shared/types'

export interface LedgerEntry {
  provider?: import('@shared/models').Provider
  ts: number
  sessionId: string
  model: string
  usage: TokenUsage
  cost: number | null
  /** legacy marker: request made by a (pre-1.1 inline) subagent */
  subagent?: boolean
  /** API profile the request was billed to (absent in entries written before profiles existed) */
  profileId?: string | null
  /** persistent subagent that made the request (absent: the main agent) */
  agentId?: string | null
}

interface Reservation {
  sessionId: string
  agentId: string | null
  amount: number
}

const bucket = (): UsageBucket => ({ cost: 0, usage: { ...ZERO_USAGE }, requests: 0 })
const add = (b: UsageBucket, e: LedgerEntry): void => {
  b.cost += e.cost ?? 0
  b.usage = addUsage(b.usage, e.usage)
  b.requests++
}

/**
 * Append-only spend ledger (JSONL). Every API response the app receives is
 * recorded here with the token counts the API reported, so limits survive
 * deleting sessions. Costs are estimates; nothing here is a credit balance.
 *
 * Concurrent agents reserve an estimate before each request and release it when
 * the actual usage is recorded, so several agents checking a limit at the same
 * moment cannot all pass it together.
 */
export class Ledger {
  private readonly path: string
  private entries: LedgerEntry[] = []
  private reservations = new Map<number, Reservation>()
  private nextReservation = 1
  private writeChain: Promise<void> = Promise.resolve()

  constructor(dataDir: string) {
    this.path = join(dataDir, 'usage.jsonl')
  }

  async load(): Promise<void> {
    try {
      const text = await fs.readFile(this.path, 'utf8')
      this.entries = text
        .split('\n')
        .filter(Boolean)
        .flatMap((line) => {
          try {
            const e = JSON.parse(line) as LedgerEntry
            return e && typeof e.sessionId === 'string' && e.usage ? [e] : []
          } catch {
            return []
          }
        })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }

  async record(e: LedgerEntry): Promise<void> {
    this.entries.push(e)
    const line = JSON.stringify(e) + '\n'
    // serialize appends so concurrent agents never interleave partial lines
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(join(this.path, '..'), { recursive: true })
        await fs.appendFile(this.path, line)
      })
    await this.writeChain
  }

  /** Hold an estimated amount against the limits until the request finishes. Returns the release function. */
  reserve(sessionId: string, agentId: string | null, amount: number): () => void {
    const id = this.nextReservation++
    this.reservations.set(id, { sessionId, agentId, amount: Math.max(0, amount) })
    return () => void this.reservations.delete(id)
  }

  private reserved(filter: (r: Reservation) => boolean): number {
    let n = 0
    for (const r of this.reservations.values()) if (filter(r)) n += r.amount
    return n
  }

  private sum(filter: (e: LedgerEntry) => boolean): UsageBucket {
    const b = bucket()
    for (const e of this.entries) if (filter(e)) add(b, e)
    return b
  }

  private dayStart(now: Date): number {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  }

  private monthStart(now: Date): number {
    return new Date(now.getFullYear(), now.getMonth(), 1).getTime()
  }

  spentToday(now = new Date()): number {
    const start = this.dayStart(now)
    return this.sum((e) => e.ts >= start).cost
  }

  spentThisMonth(now = new Date()): number {
    const start = this.monthStart(now)
    return this.sum((e) => e.ts >= start).cost
  }

  /** Everything billed to a session: the main agent and all of its subagents. */
  spentInSession(sessionId: string): number {
    return this.sum((e) => e.sessionId === sessionId).cost
  }

  spentByAgent(agentId: string): number {
    return this.sum((e) => e.agentId === agentId).cost
  }

  spentBySubagentsInSession(sessionId: string): number {
    return this.sum((e) => e.sessionId === sessionId && (!!e.agentId || !!e.subagent)).cost
  }

  /** Spent + currently reserved, for limit checks. */
  committed(scope: 'today' | 'month' | { sessionId: string } | { agentId: string } | { subagentsOf: string }, now = new Date()): number {
    if (scope === 'today') return this.spentToday(now) + this.reserved(() => true)
    if (scope === 'month') return this.spentThisMonth(now) + this.reserved(() => true)
    if ('sessionId' in scope) return this.spentInSession(scope.sessionId) + this.reserved((r) => r.sessionId === scope.sessionId)
    if ('agentId' in scope) return this.spentByAgent(scope.agentId) + this.reserved((r) => r.agentId === scope.agentId)
    return this.spentBySubagentsInSession(scope.subagentsOf) + this.reserved((r) => r.sessionId === scope.subagentsOf && r.agentId !== null)
  }

  sessionUsage(sessionId: string, profileName: (id: string | null) => string = (id) => id ?? 'Default'): SessionUsage {
    const out: SessionUsage = { total: bucket(), main: bucket(), subagents: bucket(), byAgent: {}, byModel: [], byProfile: [] }
    const models = new Map<string, { model: string; cost: number; requests: number }>()
    const profiles = new Map<string, { profileId: string | null; name: string; cost: number; requests: number }>()
    for (const e of this.entries) {
      if (e.sessionId !== sessionId) continue
      add(out.total, e)
      if (e.agentId) {
        add(out.subagents, e)
        add((out.byAgent[e.agentId] ??= bucket()), e)
      } else if (e.subagent) {
        add(out.subagents, e)
      } else {
        add(out.main, e)
      }
      const m = models.get(e.model) ?? { model: e.model, cost: 0, requests: 0 }
      m.cost += e.cost ?? 0
      m.requests++
      models.set(e.model, m)
      const pid = e.profileId ?? null
      const p = profiles.get(pid ?? '__legacy__') ?? { profileId: pid, name: pid ? profileName(pid) : 'Before API profiles', cost: 0, requests: 0 }
      p.cost += e.cost ?? 0
      p.requests++
      profiles.set(pid ?? '__legacy__', p)
    }
    out.byModel = [...models.values()].sort((a, b) => b.cost - a.cost)
    out.byProfile = [...profiles.values()].sort((a, b) => b.cost - a.cost)
    return out
  }

  summary(now = new Date(), profileName: (id: string | null) => string = (id) => id ?? 'Default'): UsageSummary {
    const dayStart = this.dayStart(now)
    const monthStart = this.monthStart(now)
    const byModel = new Map<string, { model: string; cost: number; requests: number; usage: TokenUsage }>()
    const byProfile = new Map<string, { profileId: string | null; name: string; cost: number; requests: number }>()
    let unpriced = 0
    for (const e of this.entries) {
      const row = byModel.get(e.model) ?? { model: e.model, cost: 0, requests: 0, usage: ZERO_USAGE }
      row.cost += e.cost ?? 0
      row.requests++
      row.usage = addUsage(row.usage, e.usage)
      byModel.set(e.model, row)
      const pid = e.profileId ?? null
      const key = pid ?? '__legacy__'
      const p = byProfile.get(key) ?? { profileId: pid, name: pid ? profileName(pid) : 'Before API profiles', cost: 0, requests: 0 }
      p.cost += e.cost ?? 0
      p.requests++
      byProfile.set(key, p)
      if (e.cost === null) unpriced++
    }
    return {
      today: this.sum((e) => e.ts >= dayStart),
      month: this.sum((e) => e.ts >= monthStart),
      allTime: this.sum(() => true),
      byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost),
      byProfile: [...byProfile.values()].sort((a, b) => b.cost - a.cost),
      unpricedRequests: unpriced
    }
  }
}
