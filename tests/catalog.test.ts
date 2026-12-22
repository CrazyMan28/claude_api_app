import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ModelCatalog, pickTestModel, type CatalogDeps, type ListedModel } from '../src/main/providers/catalog'
import { parseAnthropicPricing, parseLiteLlmPricing, parseOpenAIPricing, type PriceSource } from '../src/main/providers/pricing'
import { describeModelId, estimateCost, findModel, hasPrice, isCodingModel, modelEfforts, pickerModels, priceLabel, resolveAllowedModel, setLiveModels } from '../src/shared/models'
import { tempDir } from './helpers'

const page = (name: string): string => readFileSync(join(__dirname, 'fixtures/pricing', name), 'utf8')
const pages: Record<PriceSource, string> = { anthropic: page('anthropic.md'), openai: page('openai.md'), litellm: page('litellm.json') }

const yes = { supported: true }
const no = { supported: false }
const caps = (adaptive: boolean): ListedModel['capabilities'] =>
  ({ effort: { supported: adaptive, low: yes, medium: yes, high: yes, max: yes, xhigh: null }, thinking: { supported: true, types: { adaptive: adaptive ? yes : no, enabled: yes } } }) as unknown as ListedModel['capabilities']
const claude = (id: string, display_name: string, created_at: string, adaptive = true): ListedModel => ({ id, display_name, created_at, max_tokens: 32_000, capabilities: caps(adaptive) })

const CLAUDE: ListedModel[] = [
  claude('claude-opus-5-5', 'Claude Opus 5.5', '2026-09-01T00:00:00Z'),
  claude('claude-haiku-4-5-20251001', 'Claude Haiku 4.5', '2025-10-01T00:00:00Z', false),
  claude('claude-opus-4-6', 'Claude Opus 4.6', '2026-02-05T00:00:00Z')
]
const GPT: ListedModel[] = ['gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-terra-2026-10-01', 'gpt-realtime-2', 'gpt-6-audio', 'text-embedding-3-small', 'gpt-4o', 'gpt-image-2'].map((id, i) => ({ id, created: 1_790_000_000 - i }))

function setup(over: Partial<CatalogDeps> = {}) {
  const lists: Record<string, ListedModel[] | Error> = { anthropic: [...CLAUDE], openai: [...GPT] }
  const fetched: PriceSource[] = []
  let changes = 0
  const deps: CatalogDeps = {
    path: join(tempDir(), 'models-cache.json'),
    profiles: () => [{ id: 'c', provider: 'anthropic' }, { id: 'o', provider: 'openai' }],
    defaultProfileId: () => 'c',
    getKey: () => 'key',
    listModels: async (p) => { const l = lists[p]!; if (l instanceof Error) throw l; return l },
    fetchPrices: async (s) => { fetched.push(s); return pages[s] },
    onChange: () => { changes++ },
    ...over
  }
  return { deps, lists, fetched, changes: () => changes, catalog: new ModelCatalog(deps) }
}

afterEach(() => setLiveModels([]))

describe('published price pages', () => {
  it('reads the Claude table, including footnotes and the long-prompt tier', () => {
    const t = parseAnthropicPricing(pages.anthropic)
    expect(t['claude-opus-5-6']).toEqual({ input: 4, output: 20, cacheRead: 0.2 })
    expect(t['claude-sonnet-5-6']).toEqual({ input: 2, output: 10, cacheRead: 0.1 })
    expect(t['claude-fable-5-2']).toEqual({ input: 8, output: 40, cacheRead: 0.2 })
    expect(t['claude-sonnet-5']).toEqual({ input: 2, output: 10, cacheRead: 0.2 })
    expect(t['claude-haiku-5-5']).toEqual({ input: 0.1, output: 0.5, cacheRead: 0.01, longContext: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05 } })
  })
  it('reads only standard-tier OpenAI prices', () => {
    const t = parseOpenAIPricing(pages.openai)
    expect(t['gpt-6.3-astra']).toEqual({ input: 8, output: 40, cacheRead: 0.4, longContext: { above: 272_000, input: 16, output: 60, cacheRead: 0.8 } })
    expect(t['gpt-5.3-codex']).toEqual({ input: 1.75, output: 14, cacheRead: 0.175 })
    expect(t['gpt-5.5']).toMatchObject({ input: 5, output: 30, longContext: { input: 10 } })
    expect(t['gpt-5.5-pro']).toMatchObject({ cacheRead: 30 }) // "-": no discount
    expect(t['gpt-6.3-astra-law']).toMatchObject({ input: 8, longContext: { input: 16 } })
    // a page that lists only other tiers yields nothing rather than a wrong price
    expect(parseOpenAIPricing(pages.openai.replace(/^Standard$|^### Standard pricing data$/gm, 'Batch'))).toEqual({})
  })
  it('reads first-party LiteLLM entries', () => {
    const t = parseLiteLlmPricing(pages.litellm)
    expect(t['gpt-6.3-astra']).toMatchObject({ input: 8, output: 40, cacheRead: 0.4 })
    expect(t['claude-opus-5-6']).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 })
    expect(Object.keys(t).some((k) => /v1:0|latest/.test(k))).toBe(false)
  })
  it('ignores unusable numbers and unrelated pages', () => {
    expect(parseAnthropicPricing('<html>moved</html>')).toEqual({})
    expect(parseAnthropicPricing(pages.anthropic.replace('| Claude Opus 5.6 | $4 /', '| Claude Opus 5.6 | $0 /'))['claude-opus-5-6']).toBeUndefined()
    expect(parseAnthropicPricing(pages.anthropic.replace('| Claude Opus 5.6 | $4 /', '| Claude Opus 5.6 | $400000 /'))['claude-opus-5-6']).toBeUndefined()
  })
})

describe('model ids', () => {
  it('names models it has never seen', () => {
    expect(describeModelId('claude-opus-6').label).toBe('Claude Opus 6')
    expect(describeModelId('claude-sonnet-6-1-20270101').label).toBe('Claude Sonnet 6.1')
    expect(describeModelId('gpt-7.1-sol')).toMatchObject({ label: 'GPT-7.1 Sol', tier: 'Sol', provider: 'openai' })
    expect(modelEfforts('gpt-7.1-sol')).toContain('max')
  })
  it('keeps only models that can drive the agent', () => {
    for (const id of ['gpt-7', 'gpt-6.3-astra', 'gpt-5.3-codex', 'claude-opus-9']) expect(isCodingModel(id), id).toBe(true)
    for (const id of ['gpt-4o', 'gpt-6-audio', 'gpt-realtime-2', 'gpt-image-2', 'gpt-5-search-api', 'gpt-5.3-chat-latest', 'text-embedding-3-small', 'chat-latest']) expect(isCodingModel(id), id).toBe(false)
  })
  it('resolves tier names of unknown models', () => {
    expect(resolveAllowedModel('sonnet', ['claude-opus-9', 'claude-sonnet-9'])).toBe('claude-sonnet-9')
    expect(resolveAllowedModel('claude opus', ['claude-opus-9'])).toBe('claude-opus-9')
    expect(resolveAllowedModel('haiku', ['claude-opus-9'])).toBeNull()
  })
})

describe('model catalogue', () => {
  it('shows a new release first, with its name and price, and announces it once', async () => {
    const { catalog, lists, changes } = setup()
    await catalog.load()
    await catalog.refresh()
    expect(catalog.view().added).toEqual([]) // nothing is new on the first look
    lists.anthropic = [...CLAUDE, claude('claude-opus-9-9', 'Claude Opus 9.9', '2027-01-01T00:00:00Z')]
    lists.openai = [...GPT, { id: 'gpt-7-sol', created: 1_800_000_000 }]
    pages.anthropic = page('anthropic.md').replace('| Claude Opus 5.6 |', '| Claude Opus 9.9 | $7 / MTok | $1 / MTok | $1 / MTok | $0.70 / MTok | $35 / MTok |\n| Claude Opus 5.6 |')
    const before = changes()
    try { await catalog.refresh({ force: true }) } finally { pages.anthropic = page('anthropic.md') }
    expect(changes()).toBeGreaterThan(before)
    expect(pickerModels('anthropic')[0]).toBe('claude-opus-9-9')
    expect(findModel('claude-opus-9-9')).toMatchObject({ label: 'Claude Opus 9.9', input: 7, output: 35, maxOutput: 32_000, efforts: ['low', 'medium', 'high', 'max'] })
    expect(pickerModels('openai')[0]).toBe('gpt-7-sol')
    expect(findModel('gpt-7-sol')!.label).toBe('GPT-7 Sol')
    expect(priceLabel('gpt-7-sol')).toBeNull() // published nowhere: unknown, not guessed
    expect(estimateCost('gpt-7-sol', { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeNull()
    expect(catalog.view().added.sort()).toEqual(['Claude Opus 9.9', 'GPT-7 Sol'])
    await catalog.refresh({ force: true })
    expect(catalog.view().added).toHaveLength(2)
  })
  it('hides models Forge cannot run, snapshots and non-coding models', async () => {
    const { catalog } = setup()
    await catalog.refresh()
    const all = pickerModels('all', [...CLAUDE, ...GPT].map((m) => m.id))
    expect(all).toContain('gpt-6.1-terra')
    expect(all).toContain('claude-opus-4-6')
    for (const id of ['claude-haiku-4-5-20251001', 'gpt-6.1-terra-2026-10-01', 'gpt-realtime-2', 'gpt-6-audio', 'gpt-4o', 'gpt-image-2']) expect(all, id).not.toContain(id)
    // still selectable where it is already in use
    expect(pickerModels('anthropic', null, ['claude-haiku-4-5-20251001'])).toContain('claude-haiku-4-5-20251001')
  })
  it('uses the backup list only when a page lacks a model, and bundled prices last', async () => {
    const a = setup()
    await a.catalog.refresh()
    expect(a.fetched).not.toContain('litellm')
    const b = setup({ fetchPrices: async (s) => { if (s !== 'litellm') throw new Error('down'); return JSON.stringify({ 'claude-opus-4-6': { litellm_provider: 'anthropic', input_cost_per_token: 6e-6, output_cost_per_token: 3e-5 } }) } })
    await b.catalog.refresh()
    expect(findModel('claude-opus-4-6')).toMatchObject({ input: 6, output: 30 })
    expect(findModel('claude-opus-5-5')).toMatchObject({ input: 4, output: 20 })
    expect(estimateCost('claude-haiku-5-5', { input: 200_000, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toBeCloseTo(0.1)
  })
  it('keeps the last good list and prices offline and across restarts', async () => {
    const a = setup()
    a.lists.anthropic = [claude('claude-opus-9-9', 'Claude Opus 9.9', '2027-01-01T00:00:00Z')]
    await a.catalog.refresh()
    setLiveModels([])
    const b = setup({ path: a.deps.path, fetchPrices: async () => { throw new Error('offline') } })
    b.lists.anthropic = new Error('offline')
    await b.catalog.load()
    await b.catalog.refresh()
    expect(findModel('claude-opus-9-9')!.label).toBe('Claude Opus 9.9')
    expect(await b.catalog.modelsFor('c')).toEqual(['claude-opus-9-9'])
    expect(b.catalog.view().added).toEqual([])
  })
  it('survives a damaged cache file, a removed profile and a key replaced mid-request', async () => {
    const { catalog, deps } = setup()
    writeFileSync(deps.path, '{broken')
    await catalog.load()
    expect(hasPrice(findModel('claude-opus-5-5'))).toBe(true)
    await catalog.refresh()
    await catalog.forget('c')
    expect(findModel('claude-opus-4-6')).toBeUndefined()
    let key = 'old'
    const c = setup({ getKey: () => key, listModels: async () => { key = 'new'; return CLAUDE } })
    expect(await c.catalog.modelsFor('c')).toBeNull()
  })
  it('does not look again within the focus window', async () => {
    let calls = 0
    const { catalog } = setup({ listModels: async () => { calls++; return [] } })
    await catalog.refresh()
    await catalog.refresh({ maxAge: 60_000 })
    expect(calls).toBe(2) // one per profile
  })
  it('picks a listed model for the key test', () => {
    expect(pickTestModel(['claude-opus-5-5', 'claude-haiku-5-5'], 'claude-haiku-5-5')).toBe('claude-haiku-5-5')
    expect(pickTestModel(['claude-opus-5-5', 'claude-sonnet-5-5'], 'claude-haiku-5-5')).toBe('claude-sonnet-5-5')
    expect(pickTestModel([], 'gpt-6.2-sol')).toBeNull()
  })
})
