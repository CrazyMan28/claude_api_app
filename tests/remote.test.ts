import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import WebSocket from 'ws'
import { DeviceStore } from '../src/main/remote/devices'
import { RemoteController } from '../src/main/remote/controller'
import { remoteMethods, type Handlers } from '../src/main/remote/methods'
import { findTailscaleAddress, isTailnetAddress } from '../src/main/remote/tailscale'
import { tempDir } from './helpers'

const loopback = (a: string | undefined): boolean => a === '127.0.0.1' || a === '::ffff:127.0.0.1'

let controller: RemoteController | null = null
afterEach(async () => {
  await controller?.dispose()
  controller = null
})

async function setup(opts: { allowPeer?: (a: string | undefined) => boolean } = {}) {
  const dir = tempDir()
  const devices = new DeviceStore(dir)
  await devices.load()
  const calls: unknown[][] = []
  const handlers: Handlers = {
    'settings:get': () => ({ hasApiKey: true, keyHint: 'sk-ant-api…1234' }),
    'sessions:list': () => [{ id: 's1' }],
    'sessions:create': (o: unknown) => (calls.push(['create', o]), { id: 'new' }),
    'git:status': (d: string) => (calls.push(['git', d]), { isRepo: true }),
    'apikey:set': () => 'should never run'
  }
  const c: RemoteController = new RemoteController({
    devices,
    methods: remoteMethods(handlers, async () => ['/known/project'], (id): Promise<void> => c.revoke(id)),
    settings: () => ({ enabled: true, port: 0 }),
    onChange: () => {},
    findAddress: () => '127.0.0.1',
    dnsName: async () => 'my-pc.tail-1234.ts.net',
    allowPeer: opts.allowPeer ?? loopback
  })
  controller = c
  await c.refresh()
  const base = `http://127.0.0.1:${c.status().port}`
  const post = async (path: string, body: unknown, token?: string) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })
    return { status: r.status, json: (await r.json().catch(() => null)) as Record<string, unknown> | null }
  }
  const pair = async (): Promise<string> => {
    const offer = await c.startPairing()
    const code = new URL(offer.link.replace('forge://', 'http://x/')).searchParams.get('c')!
    const r = await post('/pair', { code, deviceName: 'Pixel' })
    expect(r.status).toBe(200)
    return String(r.json!.token)
  }
  return { c, dir, base, post, pair, calls, devices }
}

function openSocket(base: string): Promise<{ ws: WebSocket; messages: unknown[]; closed: Promise<number> }> {
  const ws = new WebSocket(base.replace('http', 'ws') + '/events')
  const messages: unknown[] = []
  ws.on('message', (d) => messages.push(JSON.parse(d.toString())))
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, messages, closed }))
    ws.once('error', reject)
  })
}

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 20))
}

describe('tailscale detection', () => {
  it('recognises tailnet addresses only', () => {
    expect(isTailnetAddress('100.101.102.103')).toBe(true)
    expect(isTailnetAddress('::ffff:100.64.0.1')).toBe(true)
    expect(isTailnetAddress('100.127.255.255')).toBe(true)
    expect(isTailnetAddress('fd7a:115c:a1e0::1')).toBe(true)
    expect(isTailnetAddress('100.128.0.1')).toBe(false)
    expect(isTailnetAddress('100.63.0.1')).toBe(false)
    expect(isTailnetAddress('192.168.1.10')).toBe(false)
    expect(isTailnetAddress('127.0.0.1')).toBe(false)
    expect(isTailnetAddress(undefined)).toBe(false)
  })
  it('picks the Tailscale interface address', () => {
    const iface = (address: string, family: 'IPv4' | 'IPv6', internal = false) => ({ address, family, internal, netmask: '', mac: '', cidr: null }) as never
    expect(findTailscaleAddress({ lo: [iface('127.0.0.1', 'IPv4', true)], eth0: [iface('192.168.1.5', 'IPv4')] })).toBeNull()
    expect(findTailscaleAddress({ eth0: [iface('192.168.1.5', 'IPv4')], Tailscale: [iface('fd7a:115c:a1e0::5', 'IPv6'), iface('100.88.1.2', 'IPv4')] })).toBe('100.88.1.2')
    expect(findTailscaleAddress({ tailscale0: [iface('fd7a:115c:a1e0::5', 'IPv6')] })).toBe('fd7a:115c:a1e0::5')
  })
})

describe('remote server', () => {
  it('pairs with a single-use code and stores only a token hash', async () => {
    const { c, dir, post, pair } = await setup()
    const offer = await c.startPairing()
    expect(offer.link).toMatch(/^forge:\/\/pair\?h=127\.0\.0\.1&p=\d+&c=[\w-]{32}&n=my-pc/)
    expect(offer.qr).toMatch(/^data:image\/svg\+xml;base64,/)
    const code = new URL(offer.link.replace('forge://', 'http://x/')).searchParams.get('c')!
    const ok = await post('/pair', { code, deviceName: 'Pixel 9' })
    expect(ok.status).toBe(200)
    const token = String(ok.json!.token)
    expect(token.length).toBeGreaterThan(30)
    expect((await post('/pair', { code, deviceName: 'Attacker' })).status).toBe(403)
    const stored = readFileSync(join(dir, 'remote-devices.json'), 'utf8')
    expect(stored).not.toContain(token)
    expect(stored).toContain('Pixel 9')
    expect(c.status().devices.map((d) => d.name)).toEqual(['Pixel 9'])
    expect(await pair()).not.toBe(token)
  })

  it('rejects wrong codes and rate-limits guessing', async () => {
    const { c, post } = await setup()
    await c.startPairing()
    for (let i = 0; i < 8; i++) expect((await post('/pair', { code: 'x'.repeat(32) })).status).toBe(403)
    expect((await post('/pair', { code: 'x'.repeat(32) })).status).toBe(429)
  })

  it('requires a valid token for RPC and only exposes allowlisted methods', async () => {
    const { post, pair, calls } = await setup()
    expect((await post('/rpc', { method: 'sessions:list' })).status).toBe(401)
    expect((await post('/rpc', { method: 'sessions:list' }, 'not-a-real-token-but-long-enough')).status).toBe(401)
    const token = await pair()
    const list = await post('/rpc', { method: 'sessions:list', args: [] }, token)
    expect(list.json).toEqual({ ok: true, result: [{ id: 's1' }] })
    expect((await post('/rpc', { method: 'apikey:set', args: ['sk-ant-x'] }, token)).status).toBe(403)
    expect((await post('/rpc', { method: 'settings:update', args: [{}] }, token)).status).toBe(403)
    expect((await post('/rpc', { method: 'toString', args: [] }, token)).status).toBe(403)
    expect((await post('/rpc', { method: 'sessions:get', args: [42] }, token)).status).toBe(400)
    const s = await post('/rpc', { method: 'settings:get', args: [] }, token)
    expect((s.json!.result as { keyHint: unknown }).keyHint).toBeNull()
    // only folders already used on the PC
    const bad = await post('/rpc', { method: 'git:status', args: ['C:\\Users\\me\\.ssh'] }, token)
    expect(bad.json!.ok).toBe(false)
    const badCreate = await post('/rpc', { method: 'sessions:create', args: [{ projectDir: '/etc' }] }, token)
    expect(badCreate.json!.ok).toBe(false)
    expect((await post('/rpc', { method: 'git:status', args: ['/known/project'] }, token)).json!.ok).toBe(true)
    expect(calls).toEqual([['git', '/known/project']])
  })

  it('streams events to authenticated sockets and drops revoked devices', async () => {
    const { c, base, post, pair } = await setup()
    const token = await pair()
    const sock = await openSocket(base)
    sock.ws.send(JSON.stringify({ token }))
    await until(() => sock.messages.length > 0)
    expect(sock.messages[0]).toEqual({ type: 'ready' })
    expect(c.status().devices[0]!.online).toBe(true)
    c.broadcast({ type: 'agent', sessionId: 's1', ev: { type: 'run_start' } })
    await until(() => sock.messages.length > 1)
    expect(sock.messages[1]).toEqual({ type: 'agent', sessionId: 's1', ev: { type: 'run_start' } })

    const unauth = await openSocket(base)
    unauth.ws.send(JSON.stringify({ token: 'wrong-token-wrong-token-wrong' }))
    expect(await unauth.closed).toBe(4401)

    await c.revoke(c.status().devices[0]!.id)
    expect(await sock.closed).toBe(4403)
    expect((await post('/rpc', { method: 'sessions:list' }, token)).status).toBe(401)
  })

  it('lets a phone unpair itself', async () => {
    const { c, post, pair } = await setup()
    const token = await pair()
    expect((await post('/rpc', { method: 'device:unpair', args: [] }, token)).json!.ok).toBe(true)
    expect(c.status().devices).toEqual([])
    expect((await post('/rpc', { method: 'sessions:list' }, token)).status).toBe(401)
  })

  it('delivers background notifications over an authenticated long-poll, and cuts off revoked phones', async () => {
    const { c, base, pair } = await setup()
    const token = await pair()
    const get = (path: string, t?: string) => fetch(base + path, { headers: t ? { Authorization: `Bearer ${t}` } : {} })
    expect((await get('/notify?since=0&wait=0')).status).toBe(401)
    expect((await get('/notify?since=0&wait=0', 'not-a-real-token-but-long-enough')).status).toBe(401)
    // a question asked while the phone is away is still delivered when it polls again
    c.notify({ kind: 'question', sessionId: 's1', refId: 'q1', title: 'Forge — Input required', body: 'Claude has 3 questions about your task.' })
    const first = (await (await get('/notify?since=0&wait=0', token)).json()) as { seq: number; items: { kind: string; refId: string; seq: number }[] }
    expect(first.items.map((i) => [i.kind, i.refId])).toEqual([['question', 'q1']])
    expect(c.status().devices[0]!.notificationsActive).toBe(true)
    // long-poll: held open until something new arrives
    const pending = get(`/notify?since=${first.seq}&wait=10`, token).then((r) => r.json() as Promise<{ items: { kind: string }[] }>)
    await new Promise((r) => setTimeout(r, 100))
    c.notify({ kind: 'question_resolved', sessionId: 's1', refId: 'q1', title: 'Forge', body: 'answered' })
    expect((await pending).items.map((i) => i.kind)).toEqual(['question_resolved'])
    // revoking ends an open poll with 401 immediately
    const held = get(`/notify?since=${first.seq + 1}&wait=20`, token)
    await new Promise((r) => setTimeout(r, 100))
    const started = Date.now()
    await c.revoke(c.status().devices[0]!.id)
    expect((await held).status).toBe(401)
    expect(Date.now() - started).toBeLessThan(5000)
  })

  it('allows answering questions and viewing subagents from the phone, but never profile/MCP/plugin management', async () => {
    const dir = tempDir()
    const devices = new DeviceStore(dir)
    await devices.load()
    const calls: unknown[][] = []
    const handlers: Handlers = {
      'settings:get': () => ({ hasApiKey: true, keyHint: 'sk-ant-api…1234', profiles: [{ id: 'p1', name: 'Work', keyHint: 'sk-ant-api…9999' }] }),
      'agent:answerQuestion': (...a: unknown[]) => (calls.push(['answer', ...a]), { status: 'answered' }),
      'subagents:list': (sid: string) => (calls.push(['subs', sid]), []),
      'subagents:get': () => null,
      'plugins:commands': (d: unknown) => (calls.push(['cmds', d]), []),
      'profiles:add': () => 'never',
      'mcp:save': () => 'never'
    }
    const c: RemoteController = new RemoteController({
      devices,
      methods: remoteMethods(handlers, async () => ['/known/project'], (id): Promise<void> => c.revoke(id)),
      settings: () => ({ enabled: true, port: 0 }),
      onChange: () => {},
      findAddress: () => '127.0.0.1',
      dnsName: async () => null,
      allowPeer: loopback
    })
    controller = c
    await c.refresh()
    const base = `http://127.0.0.1:${c.status().port}`
    const offer = await c.startPairing()
    const code = new URL(offer.link.replace('forge://', 'http://x/')).searchParams.get('c')!
    const token = String(((await (await fetch(base + '/pair', { method: 'POST', body: JSON.stringify({ code }) })).json()) as { token: string }).token)
    const rpc = async (method: string, args: unknown[]) => {
      const r = await fetch(base + '/rpc', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ method, args }) })
      return { status: r.status, json: (await r.json()) as { ok?: boolean; result?: unknown; error?: string } }
    }
    const answers = [{ id: 'q1', selected: ['PostgreSQL'] }]
    expect((await rpc('agent:answerQuestion', ['qid', answers])).json.ok).toBe(true)
    expect(calls[0]).toEqual(['answer', 'qid', answers, 'phone'])
    expect((await rpc('agent:answerQuestion', ['qid', [{ id: 'q1', selected: 'not-an-array' }]])).status).toBe(400)
    expect((await rpc('agent:answerQuestion', ['qid', [{ id: 'q1', selected: [], evil: true }]])).status).toBe(400)
    expect((await rpc('subagents:list', ['s1'])).json.ok).toBe(true)
    expect((await rpc('plugins:commands', ['/etc'])).json.ok).toBe(false) // unknown folder
    expect((await rpc('plugins:commands', ['/known/project'])).json.ok).toBe(true)
    const st = (await rpc('settings:get', [])).json.result as { keyHint: unknown; profiles: { keyHint: unknown; name: string }[] }
    expect(st.keyHint).toBeNull()
    expect(st.profiles).toEqual([{ id: 'p1', name: 'Work', keyHint: null }])
    for (const m of ['profiles:add', 'profiles:delete', 'profiles:test', 'mcp:save', 'mcp:signIn', 'plugins:install', 'plugins:approveHooks', 'settings:update', 'apikey:set', 'subagents:discard', 'remote:revoke']) {
      expect((await rpc(m, [])).status).toBe(403)
    }
  })

  it('lets the phone view and stop background jobs (validated), but never change their runtime limits', async () => {
    const dir = tempDir()
    const devices = new DeviceStore(dir)
    await devices.load()
    const calls: unknown[][] = []
    const handlers: Handlers = {
      'jobs:list': (sid: string) => (calls.push(['list', sid]), [{ id: 'job-0123abcd', status: 'running' }]),
      'jobs:output': (jid: string, off?: number) => (calls.push(['output', jid, off]), { text: 'hello', nextOffset: 5 }),
      'jobs:kill': (jid: string) => (calls.push(['kill', jid]), { id: jid, status: 'cancelled' }),
      'jobs:extend': () => 'never'
    }
    const c: RemoteController = new RemoteController({
      devices,
      methods: remoteMethods(handlers, async () => [], (id): Promise<void> => c.revoke(id)),
      settings: () => ({ enabled: true, port: 0 }),
      onChange: () => {},
      findAddress: () => '127.0.0.1',
      dnsName: async () => null,
      allowPeer: loopback
    })
    controller = c
    await c.refresh()
    const base = `http://127.0.0.1:${c.status().port}`
    const offer = await c.startPairing()
    const code = new URL(offer.link.replace('forge://', 'http://x/')).searchParams.get('c')!
    const token = String(((await (await fetch(base + '/pair', { method: 'POST', body: JSON.stringify({ code }) })).json()) as { token: string }).token)
    const rpc = async (method: string, args: unknown[], t = token) => {
      const r = await fetch(base + '/rpc', { method: 'POST', headers: { Authorization: `Bearer ${t}` }, body: JSON.stringify({ method, args }) })
      return { status: r.status, json: (await r.json().catch(() => ({}))) as { ok?: boolean; result?: unknown } }
    }
    expect((await rpc('jobs:list', ['11111111-2222-4333-8444-555555555555'])).json.ok).toBe(true)
    expect((await rpc('jobs:output', ['job-0123abcd', 0])).json.result).toEqual({ text: 'hello', nextOffset: 5 })
    expect((await rpc('jobs:kill', ['job-0123abcd'])).json.ok).toBe(true)
    expect(calls).toEqual([['list', '11111111-2222-4333-8444-555555555555'], ['output', 'job-0123abcd', 0], ['kill', 'job-0123abcd']])
    // malformed ids never reach the handlers
    expect((await rpc('jobs:kill', ['../../etc'])).status).toBe(400)
    expect((await rpc('jobs:output', ['job-0123abcd', -1])).status).toBe(400)
    // runtime limits are a PC-only setting
    expect((await rpc('jobs:extend', ['job-0123abcd', 99999])).status).toBe(403)
    // and nothing works without a valid device token
    expect((await rpc('jobs:list', ['s1'], 'x'.repeat(40))).status).toBe(401)
    expect(calls).toHaveLength(3)
  })

  it('queues approval notifications and their withdrawal for the phone service', async () => {
    const { c, base, pair } = await setup()
    const token = await pair()
    c.notify({ kind: 'approval', sessionId: 's1', refId: 'r1', title: 'Forge — Approval needed', body: 'Run npm test (subagent "tests")' })
    c.notify({ kind: 'approval_resolved', sessionId: 's1', refId: 'r1', title: 'Forge', body: 'Approval handled' })
    const r = (await (await fetch(base + '/notify?since=0&wait=0', { headers: { Authorization: `Bearer ${token}` } })).json()) as { items: { kind: string; refId: string; body: string }[] }
    expect(r.items.map((i) => [i.kind, i.refId])).toEqual([
      ['approval', 'r1'],
      ['approval_resolved', 'r1']
    ])
    expect(JSON.stringify(r.items)).not.toMatch(/sk-ant/)
  })

  it('refuses peers outside the tailnet', async () => {
    const { base } = await setup({ allowPeer: isTailnetAddress })
    await expect(fetch(base + '/ping')).rejects.toThrow()
  })

  it('does not listen when disabled or when Tailscale is missing', async () => {
    const devices = new DeviceStore(tempDir())
    await devices.load()
    let enabled = false
    let addr: string | null = null
    const c = new RemoteController({ devices, methods: {}, settings: () => ({ enabled, port: 0 }), onChange: () => {}, findAddress: () => addr, dnsName: async () => null })
    controller = c
    await c.refresh()
    expect(c.status().listening).toBe(false)
    enabled = true
    await c.refresh()
    expect(c.status()).toMatchObject({ listening: false, error: expect.stringMatching(/Tailscale is not running/) })
    await expect(c.startPairing()).rejects.toThrow(/Tailscale/)
    addr = '127.0.0.1'
    await c.refresh()
    expect(c.status().listening).toBe(true)
  })
})
