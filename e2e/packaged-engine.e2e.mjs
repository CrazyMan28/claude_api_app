// Runs the real frozen Mac helper without granting desktop permissions. It must
// serve its complete tool surface even before the user grants those permissions.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { packagedExecutable } from './platform.mjs'

assert.equal(process.platform, 'darwin', 'This test executes the actual macOS helper.')
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const resources = join(dirname(packagedExecutable()), '..', 'Resources')
const native = join(resources, 'computer-use-macos')
const helper = join(native, 'Forge Computer Use.app', 'Contents', 'MacOS', 'Forge Computer Use')
const manifest = JSON.parse(readFileSync(join(native, 'engine-manifest.json'), 'utf8'))
const data = mkdtempSync(join(tmpdir(), 'forge-engine-pkg-'))
const config = join(data, 'config')
const state = join(data, 'state')
mkdirSync(config)
mkdirSync(state)
const port = await new Promise((resolve, reject) => {
  const server = createServer()
  server.on('error', reject)
  server.listen(0, '127.0.0.1', () => {
    const p = server.address().port
    server.close(() => resolve(p))
  })
})
const token = randomBytes(32).toString('hex')
writeFileSync(join(config, 'config.yaml'), `host: 127.0.0.1\nport: ${port}\nbearer_token: ${token}\n`, { mode: 0o600 })
const env = {
  ...process.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  FORGE_CU_CONFIG_DIR: config, FORGE_CU_STATE_DIR: state,
  FORGE_PARENT_PID: String(process.pid), FORGE_ENGINE_BUILD: manifest.build
}
delete env.PYTHONPATH
delete env.PYTHONHOME
delete env.VIRTUAL_ENV

async function selfTest() {
  return await new Promise((resolve, reject) => {
    const child = spawn(helper, ['--self-test'], { env })
    let stdout = '', stderr = ''
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Frozen helper self-test timed out')) }, 60_000)
    child.once('error', (e) => { clearTimeout(timer); reject(e) })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) return reject(new Error(`Helper self-test exited ${code}: ${stderr}`))
      try { resolve(JSON.parse(stdout.trim().split('\n').at(-1))) } catch { reject(new Error(`Invalid helper self-test result: ${stdout}\n${stderr}`)) }
    })
  })
}

const checked = await selfTest()
assert.equal(checked.ok, true)
assert.ok(checked.tool_count > 0)
assert.equal(checked.native_callback, true, 'The signed frozen helper must execute a native PyObjC callback')

// The contract is the existing Windows/common tool definitions, independently
// checked against the actual Mac service's tools/list response.
const expected = new Set()
for (const path of [
  'resources/computer-use/computer_use_mcp/tools_desktop.py',
  'resources/computer-use-windows/tools_windows.py',
  'resources/computer-use/computer_use_mcp/tools_browser.py',
  'resources/computer-use/computer_use_mcp/tools_browser_visual.py'
]) {
  const source = readFileSync(join(root, path), 'utf8')
  for (const m of source.matchAll(/@mcp\.tool\([^)]*\)\s*\n\s*(?:async\s+)?def\s+(\w+)\(/g)) {
    if (m[1] !== 'ask_user') expected.add(m[1])
  }
}
assert.ok(expected.size > 80, 'Windows baseline tool extraction unexpectedly lost tool definitions')
const child = spawn(helper, [], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
let log = ''
child.stdout.on('data', (d) => { log = (log + d).slice(-16_000) })
child.stderr.on('data', (d) => { log = (log + d).slice(-16_000) })
let spawnError
child.on('error', (error) => { spawnError = error })
const base = `http://127.0.0.1:${port}`
const client = new Client({ name: 'forge-packaged-mac-test', version: '1.0.0' })
try {
  const deadline = Date.now() + 60_000
  let healthy = false
  while (Date.now() < deadline && !healthy) {
    if (spawnError) throw spawnError
    if (child.exitCode !== null) throw new Error(`Helper exited ${child.exitCode}: ${log}`)
    healthy = await fetch(`${base}/health`).then((r) => r.ok).catch(() => false)
    if (!healthy) await new Promise((r) => setTimeout(r, 200))
  }
  assert.ok(healthy, `Helper did not become healthy: ${log}`)
  assert.equal((await fetch(`${base}/forge-build`)).status, 401)
  const headers = { Authorization: `Bearer ${token}` }
  const build = await fetch(`${base}/forge-build`, { headers }).then((r) => r.json())
  assert.equal(build.build, manifest.build)
  const permissions = await fetch(`${base}/forge-permissions`, { headers }).then((r) => r.json())
  assert.equal(typeof permissions.owner, 'string')
  assert.ok(['granted', 'denied', 'not_determined', 'restricted'].includes(permissions.accessibility))
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }))
  const names = new Set((await client.listTools()).tools.map((t) => t.name))
  assert.deepEqual([...expected].filter((name) => !names.has(name)), [], 'Missing Windows-parity Mac tools')
  const status = await client.callTool({ name: 'browser_status', arguments: {} })
  assert.ok(status.content.length > 0, 'Portable browser tools respond without desktop permission')
  async function nativeJson(name) {
    const result = await client.callTool({ name, arguments: {} })
    assert.notEqual(result.isError, true, `${name} returned an MCP error`)
    const blocks = result.content.filter((block) => block.type === 'text')
    assert.equal(blocks.length, 1, `${name} must return one JSON result`)
    const value = JSON.parse(blocks[0].text)
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), `${name} returned an invalid result`)
    assert.equal(value.error, undefined, `${name}: ${value.error}`)
    return value
  }
  // These calls reach the frozen native worker/autorelease pool without input,
  // capture, Apple Events, or a permission prompt. The CI runner has a GUI display.
  const desktop = await nativeJson('session_info')
  assert.equal(desktop.active, 'macos')
  const session = desktop.sessions.find((entry) => entry.kind === 'macos' && entry.active)
  assert.ok(session, 'Quartz must report an active macOS session')
  assert.equal(session.coordinate_unit, 'point')
  assert.equal(session.outputs_unavailable_reason, null, `Quartz display enumeration failed: ${session.outputs_unavailable_reason}`)
  assert.ok(session.outputs.length > 0, 'The Mac runner must expose an active display')
  for (const output of session.outputs) {
    assert.ok(typeof output.name === 'string' && output.name.length > 0)
    assert.ok(Number.isInteger(output.display_id) && output.display_id > 0)
    assert.ok(Number.isFinite(output.x) && Number.isFinite(output.y))
    assert.ok(output.w > 0 && output.h > 0 && Number.isFinite(output.scale) && output.scale > 0)
  }
  assert.ok(session.bbox.w > 0 && session.bbox.h > 0, 'Desktop bounds must cover the active displays')
  const office = await nativeJson('office_status')
  for (const name of ['excel', 'word', 'powerpoint']) {
    assert.equal(typeof office[name]?.installed, 'boolean', `${name} installation discovery must use NSWorkspace`)
    assert.equal(typeof office[name].running, 'boolean')
    assert.ok(Array.isArray(office[name].documents))
    assert.equal(office[name].error, undefined, `${name} discovery failed: ${office[name].error}`)
  }
  console.log(`PACKAGED MAC ENGINE PASSED (${names.size} tools; native display and Office discovery; no external Python; desktop permissions left to the user)`)
} finally {
  await client.close().catch(() => {})
  if (child.pid && child.exitCode === null) {
    child.kill('SIGTERM')
    await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 5000))])
    if (child.exitCode === null) { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
  }
}
