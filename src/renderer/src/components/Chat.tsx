import { memo, useMemo, useState } from 'react'
import { motion } from 'framer-motion'
import { Bell, Bot, Brain, ChevronRight, Sparkles, TerminalSquare } from 'lucide-react'
import type { ApiBlock, JobSummary, MessageUsageRecord, Session, SubagentSummary } from '@shared/types'
import { addUsage, ZERO_USAGE } from '@shared/models'
import { Markdown } from './Markdown'
import { ToolCard } from './ToolCard'
import { blocks, commandDisplay, fmtCost, fmtTokens, isNotificationText, parseNotification, str, toolResultText, totalIn } from '../lib'

export interface LiveBlock {
  index: number
  type: string
  text: string
  name?: string
  id?: string
}

export interface LiveState {
  model: string
  blocks: LiveBlock[]
}

interface Props {
  session: Pick<Session, 'messages' | 'usage' | 'toolMeta'>
  live: LiveState | null
  running: boolean
  runningToolId: string | null
  waitingToolIds: Set<string>
  progress: Record<string, string[]>
  /** subagents of this session, for live status on task tool cards */
  agentsById?: Record<string, SubagentSummary>
  onOpenAgent?(id: string): void
  /** viewing a subagent: label of the agent that gave it its task */
  taskFrom?: string
  /** background command jobs of this session, for live status on the tool cards that launched them */
  jobsById?: Record<string, JobSummary>
  onOpenJobs?(): void
}

type Item =
  | { kind: 'user'; key: string; text: string; task?: boolean }
  | { kind: 'command'; key: string; text: string }
  | { kind: 'notice'; key: string; text: string }
  | { kind: 'assistant'; key: string; blocks: ApiBlock[]; usage: MessageUsageRecord[] }

function Thinking({ text, live }: { text: string; live?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="thinking">
      <div className="thinking-head" onClick={() => setOpen(!open)}>
        <Brain size={14} />
        <span className={live ? 'shimmer' : ''}>{live ? 'Thinking…' : 'Thought process'}</span>
        <span style={{ flex: 1 }} />
        <ChevronRight size={13} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
      </div>
      {open && <div className="thinking-text">{text || '(no summary)'}</div>}
    </div>
  )
}

function NotificationCard({ text, onOpenAgent }: { text: string; onOpenAgent?(id: string): void }) {
  const [open, setOpen] = useState(false)
  const n = parseNotification(text)
  return (
    <motion.div className={`sys-note ${n.status === 'completed' ? 'ok' : n.status ? 'warn' : ''}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
      <div className="sys-note-head" onClick={() => setOpen(!open)}>
        {n.agentId ? <Bot size={14} /> : n.jobId ? <TerminalSquare size={14} /> : <Bell size={14} />}
        <span className="grow">{n.title}</span>
        {n.agentId && onOpenAgent && (
          <button
            className="link"
            onClick={(e) => {
              e.stopPropagation()
              onOpenAgent(n.agentId!)
            }}
          >
            Open conversation
          </button>
        )}
        <ChevronRight size={13} style={{ transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
      </div>
      {open && <pre className="codeblock">{n.body}</pre>}
    </motion.div>
  )
}

export const Chat = memo(function Chat({ session, live, running, runningToolId, waitingToolIds, progress, agentsById, onOpenAgent, taskFrom, jobsById, onOpenJobs }: Props) {
  const { items, results } = useMemo(() => {
    const results = new Map<string, { text: string; isError: boolean }>()
    const usageByIndex = new Map<number, MessageUsageRecord>()
    for (const u of session.usage) usageByIndex.set(u.index, u)
    const items: Item[] = []
    session.messages.forEach((m, i) => {
      const bs = blocks(m)
      if (m.role === 'user') {
        let plain: string[] = []
        const flush = (): void => {
          if (plain.length) items.push({ kind: 'user', key: `u${i}-${items.length}`, text: plain.join('\n'), task: !!taskFrom && i === 0 })
          plain = []
        }
        for (let j = 0; j < bs.length; j++) {
          const b = bs[j]!
          if (b.type === 'tool_result') {
            results.set(str(b.tool_use_id), { text: toolResultText(b.content), isError: !!b.is_error })
            continue
          }
          if (b.type !== 'text') continue
          const t = str(b.text)
          const cmd = commandDisplay(t)
          if (cmd) {
            flush()
            items.push({ kind: 'command', key: `c${i}-${j}`, text: cmd })
            j++ // the expanded command prompt follows; shown collapsed via the pill only
            continue
          }
          if (isNotificationText(t)) {
            flush()
            items.push({ kind: 'notice', key: `n${i}-${j}`, text: t })
            continue
          }
          plain.push(t)
        }
        flush()
        return
      }
      const prev = items[items.length - 1]
      const u = usageByIndex.get(i)
      if (prev && prev.kind === 'assistant') {
        prev.blocks.push(...bs)
        if (u) prev.usage.push(u)
      } else {
        items.push({ kind: 'assistant', key: `a${i}`, blocks: [...bs], usage: u ? [u] : [] })
      }
    })
    return { items, results }
  }, [session.messages, session.usage, taskFrom])

  const lastIsAssistant = items[items.length - 1]?.kind === 'assistant'

  const renderBlocks = (bs: ApiBlock[], keyPrefix: string) =>
    bs.map((b, j) => {
      const key = `${keyPrefix}-${j}`
      if (b.type === 'text') return str(b.text).trim() ? <Markdown key={key} text={str(b.text)} /> : null
      if (b.type === 'thinking') return str(b.thinking).trim() ? <Thinking key={key} text={str(b.thinking)} /> : null
      if (b.type === 'tool_use') {
        const id = str(b.id)
        const result = results.get(id)
        const state = result ? 'done' : waitingToolIds.has(id) ? 'waiting' : runningToolId === id ? 'running' : running ? 'running' : 'orphan'
        const meta = session.toolMeta[id]
        const input = (b.input as Record<string, unknown>) ?? {}
        // a running task has no meta yet: find its subagent through the tool_use id
        const agentId = meta?.agentId ?? (typeof input.agent_id === 'string' ? input.agent_id : undefined) ?? Object.values(agentsById ?? {}).find((a) => a.parentToolUseId === id)?.id
        return (
          <ToolCard
            key={id || key}
            name={str(b.name)}
            input={input}
            result={result}
            meta={meta}
            state={state}
            progress={progress[id]}
            agent={agentId ? agentsById?.[agentId] : undefined}
            onOpenAgent={onOpenAgent}
            job={(() => {
              const jid = meta?.jobId ?? (typeof input.job_id === 'string' ? input.job_id : undefined)
              return jid ? jobsById?.[jid] : Object.values(jobsById ?? {}).find((j) => j.toolUseId === id)
            })()}
            onOpenJobs={onOpenJobs}
          />
        )
      }
      if (b.type === 'fallback') {
        const to = (b.to as { model?: string } | undefined)?.model
        return <div key={key} className="muted">↪ Continued on fallback model {to ?? ''} after a refusal.</div>
      }
      return null
    })

  const liveTurn = live && live.blocks.length > 0 && (
    <>
      {live.blocks.map((b) => {
        if (b.type === 'text') return <Markdown key={`live-${b.index}`} text={b.text} streaming />
        if (b.type === 'thinking') return <Thinking key={`live-${b.index}`} text={b.text} live />
        if (b.type === 'tool_use') {
          let input: Record<string, unknown> = {}
          try {
            input = JSON.parse(b.text) as Record<string, unknown>
          } catch {
            const m = /"(path|command|pattern|description)"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(b.text)
            if (m) input = { [m[1]!]: m[2] }
          }
          return <ToolCard key={`live-${b.index}`} name={b.name ?? 'tool'} input={input} partialInput={b.text} state="streaming" />
        }
        return null
      })}
    </>
  )

  return (
    <div className="chat">
      {items.map((it, idx) => {
        if (it.kind === 'user') {
          return (
            <motion.div key={it.key} className={`msg-user ${it.task ? 'task' : ''}`} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }}>
              {it.task && (
                <div className="task-label">
                  <Bot size={12} /> Instructions from {taskFrom}
                </div>
              )}
              {it.text}
            </motion.div>
          )
        }
        if (it.kind === 'command') {
          return (
            <motion.div key={it.key} className="msg-user command" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
              <TerminalSquare size={13} /> <code>{it.text}</code>
            </motion.div>
          )
        }
        if (it.kind === 'notice') return <NotificationCard key={it.key} text={it.text} onOpenAgent={onOpenAgent} />
        return (
          <motion.div key={it.key} className="msg-assistant" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }}>
            <div className={`avatar ${taskFrom ? 'sub' : ''} ${running && idx === items.length - 1 ? 'live' : ''}`}>{taskFrom ? <Bot size={15} /> : <Sparkles size={15} />}</div>
            <div className="assistant-body">
              {renderBlocks(it.blocks, it.key)}
              {idx === items.length - 1 && liveTurn}
              {it.usage.length > 0 && <UsageLine records={it.usage} />}
            </div>
          </motion.div>
        )
      })}
      {!lastIsAssistant && (running || liveTurn) && (
        <motion.div className="msg-assistant" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}>
          <div className={`avatar live ${taskFrom ? 'sub' : ''}`}>{taskFrom ? <Bot size={15} /> : <Sparkles size={15} />}</div>
          <div className="assistant-body">
            {liveTurn || (
              <div className="thinking-head" style={{ padding: '4px 0' }}>
                <span className="shimmer">Working…</span>
              </div>
            )}
          </div>
        </motion.div>
      )}
    </div>
  )
})

function UsageLine({ records }: { records: MessageUsageRecord[] }) {
  let usage = ZERO_USAGE
  let cost: number | null = 0
  for (const r of records) {
    usage = addUsage(usage, r.usage)
    cost = cost === null || r.cost === null ? null : cost + r.cost
  }
  const models = [...new Set(records.map((r) => r.model))].join(', ')
  return (
    <div className="usage-line" title="Token counts reported by the API; cost is an estimate from published prices.">
      <span>{models}</span>
      <span>{records.length} request{records.length === 1 ? '' : 's'}</span>
      <span>in {fmtTokens(totalIn(usage))}{usage.cacheRead ? ` (${fmtTokens(usage.cacheRead)} cached)` : ''}</span>
      <span>out {fmtTokens(usage.output)}</span>
      <span>≈ {fmtCost(cost)}</span>
    </div>
  )
}
