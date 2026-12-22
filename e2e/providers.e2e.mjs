// Real SDK + Electron + renderer + OS keystore, on Windows and Intel macOS as well as Linux CI.
import { _electron as electron } from 'playwright-core'
import electronPath from 'electron'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import http from 'node:http'
import { startMockApi } from './mock-api.mjs'
import { startMockOpenAI } from './mock-openai.mjs'
import { electronTestArgs, packagedExecutable } from './platform.mjs'

const packaged = process.argv.includes('--packaged')
const data = mkdtempSync(join(tmpdir(), 'forge-providers-'))
const project = mkdtempSync(join(tmpdir(), 'forge-providers-project-'))
writeFileSync(join(project, 'hello.py'), 'print("Hello")\n')
const claude = await startMockApi(); const openai = await startMockOpenAI()
// The two official price pages; they gain the new models together with the model lists below.
let prices = { anthropic: '', openai: '' }
const priceServer = http.createServer((req, res) => {
  const text = prices[req.url.slice(1)]
  assert.ok(!req.headers.authorization && !req.headers['x-api-key'], 'price downloads must not carry a key')
  res.writeHead(text ? 200 : 404, { 'content-type': 'text/markdown' }); res.end(text ?? '')
})
await new Promise(resolve => priceServer.listen(0, '127.0.0.1', resolve))
let app
async function launch() {
  app = await electron.launch({ executablePath: packaged ? packagedExecutable() : electronPath,
    args: [...(packaged ? [] : [resolve('out/main/index.js')]), ...electronTestArgs()],
    env: { ...process.env, FORGE_USER_DATA: data, FORGE_E2E_PROJECT_DIR: project,
      FORGE_API_BASE_URL: `http://127.0.0.1:${claude.port}`, FORGE_OPENAI_API_BASE_URL: `http://127.0.0.1:${openai.port}/v1`,
      FORGE_PRICING_BASE_URL: `http://127.0.0.1:${priceServer.address().port}`,
      ...(process.platform === 'linux' && !packaged ? { FORGE_E2E_TEST_KEYSTORE: '1' } : {}) }
  })
  const win = await app.firstWindow(); await win.setViewportSize({ width: 1480, height: 920 }); return win
}
async function until(check) {
  const deadline = Date.now() + 25000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for provider state')
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}
async function idle(win) { await win.waitForSelector('.send-btn:not(.stop)', { timeout: 20000 }) }
async function send(win, text, final) {
  await win.fill('.composer textarea', text); await win.keyboard.press('Enter')
  await win.waitForSelector(`text=${final}`, { timeout: 25000 }); await idle(win)
}
try {
  let win = await launch()
  await win.waitForSelector('[aria-label="API provider"]')
  await win.selectOption('[aria-label="API provider"]', 'openai')
  await win.fill('.profile-name-input', 'Codex personal')
  await win.fill('input[placeholder="sk-proj-…"]', 'sk-proj-e2e-openai-1234567890')
  await win.click('button:has-text("Save & test")')
  await win.waitForSelector('.test-result.ok', { timeout: 20000 })
  assert.match(await win.textContent('.test-result.ok'), /OpenAI key works/)
  const initial = await win.evaluate(() => window.forge.getSettings())
  const codexId = initial.profiles.find(p => p.provider === 'openai').id
  assert.ok(!readFileSync(join(data, 'profile-keys', `${codexId}.bin`)).toString().includes('sk-proj-e2e'))
  const withClaude = await win.evaluate(() => window.forge.addProfile('Claude personal', 'sk-ant-api03-e2e-test-key-0000000000', 'anthropic'))
  const claudeId = withClaude.profiles.find(p => p.provider === 'anthropic').id
  await win.keyboard.press('Escape')
  await win.click('.chip:has-text("Choose project folder")')
  await win.fill('.composer textarea', 'Create with Codex'); await win.keyboard.press('Enter')
  await win.waitForSelector('.approval', { timeout: 20000 })
  await win.click('.approval button:has-text("Approve")')
  await win.waitForSelector('text=Codex task completed.', { timeout: 20000 }); await idle(win)
  assert.equal(readFileSync(join(project, 'codex.txt'), 'utf8'), 'Written through OpenAI\n')
  const first = openai.requests.find(r => r.params.stream)
  assert.equal(first.url, '/v1/responses'); assert.ok(!first.headers['x-api-key'])
  assert.ok(!('thinking' in first.params)); assert.equal(first.params.store, false)
  assert.ok(first.params.tools.some(t => t.name === 'todo_write'))
  assert.ok(first.params.tools.some(t => t.name === 'ask_user_question'))
  const sessionId = (await win.evaluate(() => window.forge.listSessions()))[0].id
  // Configure both independent routes; then verify each is used by real agent requests.
  await win.evaluate(async ({ claudeId, codexId }) => {
    const s = await window.forge.getSettings()
    await window.forge.updateSettings({ subagents: { ...s.subagents, crossProvider: {
      anthropic: { enabled: true, profileId: codexId, allowedModels: ['gpt-6.2-sol'], defaultModel: 'gpt-6.2-sol', defaultEffort: 'medium' },
      openai: { enabled: true, profileId: claudeId, allowedModels: ['claude-sonnet-5-5'], defaultModel: 'claude-sonnet-5-5', defaultEffort: 'medium' }
    } } })
  }, { claudeId, codexId })
  // Reload refreshes profile options and simultaneously verifies encrypted-key persistence.
  await app.close(); win = await launch()
  await win.waitForSelector('text=Codex task completed.')
  await win.waitForSelector('[aria-label="API profile"]:enabled')
  await win.selectOption('[aria-label="API profile"]', claudeId)
  await until(async () => (await win.evaluate(sid => window.forge.getSession(sid), sessionId)).profileId === claudeId)
  await send(win, 'Delegate to Codex', 'Codex delegation complete.')
  await win.selectOption('[aria-label="API profile"]', codexId)
  await until(async () => (await win.evaluate(sid => window.forge.getSession(sid), sessionId)).profileId === codexId)
  const oldCount = openai.requests.length
  await win.fill('.composer textarea', 'Delegate to Claude'); await win.keyboard.press('Enter')
  await win.waitForFunction(() => !document.querySelector('.send-btn.stop') && document.querySelectorAll('.md').length > 0)
  await until(async () => (await win.evaluate(sid => window.forge.listSubagents(sid), sessionId)).some(a => a.profileId === claudeId && a.status === 'completed'))
  await idle(win)
  assert.ok(openai.requests.length > oldCount)
  const resumed = openai.requests.slice(oldCount).find(r => r.params.stream)
  assert.ok(resumed)
  assert.ok(!resumed.params.input.some(item => item.phase || item.type === 'reasoning'), 'Returning from Claude must not replay old OpenAI continuation metadata')
  const children = await win.evaluate(sid => window.forge.listSubagents(sid), sessionId)
  assert.ok(children.some(a => a.profileId === claudeId && a.status === 'completed'))
  assert.ok(children.some(a => a.profileId === codexId && a.status === 'completed'))
  assert.ok(openai.requests.some(r => r.params.input?.some?.(i => i.type === 'reasoning' && i.encrypted_content)))
  assert.equal((await win.evaluate(() => window.forge.listSessions())).length, 1, 'Restart and provider switching must keep the original conversation')
  const saved = await win.evaluate(sid => window.forge.getSession(sid), sessionId)
  assert.ok(saved.messages.some(m => m.provider === 'openai' && m.native))
  assert.ok(saved.messages.some(m => m.provider === 'anthropic'))
  // Toggle settings must persist and be visible independently in the renderer.
  await win.evaluate(async () => { const s = await window.forge.getSettings(); await window.forge.updateSettings({ subagents: { ...s.subagents, crossProvider: { ...s.subagents.crossProvider, anthropic: { ...s.subagents.crossProvider.anthropic, enabled: false } } } }) })
  const updated = await win.evaluate(() => window.forge.getSettings())
  assert.equal(updated.subagents.crossProvider.anthropic.enabled, false)
  assert.equal(updated.subagents.crossProvider.openai.enabled, true)
  await win.click('button[title^="Settings ("]')
  await win.click('.settings-tab[data-tab="subagents"]')
  assert.equal(await win.locator('[data-testid="delegation-anthropic"] input[type="checkbox"]').first().isChecked(), false)
  assert.equal(await win.locator('[data-testid="delegation-openai"] input[type="checkbox"]').first().isChecked(), true)
  await win.locator('[data-testid="delegation-anthropic"] input[type="checkbox"]').first().click()
  await until(async () => (await win.evaluate(() => window.forge.getSettings())).subagents.crossProvider.anthropic.enabled)
  mkdirSync('e2e/screenshots', { recursive: true })
  await win.screenshot({ path: 'e2e/screenshots/providers-subagents.png' })
  // Two models are released while Forge is open: both must show up by themselves, first and priced.
  claude.models.push({ id: 'claude-opus-9-9', type: 'model', display_name: 'Claude Opus 9.9', created_at: '2027-01-01T00:00:00Z' })
  openai.models.push({ id: 'gpt-9.3-astra', object: 'model', created: 1_800_000_000, owned_by: 'openai' })
  prices = {
    anthropic: '| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n| :-- | :-- | :-- | :-- | :-- | :-- |\n| Claude Opus 9.9 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok | $20 / MTok |\n',
    openai: '### Standard pricing data\n\n| Model | Input | Output | Cached input |\n| --- | --- | --- | --- |\n| gpt-9.3-astra | $8.00 | $40.00 | $0.40 |\n'
  }
  await win.click('.settings-tab[data-tab="general"]')
  await win.click('[data-testid="refresh-models"]')
  await win.waitForSelector('text=Model list is up to date.', { timeout: 20000 })
  await win.keyboard.press('Escape')
  await win.waitForSelector('text=New models available', { timeout: 20000 })
  const firstOption = () => win.locator('label[title="Model"] option').first().textContent()
  await win.selectOption('[aria-label="API profile"]', codexId)
  await until(async () => (await firstOption()) === 'GPT-9.3 Astra · $8/$40 per MTok')
  await win.selectOption('[aria-label="API profile"]', claudeId)
  await until(async () => (await firstOption()) === 'Claude Opus 9.9 · $4/$20 per MTok')
  await win.selectOption('label[title="Model"] select', 'claude-opus-9-9')
  await until(async () => (await win.evaluate(sid => window.forge.getSession(sid), sessionId)).model === 'claude-opus-9-9')
  await win.screenshot({ path: 'e2e/screenshots/providers-new-models.png' })
  console.log(`✓ ${packaged ? 'Packaged' : 'Development'} provider E2E: encrypted keys, tool approval, switching, restart, both subagent routes, native reasoning`)
} catch (error) {
  if (app) {
    const win = await app.firstWindow().catch(() => null)
    console.error('Provider test state:', await win?.evaluate(async () => ({ sessions: await window.forge.listSessions(), notices: [...document.querySelectorAll('.notice')].map(n => n.textContent) })).catch(() => null))
  }
  throw error
} finally {
  await app?.close().catch(() => {}); await new Promise(resolve => claude.server.close(resolve)); await openai.close(); await new Promise(resolve => priceServer.close(resolve))
}
