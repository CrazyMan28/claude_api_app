import { useEffect, useRef, useState } from 'react'
import { Bot, ChevronRight, Clock, Square, SquareTerminal } from 'lucide-react'
import type { JobStatus, JobSummary, PublicSettings, SubagentRecord } from '@shared/types'
import { cleanErr, fmtDuration } from '../lib'

const OUTPUT_KEEP = 200_000

const fmtSecs = (s: number): string => (s >= 3600 ? `${+(s / 3600).toFixed(1)}h` : s >= 60 ? `${+(s / 60).toFixed(1)}m` : `${s}s`)

export function JobStatusBadge({ status }: { status: JobStatus }) {
  switch (status) {
    case 'running':
      return (
        <span className="badge running">
          <span className="pulse-dot" /> running
        </span>
      )
    case 'completed':
      return <span className="badge ok">completed</span>
    case 'failed':
      return <span className="badge error">failed</span>
    case 'timed_out':
      return <span className="badge error">timed out</span>
    case 'cancelled':
      return <span className="badge denied">cancelled</span>
    default:
      return <span className="badge interrupted">interrupted</span>
  }
}

/**
 * Side panel → Jobs: the background commands of the session (or of the subagent shown), with
 * live output, Stop and (on the PC) a runtime-limit change.
 */
export function JobsTab({ jobs, view, settings }: { jobs: JobSummary[]; view: SubagentRecord | null; settings: PublicSettings | null }) {
  const [now, setNow] = useState(Date.now())
  const [open, setOpen] = useState<string | null>(null)
  const shown = (view ? jobs.filter((j) => j.agentId === view.id) : jobs).slice().sort((a, b) => b.startedAt - a.startedAt)
  const anyRunning = shown.some((j) => j.status === 'running')
  useEffect(() => {
    if (!anyRunning) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [anyRunning])

  if (!shown.length) {
    return (
      <div className="empty">
        {view ? 'This subagent has not started any commands.' : 'No commands in this session yet.'}
        <br />
        Every command Claude runs is listed here. One still running after its foreground timeout keeps running as a background job.
      </div>
    )
  }
  const running = shown.filter((j) => j.status === 'running').length
  return (
    <div className="panel-section">
      <div className="panel-title">
        <span className="grow">
          {shown.length} command{shown.length === 1 ? '' : 's'}
          {view ? ' by this subagent' : ''}
        </span>
        {running > 0 && <span>{running} running</span>}
      </div>
      <div className="agent-list" data-testid="job-list">
        {shown.map((j) => (
          <JobRow key={j.id} job={j} now={now} open={open === j.id} onToggle={() => setOpen(open === j.id ? null : j.id)} capSec={settings?.jobs?.maxRuntimeCapSeconds ?? null} />
        ))}
      </div>
    </div>
  )
}

function JobRow({ job: j, now, open, onToggle, capSec }: { job: JobSummary; now: number; open: boolean; onToggle(): void; capSec: number | null }) {
  const elapsed = (j.endedAt ?? now) - j.startedAt
  const pct = j.status === 'running' ? Math.min(100, (elapsed / (j.maxRuntimeSec * 1000)) * 100) : 100
  return (
    <div className={`agent-row job-row ${open ? 'on' : ''}`} data-job-id={j.id}>
      <button className="job-row-head" onClick={onToggle} title={open ? 'Hide output' : 'Show output'}>
        <div className="agent-row-top">
          <SquareTerminal size={13} />
          <code className="agent-name truncate">{j.command}</code>
          <JobStatusBadge status={j.status} />
          <ChevronRight size={13} style={{ color: 'var(--text-3)', transform: open ? 'rotate(90deg)' : 'none', transition: 'transform .15s' }} />
        </div>
        <div className="agent-row-meta">
          <span>{j.id}</span>
          <span>
            {j.agentId ? <Bot size={11} style={{ verticalAlign: -1 }} /> : null} {j.agentLabel}
          </span>
          <span>{fmtDuration(elapsed)}</span>
          <span title="Foreground wait before it moved to the background">fg {fmtSecs(j.foregroundTimeoutSec)}</span>
          <span title="Maximum runtime: the process tree is terminated after this">
            <Clock size={11} style={{ verticalAlign: -1 }} /> max {fmtSecs(j.maxRuntimeSec)}
          </span>
          {j.background && <span>background</span>}
          {j.exitCode !== null && <span>exit {j.exitCode}</span>}
        </div>
        {j.status === 'running' && (
          <div className="meter thin">
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
        {j.error && j.status !== 'completed' && <div className="agent-activity err">{j.error}</div>}
      </button>
      {open && <JobDetail job={j} capSec={capSec} />}
    </div>
  )
}

function JobDetail({ job: j, capSec }: { job: JobSummary; capSec: number | null }) {
  const [text, setText] = useState('')
  const [dropped, setDropped] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [minutes, setMinutes] = useState(() => String(Math.ceil((j.maxRuntimeSec + 1800) / 60)))
  const offsetRef = useRef<number | null>(null)
  const preRef = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  const running = j.status === 'running'
  const canExtend = !window.forge.mobile

  // live output: the tail first, then only what was printed since (incremental, by offset)
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const poll = async (): Promise<void> => {
      try {
        const o = await window.forge.jobOutput(j.id, offsetRef.current ?? undefined)
        if (cancelled) return
        if (offsetRef.current === null && o.offset > 0) setDropped(true)
        if (o.text) setText((t) => (t + o.text).slice(-OUTPUT_KEEP))
        offsetRef.current = o.nextOffset
        // more is waiting, or it is still running: read again
        if (o.nextOffset < o.total) timer = setTimeout(() => void poll(), 50)
        else if (o.status === 'running') timer = setTimeout(() => void poll(), 1000)
      } catch (e) {
        if (!cancelled) setError(cleanErr(e))
      }
    }
    void poll()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
    // re-poll once more when the job ends (final output)
  }, [j.id, running])

  useEffect(() => {
    const el = preRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text])

  const kill = async (): Promise<void> => {
    if (!confirm(`Stop ${j.id}? Its process and all of its child processes are terminated.`)) return
    setBusy(true)
    try {
      await window.forge.killJob(j.id)
    } catch (e) {
      setError(cleanErr(e))
    } finally {
      setBusy(false)
    }
  }
  const extend = async (): Promise<void> => {
    const m = Number(minutes)
    if (!Number.isFinite(m) || m <= 0) return setError('Enter a number of minutes.')
    setBusy(true)
    setError(null)
    try {
      await window.forge.extendJob(j.id, Math.round(m * 60))
    } catch (e) {
      setError(cleanErr(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="job-detail">
      <div className="muted truncate" style={{ fontSize: 11.5 }} title={j.cwd}>
        in <code>{j.cwd}</code>
      </div>
      <pre
        ref={preRef}
        className="codeblock job-output"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {dropped ? '[earlier output not shown]\n' : ''}
        {text || (running ? 'No output yet…' : '(no output)')}
      </pre>
      {error && <div className="test-result err">{error}</div>}
      {running && (
        <div className="input-row wrap">
          <button className="btn sm danger" disabled={busy} onClick={() => void kill()} data-testid="job-kill">
            <Square size={12} /> Stop
          </button>
          {canExtend && (
            <>
              <span className="grow" />
              <label className="muted" style={{ fontSize: 12 }}>
                Max runtime (min)
              </label>
              <input className="input job-minutes" type="number" min={1} max={capSec ? Math.floor(capSec / 60) : undefined} value={minutes} onChange={(e) => setMinutes(e.target.value)} />
              <button className="btn sm" disabled={busy} onClick={() => void extend()} title={capSec ? `Up to ${fmtSecs(capSec)} (Settings → Commands)` : undefined}>
                Set
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
