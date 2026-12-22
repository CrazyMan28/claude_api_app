// Model catalog and published per-token prices (USD per 1M tokens).
// MODELS is only the offline starting point: the main process discovers new models and
// their prices (src/main/providers/catalog.ts) and installs them with setLiveModels().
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

/** USD per 1M tokens */
export interface ModelRates {
  /** uncached input tokens */
  input: number
  output: number
  cacheRead: number
}

export interface ModelPrice extends ModelRates {
  /** Rates for the whole request once its prompt is larger than `above` tokens. */
  longContext?: ModelRates & { above: number }
}

export interface ModelInfo extends Partial<ModelPrice> {
  provider?: Provider
  efforts?: Effort[]
  id: string
  label: string
  tier: string
  /** Server-side refusal fallback (`fallbacks: "default"`) is accepted on the Claude API. */
  supportsDefaultFallback: boolean
  /** Default effort the API uses when none is sent. */
  apiDefaultEffort: Effort
  /** Release time (ms), when the provider's model list reported one. */
  createdAt?: number
  /** Largest max_tokens the API accepts, when known. */
  maxOutput?: number
  /** Listed by the API but lacks something Forge always uses; hidden from the pickers. */
  unsupported?: boolean
}

/** GPT-6 and later: 2x input / 1.5x output for prompts over 272K tokens. */
const gptLong = (input: number, output: number, cacheRead: number): ModelPrice['longContext'] => ({ above: 272_000, input: input * 2, output: output * 1.5, cacheRead: cacheRead * 2 })

export const MODELS: ModelInfo[] = [
  { provider: 'openai', id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex (legacy)', tier: 'Codex', input: 1.75, output: 14, cacheRead: 0.175, supportsDefaultFallback: false, apiDefaultEffort: 'medium', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { provider: 'openai', id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', tier: 'Astra', input: 8, output: 40, cacheRead: 0.4, longContext: gptLong(8, 40, 0.4), supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { provider: 'openai', id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', tier: 'Sol', input: 2, output: 10, cacheRead: 0.1, longContext: gptLong(2, 10, 0.1), supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { provider: 'openai', id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', tier: 'Astra', input: 8, output: 40, cacheRead: 0.4, longContext: gptLong(8, 40, 0.4), supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', tier: 'Opus', input: 4, output: 20, cacheRead: 0.2, supportsDefaultFallback: true, apiDefaultEffort: 'medium' },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', tier: 'Sonnet', input: 2, output: 10, cacheRead: 0.1, supportsDefaultFallback: true, apiDefaultEffort: 'medium' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', tier: 'Fable', input: 8, output: 40, cacheRead: 0.2, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', tier: 'Opus', input: 4, output: 20, cacheRead: 0.2, supportsDefaultFallback: true, apiDefaultEffort: 'medium' },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', tier: 'Fable', input: 10, output: 50, cacheRead: 0.25, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', tier: 'Sonnet', input: 2, output: 10, cacheRead: 0.1, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', tier: 'Haiku', input: 0.1, output: 0.5, cacheRead: 0.01, longContext: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 }, supportsDefaultFallback: false, apiDefaultEffort: 'medium' },
  { id: 'claude-opus-5', label: 'Claude Opus 5', tier: 'Opus', input: 5, output: 25, cacheRead: 0.5, supportsDefaultFallback: true, apiDefaultEffort: 'high' },
  { id: 'claude-fable-5', label: 'Claude Fable 5', tier: 'Fable', input: 10, output: 50, cacheRead: 1, supportsDefaultFallback: false, apiDefaultEffort: 'high' },
  { id: 'claude-sonnet-5', label: 'Claude Sonnet 5', tier: 'Sonnet', input: 2, output: 10, cacheRead: 0.2, supportsDefaultFallback: false, apiDefaultEffort: 'high' },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', tier: 'Opus', input: 5, output: 25, cacheRead: 0.5, supportsDefaultFallback: false, apiDefaultEffort: 'high' },
  { id: 'claude-opus-4-7', label: 'Claude Opus 4.7', tier: 'Opus', input: 5, output: 25, cacheRead: 0.5, supportsDefaultFallback: false, apiDefaultEffort: 'high' }
]

export const DEFAULT_MODEL = 'claude-opus-5-5'
export const DEFAULT_EFFORT: Effort = 'high'

// ---------------------------------------------------------------- reading model ids

const DATE_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/
const NOT_CODING = /^(audio|realtime|image|search|transcribe|tts|chat|instruct|live|translate|speech|embedding|moderation)$/

/** The model id without its snapshot date ("claude-opus-4-5-20251101" -> "claude-opus-4-5"). */
export const undatedId = (id: string): string => id.replace(DATE_SUFFIX, '')

/** Version numbers and the remaining words of an id: "gpt-6.3-astra" -> [6, 3], ["astra"]. */
function parseId(id: string): { major: number; minor: number; words: string[] } {
  const numbers: number[] = []
  const words: string[] = []
  for (const part of undatedId(id).split('-').slice(1)) {
    if (/^\d+(\.\d+)?$/.test(part)) numbers.push(...part.split('.').map(Number))
    else words.push(part)
  }
  return { major: numbers[0] ?? 0, minor: numbers[1] ?? 0, words }
}

export const modelMajor = (id: string): number => parseId(id).major

/** Whether a listed model id is a text/coding model Forge can drive (not audio, images, search...). */
export function isCodingModel(id: string): boolean {
  if (id.startsWith('claude-')) return true
  if (!/^gpt-\d+(\.\d+)?(-[a-z0-9.]+)*$/.test(id)) return false
  const { major, words } = parseId(id)
  return major >= 5 && !words.some((w) => NOT_CODING.test(w))
}

const capital = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1)

/** Name, tier and safe defaults for a model known only by its id. No price: never guessed. */
export function describeModelId(id: string): ModelInfo {
  const provider = modelProvider(id)
  const { major, minor, words } = parseId(id)
  const version = major ? `${major}${minor ? `.${minor}` : ''}` : ''
  const names = words.map(capital)
  return {
    provider,
    id,
    label: provider === 'anthropic' ? ['Claude', ...names, version].filter(Boolean).join(' ') : id.startsWith('gpt-') && version ? [`GPT-${version}`, ...names].join(' ') : id,
    tier: names[0] ?? (provider === 'anthropic' ? 'Claude' : 'GPT'),
    // if the API does not accept it for this model, the agent drops it and retries
    supportsDefaultFallback: provider === 'anthropic' && major >= 5,
    apiDefaultEffort: 'medium'
  }
}

// ---------------------------------------------------------------- live catalogue

/** Newest first: by release date, then (no date known) by version. */
function newestFirst(a: ModelInfo, b: ModelInfo): number {
  if (a.createdAt !== b.createdAt) {
    if (a.createdAt === undefined) return 1
    if (b.createdAt === undefined) return -1
    return b.createdAt - a.createdAt
  }
  const x = parseId(a.id)
  const y = parseId(b.id)
  return y.major - x.major || y.minor - x.minor
}

let catalogue: ModelInfo[] = [...MODELS].sort(newestFirst)

/** Install the discovered models. They extend and override the bundled list; [] restores it. */
export function setLiveModels(live: ModelInfo[]): void {
  const byId = new Map(MODELS.map((m) => [m.id, m]))
  for (const m of live) byId.set(m.id, { ...byId.get(m.id), ...m })
  catalogue = [...byId.values()].sort(newestFirst)
}

/** Every known model (bundled and discovered), newest first. */
export const allModels = (): ModelInfo[] => catalogue

export function hasPrice(m: ModelInfo | undefined): m is ModelInfo & ModelPrice {
  return m !== undefined && m.input !== undefined && m.output !== undefined && m.cacheRead !== undefined
}

/** "$4/$20", or null when the price is not known. */
export const priceLabel = (id: string): string | null => {
  const m = findModel(id)
  return hasPrice(m) ? `$${m.input}/$${m.output}` : null
}

export function modelEfforts(id: string): Effort[] { return findModel(id)?.efforts ?? (modelProvider(id) === 'openai' && modelMajor(id) < 6 ? ['low', 'medium', 'high'] : EFFORTS) }

/**
 * Model ids to offer, newest first. `available` are the ids a profile's key can list,
 * `keep` ids that must stay selectable (already chosen) even when hidden or unknown.
 */
export function pickerModels(provider: Provider | 'all', available: string[] | null = null, keep: string[] = []): string[] {
  const mine = (id: string): boolean => provider === 'all' || modelProvider(id) === provider
  const known = catalogue.filter((m) => mine(m.id) && !m.unsupported).map((m) => m.id)
  const extra = (available ?? []).filter((id) => mine(id) && isCodingModel(id) && !findModel(id))
  return [...new Set([...known, ...extra, ...keep.filter((id) => id && mine(id))])]
}

export function findModel(id: string): ModelInfo | undefined {
  return catalogue.find((m) => m.id === id) ?? (DATE_SUFFIX.test(id) ? catalogue.find((m) => m.id === undatedId(id)) : undefined)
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
  const tier = r.replace(/^claude[- ]/, '')
  return allowed.find((id) => (findModel(id) ?? describeModelId(id)).tier.toLowerCase() === tier) ?? null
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
 * Models with long-context rates bill the whole request at them above their threshold.
 */
export function estimateCost(modelId: string, u: TokenUsage): number | null {
  const m = findModel(modelId)
  if (!hasPrice(m)) return null
  const promptTokens = u.input + u.cacheRead + u.cacheWrite5m + u.cacheWrite1h + (u.cacheWrite30m ?? 0) + (u.cacheWrite12h ?? 0)
  const rate: ModelRates = m.longContext && promptTokens > m.longContext.above ? m.longContext : m
  const perTok = (usd: number): number => usd / 1_000_000
  return (
    u.input * perTok(rate.input) +
    u.output * perTok(rate.output) +
    u.cacheRead * perTok(rate.cacheRead) +
    u.cacheWrite5m * perTok(rate.input * 1.25) +
    u.cacheWrite1h * perTok(rate.input * 2) +
    (u.cacheWrite30m ?? 0) * perTok(rate.input * 1.25) +
    (u.cacheWrite12h ?? 0) * perTok(rate.input * 2.5)
  )
}
