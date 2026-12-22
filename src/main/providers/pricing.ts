import type { ModelPrice, ModelRates } from '@shared/models'

/**
 * Published model prices. Neither provider's model list includes prices, but both publish
 * their price page as markdown. LiteLLM's public price file covers models a page lacks
 * (or a page that is down or changed its layout). Nothing is ever guessed: no match, no price.
 */
export const PRICE_URLS = {
  anthropic: 'https://platform.claude.com/docs/en/about-claude/pricing.md',
  openai: 'https://developers.openai.com/api/docs/pricing.md',
  litellm: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
} as const
export type PriceSource = keyof typeof PRICE_URLS
export type PriceTable = Record<string, ModelPrice>

/** USD per 1M tokens; anything above this is a misread page, not a price. */
const MAX_USD = 10_000

const sane = (n: number): boolean => Number.isFinite(n) && n > 0 && n <= MAX_USD

/** "$0.20 / MTok<sup>1</sup>" -> 0.2; null when the cell is not a price. */
function usd(cell: string | undefined): number | null {
  const m = /^\$(\d[\d,]*(?:\.\d+)?)(?![\d.])/.exec((cell ?? '').trim())
  const n = m ? Number(m[1]!.replace(/,/g, '')) : NaN
  return sane(n) ? n : null
}

function rates(input: number | null, output: number | null, cacheRead: number | null): ModelRates | null {
  if (input === null || output === null) return null
  // no published cache discount: cached tokens cost the same as input
  return { input, output, cacheRead: cacheRead ?? input }
}

interface Table {
  /** nearest preceding service tier label ("standard", "batch"...) */
  tier: string | null
  header: string[]
  rows: string[][]
}

const cells = (line: string): string[] => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim())
const TIER_LINE = /^#*\s*(standard|fast|ultrafast|priority|batch|flex)(\s+pricing data)?$/i

function tables(markdown: string): Table[] {
  const out: Table[] = []
  let tier: string | null = null
  let open: Table | null = null
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.startsWith('|')) {
      if (!open) {
        open = { tier, header: cells(line).map((c) => c.toLowerCase()), rows: [] }
        out.push(open)
      } else if (!/^[|\s:-]+$/.test(line)) open.rows.push(cells(line))
      continue
    }
    open = null
    const t = TIER_LINE.exec(line)
    if (t) tier = t[1]!.toLowerCase()
  }
  return out
}

/** Prices by undated model id, from Anthropic's "Model pricing" table. */
export function parseAnthropicPricing(markdown: string): PriceTable {
  const out: PriceTable = {}
  for (const t of tables(markdown)) {
    const col = (re: RegExp): number => t.header.findIndex((h) => re.test(h))
    const [model, input, output, cached, write] = [col(/^model$/), col(/^(base )?input/), col(/^output/), col(/^cache (hits|reads?)/), col(/cache writes/)]
    // only the main table lists cache prices; the batch and fast-mode tables do not
    if ([model, input, output, cached, write].some((i) => i < 0)) continue
    for (const row of t.rows) {
      const name = /^Claude ([A-Za-z]+) (\d+)(?:\.(\d+))?/.exec(row[model] ?? '')
      const price = rates(usd(row[input]), usd(row[output]), usd(row[cached]))
      if (!name || !price) continue
      const id = `claude-${name[1]!.toLowerCase()}-${name[2]}${name[3] ? `-${name[3]}` : ''}`
      const over = /prompts over ([\d,]+) tokens/i.exec(row[model]!)
      if (!over) out[id] ??= price
      else if (out[id]) out[id].longContext ??= { above: Number(over[1]!.replace(/,/g, '')), ...price }
    }
  }
  return out
}

/** Prices by model id from OpenAI's page: standard tier only, the tier Forge requests. */
export function parseOpenAIPricing(markdown: string): PriceTable {
  const out: PriceTable = {}
  const above = Number(/up to ([\d,]+) input tokens/i.exec(markdown)?.[1]?.replace(/,/g, '') ?? 272_000)
  for (const t of tables(markdown)) {
    // per-modality tables list image and audio rates for the same model names
    if (t.tier !== 'standard' || t.header.includes('modality')) continue
    const col = (name: string): number => t.header.indexOf(name)
    const model = col('model')
    if (model < 0) continue
    const read = (row: string[], prefix: string): ModelRates | null =>
      rates(usd(row[col(`${prefix}input`)]), usd(row[col(`${prefix}output`)]), usd(row[col(`${prefix}cached input`)]))
    const wide = col('short context input') >= 0
    for (const row of t.rows) {
      const id = /^[a-z0-9][a-z0-9.-]*/.exec(row[model] ?? '')?.[0]
      const price = read(row, wide ? 'short context ' : '')
      if (!id || !price) continue
      const long = wide ? read(row, 'long context ') : null
      if (/\(long context\)/i.test(row[model]!)) {
        if (out[id]) out[id].longContext ??= { above, ...price }
      } else out[id] ??= { ...price, ...(long ? { longContext: { above, ...long } } : {}) }
    }
  }
  return out
}

/** Prices from LiteLLM's file, first-party Anthropic and OpenAI entries only. */
export function parseLiteLlmPricing(json: string): PriceTable {
  const out: PriceTable = {}
  const data = JSON.parse(json) as Record<string, Record<string, unknown> | null>
  for (const [id, m] of Object.entries(data)) {
    if (!m || (m.litellm_provider !== 'anthropic' && m.litellm_provider !== 'openai') || !/^(claude|gpt)-/.test(id)) continue
    const perM = (v: unknown): number | null => {
      const n = typeof v === 'number' ? Number((v * 1e6).toPrecision(10)) : NaN
      return sane(n) ? n : null
    }
    const read = (suffix: string): ModelRates | null =>
      rates(perM(m[`input_cost_per_token${suffix}`]), perM(m[`output_cost_per_token${suffix}`]), perM(m[`cache_read_input_token_cost${suffix}`]))
    const price = read('')
    if (!price) continue
    const tier = Object.keys(m).map((k) => /^input_cost_per_token(_above_(\d+)k_tokens)$/.exec(k)).find(Boolean)
    const long = tier ? read(tier[1]!) : null
    out[id] = { ...price, ...(long ? { longContext: { above: Number(tier![2]) * 1000, ...long } } : {}) }
  }
  return out
}

export const PRICE_PARSERS: Record<PriceSource, (text: string) => PriceTable> = {
  anthropic: parseAnthropicPricing,
  openai: parseOpenAIPricing,
  litellm: parseLiteLlmPricing
}

/** Public download without any credentials, bounded in time and size. */
export async function fetchPriceText(url: string, maxBytes = 25_000_000): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000), credentials: 'omit' })
  if (!res.ok || !res.body) throw new Error(`Price list request failed (${res.status}).`)
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('Price list is too large.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
