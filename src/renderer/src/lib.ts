import type { ApiBlock, ApiMessage, MessageUsageRecord, SubagentStatus, SubagentSummary, TodoItem } from '@shared/types'
import type { TokenUsage } from '@shared/models'

/** Native primary shortcut modifier: Command on macOS, Control elsewhere. */
export function primaryModifier(event: { ctrlKey: boolean; metaKey: boolean }, platform: string): boolean {
  return platform === 'darwin' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

export function shortcutLabel(key: string, platform: string): string {
  return `${platform === 'darwin' ? 'Cmd' : 'Ctrl'}+${key}`
}

/**
 * Apply a messages_appended event to a local copy of a history. `startIndex` is where the new
 * messages begin in the full history: messages a freshly fetched snapshot already contains are
 * not added twice. Returns null when messages were missed (the caller reloads).
 */
export function mergeAppended(current: ApiMessage[], added: ApiMessage[], startIndex?: number): ApiMessage[] | null {
  if (startIndex === undefined || startIndex === current.length) return [...current, ...added]
  if (startIndex < current.length) {
    if (startIndex + added.length <= current.length) return current // already there
    return [...current, ...added.slice(current.length - startIndex)]
  }
  return null
}

/** Add a per-request usage record once (keyed by the message index it belongs to). */
export function addUsageRecord(list: MessageUsageRecord[], u: MessageUsageRecord | undefined): MessageUsageRecord[] {
  if (!u || list.some((x) => x.index === u.index)) return list
  return [...list, u]
}

/** Strip Electron's "Error invoking remote method" prefix. */
export const cleanErr = (e: unknown): string => String((e as Error)?.message ?? e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** A system-generated user turn (background subagent report, finished command job, hook context). */
export function isNotificationText(t: string): boolean {
  return t.startsWith('<subagent-result') || t.startsWith('<forge-notification>') || t.startsWith('<background-job')
}

/** "/plugin:cmd args" for an expanded slash command, or null. */
export function commandDisplay(t: string): string | null {
  const m = /^<command-name>(\/[^<]+)<\/command-name>\n<command-args>([\s\S]*)<\/command-args>$/.exec(t)
  return m ? `${m[1]}${m[2] ? ` ${m[2]}` : ''}` : null
}

export function parseNotification(t: string): { title: string; body: string; agentId: string | null; status: string | null; jobId?: string } {
  const m = /^<subagent-result agent_id="([^"]*)" status="([^"]*)" description="([^"]*)">\n([\s\S]*?)\n?<\/subagent-result>$/.exec(t.trim())
  if (m) return { title: `Background subagent "${m[3]}" ${m[2]}`, body: m[4]!, agentId: m[1]!, status: m[2]! }
  const j = /^<background-job job_id="([^"]*)" status="([^"]*)">\n([\s\S]*?)\n?<\/background-job>$/.exec(t.trim())
  if (j) {
    const [headline, ...rest] = j[3]!.split('\n')
    return { title: headline || `Background job ${j[1]} ${j[2]}`, body: rest.join('\n'), agentId: null, status: j[2]!, jobId: j[1]! }
  }
  return { title: 'Forge', body: t.replace(/^<forge-notification>\n?|\n?<\/forge-notification>$/g, ''), agentId: null, status: null }
}

export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

export const ACTIVE_SUBAGENT: SubagentStatus[] = ['queued', 'running', 'waiting']

export function isActive(s: { status: SubagentStatus }): boolean {
  return ACTIVE_SUBAGENT.includes(s.status)
}

/** Parent-first order with depth, for the nested subagent tree. */
export function subagentTree(list: SubagentSummary[]): SubagentSummary[] {
  const byParent = new Map<string | null, SubagentSummary[]>()
  for (const a of list) {
    const k = a.parentId && list.some((x) => x.id === a.parentId) ? a.parentId : null
    byParent.set(k, [...(byParent.get(k) ?? []), a])
  }
  const out: SubagentSummary[] = []
  const walk = (k: string | null): void => {
    for (const a of (byParent.get(k) ?? []).sort((x, y) => x.createdAt - y.createdAt)) {
      out.push(a)
      walk(a.id)
    }
  }
  walk(null)
  return out
}

export function fmtCost(n: number | null | undefined, digits = 4): string {
  if (n === null || n === undefined) return 'unknown'
  if (n === 0) return '$0.00'
  if (n < 0.01) return `$${n.toFixed(digits)}`
  return `$${n.toFixed(2)}`
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

export function totalIn(u: TokenUsage): number {
  return u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h + (u.cacheWrite30m ?? 0) + (u.cacheWrite12h ?? 0)
}

export function relTime(ts: number): string {
  const s = Math.round((Date.now() - ts) / 1000)
  if (s < 60) return 'now'
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`
  return new Date(ts).toLocaleDateString()
}

export function dayGroup(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  if (ts >= startToday) return 'Today'
  if (ts >= startToday - 86400_000) return 'Yesterday'
  if (ts >= startToday - 7 * 86400_000) return 'This week'
  return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
}

export function blocks(m: ApiMessage): ApiBlock[] {
  return typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v)
}

export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n')
  return ''
}

export function basename(p: string | null | undefined): string {
  if (!p) return ''
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? p
}

export function diffStats(diff: string): { add: number; del: number } {
  let add = 0
  let del = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) add++
    else if (line.startsWith('-')) del++
  }
  return { add, del }
}

/** Progress of the agent's todo list: done/total and the item being worked on. */
export function todoProgress(todos: TodoItem[] | null | undefined): { done: number; total: number; current: TodoItem | null; finished: boolean } {
  const list = todos ?? []
  const done = list.filter((t) => t.status === 'completed').length
  return { done, total: list.length, current: list.find((t) => t.status === 'in_progress') ?? null, finished: list.length > 0 && done === list.length }
}

/** todo_write tool input (snake_case, possibly partial) → display items. */
export function todosFromInput(input: Record<string, unknown>): TodoItem[] {
  if (!Array.isArray(input.todos)) return []
  return (input.todos as unknown[]).flatMap((t, i) => {
    if (!t || typeof t !== 'object') return []
    const x = t as Record<string, unknown>
    const status = x.status === 'in_progress' || x.status === 'completed' ? x.status : 'pending'
    const content = str(x.content)
    return content ? [{ id: `t${i + 1}`, content, activeForm: str(x.active_form) || content, status }] : []
  })
}
