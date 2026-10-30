import { useCallback, useEffect, useState } from 'react'
import { AlertTriangle, BookOpen, Bot, Download, Loader2, Package, Plug, RefreshCw, ShieldAlert, ShieldCheck, Store, TerminalSquare, Trash2, XCircle } from 'lucide-react'
import type { InstalledPluginView, MarketplaceView } from '@shared/types'
import { basename, cleanErr, relTime } from '../../lib'

function InstalledCard({ p, projects, onChanged, onError }: { p: InstalledPluginView; projects: string[]; onChanged(): void; onError(m: string): void }) {
  const [busy, setBusy] = useState<string | null>(null)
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
  const c = p.components
  const runnableHooks = c.hooks.filter((h) => h.supported)
  return (
    <div className="key-card plugin-card" data-testid="installed-plugin">
      <div className="input-row">
        <Package size={16} style={{ flex: 'none', color: p.enabled ? 'var(--ok)' : 'var(--text-3)' }} />
        <span className="grow" style={{ minWidth: 0 }}>
          <strong>{p.name}</strong> <span className="muted">@{p.marketplaceName}</span> {p.version && <span className="badge">v{p.version}</span>}
          {p.description && <div className="muted truncate" style={{ fontSize: 12 }}>{p.description}</div>}
        </span>
        <button className={`toggle ${p.enabled ? 'on' : ''}`} onClick={() => void run('enable', () => window.forge.setPluginEnabled(p.id, !p.enabled))} aria-label="toggle plugin" />
      </div>
      <div className="plugin-components">
        {c.skills.length > 0 && (
          <span title={c.skills.map((s) => `${s.name}: ${s.description}`).join('\n')}>
            <BookOpen size={12} /> {c.skills.length} skill{c.skills.length === 1 ? '' : 's'}
          </span>
        )}
        {c.commands.length > 0 && (
          <span title={c.commands.map((s) => `/${s.name}`).join('\n')}>
            <TerminalSquare size={12} /> {c.commands.length} command{c.commands.length === 1 ? '' : 's'}
          </span>
        )}
        {c.agents.length > 0 && (
          <span title={c.agents.map((s) => `${s.name}: ${s.description}`).join('\n')}>
            <Bot size={12} /> {c.agents.length} agent{c.agents.length === 1 ? '' : 's'}
          </span>
        )}
        {c.hooks.length > 0 && (
          <span>
            <ShieldAlert size={12} /> {c.hooks.length} hook{c.hooks.length === 1 ? '' : 's'}
          </span>
        )}
        {c.mcpServers.length > 0 && (
          <span title="Registered (disabled) in MCP servers">
            <Plug size={12} /> {c.mcpServers.length} MCP server{c.mcpServers.length === 1 ? '' : 's'}
          </span>
        )}
        {!c.skills.length && !c.commands.length && !c.agents.length && !c.hooks.length && !c.mcpServers.length && <span className="muted">no components</span>}
      </div>
      <div className="field compact">
        <label>Scope</label>
        <select className="input sm" value={p.scope} onChange={(e) => void run('scope', () => window.forge.setPluginScope(p.id, e.target.value as 'user' | 'project', p.projects))}>
          <option value="user">All projects</option>
          <option value="project">Only selected projects</option>
        </select>
      </div>
      {p.scope === 'project' && (
        <div className="check-grid">
          {projects.length === 0 && <span className="muted">No project folders used yet.</span>}
          {projects.map((d) => (
            <label key={d} className={`check-chip ${p.projects.includes(d) ? 'on' : ''}`} title={d}>
              <input type="checkbox" checked={p.projects.includes(d)} onChange={() => void run('scope', () => window.forge.setPluginScope(p.id, 'project', p.projects.includes(d) ? p.projects.filter((x) => x !== d) : [...p.projects, d]))} />
              {basename(d)}
            </label>
          ))}
        </div>
      )}
      {runnableHooks.length > 0 && (
        <div className={`hook-box ${p.hooksApproved ? 'ok' : ''}`}>
          <div className="input-row">
            {p.hooksApproved ? <ShieldCheck size={14} /> : <AlertTriangle size={14} />}
            <span className="grow">{p.hooksApproved ? 'Hooks approved: these commands run on the listed events.' : 'Hooks are off. They run shell commands on your PC, so they only run after you approve exactly these commands:'}</span>
            {p.hooksApproved ? (
              <button className="btn sm" onClick={() => void run('hooks', () => window.forge.approvePluginHooks(p.id, false))}>
                Turn off hooks
              </button>
            ) : (
              <button
                className="btn sm primary"
                onClick={() => {
                  if (confirm(`Allow ${p.name} to run these commands on your PC?\n\n${runnableHooks.map((h) => `${h.event}${h.matcher ? ` [${h.matcher}]` : ''}: ${h.command}`).join('\n')}\n\nHooks can block actions or add context; they can never approve anything on your behalf. They never run in read-only mode. Updating the plugin turns them off again until you re-approve.`))
                    void run('hooks', () => window.forge.approvePluginHooks(p.id, true))
                }}
              >
                Approve hooks
              </button>
            )}
          </div>
          <div className="hook-list">
            {c.hooks.map((h, i) => (
              <div key={i} className={`hook-row ${h.supported ? '' : 'unsupported'}`}>
                <span className="badge">{h.event}</span>
                {h.matcher && <code>{h.matcher}</code>}
                {h.condition && <code>if {h.condition}</code>}
                <code className="grow truncate" title={h.command}>
                  {h.command}
                </code>
                {h.async && <span className="muted">async</span>}
                {!h.supported && <span className="muted">{h.reason}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
      {p.unsupported.length > 0 && (
        <details className="unsupported">
          <summary>
            {p.unsupported.length} part{p.unsupported.length === 1 ? '' : 's'} Forge cannot run
          </summary>
          <ul>
            {p.unsupported.map((u, i) => (
              <li key={i}>{u}</li>
            ))}
          </ul>
        </details>
      )}
      <div className="input-row">
        <span className="muted grow" style={{ fontSize: 12 }}>
          Updated {relTime(p.updatedAt)}
        </span>
        <button className="btn sm" disabled={busy !== null} onClick={() => void run('update', () => window.forge.updatePlugin(p.id))}>
          {busy === 'update' ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} Update
        </button>
        <button
          className="btn sm danger"
          disabled={busy !== null}
          onClick={() => {
            if (confirm(`Uninstall ${p.name}? Its skills, commands, agents, hooks and MCP servers are removed.`)) void run('uninstall', () => window.forge.uninstallPlugin(p.id))
          }}
        >
          <Trash2 size={12} /> Uninstall
        </button>
      </div>
    </div>
  )
}

function MarketplaceCard({ m, onChanged, onError }: { m: MarketplaceView; onChanged(): void; onError(e: string): void }) {
  const [busy, setBusy] = useState<string | null>(null)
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
  const install = (name: string): void => {
    if (!m.trusted) {
      if (!confirm(`"${m.name}" (${m.source}) is not marked as trusted.\n\nPlugins add instructions to Claude's context and can declare hooks and MCP servers. Hooks never run and MCP servers stay disabled until you approve them, but only install from sources you trust.\n\nTrust this marketplace and install ${name}?`)) return
      void run(`install:${name}`, async () => {
        await window.forge.trustMarketplace(m.id, true)
        await window.forge.installPlugin(m.id, name)
      })
      return
    }
    void run(`install:${name}`, () => window.forge.installPlugin(m.id, name))
  }
  return (
    <div className="key-card" data-testid="marketplace">
      <div className="input-row">
        <Store size={16} style={{ flex: 'none' }} />
        <span className="grow" style={{ minWidth: 0 }}>
          <strong>{m.name}</strong> {m.trusted ? <span className="badge ok">trusted</span> : <span className="badge denied">untrusted</span>}
          <div className="muted truncate" style={{ fontSize: 12 }}>
            {m.source}
            {m.owner ? ` · ${m.owner}` : ''}
            {m.lastFetched ? ` · fetched ${relTime(m.lastFetched)}` : ''}
          </div>
        </span>
        <button className="btn sm" onClick={() => void run('trust', () => window.forge.trustMarketplace(m.id, !m.trusted))}>
          {m.trusted ? 'Untrust' : 'Trust'}
        </button>
        <button className="icon-btn sm" title="Refresh" disabled={busy !== null} onClick={() => void run('refresh', () => window.forge.refreshMarketplace(m.id))}>
          <RefreshCw size={12} className={busy === 'refresh' ? 'spin' : ''} />
        </button>
        <button
          className="icon-btn sm"
          title="Remove marketplace"
          onClick={() => {
            if (confirm(`Remove the marketplace "${m.name}"?`)) void run('remove', () => window.forge.removeMarketplace(m.id))
          }}
        >
          <Trash2 size={12} />
        </button>
      </div>
      {m.description && <div className="muted" style={{ fontSize: 12.5 }}>{m.description}</div>}
      {m.error && <div className="test-result err">{m.error}</div>}
      <div className="plugin-entries">
        {m.plugins.map((p) => (
          <div key={p.name} className="plugin-entry" data-testid="marketplace-plugin">
            <span className="grow" style={{ minWidth: 0 }}>
              <strong>{p.name}</strong> {p.version && <span className="muted">v{p.version}</span>} {p.author && <span className="muted">· {p.author}</span>}
              {p.description && <div className="muted truncate" style={{ fontSize: 12 }}>{p.description}</div>}
              {!p.sourceSupported && <div className="test-result err" style={{ fontSize: 12 }}>{p.unsupportedReason}</div>}
            </span>
            {p.installedId ? (
              p.updateAvailable ? (
                <button className="btn sm primary" disabled={busy !== null} onClick={() => void run(`install:${p.name}`, () => window.forge.updatePlugin(p.installedId!))}>
                  Update to v{p.version}
                </button>
              ) : (
                <span className="badge ok">installed{p.installedVersion ? ` v${p.installedVersion}` : ''}</span>
              )
            ) : (
              <button className="btn sm" disabled={!p.sourceSupported || busy !== null} onClick={() => install(p.name)}>
                {busy === `install:${p.name}` ? <Loader2 size={12} className="spin" /> : <Download size={12} />} Install
              </button>
            )}
          </div>
        ))}
        {m.plugins.length === 0 && <div className="muted">This marketplace lists no plugins.</div>}
      </div>
    </div>
  )
}

/** Settings → Plugins: Claude Code-compatible marketplaces, plugins, skills, commands, agents and hooks. */
export function PluginsSection() {
  const [markets, setMarkets] = useState<MarketplaceView[] | null>(null)
  const [installed, setInstalled] = useState<InstalledPluginView[]>([])
  const [projects, setProjects] = useState<string[]>([])
  const [source, setSource] = useState('')
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      const [m, i, p] = await Promise.all([window.forge.marketplaces(), window.forge.installedPlugins(), window.forge.listProjects()])
      setMarkets(m)
      setInstalled(i)
      setProjects(p)
    } catch (e) {
      setError(cleanErr(e))
    }
  }, [])
  useEffect(() => {
    void load()
    return window.forge.onConfigChanged((w) => {
      if (w === 'plugins') void load()
    })
  }, [load])
  const add = async (): Promise<void> => {
    setAdding(true)
    setError(null)
    try {
      await window.forge.addMarketplace(source)
      setSource('')
      await load()
    } catch (e) {
      setError(cleanErr(e))
    } finally {
      setAdding(false)
    }
  }
  return (
    <section className="field-group" data-testid="plugin-settings">
      <h3>
        <Package size={13} /> Plugins & marketplaces
      </h3>
      <div className="muted" style={{ fontSize: 12.5 }}>
        Install Claude Code plugins: <strong>skills</strong> (Claude loads one when it matches the task), <strong>slash commands</strong> (type <code>/</code> in the message box), <strong>custom agents</strong> (usable as subagents, within your model allowlist) and <strong>hooks</strong>. Marketplace content is untrusted until you trust a source and install a plugin.
      </div>
      <div className="input-row">
        <input
          className="input mono"
          value={source}
          placeholder="owner/repo (e.g. CrazyMan28/claude-marketplace), a github.com URL, or a local folder"
          onChange={(e) => setSource(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && source.trim() && void add()}
        />
        <button className="btn primary" disabled={!source.trim() || adding} onClick={() => void add()}>
          {adding ? <Loader2 size={14} className="spin" /> : <Store size={14} />} Add marketplace
        </button>
      </div>
      {error && (
        <div className="test-result err">
          <XCircle size={14} /> {error}
        </div>
      )}
      {markets === null && <Loader2 size={16} className="spin" />}
      {installed.length > 0 && <div className="panel-title">Installed</div>}
      {installed.map((p) => (
        <InstalledCard key={p.id} p={p} projects={projects} onChanged={() => void load()} onError={setError} />
      ))}
      {markets && markets.length > 0 && <div className="panel-title">Marketplaces</div>}
      {markets?.length === 0 && <div className="empty">No marketplaces yet. Add one above.</div>}
      {markets?.map((m) => <MarketplaceCard key={m.id} m={m} onChanged={() => void load()} onError={setError} />)}
    </section>
  )
}
