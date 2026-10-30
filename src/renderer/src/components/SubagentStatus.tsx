import type { SubagentStatus } from '@shared/types'

const LABEL: Record<SubagentStatus, string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  completed: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted'
}

const CLS: Record<SubagentStatus, string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'denied',
  completed: 'ok',
  failed: 'error',
  cancelled: 'interrupted',
  interrupted: 'interrupted'
}

const WAIT: Record<string, string> = {
  slot: 'waiting for a free slot',
  approval: 'needs approval',
  subagent: 'waiting for its subagents',
  lock: 'waiting for write access'
}

export function SubagentStatusBadge({ status, waitingFor }: { status: SubagentStatus; waitingFor?: string | null }) {
  const live = status === 'running' || status === 'waiting' || status === 'queued'
  const text = (status === 'waiting' || status === 'queued') && waitingFor ? WAIT[waitingFor] ?? LABEL[status] : LABEL[status]
  return (
    <span className={`badge ${CLS[status]}`} data-status={status}>
      {live && <span className="pulse-dot" />} {text}
    </span>
  )
}
