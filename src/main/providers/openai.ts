import OpenAI from 'openai'
import type Anthropic from '@anthropic-ai/sdk'
import type { Response, ResponseInputItem, ResponseCreateParamsStreaming, ResponseOutputItem } from 'openai/resources/responses/responses'
import type { ApiBlock, ApiMessage, NativeTurn } from '@shared/types'
import type { TokenUsage } from '@shared/models'
import type { MessageStreamer, ProviderMessage } from '../agent/agent'
import { prefixHash, portableBlocks, segmentStart } from './history'
import { createHash } from 'node:crypto'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming

/** MCP names may exceed OpenAI's function-name alphabet/length. Mapping is deterministic. */
export function functionName(name: string): string {
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(name)) return name
  return `${name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 43)}_${createHash('sha256').update(name).digest('hex').slice(0, 20)}`
}

function resultContent(value: unknown): string | Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return String(value ?? '(no output)')
  return value.flatMap((b: ApiBlock): Array<Record<string, unknown>> => {
    if (b.type === 'text') return [{ type: 'input_text', text: String(b.text ?? '') }]
    const source = b.source as { type?: string; media_type?: string; data?: string; url?: string } | undefined
    if (b.type === 'image' && source?.type === 'base64') return [{ type: 'input_image', image_url: `data:${source.media_type};base64,${source.data}`, detail: 'auto' }]
    return []
  })
}

export function responseInput(params: Params, profileId: string | null, credentialRevision?: string): ResponseInputItem[] {
  const messages = params.messages as ApiMessage[]
  const start = segmentStart(messages, 'openai', params.model)
  const input: unknown[] = []
  messages.forEach((m, index) => {
    const n = m.native
    if (index >= start && n?.provider === 'openai' && n.model === params.model && n.profileId === profileId && n.credentialRevision === credentialRevision &&
        n.prefixHash === prefixHash(params.model, params.system, params.tools, messages.slice(0, index))) {
      input.push(...n.items)
      return
    }
    // Phase is native continuation metadata too; invalidated turns replay only portable content.
    for (const b of portableBlocks(m)) {
      if (b.type === 'text') input.push({ role: m.role, content: String(b.text ?? '') })
      if (b.type === 'image') input.push({ role: 'user', content: resultContent([b]) })
      if (b.type === 'tool_use') input.push({ type: 'function_call', call_id: String(b.id), name: functionName(String(b.name)), arguments: JSON.stringify(b.input ?? {}) })
      if (b.type === 'tool_result') input.push({ type: 'function_call_output', call_id: String(b.tool_use_id), output: resultContent(b.content) })
    }
  })
  return input as ResponseInputItem[]
}

export function responseParams(params: Params, profileId: string | null, credentialRevision?: string): ResponseCreateParamsStreaming {
  const tools = (params.tools ?? []).map(t => {
    if (!('input_schema' in t)) throw new Error('Only Forge function tools are supported by this adapter.')
    return { type: 'function' as const, name: functionName(t.name), description: t.description, parameters: t.input_schema as Record<string, unknown>, strict: false }
  })
  const names = tools.map(t => t.name)
  if (new Set(names).size !== names.length) throw new Error('Tool names collide after provider normalization.')
  return {
    model: params.model, stream: true, store: false, service_tier: 'default',
    input: responseInput(params, profileId, credentialRevision),
    instructions: typeof params.system === 'string' ? params.system : params.system?.map(b => b.text).join('\n'),
    tools, max_output_tokens: params.max_tokens,
    reasoning: { effort: params.output_config?.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max', summary: 'auto' },
    include: ['reasoning.encrypted_content']
  }
}

export function openaiUsage(response: Response): TokenUsage {
  const u = response.usage
  const detail = u?.input_tokens_details
  const read = detail?.cached_tokens ?? 0
  const w12 = detail?.cache_write_tokens_details?.ttl_12h_tokens ?? 0
  const w30 = detail?.cache_write_tokens_details?.ttl_30m_tokens ?? Math.max(0, (detail?.cache_write_tokens ?? 0) - w12)
  return { input: Math.max(0, (u?.input_tokens ?? 0) - read - w30 - w12), output: u?.output_tokens ?? 0,
    cacheRead: read, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite30m: w30, cacheWrite12h: w12,
    reasoning: u?.output_tokens_details?.reasoning_tokens ?? 0 }
}

export function openaiStreamer(client: OpenAI, profileId: string | null, credentialRevision?: string): MessageStreamer {
  return {
    async stream(params, signal, onEvent): Promise<ProviderMessage> {
      const originalNames = new Map((params.tools ?? []).flatMap(t => 'name' in t ? [[functionName(t.name), t.name] as const] : []))
      // Adapt provider streaming to Forge's existing block events; the tool executor is shared.
      const emit = (event: unknown): void => onEvent(event as Anthropic.Beta.BetaRawMessageStreamEvent)
      const indices = new Map<string, number>()
      let nextIndex = 0
      const begin = (key: string, block: Record<string, unknown>): number => {
        let index = indices.get(key)
        if (index === undefined) { index = nextIndex++; indices.set(key, index); emit({ type: 'content_block_start', index, content_block: block }) }
        return index
      }
      let final: Response | undefined
      const stream = await client.responses.create(responseParams(params, profileId, credentialRevision), { signal })
      for await (const event of stream) {
        if (event.type === 'response.output_text.delta') {
          const index = begin(`${event.output_index}:${event.content_index}`, { type: 'text', text: '' })
          emit({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: event.delta } })
        } else if (event.type === 'response.reasoning_summary_text.delta') {
          const index = begin(`reasoning:${event.output_index}:${event.summary_index}`, { type: 'thinking', thinking: '' })
          emit({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: event.delta } })
        } else if (event.type === 'response.output_item.added' && event.item.type === 'function_call') {
          begin(`tool:${event.output_index}`, { type: 'tool_use', id: event.item.call_id, name: originalNames.get(event.item.name) ?? event.item.name })
        } else if (event.type === 'response.function_call_arguments.delta') {
          const index = indices.get(`tool:${event.output_index}`)
          if (index !== undefined) emit({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: event.delta } })
        } else if (event.type === 'response.completed' || event.type === 'response.incomplete') final = event.response
        else if (event.type === 'response.failed') throw new Error(`OpenAI response failed: ${event.response.error?.message ?? 'unknown error'}`)
        else if (event.type === 'error') throw new Error(`OpenAI stream error: ${event.message}`)
      }
      if (!final) throw new Error('OpenAI stream ended without a terminal response. Continue to retry; no partial tool was executed.')
      const content: ApiBlock[] = []
      let refused = false
      for (const item of final.output) {
        if (item.type === 'message') for (const b of item.content) {
          if (b.type === 'output_text') content.push({ type: 'text', text: b.text, ...(item.phase ? { phase: item.phase } : {}) })
          else if (b.type === 'refusal') { refused = true; content.push({ type: 'text', text: b.refusal }) }
        }
        if (item.type === 'reasoning') for (const b of item.summary) content.push({ type: 'thinking', thinking: b.text })
        if (item.type === 'function_call') {
          let args: unknown = {}
          if (final.status === 'completed') args = JSON.parse(item.arguments)
          content.push({ type: 'tool_use', id: item.call_id, name: originalNames.get(item.name) ?? item.name, input: args })
        }
      }
      const native: NativeTurn = { provider: 'openai', profileId, credentialRevision, model: params.model,
        prefixHash: prefixHash(params.model, params.system, params.tools, params.messages as ApiMessage[]),
        items: final.output.filter((i: ResponseOutputItem) => i.type !== 'function_call' || final!.status === 'completed') }
      // An incomplete call is never replayed natively: its portable result explains interruption.
      if (final.status !== 'completed') native.items = []
      return {
        id: final.id, type: 'message', role: 'assistant', model: final.model,
        content: content as unknown as Anthropic.Beta.BetaContentBlock[], stop_sequence: null,
        stop_reason: final.status === 'incomplete' ? 'max_tokens' : refused ? 'refusal' : content.some(b => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
        usage: { input_tokens: 0, output_tokens: 0 } as Anthropic.Beta.BetaUsage,
        normalizedUsage: openaiUsage(final), ...(final.status === 'completed' ? { native } : {})
      } as ProviderMessage
    }
  }
}
