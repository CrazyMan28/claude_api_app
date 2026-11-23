// Reliability smoke test of the PACKAGED app (dist/win-unpacked/Forge.exe or dist/linux-unpacked/forge)
// against a mock Messages API: a command that never exits must not hang the agent.
//
//   node e2e/packaged-jobs.e2e.mjs [--exe <path>] [--compat <userDataCopy>]
//
// --compat: also start the app on a COPY of an existing Forge data folder and check that the
// encrypted API key, the sessions and the job APIs load (no live provider request is made with that key).
// Run it under an OS-level timeout (scripts/run-bounded.ps1): it starts real processes.
import { _electron as electron } from 'playwright-core'
import { packagedExecutable, electronTestArgs } from './platform.mjs'
import http from 'node:http'
import { mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const here = dirname(fileURLToPath(import.meta.url))
const isWin = process.platform === 'win32'
const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}
const exe = arg('--exe') ?? packagedExecutable()
const compatDir = arg('--compat')
const shots = join(here, 'screenshots')
mkdirSync(shots, { recursive: true })
const KEY = 'sk-ant-api03-e2e-test-key-0000000000'
const step = (s) => console.log(`✓ ${s}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const isAlive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
async function until(cond, ms, what) {
  const t0 = Date.now()
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`)
    await sleep(100)
  }
}

// ------------------------------------------------------------------ mock Messages API
function sse(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}
function streamMessage(res, content, stopReason) {
  const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  sse(res, 'message_start', { type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], stop_reason: null, stop_sequence: null, usage: { ...usage, output_tokens: 1 } } })
  content.forEach((block, index) => {
    if (block.type === 'text') {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
    } else {
      sse(res, 'content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })
      sse(res, 'content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
    }
    sse(res, 'content_block_stop', { type: 'content_block_stop', index })
  })
  sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage })
  sse(res, 'message_stop', { type: 'message_stop' })
  res.end()
}
const text = (t) => [{ type: 'text', text: t }]
const toolResults = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result') : [])
const texts = (m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'text').map((b) => b.text) : [typeof m.content === 'string' ? m.content : ''])

const HANG = `node -e "console.log('hang-started'); setInterval(() => {}, 1000)"`
// outlasts the turn that starts it, so it finishes while the agent is idle
const BG = `node -e "setTimeout(() => console.log('bg-finished'), 4000)"`
const seen = { hangResult: null, tookMs: null, notifications: [] }
let hangSentAt = 0

function startMock() {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      if (req.headers['x-api-key'] !== KEY) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }))
        return
      }
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: 'claude-opus-5-5', type: 'model', display_name: 'Claude Opus 5.5', created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: null, last_id: null }))
        return
      }
      const p = JSON.parse(body || '{}')
      const last = p.messages.at(-1)
      const results = toolResults(last)
      const lastTexts = texts(last)
      const notes = lastTexts.filter((t) => t.startsWith('<background-job'))
      seen.notifications.push(...notes)
      if (results.some((r) => r.tool_use_id === 't_hang')) {
        seen.hangResult = results.find((r) => r.tool_use_id === 't_hang').content
        seen.tookMs = Date.now() - hangSentAt
        return streamMessage(res, text('The server keeps running in the background; continuing with other work.'), 'end_turn')
      }
      if (results.some((r) => r.tool_use_id === 't_bg')) return streamMessage(res, text('Started it in the background.'), 'end_turn')
      if (lastTexts.some((t) => t.includes('start a server'))) {
        hangSentAt = Date.now()
        return streamMessage(res, [{ type: 'tool_use', id: 't_hang', name: 'run_command', input: { command: HANG, timeout_seconds: 3 } }], 'tool_use')
      }
      if (lastTexts.some((t) => t.includes('run the build in the background'))) {
        return streamMessage(res, [{ type: 'tool_use', id: 't_bg', name: 'run_command', input: { command: BG, run_in_background: true } }], 'tool_use')
      }
      if (notes.length) return streamMessage(res, text('Noted: the background job finished.'), 'end_turn')
      streamMessage(res, text('ok'), 'end_turn')
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

const mock = await startMock()
const baseEnv = { ...process.env, FORGE_API_BASE_URL: `http://127.0.0.1:${mock.port}` }
const args = electronTestArgs()

const launched = []
async function launch(userData, extraEnv = {}) {
  const app = await electron.launch({ executablePath: exe, args, env: { ...baseEnv, FORGE_USER_DATA: userData, ...extraEnv }, timeout: 60_000 })
  launched.push(app)
  const win = await app.firstWindow()
  win.on('pageerror', (e) => {
    console.error('[pageerror]', e.message)
    process.exitCode = 1
  })
  return { app, win }
}

try {
  // ---------------------------------------------------------------- compatibility with existing data
  if (compatDir) {
    const sessionFiles = readdirSync(join(compatDir, 'sessions')).filter((f) => f.endsWith('.json'))
    const { app, win } = await launch(compatDir)
    await win.waitForLoadState('domcontentloaded')
    const r = await win.evaluate(async () => {
      const s = await window.forge.getSettings()
      const list = await window.forge.listSessions()
      const first = list[0] ? await window.forge.getSession(list[0].id) : null
      const jobs = list[0] ? await window.forge.listJobs(list[0].id) : []
      return { hasApiKey: s.hasApiKey, keyHintShape: s.keyHint ? s.keyHint.replace(/[A-Za-z0-9]/g, 'x') : null, encryption: s.encryptionAvailable, jobs: s.jobs, sessions: list.length, firstMessages: first ? first.messages.length : null, jobsList: Array.isArray(jobs) }
    })
    assert.equal(r.encryption, true, 'OS encryption must be available')
    assert.equal(r.hasApiKey, true, 'the existing encrypted API key must decrypt')
    assert.equal(r.sessions, sessionFiles.length, 'every existing session must load')
    assert.ok(r.jobs && r.jobs.defaultForegroundSeconds > 0, 'job settings get defaults')
    assert.equal(r.jobsList, true)
    step(`existing data: API key decrypts (hint ${r.keyHintShape}), ${r.sessions} sessions load (first has ${r.firstMessages} messages), job settings defaulted`)
    await win.screenshot({ path: join(shots, 'packaged-compat.png') })
    await app.close()
  }

  // ---------------------------------------------------------------- live: a command that never exits
  const userData = mkdtempSync(join(tmpdir(), 'forge-pkg-jobs-'))
  const project = mkdtempSync(join(tmpdir(), 'forge-pkg-proj-'))
  writeFileSync(join(project, 'README.md'), '# test project\n')
  let { app, win } = await launch(userData)
  await win.waitForLoadState('domcontentloaded')
  if (process.platform === 'darwin') assert.equal(await win.evaluate(() => window.forge.getSettings().then((s) => s.encryptionAvailable)), true, 'packaged Mac uses real Keychain encryption')
  await win.evaluate((k) => window.forge.setApiKey(k), KEY)
  await win.evaluate(() => window.forge.updateSettings({ approvalMode: 'auto' }))
  const sid = await win.evaluate((dir) => window.forge.createSession({ projectDir: dir }).then((s) => s.id), project)
  const events = []
  await win.evaluate(() => {
    window.__ev = []
    window.forge.onAgentEvent((sessionId, ev) => window.__ev.push({ sessionId, type: ev.type, status: ev.status ?? null }))
  })
  const runEnds = () => win.evaluate((id) => window.__ev.filter((e) => e.sessionId === id && e.type === 'run_end').length, sid)

  await win.evaluate(({ id }) => window.forge.send(id, 'Please start a server'), { id: sid })
  await until(async () => (await runEnds()) >= 1, 60_000, 'the run with the never-exiting command to end')
  assert.ok(seen.hangResult, 'the run_command tool call must have returned a result')
  assert.match(String(seen.hangResult), /moved to the background \(it was NOT stopped\)/)
  assert.ok(seen.tookMs < 30_000, `returned after ${seen.tookMs}ms (foreground timeout 3s)`)
  const hangId = /job-[0-9a-f]{8}/.exec(String(seen.hangResult))[0]
  step(`never-exiting command: tool call returned after ${(seen.tookMs / 1000).toFixed(1)}s with ${hangId}; the agent finished its turn`)

  let jobs = await win.evaluate((id) => window.forge.listJobs(id), sid)
  const hang = jobs.find((j) => j.id === hangId)
  assert.equal(hang.status, 'running')
  assert.equal(hang.background, true)
  assert.ok(isAlive(hang.pid), 'the process keeps running in the background')
  await until(async () => (await win.evaluate((j) => window.forge.jobOutput(j), hangId)).text.includes('hang-started'), 15_000, 'live output')
  step('job is still running in the background, live output is readable')

  if (process.platform === 'darwin') {
    const oldWindow = win
    const eventsBefore = await win.evaluate(() => window.__ev)
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), false, 'the close button hides the Mac window')
    assert.ok(isAlive(hang.pid), 'closing the window keeps the background command running')
    await app.evaluate(({ app }) => app.emit('activate'))
    await until(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), 5000, 'Dock activation to show Forge')
    assert.equal(win, oldWindow, 'Dock reopening retains the renderer and active subscriptions')
    assert.deepEqual(await win.evaluate(() => window.__ev), eventsBefore, 'reopening preserves in-flight renderer state')
    assert.equal((await win.evaluate((id) => window.forge.listJobs(id), sid)).find((j) => j.id === hangId).status, 'running')
    step('Mac close/reopen preserves the live renderer and running job')
  }

  // the UI shows it in the Jobs tab
  await win.click('[data-testid="jobs-tab"]').catch(() => undefined)
  await win.waitForSelector(`[data-job-id="${hangId}"]`, { timeout: 10_000 }).catch(() => undefined)
  await win.screenshot({ path: join(shots, 'packaged-jobs-tab.png') })

  // stop it from the UI API: the process tree is killed
  const killed = await win.evaluate((j) => window.forge.killJob(j), hangId)
  assert.equal(killed.status, 'cancelled')
  await until(() => !isAlive(hang.pid), 15_000, 'the killed process to exit')
  step('killing the job terminates its process tree')

  // a background job finishing while the agent is idle resumes it with a notification
  const before = await runEnds()
  await win.evaluate(({ id }) => window.forge.send(id, 'Please run the build in the background'), { id: sid })
  await until(async () => (await runEnds()) >= before + 2, 60_000, 'the automatic follow-up run after the job finished')
  const done = seen.notifications.filter((n) => n.includes('bg-finished'))
  assert.equal(done.length, 1, 'exactly one notification for the finished background job')
  assert.match(done[0], /status="completed"/)
  assert.equal(seen.notifications.filter((n) => n.includes(hangId)).length, 1, 'the cancelled job was reported once (with the next message)')
  await sleep(1000)
  assert.equal(await runEnds(), before + 2, 'no extra runs')
  step('background job completion notified the idle agent automatically (exactly one follow-up run; each result delivered once)')

  // quitting stops anything still running
  await win.evaluate(({ id }) => window.forge.send(id, 'Please start a server'), { id: sid })
  const before2 = Date.now()
  await until(async () => (await win.evaluate((id) => window.forge.listJobs(id), sid)).some((j) => j.status === 'running' && j.startedAt >= before2 - 1000), 30_000, 'a second running job')
  jobs = await win.evaluate((id) => window.forge.listJobs(id), sid)
  const pids = jobs.filter((j) => j.status === 'running').map((j) => j.pid)
  await app.close()
  await until(() => pids.every((p) => !isAlive(p)), 15_000, 'jobs to be stopped when Forge quits')
  step('quitting Forge stops running jobs (no orphaned processes)')

  // restart: never reported as still running
  const again = await launch(userData)
  await again.win.waitForLoadState('domcontentloaded')
  const after = await again.win.evaluate((id) => window.forge.listJobs(id), sid)
  assert.equal(await again.win.evaluate(() => window.forge.getSettings().then((s) => s.hasApiKey)), true, 'encrypted profile remains readable after restart')
  assert.ok(after.length >= 3 && after.every((j) => j.status !== 'running'), 'no job claims to be running after a restart')
  step(`after restart: ${after.length} jobs, none falsely "running" (${[...new Set(after.map((j) => j.status))].join(', ')})`)
  await again.app.close()
  console.log('PACKAGED RELIABILITY SMOKE TEST PASSED')
} catch (e) {
  console.error('PACKAGED RELIABILITY SMOKE TEST FAILED:', e)
  process.exitCode = 1
} finally {
  // never leave the app (or this script) running after a failure
  for (const a of launched) await Promise.race([a.close().catch(() => undefined), sleep(10_000)])
  mock.server.close()
  setTimeout(() => process.exit(process.exitCode ?? 0), 500).unref()
}
