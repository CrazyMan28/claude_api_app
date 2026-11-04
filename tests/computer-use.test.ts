import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import { SettingsStore } from '../src/main/store/settings'
import { McpStore } from '../src/main/mcp/store'
import { computerUseToolAllowed } from '../src/main/mcp/manager'
import { findLoadedExtension } from '../src/main/computerUse/chrome'
import { CINDRO_PORTS, ComputerUseEngine, DEFAULT_PORT, PAIR_PORT, brandExtensionFile, engineBuildStamp, engineEnv, findFreePort, freshEngineConfig, isAddrInUse, isForgeEngineCommand, parseEngineConfig, parseNetstatOwner, portFree, portOwner, sourceFiles } from '../src/main/computerUse/engine'
import { ChromePairing } from '../src/main/computerUse/chrome'
import { clampPanel } from '../src/renderer/src/panelWidth'
import { fakeCipher, tempDir } from './helpers'
import { approvalPolicy } from '../src/main/agent/tools'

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
    expect(parseEngineConfig('').port).toBe(DEFAULT_PORT)
    const fresh = parseEngineConfig(freshEngineConfig())
    expect(fresh.host).toBe('127.0.0.1')
    expect(fresh.bearer).toMatch(/^f[A-Za-z0-9_-]{40,}$/)
  })

  it('reuses a Forge engine left running (same token, same build)', async () => {
    const resourcesDir = tempDir()
    const build = await engineBuildStamp(resourcesDir)
    const srv: Server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok', service: 'computer-use-mcp', extension_connected: true }))
      if (req.headers.authorization !== 'Bearer existing-token') {
        res.statusCode = 401
        return res.end('{}')
      }
      if (req.url === '/forge-build') return res.end(JSON.stringify({ build }))
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    cleanup.push(() => new Promise((r) => srv.close(r)))
    const port = (srv.address() as AddressInfo).port
    const configDir = tempDir()
    writeFileSync(join(configDir, 'config.yaml'), `bearer_token: existing-token\nhost: 127.0.0.1\nport: ${port}\n`)
    const statuses: string[] = []
    const eng = new ComputerUseEngine({ resourcesDir, dataDir: tempDir(), configDir, onLog: () => {}, onStatus: (s) => statuses.push(s.state) })
    cleanup.push(() => eng.stop())
    const cfg = await eng.start()
    expect(cfg).toMatchObject({ bearer: 'existing-token', port })
    const st = await eng.status()
    expect(st).toMatchObject({ state: 'attached', ownProcess: false, extensionConnected: true, url: `http://127.0.0.1:${port}/mcp` })
    // an existing config is never rewritten
    expect(readFileSync(join(configDir, 'config.yaml'), 'utf8')).toContain('existing-token')
    expect((await eng.chromeInfo()).token).toBe('existing-token')
  })

  it('never uses another engine on its port (e.g. Cindro\'s)', async () => {
    const srv: Server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok', service: 'computer-use-mcp', extension_connected: true }))
      res.statusCode = 401 // different token
      res.end('{}')
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    cleanup.push(() => new Promise((r) => srv.close(r)))
    const port = (srv.address() as AddressInfo).port
    const configDir = tempDir()
    writeFileSync(join(configDir, 'config.yaml'), `bearer_token: forge-token\nhost: 127.0.0.1\nport: ${port}\n`)
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: tempDir(), configDir, onLog: () => {}, onStatus: () => {} })
    cleanup.push(() => eng.stop())
    await expect(eng.start()).rejects.toThrow(/not Forge's/)
    expect((await eng.status()).state).toBe('error')
  })

  it('treats a port held on the wildcard address (0.0.0.0) as busy', async () => {
    // another app (e.g. Cindro's outpost engine) bound 0.0.0.0:port; a loopback bind still succeeds on Windows
    const srv: Server = createServer()
    await new Promise<void>((r) => srv.listen(0, '0.0.0.0', r))
    cleanup.push(() => new Promise((r) => srv.close(r)))
    const port = (srv.address() as AddressInfo).port
    expect(await portFree(port)).toBe(false)
    expect(await findFreePort(port)).not.toBe(port)
  })

  it('moves off a port another program holds instead of crashing', async () => {
    // a plain listener that is not a computer-use engine (no /health)
    const srv: Server = createServer((_req, res) => {
      res.statusCode = 404
      res.end()
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    cleanup.push(() => new Promise((r) => srv.close(r)))
    const port = (srv.address() as AddressInfo).port
    expect(await portFree(port)).toBe(false)
    const next = await findFreePort(port)
    expect(next).not.toBe(port)
    expect(next).not.toBeNull()
    const configDir = tempDir()
    writeFileSync(join(configDir, 'config.yaml'), `bearer_token: forge-token\nhost: 127.0.0.1\nport: ${port}\n`)
    const logs: string[] = []
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: tempDir(), configDir, onLog: (l) => logs.push(l), onStatus: () => {} })
    cleanup.push(() => eng.stop())
    // no engine is bundled in this test, so it fails later, but only after leaving the busy port
    await expect(eng.start()).rejects.toThrow()
    const cfg = await eng.readConfig()
    expect(cfg.port).not.toBe(port)
    expect(cfg.bearer).toBe('forge-token')
    expect(logs.some((l) => l.includes(`Port ${port} is already in use`))).toBe(true)
  })

  it('takes its port back from a Forge engine left over from an earlier run', async () => {
    // a hung leftover engine: started through forge_launch.py, holds the port, never answers /health
    const port = (await findFreePort(20000 + Math.floor(Math.random() * 20000)))!
    const code = `require('http').createServer((q, s) => { s.statusCode = 404; s.end() }).listen(${port}, '127.0.0.1')`
    const old = spawn(process.execPath, ['-e', code, '/old/forge-engine/forge_launch.py'], { stdio: 'ignore' })
    cleanup.push(() => old.kill('SIGKILL'))
    for (let i = 0; i < 50 && (await portFree(port)); i++) await new Promise((r) => setTimeout(r, 100))
    expect(await portFree(port)).toBe(false)
    const owner = await portOwner(port)
    expect(owner?.pid).toBe(old.pid)
    expect(isForgeEngineCommand(owner!.commandLine)).toBe(true)
    const configDir = tempDir()
    writeFileSync(join(configDir, 'config.yaml'), `bearer_token: forge-token\nhost: 127.0.0.1\nport: ${port}\n`)
    const logs: string[] = []
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: tempDir(), configDir, onLog: (l) => logs.push(l), onStatus: () => {} })
    cleanup.push(() => eng.stop())
    await expect(eng.start()).rejects.toThrow() // no engine bundled here; fails after the port step
    expect(logs.some((l) => l.includes('left over from an earlier run'))).toBe(true)
    expect((await eng.readConfig()).port).toBe(port) // kept its port, Chrome needs no change
    expect(await portFree(port)).toBe(true)
  })

  it('replaces a running Forge engine from an older build instead of reusing it', async () => {
    // the orphan that kept the Cindro plan-mode gate alive after an update: answers /health and
    // accepts Forge's token, but predates the build check (/forge-build is not found)
    const port = (await findFreePort(20000 + Math.floor(Math.random() * 20000)))!
    const code = `require('http').createServer((q, s) => {
      s.setHeader('content-type', 'application/json')
      if (q.url === '/health') return s.end(JSON.stringify({ status: 'ok', service: 'computer-use-mcp', extension_connected: true }))
      s.statusCode = q.headers.authorization === 'Bearer forge-token' ? 404 : 401
      s.end('{}')
    }).listen(${port}, '127.0.0.1')`
    const old = spawn(process.execPath, ['-e', code, '/old/forge-engine/forge_launch.py'], { stdio: 'ignore' })
    cleanup.push(() => old.kill('SIGKILL'))
    for (let i = 0; i < 50 && (await portFree(port)); i++) await new Promise((r) => setTimeout(r, 100))
    expect(await portFree(port)).toBe(false)
    const configDir = tempDir()
    writeFileSync(join(configDir, 'config.yaml'), `bearer_token: forge-token\nhost: 127.0.0.1\nport: ${port}\n`)
    const logs: string[] = []
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: tempDir(), configDir, onLog: (l) => logs.push(l), onStatus: () => {} })
    cleanup.push(() => eng.stop())
    await expect(eng.start()).rejects.toThrow() // no engine bundled here; fails after the port step
    expect(logs.some((l) => l.includes('already running on port'))).toBe(false)
    expect(logs.some((l) => l.includes('older Forge build'))).toBe(true)
    expect((await eng.readConfig()).port).toBe(port)
    expect(await portFree(port)).toBe(true)
  })

  it('passes the build stamp to the engine it starts', () => {
    expect(engineEnv({ venvDir: 'v', configDir: 'c', stateDir: 's', build: 'abc' }).FORGE_ENGINE_BUILD).toBe('abc')
  })

  it('never stops a program that is not Forge\'s engine', () => {
    expect(isForgeEngineCommand('"C:\\forge\\venv\\Scripts\\python.exe" C:\\Forge\\resources\\forge-engine\\forge_launch.py C:\\x\\server_windows.py')).toBe(true)
    expect(isForgeEngineCommand('C:\\Program Files\\Something\\app.exe --port 8796')).toBe(false)
  })

  it('reads the listening pid from Windows netstat', () => {
    const out = [
      '  Proto  Local Address          Foreign Address        State           PID',
      '  TCP    127.0.0.1:18796        0.0.0.0:0              LISTENING       11',
      '  TCP    127.0.0.1:8796         127.0.0.1:50000        ESTABLISHED     22',
      '  TCP    127.0.0.1:8796         0.0.0.0:0              LISTENING       15116',
      '  TCP    [::]:8797              [::]:0                 LISTENING       33'
    ].join('\r\n')
    expect(parseNetstatOwner(out, 8796)).toBe(15116)
    expect(parseNetstatOwner(out, 8797)).toBe(33)
    expect(parseNetstatOwner(out, 8798)).toBeNull()
  })

  it('the launcher exits when Forge is gone (no orphan engine keeps the port)', async () => {
    const launcherDir = resolve(__dirname, '..', 'resources', 'forge-engine')
    const py = `import sys, time; sys.path.insert(0, ${JSON.stringify(launcherDir)}); import forge_launch; forge_launch._exit_with_parent(); print('watching', flush=True); time.sleep(60)`
    // a stand-in for Forge that starts the engine and then dies
    const parentCode = `const c = require('child_process').spawn('python3', ['-c', ${JSON.stringify(py)}], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, FORGE_PARENT_PID: String(process.pid) } }); console.log('child', c.pid)`
    const parent = spawn(process.execPath, ['-e', parentCode + '; setTimeout(() => {}, 60000)'], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    parent.stdout!.on('data', (d) => (out += d))
    for (let i = 0; i < 100 && !out.includes('watching'); i++) await new Promise((r) => setTimeout(r, 100))
    const childPid = Number(/child (\d+)/.exec(out)?.[1])
    expect(childPid).toBeGreaterThan(0)
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(alive(childPid)).toBe(true)
    parent.kill('SIGKILL')
    for (let i = 0; i < 80 && alive(childPid); i++) await new Promise((r) => setTimeout(r, 100))
    const gone = !alive(childPid)
    if (!gone) process.kill(childPid, 'SIGKILL')
    expect(gone).toBe(true)
  }, 20_000)

  it('the engine has no permission layer of its own: Forge\'s approval mode decides every call', async () => {
    const engine = resolve(__dirname, '..', 'resources', 'computer-use', 'computer_use_mcp')
    const windows = resolve(__dirname, '..', 'resources', 'computer-use-windows')
    // Cindro's engine-side gates (plan mode, trust policies, phone policy, command scanner) are gone
    for (const f of ['policy.py', 'cmd_scan.py', 'tools_plan.py']) expect(existsSync(join(engine, f))).toBe(false)
    const py = [...(await sourceFiles(engine)), ...(await sourceFiles(windows))].filter((f) => f.endsWith('.py'))
    expect(py.length).toBeGreaterThan(10)
    for (const f of py) {
      const text = readFileSync(f, 'utf8')
      expect(text, f).not.toMatch(/\bpolicy\.install\b|_plan_mode_gate|PLAN mode is active|from computer_use_mcp import .*\bpolicy\b|from \. import .*\b(policy|cmd_scan)\b/)
    }
    // and every computer-use call follows Forge's approval mode like any other MCP call
    expect(approvalPolicy('auto', 'mcp')).toBe('allow')
    expect(approvalPolicy('ask', 'mcp')).toBe('ask')
    expect(approvalPolicy('auto-edits', 'mcp')).toBe('ask')
    expect(approvalPolicy('read-only', 'mcp')).toBe('deny')
  })

  it('lists engine sources for the reinstall stamp, skipping caches', async () => {
    const dir = tempDir()
    mkdirSync(join(dir, 'pkg', '__pycache__'), { recursive: true })
    writeFileSync(join(dir, 'pkg', 'b.py'), 'b')
    writeFileSync(join(dir, 'a.py'), 'a')
    writeFileSync(join(dir, 'pkg', '__pycache__', 'b.cpython-312.pyc'), 'x')
    writeFileSync(join(dir, 'stale.pyc'), 'x')
    expect(await sourceFiles(dir)).toEqual([join(dir, 'a.py'), join(dir, 'pkg', 'b.py')])
  })

  it('recognises "address in use" from the engine on every platform', () => {
    expect(isAddrInUse("ERROR:    [Errno 10048] error while attempting to bind on address ('127.0.0.1', 8796): [winerror 10048] only one usage of each socket address")).toBe(true)
    expect(isAddrInUse('ERROR:    [Errno 98] error while attempting to bind on address: address already in use')).toBe(true)
    expect(isAddrInUse('INFO:     Application startup complete.')).toBe(false)
  })

  it('keeps its own config under Forge data, off Cindro\'s ports', async () => {
    const data = tempDir()
    const eng = new ComputerUseEngine({ resourcesDir: tempDir(), dataDir: data, onLog: () => {}, onStatus: () => {} })
    expect(eng.configFile).toBe(join(data, 'computer-use', 'config', 'config.yaml'))
    const c = await eng.ensureConfig()
    expect(c.host).toBe('127.0.0.1')
    expect(c.port).toBe(DEFAULT_PORT)
    expect(CINDRO_PORTS).not.toContain(DEFAULT_PORT)
    expect(CINDRO_PORTS).not.toContain(PAIR_PORT)
    expect(c.bearer).toBeTruthy()
    expect((await eng.status()).state).toBe('not_installed')
    // a config pointing at Cindro's engine port is moved off it, token kept
    writeFileSync(eng.configFile, 'bearer_token: keep-me\nhost: 127.0.0.1\nport: 8794\n')
    expect(await eng.ensureConfig()).toMatchObject({ bearer: 'keep-me', port: DEFAULT_PORT })
  })

  it('runs the engine with Forge\'s own config and state, not Cindro\'s', () => {
    const prev = process.env.JARVIS_AGENT_SESSION
    process.env.JARVIS_AGENT_SESSION = 'cindro-session'
    try {
      const env = engineEnv({ venvDir: '/v', configDir: '/forge/config', stateDir: '/forge/state' })
      expect(env).toMatchObject({ FORGE_CU_CONFIG_DIR: '/forge/config', FORGE_CU_STATE_DIR: '/forge/state', JARVIS_CONFIG_DIR: join('/forge/state', 'jarvis-config'), VIRTUAL_ENV: '/v' })
      expect(env.JARVIS_AGENT_SESSION).toBeUndefined()
      expect(env.PYTHONPATH).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.JARVIS_AGENT_SESSION
      else process.env.JARVIS_AGENT_SESSION = prev
    }
  })
})

describe('Forge\'s copy of the Chrome extension', () => {
  it('is renamed, uses Forge\'s ports and lives in Forge data', async () => {
    const res = tempDir()
    const ext = join(res, 'chrome-extension')
    mkdirSync(ext)
    writeFileSync(join(ext, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Computer Use Bridge', action: { default_title: 'CINDRO — Chrome co-worker' }, permissions: ['tabs', 'sidePanel'], side_panel: { default_path: 'sidepanel.html' } }))
    writeFileSync(join(ext, 'sw.js'), 'const cfg = await chrome.storage.local.get({ port: 8794, token: "" }); const v = CINDRO_VISUAL_VERSION;')
    writeFileSync(join(ext, 'options.html'), '<label>Cindro control port</label><input id="pairPort" value="8795">')
    writeFileSync(join(ext, 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const data = tempDir()
    const eng = new ComputerUseEngine({ resourcesDir: res, dataDir: data, onLog: () => {}, onStatus: () => {} })
    const info = await eng.chromeInfo()
    expect(info.extensionPath).toBe(join(data, 'computer-use', 'chrome-extension'))
    const m = JSON.parse(readFileSync(join(info.extensionPath, 'manifest.json'), 'utf8'))
    expect(m.name).toBe('Forge Computer Use')
    expect(m.action.default_title).not.toMatch(/cindro/i)
    expect(m.side_panel).toBeUndefined()
    expect(m.permissions).toEqual(['tabs'])
    const sw = readFileSync(join(info.extensionPath, 'sw.js'), 'utf8')
    expect(sw).toContain(`port: ${DEFAULT_PORT}`)
    expect(sw).toContain('CINDRO_VISUAL_VERSION') // code identifiers untouched
    const opt = readFileSync(join(info.extensionPath, 'options.html'), 'utf8')
    expect(opt).toContain(`value="${PAIR_PORT}"`)
    expect(opt).not.toMatch(/cindro/i)
    expect(readFileSync(join(info.extensionPath, 'icon.png'))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    // the vendored folder is never modified
    expect(readFileSync(join(ext, 'sw.js'), 'utf8')).toContain('8794')
  })

  it('brands the real vendored extension', () => {
    const dir = join(__dirname, '..', 'resources', 'chrome-extension')
    for (const f of ['manifest.json', 'sw.js', 'options.js', 'options.html']) {
      const out = brandExtensionFile(f, readFileSync(join(dir, f), 'utf8'))
      expect(out, f).not.toMatch(/\b879[45]\b/)
      if (f.startsWith('options') || f === 'manifest.json') expect(out, f).not.toMatch(/cindro/i)
    }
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
    // port 0 in tests: never collide with a real Forge/Cindro pairing port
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

describe('findLoadedExtension', () => {
  it('finds the profile that registered the folder, and not one that only loaded another folder', async () => {
    const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const root = await mkdtemp(join(tmpdir(), 'forge-chrome-'))
    try {
      for (const [prof, path] of [['Profile 2', 'C:\Other\ext'], ['Profile 3', join(root, 'forge-ext')]] as const) {
        await mkdir(join(root, prof), { recursive: true })
        await writeFile(join(root, prof, 'Secure Preferences'), JSON.stringify({ extensions: { settings: { abc: { path } } } }))
      }
      expect(await findLoadedExtension(join(root, 'forge-ext'), [{ browser: 'Chrome', dir: root }])).toEqual(['Chrome (Profile 3)'])
      expect(await findLoadedExtension(join(root, 'nope'), [{ browser: 'Chrome', dir: root }])).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

})
