import { useEffect } from 'react'
import { motion } from 'framer-motion'
import { ArrowUpRight, Bot, Check, ShieldAlert, ShieldCheck, X } from 'lucide-react'
import type { ApprovalDecision, ApprovalRequest } from '@shared/types'
import { DiffView } from './DiffView'
import { parseMcpName, toolDisplay } from './toolInfo'
import { primaryModifier, str } from '../lib'

function action(r: ApprovalRequest): string {
  if (r.tool === 'run_command') return 'run a command'
  if (r.tool === 'write_file') return 'write a file'
  if (r.tool === 'edit_file') return 'edit a file'
  if (r.tool === 'agent_integrate') return 'apply a subagent’s worktree changes'
  if (r.tool === 'agent_discard') return 'remove a subagent’s worktree'
  const mcp = parseMcpName(r.tool)
  if (mcp) return `call ${mcp.tool} on MCP server ${mcp.server}`
  return `use ${r.tool}`
}

export function ApprovalCard({ request, onDecide, onOpenAgent, queued = 0 }: { request: ApprovalRequest; onDecide(d: ApprovalDecision): void; onOpenAgent?(id: string): void; queued?: number }) {
  const d = toolDisplay(request.tool, request.input)
  const mcp = parseMcpName(request.tool)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      if (target?.closest('textarea, input, [contenteditable="true"]') || e.repeat) return
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey
      if ((plain && e.key.toLowerCase() === 'y') || (e.key === 'Enter' && primaryModifier(e, window.forge.platform) && !e.altKey)) {
        e.preventDefault()
        onDecide('approve')
      }
      if (plain && e.key.toLowerCase() === 'n') onDecide('deny')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onDecide])

  const always = request.tool === 'run_command' ? 'Always allow commands' : mcp ? 'Always allow this tool' : 'Always allow edits'
  const who = request.agentId ? `Subagent “${request.agentName?.replace(/^subagent\s+"?|"$/g, '') ?? request.agentId.slice(0, 8)}”` : 'Claude'
  return (
    <motion.div className="approval" initial={{ opacity: 0, y: 14, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10 }} transition={{ type: 'spring', stiffness: 380, damping: 30 }}>
      <div className="approval-head">
        {request.agentId ? <Bot size={18} /> : <ShieldAlert size={18} />}
        <span style={{ flex: 1 }}>
          {who} wants to {action(request)}
          {queued > 0 && <span className="muted"> · {queued} more waiting</span>}
        </span>
        {request.agentId && onOpenAgent && (
          <button className="btn sm" onClick={() => onOpenAgent(request.agentId!)} title="Open the conversation of the agent asking">
            View <ArrowUpRight size={12} />
          </button>
        )}
        <span className={`tool-icon ${d.category}`}>{d.icon}</span>
      </div>
      {request.tool === 'run_command' ? (
        <>
          <pre className="codeblock">{str(request.input.command)}</pre>
          {request.input.run_in_background === true && (
            <div className="muted" data-testid="approval-background">
              Runs in the background{typeof request.input.max_runtime_seconds === 'number' ? ` (stopped after ${Math.max(1, Math.round(request.input.max_runtime_seconds / 60))} min at most)` : ''}. Claude keeps working and is notified when it ends.
            </div>
          )}
        </>
      ) : request.diff ? (
        <DiffView diff={request.diff} title={request.summary} maxHeight={280} />
      ) : mcp ? (
        <>
          <div className="muted">{request.summary}</div>
          <pre className="codeblock">{JSON.stringify(request.input, null, 2).slice(0, 8000)}</pre>
        </>
      ) : (
        <div className="muted">{request.summary}</div>
      )}
      <div className="approval-actions">
        <button className="btn danger" onClick={() => onDecide('deny')}>
          <X size={14} /> Deny <kbd>N</kbd>
        </button>
        <button className="btn" onClick={() => onDecide('always')} title="Approve this and future calls of this kind in this session (for the main agent and its subagents)">
          <ShieldCheck size={14} /> {always}
        </button>
        <button className="btn ok" onClick={() => onDecide('approve')}>
          <Check size={14} /> Approve <kbd>Y</kbd>
        </button>
      </div>
    </motion.div>
  )
}
