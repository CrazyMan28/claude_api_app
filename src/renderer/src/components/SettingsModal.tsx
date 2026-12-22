import { useEffect, useState, type ReactNode } from 'react'
import { motion } from 'framer-motion'
import { Bell, Bot, KeyRound, LogOut, Monitor, MousePointer2, Package, Plug, Settings2, Smartphone, SquareTerminal, Wifi, WifiOff, X } from 'lucide-react'
import type { ApprovalMode, JobSettings, MobileBridge, PublicSettings, Settings, SubagentSettings } from '@shared/types'
import { EFFORTS, findModel, modelEfforts, modelLabel, pickerModels, priceLabel, type Provider, type Effort } from '@shared/models'
import { RemoteSection } from './RemoteSection'
import { ProfilesSection } from './settings/ProfilesSection'
import { SubagentSection } from './settings/SubagentSection'
import { CommandsSection } from './settings/CommandsSection'
import { McpSection } from './settings/McpSection'
import { PluginsSection } from './settings/PluginsSection'
import { ComputerUseSection } from './settings/ComputerUseSection'
import { cleanErr } from '../lib'

export type SettingsTab = 'general' | 'profiles' | 'subagents' | 'commands' | 'mcp' | 'computer' | 'plugins' | 'phone'

interface Props {
  settings: PublicSettings
  availableModels: string[] | null
  /** project of the open session (for per-project MCP choices) */
  projectDir: string | null
  initialTab?: SettingsTab
  onClose(): void
  onChange(s: PublicSettings): void
  onModels(ids: string[], profileId: string): void
}

const APPROVAL_LABELS: Record<ApprovalMode, string> = {
  ask: 'Ask before edits and commands',
  'auto-edits': 'Auto-approve edits, ask before commands',
  auto: 'Auto-approve everything (careful)',
  'read-only': 'Read-only (block edits and commands)'
}

/** Options for a model picker, newest first. `current` stays listed even if it would be hidden. */
export function ModelOptions({ available, provider = 'anthropic', current }: { available: string[] | null; provider?: Provider | 'all'; current?: string }) {
  return (
    <>
      {pickerModels(provider, available, current ? [current] : []).map((id) => {
        const price = priceLabel(id)
        return (
          <option key={id} value={id}>
            {modelLabel(id)}
            {available && !available.includes(id) ? ' (not listed for your org)' : ''}
            {price ? ` · ${price} per MTok` : ' (price unknown)'}
          </option>
        )
      })}
    </>
  )
}

/** Looks for new models and prices now; Forge also does this on its own. */
function RefreshModels() {
  const [state, setState] = useState<{ busy: boolean; text: string }>({ busy: false, text: '' })
  const refresh = async (): Promise<void> => {
    setState({ busy: true, text: '' })
    const started = Date.now()
    try {
      const { checkedAt } = await window.forge.refreshModels()
      setState({ busy: false, text: checkedAt && checkedAt >= started ? 'Model list is up to date.' : 'Could not reach the provider. Showing the last known list.' })
    } catch (e) {
      setState({ busy: false, text: cleanErr(e) })
    }
  }
  return (
    <div className="help">
      New models from your API profiles appear here on their own.{' '}
      <button className="link" disabled={state.busy} onClick={() => void refresh()} data-testid="refresh-models">
        {state.busy ? 'Checking…' : 'Refresh models'}
      </button>{' '}
      <span role="status">{state.text}</span>
    </div>
  )
}

const TABS: { id: SettingsTab; label: string; icon: ReactNode }[] = [
  { id: 'general', label: 'General', icon: <Settings2 size={14} /> },
  { id: 'profiles', label: 'API profiles', icon: <KeyRound size={14} /> },
  { id: 'subagents', label: 'Subagents', icon: <Bot size={14} /> },
  { id: 'commands', label: 'Commands', icon: <SquareTerminal size={14} /> },
  { id: 'mcp', label: 'MCP servers', icon: <Plug size={14} /> },
  { id: 'computer', label: 'Computer use', icon: <MousePointer2 size={14} /> },
  { id: 'plugins', label: 'Plugins', icon: <Package size={14} /> },
  { id: 'phone', label: 'Phone', icon: <Smartphone size={14} /> }
]

export function SettingsModal({ settings, availableModels, projectDir, initialTab, onClose, onChange, onModels }: Props) {
  const [tab, setTab] = useState<SettingsTab>(initialTab ?? (settings.hasApiKey ? 'general' : 'profiles'))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const update = async (patch: Partial<Settings>): Promise<void> => {
    try {
      onChange(await window.forge.updateSettings(patch))
    } catch (e) {
      setError(cleanErr(e))
    }
  }
  const updateSub = (patch: Partial<SubagentSettings>): Promise<void> => update({ subagents: { ...settings.subagents, ...patch } })
  const updateJobs = (patch: Partial<JobSettings>): Promise<void> => update({ jobs: { ...settings.jobs, ...patch } })

  const num = (v: string): number => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : 0
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <motion.div className={`modal ${window.forge.mobile ? '' : 'wide'}`} initial={{ opacity: 0, y: 16, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 360, damping: 30 }}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={onClose} title="Close (Esc)">
            <X size={16} />
          </button>
        </div>
        {window.forge.mobile ? (
          <MobileSettingsBody bridge={window.forge.mobile} settings={settings} />
        ) : (
          <div className="settings-layout">
            <nav className="settings-nav" aria-label="Settings sections">
              {TABS.map((t) => (
                <button key={t.id} className={`settings-tab ${tab === t.id ? 'on' : ''}`} onClick={() => setTab(t.id)} data-tab={t.id}>
                  {t.icon} {t.label}
                </button>
              ))}
            </nav>
            <div className="modal-body">
              {error && (
                <div className="test-result err">
                  {error}{' '}
                  <button className="link" onClick={() => setError(null)}>
                    dismiss
                  </button>
                </div>
              )}
              {tab === 'profiles' && <ProfilesSection settings={settings} onChange={onChange} onModels={onModels} />}
              {tab === 'general' && (
                <>
                  <section className="field-group">
                    <h3>Model defaults for new sessions</h3>
                    <div className="field">
                      <label>Model</label>
                      <select className="input" value={settings.defaultModel} onChange={(e) => void update({ defaultModel: e.target.value })}>
                        <ModelOptions available={null} provider="all" current={settings.defaultModel} />
                      </select>
                      <RefreshModels />
                    </div>
                    <div className="field">
                      <label>Thinking effort</label>
                      <select className="input" value={settings.defaultEffort} onChange={(e) => void update({ defaultEffort: e.target.value as Effort })}>
                        {modelEfforts(settings.defaultModel).map((e) => (
                          <option key={e} value={e}>
                            {e}
                          </option>
                        ))}
                      </select>
                      <div className="help">Higher effort means deeper reasoning and more output tokens. "high" is a strong default for coding; "xhigh"/"max" for the hardest problems.</div>
                    </div>
                    <div className="field">
                      <label>Refusal fallback</label>
                      <button className={`toggle ${settings.refusalFallback ? 'on' : ''}`} onClick={() => void update({ refusalFallback: !settings.refusalFallback })} aria-label="toggle fallback" />
                      <div className="help">If a safety classifier declines a request, let the API retry it on Anthropic's recommended fallback model (fallbacks: "default"). Billed at that model's rates.</div>
                    </div>
                  </section>

                  <section className="field-group">
                    <h3>Agent</h3>
                    <div className="field">
                      <label>Approvals</label>
                      <select className="input" value={settings.approvalMode} onChange={(e) => void update({ approvalMode: e.target.value as ApprovalMode })}>
                        {(Object.keys(APPROVAL_LABELS) as ApprovalMode[]).map((m) => (
                          <option key={m} value={m}>
                            {APPROVAL_LABELS[m]}
                          </option>
                        ))}
                      </select>
                      <div className="help">Applies to the main agent, every subagent, MCP tool calls and plugin hooks (hooks never run in read-only mode).</div>
                    </div>
                    <div className="field">
                      <label>Max requests per run</label>
                      <input className="input" type="number" min={1} max={1000} value={settings.maxStepsPerRun} onChange={(e) => void update({ maxStepsPerRun: num(e.target.value) || 1 })} />
                      <div className="help">The agent pauses after this many model requests in one run; press Continue to keep going.</div>
                    </div>
                    <div className="field">
                      <label>Project instructions</label>
                      <button className={`toggle ${settings.loadProjectClaudeDir ? 'on' : ''}`} onClick={() => void update({ loadProjectClaudeDir: !settings.loadProjectClaudeDir })} aria-label="toggle project claude dir" />
                      <div className="help">Offer the skills, slash commands and agents in a project's own <code>.claude/</code> folder (never its hooks).</div>
                    </div>
                  </section>

                  <section className="field-group">
                    <h3>Spending limits (USD, estimated · 0 = no limit)</h3>
                    <div className="field">
                      <label>Per session</label>
                      <input className="input" type="number" min={0} step={0.5} value={settings.limitPerSession} onChange={(e) => void update({ limitPerSession: num(e.target.value) })} />
                    </div>
                    <div className="field">
                      <label>Per day</label>
                      <input className="input" type="number" min={0} step={1} value={settings.limitDaily} onChange={(e) => void update({ limitDaily: num(e.target.value) })} />
                    </div>
                    <div className="field">
                      <label>Per month</label>
                      <input className="input" type="number" min={0} step={5} value={settings.limitMonthly} onChange={(e) => void update({ limitMonthly: num(e.target.value) })} />
                      <div className="help">
                        Checked before every request, including subagents' (requests already in flight count too). A single request can overshoot slightly. For a hard cap enforced by Anthropic, also set a workspace spend limit in the Console. Subagent-specific limits are under Subagents.
                      </div>
                    </div>
                  </section>
                </>
              )}
              {tab === 'subagents' && <SubagentSection settings={settings} availableModels={availableModels} update={updateSub} />}
              {tab === 'commands' && <CommandsSection settings={settings} update={updateJobs} />}
              {tab === 'mcp' && <McpSection projectDir={projectDir} />}
              {tab === 'computer' && <ComputerUseSection settings={settings} onChange={onChange} />}
              {tab === 'plugins' && <PluginsSection />}
              {tab === 'phone' && <RemoteSection settings={settings} onChange={onChange} />}
            </div>
          </div>
        )}
      </motion.div>
    </div>
  )
}

/** Settings in the Android app: the PC owns the API keys and the agent settings. */
function MobileSettingsBody({ bridge, settings }: { bridge: MobileBridge; settings: PublicSettings }) {
  const [online, setOnline] = useState(true)
  const [notif, setNotif] = useState<{ permission: string; background: boolean; detail: string } | null>(null)
  useEffect(() => bridge.onConnection(setOnline), [bridge])
  useEffect(() => {
    void bridge.notifications?.status().then(setNotif)
  }, [bridge])
  return (
    <div className="modal-body">
      <section className="field-group">
        <h3>
          <Monitor size={13} /> Connected PC
        </h3>
        <div className="key-card">
          <div className="input-row">
            {online ? <Wifi size={16} style={{ color: 'var(--ok)' }} /> : <WifiOff size={16} style={{ color: 'var(--warn)' }} />}
            <span style={{ flex: 1, minWidth: 0 }}>
              <code className="truncate">{bridge.host}</code>
              <div className="muted" style={{ fontSize: 12 }}>
                {online ? 'Connected over Tailscale' : 'Reconnecting… make sure Tailscale is on and Forge is running on the PC.'}
              </div>
            </span>
          </div>
          <button
            className="btn danger"
            onClick={() => {
              if (confirm('Unpair this phone? You will need to scan a new QR code from Forge on your PC.')) void bridge.unpair()
            }}
          >
            <LogOut size={14} /> Unpair this phone
          </button>
        </div>
      </section>
      {bridge.notifications && (
        <section className="field-group">
          <h3>
            <Bell size={13} /> Notifications
          </h3>
          <div className="key-card">
            <div className="input-row">
              <Bell size={15} style={{ color: notif?.permission === 'granted' && notif.background ? 'var(--ok)' : 'var(--warn)' }} />
              <span className="grow" style={{ fontSize: 13 }}>
                {notif ? notif.detail : 'Checking…'}
              </span>
            </div>
            {notif && (notif.permission !== 'granted' || !notif.background) && notif.permission !== 'unavailable' && (
              <button
                className="btn primary"
                onClick={async () => {
                  await bridge.notifications!.enable()
                  setNotif(await bridge.notifications!.status())
                }}
              >
                <Bell size={14} /> Turn on notifications
              </button>
            )}
            <div className="muted" style={{ fontSize: 12 }}>
              When Claude asks you a question, a notification appears even when Forge is closed. Forge keeps a small background connection to your computer over Tailscale for this (shown as an ongoing notification). Without it, questions only show up when you open Forge.
            </div>
          </div>
        </section>
      )}
      <section className="field-group">
        <h3>On the PC</h3>
        <div className="key-card">
          <div className="input-row">
            <KeyRound size={15} style={{ color: settings.hasApiKey ? 'var(--ok)' : 'var(--warn)' }} />
            <span>{settings.hasApiKey ? `${settings.profiles.length} API profile${settings.profiles.length === 1 ? '' : 's'} on the PC (keys never leave the PC)` : 'No API key yet. Add one in Forge on the PC.'}</span>
          </div>
          <div className="muted">
            Approvals: {APPROVAL_LABELS[settings.approvalMode]}
            <br />
            New sessions: {findModel(settings.defaultModel)?.label ?? settings.defaultModel} · {settings.defaultEffort} effort
            <br />
            Subagents: {settings.subagents.allowedModels.map((m) => findModel(m)?.label ?? m).join(', ') || 'off'}
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            Change these, MCP servers and plugins in Forge Settings on the PC.
          </div>
        </div>
      </section>
    </div>
  )
}
