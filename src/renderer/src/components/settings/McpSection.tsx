import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, LogIn, LogOut, Pencil, Plug, Plus, RefreshCw, ShieldCheck, Trash2, Wrench, XCircle } from 'lucide-react'
import type { McpProjectState, McpServerInput, McpServerView, McpToolInfo } from '@shared/types'
import { basename, cleanErr } from '../../lib'

type Preset = 'http' | 'k2' | 'stdio' | 'sse'

interface FormState {
  preset: Preset
  name: string
  url: string
  oauth: boolean
  oauthScopes: string
  oauthClientId: string
  headers: { name: string; value: string; saved: boolean }[]
  bearer: string
  hasBearer: boolean
  removeBearer: boolean
  command: string
  args: string
  env: string
  cwd: string
  enabledByDefault: boolean
  trustReadOnlyHints: boolean
}

const empty = (preset: Preset): FormState => ({
  preset,
  name: preset === 'k2' ? 'K2 MCPGateway' : '',
  url: '',
  oauth: preset === 'k2',
  oauthScopes: preset === 'k2' ? 'mcp:read mcp:write' : '',
  oauthClientId: '',
  headers: preset === 'k2' ? [{ name: 'X-Gateway-Token', value: '', saved: false }] : [],
  bearer: '',
  hasBearer: false,
  removeBearer: false,
  command: '',
  args: '',
  env: '',
  cwd: '',
  enabledByDefault: true,
  trustReadOnlyHints: false
})

function fromServer(s: McpServerView): FormState {
  return {
    preset: s.preset === 'k2-gateway' ? 'k2' : s.transport === 'stdio' ? 'stdio' : s.transport === 'sse' ? 'sse' : 'http',
    name: s.name,
    url: s.url ?? '',
    oauth: s.oauth,
    oauthScopes: s.oauthScopes ?? '',
    oauthClientId: s.oauthClientId ?? '',
    headers: [...s.headerNames.map((n) => ({ name: n, value: '', saved: true })), ...(s.requiredHeaders ?? []).map((n) => ({ name: n, value: '', saved: false }))],
    bearer: '',
    hasBearer: s.hasBearer,
    removeBearer: false,
    command: s.command ?? '',
    args: (s.args ?? []).join('\n'),
    // values are stored encrypted and never sent here: "NAME=" keeps the saved value
    env: (s.envNames ?? []).map((k) => `${k}=`).join('\n'),
    cwd: s.cwd ?? '',
    enabledByDefault: s.enabledByDefault,
    trustReadOnlyHints: s.trustReadOnlyHints
  }
}

function toInput(f: FormState, original?: McpServerView): McpServerInput {
  const transport = f.preset === 'stdio' ? 'stdio' : f.preset === 'sse' ? 'sse' : 'http'
  const headers: Record<string, string> = {}
  for (const h of f.headers) if (h.name.trim()) headers[h.name.trim()] = h.value
  const removeHeaders = (original?.headerNames ?? []).filter((n) => !f.headers.some((h) => h.name.trim() === n))
  const env: Record<string, string> = {}
  for (const line of f.env.split('\n')) {
    const i = line.indexOf('=')
    if (i > 0) env[line.slice(0, i).trim()] = line.slice(i + 1)
  }
  return {
    name: f.name,
    transport,
    ...(transport === 'stdio'
      ? { command: f.command, args: f.args.split('\n').map((a) => a.trim()).filter(Boolean), env, ...(f.cwd.trim() ? { cwd: f.cwd.trim() } : {}) }
      : { url: f.url, oauth: f.oauth, ...(f.oauthScopes.trim() ? { oauthScopes: f.oauthScopes.trim() } : {}), ...(f.oauthClientId.trim() ? { oauthClientId: f.oauthClientId.trim() } : {}), headers, removeHeaders }),
    oauth: transport !== 'stdio' && f.oauth,
    ...(f.removeBearer ? { bearerToken: null } : f.bearer.trim() ? { bearerToken: f.bearer.trim() } : {}),
    enabledByDefault: f.enabledByDefault,
    trustReadOnlyHints: f.trustReadOnlyHints,
    preset: f.preset === 'k2' ? 'k2-gateway' : null
  }
}

const STATE_LABEL: Record<string, string> = {
  disabled: 'disabled',
  disconnected: 'not connected',
  connecting: 'connecting…',
  connected: 'connected',
  needs_auth: 'sign-in required',
  needs_authorization: 'command not authorized',
  error: 'error'
}

function ServerForm({ initial, original, onCancel, onSaved }: { initial: FormState; original?: McpServerView; onCancel(): void; onSaved(v: McpServerView): void }) {
  const [f, setF] = useState<FormState>(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const set = (patch: Partial<FormState>): void => setF((x) => ({ ...x, ...patch }))
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      onSaved(await window.forge.mcpSave(toInput(f, original), original?.id))
    } catch (e) {
      setError(cleanErr(e))
    } finally {
      setBusy(false)
    }
  }
  const remote = f.preset !== 'stdio'
  return (
    <div className="key-card mcp-form" data-testid="mcp-form">
      {!original && (
        <div className="segmented wide">
          {(
            [
              ['http', 'Remote (Streamable HTTP)'],
              ['k2', 'K2 MCPGateway'],
              ['stdio', 'Local command'],
              ['sse', 'Legacy SSE']
            ] as [Preset, string][]
          ).map(([p, label]) => (
            <button key={p} className={f.preset === p ? 'on' : ''} onClick={() => setF({ ...empty(p), name: f.name && f.preset !== 'k2' ? f.name : empty(p).name })}>
              {label}
            </button>
          ))}
        </div>
      )}
      {f.preset === 'k2' && (
        <div className="info-box">
          <ShieldCheck size={13} />
          <span>
            K2 MCPGateway uses two layers: your <strong>gateway token</strong> (mint it on your gateway's Tokens or /install page) is sent as <code>X-Gateway-Token</code>, and a browser <strong>OAuth sign-in</strong> for the same user. After saving, press <strong>Sign in</strong>; Forge registers itself (DCR), opens the gateway's login and consent page, and keeps the tokens encrypted on this PC. The gateway still enforces your grants, roles and write approvals.
          </span>
        </div>
      )}
      <div className="field">
        <label>Name</label>
        <input className="input" value={f.name} maxLength={60} onChange={(e) => set({ name: e.target.value })} placeholder="e.g. Company tools" />
      </div>
      {remote ? (
        <>
          <div className="field">
            <label>{f.preset === 'k2' ? 'Gateway MCP endpoint' : 'Server URL'}</label>
            <input className="input mono" value={f.url} onChange={(e) => set({ url: e.target.value })} placeholder={f.preset === 'k2' ? 'https://your-gateway.example/mcp' : 'https://example.com/mcp'} />
          </div>
          {f.headers.map((h, i) => (
            <div className="field" key={i}>
              <label>
                <input
                  className="input mono"
                  value={h.name}
                  disabled={h.saved || (f.preset === 'k2' && i === 0)}
                  placeholder="Header name"
                  onChange={(e) => set({ headers: f.headers.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })}
                />
              </label>
              <div className="input-row">
                <input
                  className="input mono"
                  type="password"
                  autoComplete="off"
                  value={h.value}
                  placeholder={h.saved ? 'saved (encrypted) · type to replace' : f.preset === 'k2' && i === 0 ? 'mgw_… gateway token' : 'value (stored encrypted)'}
                  onChange={(e) => set({ headers: f.headers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })}
                />
                {!(f.preset === 'k2' && i === 0) && (
                  <button className="icon-btn sm" title="Remove header" onClick={() => set({ headers: f.headers.filter((_x, j) => j !== i) })}>
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            </div>
          ))}
          <div className="field">
            <label />
            <div className="input-row">
              <button className="btn sm" onClick={() => set({ headers: [...f.headers, { name: '', value: '', saved: false }] })}>
                <Plus size={12} /> Add header
              </button>
            </div>
          </div>
          <div className="field">
            <label>OAuth sign-in</label>
            <button className={`toggle ${f.oauth ? 'on' : ''}`} disabled={f.preset === 'k2'} onClick={() => set({ oauth: !f.oauth })} aria-label="toggle oauth" />
            <div className="help">OAuth 2.1 with PKCE in your browser, discovery and dynamic client registration. Tokens are encrypted on this PC and refreshed automatically.</div>
          </div>
          {f.oauth && (
            <>
              <div className="field">
                <label>Scopes (optional)</label>
                <input className="input mono" value={f.oauthScopes} onChange={(e) => set({ oauthScopes: e.target.value })} placeholder="space separated; empty = server default" />
              </div>
              <div className="field">
                <label>Client ID (optional)</label>
                <input className="input mono" value={f.oauthClientId} onChange={(e) => set({ oauthClientId: e.target.value })} placeholder="only for a pre-registered public client" />
              </div>
            </>
          )}
          {!f.oauth && (
            <div className="field">
              <label>Bearer token (optional)</label>
              <div className="input-row">
                <input className="input mono" type="password" autoComplete="off" value={f.bearer} placeholder={f.hasBearer && !f.removeBearer ? 'saved (encrypted) · type to replace' : 'sent as Authorization: Bearer …'} onChange={(e) => set({ bearer: e.target.value, removeBearer: false })} />
                {f.hasBearer && !f.removeBearer && (
                  <button className="btn sm" onClick={() => set({ removeBearer: true, bearer: '' })}>
                    Remove
                  </button>
                )}
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="info-box warn">
            <AlertTriangle size={13} />
            <span>Local servers run a program on this PC with your user's permissions. Forge only starts it after you explicitly authorize this exact command (and again whenever it changes).</span>
          </div>
          <div className="field">
            <label>Command</label>
            <input className="input mono" value={f.command} onChange={(e) => set({ command: e.target.value })} placeholder="e.g. npx" />
          </div>
          <div className="field">
            <label>Arguments (one per line)</label>
            <textarea className="input mono" rows={3} value={f.args} onChange={(e) => set({ args: e.target.value })} placeholder={'-y\n@modelcontextprotocol/server-filesystem\nC:\\path'} />
          </div>
          <div className="field">
            <label>Environment (KEY=value)</label>
            <textarea className="input mono" rows={2} value={f.env} onChange={(e) => set({ env: e.target.value })} placeholder="GITHUB_TOKEN=…" />
            <div className="help">Values are stored encrypted and never shown again. Leave a saved variable as <code>NAME=</code> to keep its value; remove the line to delete it.</div>
          </div>
          <div className="field">
            <label>Working directory</label>
            <input className="input mono" value={f.cwd} onChange={(e) => set({ cwd: e.target.value })} placeholder="optional absolute path" />
          </div>
        </>
      )}
      <div className="field">
        <label>Available in every project</label>
        <button className={`toggle ${f.enabledByDefault ? 'on' : ''}`} onClick={() => set({ enabledByDefault: !f.enabledByDefault })} aria-label="toggle default enabled" />
        <div className="help">Off: only in projects where you turn it on (in this list, while a session of that project is open).</div>
      </div>
      <div className="field">
        <label>Trust read-only hints</label>
        <button className={`toggle ${f.trustReadOnlyHints ? 'on' : ''}`} onClick={() => set({ trustReadOnlyHints: !f.trustReadOnlyHints })} aria-label="toggle trust read-only" />
        <div className="help">Run tools the server marks read-only without asking. Off: every tool call follows your approval mode (remote actions can change things).</div>
      </div>
      {error && (
        <div className="test-result err">
          <XCircle size={14} /> {error}
        </div>
      )}
      <div className="input-row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy} onClick={() => void save()}>
          {busy ? <Loader2 size={14} className="spin" /> : null} {original ? 'Save' : 'Add server'}
        </button>
      </div>
    </div>
  )
}

function ServerCard({ s, project, onEdit, onChanged, onError }: { s: McpServerView; project: McpProjectState | null; onEdit(): void; onChanged(): void; onError(m: string): void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [tools, setTools] = useState<McpToolInfo[] | null>(null)
  const [open, setOpen] = useState(false)
  const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label)
    try {
      await fn()
      onChanged()
    } catch (e) {
      onError(cleanErr(e))
    } finally {
      setBusy(null)
    }
  }
  const st = s.status
  const builtin = s.preset === 'computer-use'
  const ov = project?.overrides[s.id]
  const inProject = ov ?? s.enabledByDefault
  const tone = st.state === 'connected' ? 'ok' : st.state === 'error' ? 'err' : st.state === 'disabled' ? '' : 'warn'
  return (
    <div className="key-card mcp-card" data-testid="mcp-server">
      <div className="input-row">
        <Plug size={16} style={{ flex: 'none', color: tone === 'ok' ? 'var(--ok)' : tone === 'err' ? 'var(--err)' : 'var(--text-3)' }} />
        <span className="grow" style={{ minWidth: 0 }}>
          <strong>{s.name}</strong> {s.preset === 'k2-gateway' && <span className="badge">K2 gateway</span>} {s.preset === 'computer-use' && <span className="badge">built-in</span>} {s.pluginId && <span className="badge">from plugin</span>}
          <div className="muted truncate" style={{ fontSize: 12 }}>
            {s.transport === 'stdio' ? `${s.command} ${(s.args ?? []).join(' ')}` : s.url} · {s.transport === 'stdio' ? 'local command' : s.transport === 'sse' ? 'legacy SSE' : 'Streamable HTTP'}
            {s.headerNames.length > 0 && ` · headers: ${s.headerNames.join(', ')}`}
            {s.oauth && ' · OAuth'}
          </div>
        </span>
        <span className={`badge ${tone === 'ok' ? 'ok' : tone === 'err' ? 'error' : tone === 'warn' ? 'denied' : ''}`} data-testid="mcp-status">
          {STATE_LABEL[st.state] ?? st.state}
          {st.state === 'connected' ? ` · ${st.toolCount} tools` : ''}
        </span>
        {!builtin && <button className={`toggle ${s.enabled ? 'on' : ''}`} onClick={() => void run('enable', () => window.forge.mcpSetEnabled(s.id, !s.enabled))} aria-label="toggle server" title={s.enabled ? 'Disable' : 'Enable'} />}
      </div>
      {builtin && <div className="help">Bundled desktop + Chrome control. Turn it on, start it and add Chrome in Settings → Computer use.</div>}
      {st.error && st.state !== 'connected' && <div className={`test-result ${st.state === 'error' ? 'err' : ''}`}>{st.error}</div>}
      {s.requiredHeaders && s.requiredHeaders.length > 0 && <div className="test-result err">Needs values for: {s.requiredHeaders.join(', ')} (Edit).</div>}
      <div className="input-row wrap">
        <button className="btn sm" disabled={!s.enabled || busy !== null} onClick={() => void run('test', () => window.forge.mcpTest(s.id))}>
          {busy === 'test' ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} Test connection
        </button>
        {s.oauth && (
          <>
            <button className="btn sm primary" disabled={busy !== null} onClick={() => void run('signin', () => window.forge.mcpSignIn(s.id))} title="Opens your browser">
              {busy === 'signin' ? <Loader2 size={12} className="spin" /> : <LogIn size={12} />} {st.oauth?.signedIn ? 'Sign in again' : 'Sign in'}
            </button>
            {st.oauth?.signedIn && (
              <button className="btn sm" disabled={busy !== null} onClick={() => void run('signout', () => window.forge.mcpSignOut(s.id))} title="Revoke (when supported) and forget the tokens">
                <LogOut size={12} /> Sign out
              </button>
            )}
          </>
        )}
        {s.transport === 'stdio' &&
          (s.stdioAuthorized ? (
            <button className="btn sm" onClick={() => void run('auth', () => window.forge.mcpAuthorizeStdio(s.id, false))}>
              Revoke authorization
            </button>
          ) : (
            <button
              className="btn sm primary"
              onClick={() => {
                if (confirm(`Allow Forge to run this command on your PC?\n\n${s.command} ${(s.args ?? []).join(' ')}${s.cwd ? `\n(in ${s.cwd})` : ''}`)) void run('auth', () => window.forge.mcpAuthorizeStdio(s.id, true))
              }}
            >
              <ShieldCheck size={12} /> Authorize command
            </button>
          ))}
        <button
          className="btn sm"
          disabled={st.state !== 'connected'}
          onClick={() => {
            setOpen(!open)
            if (!open) void window.forge.mcpTools(s.id).then(setTools).catch((e) => onError(cleanErr(e)))
          }}
        >
          <Wrench size={12} /> Tools <ChevronRight size={12} style={{ transform: open ? 'rotate(90deg)' : 'none' }} />
        </button>
        {project && (
          <select
            className="input sm"
            value={ov === undefined ? 'default' : ov ? 'on' : 'off'}
            title={`Use in ${basename(project.projectDir)}`}
            onChange={(e) => void run('project', () => window.forge.mcpSetProjectServer(project.projectDir, s.id, e.target.value === 'default' ? null : e.target.value === 'on'))}
          >
            <option value="default">{basename(project.projectDir)}: default ({s.enabledByDefault ? 'on' : 'off'})</option>
            <option value="on">{basename(project.projectDir)}: on</option>
            <option value="off">{basename(project.projectDir)}: off</option>
          </select>
        )}
        <span className="grow" />
        {st.oauth?.signedIn && st.oauth.expiresAt && <span className="muted" style={{ fontSize: 11.5 }}>token until {new Date(st.oauth.expiresAt).toLocaleTimeString()}</span>}
        {!builtin && (
          <>
            <button className="icon-btn sm" title="Edit" onClick={onEdit}>
              <Pencil size={12} />
            </button>
            <button
              className="icon-btn sm"
              title="Remove"
              onClick={() => {
                if (confirm(`Remove the MCP server "${s.name}" and its saved credentials?`)) void run('remove', () => window.forge.mcpRemove(s.id))
              }}
            >
              <Trash2 size={12} />
            </button>
          </>
        )}
      </div>
      {project && <div className="muted" style={{ fontSize: 12 }}>{inProject && s.enabled ? `Available to Claude in ${basename(project.projectDir)}.` : `Not available in ${basename(project.projectDir)}.`}</div>}
      {open && (
        <div className="mcp-tools">
          {!tools && <Loader2 size={14} className="spin" />}
          {tools?.length === 0 && <div className="muted">This server exposes no tools.</div>}
          {tools?.map((t) => (
            <div key={t.name} className="mcp-tool">
              <code>{t.originalName}</code> {t.readOnly && <span className="badge ok">read-only</span>} {t.destructive && <span className="badge error">destructive</span>}
              <div className="muted">{t.description || t.title}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

/** Settings → MCP servers. */
export function McpSection({ projectDir }: { projectDir: string | null }) {
  const [servers, setServers] = useState<McpServerView[] | null>(null)
  const [project, setProject] = useState<McpProjectState | null>(null)
  const [editing, setEditing] = useState<string | 'new' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      const r = await window.forge.mcpList(projectDir)
      setServers(r.servers)
      setProject(r.project)
    } catch (e) {
      setError(cleanErr(e))
    }
  }, [projectDir])
  useEffect(() => {
    void load()
    return window.forge.onConfigChanged((w) => {
      if (w === 'mcp') void load()
    })
  }, [load])
  return (
    <section className="field-group" data-testid="mcp-settings">
      <h3>
        <Plug size={13} /> MCP servers
      </h3>
      <div className="muted" style={{ fontSize: 12.5 }}>
        Tools from connected servers become available to Claude (named <code>mcp__server__tool</code>) and to its subagents. Every call follows your approval mode unless you trust a server's read-only hints. Credentials are encrypted on this PC and never shown to Claude.
        {projectDir ? ` Per-project choices apply to ${basename(projectDir)}.` : ' Open a session with a project folder to choose per-project servers.'}
      </div>
      {servers === null && <Loader2 size={16} className="spin" />}
      {servers?.length === 0 && editing !== 'new' && <div className="empty">No MCP servers yet.</div>}
      {servers?.map((s) =>
        editing === s.id ? (
          <ServerForm key={s.id} initial={fromServer(s)} original={s} onCancel={() => setEditing(null)} onSaved={() => (setEditing(null), void load())} />
        ) : (
          <ServerCard key={s.id} s={s} project={project} onEdit={() => setEditing(s.id)} onChanged={() => void load()} onError={setError} />
        )
      )}
      {editing === 'new' ? (
        <ServerForm initial={empty('http')} onCancel={() => setEditing(null)} onSaved={() => (setEditing(null), void load())} />
      ) : (
        <div>
          <button className="btn" onClick={() => setEditing('new')}>
            <Plus size={14} /> Add MCP server
          </button>
        </div>
      )}
      {error && (
        <div className="test-result err">
          <XCircle size={14} /> {error}
          <button className="link" onClick={() => setError(null)}>
            dismiss
          </button>
        </div>
      )}
      {servers && servers.some((s) => s.status.state === 'connected') && (
        <div className="test-result ok">
          <CheckCircle2 size={14} /> {servers.filter((s) => s.status.state === 'connected').length} connected
        </div>
      )}
    </section>
  )
}
