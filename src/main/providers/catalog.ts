import type Anthropic from '@anthropic-ai/sdk'
import { EFFORTS, MODELS, allModels, describeModelId, hasPrice, isCodingModel, modelProvider, setLiveModels, undatedId, type ModelInfo, type ModelPrice, type Provider } from '@shared/models'
import type { ModelCatalogView } from '@shared/types'
import { readJson, writeFileAtomic } from '../store/fsutil'
import { PRICE_PARSERS, type PriceSource, type PriceTable } from './pricing'

/** The fields of a provider's model listing Forge uses (OpenAI reports only id and created). */
export type ListedModel = Pick<Anthropic.ModelInfo, 'id'> & Partial<Pick<Anthropic.ModelInfo, 'display_name' | 'created_at' | 'max_tokens' | 'capabilities'>> & { created?: number }

export interface CatalogDeps {
  /** cache file */
  path: string
  /** profiles with a readable key */
  profiles(): { id: string; provider: Provider }[]
  defaultProfileId(): string | null
  getKey(profileId: string): string | null
  listModels(provider: Provider, key: string): Promise<ListedModel[]>
  /** null turns price downloads off (tests against a mock API) */
  fetchPrices: ((source: PriceSource) => Promise<string>) | null
  onChange(): void
}

interface CacheFile {
  profiles: Record<string, { fetchedAt: number; models: ModelInfo[] }>
  prices: Partial<Record<PriceSource, { fetchedAt: number; table: PriceTable }>>
  /** models already offered, per provider: anything else is announced as new */
  seen: Partial<Record<Provider, string[]>>
}

const MINUTE = 60_000
/** how old a profile's list may be when the agent or a picker asks for it */
const LIST_TTL = 60 * MINUTE
const PRICE_TTL = 12 * 60 * MINUTE

/** Turn an API listing into what Forge needs to know about the model (without a price). */
export function toModelInfo(m: ListedModel): ModelInfo {
  const info = MODELS.find((b) => b.id === m.id) ?? describeModelId(m.id)
  const { input: _i, output: _o, cacheRead: _c, longContext: _l, ...base } = info
  const out: ModelInfo = { ...base, id: m.id }
  if (m.display_name && m.display_name !== m.id) out.label = m.display_name
  const created = m.created ? m.created * 1000 : m.created_at ? Date.parse(m.created_at) : NaN
  if (Number.isFinite(created)) out.createdAt = created
  if (m.max_tokens) out.maxOutput = m.max_tokens
  const caps = m.capabilities
  if (caps) {
    const efforts = EFFORTS.filter((e) => caps.effort?.[e]?.supported)
    if (efforts.length) out.efforts = efforts
    // Forge always sends adaptive thinking and an effort level
    if (!caps.thinking?.types?.adaptive?.supported || !efforts.length) out.unsupported = true
  }
  return out
}

/** Discovers the models each profile's key can use and their published prices, and remembers both. */
export class ModelCatalog {
  private cache: CacheFile = { profiles: {}, prices: {}, seen: {} }
  private inflight = new Map<string, Promise<string[] | null>>()
  private refreshing: Promise<void> | null = null
  private lastRefresh = 0
  private added: string[] = []
  private published = ''

  constructor(private readonly deps: CatalogDeps) {}

  async load(): Promise<void> {
    try {
      const saved = await readJson<Partial<CacheFile>>(this.deps.path)
      if (saved) this.cache = { profiles: saved.profiles ?? {}, prices: saved.prices ?? {}, seen: saved.seen ?? {} }
      this.publish()
    } catch {
      this.cache = { profiles: {}, prices: {}, seen: {} } // unreadable cache: rediscover
      this.publish()
    }
  }

  view(): ModelCatalogView {
    const times = Object.values(this.cache.profiles).map((p) => p.fetchedAt)
    return { models: allModels(), added: [...this.added], checkedAt: times.length ? Math.max(...times) : null }
  }

  /** The model ids a profile's key can use; null = unknown. */
  modelsFor(profileId: string | null, maxAge = LIST_TTL): Promise<string[] | null> {
    const id = profileId ?? this.deps.defaultProfileId()
    if (!id) return Promise.resolve(null)
    const cached = this.cache.profiles[id]
    const ids = cached?.models.map((m) => m.id) ?? null
    if (cached && Date.now() - cached.fetchedAt < maxAge) return Promise.resolve(ids)
    const running = this.inflight.get(id)
    if (running) return running
    const key = this.deps.getKey(id)
    const provider = this.deps.profiles().find((p) => p.id === id)?.provider
    if (!key || !provider) return Promise.resolve(ids)
    const p = (async () => {
      try {
        const listed = await this.deps.listModels(provider, key)
        if (this.deps.getKey(id) !== key) return null
        await this.remember(id, listed)
        return listed.map((m) => m.id)
      } catch {
        return ids // unknown: the API itself will reject a model the key cannot use
      } finally {
        this.inflight.delete(id)
      }
    })()
    this.inflight.set(id, p)
    return p
  }

  /** Store a listing obtained elsewhere (the key test) or by modelsFor. */
  async remember(profileId: string, listed: ListedModel[]): Promise<void> {
    this.cache.profiles[profileId] = { fetchedAt: Date.now(), models: listed.map(toModelInfo) }
    await this.commit()
  }

  /** The profile was removed or its key replaced. */
  async forget(profileId: string): Promise<void> {
    if (!this.cache.profiles[profileId]) return
    delete this.cache.profiles[profileId]
    await this.commit()
  }

  /** Look for new models and prices, unless that was done less than `maxAge` ago. `force` also re-reads recent prices. */
  refresh({ maxAge = 0, force = false } = {}): Promise<void> {
    if (this.refreshing) return this.refreshing
    if (Date.now() - this.lastRefresh < maxAge) return Promise.resolve()
    this.lastRefresh = Date.now()
    this.refreshing = (async () => {
      const profiles = this.deps.profiles()
      await Promise.all(profiles.map((p) => this.modelsFor(p.id, 0)))
      await this.refreshPrices(new Set(profiles.map((p) => p.provider)), force)
      await this.commit()
    })().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }

  private listed(): ModelInfo[] {
    const byId = new Map<string, ModelInfo>()
    for (const p of Object.values(this.cache.profiles)) for (const m of p.models) if (isCodingModel(m.id)) byId.set(m.id, m)
    // dated snapshots only repeat a model that is listed under its plain name
    return [...byId.values()].filter((m) => undatedId(m.id) === m.id || !byId.has(undatedId(m.id)))
  }

  private async refreshPrices(providers: Set<Provider>, force: boolean): Promise<void> {
    await Promise.all([...providers].map((p) => this.fetchTable(p, force)))
    // the backup list is large: only fetched for a model its provider's page does not price
    if (this.listed().some((m) => !m.unsupported && !this.lookup(modelProvider(m.id), m.id))) await this.fetchTable('litellm', force)
  }

  private async fetchTable(source: PriceSource, force: boolean): Promise<void> {
    const old = this.cache.prices[source]
    if (!this.deps.fetchPrices || (!force && old && Date.now() - old.fetchedAt < PRICE_TTL)) return
    try {
      const table = PRICE_PARSERS[source](await this.deps.fetchPrices(source))
      // an empty result means the page changed its layout: keep the last good prices
      if (Object.keys(table).length) this.cache.prices[source] = { fetchedAt: Date.now(), table }
    } catch {
      /* offline or unreadable: keep the last good prices */
    }
  }

  private lookup(source: PriceSource, id: string): ModelPrice | undefined {
    const table = this.cache.prices[source]?.table
    return table?.[id] ?? table?.[undatedId(id)]
  }

  private withPrice(m: ModelInfo): ModelInfo {
    const bundled = MODELS.find((b) => b.id === m.id || b.id === undatedId(m.id))
    const price = this.lookup(modelProvider(m.id), m.id) ?? this.lookup('litellm', m.id)
    if (!price) return hasPrice(bundled) ? { ...m, input: bundled.input, output: bundled.output, cacheRead: bundled.cacheRead, longContext: bundled.longContext } : m
    return { ...m, ...price, longContext: price.longContext ?? (price.input === bundled?.input ? bundled.longContext : undefined) }
  }

  /** Install the merged catalogue and tell the windows when it changed. */
  private publish(): void {
    const listed = this.listed()
    const extra = MODELS.filter((b) => !listed.some((m) => m.id === b.id))
    const models = [...listed, ...extra].map((m) => this.withPrice(m))
    for (const provider of ['anthropic', 'openai'] as const) {
      const now = models.filter((m) => modelProvider(m.id) === provider && !m.unsupported && listed.some((l) => l.id === m.id))
      if (!now.length) continue
      const seen = this.cache.seen[provider]
      const fresh = seen ? now.filter((m) => !seen.includes(m.id)) : [] // first look: nothing is "new"
      this.added.push(...fresh.map((m) => m.label))
      this.cache.seen[provider] = [...new Set([...(seen ?? []), ...now.map((m) => m.id)])]
    }
    setLiveModels(models)
    const state = JSON.stringify([models, Object.entries(this.cache.profiles).map(([id, p]) => [id, p.models.map((m) => m.id)])])
    if (state === this.published) return
    this.published = state
    this.deps.onChange()
  }

  private saving: Promise<void> = Promise.resolve()
  private commit(): Promise<void> {
    this.publish()
    const data = JSON.stringify(this.cache)
    this.saving = this.saving.then(() => writeFileAtomic(this.deps.path, data)).catch(() => undefined) // only a cache
    return this.saving
  }
}

/** The model for the small paid request of "Save & test": the usual one, else the cheapest listed. */
export function pickTestModel(ids: string[], preferred: string): string | null {
  if (ids.includes(preferred)) return preferred
  const provider = modelProvider(preferred)
  const usable = allModels().filter((m) => ids.includes(m.id) && modelProvider(m.id) === provider && isCodingModel(m.id) && !m.unsupported)
  const priced = usable.filter(hasPrice).sort((a, b) => a.input - b.input)
  return priced[0]?.id ?? usable[0]?.id ?? null
}
