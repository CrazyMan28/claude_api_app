import { describe, expect, it } from 'vitest'
import { Agent } from '../src/main/agent/agent'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { defaultRoute } from '../src/shared/delegation'
import { modelProvider } from '../src/shared/models'
import { fakeCipher, tempDir, RoutedStreamer, message, subagentIdOf, waitFor } from './helpers'
import type { CallerContext } from '../src/main/agent/subagents'

async function setup(handler?: ConstructorParameters<typeof RoutedStreamer>[0]) {
  const dir = tempDir(); const project = tempDir()
  const settings = new SettingsStore(dir, fakeCipher); await settings.load()
  const claude = await settings.profiles.add('Claude', 'sk-ant-test-123456789012')
  const openai = await settings.profiles.add('Codex', 'sk-proj-test-123456789012', 'openai')
  const sessions = new SessionStore(dir); const ledger = new Ledger(dir); await ledger.load()
  const store = new SubagentStore(dir)
  const session = await sessions.create({ projectDir: project, model: 'claude-opus-5-5', effort: 'medium', profileId: claude })
  const calls: { profile: string | null; model: string; tools: string[] }[] = []
  const agent = new Agent({ settings, sessions, ledger, subagentStore: store, emit: () => {},
    streamer: profile => new RoutedStreamer((p, signal, n) => {
      calls.push({ profile, model: p.model, tools: (p.tools ?? []).flatMap(t => 'name' in t ? [t.name] : []) })
      if (handler) return handler(p, signal, n)
      const content = p.messages.at(-1)?.content
      const hasResult = Array.isArray(content) && content.some(b => b.type === 'tool_result')
      if (!subagentIdOf(p) && !hasResult) return message([{ type: 'tool_use', id: 'delegate', name: 'task', input: { description: 'Cross-provider worker', prompt: 'Read the project', provider: modelProvider(p.model) === 'openai' ? 'anthropic' : 'openai', mode: 'wait' } }], 'tool_use', { model: p.model })
      return message([{ type: 'text', text: 'Done' }], 'end_turn', { model: p.model })
    })
  })
  const caller: CallerContext = { sessionId: session.id, agent: { id: null, key: `main:${session.id}`, label: 'main', isMain: true, depth: 0 }, toolUseId: null, workDir: project, mainProjectDir: project, model: session.model, profileId: claude }
  const enable = async (source: 'anthropic' | 'openai') => settings.update({ subagents: { ...settings.get().subagents, crossProvider: { ...settings.get().subagents.crossProvider!, [source]: { ...defaultRoute(source), enabled: true, profileId: source === 'anthropic' ? openai : claude } } } })
  return { settings, sessions, session, agent, caller, claude, openai, calls, enable, ledger, store }
}

describe('mixed-provider delegation', () => {
  for (const source of ['anthropic', 'openai'] as const) it(`${source} delegates through its configured route and charges the child profile`, async () => {
    const t = await setup(); await t.enable(source)
    if (source === 'openai') { t.session.model = 'gpt-6.2-sol'; t.session.profileId = t.openai; await t.sessions.save(t.session) }
    await t.agent.send(t.session.id, 'Delegate this work')
    const children = await t.agent.subagents.list(t.session.id)
    expect(children).toHaveLength(1); expect(children[0]?.status).toBe('completed')
    const childProfile = source === 'anthropic' ? t.openai : t.claude
    expect(children[0]?.profileId).toBe(childProfile)
    const child = t.calls.find(c => c.profile === childProfile)!
    expect(child.tools).toEqual(expect.arrayContaining(['read_file', 'write_file', 'run_command', 'git_status', 'command_status']))
    expect(child.tools).not.toContain('ask_user_question')
    const usage = t.ledger.sessionUsage(t.session.id)
    expect(usage.byProfile.map(p => p.profileId)).toContain(childProfile)
    t.agent.shutdown()
  })
  it('enforces directional toggles, model allowlists and target-profile validity', async () => {
    const t = await setup()
    expect(await t.agent.subagents.resolveModel('gpt-6.2-sol', undefined, t.caller, t.settings.get().subagents)).toHaveProperty('error')
    await t.enable('anthropic')
    const s = t.settings.get().subagents
    expect(await t.agent.subagents.resolveModel(undefined, undefined, t.caller, s, 'openai')).toMatchObject({ model: 'gpt-6.2-sol', profileId: t.openai })
    expect(await t.agent.subagents.resolveModel('gpt-6.2-astra', undefined, t.caller, s)).toHaveProperty('error')
    expect(await t.agent.subagents.resolveModel('claude-sonnet-5-5', undefined, { ...t.caller, model: 'gpt-6.2-sol', profileId: t.openai }, s)).toHaveProperty('error')
    await t.settings.profiles.delete(t.openai)
    expect(await t.agent.subagents.resolveModel('gpt-6.2-sol', undefined, t.caller, s)).toHaveProperty('error')
    t.agent.shutdown()
  })
  it('honors custom-agent model pins and explicit model overrides', async () => {
    const t = await setup()
    const caller = { ...t.caller, model: 'gpt-6.2-sol', profileId: t.openai }
    const custom = { name: 'review', description: '', tools: null, model: 'sonnet', prompt: '', source: '' }
    expect(await t.agent.subagents.resolveModel(undefined, custom, caller, t.settings.get().subagents)).toHaveProperty('error')
    expect(await t.agent.subagents.resolveModel('gpt-6.2-sol', custom, caller, t.settings.get().subagents)).toMatchObject({ model: 'gpt-6.2-sol', profileId: t.openai })
    t.agent.shutdown()
  })
  it('keeps parent tool restrictions and rejects launches after shared spending is exhausted', async () => {
    const t = await setup(); await t.enable('anthropic')
    const result = await t.agent.subagents.spawn({ ...t.caller, allowedTools: ['read_file'] }, { description: 'restricted', prompt: 'read', model: 'gpt-6.2-sol', mode: 'wait', strategy: 'shared' }, new AbortController().signal)
    expect(result.isError).toBeFalsy()
    expect(t.calls[0]?.tools).toEqual(['read_file'])
    await t.settings.update({ limitPerSession: .000001 })
    const denied = await t.agent.subagents.spawn(t.caller, { description: 'blocked', prompt: 'read', model: 'gpt-6.2-sol', mode: 'wait', strategy: 'shared' }, new AbortController().signal)
    expect(denied.isError).toBe(true); expect(denied.content).toMatch(/spending limit/)
    t.agent.shutdown()
  })
  it('rechecks a disabled route after a queued child acquires its slot', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const t = await setup(async p => { await gate; return message([{ type: 'text', text: 'Done' }], 'end_turn', { model: p.model }) })
    try {
      await t.enable('anthropic')
      await t.settings.update({ subagents: { ...t.settings.get().subagents, maxConcurrent: 1 } })
      const args = { description: 'queued', prompt: 'read', model: 'gpt-6.2-sol', mode: 'background' as const, strategy: 'shared' as const }
      await t.agent.subagents.spawn(t.caller, args, new AbortController().signal)
      await waitFor(() => t.calls.length === 1)
      await t.agent.subagents.spawn(t.caller, args, new AbortController().signal)
      await waitFor(() => t.agent.subagents.activeCount().queued === 1)
      const settings = t.settings.get().subagents
      await t.settings.update({ subagents: { ...settings, crossProvider: { ...settings.crossProvider!, anthropic: { ...settings.crossProvider!.anthropic, enabled: false } } } })
      release()
      await waitFor(async () => (await t.store.listForSession(t.session.id)).some(r => r.status === 'failed'))
      expect(t.calls.filter(c => c.profile === t.openai)).toHaveLength(1)
      expect((await t.store.listForSession(t.session.id)).find(r => r.status === 'failed')?.error).toMatch(/settings changed/)
    } finally { release(); t.agent.shutdown() }
  })
  it('keeps retry permissions and refuses a changed cross-provider billing profile', async () => {
    let fail = true
    const t = await setup(p => {
      if (fail) throw new Error('test failure')
      return message([{ type: 'text', text: 'Done' }], 'end_turn', { model: p.model })
    })
    try {
      await t.enable('anthropic')
      await t.agent.subagents.spawn({ ...t.caller, allowedTools: ['read_file'] }, { description: 'retry', prompt: 'read', model: 'gpt-6.2-sol', mode: 'wait', strategy: 'shared' }, new AbortController().signal)
      const [failed] = await t.store.listForSession(t.session.id)
      const other = await t.settings.profiles.add('Other Codex', 'sk-proj-other-123456789012', 'openai')
      const settings = t.settings.get().subagents
      await t.settings.update({ subagents: { ...settings, crossProvider: { ...settings.crossProvider!, anthropic: { ...settings.crossProvider!.anthropic, profileId: other } } } })
      await expect(t.agent.subagents.uiRetry(failed!.id)).rejects.toThrow(/billing profile/)
      await t.enable('anthropic'); fail = false
      const result = await t.agent.subagents.toolApi(t.caller).retry(failed!.id, 'wait', new AbortController().signal)
      expect(result.isError).toBeFalsy()
      expect(t.calls.at(-1)?.tools).toEqual(['read_file'])
      expect(t.calls.at(-1)?.profile).toBe(t.openai)
    } finally { t.agent.shutdown() }
  })
  it('applies the reverse route and inherited tool limits to a nested delegation', async () => {
    const t = await setup(p => {
      const content = p.messages.at(-1)?.content
      if (Array.isArray(content) && content.some(b => b.type === 'text' && b.text === 'OUTER')) {
        return message([{ type: 'tool_use', id: 'nested', name: 'task', input: { description: 'inner', prompt: 'INNER', provider: 'anthropic', mode: 'wait', strategy: 'shared' } }], 'tool_use', { model: p.model })
      }
      return message([{ type: 'text', text: 'Done' }], 'end_turn', { model: p.model })
    })
    try {
      await t.enable('anthropic'); await t.enable('openai')
      const result = await t.agent.subagents.spawn({ ...t.caller, allowedTools: ['task', 'read_file'] }, { description: 'outer', prompt: 'OUTER', provider: 'openai', mode: 'wait', strategy: 'shared' }, new AbortController().signal)
      expect(result.isError).toBeFalsy()
      const children = await t.store.listForSession(t.session.id)
      expect(children).toHaveLength(2)
      expect(children.every(c => c.status === 'completed')).toBe(true)
      expect(children.find(c => c.depth === 2)?.profileId).toBe(t.claude)
      expect(t.calls.every(c => c.tools.every(tool => ['task', 'read_file'].includes(tool)))).toBe(true)
    } finally { t.agent.shutdown() }
  })

})
