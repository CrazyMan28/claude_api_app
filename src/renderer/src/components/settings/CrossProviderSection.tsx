import { useEffect, useState } from 'react'
import { defaultRoute } from '@shared/delegation'
import { modelEfforts, modelProvider, modelLabel, providerLabel, providerModels, type Provider, type Effort } from '@shared/models'
import type { PublicSettings, SubagentSettings, DelegationRoute } from '@shared/types'

export function CrossProviderSection({ source, settings, update }: { source: Provider; settings: PublicSettings; update(patch: Partial<SubagentSettings>): Promise<void> }) {
  const target = source === 'anthropic' ? 'openai' : 'anthropic'
  const route = settings.subagents.crossProvider?.[source] ?? defaultRoute(source)
  const [available, setAvailable] = useState<string[] | null>(null)
  useEffect(() => {
    let active = true
    setAvailable(null)
    if (route.profileId) void window.forge.profileModels(route.profileId).then(ids => { if (active) setAvailable(ids) }).catch(() => {})
    return () => { active = false }
  }, [route.profileId])
  const models = [...new Set([...providerModels(target).map(m => m.id), ...route.allowedModels, ...(available ?? []).filter(m => modelProvider(m) === target && (target === 'anthropic' || /^gpt-(5|6)/.test(m)))])]
  const change = (patch: Partial<DelegationRoute>): void => {
    void update({ crossProvider: { anthropic: defaultRoute('anthropic'), openai: defaultRoute('openai'), ...settings.subagents.crossProvider, [source]: { ...route, ...patch } } })
  }
  return <div className="field-group" data-testid={`delegation-${source}`}>
    <h3>{providerLabel(source)} → {providerLabel(target)} subagents</h3>
    <label><input type="checkbox" checked={route.enabled} onChange={e => change({ enabled: e.target.checked })} /> Allow this direction</label>
    <div className="field"><label>API profile to bill</label>
      <select className="input" aria-label={`${source} delegation profile`} value={route.profileId ?? ''} onChange={e => change({ profileId: e.target.value || null })}>
        <option value="">Choose a profile</option>
        {settings.profiles.filter(p => (p.provider ?? 'anthropic') === target).map(p => <option key={p.id} value={p.id} disabled={p.unreadable}>{p.name}</option>)}
      </select>
      {route.enabled && !settings.profiles.some(p => p.id === route.profileId && !p.unreadable) && <div className="help">Select a usable {providerLabel(target)} profile before delegating.</div>}
    </div>
    <div className="field"><label>Allowed models</label><div className="check-grid">
      {models.map(model => <label className="check-chip" key={model}><input type="checkbox" checked={route.allowedModels.includes(model)} onChange={e => change({ allowedModels: e.target.checked ? [...route.allowedModels, model] : route.allowedModels.filter(m => m !== model) })} />{modelLabel(model)}</label>)}
    </div></div>
    <div className="field"><label>Default model</label><select className="input" value={route.defaultModel} disabled={!route.allowedModels.length} onChange={e => change({ defaultModel: e.target.value })}>{route.allowedModels.map(m => <option value={m} key={m}>{modelLabel(m)}</option>)}</select></div>
    <div className="field"><label>Default effort</label><select className="input" value={route.defaultEffort} onChange={e => change({ defaultEffort: e.target.value as Effort })}>{modelEfforts(route.defaultModel).filter(e => settings.subagents.allowedEfforts.includes(e)).map(e => <option key={e}>{e}</option>)}</select></div>
    <div className="help">Uses the selected profile’s API credits. Shared permissions and session limits still apply. Disabling blocks new delegations; running agents finish unless stopped.</div>
  </div>
}
