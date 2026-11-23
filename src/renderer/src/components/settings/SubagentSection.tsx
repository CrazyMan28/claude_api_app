import { useEffect, useState } from 'react'
import { sameProviderSettings } from '@shared/delegation'
import { modelProvider, modelEfforts, type Provider } from '@shared/models'
import { CrossProviderSection } from './CrossProviderSection'
import { Bot } from 'lucide-react'
import type { PublicSettings, SubagentSettings } from '@shared/types'
import { EFFORTS, MODELS, findModel, type Effort } from '@shared/models'

interface Props {
  settings: PublicSettings
  availableModels: string[] | null
  update(patch: Partial<SubagentSettings>): Promise<void>
}

const num = (v: string, min: number): number => {
  const n = Number(v)
  return Number.isFinite(n) && n >= min ? n : min
}

/** Settings → Subagents: which models/efforts the main agent may delegate to, and the limits. */
export function SubagentSection({ settings, availableModels, update: updateAll }: Props) {
  const [provider, setProvider] = useState<Provider>('anthropic')
  const s = { ...settings.subagents, ...sameProviderSettings(settings.subagents, provider) }
  const update = (patch: Partial<SubagentSettings>): Promise<void> => {
    if (provider === 'openai' && ('allowedModels' in patch || 'defaultModel' in patch || 'defaultEffort' in patch)) return updateAll({ openai: { ...sameProviderSettings(settings.subagents, provider), ...patch } })
    return updateAll(patch)
  }
  const profile = settings.profiles.find(p => p.id === settings.defaultProfileId && (p.provider ?? 'anthropic') === provider) ?? settings.profiles.find(p => (p.provider ?? 'anthropic') === provider)
  const [providerAvailable, setProviderAvailable] = useState<string[] | null>(null)
  useEffect(() => {
    let active = true
    setProviderAvailable(null)
    if (profile) void window.forge.profileModels(profile.id).then(ids => { if (active) setProviderAvailable(ids) }).catch(() => {})
    return () => { active = false }
  }, [profile?.id])
  availableModels = providerAvailable
  const known = new Set(MODELS.map((m) => m.id))
  const extra = (availableModels ?? []).filter((id) => !known.has(id) && modelProvider(id) === provider && /^(claude-|gpt-(5|6))/.test(id))
  const all = [...MODELS.filter(m => modelProvider(m.id) === provider).map((m) => m.id), ...extra, ...s.allowedModels.filter((m) => !known.has(m) && !extra.includes(m))]
  const toggleModel = (id: string): void => {
    const next = s.allowedModels.includes(id) ? s.allowedModels.filter((m) => m !== id) : [...s.allowedModels, id]
    void update({ allowedModels: next })
  }
  const toggleEffort = (e: Effort): void => {
    const next = s.allowedEfforts.includes(e) ? s.allowedEfforts.filter((x) => x !== e) : [...s.allowedEfforts, e]
    if (next.length) void update({ allowedEfforts: EFFORTS.filter((x) => next.includes(x)) })
  }
  return (
    <section className="field-group" data-testid="subagent-settings">
      <h3>
        <Bot size={13} /> Subagents
      </h3>
      <div className="muted" style={{ fontSize: 12.5 }}>
        The agent chooses a model for each delegation, but only from this list (enforced by Forge, not just the prompt). Subagents get the same tools and approval rules as the main agent, use the session's API profile, and count toward every spending limit.
      </div>
      <div className="field"><label>Same-provider subagents</label><select className="input" aria-label="Subagent provider" value={provider} onChange={e => setProvider(e.target.value as Provider)}><option value="anthropic">Claude</option><option value="openai">Codex (OpenAI)</option></select></div>
      <div className="field">
        <label>Allowed models</label>
        <div className="check-grid">
          {all.map((id) => {
            const info = findModel(id)
            const unavailable = availableModels && !availableModels.includes(id)
            return (
              <label key={id} className={`check-chip ${s.allowedModels.includes(id) ? 'on' : ''}`} title={unavailable ? 'Not listed for your organization at the last key test' : ''}>
                <input type="checkbox" checked={s.allowedModels.includes(id)} onChange={() => toggleModel(id)} />
                {info?.label ?? id}
                {info && <span className="muted"> ${info.input}/${info.output}</span>}
                {unavailable && <span className="muted"> · not listed</span>}
              </label>
            )
          })}
        </div>
        <div className="help">{s.allowedModels.length ? 'Ask for one by name ("have an Opus subagent review this") or let the agent pick.' : 'No models allowed: delegation is turned off.'}</div>
      </div>
      <div className="field">
        <label>Default model</label>
        <select className="input" aria-label="Same-provider default model" value={s.defaultModel} disabled={!s.allowedModels.length} onChange={(e) => void update({ defaultModel: e.target.value })}>
          {s.allowedModels.map((id) => (
            <option key={id} value={id}>
              {findModel(id)?.label ?? id}
            </option>
          ))}
        </select>
        <div className="help">Used when the agent does not choose a model.</div>
      </div>
      <div className="field">
        <label>Allowed thinking effort</label>
        <div className="check-grid">
          {EFFORTS.map((e) => (
            <label key={e} className={`check-chip ${s.allowedEfforts.includes(e) ? 'on' : ''}`}>
              <input type="checkbox" checked={s.allowedEfforts.includes(e)} onChange={() => toggleEffort(e)} />
              {e}
            </label>
          ))}
        </div>
      </div>
      <div className="field">
        <label>Default effort</label>
        <select className="input" value={s.defaultEffort} onChange={(e) => void update({ defaultEffort: e.target.value as Effort })}>
          {s.allowedEfforts.filter(e => modelEfforts(s.defaultModel).includes(e)).map((e) => (
            <option key={e} value={e}>
              {e}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Max simultaneous subagents</label>
        <input className="input" type="number" min={1} max={16} value={s.maxConcurrent} onChange={(e) => void update({ maxConcurrent: num(e.target.value, 1) })} />
        <div className="help">Across all sessions. More subagents wait as "queued" until a slot frees up.</div>
      </div>
      <div className="field">
        <label>Max nesting depth</label>
        <input className="input" type="number" min={1} max={5} value={s.maxDepth} onChange={(e) => void update({ maxDepth: num(e.target.value, 1) })} />
        <div className="help">1: only the main agent delegates. 2: its subagents may delegate once more, and so on.</div>
      </div>
      <div className="field">
        <label>Max requests per subagent</label>
        <input className="input" type="number" min={1} max={1000} value={s.maxStepsPerSubagent} onChange={(e) => void update({ maxStepsPerSubagent: num(e.target.value, 1) })} />
      </div>
      <div className="field">
        <label>Limit per subagent (USD)</label>
        <input className="input" type="number" min={0} step={0.5} value={s.limitPerSubagent} onChange={(e) => void update({ limitPerSubagent: num(e.target.value, 0) })} />
        <div className="help">Estimated; 0 = no limit. The session, daily and monthly limits (General) apply to subagents too.</div>
      </div>
      <div className="field">
        <label>Limit for all subagents of a session (USD)</label>
        <input className="input" type="number" min={0} step={0.5} value={s.limitSubagentsPerSession} onChange={(e) => void update({ limitSubagentsPerSession: num(e.target.value, 0) })} />
      </div>
      <div className="field">
        <label>Deliver background results automatically</label>
        <button className={`toggle ${s.autoContinue ? 'on' : ''}`} onClick={() => void update({ autoContinue: !s.autoContinue })} aria-label="toggle auto continue" />
        <div className="help">When a background subagent finishes while the agent is idle, hand its report to the agent right away (otherwise it is delivered with your next message).</div>
      </div>
      <CrossProviderSection source="anthropic" settings={settings} update={updateAll} />
      <CrossProviderSection source="openai" settings={settings} update={updateAll} />
    </section>
  )
}
