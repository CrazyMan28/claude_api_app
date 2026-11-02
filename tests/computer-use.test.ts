import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import { SettingsStore } from '../src/main/store/settings'
import { McpStore } from '../src/main/mcp/store'
import { computerUseToolAllowed } from '../src/main/mcp/manager'
import { ComputerUseEngine, freshEngineConfig, parseEngineConfig } from '../src/main/computerUse/engine'
import { ChromePairing } from '../src/main/computerUse/chrome'
import { clampPanel } from '../src/renderer/src/panelWidth'
import { fakeCipher, tempDir } from './helpers'

const cleanup: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c()
})

describe('settings: computer use and panel width', () => {
  it('defaults, sanitizes and persists', async () => {
    const dir = tempDir()
    const s = new SettingsStore(dir, fakeCipher)
    await s.load()
    expect(s.get().computerUse).toEqual({ enabled: false, autoStart: true })
    expect(s.get().panelWidth).toBe(400)
    await s.update({ computerUse: { enabled: true, autoStart: 'yes' as unknown as boolean }, panelWidth: 99999 })
    expect(s.get().computerUse).toEqual({ enabled: true, autoStart: true })
    expect(s.get().panelWidth).toBe(1400)
    await s.update({ panelWidth: 10 })
    expect(s.get().panelWidth).toBe(280)
    const again = new SettingsStore(dir, fakeCipher)
    await again.load()
    expect(again.get().computerUse.enabled).toBe(true)
    expect(again.get().panelWidth).toBe(280)
  })

  it('clamps the side panel so the chat keeps room', () => {
    expect(clampPanel(100, 1600)).toBe(280)
    expect(clampPanel(500, 1600)).toBe(500)
    expect(clampPanel(5000, 1600)).toBe(1600 - 272 - 360)
    expect(clampPanel(5000, 1000)).toBe(1000 - 230 - 360)
  })
})

describe('built-in Computer Use MCP server', () => {
  it('offers only the desktop and browser tools', () => {
    for (const t of ['desktop_screenshot', 'mouse_click', 'type_text', 'key_press', 'scroll', 'window_list', 'app_launch', 'browser_navigate', 'browser_click_xy', 'clipboard_get', 'ui_click', 'screen_ocr', 'wait_for_screen_idle']) expect(computerUseToolAllowed(t), t).toBe(true)
    for (const t of ['memory_add', 'call_user', 'render_widget', 'todo_write', 'bg_start', 'workflow_create', 'tui_add_page', 'ask_user', 'agent_spawn', 'twilio_sms']) expect(computerUseToolAllowed(t), t).toBe(false)
  })

  it('is registered once, keeps its token in memory only and cannot be edited or removed', async () => {
    const dir = tempDir()
    const store = new McpStore(dir, fakeCipher)
    await store.load()
    const a = await store.ensureBuiltinComputerUse({ port: 8794, bearer: 'tok-1234567890', enabled: true })
    expect(a.changed).toBe(true)
    expect(a.config).toMatchObject({ name: 'Computer Use', transport: 'http', url: 'http://127.0.0.1:8794/mcp', preset: 'computer-use', enabled: true, hasBearer: true })
    const b = await store.ensureBuiltinComputerUse({ port: 8794, bearer: 'tok-1234567890', enabled: true })
    expect(b.changed).toBe(false)
    expect(b.config.id).toBe(a.config.id)
    expect(store.list().filter((s) => s.preset === 'computer-use')).toHaveLength(1)
    expect(store.getSecrets(a.config.id).bearer).toBe('tok-1234567890')
    expect(store.allSecretValues()).toContain('tok-1234567890')
    expect(existsSync(join(dir, 'mcp-secrets.bin'))).toBe(false)
    expect(readFileSync(join(dir, 'mcp-servers.json'), 'utf8')).not.toContain('tok-1234567890')
    await expect(store.remove(a.config.id)).rejects.toThrow(/cannot be removed/)
    await expect(store.save({ name: 'x', transport: 'http', url: 'https://e.example/mcp', oauth: false, enabledByDefault: true, trustReadOnlyHints: false }, a.config.id)).rejects.toThrow(/managed in Settings/)
    const c = await store.ensureBuiltinComputerUse({ port: 9000, bearer: null, enabled: false })
    expect(c.changed).toBe(true)
    expect(c.config.url).toBe('http://127.0.0.1:9000/mcp')
    expect(store.getSecrets(a.config.id).bearer).toBeUndefined()
  })
})

describe('engine config', () => {
  it('reads PyYAML output, quoted or not', () => {
    expect(parseEngineConfig("bearer_token: abc_DEF-1\nhost: 0.0.0.0\nport: 8800\n")).toEqual({ bearer: 'abc_DEF-1', host: '0.0.0.0', port: 8800 })
    expect(parseEngineConfig("advertise_host: 127.0.0.1\nbearer_token: '-abc'\nport: 8794\n").bearer).toBe('-abc')
    expect(parseEngineConfig('').port).toBe(8794)
    const fresh = parseEngineConfig(freshEngineConfig())
    expect(fresh.host).toBe('127.0.0.1')
    expect(fresh.bearer).toMatch(/^f[A-Za-z0-9_-]{40,}$/)
  })

  it('attaches to an engine that is already running instead of starting another', async () => {
    const srv: Server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(req.url === '/health' ? { status: 'ok', service: 'computer-use-mcp', extension_connected: true } : {}))
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    cleanup.push(() => new Promise((r) => srv.close(r)))
    const port = (srv.address() as AddressInfo).port
    const home = tempDir()
    mkdirSync(join(home, '.computer-use'))
    writeFileSync(join(home, '.computer-use', 'config.yaml'), `bearer_token: existing-token\nhost: 0.0.0.0\nport: ${port}\n`)
    const statuses: string[] = []
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: tempDir(), homeDir: home, onLog: () => {}, onStatus: (s) => statuses.push(s.state) })
    cleanup.push(() => eng.stop())
    const cfg = await eng.start()
    expect(cfg).toMatchObject({ bearer: 'existing-token', port })
    const st = await eng.status()
    expect(st).toMatchObject({ state: 'attached', ownProcess: false, extensionConnected: true, url: `http://127.0.0.1:${port}/mcp` })
    // an existing config is never rewritten
    expect(readFileSync(join(home, '.computer-use', 'config.yaml'), 'utf8')).toContain('existing-token')
    expect((await eng.chromeInfo()).token).toBe('existing-token')
  })

  it('creates a loopback config when there is none', async () => {
    const home = tempDir()
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: tempDir(), homeDir: home, onLog: () => {}, onStatus: () => {} })
    const c = await eng.ensureConfig()
    expect(c.host).toBe('127.0.0.1')
    expect(c.bearer).toBeTruthy()
    expect((await eng.status()).state).toBe('not_installed')
  })
})

describe('Chrome pairing code', () => {
  const redeem = (port: number, code: string): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/control/pair?code=${code}`)
      ws.on('message', (d) => resolve(JSON.parse(String(d))))
      ws.on('error', reject)
    })

  it('hands the token to the extension once, for the right code only', async () => {
    let paired = 0
    const p = new ChromePairing(async () => ({ bearer: 'engine-token', port: 8794 }), () => paired++)
    cleanup.push(() => p.stop())
    // port 0 in tests: never collide with a real Cindro/Forge on 8795
    const offer = await p.start(0)
    expect(offer.code).toMatch(/^\d{6}$/)
    expect(offer.expiresAt).toBeGreaterThan(Date.now())
    const bad = await redeem(offer.port, offer.code === '000000' ? '111111' : '000000')
    expect(bad).toEqual({ ok: false, error: 'invalid or expired code' })
    const good = await redeem(offer.port, offer.code)
    expect(good).toMatchObject({ ok: true, bearer: 'engine-token', bearer_port: 8794, control_port: offer.port })
    expect(paired).toBe(1)
    // single use: the listener is gone
    await expect(redeem(offer.port, offer.code)).rejects.toBeTruthy()
  })

  it('needs the engine token first', async () => {
    const p = new ChromePairing(async () => ({ bearer: null, port: 8794 }))
    await expect(p.start(0)).rejects.toThrow(/Start the computer-use engine/)
  })
})
