import { providerLabel, type Provider } from '@shared/models'
import { useState } from 'react'
import { CheckCircle2, ExternalLink, Eye, EyeOff, KeyRound, Loader2, Pencil, Plus, ShieldCheck, Star, Trash2, XCircle } from 'lucide-react'
import type { ApiKeyTestResult, PublicSettings } from '@shared/types'
import { cleanErr } from '../../lib'

interface Props {
  settings: PublicSettings
  onChange(s: PublicSettings): void
  onModels(ids: string[], profileId: string): void
}

const encName = (): string => (window.forge.platform === 'win32' ? 'Windows DPAPI' : 'the OS keychain')

/** Settings → API profiles: several named, separately encrypted Anthropic keys. */
export function ProfilesSection({ settings, onChange, onModels }: Props) {
  const first = settings.profiles.length === 0
  const [provider, setProvider] = useState<Provider>('anthropic')
  const [name, setName] = useState(first ? 'Personal' : '')
  const [key, setKey] = useState('')
  const [show, setShow] = useState(false)
  const [adding, setAdding] = useState(first)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tests, setTests] = useState<Record<string, ApiKeyTestResult>>({})
  const [renaming, setRenaming] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [replacing, setReplacing] = useState<string | null>(null)
  const [newKey, setNewKey] = useState('')

  const run = async (label: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(label)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(cleanErr(e))
    } finally {
      setBusy(null)
    }
  }

  const test = (id: string): Promise<void> =>
    run(`test:${id}`, async () => {
      const r = await window.forge.testProfile(id)
      setTests((t) => ({ ...t, [id]: r }))
      if (r.models) onModels(r.models, id)
    })

  const add = (): Promise<void> =>
    run('add', async () => {
      const before = new Set(settings.profiles.map((p) => p.id))
      const s = await window.forge.addProfile(name || 'Personal', key, provider)
      onChange(s)
      setKey('')
      setName('')
      setAdding(false)
      const created = s.profiles.find((p) => !before.has(p.id))
      if (created) {
        const r = await window.forge.testProfile(created.id)
        setTests((t) => ({ ...t, [created.id]: r }))
        if (r.models) onModels(r.models, created.id)
      }
    })

  return (
    <section className="field-group">
      <h3>
        <KeyRound size={13} /> API profiles
      </h3>
      <div className="muted" style={{ fontSize: 12.5 }}>
        Each profile has its own API key, encrypted with {encName()}. Keys are sent only to the selected provider to authenticate requests. Each session uses one profile; cross-provider subagents use the billing profile you choose in Subagents settings.
      </div>
      {settings.migration.legacyUnreadable && (
        <div className="test-result err">
          <XCircle size={14} /> A key saved by an older Forge version exists but cannot be decrypted right now (is your keyring unlocked?). It has been left untouched and will be imported automatically once it can be read.
        </div>
      )}
      {settings.profiles.map((p) => {
        const isDefault = p.id === settings.defaultProfileId
        const t = tests[p.id]
        return (
          <div key={p.id} className={`key-card profile-card ${isDefault ? 'default' : ''}`} data-testid="profile-card">
            <div className="input-row">
              <ShieldCheck size={16} style={{ color: p.unreadable ? 'var(--warn)' : 'var(--ok)', flex: 'none' }} />
              {renaming === p.id ? (
                <input
                  className="input"
                  autoFocus
                  value={draft}
                  maxLength={60}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter')
                      void run('rename', async () => {
                        onChange(await window.forge.renameProfile(p.id, draft))
                        setRenaming(null)
                      })
                    if (e.key === 'Escape') setRenaming(null)
                  }}
                />
              ) : (
                <span className="grow profile-name">
                  <strong>{p.name}</strong> <span className="badge">{providerLabel(p.provider ?? 'anthropic')}</span> {isDefault && <span className="badge ok">default</span>} {p.imported && <span className="badge">imported</span>} {p.unreadable && <span className="badge denied">cannot decrypt</span>}
                  <div className="muted" style={{ fontSize: 12 }}>
                    {p.keyHint ? <code>{p.keyHint}</code> : 'no readable key'} · encrypted with {encName()}
                  </div>
                </span>
              )}
              <button className="icon-btn sm" title="Rename" onClick={() => (setRenaming(p.id), setDraft(p.name))}>
                <Pencil size={12} />
              </button>
              {!isDefault && (
                <button className="btn sm" onClick={() => void run('default', async () => onChange(await window.forge.setDefaultProfile(p.id)))} title="Use this profile for new sessions">
                  <Star size={12} /> Make default
                </button>
              )}
              <button className="btn sm" disabled={busy !== null || p.unreadable} onClick={() => void test(p.id)}>
                {busy === `test:${p.id}` ? <Loader2 size={12} className="spin" /> : null} Test
              </button>
              <button className="btn sm" onClick={() => (setReplacing(replacing === p.id ? null : p.id), setNewKey(''))}>
                Replace key
              </button>
              <button
                className="btn sm danger"
                title="Remove this profile and its key"
                onClick={() => {
                  if (confirm(`Remove the profile "${p.name}" and its saved key? Sessions using it will need another profile.`)) void run('delete', async () => onChange(await window.forge.deleteProfile(p.id)))
                }}
              >
                <Trash2 size={12} />
              </button>
            </div>
            {replacing === p.id && (
              <div className="input-row">
                <input className="input mono" type="password" placeholder={p.provider === 'openai' ? 'Paste the new OpenAI key (sk-…)' : 'Paste the new Claude key (sk-ant-…)'} value={newKey} onChange={(e) => setNewKey(e.target.value)} autoComplete="off" spellCheck={false} />
                <button
                  className="btn primary"
                  disabled={!newKey.trim() || busy !== null}
                  onClick={() =>
                    void run('replace', async () => {
                      onChange(await window.forge.replaceProfileKey(p.id, newKey))
                      setReplacing(null)
                      setNewKey('')
                      await test(p.id)
                    })
                  }
                >
                  Save & test
                </button>
              </div>
            )}
            {t && (
              <div className={`test-result ${t.ok ? 'ok' : 'err'}`}>
                {t.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />} <span>{t.message}</span>
              </div>
            )}
          </div>
        )
      })}
      {adding ? (
        <div className="key-card">
          {first && (
            <div className="muted">
              Choose Claude or Codex (OpenAI), then paste its API key. It is encrypted with {window.forge.platform === 'win32' ? 'your Windows account (DPAPI)' : 'the OS keychain'} and never leaves this computer except to authenticate requests to your selected provider.
            </div>
          )}
          <div className="field"><label>Is this Claude or Codex?</label><select className="input" aria-label="API provider" value={provider} onChange={e => { setProvider(e.target.value as Provider); setKey('') }}>
            <option value="anthropic">Claude</option><option value="openai">Codex (OpenAI)</option>
          </select></div>
          <div className="input-row">
            <input className="input profile-name-input" placeholder="Profile name (e.g. Voidcraft, Business, Personal)" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="input-row">
            <input
              className="input mono"
              type={show ? 'text' : 'password'}
              placeholder={provider === 'openai' ? 'sk-proj-…' : 'sk-ant-api03-…'}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && key && void add()}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="icon-btn" onClick={() => setShow(!show)} title={show ? 'Hide' : 'Show'}>
              {show ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
            <button className="btn primary" disabled={!key.trim() || busy !== null} onClick={() => void add()}>
              {busy === 'add' ? <Loader2 size={14} className="spin" /> : null} Save & test
            </button>
            {!first && (
              <button className="btn" onClick={() => setAdding(false)}>
                Cancel
              </button>
            )}
          </div>
        </div>
      ) : (
        <div>
          <button className="btn" onClick={() => (setAdding(true), setName(''))}>
            <Plus size={14} /> Add profile
          </button>
        </div>
      )}
      {error && (
        <div className="test-result err">
          <XCircle size={14} /> {error}
        </div>
      )}
      {!settings.encryptionAvailable && <div className="test-result err">OS-level encryption is unavailable, so keys cannot be stored.{window.forge.platform === 'linux' && ' Install and unlock a keyring (GNOME Keyring or KWallet), then restart Forge.'}</div>}
      <div className="muted">
        Save & test lists your models and makes one small paid request to the selected provider to check API access. API credits and subscription access are separate.{' '}
        <button className="link" onClick={() => void window.forge.openExternal(provider === 'openai' ? 'https://platform.openai.com/api-keys' : 'https://platform.claude.com/settings/keys')}>
          Manage keys <ExternalLink size={11} />
        </button>
      </div>
    </section>
  )
}
