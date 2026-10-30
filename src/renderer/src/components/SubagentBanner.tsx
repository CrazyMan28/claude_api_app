import { useEffect, useState } from 'react'
import { ArrowLeft, Bot, ChevronRight, GitBranch, RotateCcw, Square, Trash2 } from 'lucide-react'
import type { SubagentSummary } from '@shared/types'
import { modelLabel } from '@shared/models'
import { SubagentStatusBadge } from './SubagentStatus'
import { cleanErr, fmtCost, fmtDuration, isActive } from '../lib'

interface Props {
  agent: SubagentSummary
  /** ancestors, outermost first (the main agent is implied) */
  chain: SubagentSummary[]
  onReturn(): void
  onOpen(id: string): void
  onError(msg: string): void
}

const STRATEGY: Record<string, string> = { shared: 'shared folder', worktree: 'isolated worktree', serialized: 'serialized writer' }

export function SubagentBanner({ agent, chain, onReturn, onOpen, onError }: Props) {
  const [now, setNow] = useState(Date.now())
  const active = isActive(agent)
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  const dur = agent.startedAt ? (agent.endedAt ?? now) - agent.startedAt : 0
  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    try {
      await fn()
    } catch (e) {
      onError(cleanErr(e))
    }
  }
  const canRetry = ['failed', 'cancelled', 'interrupted'].includes(agent.status)
  const canDiscard = !active && agent.worktree && (agent.worktree.state === 'active' || agent.worktree.state === 'conflict')

  return (
    <div className="agent-banner" data-testid="subagent-banner">
      <div className="agent-banner-row">
        <button className="btn primary return-main" onClick={onReturn} title="Back to the main conversation (execution continues)">
          <ArrowLeft size={15} /> Return to Main Agent
        </button>
        <nav className="crumbs" aria-label="Agent path">
          <button className="crumb" onClick={onReturn}>
            Main agent
          </button>
          {chain.map((a) => (
            <span key={a.id} className="crumb-wrap">
              <ChevronRight size={12} />
              <button className="crumb" onClick={() => onOpen(a.id)} title={a.description}>
                {a.description}
              </button>
            </span>
          ))}
          <span className="crumb-wrap">
            <ChevronRight size={12} />
            <span className="crumb current" title={agent.description}>
              <Bot size={12} /> {agent.description}
            </span>
          </span>
        </nav>
      </div>
      <div className="agent-banner-row meta">
        <SubagentStatusBadge status={agent.status} waitingFor={agent.waitingFor} />
        <span className="chip static">{modelLabel(agent.model)} · {agent.effort}</span>
        <span className="chip static">
          {agent.strategy === 'worktree' ? <GitBranch size={12} /> : null} {STRATEGY[agent.strategy]}
        </span>
        <span className="chip static">{agent.mode === 'background' ? 'background' : 'blocking'}</span>
        <span className="muted" style={{ fontSize: 12 }}>
          {agent.steps}/{agent.maxSteps} steps · {fmtDuration(dur)} · {fmtCost(agent.cost, 3)}
        </span>
        <span className="grow" />
        {active && (
          <button className="btn sm danger" onClick={() => void act(() => window.forge.cancelSubagent(agent.id))} title="Stop only this subagent (and its own subagents)">
            <Square size={11} fill="currentColor" /> Stop subagent
          </button>
        )}
        {canRetry && (
          <button className="btn sm" onClick={() => void act(() => window.forge.retrySubagent(agent.id))} title="Run the same task again in the background; the main agent receives the report">
            <RotateCcw size={12} /> Retry
          </button>
        )}
        {canDiscard && !window.forge.mobile && (
          <button
            className="btn sm"
            onClick={() => {
              if (confirm(`Remove the worktree of "${agent.description}"? Its work is committed to branch ${agent.worktree!.branch} first, so you can still recover it.`)) void act(() => window.forge.discardSubagentWorktree(agent.id))
            }}
          >
            <Trash2 size={12} /> Discard worktree
          </button>
        )}
      </div>
      {agent.error && agent.status !== 'completed' && <div className="notice warn agent-error">{agent.error}</div>}
    </div>
  )
}
