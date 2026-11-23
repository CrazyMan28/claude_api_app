import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { ComputerUseStatus, MacPermissionKind } from '../src/shared/types'
import { ComputerUseEngine, engineBuildStamp, findFreePort, isForgeEngineCommand } from '../src/main/computerUse/engine'
import { parseMacPermissions, permissionSettingsUrl } from '../src/main/computerUse/permissions'

const dirs: string[] = []
const engines: ComputerUseEngine[] = []
const servers: Server[] = []
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop()
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-mac-engine-'))
  dirs.push(dir)
  return dir
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

const initialPermissions = {
  owner: 'Forge Computer Use', accessibility: 'denied', screen: 'not_determined',
  automation: { excel: 'not_determined', word: 'not_determined', powerpoint: 'not_determined', systemEvents: 'not_determined' },
  applications: { excel: true, word: true, powerpoint: false }
}

/** A real executable at the packaged Mac path; no Python, pip, or GUI is needed. */
async function bundledFixture(fetcher?: typeof fetch) {
  const root = temporary()
  const resources = join(root, 'resources')
  const data = join(root, 'user data')
  const macDir = join(resources, 'computer-use-macos')
  const executable = join(macDir, 'Forge Computer Use.app', 'Contents', 'MacOS', 'Forge Computer Use')
  mkdirSync(join(executable, '..'), { recursive: true })
  const eventsFile = join(data, 'computer-use', 'state', 'fixture-events.jsonl')
  const code = `#!${process.execPath}
const fs = require('node:fs'); const http = require('node:http'); const path = require('node:path');
if (process.argv.includes('--self-test')) { process.stdout.write(JSON.stringify({ ok: true, tool_count: 96 })); process.exit(0); }
const config = fs.readFileSync(path.join(process.env.FORGE_CU_CONFIG_DIR, 'config.yaml'), 'utf8');
const value = (key) => new RegExp('^' + key + ': *(.+)$', 'm').exec(config)[1].trim();
const record = (value) => fs.appendFileSync(${JSON.stringify(eventsFile)}, JSON.stringify(value) + '\\n');
record({ type: 'started', pid: process.pid, cwd: process.cwd(), virtualEnv: process.env.VIRTUAL_ENV ?? null, parent: process.env.FORGE_PARENT_PID });
let permissions = ${JSON.stringify(initialPermissions)};
let permissionStatus = 200;
const server = http.createServer((req, res) => {
  record({ path: req.url, method: req.method, authorization: req.headers.authorization ?? null });
  res.setHeader('content-type', 'application/json');
  if (req.url === '/health') return res.end(JSON.stringify({ status: 'ok', service: 'computer-use-mcp', extension_connected: true }));
  if (req.headers.authorization !== 'Bearer ' + value('bearer_token')) { res.statusCode = 401; return res.end('{}'); }
  if (req.url === '/forge-build') return res.end(JSON.stringify({ build: process.env.FORGE_ENGINE_BUILD }));
  if (req.url === '/fixture-state') {
    let body = ''; req.on('data', (chunk) => body += chunk); req.on('end', () => {
      const update = JSON.parse(body); if ('permissions' in update) permissions = update.permissions;
      permissionStatus = update.status ?? 200; res.end('{}');
    }); return;
  }
  if (req.url === '/forge-permissions') { res.statusCode = permissionStatus; return res.end(JSON.stringify(permissions)); }
  if (req.url === '/forge-permissions/accessibility' && req.method === 'POST') { permissions.accessibility = 'granted'; return res.end(JSON.stringify(permissions)); }
  if (req.url === '/forge-input-release' && req.method === 'POST') { record({ type: 'input-released', pid: process.pid }); return res.end('{}'); }
  res.statusCode = 404; res.end('{}');
});
server.listen(Number(value('port')), '127.0.0.1');
`
  writeFileSync(executable, code, { mode: 0o755 })
  writeFileSync(join(macDir, 'engine-manifest.json'), JSON.stringify({ fixture: true }))
  const states: ComputerUseStatus[] = []
  const logs: string[] = []
  const engine = new ComputerUseEngine({ resourcesDir: resources, dataDir: data, platform: 'darwin', fetch: fetcher, onLog: (line) => logs.push(line), onStatus: (status) => states.push(status) })
  engines.push(engine)
  await engine.ensureConfig()
  const port = await findFreePort(20000 + Math.floor(Math.random() * 30000))
  if (!port) throw new Error('No free fixture port')
  await engine.setPort(port)
  const cfg = await engine.readConfig()
  const change = async (update: unknown) => {
    const response = await fetch(`http://127.0.0.1:${cfg.port}/fixture-state`, { method: 'POST', headers: { authorization: `Bearer ${cfg.bearer}`, 'content-type': 'application/json' }, body: JSON.stringify(update) })
    expect(response.ok).toBe(true)
  }
  return { engine, resources, data, executable, eventsFile, states, logs, cfg, change,
    events: () => existsSync(eventsFile) ? readFileSync(eventsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [] }
}

describe('Mac permission wire contract', () => {
  it('validates every field and only generates fixed settings destinations', () => {
    expect(parseMacPermissions(initialPermissions)).toEqual(initialPermissions)
    expect(() => parseMacPermissions({ ...initialPermissions, screen: 'yes' })).toThrow()
    expect(() => parseMacPermissions({ ...initialPermissions, automation: {} })).toThrow()
    expect(() => parseMacPermissions({ ...initialPermissions, owner: 'x'.repeat(4097) })).toThrow()
    expect(permissionSettingsUrl('accessibility')).toContain('Privacy_Accessibility')
    expect(permissionSettingsUrl('screen')).toContain('Privacy_ScreenCapture')
    expect(permissionSettingsUrl('automation-excel')).toContain('Privacy_Automation')
  })
})

describe.skipIf(process.platform === 'win32')('bundled Mac supervisor (portable executable fixture)', () => {
  it('launches the bundled helper without creating a venv and releases input before stopping', async () => {
    const fixture = await bundledFixture()
    const { engine, cfg } = fixture
    expect(await engine.isInstalled()).toBe(true)
    await engine.install()
    expect(existsSync(engine.venvDir)).toBe(false)
    expect(fixture.events()).toHaveLength(0)
    await engine.start()
    expect(await engine.status()).toMatchObject({ state: 'running', ownProcess: true, platform: 'darwin', runtime: 'bundled', permissions: initialPermissions })
    expect(fixture.events().find((event) => event.type === 'started')).toMatchObject({ cwd: realpathSync(engine.stateDir), virtualEnv: null, parent: String(process.pid) })
    expect(fixture.events().find((event) => event.path === '/forge-permissions')).toMatchObject({ method: 'GET', authorization: `Bearer ${cfg.bearer}` })
    expect(fixture.logs.some((line) => /pip|uv venv/.test(line))).toBe(false)
    await engine.stop()
    expect(fixture.events().some((event) => event.path === '/forge-input-release' && event.authorization === `Bearer ${cfg.bearer}`)).toBe(true)
    expect(await engine.status()).toMatchObject({ state: 'stopped', ownProcess: false, pid: null, permissions: null })
    expect(await fetch(`http://127.0.0.1:${cfg.port}/health`).then(() => true, () => false)).toBe(false)
  })

  it('releases input in an authenticated older helper before replacing its process', async () => {
    const fixture = await bundledFixture()
    await fixture.engine.start()
    const oldPid = (await fixture.engine.status()).pid
    writeFileSync(join(fixture.resources, 'computer-use-macos', 'engine-manifest.json'), JSON.stringify({ fixture: 'upgraded' }))
    const replacement = new ComputerUseEngine({ resourcesDir: fixture.resources, dataDir: fixture.data, platform: 'darwin', onLog: () => undefined, onStatus: () => undefined })
    engines.push(replacement)
    await replacement.start()
    const status = await replacement.status()
    expect(status).toMatchObject({ state: 'running', ownProcess: true, port: fixture.cfg.port })
    expect(status.pid).not.toBe(oldPid)
    const events = fixture.events()
    const release = events.findIndex((event) => event.type === 'input-released' && event.pid === oldPid)
    const restarted = events.findIndex((event) => event.type === 'started' && event.pid === status.pid)
    expect(release).toBeGreaterThan(-1)
    expect(restarted).toBeGreaterThan(release)
    expect(events.some((event) => event.path === '/forge-input-release' && event.method === 'POST' && event.authorization === `Bearer ${fixture.cfg.bearer}`)).toBe(true)
  }, 15_000)

  it('observes permission grant/revocation and clears stale status on malformed or unauthorized replies', async () => {
    const fixture = await bundledFixture()
    await fixture.engine.start()
    expect((await fixture.engine.permissions('accessibility'))?.accessibility).toBe('granted')
    expect(fixture.events().some((event) => event.path === '/forge-permissions/accessibility' && event.method === 'POST')).toBe(true)
    await fixture.change({ permissions: initialPermissions })
    expect((await fixture.engine.permissions())?.accessibility).toBe('denied')
    await fixture.change({ permissions: { ...initialPermissions, screen: 'yes' } })
    await expect(fixture.engine.permissions()).rejects.toThrow()
    expect(await fixture.engine.status()).toMatchObject({ permissions: null, permissionError: expect.any(String) })
    await fixture.change({ permissions: initialPermissions, status: 401 })
    await expect(fixture.engine.permissions()).rejects.toThrow('HTTP 401')
    await fixture.change({ permissions: initialPermissions })
    await fixture.engine.permissions()
    expect(await fixture.engine.status()).toMatchObject({ permissions: initialPermissions, permissionError: null })
    const before = fixture.events().length
    await expect(fixture.engine.permissions('shell:open' as MacPermissionKind)).rejects.toThrow('Unknown macOS permission')
    expect(fixture.events()).toHaveLength(before)
  })

  it('checking the bundled helper preserves the running engine state', async () => {
    const fixture = await bundledFixture()
    await fixture.engine.start()
    const before = await fixture.engine.status()
    await fixture.engine.install()
    expect(await fixture.engine.status()).toMatchObject({ state: 'running', ownProcess: true, pid: before.pid })
    expect(fixture.events().filter((event) => event.type === 'started')).toHaveLength(1)
  })

  it('Stop cancels an in-progress bundled helper self-test', async () => {
    const fixture = await bundledFixture()
    const pidFile = join(fixture.data, 'self-test.pid')
    const original = readFileSync(fixture.executable, 'utf8')
    writeFileSync(fixture.executable, original.replace("if (process.argv.includes('--self-test')) {", `if (process.argv.includes('--self-test')) { fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);`))
    const checking = fixture.engine.install().then(() => 'finished', () => 'cancelled')
    const deadline = Date.now() + 3000
    while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(existsSync(pidFile)).toBe(true)
    const pid = Number(readFileSync(pidFile, 'utf8'))
    try {
      await fixture.engine.stop()
      let timer: ReturnType<typeof setTimeout>
      const result = await Promise.race([checking, new Promise<string>((resolve) => { timer = setTimeout(() => resolve('not cancelled'), 2500) })])
      clearTimeout(timer!)
      expect(result).toBe('cancelled')
      expect(await fixture.engine.status()).toMatchObject({ state: 'stopped', ownProcess: false, permissions: null })
    } finally {
      try { process.kill(-pid, 'SIGKILL') } catch { /* already reaped */ }
      await checking
    }
  })

  it('does not launch after Stop overtakes an in-flight startup', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    let held = false
    const fixture = await bundledFixture((async (input, init) => {
      if (!held && String(input).endsWith('/health')) {
        held = true
        entered.resolve()
        await release.promise
      }
      return fetch(input, init)
    }) as typeof fetch)
    const starting = fixture.engine.start().catch(() => undefined)
    await entered.promise
    const stopping = fixture.engine.stop()
    release.resolve()
    await Promise.all([starting, stopping])
    expect(await fixture.engine.status()).toMatchObject({ state: 'stopped', ownProcess: false, pid: null })
    expect(fixture.events().filter((event) => event.type === 'started')).toHaveLength(0)
  })

  it('ignores a permission response arriving after the engine was stopped', async () => {
    const entered = deferred<void>()
    const response = deferred<Response>()
    let hold = false
    const fixture = await bundledFixture((async (input, init) => {
      if (hold && String(input).endsWith('/forge-permissions')) {
        hold = false
        entered.resolve()
        return response.promise
      }
      return fetch(input, init)
    }) as typeof fetch)
    await fixture.engine.start()
    hold = true
    const permissionRequest = fixture.engine.permissions().catch(() => undefined)
    await entered.promise
    await fixture.engine.stop()
    response.resolve(new Response(JSON.stringify({ ...initialPermissions, accessibility: 'granted' }), { status: 200 }))
    await permissionRequest
    expect(await fixture.engine.status()).toMatchObject({ state: 'stopped', permissions: null, permissionError: null })
  })

  it('does not attach to a stale or unrelated service when it cannot reclaim the port', async () => {
    const fixture = await bundledFixture()
    const service = createServer((request, response) => {
      response.setHeader('content-type', 'application/json')
      if (request.url === '/health') return response.end(JSON.stringify({ service: 'computer-use-mcp', extension_connected: true }))
      if (request.url === '/forge-build') return response.end(JSON.stringify({ build: 'old-build' }))
      response.statusCode = 404
      response.end('{}')
    })
    servers.push(service)
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve))
    const port = (service.address() as AddressInfo).port
    await fixture.engine.setPort(port)
    await fixture.engine.start().catch(() => undefined)
    const status = await fixture.engine.status()
    expect(status.state).not.toBe('attached')
    if (status.state === 'running') expect(status.port).not.toBe(port)
    expect(service.listening).toBe(true)
  })

  it('detects a missing helper without invoking a Python installation and includes manifest updates in build identity', async () => {
    const fixture = await bundledFixture()
    const before = await engineBuildStamp(fixture.resources)
    writeFileSync(join(fixture.resources, 'computer-use-macos', 'engine-manifest.json'), JSON.stringify({ fixture: 'updated' }))
    expect(await engineBuildStamp(fixture.resources)).not.toBe(before)
    rmSync(join(fixture.resources, 'computer-use-macos', 'engine-manifest.json'))
    expect(await fixture.engine.isInstalled()).toBe(false)
    await expect(fixture.engine.install()).rejects.toThrow('bundled Mac engine is missing')
    writeFileSync(join(fixture.resources, 'computer-use-macos', 'engine-manifest.json'), '{}')
    rmSync(fixture.executable)
    expect(await fixture.engine.isInstalled()).toBe(false)
    await expect(fixture.engine.install()).rejects.toThrow('bundled Mac engine is missing')
    expect(existsSync(fixture.engine.venvDir)).toBe(false)
    expect(fixture.events()).toHaveLength(0)
    expect(isForgeEngineCommand('/Applications/Forge.app/Contents/Resources/computer-use-macos/Forge Computer Use.app/Contents/MacOS/Forge Computer Use')).toBe(true)
    expect(isForgeEngineCommand('/Applications/Unrelated.app/Contents/MacOS/Unrelated')).toBe(false)
  })
})
