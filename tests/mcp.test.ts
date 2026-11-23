import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { McpStore } from '../src/main/mcp/store'
import { McpManager } from '../src/main/mcp/manager'
import { LoopbackReceiver } from '../src/main/mcp/oauth'
import { approvalPolicy, executeTool, type ToolContext } from '../src/main/agent/tools'
import type { McpServerInput } from '../src/shared/types'
import { fakeCipher, tempDir, waitFor } from './helpers'
import { browserApprove, startMockGateway, type MockGateway } from './fixtures/mockGateway'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c().catch(() => undefined)
})

async function setup(gw: MockGateway, opts: { openExternal?: (url: string) => Promise<void>; reconnectBaseMs?: number } = {}) {
  const dir = tempDir('forge-mcp-')
  const store = new McpStore(dir, fakeCipher)
  await store.load()
  const opened: string[] = []
  const mgr = new McpManager(store, {
    onChange: () => {},
    reconnectBaseMs: opts.reconnectBaseMs,
    openExternal: opts.openExternal ?? (async (url) => {
      opened.push(url)
      await browserApprove(url)
    })
  })
  cleanup.push(() => mgr.disposeAll(), () => gw.close())
  return { dir, store, mgr, opened }
}

const input = (url: string, extra: Partial<McpServerInput> = {}): McpServerInput => ({ name: 'Gateway', transport: 'http', url, oauth: false, enabledByDefault: true, trustReadOnlyHints: false, ...extra })

function ctx(approve: boolean | ((summary: string) => boolean) = true, signal = new AbortController().signal): ToolContext & { asked: string[] } {
  const asked: string[] = []
  return {
    asked,
    projectDir: tempDir(),
    signal,
    toolUseId: 't',
    agent: { id: null, key: 'main:x', label: 'main', isMain: true, depth: 0 },
    requestApproval: async (a) => {
      asked.push(a.summary)
      return typeof approve === 'function' ? approve(a.summary) : approve
    }
  }
}

describe('MCP over Streamable HTTP', () => {
  it('initializes, discovers tools, namespaces them and executes calls', async () => {
    const gw = await startMockGateway()
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url, { name: 'My Server' }))
    await mgr.connect(s.id)
    const view = mgr.view(s.id)
    expect(view.status.state).toBe('connected')
    expect(view.status.serverInfo).toEqual({ name: 'mock-gateway', version: '0.47.1' })
    expect(view.status.toolCount).toBe(4)
    const tools = mgr.toolsFor('/proj')
    const names = tools.map((t) => t.name)
    expect(names).toContain('mcp__My_Server__list_products')
    expect(names.every((n) => /^[A-Za-z0-9_-]{1,64}$/.test(n))).toBe(true)
    const list = tools.find((t) => t.name.endsWith('list_products'))!
    expect(list.kind).toBe('mcp')
    expect(list.jsonSchema?.type).toBe('object')
    const c = ctx()
    const out = await executeTool(list, {}, c)
    expect(out.isError).toBeFalsy()
    expect(out.content).toContain('Helm')
    expect(c.asked).toEqual(['My Server → list_products'])
    const create = tools.find((t) => t.name.endsWith('create_ticket'))!
    const out2 = await executeTool(create, { title: 'Hi' }, ctx())
    expect(out2.content).toBe('created ticket "Hi"')
    expect(gw.calls.map((x) => x.tool)).toEqual(['list_products', 'create_ticket'])
  })

  it('reports server errors gracefully and recovers from a dropped connection', async () => {
    const gw = await startMockGateway()
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url))
    await mgr.connect(s.id)
    const create = mgr.toolsFor('/p').find((t) => t.name.endsWith('create_ticket'))!
    const bad = await executeTool(create, { title: 42 }, ctx())
    expect(bad.isError).toBe(true)
    await gw.close()
    const down = await executeTool(create, { title: 'x' }, ctx())
    expect(down.isError).toBe(true)
    expect(down.content).toMatch(/MCP tool error|Could not reach|not connected/)
  })

  it('reconnects automatically (with back-off) when the server comes back, but not after a deliberate disconnect', async () => {
    const gw = await startMockGateway()
    const port = Number(new URL(gw.base).port)
    const { store, mgr } = await setup(gw, { reconnectBaseMs: 100 })
    const s = await store.save(input(gw.url))
    await mgr.connect(s.id)
    const list = () => mgr.toolsFor('/p').find((t) => t.name.endsWith('list_products'))!
    const tool = list()
    await gw.close()
    const down = await executeTool(tool, {}, ctx())
    expect(down.isError).toBe(true)
    expect(mgr.view(s.id).status.state).not.toBe('connected')
    await waitFor(() => /reconnecting/.test(mgr.view(s.id).status.error ?? '') || mgr.view(s.id).status.state === 'error', 5000)
    // the server is back on the same address: Forge reconnects by itself
    const gw2 = await startMockGateway({ port })
    cleanup.push(() => gw2.close())
    await waitFor(() => mgr.view(s.id).status.state === 'connected' && !!mgr.toolsFor('/p').find((t) => t.name.endsWith('list_products')), 15_000)
    const again = await executeTool(list(), {}, ctx())
    expect(again.isError).toBeFalsy()
    expect(again.content).toContain('Helm')
    // a deliberate disconnect (disable / remove / sign out) never triggers a reconnect
    await mgr.disconnect(s.id)
    await new Promise((r) => setTimeout(r, 600))
    expect(mgr.isConnected(s.id)).toBe(false)
  })

  it('cancels an in-flight call when the agent is stopped, and when the server is disabled', async () => {
    const gw = await startMockGateway()
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url))
    await mgr.connect(s.id)
    const slow = mgr.toolsFor('/p').find((t) => t.name.endsWith('slow'))!
    const ac = new AbortController()
    const p = executeTool(slow, {}, ctx(true, ac.signal))
    await waitFor(() => gw.calls.some((c) => c.tool === 'slow'))
    ac.abort()
    const r = await p
    expect(r.isError).toBe(true)
    expect(r.meta?.status).toBe('interrupted')
    const p2 = executeTool(slow, {}, ctx())
    await waitFor(() => gw.calls.filter((c) => c.tool === 'slow').length === 2)
    await mgr.disconnect(s.id)
    expect((await p2).content).toMatch(/disabled or removed/)
  })

  it('preserves bounded screenshot images for both provider adapters', async () => {
    const gw = await startMockGateway()
    gw.addTool('screenshot', { data: 'AAAA', mimeType: 'image/png' })
    gw.addTool('unsupported_image', { data: 'AAAA', mimeType: 'image/svg+xml' })
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url))
    await mgr.connect(s.id)
    const out = await executeTool(mgr.toolsFor('/p').find(t => t.name.endsWith('__screenshot'))!, {}, ctx())
    expect(out.images).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }])
    const unsupported = await executeTool(mgr.toolsFor('/p').find(t => t.name.endsWith('__unsupported_image'))!, {}, ctx())
    expect(unsupported.images).toBeUndefined()
    expect(unsupported.content).toMatch(/unsupported format/)
  })

  it('picks up tools added at runtime (dynamic discovery)', async () => {
    const gw = await startMockGateway()
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url))
    await mgr.connect(s.id)
    gw.addTool('brand_new')
    await mgr.test(s.id)
    expect(mgr.toolsFor('/p').some((t) => t.name.endsWith('brand_new'))).toBe(true)
  })
})

describe('MCP approvals and per-project permissions', () => {
  it('never runs a remote tool the user denied; read-only mode blocks MCP tools', async () => {
    const gw = await startMockGateway()
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url))
    await mgr.connect(s.id)
    const create = mgr.toolsFor('/p').find((t) => t.name.endsWith('create_ticket'))!
    const r = await executeTool(create, { title: 'nope' }, ctx(false))
    expect(r.isError).toBe(true)
    expect(r.meta?.status).toBe('denied')
    expect(gw.calls).toHaveLength(0)
    expect(approvalPolicy('read-only', 'mcp')).toBe('deny')
    expect(approvalPolicy('auto-edits', 'mcp')).toBe('ask')
    expect(approvalPolicy('ask', 'mcp')).toBe('ask')
    expect(approvalPolicy('auto', 'mcp')).toBe('allow')
    // read-only hints only count when the user trusts the server
    expect(create.trustedReadOnly).toBe(false)
    expect(mgr.toolsFor('/p').find((t) => t.name.endsWith('list_products'))!.trustedReadOnly).toBe(false)
    await store.save({ ...input(gw.url), trustReadOnlyHints: true }, s.id)
    await mgr.test(s.id)
    const list = mgr.toolsFor('/p').find((t) => t.name.endsWith('list_products'))!
    expect(list.trustedReadOnly).toBe(true)
    expect(approvalPolicy('read-only', 'mcp', { trustedReadOnly: true })).toBe('allow')
    expect(mgr.toolsFor('/p').find((t) => t.name.endsWith('create_ticket'))!.trustedReadOnly).toBe(false)
  })

  it('exposes a server only to the projects it is enabled for', async () => {
    const gw = await startMockGateway()
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url, { enabledByDefault: false }))
    await mgr.connect(s.id)
    expect(mgr.toolsFor('/a')).toHaveLength(0)
    await store.setProjectServer('/a', s.id, true)
    expect(mgr.toolsFor('/a').length).toBe(4)
    expect(mgr.toolsFor('/b')).toHaveLength(0)
    expect(mgr.toolsFor(null)).toHaveLength(0)
    await store.save(input(gw.url, { enabledByDefault: true }), s.id)
    await mgr.connect(s.id)
    await store.setProjectServer('/b', s.id, false)
    expect(mgr.toolsFor('/b')).toHaveLength(0)
    expect(mgr.toolsFor('/c').length).toBe(4)
    await store.setEnabled(s.id, false)
    expect(mgr.toolsFor('/a')).toHaveLength(0)
  })
})

describe('MCP authentication', () => {
  it('sends a static bearer token / custom headers and fails clearly without them', async () => {
    const gw = await startMockGateway({ staticBearer: 'static-secret-123' })
    const { store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url))
    await expect(mgr.connect(s.id)).rejects.toThrow()
    expect(mgr.view(s.id).status.state).toBe('needs_auth')
    await store.save({ ...input(gw.url), bearerToken: 'static-secret-123' }, s.id)
    await mgr.connect(s.id)
    expect(mgr.view(s.id).status.state).toBe('connected')
  })

  it('completes OAuth 2.1 (discovery, DCR, PKCE S256, loopback + state) and refreshes expired tokens', async () => {
    const gw = await startMockGateway({ requireOAuth: true, accessTtlSeconds: 3600 })
    const { store, mgr, opened } = await setup(gw)
    const s = await store.save(input(gw.url, { oauth: true, oauthScopes: 'mcp:read mcp:write' }))
    // background connection never opens a browser by itself
    await expect(mgr.connect(s.id)).rejects.toThrow(/Sign-in required/)
    expect(opened).toHaveLength(0)
    expect(mgr.view(s.id).status.state).toBe('needs_auth')
    await mgr.signIn(s.id)
    expect(opened).toHaveLength(1)
    const auth = new URL(opened[0]!)
    expect(auth.searchParams.get('code_challenge_method')).toBe('S256')
    expect(auth.searchParams.get('state')).toBeTruthy()
    expect(auth.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(auth.searchParams.get('resource')).toBe(gw.url)
    expect(gw.registrations).toHaveLength(1)
    expect(gw.registrations[0]!.client_name).toBe('Forge')
    const v = mgr.view(s.id)
    expect(v.status.state).toBe('connected')
    expect(v.status.oauth?.signedIn).toBe(true)
    // expired access token: the SDK refreshes with the refresh token, no browser
    gw.expireAll()
    await mgr.disconnect(s.id)
    await mgr.connect(s.id)
    expect(mgr.view(s.id).status.state).toBe('connected')
    expect(gw.tokenRequests.map((t) => t.grant_type)).toEqual(['authorization_code', 'refresh_token'])
    expect(opened).toHaveLength(1)
    // sign out revokes at the server and forgets the tokens
    await mgr.signOut(s.id)
    expect(gw.revoked.length).toBeGreaterThan(0)
    expect(mgr.view(s.id).status.oauth?.signedIn).toBe(false)
  })

  it('K2 MCPGateway: needs BOTH the gateway token and the OAuth sign-in of the same user', async () => {
    const gw = await startMockGateway({ requireOAuth: true, gatewayToken: 'mgw_correct_token_123' })
    const { store, mgr } = await setup(gw)
    // the preset refuses to save without layer 1
    await expect(store.save(input(gw.url, { preset: 'k2-gateway', oauth: true }))).rejects.toThrow(/gateway token/)
    await expect(store.save(input(gw.url, { preset: 'k2-gateway', oauth: false, headers: { 'X-Gateway-Token': 'x' } }))).rejects.toThrow(/OAuth/)
    // wrong gateway token: OAuth succeeds, the MCP endpoint still refuses (403)
    const s = await store.save(input(gw.url, { preset: 'k2-gateway', oauth: true, headers: { 'X-Gateway-Token': 'mgw_wrong' } }))
    await mgr.signIn(s.id).catch(() => undefined)
    expect(mgr.view(s.id).status.state).toBe('error')
    expect(mgr.view(s.id).status.error).toMatch(/403|gateway token/i)
    // right token: both layers present on every request
    await store.save({ ...input(gw.url, { preset: 'k2-gateway', oauth: true }), headers: { 'X-Gateway-Token': 'mgw_correct_token_123' } }, s.id)
    await mgr.connect(s.id)
    expect(mgr.view(s.id).status.state).toBe('connected')
    const list = mgr.toolsFor('/p').find((t) => t.name.endsWith('list_products'))!
    await executeTool(list, {}, ctx())
    const h = gw.calls.at(-1)!.headers
    expect(h['x-gateway-token']).toBe('mgw_correct_token_123')
    expect(String(h.authorization)).toMatch(/^Bearer at_/)
    // OAuth alone is not enough
    await store.save({ ...input(gw.url, { oauth: true }), removeHeaders: ['X-Gateway-Token'] }, s.id)
    await mgr.test(s.id)
    expect(mgr.view(s.id).status.state).toBe('error')
  })

  it('keeps credentials out of the config file, the renderer view, errors and tool output', async () => {
    const gw = await startMockGateway({ requireOAuth: true, gatewayToken: 'mgw_super_secret_value' })
    const { dir, store, mgr } = await setup(gw)
    const s = await store.save(input(gw.url, { preset: 'k2-gateway', oauth: true, headers: { 'X-Gateway-Token': 'mgw_super_secret_value' } }))
    await mgr.signIn(s.id)
    const cfg = readFileSync(join(dir, 'mcp-servers.json'), 'utf8')
    expect(cfg).not.toContain('mgw_super_secret_value')
    expect(cfg).not.toContain('at_')
    expect(readFileSync(join(dir, 'mcp-secrets.bin'), 'utf8')).not.toContain('mgw_super_secret_value')
    const view = JSON.stringify(mgr.views())
    expect(view).not.toContain('mgw_super_secret_value')
    expect(view).not.toMatch(/at_[A-Za-z0-9_-]{10}/)
    expect(mgr.view(s.id).headerNames).toEqual(['X-Gateway-Token'])
    const leaky = mgr.toolsFor('/p').find((t) => t.name.endsWith('leaky'))!
    const out = await executeTool(leaky, {}, ctx())
    expect(out.content).not.toContain('mgw_super_secret_value')
    expect(out.content).not.toMatch(/Bearer at_/)
    expect(out.content).toContain('[redacted]')
  })

  it('stores stdio environment values encrypted, shows only their names, keeps saved values, and migrates old plaintext env', async () => {
    const dir = tempDir()
    // a config written by an earlier build: env values in plaintext
    writeFileSync(join(dir, 'mcp-servers.json'), JSON.stringify({ version: 1, projects: {}, servers: [{ id: '11111111-2222-4333-8444-555555555555', name: 'Old', transport: 'stdio', command: 'node', args: [], env: { GITHUB_TOKEN: 'ghp_oldPlaintextToken123' }, enabled: true, enabledByDefault: true, oauth: false, headerNames: [], hasBearer: false, stdioAuthorized: true, trustReadOnlyHints: false, preset: null, pluginId: null, createdAt: 1 }] }))
    const store = new McpStore(dir, fakeCipher)
    await store.load()
    expect(readFileSync(join(dir, 'mcp-servers.json'), 'utf8')).not.toContain('ghp_oldPlaintextToken123')
    expect(store.envOf('11111111-2222-4333-8444-555555555555')).toEqual({ GITHUB_TOKEN: 'ghp_oldPlaintextToken123' })
    expect(store.list()[0]!.envNames).toEqual(['GITHUB_TOKEN'])
    expect(JSON.stringify(store.list())).not.toContain('ghp_')

    const s = await store.save({ name: 'Local', transport: 'stdio', command: 'node', args: ['srv.js'], env: { API_TOKEN: 'tok_abc123secretvalue', MODE: 'production' }, oauth: false, enabledByDefault: true, trustReadOnlyHints: false })
    expect(readFileSync(join(dir, 'mcp-servers.json'), 'utf8')).not.toContain('tok_abc123secretvalue')
    expect(s.env).toBeUndefined()
    expect(s.envNames).toEqual(['API_TOKEN', 'MODE'])
    await store.setStdioAuthorized(s.id, true)
    // "NAME=" (empty) keeps the saved value, and the authorization (nothing changed)
    const kept = await store.save({ name: 'Local', transport: 'stdio', command: 'node', args: ['srv.js'], env: { API_TOKEN: '', MODE: '' }, oauth: false, enabledByDefault: true, trustReadOnlyHints: false }, s.id)
    expect(store.envOf(s.id)).toEqual({ API_TOKEN: 'tok_abc123secretvalue', MODE: 'production' })
    expect(kept.stdioAuthorized).toBe(true)
    // token-like values are redacted from output; plain words are not
    expect(store.allSecretValues()).toContain('tok_abc123secretvalue')
    expect(store.allSecretValues()).not.toContain('production')
    // a changed value withdraws the authorization; a removed line deletes the variable
    const changed = await store.save({ name: 'Local', transport: 'stdio', command: 'node', args: ['srv.js'], env: { API_TOKEN: 'tok_new987value' }, oauth: false, enabledByDefault: true, trustReadOnlyHints: false }, s.id)
    expect(changed.stdioAuthorized).toBe(false)
    expect(store.envOf(s.id)).toEqual({ API_TOKEN: 'tok_new987value' })
  })

  it('the loopback receiver only accepts the matching state', async () => {
    const r = new LoopbackReceiver()
    await r.listen()
    const done = r.wait(() => 'expected-state', 5000)
    const bad = await fetch(`${r.redirectUrl}?code=c1&state=attacker`)
    expect(bad.status).toBe(400)
    const other = await fetch(r.redirectUrl.replace('/callback', '/other'))
    expect(other.status).toBe(404)
    await fetch(`${r.redirectUrl}?code=real&state=expected-state`)
    await expect(done).resolves.toEqual({ code: 'real' })
  })

  it('refuses insecure or credential-bearing URLs and reserved headers', async () => {
    const store = new McpStore(tempDir(), fakeCipher)
    await store.load()
    await expect(store.save(input('http://example.com/mcp'))).rejects.toThrow(/https/)
    await expect(store.save(input('https://user:pw@example.com/mcp'))).rejects.toThrow(/credentials/)
    await expect(store.save(input('https://example.com/mcp', { headers: { Authorization: 'x' } }))).rejects.toThrow(/bearer token field or OAuth/)
    await expect(store.save(input('https://example.com/mcp', { headers: { 'X-A': 'a\r\nb' } }))).rejects.toThrow(/Invalid value/)
    const ok = await store.save(input('https://example.com/mcp'))
    expect(ok.url).toBe('https://example.com/mcp')
  })

  it('local stdio servers only run after the exact command is authorized', async () => {
    const dir = tempDir()
    const store = new McpStore(dir, fakeCipher)
    await store.load()
    const mgr = new McpManager(store, { onChange: () => {}, openExternal: async () => {} })
    const s = await store.save({ name: 'Local', transport: 'stdio', command: process.execPath, args: ['-e', 'setTimeout(()=>{},1)'], oauth: false, enabledByDefault: true, trustReadOnlyHints: false })
    expect(s.stdioAuthorized).toBe(false)
    expect(mgr.view(s.id).status.state).toBe('needs_authorization')
    await expect(mgr.connect(s.id)).rejects.toThrow(/not been authorized/)
    await store.setStdioAuthorized(s.id, true)
    // changing the command revokes the authorization
    const changed = await store.save({ name: 'Local', transport: 'stdio', command: process.execPath, args: ['-e', 'other()'], oauth: false, enabledByDefault: true, trustReadOnlyHints: false }, s.id)
    expect(changed.stdioAuthorized).toBe(false)
    await expect(store.save({ name: 'L', transport: 'stdio', command: 'x', env: { ANTHROPIC_API_KEY: 'k' }, oauth: false, enabledByDefault: true, trustReadOnlyHints: false })).rejects.toThrow(/environment variable/)
  })
})
