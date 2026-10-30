import { SquareTerminal } from 'lucide-react'
import type { JobSettings, PublicSettings } from '@shared/types'

interface Props {
  settings: PublicSettings
  update(patch: Partial<JobSettings>): Promise<void>
}

const int = (v: string, min: number): number => {
  const n = Math.round(Number(v))
  return Number.isFinite(n) && n >= min ? n : min
}

/** Settings → Commands: foreground waits, background job limits and the stop policy. */
export function CommandsSection({ settings, update }: Props) {
  const j = settings.jobs
  return (
    <section className="field-group" data-testid="command-settings">
      <h3>
        <SquareTerminal size={13} /> Commands and background jobs
      </h3>
      <div className="muted" style={{ fontSize: 12.5 }}>
        Claude waits for a command up to its foreground timeout. A command still running then is <strong>not stopped</strong>: it continues as a background job, Claude gets its job id right away and keeps working, and is notified when it ends. The maximum runtime is the real
        deadline: after it the command and all of its child processes are terminated. Background commands need the same approval as any other command.
      </div>
      <div className="field">
        <label>Default foreground wait (seconds)</label>
        <input className="input" type="number" min={1} max={j.maxForegroundSeconds} value={j.defaultForegroundSeconds} onChange={(e) => void update({ defaultForegroundSeconds: int(e.target.value, 1) })} />
        <div className="help">Used when Claude does not pass timeout_seconds.</div>
      </div>
      <div className="field">
        <label>Longest foreground wait (seconds)</label>
        <input className="input" type="number" min={5} max={3600} value={j.maxForegroundSeconds} onChange={(e) => void update({ maxForegroundSeconds: int(e.target.value, 5) })} />
        <div className="help">Upper bound for timeout_seconds and command_wait: no single tool call blocks longer than this.</div>
      </div>
      <div className="field">
        <label>Default maximum runtime (minutes)</label>
        <input className="input" type="number" min={1} value={Math.round(j.defaultMaxRuntimeSeconds / 60)} onChange={(e) => void update({ defaultMaxRuntimeSeconds: int(e.target.value, 1) * 60 })} />
        <div className="help">Process deadline when Claude does not pass max_runtime_seconds.</div>
      </div>
      <div className="field">
        <label>Maximum runtime limit (minutes)</label>
        <input className="input" type="number" min={1} max={7 * 24 * 60} value={Math.round(j.maxRuntimeCapSeconds / 60)} onChange={(e) => void update({ maxRuntimeCapSeconds: int(e.target.value, 1) * 60 })} />
        <div className="help">Claude (max_runtime_seconds, command_extend_timeout) and the Jobs panel can never go above this.</div>
      </div>
      <div className="field">
        <label>Max simultaneous commands</label>
        <input className="input" type="number" min={1} max={64} value={j.maxConcurrentJobs} onChange={(e) => void update({ maxConcurrentJobs: int(e.target.value, 1) })} />
        <div className="help">Across all sessions and subagents, foreground commands included.</div>
      </div>
      <div className="field">
        <label>When a run is stopped</label>
        <select className="input" value={j.stopPolicy} onChange={(e) => void update({ stopPolicy: e.target.value as JobSettings['stopPolicy'] })}>
          <option value="kill">Stop its background jobs too</option>
          <option value="keep">Keep its background jobs running</option>
        </select>
        <div className="help">Applies to Stop on a session and to cancelled subagents (their jobs and their children's). When Forge quits, all jobs are stopped and shown as interrupted.</div>
      </div>
      <div className="field">
        <label>Deliver job results automatically</label>
        <button className={`toggle ${j.autoContinue ? 'on' : ''}`} onClick={() => void update({ autoContinue: !j.autoContinue })} aria-label="toggle job auto continue" />
        <div className="help">When a background job ends while Claude is idle, hand the result to Claude right away (otherwise with your next message). Never after you pressed Stop.</div>
      </div>
    </section>
  )
}
