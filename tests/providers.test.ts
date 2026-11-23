import { describe, expect, it, vi } from 'vitest'
import OpenAI from 'openai'
import Anthropic from '@anthropic-ai/sdk'
import type { Response } from 'openai/resources/responses/responses'
import type { ApiMessage } from '../src/shared/types'
import { openaiStreamer, responseParams, responseInput, openaiUsage, functionName } from '../src/main/providers/openai'
import { sdkStreamer } from '../src/main/providers/anthropic'
import { selectModel } from '../src/main/providers/selection'
import { prefixHash } from '../src/main/providers/history'
import { estimateCost, modelEfforts } from '../src/shared/models'
import { ProfileStore } from '../src/main/store/profiles'
import { SessionStore } from '../src/main/store/sessions'
import { SettingsStore } from '../src/main/store/settings'
import { fakeCipher, tempDir } from './helpers'
import { describeApiError, isAbort } from '../src/main/agent/errors'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming
const params = (messages: ApiMessage[] = [{ role: 'user', content: 'Hello' }]): Params => ({ model: 'gpt-6.2-sol', messages: messages as Params['messages'], max_tokens: 64000, output_config: { effort: 'medium' }, system: [{ type: 'text', text: 'Use the tools.' }], tools: [{ name: 'read_file', description: 'Read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }] })
const usage = { input_tokens: 1000, output_tokens: 100, total_tokens: 1100, input_tokens_details: { cached_tokens: 200, cache_write_tokens: 100, cache_write_tokens_details: { ttl_30m_tokens: 60, ttl_12h_tokens: 40 } }, output_tokens_details: { reasoning_tokens: 40 } }
const response = (output: unknown[], status = 'completed'): Response => ({ id: 'resp_test', model: 'gpt-6.2-sol', status, output, usage } as Response)
function clientFor(events: unknown[]) {
  const create = vi.fn(async function* () { for (const event of events) yield event })
  return { client: { responses: { create } } as unknown as OpenAI, create }
}

describe('OpenAI provider adapter', () => {
  it('uses Responses function tools, safe names and no Anthropic wire options', () => {
    const p = params()
    p.thinking = { type: 'adaptive' }; p.fallbacks = 'default'; p.cache_control = { type: 'ephemeral' }
    const out = responseParams(p, 'profile')
    expect(out).toMatchObject({ store: false, stream: true, service_tier: 'default', reasoning: { effort: 'medium' }, tools: [{ type: 'function', name: 'read_file', strict: false }] })
    expect(out).not.toHaveProperty('thinking'); expect(out).not.toHaveProperty('fallbacks'); expect(out).not.toHaveProperty('cache_control')
    expect(functionName('mcp/server.tool')).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(functionName('mcp/server.tool')).not.toBe(functionName('mcp_server.tool'))
  })
  it('translates mixed history and screenshot results, never foreign thinking', () => {
    const p = params([
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'private', signature: 'secret' }, { type: 'tool_use', id: 't', name: 'read_file', input: { path: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'screen' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }
    ])
    const input = responseInput(p, null)
    expect(input).toMatchObject([{ type: 'function_call', call_id: 't' }, { type: 'function_call_output', call_id: 't', output: [{ type: 'input_text' }, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }])
    expect(JSON.stringify(input)).not.toMatch(/private|secret|signature/)
  })
  it('preserves reasoning and phase only for an unchanged same-profile prefix, including restart', async () => {
    const first: ApiMessage = { role: 'user', content: 'Hello' }
    const p = params([first])
    const nativeItems = [{ type: 'reasoning', id: 'rs_1', encrypted_content: 'opaque', summary: [] }, { type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking', annotations: [] }] }]
    const answer: ApiMessage = { role: 'assistant', provider: 'openai', model: p.model, content: [{ type: 'text', text: 'Checking', phase: 'commentary' }], native: { provider: 'openai', profileId: 'a', model: p.model, prefixHash: prefixHash(p.model, p.system, p.tools, [first]), items: nativeItems } }
    const dir = tempDir(); const store = new SessionStore(dir)
    const sess = await store.create({ model: p.model, effort: 'medium', projectDir: null }); sess.messages = [first, answer]; await store.save(sess)
    const restored = (await new SessionStore(dir).get(sess.id))!
    expect(responseInput(params(restored.messages), 'a')).toEqual([{ role: 'user', content: 'Hello' }, ...nativeItems])
    expect(JSON.stringify(responseInput(params(restored.messages), 'b'))).not.toMatch(/opaque|"phase"/)
    expect(JSON.stringify(responseInput(params(restored.messages), 'a', 'replaced-key'))).not.toMatch(/opaque|"phase"/)
    expect(JSON.stringify(responseInput({ ...params(restored.messages), model: 'gpt-6.2-astra' }, 'a'))).not.toMatch(/opaque|"phase"/)
    expect(JSON.stringify(responseInput({ ...params(restored.messages), tools: [] }, 'a'))).not.toMatch(/opaque|"phase"/)
    const switched = [...restored.messages, { role: 'assistant', provider: 'anthropic', content: 'Claude replied' } as ApiMessage]
    expect(JSON.stringify(responseInput(params(switched), 'a'))).not.toMatch(/opaque|"phase"/)
    restored.messages[0]!.content = 'Changed'
    expect(JSON.stringify(responseInput(params(restored.messages), 'a'))).not.toMatch(/opaque|"phase"/)
  })
  it('streams text and tool arguments, restores MCP names, and records all native output', async () => {
    const name = 'mcp/server.tool'
    const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: functionName(name), arguments: '{"path":"a"}', status: 'completed' }
    const { client, create } = clientFor([
      { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Checking' },
      { type: 'response.output_item.added', output_index: 1, item: call },
      { type: 'response.function_call_arguments.delta', output_index: 1, delta: call.arguments },
      { type: 'response.completed', response: response([call]) }
    ])
    const p = params(); (p.tools![0]! as Anthropic.Beta.BetaTool).name = name
    const events: unknown[] = []
    const out = await openaiStreamer(client, 'p').stream(p, new AbortController().signal, e => events.push(e))
    expect(out.content).toMatchObject([{ type: 'tool_use', id: 'call_1', name, input: { path: 'a' } }])
    expect(out.native?.items).toEqual([call]); expect(out.normalizedUsage?.reasoning).toBe(40)
    expect(events).toContainEqual(expect.objectContaining({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking' } }))
    expect(create).toHaveBeenCalledOnce()
  })
  it('does not execute or retain incomplete function arguments', async () => {
    const { client } = clientFor([{ type: 'response.incomplete', response: response([{ type: 'function_call', call_id: 't', name: 'read_file', arguments: '{bad' }], 'incomplete') }])
    const out = await openaiStreamer(client, null).stream(params(), new AbortController().signal, () => {})
    expect(out.stop_reason).toBe('max_tokens'); expect(out.native).toBeUndefined()
  })
  it('rejects truncated transport and malformed complete tool JSON', async () => {
    const empty = clientFor([])
    await expect(openaiStreamer(empty.client, null).stream(params(), new AbortController().signal, () => {})).rejects.toThrow('terminal response')
    const malformed = clientFor([{ type: 'response.completed', response: response([{ type: 'function_call', call_id: 't', name: 'read_file', arguments: '{bad' }]) }])
    await expect(openaiStreamer(malformed.client, null).stream(params(), new AbortController().signal, () => {})).rejects.toThrow()
  })
  it('does not double count cached input, cache writes or reasoning output', () => {
    const u = openaiUsage(response([]))
    expect(u).toEqual({ input: 700, output: 100, cacheRead: 200, cacheWrite5m: 0, cacheWrite1h: 0, cacheWrite30m: 60, cacheWrite12h: 40, reasoning: 40 })
    expect(estimateCost('gpt-6.2-sol', u)).toBeCloseTo((700 * 2 + 200 * .1 + 60 * 2.5 + 40 * 5 + 100 * 10) / 1e6)
    expect(estimateCost('unknown', u)).toBeNull()
    expect(modelEfforts('gpt-5.3-codex')).not.toContain('max')
  })
})

describe('profile compatibility and switching', () => {
  it('keeps legacy profiles as Claude and encrypts OpenAI keys with the same OS cipher', async () => {
    const dir = tempDir(); const store = new ProfileStore(dir, fakeCipher); await store.load()
    const claude = await store.add('Claude', 'sk-ant-existing-1234567890')
    const openai = await store.add('Codex', 'sk-proj-openai-1234567890', 'openai')
    const reload = new ProfileStore(dir, fakeCipher); await reload.load()
    expect(reload.provider(claude)).toBe('anthropic'); expect(reload.provider(openai)).toBe('openai')
    expect(reload.getKey(openai)).toBe('sk-proj-openai-1234567890')
    const previousRevision = reload.revision(openai)
    await reload.replaceKey(openai, 'sk-proj-replacement-1234567890')
    expect(reload.revision(openai)).not.toBe(previousRevision)
    await expect(reload.replaceKey(openai, 'sk-ant-wrong-provider-123456')).rejects.toThrow('OpenAI')
    expect(JSON.stringify(reload.list())).not.toContain('sk-proj-openai-1234567890')
  })
  it('atomically changes defaults and rejects explicitly incompatible choices', () => {
    expect(selectModel('openai', 'claude-opus-5-5', 'high')).toEqual({ model: 'gpt-6.2-sol', effort: 'medium' })
    expect(selectModel('anthropic', 'gpt-6.2-sol', 'medium')).toEqual({ model: 'claude-opus-5-5', effort: 'high' })
    expect(() => selectModel('openai', 'claude-opus-5-5', 'medium', true)).toThrow('profile')
    expect(() => selectModel('openai', 'gpt-5.3-codex', 'max', true, true)).toThrow('effort')
  })
  it('migrates subagent defaults without enabling either cross-provider direction', async () => {
    const dir = tempDir(); writeFileSync(join(dir, 'settings.json'), JSON.stringify({ subagents: { allowedModels: ['claude-haiku-5-5'], defaultModel: 'claude-haiku-5-5' } }))
    const settings = new SettingsStore(dir, fakeCipher); await settings.load()
    const s = settings.get().subagents
    expect(s.allowedModels).toEqual(['claude-haiku-5-5'])
    expect(s.crossProvider?.anthropic.enabled).toBe(false); expect(s.crossProvider?.openai.enabled).toBe(false)
    expect(s.openai?.defaultModel).toBe('gpt-6.2-sol')
  })
  it('strips OpenAI metadata and reasoning when going back to Claude', async () => {
    let sent: unknown
    const client = { beta: { messages: { stream: (p: unknown) => {
      sent = p
      return { async *[Symbol.asyncIterator]() {}, finalMessage: async () => ({}) }
    } } } } as unknown as Anthropic
    const p = params([{ role: 'assistant', provider: 'openai', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: 'Done', phase: 'final_answer' }] }]); p.model = 'claude-opus-5-5'
    await sdkStreamer(client).stream(p, new AbortController().signal, () => {})
    expect(sent).toMatchObject({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Done' }] }] })
    expect(JSON.stringify(sent)).not.toMatch(/private|phase|native|provider/)
  })
  it('distinguishes quota errors and aborts', () => {
    const err = new OpenAI.RateLimitError(429, { code: 'insufficient_quota' }, 'quota', new Headers())
    expect(describeApiError(err)).toMatch(/credits.*exhausted/)
    expect(isAbort(new OpenAI.APIUserAbortError(), new AbortController().signal)).toBe(true)
  })
})
