import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy, Eye, EyeOff, FolderOpen, Globe, KeyRound, Loader2, MonitorPlay, Play, RefreshCw, Square, TriangleAlert } from 'lucide-react'
import type { ComputerUseChromeInfo, ComputerUsePairing, ComputerUseStatus, MacPermissionKind, MacPermissionState, PublicSettings } from '@shared/types'
import { cleanErr } from '../../lib'

interface Props {
  settings: PublicSettings
  onChange(s: PublicSettings): void
}

const STATE_LABEL: Record<ComputerUseStatus['state'], string> = {
  not_installed: 'Not installed',
  installing: 'Installing…',
  stopped: 'Stopped',
  starting: 'Starting…',
  running: 'Running',
  attached: 'Running',
  error: 'Error'
}

const PERMISSION_LABEL: Record<MacPermissionState, string> = {
  granted: 'Allowed', denied: 'Not allowed', not_determined: 'Not requested', restricted: 'Restricted by macOS', not_required: 'Not required'
}

function CopyBtn({ text, label, disabled = false, testId }: { text: string; label: string; disabled?: boolean; testId?: string }) {
  const [done, setDone] = useState(false)
  const [copyError, setCopyError] = useState<string | null>(null)
  const reset = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (reset.current) clearTimeout(reset.current) }, [])
  return (
    <button
      className="btn sm"
      disabled={disabled}
      data-testid={testId}
      title={copyError ?? undefined}
      aria-label={label}
      onClick={() => {
        if (reset.current) clearTimeout(reset.current)
        setDone(false)
        setCopyError(null)
        void navigator.clipboard.writeText(text).then(() => {
          setDone(true)
          reset.current = setTimeout(() => setDone(false), 1500)
        }).catch((error) => setCopyError(cleanErr(error)))
      }}
    >
      {done ? <Check size={12} /> : copyError ? <TriangleAlert size={12} /> : <Copy size={12} />} {done ? 'Copied' : copyError ? 'Copy failed' : label}
    </button>
  )
}

/**
 * Settings → Computer use: the bundled desktop + browser control engine (Cindro's computer-use
 * MCP server) and adding Chrome to it.
 */
export function ComputerUseSection({ settings, onChange }: Props) {
  const api = window.forge.computerUse
  const [st, setSt] = useState<ComputerUseStatus | null>(null)
  const [chrome, setChrome] = useState<ComputerUseChromeInfo | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [showLog, setShowLog] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pair, setPair] = useState<ComputerUsePairing | null>(null)
  const [paired, setPaired] = useState(false)
  const [showToken, setShowToken] = useState(false)
  const [now, setNow] = useState(Date.now())
  const logRef = useRef<HTMLPreElement>(null)

  const load = useCallback(async () => {
    if (!api) return
    try {
      const [s, c] = await Promise.all([api.status(), api.chromeInfo()])
      setSt(s)
      setChrome(c)
    } catch (e) {
      setError(cleanErr(e))
    }
  }, [api])

  useEffect(() => {
    if (!api) return
    void load()
    void api.log().then(setLog)
    const offS = api.onStatus((s) => {
      setSt(s)
      void api.chromeInfo().then(setChrome)
    })
    const offL = api.onLog((l) => setLog((prev) => [...prev.slice(-499), l]))
    const offP = api.onPaired(() => {
      setPair(null)
      setPaired(true)
    })
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      offS()
      offL()
      offP()
      clearInterval(t)
    }
  }, [api, load])

  useEffect(() => {
    if (showLog && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [log, showLog])

  if (!api) return <div className="muted">Computer use is only available in the desktop app.</div>

  const run = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(label)
    setError(null)
    try {
      await fn()
      await load()
    } catch (e) {
      setError(cleanErr(e))
      setShowLog(true)
    } finally {
      setBusy(null)
    }
  }

  const cu = settings.computerUse
  const live = st?.state === 'running' || st?.state === 'attached'
  const tone = live ? 'ok' : st?.state === 'error' ? 'error' : st?.state === 'installing' || st?.state === 'starting' ? 'running' : ''
  const secondsLeft = pair ? Math.max(0, Math.round((pair.expiresAt - now) / 1000)) : 0
  const missing = (st?.prerequisites ?? []).filter((p) => !p.found)
  const isMac = window.forge.platform === 'darwin'
  const permissionRows: { kind: MacPermissionKind; label: string; purpose: string; state?: MacPermissionState; installed?: boolean }[] = [
    { kind: 'screen', label: 'Screen Recording', purpose: 'Screenshots, OCR, and visual checks', state: st?.permissions?.screen },
    { kind: 'accessibility', label: 'Accessibility', purpose: 'Mouse, keyboard, windows, and application controls', state: st?.permissions?.accessibility },
    { kind: 'automation-system-events', label: 'System Events', purpose: 'Mission Control and workspaces', state: st?.permissions?.automation.systemEvents },
    ...(['excel', 'word', 'powerpoint'] as const).map((app) => ({
      kind: `automation-${app}` as MacPermissionKind,
      label: app === 'powerpoint' ? 'PowerPoint' : app === 'excel' ? 'Excel' : 'Word',
      purpose: 'Read, edit, and export documents in the installed Microsoft app',
      state: st?.permissions?.automation[app], installed: st?.permissions?.applications?.[app]
    }))
  ]

  return (
    <>
      <section className="field-group">
        <h3>
          <MonitorPlay size={13} /> Computer use
        </h3>
        <div className="key-card">
          <div className="input-row">
            <span className="grow">
              Let Claude see the screen and control the mouse, keyboard and windows, and drive Chrome through the extension below. This runs the bundled
              computer-use engine as the built-in <strong>Computer Use</strong> MCP server on <code>127.0.0.1:{st?.port ?? 8796}</code>. It is Forge&apos;s own, separate from Cindro: its own token, port, settings and Chrome extension, so both can be installed side by side.
              <span className="muted"> Every tool call follows your approval mode.</span>
            </span>
            <button
              className={`toggle ${cu.enabled ? 'on' : ''}`}
              data-testid="cu-toggle"
              aria-label="toggle computer use"
              onClick={() => void run('toggle', async () => onChange(await window.forge.updateSettings({ computerUse: { ...cu, enabled: !cu.enabled } })))}
            />
          </div>
          <div className="input-row wrap">
            <span className={`badge ${tone}`} data-testid="cu-state">
              {st ? STATE_LABEL[st.state] : '…'}
              {st?.pid ? ` · pid ${st.pid}` : ''}
            </span>
            <span className="grow" />
            <button className="btn sm" disabled={busy !== null || st?.state === 'installing'} onClick={() => void run('install', () => api.install())}>
              {busy === 'install' || st?.state === 'installing' ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} {isMac ? 'Check bundled engine' : st?.installed ? 'Reinstall engine' : 'Install engine'}
            </button>
            {live ? (
              <>
                <button className="btn sm" disabled={busy !== null} onClick={() => void run('restart', async () => (await api.stop(), api.start()))}>
                  {busy === 'restart' ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />} Restart
                </button>
                <button className="btn sm" disabled={busy !== null} onClick={() => void run('stop', () => api.stop())}>
                  <Square size={12} /> Stop
                </button>
              </>
            ) : (
              <button className="btn sm primary" disabled={busy !== null || !cu.enabled || st?.state === 'installing'} onClick={() => void run('start', () => api.start())} title={cu.enabled ? '' : 'Turn computer use on first'}>
                {busy === 'start' || st?.state === 'starting' ? <Loader2 size={12} className="spin" /> : <Play size={12} />} Start
              </button>
            )}
          </div>
          <div className="input-row">
            <span className="grow muted" style={{ fontSize: 12.5 }}>
              Start the engine when Forge opens
            </span>
            <button className={`toggle ${cu.autoStart ? 'on' : ''}`} aria-label="toggle auto start" onClick={() => void run('auto', async () => onChange(await window.forge.updateSettings({ computerUse: { ...cu, autoStart: !cu.autoStart } })))} />
          </div>
          {st?.error && <div className="test-result err">{st.error}</div>}
          {error && <div className="test-result err">{error}</div>}
          {missing.length > 0 && (
            <div className="test-result">
              <TriangleAlert size={12} style={{ verticalAlign: -2 }} /> Missing on this computer:{' '}
              {missing.map((m) => (
                <span key={m.name}>
                  <strong>{m.name}</strong> — {m.hint}{' '}
                </span>
              ))}
            </div>
          )}
          <div className="help">
            {isMac ? 'The Mac download includes the engine and Python. Enable the permissions below to use desktop control.' : <>The first start installs the engine into Forge&apos;s own Python environment ({st?.platform === 'win32' ? 'needs Python 3.12+ or uv' : 'needs uv or Python 3.12+; desktop control needs a Wayland session (KDE or Sway) with ydotool'}). It can take a few minutes.</>}{' '}
            <button className="link" data-testid="cu-show-log" onClick={() => setShowLog(!showLog)}>
              {showLog ? 'Hide log' : 'Show log'}
            </button>{' '}
            <CopyBtn text={log.join('\n')} label="Copy log" disabled={log.length === 0} testId="cu-copy-log" />
          </div>
          {showLog && (
            <pre className="cu-log" ref={logRef} data-testid="cu-log">
              {log.length ? log.join('\n') : 'No output yet.'}
            </pre>
          )}
        </div>
      </section>

      {isMac && <section className="field-group" data-testid="cu-mac-permissions">
        <h3><KeyRound size={13} /> macOS permissions</h3>
        <div className="key-card">
          <p>Open System Settings → Privacy &amp; Security and allow the item macOS names: Forge or Forge Computer Use. macOS can attribute the helper&apos;s access to Forge and asks separately for each app it controls. Your Forge approval mode still applies to every tool call.</p>
          {st?.permissions?.owner && <div className="help" data-testid="cu-permission-owner">Helper checking permissions: <code style={{ overflowWrap: 'anywhere' }}>{st.permissions.owner}</code></div>}
          {!live && <div className="muted">Start Computer use to check the helper&apos;s permissions.</div>}
          {st?.permissionError && <div className="test-result err">{st.permissionError}</div>}
          {permissionRows.map((p) => <div className="input-row wrap" key={p.kind} data-testid={`cu-permission-${p.kind}`}>
            <div className="grow"><strong>{p.label}</strong><div className="muted" style={{ fontSize: 12 }}>{p.purpose}</div>
              {p.installed === false && <div className="muted">Install Microsoft {p.label} to use its document tools.</div>}
            </div>
            <span className={`badge ${p.state === 'granted' ? 'ok' : ''}`}>{p.state ? PERMISSION_LABEL[p.state] : 'Not checked'}</span>
            {p.state !== 'granted' && p.state !== 'not_required' && <button className="btn sm" disabled={!live || busy !== null || p.installed === false} onClick={() => void run(p.kind, () => api.requestPermission(p.kind))}>Request access</button>}
            <button className="btn sm" disabled={busy !== null} onClick={() => void run('settings', () => api.openPermissionSettings(p.kind))}>Open settings</button>
          </div>)}
          <div className="input-row wrap">
            <button className="btn sm" disabled={!live || busy !== null} onClick={() => void run('permissions', () => api.permissions())}><RefreshCw size={12} /> Check again</button>
            <button className="btn sm" onClick={() => void run('helper', () => api.showPermissionHelper())}><FolderOpen size={12} /> Show helper in Finder</button>
          </div>
          <div className="help">After changing Screen Recording access, restart Computer use. If macOS lists an older copy after an upgrade, remove that entry and add the current Forge app or helper, matching the item macOS names.</div>
        </div>
      </section>}

      <section className="field-group">
        <h3>
          <Globe size={13} /> Browser extension
        </h3>
        <div className="key-card">
          <div>
            Add Forge&apos;s extension (<strong>Forge Computer Use</strong>) to Chrome or Edge so Claude can drive your browser (tabs, clicks, typing, page reading, screenshots). It is separate from Cindro&apos;s &quot;Computer Use Bridge&quot;: load it from the folder below even if Cindro&apos;s is already installed; both can stay. Chrome blocks one-click installs of unpacked extensions, so
            load it once:
          </div>
          <div className="muted cu-steps">
            <span>1. Open chrome://extensions</span>
            <span>2. Turn on &quot;Developer mode&quot; (top right)</span>
            <span>3. Click &quot;Load unpacked&quot; and pick this folder:</span>
          </div>
          <input className="input mono" readOnly value={chrome?.extensionPath ?? ''} data-testid="cu-ext-path" onFocus={(e) => e.currentTarget.select()} />
          <div className="input-row wrap">
            <button
              className="btn sm primary"
              onClick={() =>
                void run('open', async () => {
                  if (!(await api.openExtensionsPage())) {
                    await api.openExtensionFolder()
                    throw new Error('No Chrome, Edge or Brave was found. Open chrome://extensions in your browser yourself; the extension folder is open.')
                  }
                })
              }
            >
              <Globe size={13} /> Open chrome://extensions
            </button>
            <button className="btn sm" onClick={() => void run('folder', () => api.openExtensionFolder())}>
              <FolderOpen size={12} /> Open folder
            </button>
            {chrome && <CopyBtn text={chrome.extensionPath} label="Copy path" />}
          </div>
          {chrome && (
            <div className="muted" style={{ fontSize: 12.5 }} data-testid="cu-ext-loaded">
              {chrome.loadedIn.length > 0 ? (
                <span className="badge ok">Loaded in {chrome.loadedIn.join(', ')} ✓</span>
              ) : (
                <>
                  Not loaded in any browser yet. If Chrome only flickered Cindro&apos;s &quot;Computer Use Bridge&quot;, the folder picker was still on Cindro&apos;s folder: click &quot;Copy path&quot;, paste it into the picker&apos;s Folder box, and pick exactly this folder. Then{' '}
                  <a href="#" onClick={(e) => { e.preventDefault(); void api.chromeInfo().then(setChrome) }}>re-check</a>.
                </>
              )}
            </div>
          )}

          <div className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>
            Then pair it in one paste: generate a code here and paste it into the extension&apos;s Options → &quot;Pair with a code&quot;. It fills in the token for you. Single use, expires in 5 minutes.
          </div>
          <div className="input-row wrap">
            <button
              className="btn sm primary"
              data-testid="cu-pair"
              disabled={busy !== null}
              onClick={() =>
                void run('pair', async () => {
                  setPaired(false)
                  setPair(await api.pairStart())
                })
              }
            >
              {busy === 'pair' ? <Loader2 size={12} className="spin" /> : <KeyRound size={12} />} {pair ? 'New pairing code' : 'Generate pairing code'}
            </button>
            {pair && secondsLeft > 0 && (
              <>
                <code className="cu-code" data-testid="cu-code">
                  {pair.code}
                </code>
                <CopyBtn text={pair.code} label="Copy code" />
                <span className="muted" style={{ fontSize: 12 }}>
                  expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')}
                  {pair.port !== 8797 && (
                    <>
                      {' '}
                      · set the extension&apos;s pairing port to <strong>{pair.port}</strong>
                    </>
                  )}
                </span>
              </>
            )}
            {pair && secondsLeft === 0 && <span className="muted">The code expired.</span>}
            {paired && <span className="badge ok">Paired ✓</span>}
          </div>

          <div className="input-row wrap" style={{ marginTop: 6 }}>
            <span className={`dot ${st?.extensionConnected ? 'on' : ''}`} />
            <span className="grow">{st?.extensionConnected ? 'Chrome is connected.' : live ? 'Waiting for the extension to connect…' : 'Start the engine, then the extension connects automatically.'}</span>
          </div>

          <details className="cu-manual">
            <summary className="muted">Or enter the port and token by hand</summary>
            <div className="input-row wrap">
              <span className="muted">Port</span>
              <code>{chrome?.port ?? 8796}</code>
              <CopyBtn text={String(chrome?.port ?? 8796)} label="Copy" />
            </div>
            <div className="input-row wrap">
              <span className="muted">Token</span>
              <code className="truncate" style={{ maxWidth: 360 }}>
                {chrome?.token ? (showToken ? chrome.token : '•'.repeat(24)) : 'created when the engine first starts'}
              </code>
              {chrome?.token && (
                <>
                  <button className="icon-btn sm" title={showToken ? 'Hide' : 'Show'} onClick={() => setShowToken(!showToken)}>
                    {showToken ? <EyeOff size={12} /> : <Eye size={12} />}
                  </button>
                  <CopyBtn text={chrome.token} label="Copy" />
                </>
              )}
            </div>
          </details>
          <div className="help">Pair Forge&apos;s extension with Forge, not Cindro&apos;s. If you loaded the extension from an older Forge folder before, remove that copy at chrome://extensions.</div>
        </div>
      </section>
    </>
  )
}
