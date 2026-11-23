import { modelProvider, OPENAI_DEFAULT_MODEL, type Provider } from './models'
import type { DelegationRoute, SubagentSettings } from './types'

export function defaultRoute(source: Provider): DelegationRoute {
  const model = source === 'anthropic' ? OPENAI_DEFAULT_MODEL : 'claude-sonnet-5-5'
  return { enabled: false, profileId: null, allowedModels: [model], defaultModel: model, defaultEffort: 'medium' }
}
export function sameProviderSettings(s: SubagentSettings, source: Provider) {
  return source === 'anthropic' ? s : s.openai ?? { allowedModels: [OPENAI_DEFAULT_MODEL], defaultModel: OPENAI_DEFAULT_MODEL, defaultEffort: 'medium' as const }
}
export function delegationModels(s: SubagentSettings, source: Provider): string[] {
  const own = sameProviderSettings(s, source).allowedModels.filter(m => modelProvider(m) === source)
  const cross = s.crossProvider?.[source]
  return [...new Set([...own, ...(cross?.enabled ? cross.allowedModels.filter(m => modelProvider(m) !== source) : [])])]
}
