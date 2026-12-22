import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, session as electronSession, shell } from 'electron'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { z } from 'zod'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { openaiStreamer } from './providers/openai'
import { selectModel } from './providers/selection'
import { ModelCatalog, pickTestModel, type CatalogDeps, type ListedModel } from './providers/catalog'
import { PRICE_URLS, fetchPriceText } from './providers/pricing'
import { EFFORTS, OPENAI_DEFAULT_MODEL, modelProvider, type Provider } from '@shared/models'
import type { AgentEvent, ApiKeyTestResult, ApprovalDecision, ApprovalRequest, ConfigChange, McpServerInput, PendingQuestion, Session, Settings } from '@shared/types'
import { SettingsStore, type SecretCipher } from './store/settings'
import { SessionStore } from './store/sessions'
import { Ledger } from './store/ledger'
import { SubagentStore } from './store/subagents'
import { Agent, describeApiError, sdkStreamer } from './agent/agent'
import { redactSecrets } from './agent/exec'
import { gitDiff, gitLog, gitStatus } from './agent/git'
import { McpStore } from './mcp/store'
import { McpManager } from './mcp/manager'
import { PluginManager } from './plugins/manager'
import { DeviceStore } from './remote/devices'
import { RemoteController } from './remote/controller'
import { answersSchema, remoteMethods, type Handlers } from './remote/methods'
import { ComputerUseEngine } from './computerUse/engine'
import { ChromePairing, findLoadedExtension, openExtensionsPage } from './computerUse/chrome'
import { MAC_PERMISSION_KINDS } from '@shared/types'
import { permissionSettingsUrl } from './computerUse/permissions'
import { initializePlatformEnvironment } from './platform/environment'

// Smoke-test hooks (used by CI/e2e only): isolated data dir.
if (process.env.FORGE_USER_DATA) app.setPath('userData', process.env.FORGE_USER_DATA)

const dataDir = (): string => app.getPath('userData')

const osCipher: SecretCipher = {
  isAvailable: () => safeStorage.isEncryptionAvailable(),
  encrypt: (plain) => safeStorage.encryptString(plain),
  decrypt: (data) => safeStorage.decryptString(data)
}

// Headless Linux CI has no keyring. Only unpackaged dev/test builds may opt into this
// obfuscating (NOT secure) store; the packaged app always uses the OS (DPAPI on Windows, the keyring on Linux).
const testCipher: SecretCipher = {
  isAvailable: () => true,
  encrypt: (plain) => Buffer.from(`forge-test:${Buffer.from(plain).toString('base64')}`),
  decrypt: (data) => Buffer.from(data.toString().replace(/^forge-test:/, ''), 'base64').toString()
}

const cipher = (): SecretCipher => (!app.isPackaged && process.env.FORGE_E2E_TEST_KEYSTORE === '1' ? testCipher : osCipher)

let settings: SettingsStore
let sessions: SessionStore
let ledger: Ledger
let subagentStore: SubagentStore
let agent: Agent
let mcpStore: McpStore
let mcp: McpManager
let plugins: PluginManager
let devices: DeviceStore
let remote: RemoteController
let mainWindow: BrowserWindow | null = null
let cuEngine: ComputerUseEngine
let cuPairing: ChromePairing
/** recent computer-use engine / install output (for Settings → Computer use) */
const cuLog: string[] = []
/** models each profile's key can use, and published prices; refreshed in the background */
let catalog: ModelCatalog
const MODEL_CHECK_MS = 6 * 60 * 60 * 1000
const MODEL_FOCUS_CHECK_MS = 15 * 60 * 1000

/** What the provider says this key can use (new models included). */
async function listModels(provider: Provider, key: string): Promise<ListedModel[]> {
  const out: ListedModel[] = []
  if (provider === 'openai') for await (const m of makeOpenAIClient(key).withOptions({ timeout: 10_000, maxRetries: 1 }).models.list()) out.push(m)
  else for await (const m of makeClient(key).withOptions({ timeout: 10_000, maxRetries: 1 }).models.list({ limit: 100 })) out.push(m)
  return out
}

/** Where to read prices. Tests that mock the provider APIs never reach the public pages. */
function priceFetcher(): CatalogDeps['fetchPrices'] {
  const mock = process.env.FORGE_PRICING_BASE_URL
  if (mock) return (source) => fetchPriceText(`${mock}/${source}`)
  if (process.env.FORGE_API_BASE_URL || process.env.FORGE_OPENAI_API_BASE_URL) return null
  return (source) => fetchPriceText(PRICE_URLS[source])
}

function makeOpenAIClient(apiKey: string): OpenAI {
  return new OpenAI({ apiKey, baseURL: process.env.FORGE_OPENAI_API_BASE_URL || 'https://api.openai.com/v1', organization: null, project: null, maxRetries: 2, timeout: 15 * 60 * 1000 })
}

function makeClient(apiKey: string): Anthropic {
  return new Anthropic({
    apiKey,
    // Never pick up ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL from the environment:
    // requests always go to the first-party API with the user's own key.
    authToken: null,
    baseURL: process.env.FORGE_API_BASE_URL || 'https://api.anthropic.com',
    maxRetries: 3,
    timeout: 15 * 60 * 1000
  })
}

function emit(sessionId: string, ev: AgentEvent): void {
  sendToWindow('agent:event', sessionId, ev)
  remote?.broadcast({ type: 'agent', sessionId, ev })
  if (ev.type === 'question_resolved') remote?.notify({ kind: 'question_resolved', sessionId, refId: ev.question.id, title: 'Forge', body: 'Question answered' })
  if (ev.type === 'approval') onApproval(sessionId, ev.request)
  if (ev.type === 'approval_resolved' && notifiedApprovals.delete(ev.requestId)) remote?.notify({ kind: 'approval_resolved', sessionId, refId: ev.requestId, title: 'Forge', body: 'Approval handled' })
}

/** Every live credential (API keys, MCP tokens / headers / env), for redaction. Main process only. */
function liveSecrets(): string[] {
  return [...settings.profiles.list().map((p) => settings.getApiKey(p.id) ?? ''), ...mcpStore.allSecretValues()].filter((s) => s.length >= 8)
}

/** approval requests that were pushed to phones (so their notification is withdrawn when handled) */
const notifiedApprovals = new Set<string>()

/**
 * An approval is waiting. Phones get a background notification only while nobody is looking at
 * Forge on the PC (the card is right there otherwise). The phone shows the same approval card
 * and the same rules apply; nothing about the request changes.
 */
function onApproval(sessionId: string, req: ApprovalRequest): void {
  if (!remote || !settings.get().remote.enabled || devices.list().length === 0) return
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) return
  notifiedApprovals.add(req.requestId)
  const who = req.agentName ? ` (${req.agentName})` : ''
  // the summary can be a full command line: never put credentials on a lock screen
  const summary = redactSecrets(req.summary, liveSecrets()).replace(/\s+/g, ' ').slice(0, 200)
  remote.notify({ kind: 'approval', sessionId, refId: req.requestId, title: 'Forge — Approval needed', body: `${summary}${who}` })
}

/** Tell every client (this window and paired phones) to reload the session list. */
function sessionsChanged(): void {
  sendToWindow('sessions:changed')
  remote?.broadcast({ type: 'sessions' })
}

/** Unpackaged runs: <repo>/resources (the app path is the repo for `electron .`, out/main for `electron out/main/index.js`). */
function devResourcesDir(): string {
  const candidates = [join(app.getAppPath(), 'resources'), join(__dirname, '..', '..', 'resources')]
  return candidates.find((d) => existsSync(join(d, 'computer-use'))) ?? candidates[0]!
}

/** Point the built-in "Computer Use" MCP server at the engine and (re)connect it. */
async function syncComputerUseServer(): Promise<void> {
  const st = await cuEngine.status()
  const live = st.state === 'running' || st.state === 'attached'
  const cfg = await cuEngine.readConfig()
  const enabled = settings.get().computerUse.enabled
  const { config, changed } = await mcpStore.ensureBuiltinComputerUse({ port: cfg.port, bearer: cfg.bearer, enabled })
  if (!enabled || !live) {
    await mcp.disconnect(config.id).catch(() => undefined)
  } else if (changed || !mcp.isConnected(config.id)) {
    await mcp.disconnect(config.id).catch(() => undefined)
    void mcp.connect(config.id).catch(() => undefined)
  }
  configChanged('mcp')
}

/** Apply the Computer use setting: start the engine when turned on, stop it when turned off. */
async function applyComputerUse(): Promise<void> {
  const cu = settings.get().computerUse
  if (cu.enabled) {
    if ((await cuEngine.isInstalled()) || cu.autoStart) await cuEngine.start().catch(() => undefined)
  } else {
    cuPairing.stop()
    await cuEngine.stop()
  }
  await syncComputerUseServer()
}

function configChanged(what: ConfigChange): void {
  sendToWindow('config:changed', what)
  remote?.broadcast({ type: 'config', what })
}

/** ask_user_question: notify paired phones (background delivery) and say honestly whether anyone is listening. */
function onQuestion(q: PendingQuestion): void {
  if (!remote || !settings.get().remote.enabled) return
  const n = q.questions.length
  const body = `Claude has ${n === 1 ? 'a question' : `${n} questions`}${n === 1 ? `: ${q.questions[0]!.question}` : ' about your task.'}`
  const r = remote.notify({ kind: 'question', sessionId: q.sessionId, refId: q.id, title: 'Forge — Input required', body: redactSecrets(body, liveSecrets()) })
  if (devices.list().length > 0 && r.listening === 0 && r.online === 0) {
    emit(q.sessionId, { type: 'notice', level: 'info', message: 'Your paired phone is not connected right now, so it will only see this question when Forge opens on the phone (or its background notifications reconnect).' })
  }
}

async function knownProjects(): Promise<string[]> {
  const dirs = new Set<string>()
  const last = settings.get().lastProjectDir
  if (last) dirs.add(last)
  for (const s of await sessions.list()) if (s.projectDir) dirs.add(s.projectDir)
  return [...dirs]
}

// Automated UI tests only: serve "remote access" on loopback instead of the Tailscale interface.
const remoteLoopbackForTests = !app.isPackaged && process.env.FORGE_E2E_REMOTE_LOOPBACK === '1'

function sendToWindow(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, ...args)
}

const pendingMenuActions: ('new-session' | 'settings' | 'toggle-panel')[] = []
let menuReady = false
ipcMain.on('app:menuReady', (event) => {
  if (mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents) {
    menuReady = true
    for (const action of pendingMenuActions.splice(0)) sendToWindow('app:menu', action)
  }
})

function menuAction(action: 'new-session' | 'settings' | 'toggle-panel'): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    pendingMenuActions.push(action)
    createWindow()
  } else {
    mainWindow.show()
    mainWindow.focus()
    if (menuReady) sendToWindow('app:menu', action)
    else pendingMenuActions.push(action)
  }
}

function installMacMenu(): void {
  if (process.platform !== 'darwin') return
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'Forge', submenu: [
      { role: 'about' }, { type: 'separator' },
      { label: 'Settings…', accelerator: 'Command+,', click: () => menuAction('settings') },
      { type: 'separator' }, { role: 'services' }, { type: 'separator' },
      { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }
    ] },
    { label: 'File', submenu: [{ label: 'New Session', accelerator: 'Command+N', click: () => menuAction('new-session') }, { role: 'close' }] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { label: 'Toggle Side Panel', accelerator: 'Command+B', click: () => menuAction('toggle-panel') },
      { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
      { type: 'separator' }, { role: 'togglefullscreen' }
    ] },
    { role: 'windowMenu' }
  ]))
}

function createWindow(): void {
  menuReady = false
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 980,
    minHeight: 620,
    show: false,
    backgroundColor: '#07080d',
    title: 'Forge',
    titleBarStyle: process.platform === 'win32' || process.platform === 'darwin' ? 'hidden' : 'default',
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 12, y: 13 } } : {}),
    titleBarOverlay: process.platform === 'win32' ? { color: '#07080d', symbolColor: '#c9d1e8', height: 40 } : false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: true
    }
  })
  mainWindow.on('ready-to-show', () => mainWindow?.show())
  const created = mainWindow
  created.on('close', (event) => {
    if (process.platform === 'darwin' && !quitting) {
      // Keep in-flight streamed blocks and approvals in the renderer while the
      // agent runs in the background; the Dock restores this same window.
      event.preventDefault()
      created.hide()
    }
  })
  created.on('closed', () => { if (mainWindow === created) mainWindow = null })
  // No navigation away from the app and no new windows; external links go to the browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (url !== mainWindow?.webContents.getURL()) e.preventDefault()
  })
  if (process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

async function newSession(projectDir?: string | null, profileId?: string | null): Promise<Session> {
  const s = settings.get()
  const dir = projectDir === undefined ? s.lastProjectDir : projectDir
  if (profileId && !settings.profiles.exists(profileId)) throw new Error('That API profile does not exist.')
  const pid = profileId ?? settings.profiles.defaultId()
  const selection = selectModel(settings.profiles.provider(pid), s.defaultModel, s.defaultEffort)
  return sessions.create({ projectDir: dir ?? null, ...selection, profileId: pid })
}

async function testKey(key: string | null, profileId: string | null): Promise<ApiKeyTestResult> {
  if (!key) return { ok: false, message: 'No API key saved for this profile.' }
  const provider = settings.profiles.provider(profileId)
  try {
    const listed = await listModels(provider, key)
    const ids = listed.map((m) => m.id)
    if (profileId) await catalog.remember(profileId, listed)
    // A tiny request confirms the key can actually bill (listing models works even when the
    // organization has no usable credits).
    if (provider === 'openai') {
      const model = pickTestModel(ids, OPENAI_DEFAULT_MODEL)
      if (!model) return { ok: false, message: 'The key can list models, but no supported OpenAI coding model is available to this project.', models: ids }
      await makeOpenAIClient(key).responses.create({ model, input: 'Reply with OK.', max_output_tokens: 64, reasoning: { effort: 'low' }, store: false })
      return { ok: true, message: `OpenAI key works. ${ids.length} models listed for this project.`, models: ids }
    }
    const model = pickTestModel(ids, 'claude-haiku-5-5') ?? 'claude-haiku-5-5'
    await makeClient(key).messages.create({ model, max_tokens: 32, output_config: { effort: 'low' }, messages: [{ role: 'user', content: 'Reply with OK.' }] })
    return { ok: true, message: `Key works. ${ids.length} models available to your organization.`, models: ids }
  } catch (err) {
    return { ok: false, message: describeApiError(err) }
  }
}

// ---------------------------------------------------------------- IPC (every argument validated)

const uuid = z.string().regex(/^[0-9a-f-]{36}$/)
const id = z.string().min(1).max(300)
const dir = z.string().min(1).max(4096)
const str = (max: number) => z.string().max(max)

const mcpInput = z
  .object({
    name: str(100),
    transport: z.enum(['http', 'sse', 'stdio']),
    url: str(2000).optional(),
    command: str(1000).optional(),
    args: z.array(str(4000)).max(64).optional(),
    cwd: str(4096).optional(),
    env: z.record(str(100), str(8000)).optional(),
    oauth: z.boolean(),
    oauthScopes: str(500).optional(),
    oauthClientId: str(500).optional(),
    headers: z.record(str(100), str(8192)).optional(),
    removeHeaders: z.array(str(100)).max(50).optional(),
    bearerToken: str(8192).nullable().optional(),
    enabledByDefault: z.boolean(),
    trustReadOnlyHints: z.boolean(),
    preset: z.enum(['k2-gateway']).nullable().optional()
  })
  .strict()

function buildHandlers(): Handlers {
  const h: Handlers = {}
  const handle = <S extends z.ZodType<unknown[]>>(channel: string, args: S, fn: (...a: z.infer<S>) => unknown): void => {
    h[channel] = (...raw: unknown[]) => {
      while (raw.length && raw[raw.length - 1] === undefined) raw.pop()
      const parsed = args.safeParse(raw)
      if (!parsed.success) throw new Error(`Invalid arguments for ${channel}.`)
      return fn(...(parsed.data as z.infer<S>))
    }
  }
  const none = z.tuple([])

  handle('settings:get', none, () => settings.publicView())
  handle('settings:update', z.tuple([z.record(z.string(), z.unknown())]), async (patch) => {
    const before = settings.get().computerUse.enabled
    const view = await settings.update(patch as Partial<Settings>)
    if (patch.remote) await remote.refresh()
    if (patch.computerUse && settings.get().computerUse.enabled !== before) void applyComputerUse()
    agent.subagents.sem.pump()
    return view
  })
  // legacy single-key API (still used by the first-run form): the default profile
  handle('apikey:set', z.tuple([str(500)]), (key) => settings.setApiKey(key))
  handle('apikey:clear', none, () => settings.clearApiKey())
  handle('apikey:test', none, () => testKey(settings.getApiKey(null), settings.profiles.defaultId()))
  handle('profiles:add', z.tuple([str(100), str(500), z.enum(['anthropic', 'openai']).optional()]), async (name, key, provider) => {
    await settings.profiles.add(name, key, provider)
    return settings.publicView()
  })
  handle('profiles:models', z.tuple([uuid]), pid => catalog.modelsFor(pid))
  handle('models:catalog', none, () => catalog.view())
  handle('models:refresh', none, async () => {
    await catalog.refresh({ force: true })
    return catalog.view()
  })
  handle('profiles:rename', z.tuple([uuid, str(100)]), async (pid, name) => {
    await settings.profiles.rename(pid, name)
    return settings.publicView()
  })
  handle('profiles:replaceKey', z.tuple([uuid, str(500)]), async (pid, key) => {
    const busy = (await sessions.list()).filter((s) => agent.isBusy(s.id) && ((s.profileId ?? settings.profiles.defaultId()) === pid || agent.subagents.usesProfile(pid)))
    if (busy.length) throw new Error('A session using this profile is running. Stop it before replacing the key.')
    await settings.profiles.replaceKey(pid, key)
    await catalog.forget(pid)
    return settings.publicView()
  })
  handle('profiles:delete', z.tuple([uuid]), async (pid) => {
    const busy = (await sessions.list()).filter((s) => agent.isBusy(s.id) && ((s.profileId ?? settings.profiles.defaultId()) === pid || agent.subagents.usesProfile(pid)))
    if (busy.length) throw new Error('A session using this profile is running. Stop it first.')
    await settings.profiles.delete(pid)
    await catalog.forget(pid)
    return settings.publicView()
  })
  handle('profiles:setDefault', z.tuple([uuid]), async (pid) => {
    await settings.profiles.setDefault(pid)
    return settings.publicView()
  })
  handle('profiles:test', z.tuple([uuid]), (pid) => testKey(settings.getApiKey(pid), pid))
  handle('profiles:completeMigration', z.tuple([str(100).nullable()]), async (name) => {
    await settings.profiles.completeMigration(name)
    return settings.publicView()
  })

  handle('sessions:list', none, () => sessions.list())
  handle('sessions:get', z.tuple([id]), (sid) => sessions.get(sid))
  handle('sessions:create', z.tuple([z.object({ projectDir: dir.nullable().optional(), profileId: uuid.nullable().optional() }).strict().optional()]), (opts) => newSession(opts?.projectDir, opts?.profileId))
  handle('sessions:rename', z.tuple([id, str(500)]), (sid, title) => sessions.rename(sid, title))
  handle('sessions:delete', z.tuple([id]), async (sid) => {
    await agent.deleteSession(sid)
    await sessions.delete(sid)
  })
  handle(
    'sessions:update',
    z.tuple([id, z.object({ model: str(200).optional(), effort: z.enum(EFFORTS as [string, ...string[]]).optional(), projectDir: dir.nullable().optional(), profileId: uuid.nullable().optional() }).strict()]),
    async (sid, patch) => {
      const s = await sessions.get(sid)
      if (!s) return null
      if (agent.isRunning(sid)) throw new Error('Stop the agent before changing session settings.')
      if ((patch.profileId !== undefined || patch.model !== undefined || patch.effort !== undefined) && agent.isBusy(sid)) throw new Error('This session or one of its subagents is still running. Stop it before switching providers or models.')
      const pid = patch.profileId === undefined ? s.profileId ?? settings.profiles.defaultId() : patch.profileId ?? settings.profiles.defaultId()
      if (pid && !settings.profiles.exists(pid)) throw new Error('That API profile does not exist.')
      const selection = selectModel(settings.profiles.provider(pid), patch.model?.trim() || s.model, (patch.effort ?? s.effort) as Session['effort'], patch.model !== undefined, patch.effort !== undefined)
      s.profileId = pid
      s.model = selection.model
      s.effort = selection.effort
      if (patch.projectDir === null || typeof patch.projectDir === 'string') {
        s.projectDir = patch.projectDir
        await settings.update({ lastProjectDir: patch.projectDir })
      }
      await sessions.save(s)
      return s
    }
  )
  handle('agent:send', z.tuple([id, str(200_000)]), (sid, text) => {
    void agent.send(sid, text).catch((err) => emit(sid, { type: 'run_end', status: 'error', error: (err as Error).message }))
  })
  handle('agent:continue', z.tuple([id]), (sid) => {
    void agent.continueRun(sid).catch((err) => emit(sid, { type: 'run_end', status: 'error', error: (err as Error).message }))
  })
  handle('agent:stop', z.tuple([id]), (sid) => agent.stop(sid))
  handle('agent:running', z.tuple([id]), (sid) => agent.isRunning(sid))
  handle('agent:approval', z.tuple([id, z.enum(['approve', 'deny', 'always'])]), (rid, decision) => agent.respondApproval(rid, decision as ApprovalDecision))
  handle('agent:runningSessions', none, () => agent.runningSessionIds())
  handle('agent:pendingApprovals', none, () => agent.pendingApprovals())
  handle('agent:pendingQuestions', none, () => agent.pendingQuestions())
  handle('agent:answerQuestion', z.tuple([id, answersSchema, z.enum(['desktop', 'phone']).optional()]), (qid, answers, by) => agent.answerQuestion(qid, answers, by ?? 'desktop'))
  handle('agent:cancelQuestion', z.tuple([id]), (qid) => agent.cancelQuestion(qid))

  handle('subagents:list', z.tuple([id]), (sid) => agent.subagents.list(sid))
  handle('subagents:get', z.tuple([id]), (aid) => agent.subagents.get(aid))
  handle('subagents:cancel', z.tuple([id]), (aid) => agent.subagents.uiCancel(aid))
  handle('subagents:retry', z.tuple([id]), (aid) => agent.subagents.uiRetry(aid))
  handle('subagents:discard', z.tuple([id]), (aid) => agent.subagents.uiDiscard(aid))
  handle('subagents:git', z.tuple([id]), (aid) => agent.subagents.gitView(aid))
  handle('usage:session', z.tuple([id]), (sid) => ledger.sessionUsage(sid, (pid) => settings.profiles.name(pid) ?? 'Removed profile'))
  const jobId = z.string().regex(/^job-[0-9a-f]{8}$/)
  handle('jobs:list', z.tuple([id]), (sid) => agent.jobs.list(sid))
  handle('jobs:output', z.tuple([jobId, z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()]), (jid, offset) => agent.jobs.output(jid, { offset, maxChars: 100_000 }))
  handle('jobs:kill', z.tuple([jobId]), async (jid) => {
    // quiet: the agent learns about it with the next message instead of being started for it
    const r = await agent.jobs.terminate(jid, 'cancelled', { quiet: true, note: 'Cancelled by the user.' })
    if (!r) throw new Error('That job no longer exists.')
    return r
  })
  handle('jobs:extend', z.tuple([jobId, z.number().int().min(1).max(7 * 86400)]), (jid, secs) => agent.jobs.extend(jid, secs))

  handle('mcp:list', z.tuple([dir.nullable()]).or(none), async (d?: string | null) => ({
    servers: mcp.views(),
    project: d ? { projectDir: d, overrides: mcpStore.projectOverrides(d) } : null
  }))
  handle('mcp:save', z.tuple([mcpInput, z.string().uuid().optional()]), async (input, sid) => {
    const cfg = await mcpStore.save(input as McpServerInput, sid)
    await mcp.disconnect(cfg.id, 'The server settings changed while this call was running.')
    if (cfg.enabled) void mcp.connect(cfg.id).catch(() => undefined)
    return mcp.view(cfg.id)
  })
  handle('mcp:remove', z.tuple([z.string().uuid()]), async (sid) => {
    await mcp.disconnect(sid)
    await mcpStore.remove(sid)
    configChanged('mcp')
  })
  handle('mcp:setEnabled', z.tuple([z.string().uuid(), z.boolean()]), async (sid, enabled) => {
    if (mcpStore.get(sid)?.preset === 'computer-use') throw new Error('Turn the built-in Computer Use server on or off in Settings → Computer use.')
    await mcpStore.setEnabled(sid, enabled)
    if (!enabled) await mcp.disconnect(sid)
    else void mcp.connect(sid).catch(() => undefined)
    return mcp.view(sid)
  })
  handle('mcp:authorizeStdio', z.tuple([z.string().uuid(), z.boolean()]), async (sid, ok) => {
    await mcpStore.setStdioAuthorized(sid, ok)
    if (!ok) await mcp.disconnect(sid)
    return mcp.view(sid)
  })
  handle('mcp:test', z.tuple([z.string().uuid()]), (sid) => mcp.test(sid))
  handle('mcp:signIn', z.tuple([z.string().uuid()]), (sid) => mcp.signIn(sid))
  handle('mcp:signOut', z.tuple([z.string().uuid()]), (sid) => mcp.signOut(sid))
  handle('mcp:tools', z.tuple([z.string().uuid()]), async (sid) => {
    if (!mcp.isConnected(sid)) await mcp.connect(sid).catch(() => undefined)
    return mcp.listTools(sid)
  })
  handle('mcp:setProjectServer', z.tuple([dir, z.string().uuid(), z.boolean().nullable()]), async (d, sid, enabled) => {
    const overrides = await mcpStore.setProjectServer(d, sid, enabled)
    configChanged('mcp')
    return { projectDir: d, overrides }
  })

  // built-in computer use (desktop only: none of these are offered to phones)
  handle('cu:status', none, () => cuEngine.status())
  handle('cu:install', none, async () => {
    await cuEngine.install()
    return cuEngine.status()
  })
  handle('cu:start', none, async () => {
    await cuEngine.start()
    await syncComputerUseServer()
    return cuEngine.status()
  })
  handle('cu:stop', none, async () => {
    cuPairing.stop()
    await cuEngine.stop()
    await syncComputerUseServer()
    return cuEngine.status()
  })
  handle('cu:permissions', none, () => cuEngine.permissions())
  handle('cu:requestPermission', z.tuple([z.enum(MAC_PERMISSION_KINDS)]), (kind) => cuEngine.permissions(kind))
  handle('cu:openPermissionSettings', z.tuple([z.enum(MAC_PERMISSION_KINDS)]), async (kind) => {
    if (process.platform !== 'darwin') return
    await shell.openExternal(permissionSettingsUrl(kind))
  })
  handle('cu:showPermissionHelper', none, () => {
    if (process.platform === 'darwin') shell.showItemInFolder(cuEngine.macHelperApp)
  })
  handle('cu:chromeInfo', none, async () => {
    const info = await cuEngine.chromeInfo()
    return { ...info, loadedIn: await findLoadedExtension(info.extensionPath).catch(() => []) }
  })
  handle('cu:pairStart', none, () => cuPairing.start())
  handle('cu:pairStop', none, () => cuPairing.stop())
  handle('cu:openExtensionsPage', none, () => openExtensionsPage())
  handle('cu:openExtensionFolder', none, async () => {
    const err = await shell.openPath(await cuEngine.prepareExtension())
    if (err) throw new Error(err)
  })
  handle('cu:log', none, () => [...cuLog])

  handle('plugins:marketplaces', none, () => plugins.marketplaces())
  handle('plugins:addMarketplace', z.tuple([str(1000)]), (src) => plugins.addMarketplace(src))
  handle('plugins:refreshMarketplace', z.tuple([z.string().uuid()]), (mid) => plugins.refreshMarketplace(mid))
  handle('plugins:removeMarketplace', z.tuple([z.string().uuid()]), (mid) => plugins.removeMarketplace(mid))
  handle('plugins:trustMarketplace', z.tuple([z.string().uuid(), z.boolean()]), (mid, t) => plugins.trustMarketplace(mid, t))
  handle('plugins:installed', none, () => plugins.installed())
  handle('plugins:install', z.tuple([z.string().uuid(), str(100)]), async (mid, name) => {
    const v = await plugins.install(mid, name)
    configChanged('mcp')
    return v
  })
  handle('plugins:uninstall', z.tuple([str(250)]), async (pid) => {
    for (const s of mcpStore.list().filter((x) => x.pluginId === pid)) await mcp.disconnect(s.id)
    await plugins.uninstall(pid)
    configChanged('mcp')
  })
  handle('plugins:update', z.tuple([str(250)]), async (pid) => {
    const v = await plugins.update(pid)
    configChanged('mcp')
    return v
  })
  handle('plugins:setEnabled', z.tuple([str(250), z.boolean()]), (pid, e) => plugins.setEnabled(pid, e))
  handle('plugins:setScope', z.tuple([str(250), z.enum(['user', 'project']), z.array(dir).max(100)]), (pid, scope, projects) => plugins.setScope(pid, scope, projects))
  handle('plugins:approveHooks', z.tuple([str(250), z.boolean()]), (pid, ok) => plugins.approveHooks(pid, ok))
  handle('plugins:commands', z.tuple([dir.nullable()]), async (d) => {
    await plugins.warmProject(d)
    return plugins.listCommands(d)
  })
  handle('plugins:skills', z.tuple([dir.nullable()]), async (d) => {
    await plugins.warmProject(d)
    return plugins.skills(d)
  })

  handle('projects:list', none, () => knownProjects())
  handle('dialog:pickDirectory', none, async () => {
    if (process.env.FORGE_E2E_PROJECT_DIR) return process.env.FORGE_E2E_PROJECT_DIR // automated UI tests only
    const r = await dialog.showOpenDialog(mainWindow!, { properties: ['openDirectory', 'createDirectory'], title: 'Choose project folder' })
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
  })
  handle('git:status', z.tuple([dir]), (d) => gitStatus(d))
  handle('git:diff', z.tuple([dir, str(4096).optional(), z.boolean().optional()]), (d, file, staged) => gitDiff(d, file, staged))
  handle('git:log', z.tuple([dir]), (d) => gitLog(d))
  handle('usage:summary', none, () => ledger.summary(new Date(), (pid) => settings.profiles.name(pid) ?? 'Removed profile'))
  handle('shell:openExternal', z.tuple([str(2000)]), async (url) => {
    const allowed = ['https://platform.claude.com', 'https://console.anthropic.com', 'https://docs.claude.com', 'https://support.claude.com', 'https://github.com']
    if (allowed.some((a) => url === a || url.startsWith(a + '/'))) await shell.openExternal(url)
  })
  handle('remote:status', none, async () => {
    await remote.refresh()
    return remote.status()
  })
  handle('remote:startPairing', none, () => remote.startPairing())
  handle('remote:revoke', z.tuple([id]), async (did) => {
    await remote.revoke(did)
    return remote.status()
  })
  // Session list changes are pushed to every client, wherever they came from.
  for (const ch of ['sessions:create', 'sessions:rename', 'sessions:delete', 'sessions:update']) {
    const fn = h[ch]!
    h[ch] = async (...args: unknown[]) => {
      const r = await fn(...args)
      sessionsChanged()
      return r
    }
  }
  for (const ch of ['settings:update', 'profiles:add', 'profiles:rename', 'profiles:replaceKey', 'profiles:delete', 'profiles:setDefault', 'profiles:completeMigration', 'apikey:set', 'apikey:clear']) {
    const fn = h[ch]!
    h[ch] = async (...args: unknown[]) => {
      const r = await fn(...args)
      configChanged('settings')
      return r
    }
  }
  return h
}

function registerIpc(h: Handlers): void {
  for (const [channel, fn] of Object.entries(h)) ipcMain.handle(channel, (_e, ...args) => fn(...args))
}

app.whenReady().then(async () => {
  await initializePlatformEnvironment()
  installMacMenu()
  settings = new SettingsStore(dataDir(), cipher())
  sessions = new SessionStore(dataDir())
  ledger = new Ledger(dataDir())
  subagentStore = new SubagentStore(dataDir())
  devices = new DeviceStore(dataDir())
  mcpStore = new McpStore(dataDir(), cipher())
  catalog = new ModelCatalog({
    path: join(dataDir(), 'models-cache.json'),
    profiles: () => settings.profiles.list().filter((p) => !p.unreadable).map((p) => ({ id: p.id, provider: p.provider ?? 'anthropic' })),
    defaultProfileId: () => settings.profiles.defaultId(),
    getKey: (pid) => settings.getApiKey(pid),
    listModels,
    fetchPrices: priceFetcher(),
    onChange: () => configChanged('models')
  })
  // first: settings are validated against what is known about each model
  await catalog.load()
  await Promise.all([settings.load(), ledger.load(), devices.load(), mcpStore.load()])
  mcp = new McpManager(mcpStore, {
    version: app.getVersion(),
    onChange: () => configChanged('mcp'),
    // OAuth authorization pages open in the system browser (validated https/loopback URL)
    openExternal: (url) => shell.openExternal(url)
  })
  cuEngine = new ComputerUseEngine({
    resourcesDir: app.isPackaged ? process.resourcesPath : devResourcesDir(),
    dataDir: dataDir(),
    onLog: (line) => {
      const l = redactSecrets(line, liveSecrets()).slice(0, 2000)
      cuLog.push(l)
      if (cuLog.length > 500) cuLog.splice(0, cuLog.length - 500)
      sendToWindow('cu:log', l)
    },
    onStatus: (st) => {
      sendToWindow('cu:status', st)
      void syncComputerUseServer().catch(() => undefined)
    }
  })
  cuPairing = new ChromePairing(
    () => cuEngine.readConfig(),
    () => sendToWindow('cu:paired')
  )
  plugins = new PluginManager(dataDir(), { settings, mcpStore, onChange: () => configChanged('plugins') })
  await plugins.load()
  agent = new Agent({
    settings,
    sessions,
    ledger,
    subagentStore,
    emit,
    worktreeRoot: join(dataDir(), 'worktrees'),
    jobsDir: join(dataDir(), 'jobs'),
    // redacted from command output before it is stored, shown or sent to the model
    secrets: liveSecrets,
    mcp,
    plugins,
    profileModels: (pid) => catalog.modelsFor(pid),
    onQuestion,
    streamer: (profileId) => {
      const key = settings.getApiKey(profileId)
      return key ? (settings.profiles.provider(profileId) === 'openai' ? openaiStreamer(makeOpenAIClient(key), profileId ?? settings.profiles.defaultId(), settings.profiles.revision(profileId)) : sdkStreamer(makeClient(key), profileId ?? settings.profiles.defaultId())) : null
    }
  })
  await agent.init()
  // Strict CSP for the renderer (no remote code, no inline scripts).
  electronSession.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' ws://localhost:*"
        ]
      }
    })
  })
  const handlers = buildHandlers()
  remote = new RemoteController({
    devices,
    methods: remoteMethods(handlers, knownProjects, (did) => remote.revoke(did)),
    settings: () => settings.get().remote,
    onChange: () => {},
    ...(remoteLoopbackForTests ? { findAddress: () => '127.0.0.1', dnsName: async () => null, allowPeer: (a) => a === '127.0.0.1' || a === '::ffff:127.0.0.1' } : {})
  })
  remote.watch()
  // questions still waiting from before the restart: queue their phone notification again
  for (const q of agent.pendingQuestions()) onQuestion(q)
  registerIpc(handlers)
  createWindow()
  // startup notices (e.g. subagent results from before the restart) once the UI can show them
  mainWindow?.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      for (const n of agent.takeStartupNotices()) emit(n.sessionId, n.ev)
    }, 1500)
  })
  // new models and prices: now, every few hours, and when the user comes back to the window
  void catalog.refresh()
  setInterval(() => void catalog.refresh(), MODEL_CHECK_MS)
  app.on('browser-window-focus', () => void catalog.refresh({ maxAge: MODEL_FOCUS_CHECK_MS }))
  // connect enabled MCP servers in the background (never opens a browser); the built-in
  // Computer Use server connects once its engine is up
  for (const s of mcpStore.list()) if (s.enabled && s.preset !== 'computer-use' && !(s.transport === 'stdio' && !s.stdioAuthorized)) void mcp.connect(s.id).catch(() => undefined)
  if (settings.get().computerUse.enabled && settings.get().computerUse.autoStart) void applyComputerUse().catch(() => undefined)
  else if (mcpStore.builtinComputerUse()) void syncComputerUseServer().catch(() => undefined)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    else if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
  })
})

let quitting = false
let quitReady = false
app.on('before-quit', (event) => {
  if (quitReady) return
  event.preventDefault()
  if (quitting) return
  quitting = true
  agent?.shutdown()
  cuPairing?.stop()
  // Let the native helper release held keys/buttons before forcefully stopping it.
  // Bound shutdown even when a server or a native automation call is unresponsive.
  const deadline = setTimeout(() => {
    cuEngine?.dispose()
    quitReady = true
    app.quit()
  }, 5000)
  void Promise.allSettled([cuEngine?.stop(), mcp?.disposeAll(), remote?.dispose()]).finally(() => {
    clearTimeout(deadline)
    cuEngine?.dispose()
    quitReady = true
    app.quit()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
