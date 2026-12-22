// End-to-end UI test: launches the built Electron app against the mock API,
// drives it like a user and saves screenshots to e2e/screenshots.
// Run: npm run build && xvfb-run -a node e2e/ui.e2e.mjs
import { _electron as electron } from 'playwright-core'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import electronPath from 'electron'
import { startMockApi } from './mock-api.mjs'
import { verifyMacBrowserShortcuts } from './browser-shortcuts.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const shots = join(here, 'screenshots')
mkdirSync(shots, { recursive: true })

const userData = mkdtempSync(join(tmpdir(), 'forge-e2e-data-'))
const project = mkdtempSync(join(tmpdir(), 'forge-e2e-proj-'))
const mock = await startMockApi()

async function launch(dataDir = userData) {
  const app = await electron.launch({
    executablePath: electronPath,
    args: [join(root, 'out/main/index.js'), ...(process.platform === 'linux' ? ['--password-store=basic', '--no-sandbox'] : [])],
    env: {
      ...process.env,
      FORGE_USER_DATA: dataDir,
      FORGE_API_BASE_URL: `http://127.0.0.1:${mock.port}`,
      FORGE_E2E_PROJECT_DIR: project,
      // Linux CI has no keyring; Windows DPAPI and macOS Keychain are exercised for real.
      ...(process.platform === 'linux' ? { FORGE_E2E_TEST_KEYSTORE: '1' } : {})
    }
  })
  const win = await app.firstWindow()
  await win.setViewportSize({ width: 1480, height: 920 })
  win.on('console', (m) => m.type() === 'error' && console.log('[renderer error]', m.text()))
  win.on('pageerror', (e) => console.log('[pageerror]', e.message))
  return { app, win }
}

const step = (s) => console.log(`✓ ${s}`)

// App.tsx opens the side panel at startup only if the window is at least 1280px
// wide at the first render. Whether setViewportSize() in launch() lands before
// that render is a race (and a small CI display opens the window narrower), so
// the panel can start closed, e.g. it failed on a Windows runner: open it.
async function ensureSidePanel() {
  if (await win.locator('.side-panel').count()) return
  console.log('  (side panel was closed at startup; opening it)')
  await win.click('button[title^="Toggle side panel ("]')
  await win.waitForSelector('.side-panel')
}

let { app, win } = await launch()
const forgeAppName = await app.evaluate(({ app }) => app.getName())
await win.waitForSelector('.modal', { timeout: 15000 })
const fontFaces = await win.evaluate(async () => {
  const descriptions = [300, 350, 400, 500, 600, 650, 700, 800].map((weight) => `${weight} 14px "Forge Sans"`)
  descriptions.push('400 14px "Forge Mono"', 'italic 400 14px "Forge Mono"')
  return Promise.all(descriptions.map(async (description) => {
    const faces = await document.fonts.load(description, 'Forge ABC xyz 0123')
    return { description, loaded: faces.length > 0 && faces.every((face) => face.status === 'loaded') }
  }))
})
assert.ok(fontFaces.every((font) => font.loaded), `bundled fonts failed to load: ${JSON.stringify(fontFaces)}`)
for (const license of ['Selawik-LICENSE.txt', 'CascadiaCode-OFL.txt']) {
  assert.ok(existsSync(join(root, 'out/renderer/font-licenses', license)), `missing bundled font license: ${license}`)
}
if (process.platform === 'darwin') {
  const header = await win.locator('.titlebar.mac').evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    brandLeft: element.querySelector('.brand').getBoundingClientRect().left
  }))
  assert.equal(header.height, 40, 'Mac uses the same 40px application header')
  assert.ok(header.brandLeft >= 88, 'brand clears the native traffic lights')
}
step('bundled fonts load without OS font dependencies; redistribution licenses are packaged')
step('settings opens automatically when no API key is saved')
await win.screenshot({ path: join(shots, '01-settings-first-run.png') })

await win.fill('input[placeholder="sk-ant-api03-…"]', 'sk-ant-api03-e2e-test-key-0000000000')
await win.click('button:has-text("Save & test")')
await win.waitForSelector('.test-result.ok', { timeout: 15000 })
assert.match(await win.textContent('.test-result.ok'), /Key works/)
step('API key saved (encrypted) and tested')
await win.screenshot({ path: join(shots, '02-key-saved.png') })
const keyFiles = readdirSync(join(userData, 'profile-keys'))
assert.equal(keyFiles.length, 1, 'one encrypted key file for the first profile')
assert.ok(!readFileSync(join(userData, 'profile-keys', keyFiles[0])).toString('utf8').includes('sk-ant'), 'key must not be stored in plaintext')
assert.ok(!readFileSync(join(userData, 'api-profiles.json'), 'utf8').includes('e2e-test-key'), 'profile metadata must not contain the key')
await win.keyboard.press('Escape')

await win.waitForSelector('.welcome')
await win.screenshot({ path: join(shots, '03-welcome.png') })
await win.click('.chip:has-text("Choose project folder")')
await win.waitForSelector(`.chip:has-text("${basename(project)}")`)
step('project folder selected')

await win.fill('.composer textarea', 'Create a hello world Python script')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('.approval', { timeout: 15000 })
step('approval requested for write_file with a diff preview')
assert.match(await win.textContent('.approval'), /Hello from Forge/)
await win.screenshot({ path: join(shots, '04-approval.png') })
await win.click('.approval button:has-text("Approve")')

await win.waitForSelector('text=Run it with', { timeout: 15000 })
await win.waitForSelector('.send-btn:not(.stop)')
step('agent loop completed: tool results fed back, final answer streamed')
assert.equal(readFileSync(join(project, 'hello.py'), 'utf8'), 'print("Hello from Forge")\n')
step('file actually written to the project')
await win.waitForSelector('.usage-line:has-text("3 requests")')
assert.equal(await win.textContent('.session-title'), 'Create a hello world Python script')
step('per-turn usage line and session title shown')
await win.waitForTimeout(600)
await win.screenshot({ path: join(shots, '05-conversation.png') })

// The real request shape the SDK sent
const first = mock.requests.find((r) => r.params.stream)
assert.equal(first.params.model, 'claude-opus-5-5')
assert.deepEqual(first.params.thinking, { type: 'adaptive', display: 'summarized', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
assert.deepEqual(first.params.output_config, { effort: 'high' })
assert.equal(first.params.fallbacks, 'default')
assert.match(first.headers['anthropic-beta'], /server-side-fallback-2026-07-01/)
assert.ok(first.params.tools.every((t) => t.eager_input_streaming === true))
const third = mock.requests.filter((r) => r.params.stream)[1]
assert.equal(third.params.messages[1].content[0].type, 'thinking', 'thinking block replayed')
assert.equal(third.params.messages[1].content[0].signature, 'mock-signature', 'signature preserved')
step('request shape verified (adaptive thinking, effort, fallbacks, eager tool streaming, thinking replay)')

// Stop mid-stream, then Continue (which then runs a command after approval)
await win.fill('.composer textarea', 'Explain something slowly')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('.md.cursor', { timeout: 15000 })
await win.waitForTimeout(500)
await win.click('.send-btn.stop')
await win.waitForSelector('.notice:has-text("Stopped")', { timeout: 15000 })
await win.waitForSelector('button:has-text("Continue")')
await win.waitForSelector('text=stopped by user')
step('stop interrupts a streaming response, keeps the partial text and offers Continue')
await win.screenshot({ path: join(shots, '05b-stopped.png') })
await win.click('button:has-text("Continue")')
await win.waitForSelector('.approval:has-text("run a command")', { timeout: 15000 })
await win.screenshot({ path: join(shots, '05c-command-approval.png') })
await win.keyboard.press('y')
await win.waitForSelector('text=Command finished; all good.', { timeout: 15000 })
await win.click('.tool:has-text("echo forge-command-output") .tool-head')
await win.waitForSelector('.tool-body:has-text("[exit code: 0]")')
step('continue resumed; run_command approved with the keyboard and its output shown')
await win.screenshot({ path: join(shots, '05d-command-output.png') })

await ensureSidePanel()
await win.click('.tab:has-text("Usage")')
await win.waitForSelector('.stat-card')
await win.screenshot({ path: join(shots, '06-usage.png') })
await win.click('.tab:has-text("Changes")')
await win.waitForSelector('.file-row:has-text("hello.py")')
await win.screenshot({ path: join(shots, '07-changes.png') })
step('usage and changes panels render')

// rename via double-click
await win.dblclick('.session-item.active')
await win.fill('.session-item.active input', 'Hello script')
await win.keyboard.press('Enter')
await win.waitForSelector('.session-item.active:has-text("Hello script")')
step('session renamed')

await app.close()
;({ app, win } = await launch())
await win.waitForSelector('.session-item:has-text("Hello script")', { timeout: 15000 })
await win.waitForSelector('text=Run it with')
step('session and history restored after restart')
await win.screenshot({ path: join(shots, '08-after-restart.png') })

// new session + delete it
await win.click('.btn-new')
await win.waitForSelector('.welcome')
const count = await win.locator('.session-item').count()
assert.equal(count, 2)
win.once('dialog', (d) => d.accept())
await win.hover('.session-item.active')
await win.click('.session-item.active button[title="Delete"]')
await win.waitForFunction(() => document.querySelectorAll('.session-item').length === 1)
step('session created and deleted')

// ---- subagents: delegate, click the subagent to switch the central chat, come back
await win.waitForSelector('.session-item.active:has-text("Hello script")')
await win.fill('.composer textarea', 'Delegate a review of hello.py')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('text=The subagent says hello.py looks correct.', { timeout: 20000 })
const subReq = mock.requests.find((r) => r.params.stream && (r.params.system ?? []).some((b) => b.text.includes('You are a subagent')))
assert.equal(subReq.params.model, 'claude-sonnet-5-5', 'the main agent picked an allowed model for the subagent')
assert.ok(subReq.params.tools.some((t) => t.name === 'write_file'), 'subagents inherit the edit tools')
assert.ok(!subReq.params.tools.some((t) => t.name === 'ask_user_question'), 'subagents never get ask_user_question')
await win.waitForSelector('.tool-agent:has-text("Open conversation")')
step('main agent delegated to a Sonnet subagent and used its report')
await ensureSidePanel()
await win.click('.tab:has-text("Subagents")')
await win.waitForSelector('[data-testid="subagent-list"] .agent-row:has-text("Review hello.py")')
await win.waitForSelector('.agent-row:has-text("Review hello.py") [data-status="completed"]')
await win.screenshot({ path: join(shots, '09-subagents-tab.png') })
step('Subagents tab lists the subagent with model, status, duration and cost')
await win.click('.agent-row:has-text("Review hello.py")')
await win.waitForSelector('[data-testid="subagent-banner"] >> text=Return to Main Agent')
await win.waitForSelector('.chat-scroll.agent-view >> text=Review: hello.py looks correct. No bugs found.')
await win.waitForSelector('.chat-scroll.agent-view >> text=Instructions from the main agent')
await win.waitForSelector('.chat-scroll.agent-view .tool:has-text("hello.py")')
assert.equal(await win.locator('.chat-scroll.agent-view >> text=The subagent says hello.py looks correct.').count(), 0, 'the main conversation is replaced, not mixed in')
await win.waitForSelector('.composer textarea[placeholder*="viewing a subagent"]')
await win.screenshot({ path: join(shots, '10-subagent-conversation.png') })
step('clicking the subagent replaces the central chat with its own conversation')
await win.click('.tab:has-text("Changes")')
await win.waitForSelector('.panel-scope:has-text("Review hello.py")')
await win.waitForSelector('text=This subagent has not edited any files.')
await win.click('.tab:has-text("Usage")')
await win.waitForSelector('.stat-card:has-text("This subagent")')
await win.waitForSelector('.kv:has-text("Claude Sonnet 5.5")')
await win.click('.tab:has-text("Git")')
await win.waitForSelector('text=Git activity by this subagent')
await win.screenshot({ path: join(shots, '11-subagent-usage.png') })
step('Changes, Git and Usage show the selected subagent')
await win.click('button:has-text("Return to Main Agent")')
await win.waitForSelector('[data-testid="subagent-banner"]', { state: 'detached' })
await win.waitForSelector('text=The subagent says hello.py looks correct.')
await win.click('.tab:has-text("Changes")')
await win.waitForSelector('.file-row:has-text("hello.py")')
step('Return to Main Agent restores the main conversation and panels')
// the task card links to the same conversation
await win.click('.tool-agent button:has-text("Open conversation")')
await win.waitForSelector('[data-testid="subagent-banner"]')
await win.click('button:has-text("Return to Main Agent")')
await win.waitForSelector('[data-testid="subagent-banner"]', { state: 'detached' })

// ---- ask_user_question
await win.fill('.composer textarea', 'Ask me something about the script')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('[data-testid="question-card"]', { timeout: 15000 })
assert.match(await win.textContent('[data-testid="question-card"]'), /Which language should the script use\?/)
await win.click('[data-testid="question-card"] button:has-text("Submit")')
await win.waitForSelector('.q-error:has-text("Please answer")')
await win.screenshot({ path: join(shots, '12-question-card.png') })
await win.click('.q-option:has-text("Python")')
await win.click('.q-option:has-text("Tests")')
await win.click('[data-testid="question-card"] button:has-text("Submit")')
await win.waitForSelector('[data-testid="question-card"]', { state: 'detached' })
await win.waitForSelector('text=You chose Python.', { timeout: 15000 })
step('question card validates, submits once and resumes the run')

// ---- todos: written only by Claude, shown in the chat, the composer pill and the Todos tab
await win.fill('.composer textarea', 'Plan the refactor of hello.py')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('text=Halfway through the plan.', { timeout: 15000 })
await win.waitForSelector('[data-testid="todo-pill"]:has-text("Extracting greet()")')
assert.match(await win.textContent('[data-testid="todo-pill"]'), /1\/3/)
await win.waitForSelector('.tool-title:has-text("Updated plan")')
await win.click('[data-testid="todo-pill"]')
await win.waitForSelector('[data-testid="todos-panel"] .todo-item.completed:has-text("Read hello.py")')
await win.waitForSelector('[data-testid="todos-panel"] .todo-item.in_progress:has-text("Extracting greet()")')
assert.equal(await win.locator('[data-testid="todos-panel"] input, [data-testid="todos-panel"] button').count(), 0, 'the todo list is read-only for the user')
await win.screenshot({ path: join(shots, '12a-todos.png') })
await win.fill('.composer textarea', 'Finish the plan')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('text=Plan complete.', { timeout: 15000 })
await win.waitForSelector('[data-testid="todo-pill"]', { state: 'detached' })
assert.match(await win.textContent('[data-testid="todos-tab"]'), /3\/3/)
step('todos: Claude plans and ticks items off; pill, chat card and read-only Todos tab follow')

// ---- background command job: same approval as foreground, live status in the chat, Jobs tab, auto-continue
await win.fill('.composer textarea', 'Start a background build')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('.approval:has-text("in the background")', { timeout: 15000 })
assert.ok(await win.locator('select[aria-label="API profile"]').isDisabled(), 'the API profile cannot be switched while the session runs')
await win.click('.approval button:has-text("Approve")')
await win.waitForSelector('text=Started the build in the background.', { timeout: 15000 })
await win.waitForSelector('[data-testid="job-chip"]:has-text("job running")', { timeout: 10000 })
await win.screenshot({ path: join(shots, '12b-job-running.png') })
step('a background command needs the same approval and shows its live status in the conversation')
// the finished job wakes the idle main agent, which reacts to the notification
await win.waitForSelector('text=The background build finished.', { timeout: 30000 })
await win.waitForSelector('[data-testid="job-chip"]:has-text("job completed")')
await win.waitForSelector('[data-testid="job-chip"]:has-text("exit 0")')
await win.waitForSelector('.sys-note:has-text("completed")')
await win.click('[data-testid="job-chip"] button:has-text("Output")')
await win.waitForSelector('[data-testid="job-list"] .job-row:has-text("build-done")')
await win.click('[data-testid="job-list"] .job-row .job-row-head')
await win.waitForSelector('.job-output:has-text("build-done")')
await win.screenshot({ path: join(shots, '12c-jobs-tab.png') })
step('the finished job notified the idle agent (auto-continue); the Jobs tab shows its output')

// ---- nested subagents: breadcrumbs and navigation between levels
await win.fill('.composer textarea', 'Nested delegation demo')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('text=Nested delegation finished.', { timeout: 30000 })
await win.click('.tab:has-text("Subagents")')
await win.waitForSelector('[data-testid="subagent-list"] .agent-row:has-text("Inner checker")')
await win.click('.agent-row:has-text("Outer planner")')
await win.waitForSelector('.chat-scroll.agent-view >> text=Outer planner done; the inner checker reported back.')
await win.click('.chat-scroll.agent-view .tool-agent button:has-text("Open conversation")')
await win.waitForSelector('.chat-scroll.agent-view >> text=Inner check complete: hello.py exists.')
const crumbs = (await win.textContent('[data-testid="subagent-banner"] .crumbs')).replace(/\s+/g, ' ')
assert.match(crumbs, /Main agent.*Outer planner.*Inner checker/, 'breadcrumbs show the full agent path')
await win.click('.tab:has-text("Usage")')
await win.waitForSelector('[data-testid="agent-usage-by-model"]:has-text("Claude Haiku 5.5")')
await win.screenshot({ path: join(shots, '12d-nested-subagent.png') })
await win.click('[data-testid="subagent-banner"] .crumb:has-text("Outer planner")')
await win.waitForSelector('.chat-scroll.agent-view >> text=Outer planner done; the inner checker reported back.')
await win.waitForSelector('.panel-section:has-text("Nested subagents") >> text=Inner checker')
await win.click('[data-testid="subagent-banner"] .crumb:has-text("Main agent")')
await win.waitForSelector('[data-testid="subagent-banner"]', { state: 'detached' })
await win.waitForSelector('text=Nested delegation finished.')
step('nested subagents: breadcrumbs navigate between levels; per-agent usage by model and nested rollup')

// ---- a second API profile; switch the idle session to it and see usage attributed per profile
await win.click('button[title^="Settings ("]')
await win.click('.settings-tab[data-tab="profiles"]')
await win.click('button:has-text("Add profile")')
await win.fill('.profile-name-input', 'Work')
await win.fill('.key-card input[placeholder="sk-ant-api03-…"]', 'sk-ant-api03-e2e-test-key-0000000000')
await win.click('.key-card button:has-text("Save & test")')
await win.waitForSelector('[data-testid="profile-card"]:has-text("Work")', { timeout: 15000 })
await win.keyboard.press('Escape')
const workId = await win.locator('select[aria-label="API profile"] option', { hasText: 'Work' }).getAttribute('value')
await win.selectOption('select[aria-label="API profile"]', workId)
await win.waitForFunction((id) => document.querySelector('select[aria-label="API profile"]')?.value === id, workId)
await win.fill('.composer textarea', 'Profile check')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('text=Profile check done.', { timeout: 15000 })
await win.click('.tab:has-text("Usage")')
await win.waitForSelector('[data-testid="session-usage-by-profile"]:has-text("Work")')
await win.waitForSelector('[data-testid="session-usage-by-profile"]:has-text("Personal")')
await win.screenshot({ path: join(shots, '12e-usage-by-profile.png') })
step('second API profile added; idle session switched to it; usage split by profile')

// ---- settings sections
await win.click('button[title^="Settings ("]')
await win.click('.settings-tab[data-tab="profiles"]')
await win.waitForSelector('[data-testid="profile-card"]:has-text("Personal")')
await win.click('.settings-tab[data-tab="subagents"]')
await win.waitForSelector('[data-testid="subagent-settings"] .check-chip:has-text("Claude Opus 5.5")')
await win.screenshot({ path: join(shots, '13-settings-subagents.png') })
await win.click('.settings-tab[data-tab="mcp"]')
await win.click('button:has-text("Add MCP server")')
await win.click('.mcp-form button:has-text("K2 MCPGateway")')
await win.waitForSelector('.mcp-form >> text=X-Gateway-Token')
await win.screenshot({ path: join(shots, '14-settings-mcp-k2.png') })
await win.click('.mcp-form button:has-text("Cancel")')
await win.click('.settings-tab[data-tab="plugins"]')
await win.waitForSelector('[data-testid="plugin-settings"]')
await win.screenshot({ path: join(shots, '15-settings-plugins.png') })
await win.keyboard.press('Escape')
step('settings: API profiles, subagents, MCP (K2 preset) and plugins sections render')

// ---- the settings dialog keeps one size on every tab
await win.click('button[title^="Settings ("]')
let modalBox = null
for (const t of ['general', 'profiles', 'subagents', 'commands', 'mcp', 'computer', 'plugins', 'phone']) {
  await win.click(`.settings-tab[data-tab="${t}"]`)
  await win.waitForTimeout(350) // open/tab animations
  const b = await win.locator('.modal.wide').boundingBox()
  const r = { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }
  if (!modalBox) modalBox = r
  else assert.deepEqual(r, modalBox, `settings dialog changed size/position on the "${t}" tab`)
}
await win.click('.settings-tab[data-tab="computer"]')
await win.waitForSelector('[data-testid="cu-state"]')
await win.waitForSelector('button:has-text("Generate pairing code")')
await win.waitForSelector('button:has-text("Open chrome://extensions")')
await win.waitForFunction(() => document.querySelector('[data-testid="cu-ext-path"]')?.value)
assert.match(await win.inputValue('[data-testid="cu-ext-path"]'), /chrome-extension$/, 'extension folder shown')
// Exercise the real clipboard without starting an engine or requesting desktop
// permissions. These are the same log events delivered by the engine supervisor.
const diagnosticLines = ['Starting the engine on 127.0.0.1:8796…', 'Python load failed: example signing diagnostic\nThe engine exited (code 255).']
await app.evaluate(({ BrowserWindow }, lines) => {
  const target = BrowserWindow.getAllWindows()[0]
  for (const line of lines) target.webContents.send('cu:log', line)
}, diagnosticLines)
await win.click('[data-testid="cu-show-log"]')
await win.waitForSelector('[data-testid="cu-log"]:has-text("example signing diagnostic")')
const displayedLog = await win.textContent('[data-testid="cu-log"]')
assert.ok(displayedLog.endsWith(diagnosticLines.join('\n')), 'complete multiline diagnostics are displayed')
await win.click('[data-testid="cu-copy-log"]')
await win.waitForSelector('[data-testid="cu-copy-log"]:has-text("Copied")')
const clipboardLog = await app.evaluate(({ clipboard }) => clipboard.readText())
// Windows' native text clipboard converts line endings to CRLF. Compare the
// complete contents after that OS-defined conversion, preserving every line.
assert.equal(process.platform === 'win32' ? clipboardLog.replace(/\r\n/g, '\n') : clipboardLog,
  displayedLog, 'Copy log preserves the complete displayed log in the system clipboard')
await win.click('[data-testid="cu-show-log"]')
step('Computer use Copy log writes complete diagnostics to the real system clipboard')
await win.screenshot({ path: join(shots, '16-settings-computer-use.png') })
await win.keyboard.press('Escape')
step('settings: the dialog keeps its size on every tab; Computer use tab with Chrome setup renders')

// ---- the side panel can be resized by dragging its left edge, and the width is remembered
await win.waitForSelector('.modal-backdrop', { state: 'detached' })
await ensureSidePanel()
await win.waitForTimeout(400) // panel open animation
const panelW = async () => Math.round((await win.locator('.side-panel').boundingBox()).width)
const before = await panelW()
const handle = await win.locator('[data-testid="panel-resizer"]').boundingBox()
await win.mouse.move(handle.x + handle.width / 2, handle.y + 200)
await win.mouse.down()
await win.mouse.move(handle.x + handle.width / 2 - 150, handle.y + 200, { steps: 8 })
await win.mouse.up()
await win.waitForTimeout(300)
const after = await panelW()
assert.ok(Math.abs(after - (before + 150)) <= 4, `panel widened by the drag (${before} → ${after})`)
await win.screenshot({ path: join(shots, '17-side-panel-resized.png') })

await app.close()
;({ app, win } = await launch())
await win.waitForSelector('.session-item')
await win.waitForTimeout(1000)
await ensureSidePanel()
await win.waitForTimeout(400)
assert.ok(Math.abs((await panelW()) - after) <= 4, 'panel width remembered after a restart')
step('side panel: drag to resize, width persists across restarts')

if (process.platform === 'darwin') {
  await verifyMacBrowserShortcuts(win, join(root, '.tmp/macos-engine/venv/bin/python'))
  step('real Chromium executes Mac browser editing, clipboard and navigation shortcuts')
  const invokeMenu = async (label) => app.evaluate(({ Menu }, wanted) => {
    const item = Menu.getApplicationMenu()?.items.flatMap((menu) => menu.submenu?.items ?? []).find((entry) => entry.label === wanted)
    if (!item) throw new Error(`Missing native menu action: ${wanted}`)
    item.click(item)
  }, label)
  const sessionsBefore = await win.evaluate(async () => (await window.forge.listSessions()).length)
  await invokeMenu('New Session')
  await win.waitForFunction(async (count) => (await window.forge.listSessions()).length === count, sessionsBefore + 1)
  await win.keyboard.press('Meta+n')
  await win.waitForFunction(async (count) => (await window.forge.listSessions()).length === count, sessionsBefore + 2)
  await win.waitForTimeout(300)
  assert.equal(await win.evaluate(async () => (await window.forge.listSessions()).length), sessionsBefore + 2, 'menu and Command-N each create exactly one session')
  await invokeMenu('Settings…')
  await win.waitForSelector('.modal')
  await win.keyboard.press('Escape')
  await win.waitForSelector('.modal-backdrop', { state: 'detached' })
  const wasVisible = await win.locator('.side-panel').count() > 0
  await invokeMenu('Toggle Side Panel')
  await win.waitForFunction((visible) => Boolean(document.querySelector('.side-panel')) === visible, !wasVisible)
  await win.waitForTimeout(300)
  assert.equal(await win.locator('.side-panel').count() > 0, !wasVisible, 'native menu toggles the panel exactly once')
  await invokeMenu('Toggle Side Panel')
  await win.waitForFunction((visible) => Boolean(document.querySelector('.side-panel')) === visible, wasVisible)
  step('native Mac menu actions and Command-N preserve the shared UI behavior without duplicate actions')
}

await app.close()

// ---- upgrading an older Forge: single legacy key, old settings, sessions and usage
const legacyData = mkdtempSync(join(tmpdir(), 'forge-e2e-legacy-'))
const legacyKey = 'sk-ant-api03-e2e-test-key-0000000000'
if (process.platform !== 'linux') {
  // Real DPAPI/Keychain, written by Electron safeStorage like Forge 1.0.x did
  const r = spawnSync(electronPath, [join(here, 'legacy-key.cjs'), legacyData, legacyKey, forgeAppName], { stdio: 'inherit' })
  assert.equal(r.status, 0, 'legacy key helper failed')
} else {
  writeFileSync(join(legacyData, 'api-key.bin'), `forge-test:${Buffer.from(legacyKey).toString('base64')}`)
}
const legacyBytes = readFileSync(join(legacyData, 'api-key.bin'))
writeFileSync(join(legacyData, 'settings.json'), JSON.stringify({ defaultModel: 'claude-opus-5-5', defaultEffort: 'high', approvalMode: 'ask', refusalFallback: true, subagentModel: 'claude-haiku-5-5', subagentEffort: 'low', maxStepsPerRun: 80, limitPerSession: 0, limitDaily: 0, limitMonthly: 0, lastProjectDir: project, remote: { enabled: false, port: 47821 } }))
mkdirSync(join(legacyData, 'sessions'))
const oldId = '0d4f2a6c-1b3e-4f5a-9c7d-2e8b6a4c1f0d'
writeFileSync(join(legacyData, 'sessions', `${oldId}.json`), JSON.stringify({ id: oldId, title: 'Old session from 1.0', createdAt: Date.now() - 86400000, updatedAt: Date.now() - 86400000, projectDir: project, model: 'claude-opus-5-5', effort: 'high', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello from the old version' }] }, { role: 'assistant', content: [{ type: 'text', text: 'Answer saved by Forge 1.0.' }] }], toolMeta: {}, usage: [{ index: 1, model: 'claude-opus-5-5', usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 0.014, stopReason: 'end_turn' }], lastStop: 'completed' }))
writeFileSync(join(legacyData, 'usage.jsonl'), JSON.stringify({ ts: Date.now(), sessionId: oldId, model: 'claude-opus-5-5', usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 0.014 }) + '\n')
;({ app, win } = await launch(legacyData))
await win.waitForSelector('[data-testid="migration-prompt"]', { timeout: 15000 })
assert.match(await win.textContent('[data-testid="migration-prompt"]'), /We noticed you already have a saved API key from an older version of Forge, but it doesn't have a name yet\. What would you like to name it\?/)
assert.match(await win.textContent('[data-testid="migration-prompt"]'), /sk-ant-api…0000/)
await win.screenshot({ path: join(shots, '16-migration-prompt.png') })
await win.fill('[data-testid="migration-prompt"] input', 'Voidcraft')
await win.click('[data-testid="migration-prompt"] button:has-text("Save name")')
await win.waitForSelector('[data-testid="migration-prompt"]', { state: 'detached' })
await win.waitForSelector('.session-item:has-text("Old session from 1.0")')
await win.waitForSelector('text=Answer saved by Forge 1.0.')
await win.waitForSelector('.key-status:has-text("Voidcraft")')
assert.ok(readFileSync(join(legacyData, 'api-key.bin')).equals(legacyBytes), 'the legacy key file is left untouched')
step('upgrade: legacy key imported without re-entry, named via the one-time prompt; old sessions kept')
// the imported key works without being entered again
await win.fill('.composer textarea', 'Delegate a review after the upgrade')
await win.waitForSelector('.send-btn:not(.stop):enabled')
await win.keyboard.press('Enter')
await win.waitForSelector('text=The subagent says hello.py looks correct.', { timeout: 20000 })
await win.click('button[title^="Settings ("]')
await win.click('.settings-tab[data-tab="subagents"]')
assert.equal(await win.inputValue('[aria-label="Same-provider default model"]'), 'claude-haiku-5-5', 'old subagent model carried over')
await win.keyboard.press('Escape')
await app.close()
;({ app, win } = await launch(legacyData))
await win.waitForSelector('.session-item:has-text("Old session from 1.0")', { timeout: 15000 })
await win.waitForTimeout(800)
assert.equal(await win.locator('[data-testid="migration-prompt"]').count(), 0, 'the naming prompt is one-time')
step('upgrade: the imported key works, the old subagent model carried over, and the prompt does not return')
await app.close()

mock.server.close()
assert.ok(existsSync(join(shots, '05-conversation.png')))
console.log('\nE2E PASSED')
