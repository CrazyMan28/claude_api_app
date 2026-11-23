// Model catalog and published per-token prices (USD per 1M tokens).
// Prices are provider first-party API standard-tier list prices; the app only ever shows
// *estimates* computed from the token counts the API reports. Actual billing
// (and your remaining credit balance) lives in the provider billing dashboard.

export type Provider = 'anthropic' | 'openai'
export const PROVIDERS: Provider[] = ['anthropic', 'openai']
export const providerLabel = (p: Provider): string => p === 'openai' ? 'Codex (OpenAI)' : 'Claude'
export const modelProvider = (id: string): Provider => id.startsWith('claude-') ? 'anthropic' : 'openai'
export const OPENAI_DEFAULT_MODEL = 'gpt-6.2-sol'
export const defaultModelFor = (p: Provider): string => p === 'openai' ? OPENAI_DEFAULT_MODEL : DEFAULT_MODEL

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export interface ModelInfo {
  provider?: Provider
  efforts?: Effort[]
  id: string
  label: string
  tier: string
  /** USD per 1M uncached input tokens */
  input: number
  /** USD per 1M output tokens */
  output: number
  /** USD per 1M cache-read tokens */
  cacheRead: number
  /** Server-side refusal fallback (`fallbacks: "default"`) is accepted on the Claude API. */
  supportsDefaultFallback: boolean
  /** Default effort the API uses when none is sent. */
  apiDefaultEffort: Effort
}

export const MODELS: ModelInfo[] = [
  { provider: 'openai', id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex (legacy)', tier: 'Codex', input: 1.75, output: 14, cacheRead: 0.175, supportsDefaultFallback: false, apiDefaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { provider: 'openai', id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', tier: 'Sol', input: 2, output: 10, cacheRead: 0.1, supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { provider: 'openai', id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', tier: 'Astra', input: 8, output: 40, cacheRead: 0.4, supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', tier: 'Opus', input: 4, output: 20, cacheRead: 0.2, supportsDefaultFallback: true, apiDefaultEffort: 'medium' },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', tier: 'Fable', input: 10, output: 50, cacheRead: 0.25, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', tier: 'Sonnet', input: 2, output: 10, cacheRead: 0.2, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', tier: 'Haiku', input: 0.1, output: 0.5, cacheRead: 0.01, supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { id: 'claude-opus-5', label: 'Claude Opus 5', tier: 'Opus', input: 5, output: 25, cacheRead: 0.5, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-fable-5', label: 'Claude Fable 5', tier: 'Fable', input: 10, output: 50, cacheRead: 1, supportsDefaultFallback: false, apiDefaultEffort: 'high' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', tier: 'Sonnet', input: 2, output: 10, cacheRead: 0.2, supportsDefaultFallback: false, apiDefaultEffort: 'high' },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', tier: 'Opus', input: 5, output: 25, cacheRead: 0.5, supportsDefaultFallback: false, apiDefaultEffort: 'high' },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', tier: 'Opus', input: 5, output: 25, cacheRead: 0.5, supportsDefaultFallback: false, apiDefaultEffort: 'high' }
]

export const DEFAULT_MODEL = 'claude-opus-5-5'
export const DEFAULT_EFFORT: Effort = 'high'

export function modelEfforts(id: string): Effort[] { return findModel(id)?.efforts ?? (modelProvider(id) === 'openai' && !/^gpt-6/.test(id) ? ['low', 'medium', 'high'] : EFFORTS) }
export function providerModels(provider: Provider): ModelInfo[] { return MODELS.filter(m => modelProvider(m.id) === provider) }

export function findModel(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id) ?? MODELS.find(m => id.startsWith(`${m.id}-`) && /^\d{4}-?\d{2}-?\d{2}$/.test(id.slice(m.id.length + 1)))
}

/**
 * Resolve a model reference used by a delegating agent or a plugin agent definition
 * ("claude-opus-5-5", "Claude Opus 5.5", "opus", "sonnet"...) against an allowlist.
 * Tier aliases pick the first allowed model of that tier, in allowlist order. Returns
 * null when nothing allowed matches; callers must not substitute another model.
 */
export function resolveAllowedModel(ref: string, allowed: string[]): string | null {
  const r = ref.trim().toLowerCase()
  if (!r) return null
  const exact = allowed.find((id) => id.toLowerCase() === r || findModel(id)?.label.toLowerCase() === r)
  if (exact) return exact
  const tier = ['opus', 'sonnet', 'haiku', 'fable', 'sol', 'astra'].find((t) => r === t || r === `claude-${t}` || r === `claude ${t}`)
  if (tier) return allowed.find((id) => (findModel(id)?.tier.toLowerCase() ?? id.split('-')[1]) === tier) ?? null
  return null
}

export interface TokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
  cacheWrite30m?: number
  cacheWrite12h?: number
  reasoning?: number
}

export const ZERO_USAGE: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }

/** Tier label of a model id, for compact UI ("Opus", "Sonnet"...). */
export function modelLabel(id: string): string {
  return findModel(id)?.label ?? id
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite5m: a.cacheWrite5m + b.cacheWrite5m,
    cacheWrite1h: a.cacheWrite1h + b.cacheWrite1h,
    cacheWrite30m: (a.cacheWrite30m ?? 0) + (b.cacheWrite30m ?? 0),
    cacheWrite12h: (a.cacheWrite12h ?? 0) + (b.cacheWrite12h ?? 0),
    reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0)
  }
}

/**
 * Estimated USD cost for one response. Returns null when the model has no
 * known price (the UI then shows "unknown" instead of inventing a number).
 * Cache writes: 1.25x input for the 5-minute TTL, 2x for the 1-hour TTL.
 * Claude Haiku 5.5 doubles every rate above 100K prompt tokens.
 */
export function estimateCost(modelId: string, u: TokenUsage): number | null {
  const m = findModel(modelId)
  if (!m) return null
  const promptTokens = u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h + (u.cacheWrite30m ?? 0) + (u.cacheWrite12h ?? 0)
  const longOpenAI = m.provider === 'openai' && /^gpt-6/.test(m.id) && promptTokens > 272_000
  const mult = m.id === 'claude-haiku-5-5' && promptTokens > 100_000 ? 5 : 1
  const perTok = (usd: number): number => (usd * mult * (longOpenAI ? 2 : 1)) / 1_000_000
  return (
    u.input * perTok(m.input) +
    u.output * (m.output * mult * (longOpenAI ? 1.5 : 1) / 1_000_000) +
    u.cacheRead * perTok(m.cacheRead) +
    u.cacheWrite5m * perTok(m.input * 1.25) +
    u.cacheWrite1h * perTok(m.input * 2) +
    (u.cacheWrite30m ?? 0) * perTok(m.input * 1.25) +
    (u.cacheWrite12h ?? 0) * perTok(m.input * 2.5)
  )
}
