import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Anthropic from '@anthropic-ai/sdk'
import type { MessageStreamer } from '../src/main/agent/agent'
import type { SecretCipher } from '../src/main/store/settings'

export function tempDir(prefix = 'forge-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

export const fakeCipher: SecretCipher = {
  isAvailable: () => true,
  encrypt: (s) => Buffer.from(`enc:${Buffer.from(s).toString('base64')}`),
  decrypt: (b) => {
    const t = b.toString()
    if (!t.startsWith('enc:')) throw new Error('cannot decrypt')
    return Buffer.from(t.slice(4), 'base64').toString()
  }
}

type Block = Record<string, unknown> & { type: string }

export function message(content: Block[], stop_reason: string, extra: Partial<Anthropic.Beta.BetaMessage> = {}): Anthropic.Beta.BetaMessage {
  return {
    id: `msg_${Math.random().toString(36).slice(2)}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: content as unknown as Anthropic.Beta.BetaContentBlock[],
    stop_reason: stop_reason as Anthropic.Beta.BetaMessage['stop_reason'],
    stop_sequence: null,
    usage: {
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      cache_creation: null
    } as unknown as Anthropic.Beta.BetaUsage,
    ...extra
  } as Anthropic.Beta.BetaMessage
}

type Step = (params: Anthropic.Beta.MessageCreateParamsNonStreaming, signal: AbortSignal) => Promise<Anthropic.Beta.BetaMessage> | Anthropic.Beta.BetaMessage

/** Replays scripted responses; records every request it received. */
export class ScriptedStreamer implements MessageStreamer {
  requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = []
  constructor(private script: Step[]) {}

  async stream(params: Anthropic.Beta.MessageCreateParamsNonStreaming, signal: AbortSignal, onEvent: (ev: Anthropic.Beta.BetaRawMessageStreamEvent) => void): Promise<Anthropic.Beta.BetaMessage> {
    this.requests.push(structuredClone(params))
    const step = this.script.shift()
    if (!step) throw new Error('script exhausted')
    const msg = await step(params, signal)
    msg.content.forEach((b, index) => {
      onEvent({ type: 'content_block_start', index, content_block: b } as Anthropic.Beta.BetaRawMessageStreamEvent)
      if (b.type === 'text') onEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } } as Anthropic.Beta.BetaRawMessageStreamEvent)
    })
    return msg
  }
}

/** The system prompt text of a request (to tell main-agent and subagent requests apart). */
export function systemText(p: Anthropic.Beta.MessageCreateParamsNonStreaming): string {
  return Array.isArray(p.system) ? p.system.map((b) => b.text).join('\n') : String(p.system ?? '')
}

/** Id of the subagent a request belongs to, or null for the main agent. */
export function subagentIdOf(p: Anthropic.Beta.MessageCreateParamsNonStreaming): string | null {
  return /You are a subagent \(id ([0-9a-f-]{36})/.exec(systemText(p))?.[1] ?? null
}

/**
 * Routes each request to a per-agent script, so concurrent agents can be scripted
 * independently: route(params) picks a key ("main" or a description), the handler answers.
 */
export class RoutedStreamer implements MessageStreamer {
  requests: Anthropic.Beta.MessageCreateParamsNonStreaming[] = []
  constructor(private handler: (params: Anthropic.Beta.MessageCreateParamsNonStreaming, signal: AbortSignal, n: number) => Promise<Anthropic.Beta.BetaMessage> | Anthropic.Beta.BetaMessage) {}
  async stream(params: Anthropic.Beta.MessageCreateParamsNonStreaming, signal: AbortSignal, onEvent: (ev: Anthropic.Beta.BetaRawMessageStreamEvent) => void): Promise<Anthropic.Beta.BetaMessage> {
    this.requests.push(structuredClone(params))
    const msg = await this.handler(params, signal, this.requests.length)
    msg.content.forEach((b, index) => {
      onEvent({ type: 'content_block_start', index, content_block: b } as Anthropic.Beta.BetaRawMessageStreamEvent)
      if (b.type === 'text') onEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } } as Anthropic.Beta.BetaRawMessageStreamEvent)
    })
    return msg
  }
}

// generous default: the full suite runs files in parallel and spawns many git processes
export async function waitFor(cond: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> {
  const start = Date.now()
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error('timeout waiting for condition')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** The text of the last user message in a request (tool results + notifications). */
export function lastUserText(p: Anthropic.Beta.MessageCreateParamsNonStreaming): string {
  const last = p.messages.at(-1)!
  return typeof last.content === 'string' ? last.content : JSON.stringify(last.content)
}
