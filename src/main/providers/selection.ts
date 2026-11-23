import { defaultModelFor, modelProvider, modelEfforts, type Provider, type Effort } from '@shared/models'

/** One atomic provider/model/effort selection, shared by desktop and remote IPC. */
export function selectModel(provider: Provider, model: string, effort: Effort, explicitModel = false, explicitEffort = false): { model: string; effort: Effort } {
  if (modelProvider(model) !== provider) {
    if (explicitModel) throw new Error('The selected model does not belong to this API profile.')
    model = defaultModelFor(provider)
    if (!explicitEffort) effort = provider === 'openai' ? 'medium' : 'high'
  }
  if (!modelEfforts(model).includes(effort)) {
    if (explicitEffort) throw new Error('This model does not support the selected reasoning effort.')
    effort = 'medium'
  }
  return { model, effort }
}
