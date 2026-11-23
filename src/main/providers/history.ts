import { createHash } from 'node:crypto'
import type { ApiBlock, ApiMessage } from '@shared/types'

/** Stable continuation prefix. Native output is only reusable with the same inputs and profile. */
export function prefixHash(model: string, system: unknown, tools: unknown, messages: ApiMessage[]): string {
  return createHash('sha256').update(JSON.stringify({ model, system, tools, messages })).digest('hex')
}

export function portableBlocks(message: ApiMessage): ApiBlock[] {
  if (typeof message.content === 'string') return [{ type: 'text', text: message.content }]
  return message.content.filter(b => ['text', 'image', 'tool_use', 'tool_result'].includes(b.type))
}

/** A provider switch starts a new continuation segment, without deleting the original history. */
export function segmentStart(messages: ApiMessage[], provider: string, model: string): number {
  let start = 0
  messages.forEach((m, i) => {
    if (m.role === 'assistant' && ((m.provider ?? 'anthropic') !== provider || (m.model && m.model !== model))) start = i + 1
  })
  return start
}
