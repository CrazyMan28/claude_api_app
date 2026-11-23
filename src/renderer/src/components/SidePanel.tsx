import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BarChart3, Bot, ExternalLink, FileDiff, GitBranch, Info, ListTodo, RefreshCw, SquareTerminal } from 'lucide-react'
import type { ApiMessage, GitCommit, GitStatus, JobSummary, PublicSettings, Session, SessionUsage, SubagentGitView, SubagentRecord, SubagentSummary, ToolMeta, UsageSummary } from '@shared/types'
import { addUsage, modelLabel, ZERO_USAGE } from '@shared/models'
import { DiffView } from './DiffView'
import { SubagentStatusBadge } from './SubagentStatus'
import { JobsTab } from './JobsTab'
import { TodosTab } from './Todos'
import { diffStats, fmtCost, fmtDuration, fmtTokens, isActive, subagentTree, todoProgress, totalIn } from '../lib'

export type PanelTab = 'todos' | 'changes' | 'git' | 'usage' | 'subagents' | 'jobs'

interface Props {
  session: Session | null
  settings: PublicSettings | null
  running: boolean
  refreshKey: number
  subagents: SubagentSummary[]
  /** background command jobs of the session (main agent and subagents) */
  jobs: JobSummary[]
  /** the subagent shown in the main view (null: the main agent) */
  view: SubagentRecord | null
  onOpenAgent(id: string): void
  tab: PanelTab
  onTab(t: PanelTab): void
  /** desktop: user-chosen width in px (the mobile sheet is full width) */
  width?: number
}

function editsOf(messages: ApiMessage[], toolMeta: Record<string, ToolMeta>): { path: string; diffs: string[] }[] {
  // latest diff per file, in order of first change
  const byPath = new Map<string, { path: string; diffs: string[] }>()
  for (const m of messages) {
    if (m.role !== 'assistant' || typeof m.content === 'string') continue
    for (const b of m.content) {
      if (b.type !== 'tool_use') continue
      const meta = toolMeta[String(b.id)]
      if (!meta?.diff || meta.status !== 'ok' || !meta.path) continue
      const row = byPath.get(meta.path) ?? { path: meta.path, diffs: [] }
      row.diffs.push(meta.diff)
      byPath.set(meta.path, row)
    }
  }
  return [...byPath.values()]
}

export function SidePanel({ session, settings, running, refreshKey, subagents, jobs, view, onOpenAgent, tab, onTab, width }: Props) {
  const changes = useMemo(() => (view ? editsOf(view.messages, view.toolMeta) : session ? editsOf(session.messages, session.toolMeta) : []), [session, view])
  const active = subagents.filter(isActive).length
  const runningJobs = jobs.filter((j) => j.status === 'running').length
  const todos = session?.todos ?? []
  const tp = todoProgress(todos)
  const tabsRef = useRef<HTMLDivElement>(null)
  // the tab bar scrolls sideways in a narrow panel: keep the selected tab visible
  useEffect(() => {
    const el = tabsRef.current?.querySelector<HTMLElement>('.tab.on')
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [tab])

  return (
    <aside className="side-panel" style={width ? { width } : undefined}>
      <div className="tabs" ref={tabsRef}>
        <button className={`tab ${tab === 'todos' ? 'on' : ''}`} onClick={() => onTab('todos')} data-testid="todos-tab">
          <ListTodo size={14} /> Todos {tp.total > 0 && <span className={`count ${tp.current ? 'live' : ''}`}>{tp.done}/{tp.total}</span>}
        </button>
        <button className={`tab ${tab === 'changes' ? 'on' : ''}`} onClick={() => onTab('changes')}>
          <FileDiff size={14} /> Changes {changes.length > 0 && <span className="count">{changes.length}</span>}
        </button>
        <button className={`tab ${tab === 'git' ? 'on' : ''}`} onClick={() => onTab('git')}>
          <GitBranch size={14} /> Git
        </button>
        <button className={`tab ${tab === 'usage' ? 'on' : ''}`} onClick={() => onTab('usage')}>
          <BarChart3 size={14} /> Usage
        </button>
        <button className={`tab ${tab === 'subagents' ? 'on' : ''}`} onClick={() => onTab('subagents')}>
          <Bot size={14} /> Subagents {subagents.length > 0 && <span className={`count ${active ? 'live' : ''}`}>{active || subagents.length}</span>}
        </button>
        <button className={`tab ${tab === 'jobs' ? 'on' : ''}`} onClick={() => onTab('jobs')} data-testid="jobs-tab">
          <SquareTerminal size={14} /> Jobs {jobs.length > 0 && <span className={`count ${runningJobs ? 'live' : ''}`}>{runningJobs || jobs.length}</span>}
        </button>
      </div>
      {view && tab !== 'subagents' && tab !== 'todos' && (
        <div className="panel-scope">
          <Bot size={12} /> Showing subagent <strong className="truncate">{view.description}</strong>
        </div>
      )}
      <div className="panel-body">
        {tab === 'changes' && <ChangesTab changes={changes} view={view} subagents={view ? [] : subagents} onOpenAgent={onOpenAgent} />}
        {tab === 'git' && (view ? <SubagentGitTab agent={view} refreshKey={refreshKey} sharedDir={session?.projectDir ?? null} running={running} /> : <GitTab dir={session?.projectDir ?? null} running={running} refreshKey={refreshKey} />)}
        {tab === 'usage' && (view ? <AgentUsageTab agent={view} session={session} settings={settings} refreshKey={refreshKey} subagents={subagents} onOpenAgent={onOpenAgent} /> : <UsageTab session={session} settings={settings} refreshKey={refreshKey} />)}
        {tab === 'subagents' && <SubagentsTab subagents={subagents} selected={view?.id ?? null} onOpenAgent={onOpenAgent} />}
        {tab === 'jobs' && <JobsTab jobs={jobs} view={view} settings={settings} />}
        {tab === 'todos' && <TodosTab todos={todos} view={view} />}
      </div>
    </aside>
  )
}

function ChangesTab({ changes, view, subagents, onOpenAgent }: { changes: { path: string; diffs: string[] }[]; view: SubagentRecord | null; subagents: SubagentSummary[]; onOpenAgent(id: string): void }) {
  const [sel, setSel] = useState<string | null>(null)
  const current = changes.find((c) => c.path === sel) ?? changes[changes.length - 1]
  const withWork = subagents.filter((a) => a.steps > 0)
  return (
    <>
      {view?.worktree && (
        <div className="info-box">
          <GitBranch size={13} />
          <span>
            These edits live in the subagent's isolated worktree (branch <code>{view.worktree.branch}</code>, {view.worktree.state}) until the main agent integrates them.
          </span>
        </div>
      )}
      {!changes.length ? (
        <div className="empty">{view ? 'This subagent has not edited any files.' : 'Files the agent edits in this session appear here with their diffs.'}</div>
      ) : (
        <>
          <div className="panel-section">
            <div className="panel-title">{view ? 'Edited by this subagent' : 'Edited by the main agent'}</div>
            {changes.map((c) => {
              const st = c.diffs.map(diffStats).reduce((a, b) => ({ add: a.add + b.add, del: a.del + b.del }), { add: 0, del: 0 })
              return (
                <button key={c.path} className={`file-row ${current?.path === c.path ? 'on' : ''}`} onClick={() => setSel(c.path)}>
                  <span className="path">{c.path}</span>
                  <span className="diff-stat-add">+{st.add}</span>
                  <span className="diff-stat-del">−{st.del}</span>
                </button>
              )
            })}
          </div>
          {current && (
            <div className="panel-section">
              <div className="panel-title">{current.diffs.length > 1 ? `${current.diffs.length} edits` : 'Diff'}</div>
              {current.diffs.map((d, i) => (
                <DiffView key={i} diff={d} title={`${current.path}${current.diffs.length > 1 ? ` · edit ${i + 1}` : ''}`} />
              ))}
            </div>
          )}
        </>
      )}
      {withWork.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">Changes by subagents</div>
          <div className="muted" style={{ fontSize: 12 }}>
            Each subagent's edits are attributed to it. Open one to see its own changes.
          </div>
          {withWork.map((a) => (
            <button key={a.id} className="file-row" onClick={() => onOpenAgent(a.id)}>
              <Bot size={12} />
              <span className="path">{a.description}</span>
              <span className="muted">{a.strategy === 'worktree' ? `worktree · ${a.worktree?.state ?? 'pending'}` : a.strategy}</span>
            </button>
          ))}
        </div>
      )}
    </>
  )
}

function GitStatusList({ status, sel, onSel }: { status: GitStatus | null; sel: string | null; onSel(p: { path: string; staged: boolean }): void }) {
  if (status?.files.length === 0) return <div className="muted">Working tree clean.</div>
  return (
    <>
      {status?.files.map((f) => {
        const staged = f.index !== ' ' && f.index !== '?'
        const letter = f.index === '?' ? 'U' : (staged ? f.index : f.worktree).trim() || 'M'
        return (
          <button key={f.path} className={`file-row ${sel === f.path ? 'on' : ''}`} onClick={() => onSel({ path: f.path, staged: staged && f.worktree === ' ' })}>
            <span className={`status-letter ${letter}`}>{letter}</span>
            <span className="path">{f.path}</span>
            {staged && <span className="muted">staged</span>}
          </button>
        )
      })}
    </>
  )
}

function CommitList({ log }: { log: GitCommit[] }) {
  return (
    <>
      {log.length === 0 && <div className="muted">No commits yet.</div>}
      {log.map((c) => (
        <div key={c.hash} className="commit">
          <span className="subject">{c.subject}</span>
          <span className="by">
            <span className="hash">{c.hash}</span> · {c.author} · {new Date(c.date).toLocaleString()}
          </span>
        </div>
      ))}
    </>
  )
}

function GitTab({ dir, running, refreshKey, label }: { dir: string | null; running: boolean; refreshKey: number; label?: string }) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [log, setLog] = useState<GitCommit[]>([])
  const [sel, setSel] = useState<{ path: string; staged: boolean } | null>(null)
  const [diff, setDiff] = useState<string>('')
  const [loading, setLoading] = useState(false)

  const refresh = useCallback(async () => {
    if (!dir) return
    setLoading(true)
    try {
      const [s, l] = await Promise.all([window.forge.gitStatus(dir), window.forge.gitLog(dir)])
      setStatus(s)
      setLog(l)
    } finally {
      setLoading(false)
    }
  }, [dir])

  useEffect(() => {
    void refresh()
  }, [refresh, refreshKey, running])

  useEffect(() => {
    if (!dir || !sel) {
      setDiff('')
      return
    }
    window.forge
      .gitDiff(dir, sel.path, sel.staged)
      .then(setDiff)
      .catch((e: Error) => setDiff(`error: ${e.message}`))
  }, [dir, sel, refreshKey])

  if (!dir) return <div className="empty">Choose a project folder to see its git status.</div>
  if (status && !status.isRepo) return <div className="empty">This folder is not a git repository.<br />Ask the agent to run <code>git init</code> if you want one.</div>

  return (
    <>
      <div className="panel-section">
        <div className="panel-title">
          <GitBranch size={12} /> <span className="grow">{label ? `${label} · ` : ''}{status?.branch ?? '…'}</span>
          {status && (status.ahead > 0 || status.behind > 0) && (
            <span>
              ↑{status.ahead} ↓{status.behind}
            </span>
          )}
          <button className="icon-btn sm" onClick={() => void refresh()} title="Refresh">
            <RefreshCw size={12} className={loading ? 'spin' : ''} />
          </button>
        </div>
        <GitStatusList status={status} sel={sel?.path ?? null} onSel={setSel} />
      </div>
      {sel && (
        <div className="panel-section">
          <div className="panel-title">Diff</div>
          {diff ? <DiffView diff={diff} title={sel.path} /> : <div className="muted">{status?.files.find((f) => f.path === sel.path)?.index === '?' ? 'Untracked file (no diff yet).' : 'No diff.'}</div>}
        </div>
      )}
      <div className="panel-section">
        <div className="panel-title">Recent commits</div>
        <CommitList log={log} />
      </div>
    </>
  )
}

function SubagentGitTab({ agent, refreshKey, sharedDir, running }: { agent: SubagentRecord; refreshKey: number; sharedDir: string | null; running: boolean }) {
  const [v, setV] = useState<SubagentGitView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setV(await window.forge.subagentGit(agent.id))
      setError(null)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [agent.id])
  useEffect(() => {
    void refresh()
  }, [refresh, refreshKey, agent.status, agent.steps])

  const activity = v?.gitActivity ?? []
  const worktreeLive = v?.worktree && v.status
  return (
    <>
      {error && <div className="test-result err">{error}</div>}
      {v?.worktree ? (
        <div className="panel-section">
          <div className="panel-title">
            <GitBranch size={12} /> <span className="grow">Worktree · {v.worktree.branch}</span>
            <button className="icon-btn sm" onClick={() => void refresh()} title="Refresh">
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
            </button>
          </div>
          <div className="kv">
            <span>State</span>
            <span>{v.worktree.state}{v.worktree.conflictFiles?.length ? ` (${v.worktree.conflictFiles.join(', ')})` : ''}</span>
            <span>Started from</span>
            <span>
              <code>{v.worktree.baseCommit.slice(0, 10)}</code>
              {v.worktree.snapshotOfUncommitted ? ' (snapshot incl. your uncommitted changes)' : ''}
            </span>
            <span>Location</span>
            <span className="truncate" title={v.worktree.path}>
              {v.worktree.path}
            </span>
          </div>
          {worktreeLive ? (
            <>
              <div className="panel-title">Changed in the worktree</div>
              {v.diff.trim() ? <DiffView diff={v.diff.length > 300_000 ? v.diff.slice(0, 300_000) : v.diff} title="All changes vs. start" maxHeight={420} /> : <div className="muted">No changes yet.</div>}
              <div className="panel-title">Commits</div>
              <CommitList log={v.log} />
            </>
          ) : (
            <div className="muted">The worktree was {v.worktree.state === 'integrated' ? 'integrated into the project and removed' : 'removed; its work is kept on the branch above'}.</div>
          )}
        </div>
      ) : (
        v && (
          <div className="info-box">
            <Info size={13} />
            <span>This subagent works in the shared project folder ({v.strategy === 'serialized' ? 'serialized writer with exclusive write access' : 'shared'}), so there is no separate branch. Its own edits are in the Changes tab; the status below is the shared tree (changes from every agent and you).</span>
          </div>
        )
      )}
      <div className="panel-section">
        <div className="panel-title">Git activity by this subagent</div>
        {activity.length === 0 && <div className="muted">It has not run any git commands.</div>}
        {activity.map((a, i) => (
          <div key={i} className="file-row static">
            <span className={`status-letter ${a.ok ? 'A' : 'D'}`}>{a.ok ? '✓' : '×'}</span>
            <span className="path">{a.summary}</span>
          </div>
        ))}
      </div>
      {v && !v.worktree && <GitTab dir={sharedDir} running={running} refreshKey={refreshKey} label="Shared tree" />}
    </>
  )
}

function Limit({ label, spent, limit }: { label: string; spent: number; limit: number }) {
  if (!limit) {
    return (
      <div className="kv">
        <span>{label} limit</span>
        <span className="muted">none</span>
      </div>
    )
  }
  const pct = Math.min(100, (spent / limit) * 100)
  return (
    <div className="panel-section" style={{ gap: 4 }}>
      <div className="kv">
        <span>{label} limit</span>
        <span>
          {fmtCost(spent, 2)} / {fmtCost(limit, 2)}
        </span>
      </div>
      <div className={`meter ${pct > 80 ? 'hot' : ''}`}>
        <div style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function BillingNote() {
  return (
    <div className="info-box">
      <span>
        Costs are <strong>estimates</strong> from the token counts the API reports × the selected provider’s published prices. Forge cannot see your credit balance;
        check it with your provider.{' '}
        <button className="link" onClick={() => void window.forge.openExternal('https://platform.claude.com/settings/billing')}>
          Claude billing <ExternalLink size={11} />
        </button>{' · '}<button className="link" onClick={() => void window.forge.openExternal('https://platform.openai.com/settings/organization/billing/overview')}>OpenAI billing <ExternalLink size={11} /></button>
      </span>
    </div>
  )
}

function UsageTab({ session, settings, refreshKey }: { session: Session | null; settings: PublicSettings | null; refreshKey: number }) {
  const [sum, setSum] = useState<UsageSummary | null>(null)
  const [su, setSu] = useState<SessionUsage | null>(null)
  useEffect(() => {
    void window.forge.usageSummary().then(setSum)
    if (session) void window.forge.sessionUsage(session.id).then(setSu).catch(() => setSu(null))
  }, [refreshKey, session?.usage.length, session?.id, session?.subagentCost, session])

  // Main agent from the session file. Subagents (persistent and legacy inline ones) from the
  // ledger, which records every request exactly once; without it, fall back to the session's own fields.
  const sess = useMemo(() => {
    let usage = ZERO_USAGE
    let cost = 0
    for (const r of session?.usage ?? []) {
      usage = addUsage(usage, r.usage)
      cost += r.cost ?? 0
    }
    if (su) return { usage: addUsage(usage, su.subagents.usage), mainCost: cost, subCost: su.subagents.cost, requests: (session?.usage.length ?? 0) + su.subagents.requests }
    let legacyUsage = ZERO_USAGE
    let legacy = 0
    for (const meta of Object.values(session?.toolMeta ?? {})) {
      if (meta.subagent) {
        legacyUsage = addUsage(legacyUsage, meta.subagent.usage)
        legacy += meta.subagent.cost ?? 0
      }
    }
    return { usage: addUsage(usage, legacyUsage), mainCost: cost, subCost: (session?.subagentCost ?? 0) + legacy, requests: session?.usage.length ?? 0 }
  }, [session, su])
  const total = sess.mainCost + sess.subCost

  return (
    <>
      <BillingNote />
      <div className="stat-grid">
        <div className="stat-card">
          <span className="muted">This session</span>
          <span className="big">{fmtCost(total, 3)}</span>
          <span className="sub">
            {sess.requests} req · {fmtTokens(totalIn(sess.usage))} in · {fmtTokens(sess.usage.output)} out
          </span>
        </div>
        <div className="stat-card">
          <span className="muted">Today</span>
          <span className="big">{fmtCost(sum?.today.cost ?? 0, 3)}</span>
          <span className="sub">{sum?.today.requests ?? 0} requests</span>
        </div>
        <div className="stat-card">
          <span className="muted">This month</span>
          <span className="big">{fmtCost(sum?.month.cost ?? 0, 2)}</span>
          <span className="sub">{sum?.month.requests ?? 0} requests</span>
        </div>
        <div className="stat-card">
          <span className="muted">Cache hits</span>
          <span className="big">{totalIn(sess.usage) ? Math.round((sess.usage.cacheRead / totalIn(sess.usage)) * 100) : 0}%</span>
          <span className="sub">{fmtTokens(sess.usage.cacheRead)} cached input</span>
        </div>
      </div>
      <div className="panel-section">
        <div className="panel-title">This session by agent</div>
        <div className="kv">
          <span>Main agent</span>
          <span>{fmtCost(sess.mainCost, 3)}</span>
          <span>Subagents (all depths)</span>
          <span>{fmtCost(sess.subCost, 3)}</span>
        </div>
      </div>
      {su && su.byModel.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">This session by model</div>
          <div className="kv">
            {su.byModel.map((m) => (
              <FragmentRow key={m.model} label={`${modelLabel(m.model)} · ${m.requests} req`} value={fmtCost(m.cost, 3)} />
            ))}
          </div>
        </div>
      )}
      {su && su.byProfile && su.byProfile.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">This session by API profile</div>
          <div className="kv" data-testid="session-usage-by-profile">
            {su.byProfile.map((p) => (
              <FragmentRow key={p.profileId ?? 'legacy'} label={`${p.name} · ${p.requests} req`} value={fmtCost(p.cost, 3)} />
            ))}
          </div>
        </div>
      )}
      {settings && (
        <div className="panel-section">
          <div className="panel-title">Spending limits (estimated)</div>
          <Limit label="Session" spent={total} limit={settings.limitPerSession} />
          <Limit label="Subagents (session)" spent={sess.subCost} limit={settings.subagents.limitSubagentsPerSession} />
          <Limit label="Daily" spent={sum?.today.cost ?? 0} limit={settings.limitDaily} />
          <Limit label="Monthly" spent={sum?.month.cost ?? 0} limit={settings.limitMonthly} />
        </div>
      )}
      <div className="panel-section">
        <div className="panel-title">Session tokens</div>
        <div className="kv">
          <span>Uncached input</span>
          <span>{sess.usage.input.toLocaleString()}</span>
          <span>Cache reads</span>
          <span>{sess.usage.cacheRead.toLocaleString()}</span>
          <span>Cache writes</span>
          <span>{(sess.usage.cacheWrite5m + sess.usage.cacheWrite1h + (sess.usage.cacheWrite30m ?? 0) + (sess.usage.cacheWrite12h ?? 0)).toLocaleString()}</span>
          <span>Output (incl. thinking)</span>
          <span>{sess.usage.output.toLocaleString()}</span>
        </div>
      </div>
      {sum && sum.byModel.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">All time by model</div>
          <div className="kv">
            {sum.byModel.map((m) => (
              <FragmentRow key={m.model} label={`${m.model} · ${m.requests} req`} value={fmtCost(m.cost, 3)} />
            ))}
          </div>
          {sum.unpricedRequests > 0 && <div className="muted">{sum.unpricedRequests} request(s) used a model without a known price and are not included.</div>}
        </div>
      )}
      {sum && sum.byProfile.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">All time by API profile</div>
          <div className="kv">
            {sum.byProfile.map((p) => (
              <FragmentRow key={p.profileId ?? 'legacy'} label={`${p.name} · ${p.requests} req`} value={fmtCost(p.cost, 3)} />
            ))}
          </div>
        </div>
      )}
    </>
  )
}

/** Tool activity of one agent, counted from its own conversation. */
function activityOf(messages: ApiMessage[], toolMeta: Record<string, ToolMeta>): { calls: number; edits: number; commands: number; failed: number; delegations: number } {
  const a = { calls: 0, edits: 0, commands: 0, failed: 0, delegations: 0 }
  for (const m of messages) {
    if (m.role !== 'assistant' || typeof m.content === 'string') continue
    for (const b of m.content) {
      if (b.type !== 'tool_use') continue
      a.calls++
      const name = String(b.name)
      const meta = toolMeta[String(b.id)]
      if (meta?.diff && meta.status === 'ok') a.edits++
      if (name === 'run_command') a.commands++
      if (name === 'task') a.delegations++
      if (meta && meta.status !== 'ok') a.failed++
    }
  }
  return a
}

function AgentUsageTab({ agent, session, settings, refreshKey, subagents, onOpenAgent }: { agent: SubagentRecord; session: Session | null; settings: PublicSettings | null; refreshKey: number; subagents: SubagentSummary[]; onOpenAgent(id: string): void }) {
  const [su, setSu] = useState<SessionUsage | null>(null)
  useEffect(() => {
    if (session) void window.forge.sessionUsage(session.id).then(setSu).catch(() => setSu(null))
  }, [refreshKey, session, agent.steps])
  const u = agent.usage
  const dur = agent.startedAt ? (agent.endedAt ?? Date.now()) - agent.startedAt : 0
  const profile = settings?.profiles.find((p) => p.id === agent.profileId)?.name ?? 'default profile'
  const sessionTotal = su ? su.total.cost : null
  // requests of this agent by model (a server-side fallback can answer with another model)
  const byModel = useMemo(() => {
    const m = new Map<string, { model: string; cost: number; requests: number }>()
    for (const r of agent.usageRecords) {
      const row = m.get(r.model) ?? { model: r.model, cost: 0, requests: 0 }
      row.cost += r.cost ?? 0
      row.requests++
      m.set(r.model, row)
    }
    return [...m.values()].sort((a, b) => b.cost - a.cost)
  }, [agent.usageRecords])
  // nested subagents started by this one (any depth): their spend is theirs, shown as a rollup
  const descendants = useMemo(() => {
    const out: SubagentSummary[] = []
    const walk = (pid: string): void => {
      for (const c of subagents.filter((x) => x.parentId === pid)) {
        out.push(c)
        walk(c.id)
      }
    }
    walk(agent.id)
    return out
  }, [subagents, agent.id])
  const nestedCost = descendants.reduce((s, d) => s + (su?.byAgent[d.id]?.cost ?? d.cost ?? 0), 0)
  const act = useMemo(() => activityOf(agent.messages, agent.toolMeta), [agent.messages, agent.toolMeta])
  return (
    <>
      <BillingNote />
      <div className="stat-grid">
        <div className="stat-card">
          <span className="muted">This subagent</span>
          <span className="big">{fmtCost(agent.cost, 3)}</span>
          <span className="sub">
            {agent.usageRecords.length} req · {fmtTokens(totalIn(u))} in · {fmtTokens(u.output)} out
          </span>
        </div>
        <div className="stat-card">
          <span className="muted">Session total</span>
          <span className="big">{fmtCost(sessionTotal, 3)}</span>
          <span className="sub">main agent + all subagents</span>
        </div>
        <div className="stat-card">
          <span className="muted">Steps</span>
          <span className="big">
            {agent.steps}
            <small>/{agent.maxSteps}</small>
          </span>
          <span className="sub">{fmtDuration(dur)}</span>
        </div>
        <div className="stat-card">
          <span className="muted">Cache hits</span>
          <span className="big">{totalIn(u) ? Math.round((u.cacheRead / totalIn(u)) * 100) : 0}%</span>
          <span className="sub">{fmtTokens(u.cacheRead)} cached input</span>
        </div>
      </div>
      <div className="panel-section">
        <div className="panel-title">Subagent</div>
        <div className="kv">
          <span>Model</span>
          <span>{modelLabel(agent.model)}</span>
          <span>Effort</span>
          <span>{agent.effort}</span>
          <span>API profile</span>
          <span>{profile}</span>
          <span>Uncached input</span>
          <span>{u.input.toLocaleString()}</span>
          <span>Cache reads</span>
          <span>{u.cacheRead.toLocaleString()}</span>
          <span>Cache writes</span>
          <span>{(u.cacheWrite5m + u.cacheWrite1h + (u.cacheWrite30m ?? 0) + (u.cacheWrite12h ?? 0)).toLocaleString()}</span>
          <span>Output (incl. thinking)</span>
          <span>{u.output.toLocaleString()}</span>
        </div>
      </div>
      {byModel.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">Requests by model</div>
          <div className="kv" data-testid="agent-usage-by-model">
            {byModel.map((m) => (
              <FragmentRow key={m.model} label={`${modelLabel(m.model)} · ${m.requests} req`} value={fmtCost(m.cost, 3)} />
            ))}
          </div>
        </div>
      )}
      <div className="panel-section">
        <div className="panel-title">Activity</div>
        <div className="kv">
          <span>Tool calls</span>
          <span>{act.calls}</span>
          <span>File edits</span>
          <span>{act.edits}</span>
          <span>Commands</span>
          <span>{act.commands}</span>
          <span>Delegations</span>
          <span>{act.delegations}</span>
          <span>Failed / denied</span>
          <span>{act.failed}</span>
        </div>
      </div>
      {descendants.length > 0 && (
        <div className="panel-section">
          <div className="panel-title">Nested subagents</div>
          <div className="muted" style={{ fontSize: 12 }}>
            Started by this subagent. Their spend is counted once, under each of them; with this subagent: {fmtCost((agent.cost ?? 0) + nestedCost, 3)}.
          </div>
          <div className="kv">
            {descendants.map((d) => (
              <FragmentRow key={d.id} label={<button className="link" onClick={() => onOpenAgent(d.id)}>{`${'↳ '.repeat(Math.max(1, d.depth - agent.depth))}${d.description}`}</button>} value={fmtCost(su?.byAgent[d.id]?.cost ?? d.cost, 3)} />
            ))}
          </div>
        </div>
      )}
      {settings && settings.subagents.limitPerSubagent > 0 && (
        <div className="panel-section">
          <div className="panel-title">Limit</div>
          <Limit label="Per subagent" spent={agent.cost ?? 0} limit={settings.subagents.limitPerSubagent} />
        </div>
      )}
    </>
  )
}

function SubagentsTab({ subagents, selected, onOpenAgent }: { subagents: SubagentSummary[]; selected: string | null; onOpenAgent(id: string): void }) {
  const [now, setNow] = useState(Date.now())
  const anyActive = subagents.some(isActive)
  useEffect(() => {
    if (!anyActive) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [anyActive])
  const tree = useMemo(() => subagentTree(subagents), [subagents])
  if (!subagents.length) {
    return (
      <div className="empty">
        No subagents in this session yet.
        <br />
        Ask the agent to delegate, e.g. <em>“Have an Opus subagent review these changes”</em>.
      </div>
    )
  }
  const running = subagents.filter((a) => a.status === 'running' || a.status === 'waiting').length
  const queued = subagents.filter((a) => a.status === 'queued').length
  return (
    <div className="panel-section">
      <div className="panel-title">
        <span className="grow">
          {subagents.length} subagent{subagents.length === 1 ? '' : 's'}
        </span>
        {running > 0 && <span>{running} running</span>}
        {queued > 0 && <span>· {queued} queued</span>}
      </div>
      <div className="agent-list" data-testid="subagent-list">
        {tree.map((a) => {
          const dur = a.startedAt ? (a.endedAt ?? now) - a.startedAt : 0
          const pct = Math.min(100, (a.steps / Math.max(1, a.maxSteps)) * 100)
          return (
            <button key={a.id} className={`agent-row ${selected === a.id ? 'on' : ''} ${a.status}`} style={{ paddingLeft: 10 + (a.depth - 1) * 16 }} onClick={() => onOpenAgent(a.id)} title="Show this subagent's conversation">
              <div className="agent-row-top">
                {a.depth > 1 && <span className="tree-elbow">└</span>}
                <Bot size={13} />
                <span className="agent-name truncate">{a.description}</span>
                <SubagentStatusBadge status={a.status} waitingFor={a.waitingFor} />
              </div>
              <div className="agent-row-meta">
                <span>{modelLabel(a.model)}</span>
                <span>{a.strategy === 'worktree' ? 'worktree' : a.strategy}</span>
                <span>{a.mode === 'background' ? 'background' : 'blocking'}</span>
                <span>{fmtDuration(dur)}</span>
                <span>{fmtCost(a.cost, 3)}</span>
              </div>
              <div className={`meter thin ${a.status === 'failed' ? 'hot' : ''}`}>
                <div style={{ width: `${a.status === 'completed' ? 100 : pct}%` }} />
              </div>
              {a.lastActivity && isActive(a) && <div className="agent-activity truncate">→ {a.lastActivity}</div>}
              {a.error && !isActive(a) && a.status !== 'completed' && <div className="agent-activity err truncate">{a.error}</div>}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function FragmentRow({ label, value }: { label: React.ReactNode; value: string }) {
  return (
    <>
      <span>{label}</span>
      <span>{value}</span>
    </>
  )
}
