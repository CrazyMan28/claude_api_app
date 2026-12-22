import Anthropic from '@anthropic-ai/sdk'
import type { ApiMessage } from '@shared/types'
import type { MessageStreamer } from '../agent/agent'
import { portableBlocks, segmentStart } from './history'

/** Claude-only options stay at the provider boundary. The shared block protocol retains
 * the legacy field names so old saved histories and existing integrations remain valid. */
export function anthropicOptions(params: Anthropic.Beta.MessageCreateParamsNonStreaming, fallback: boolean, dropUnbound = false): Anthropic.Beta.MessageCreateParamsNonStreaming {
  // Newer models refuse replayed thinking once the tools or system prompt changed (an MCP server
  // connected, a setting changed). Ask the API to drop those blocks instead of failing the run.
  const betas = [...(fallback ? ['server-side-fallback-2026-07-01'] : []), ...(dropUnbound ? ['thinking-binding-controls-2026-08-01'] : [])]
  return { ...params,
    system: typeof params.system === 'string' ? [{ type: 'text', text: params.system, cache_control: { type: 'ephemeral' } }] : params.system,
    thinking: { type: 'adaptive', display: 'summarized', ...(dropUnbound ? { block_binding: { prefix_mismatch_behavior: 'drop_block' as const } } : {}) }, cache_control: { type: 'ephemeral' },
    ...(fallback ? { fallbacks: 'default' as const } : {}),
    ...(betas.length ? { betas } : {})
  }
}

export function sdkStreamer(client: Anthropic, profileId?: string | null): MessageStreamer {
  return {
    async stream(params, signal, onEvent) {
      const messages = params.messages as ApiMessage[]
      const start = segmentStart(messages, 'anthropic', params.model)
      const clean = messages.map((m, i) => {
        const content = i < start || m.provider === 'openai' || (m.profileId !== undefined && profileId !== undefined && m.profileId !== profileId) ? portableBlocks(m) : m.content
        return { role: m.role, content: typeof content === 'string' ? content : content.map(b => b.type === 'text' ? { type: 'text', text: String(b.text ?? '') } : b) }
      })
        .filter(m => typeof m.content === 'string' ? !!m.content : m.content.length > 0)
      const stream = client.beta.messages.stream({ ...params, messages: clean as Anthropic.Beta.BetaMessageParam[] }, { signal })
      for await (const ev of stream) onEvent(ev)
      return stream.finalMessage()
    }
  }
}
