import { existsSync, promises as fs } from 'node:fs'
import { createServer } from 'node:net'
import { delimiter, join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import type { ComputerUseChromeInfo, ComputerUseStatus } from '@shared/types'
import { commandEnv, killTree, killTreeSync, runProcess, spawnSupervised, type Supervised } from '../agent/exec'

/**
 * Supervisor for Forge's computer-use engine (a FastMCP server under resources/ that Forge owns;
 * it started as a copy of Cindro's, see resources/COMPUTER_USE.md). Forge installs it into its
 * own venv, runs it on loopback and talks to it as an ordinary Streamable-HTTP MCP server. It is
 * started through `forge-engine/forge_launch.py` (and on Windows, through it, the
 * `server_windows.py` shim). The engine has no permission layer of its own: every tool call is
 * approved by Forge's approval mode, like any other MCP call.
 *
 * Fully isolated from a Cindro install on the same machine: Forge's own config (token + port)
 * under Forge's data dir instead of ~/.computer-use, its own port (8796, Cindro uses 8794), its
 * own engine state (logs, todos) instead of ~/.config/jarvis + ~/.local/share/jarvis,
 * and its own copy of the Chrome extension with Forge's name and ports. Forge never attaches to
 * an engine it cannot prove is its own (same bearer token).
 */

/** Cindro's engine uses 8794 and its daemon 8795; Forge stays off both. */
export const DEFAULT_PORT = 8796
/** Ports Forge never uses because Cindro does. */
export const CINDRO_PORTS = [8794, 8795]
const HEALTH_POLL_MS = 3_000
const START_TIMEOUT_MS = 60_000
const INSTALL_TIMEOUT_MS = 30 * 60_000
/** Forge's pairing port (Cindro's daemon serves its pairing on 8795). */
export const PAIR_PORT = 8797

/** How far past the configured port Forge looks for a free one when it is taken. */
const PORT_SEARCH_SPAN = 40

/** Whether `port` can be bound on exactly this host (nothing already holds it there). */
function bindable(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer()
    s.unref()
    s.once('error', () => resolve(false))
    s.listen({ port, host, exclusive: true }, () => s.close(() => resolve(true)))
  })
}

/**
 * Whether nothing is listening on port. On Windows a loopback bind succeeds next to a wildcard
 * (0.0.0.0) listener, so a Cindro/outpost engine bound to 0.0.0.0:port looked free; check the
 * wildcard too so Forge never picks (or trusts) a port another app already holds.
 */
export async function portFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  if (!(await bindable(port, host))) return false
  return host === '0.0.0.0' ? true : bindable(port, '0.0.0.0')
}

/** Ports Forge can never take: Cindro's and Forge's own pairing port. */
function reservedPort(p: number): boolean {
  return CINDRO_PORTS.includes(p) || p === PAIR_PORT
}

/** The first free port from `from` on, skipping reserved ones (null when none in range). */
export async function findFreePort(from: number, span = PORT_SEARCH_SPAN): Promise<number | null> {
  for (let p = from; p < from + span && p < 65536; p++) {
    if (reservedPort(p)) continue
    if (await portFree(p)) return p
  }
  return null
}

/** Whether a log line says the engine could not bind its port (EADDRINUSE / WinError 10048). */
export function isAddrInUse(line: string): boolean {
  return /\b(10048|EADDRINUSE)\b|address already in use|only one usage of each socket address/i.test(line)
}

/** The process listening on 127.0.0.1:port (TCP), or null when it cannot be told. */
export async function portOwner(port: number): Promise<{ pid: number; commandLine: string } | null> {
  const cwd = process.cwd()
  let pid: number | null = null
  if (process.platform === 'win32') {
    const r = await runProcess('netstat', ['-ano', '-p', 'tcp'], { cwd, timeoutMs: 10_000 })
    pid = parseNetstatOwner(r.stdout, port)
  } else {
    const r = await runProcess('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { cwd, timeoutMs: 10_000 })
    const n = Number(r.stdout.trim().split(/\s+/)[0])
    if (Number.isInteger(n) && n > 0) pid = n
    else {
      const s = await runProcess('ss', ['-ltnpH', `sport = :${port}`], { cwd, timeoutMs: 10_000 })
      const m = /pid=(\d+)/.exec(s.stdout)
      if (m) pid = Number(m[1])
    }
  }
  if (!pid || pid === process.pid) return null
  return { pid, commandLine: await processCommandLine(pid) }
}

/** The LISTENING pid for 127.0.0.1/0.0.0.0/[::]:port in `netstat -ano` output. */
export function parseNetstatOwner(out: string, port: number): number | null {
  for (const line of out.split(/\r?\n/)) {
    const f = line.trim().split(/\s+/)
    if (f.length < 5 || !/^TCP$/i.test(f[0]!)) continue
    if (!f[1]!.endsWith(`:${port}`) || !/LISTEN/i.test(f[3]!)) continue
    const pid = Number(f[4])
    if (Number.isInteger(pid) && pid > 0) return pid
  }
  return null
}

async function processCommandLine(pid: number): Promise<string> {
  const cwd = process.cwd()
  if (process.platform === 'linux') {
    const t = await fs.readFile(`/proc/${pid}/cmdline`, 'utf8').catch(() => '')
    if (t) return t.replace(/\0/g, ' ').trim()
  }
  if (process.platform === 'win32') {
    const r = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { cwd, timeoutMs: 15_000 })
    return r.stdout.trim()
  }
  const r = await runProcess('ps', ['-o', 'command=', '-p', String(pid)], { cwd, timeoutMs: 10_000 })
  return r.stdout.trim()
}


/** Every file under `dir` except caches, sorted so the order is stable across platforms. */
async function hashFiles(resourcesDir: string, files: string[]): Promise<string> {
  const h = createHash('sha256')
  for (const f of files) {
    h.update(f.slice(resourcesDir.length).replace(/\\/g, '/'))
    h.update('\0')
    h.update(await fs.readFile(f).catch(() => Buffer.alloc(0)))
  }
  return h.digest('hex')
}

/**
 * Hash of the engine's sources: a Forge update that changes the engine in any way reinstalls it.
 * The engine is installed into the venv as a copy (not editable), so every source file counts,
 * not just pyproject.toml.
 */
export async function engineSourceStamp(resourcesDir: string): Promise<string> {
  const engineDir = join(resourcesDir, 'computer-use')
  return hashFiles(resourcesDir, [
    join(engineDir, 'pyproject.toml'),
    join(resourcesDir, 'computer-use-windows', 'requirements-windows.txt'),
    ...(await sourceFiles(join(engineDir, 'computer_use_mcp')))
  ])
}

/**
 * Everything a running engine executes: the installed sources plus the launcher and the Windows
 * shim, which run straight from Forge's resources. An engine left running by an earlier Forge
 * (e.g. one that still had Cindro's plan-mode gate) reports a different build and is replaced.
 */
export async function engineBuildStamp(resourcesDir: string): Promise<string> {
  return hashFiles(resourcesDir, [
    ...(await sourceFiles(join(resourcesDir, 'computer-use'))),
    ...(await sourceFiles(join(resourcesDir, 'computer-use-windows'))),
    ...(await sourceFiles(join(resourcesDir, 'forge-engine')))
  ])
}

export async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (d: string): Promise<void> => {
    const entries = await fs.readdir(d, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (e.name === '__pycache__' || e.name.endsWith('.pyc')) continue
      const p = join(d, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.isFile()) out.push(p)
    }
  }
  await walk(dir)
  return out.sort()
}
/** Whether a command line is Forge's engine (started through forge_launch.py). */
export function isForgeEngineCommand(commandLine: string): boolean {
  return /forge_launch\.py/i.test(commandLine)
}

export interface EngineConfig {
  bearer: string | null
  port: number
  host: string | null
}

/** Minimal reader for the engine's flat config.yaml (written by PyYAML's dump). */
export function parseEngineConfig(text: string): EngineConfig {
  const val = (key: string): string | null => {
    const m = new RegExp(`^${key}:[ \\t]*(.*)$`, 'm').exec(text)
    if (!m) return null
    let v = m[1]!.trim()
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1).replace(/''/g, "'")
    return v || null
  }
  const port = Number(val('port'))
  return { bearer: val('bearer_token'), port: Number.isInteger(port) && port > 0 && port < 65536 ? port : DEFAULT_PORT, host: val('host') }
}

/** A fresh config: loopback only (the engine's own default binds every interface). */
export function freshEngineConfig(): string {
  // base64url without a leading '-' so YAML never needs quoting
  const token = 'f' + randomBytes(32).toString('base64url')
  return `bearer_token: ${token}\nhost: 127.0.0.1\nport: ${DEFAULT_PORT}\n`
}

export interface EngineOptions {
  /** folder that holds computer-use/, computer-use-windows/ and chrome-extension/ */
  resourcesDir: string
  /** Forge's data dir (the venv lives under it) */
  dataDir: string
  onLog(line: string): void
  onStatus(s: ComputerUseStatus): void
  /** override for tests: where config.yaml lives (default <dataDir>/computer-use/config) */
  configDir?: string
  fetch?: typeof fetch
}

export class ComputerUseEngine {
  private proc: Supervised | null = null
  private state: ComputerUseStatus['state'] = 'stopped'
  private error: string | null = null
  private extensionConnected = false
  private attached = false
  private installing: Promise<void> | null = null
  private poll: NodeJS.Timeout | null = null
  private prereqs: ComputerUseStatus['prerequisites'] = []
  private stopping = false
  /** set when the running engine logged that its port was already taken */
  private sawAddrInUse = false

  constructor(private readonly o: EngineOptions) {}

  // ------------------------------------------------------------ paths

  get engineDir(): string {
    return join(this.o.resourcesDir, 'computer-use')
  }
  get windowsDir(): string {
    return join(this.o.resourcesDir, 'computer-use-windows')
  }
  /** the extension as vendored (Cindro's name and ports) */
  get vendoredExtensionDir(): string {
    return join(this.o.resourcesDir, 'chrome-extension')
  }
  /** Forge's own copy of the extension (Forge's name and ports): this is the one Chrome loads */
  get extensionDir(): string {
    return join(this.o.dataDir, 'computer-use', 'chrome-extension')
  }
  get launcher(): string {
    return join(this.o.resourcesDir, 'forge-engine', 'forge_launch.py')
  }
  /** engine state (trust policies, logs, …) that Cindro would keep under ~/.config/jarvis */
  get stateDir(): string {
    return join(this.o.dataDir, 'computer-use', 'state')
  }
  get venvDir(): string {
    return join(this.o.dataDir, 'computer-use', 'venv')
  }
  private get stampFile(): string {
    return join(this.venvDir, '.forge-engine-stamp')
  }
  get configDir(): string {
    return this.o.configDir ?? join(this.o.dataDir, 'computer-use', 'config')
  }
  get configFile(): string {
    return join(this.configDir, 'config.yaml')
  }
  private venvPython(): string {
    return process.platform === 'win32' ? join(this.venvDir, 'Scripts', 'python.exe') : join(this.venvDir, 'bin', 'python')
  }

  // ------------------------------------------------------------ config

  async readConfig(): Promise<EngineConfig> {
    try {
      return parseEngineConfig(await fs.readFile(this.configFile, 'utf8'))
    } catch {
      return { bearer: null, port: DEFAULT_PORT, host: null }
    }
  }

  /**
   * Create Forge's engine config (loopback, random token, Forge's port) when there is none yet.
   * A config that points at one of Cindro's ports is moved off it.
   */
  async ensureConfig(): Promise<EngineConfig> {
    if (!existsSync(this.configFile)) {
      await fs.mkdir(this.configDir, { recursive: true })
      await fs.writeFile(this.configFile, freshEngineConfig(), { mode: 0o600 })
    } else {
      const text = await fs.readFile(this.configFile, 'utf8')
      if (CINDRO_PORTS.includes(parseEngineConfig(text).port)) {
        const fixed = /^port:.*$/m.test(text) ? text.replace(/^port:.*$/m, `port: ${DEFAULT_PORT}`) : `${text.replace(/\n?$/, '\n')}port: ${DEFAULT_PORT}\n`
        await fs.writeFile(this.configFile, fixed, { mode: 0o600 })
      }
    }
    return this.readConfig()
  }

  /** Point Forge's config at another port (token and other keys kept). */
  async setPort(port: number): Promise<EngineConfig> {
    const text = await fs.readFile(this.configFile, 'utf8').catch(() => freshEngineConfig())
    const fixed = /^port:.*$/m.test(text) ? text.replace(/^port:.*$/m, `port: ${port}`) : `${text.replace(/\n?$/, '\n')}port: ${port}\n`
    await fs.mkdir(this.configDir, { recursive: true })
    await fs.writeFile(this.configFile, fixed, { mode: 0o600 })
    return this.readConfig()
  }

  async chromeInfo(): Promise<ComputerUseChromeInfo> {
    const c = await this.readConfig()
    await this.prepareExtension().catch((e) => this.o.onLog(`Could not prepare the Chrome extension: ${(e as Error).message}`))
    return { extensionPath: this.extensionDir, port: c.port, token: c.bearer, loadedIn: [] }
  }

  /**
   * Write Forge's copy of the vendored extension: renamed so Chrome shows it as Forge's (and, as
   * an unpacked extension from a different folder, it gets its own ID and its own settings next
   * to Cindro's), with Forge's ports as defaults, and without Cindro's chat side panel.
   * Rewritten only when the vendored extension (or this transform) changed.
   */
  async prepareExtension(): Promise<string> {
    const src = this.vendoredExtensionDir
    const dest = this.extensionDir
    const files = (await fs.readdir(src, { withFileTypes: true })).filter((f) => f.isFile()).map((f) => f.name).sort()
    const h = createHash('sha256').update(`forge-extension-v1|${DEFAULT_PORT}|${PAIR_PORT}`)
    for (const f of files) h.update(f).update(await fs.readFile(join(src, f)))
    const stamp = h.digest('hex')
    const stampFile = join(dest, '.forge-stamp')
    if ((await fs.readFile(stampFile, 'utf8').catch(() => '')) === stamp) return dest
    await fs.mkdir(dest, { recursive: true })
    for (const f of files) {
      let body: Buffer | string = await fs.readFile(join(src, f))
      if (/\.(js|html|json)$/.test(f)) body = brandExtensionFile(f, body.toString('utf8'))
      await fs.writeFile(join(dest, f), body)
    }
    await fs.writeFile(stampFile, stamp)
    return dest
  }

  // ------------------------------------------------------------ status

  /**
   * Hash of the engine's sources: a Forge update that changes the engine in any way reinstalls it.
   * The engine is installed into the venv as a copy (not editable), so every source file counts,
   * not just pyproject.toml.
   */
  private sourceStamp(): Promise<string> {
    return engineSourceStamp(this.o.resourcesDir)
  }

  /**
   * The build of a Forge engine answering with Forge's token on the port ('' when it predates
   * this check). Only an engine running exactly this Forge's build is reused.
   */
  private async runningBuild(cfg: EngineConfig): Promise<string> {
    if (!cfg.bearer) return ''
    try {
      const r = await (this.o.fetch ?? fetch)(`http://127.0.0.1:${cfg.port}/forge-build`, {
        headers: { authorization: `Bearer ${cfg.bearer}` },
        signal: AbortSignal.timeout(2500)
      })
      if (!r.ok) return ''
      const j = (await r.json()) as { build?: unknown }
      return typeof j.build === 'string' ? j.build : ''
    } catch {
      return ''
    }
  }

  async isInstalled(): Promise<boolean> {
    return existsSync(this.venvPython()) && existsSync(this.stampFile)
  }

  private async isCurrent(): Promise<boolean> {
    const s = await fs.readFile(this.stampFile, 'utf8').catch(() => '')
    return s.trim() === (await this.sourceStamp())
  }

  async status(): Promise<ComputerUseStatus> {
    const c = await this.readConfig()
    const installed = await this.isInstalled()
    let state = this.state
    if (state === 'stopped' && !installed && !this.attached) state = 'not_installed'
    return {
      state,
      installed,
      ownProcess: !!this.proc,
      pid: this.proc?.pid ?? null,
      port: c.port,
      url: `http://127.0.0.1:${c.port}/mcp`,
      extensionConnected: this.extensionConnected,
      error: this.error,
      platform: process.platform,
      prerequisites: this.prereqs
    }
  }

  private async changed(): Promise<void> {
    this.o.onStatus(await this.status())
  }

  private async health(port: number): Promise<{ ok: boolean; extension: boolean }> {
    try {
      const r = await (this.o.fetch ?? fetch)(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2500) })
      if (!r.ok) return { ok: false, extension: false }
      const j = (await r.json()) as { service?: string; extension_connected?: boolean }
      return { ok: j.service === 'computer-use-mcp' || j.service === undefined, extension: !!j.extension_connected }
    } catch {
      return { ok: false, extension: false }
    }
  }

  /**
   * Whether the engine answering on the port is Forge's: the auth middleware rejects every path
   * but /health and /ready with 401 unless the bearer token matches Forge's config.
   */
  private async isOurs(cfg: EngineConfig): Promise<boolean> {
    if (!cfg.bearer) return false
    try {
      const r = await (this.o.fetch ?? fetch)(`http://127.0.0.1:${cfg.port}/forge-owner-check`, {
        headers: { authorization: `Bearer ${cfg.bearer}` },
        signal: AbortSignal.timeout(2500)
      })
      return r.status !== 401 && r.status !== 403
    } catch {
      return false
    }
  }

  private startPolling(port: number): void {
    if (this.poll) return
    this.poll = setInterval(() => {
      void this.health(port).then((h) => {
        const was = `${this.state}|${this.extensionConnected}`
        this.extensionConnected = h.extension
        if (!h.ok && this.attached) {
          this.attached = false
          this.state = 'stopped'
        }
        if (h.ok && this.state === 'starting') this.state = this.proc ? 'running' : 'attached'
        if (was !== `${this.state}|${this.extensionConnected}`) void this.changed()
      })
    }, HEALTH_POLL_MS)
    this.poll.unref?.()
  }

  private stopPolling(): void {
    if (this.poll) clearInterval(this.poll)
    this.poll = null
  }

  /** Linux desktop tools need ydotool + a screenshot tool; Windows needs nothing extra. */
  async checkPrerequisites(): Promise<ComputerUseStatus['prerequisites']> {
    if (process.platform !== 'linux') return (this.prereqs = [])
    const has = (bin: string): boolean => (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, bin)))
    this.prereqs = [
      { name: 'ydotool', found: has('ydotool'), hint: 'Mouse and keyboard input (install ydotool and run ydotoold).' },
      { name: 'grim / spectacle', found: has('grim') || has('spectacle'), hint: 'Screenshots (grim on Sway/wlroots, spectacle on KDE).' },
      { name: 'uv or python3', found: has('uv') || has('python3'), hint: 'Python 3.12+ to install the engine (uv recommended).' }
    ]
    return this.prereqs
  }

  // ------------------------------------------------------------ install

  private async findBootstrap(): Promise<{ kind: 'uv' | 'python'; file: string; args: string[] } | null> {
    await fs.mkdir(this.o.dataDir, { recursive: true })
    const cwd = this.o.dataDir
    const ok = async (file: string, args: string[]): Promise<boolean> => {
      const r = await runProcess(file, args, { cwd, timeoutMs: 15_000 })
      return r.exitCode === 0
    }
    if (await ok('uv', ['--version'])) return { kind: 'uv', file: 'uv', args: [] }
    const check = ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)']
    const candidates: [string, string[]][] = process.platform === 'win32' ? [['py', ['-3.12']], ['py', ['-3']], ['python', []]] : [['python3.12', []], ['python3.13', []], ['python3', []]]
    for (const [file, pre] of candidates) if (await ok(file, [...pre, ...check])) return { kind: 'python', file, args: pre }
    return null
  }

  private async step(label: string, file: string, args: string[], cwd: string): Promise<void> {
    this.o.onLog(`$ ${[file, ...args].join(' ')}`)
    const r = await new Promise<{ code: number | null; err: string | null }>((resolve) => {
      const sup = spawnSupervised(file, args, { cwd, env: commandEnv({ PYTHONPATH: undefined, VIRTUAL_ENV: undefined, PIP_DISABLE_PIP_VERSION_CHECK: '1' }) }, {
        stdout: (d) => d.split(/\r?\n/).filter(Boolean).forEach((l) => this.o.onLog(l)),
        stderr: (d) => d.split(/\r?\n/).filter(Boolean).forEach((l) => this.o.onLog(l))
      })
      const t = setTimeout(() => void killTree(sup.pid), INSTALL_TIMEOUT_MS)
      void sup.done.then((x) => {
        clearTimeout(t)
        resolve({ code: x.code, err: x.spawnError })
      })
    })
    if (r.err || r.code !== 0) throw new Error(`${label} failed${r.err ? `: ${r.err}` : ` (exit code ${r.code})`}. See the log above.`)
  }

  /** Create Forge's venv and install the vendored engine into it (idempotent; reinstalls over an old one). */
  install(): Promise<void> {
    if (this.installing) return this.installing
    this.installing = (async () => {
      this.state = 'installing'
      this.error = null
      await this.changed()
      try {
        if (!existsSync(join(this.engineDir, 'pyproject.toml'))) throw new Error(`The bundled engine is missing (${this.engineDir}).`)
        const boot = await this.findBootstrap()
        if (!boot) throw new Error(process.platform === 'win32' ? 'Python 3.12+ was not found. Install it from python.org (or install uv), then try again.' : 'Python 3.12+ was not found. Install uv (recommended) or python3.12, then try again.')
        await fs.mkdir(join(this.venvDir, '..'), { recursive: true })
        await fs.rm(this.stampFile, { force: true })
        const py = this.venvPython()
        const cwd = this.o.dataDir
        const win = process.platform === 'win32'
        if (boot.kind === 'uv') {
          await this.step('Creating the Python environment', 'uv', ['venv', '--allow-existing', '--python', '3.12', this.venvDir], cwd)
          const pip = ['pip', 'install', '--python', py]
          if (win) {
            await this.step('Installing the engine', 'uv', [...pip, '--no-deps', this.engineDir], cwd)
            await this.step('Installing Windows dependencies', 'uv', [...pip, '-r', join(this.windowsDir, 'requirements-windows.txt')], cwd)
          } else {
            await this.step('Installing the engine', 'uv', [...pip, this.engineDir], cwd)
          }
        } else {
          await this.step('Creating the Python environment', boot.file, [...boot.args, '-m', 'venv', this.venvDir], cwd)
          await this.step('Updating pip', py, ['-m', 'pip', 'install', '--upgrade', 'pip'], cwd)
          if (win) {
            await this.step('Installing the engine', py, ['-m', 'pip', 'install', '--no-deps', this.engineDir], cwd)
            await this.step('Installing Windows dependencies', py, ['-m', 'pip', 'install', '-r', join(this.windowsDir, 'requirements-windows.txt')], cwd)
          } else {
            await this.step('Installing the engine', py, ['-m', 'pip', 'install', this.engineDir], cwd)
          }
        }
        await fs.writeFile(this.stampFile, await this.sourceStamp())
        this.o.onLog('Engine installed.')
        this.state = 'stopped'
      } catch (e) {
        this.state = 'error'
        this.error = (e as Error).message
        this.o.onLog(this.error)
        throw e
      } finally {
        this.installing = null
        await this.changed()
      }
    })()
    return this.installing
  }

  // ------------------------------------------------------------ run

  /**
   * Start Forge's engine. A Forge engine left running from before (same token) is reused; anything
   * else on Forge's port (e.g. Cindro's engine) is never used.
   */
  async start(): Promise<EngineConfig> {
    if (this.proc || this.attached) return this.readConfig()
    this.error = null
    let cfg = await this.ensureConfig()
    await this.checkPrerequisites()
    await this.prepareExtension().catch(() => undefined)
    let h = await this.health(cfg.port)
    if (!h.ok && !(await portFree(cfg.port))) {
      // Something holds the port but did not answer /health. It may be a Forge engine left over
      // from an earlier run that is slow to answer, or a port that is just being released.
      for (let i = 0; i < 6 && !h.ok; i++) {
        await new Promise((r) => setTimeout(r, 500))
        if (await portFree(cfg.port)) break
        h = await this.health(cfg.port)
      }
    }
    if (h.ok && !(await this.isOurs(cfg))) {
      // a leftover Forge engine with an older token is still Forge's: take the port back
      await this.reclaimPort(cfg.port)
      if (await portFree(cfg.port)) h = { ok: false, extension: false }
    }
    const build = await engineBuildStamp(this.o.resourcesDir)
    if (h.ok && (await this.isOurs(cfg)) && (await this.runningBuild(cfg)) !== build) {
      // Forge's own engine, but started by an earlier Forge build: it keeps running whatever code
      // that build had (and the venv would never be reinstalled). Replace it with this build's.
      this.o.onLog(`The engine on port ${cfg.port} is from an older Forge build; restarting it.`)
      await this.reclaimPort(cfg.port, true)
      if (await portFree(cfg.port)) h = { ok: false, extension: false }
    }
    if (h.ok) {
      if (!(await this.isOurs(cfg))) {
        this.state = 'error'
        this.error = `Port ${cfg.port} is used by another computer-use engine (not Forge's). Forge does not share Cindro's engine; stop the other one or change "port" in ${this.configFile}.`
        this.o.onLog(this.error)
        await this.changed()
        throw new Error(this.error)
      }
      this.attached = true
      this.state = 'attached'
      this.extensionConnected = h.extension
      this.o.onLog(`Forge's engine is already running on port ${cfg.port}; using it.`)
      this.startPolling(cfg.port)
      await this.changed()
      return cfg
    }
    if (!(await portFree(cfg.port))) await this.reclaimPort(cfg.port)
    if (!(await portFree(cfg.port))) {
      // Taken by something that is not a computer-use engine (or a hung one Forge cannot
      // prove is its own): move Forge's engine to the next free port instead of crashing.
      const next = await findFreePort(cfg.port + 1)
      if (next === null) {
        this.state = 'error'
        this.error = `Port ${cfg.port} is already in use and no free port was found after it. Close the program using it or change "port" in ${this.configFile}.`
        this.o.onLog(this.error)
        await this.changed()
        throw new Error(this.error)
      }
      const owner = await portOwner(cfg.port).catch(() => null)
      const who = owner ? `${owner.commandLine.slice(0, 160) || 'another program'} (pid ${owner.pid})` : 'another program'
      this.o.onLog(`Port ${cfg.port} is already in use by ${who}; moving Forge's engine to port ${next}. If Chrome was paired before, pair it again in Settings → Computer use (or set the extension's port to ${next}).`)
      cfg = await this.setPort(next)
    }
    if (!(await this.isInstalled()) || !(await this.isCurrent())) {
      this.o.onLog((await this.isInstalled()) ? 'The bundled engine changed; reinstalling…' : 'Installing the engine…')
      await this.install()
    }
    this.state = 'starting'
    await this.changed()
    const win = process.platform === 'win32'
    if (!existsSync(this.launcher)) throw new Error(`The engine launcher is missing (${this.launcher}).`)
    const file = this.venvPython()
    const args = win ? [this.launcher, join(this.windowsDir, 'server_windows.py')] : [this.launcher]
    await fs.mkdir(this.stateDir, { recursive: true })
    const env = engineEnv({ venvDir: this.venvDir, configDir: this.configDir, stateDir: this.stateDir, build })
    this.o.onLog(`Starting the engine on 127.0.0.1:${cfg.port}…`)
    this.sawAddrInUse = false
    const onLine = (l: string): void => {
      if (isAddrInUse(l)) this.sawAddrInUse = true
      this.o.onLog(l)
    }
    const sup = spawnSupervised(file, args, { cwd: win ? this.windowsDir : this.venvDir, env }, {
      stdout: (d) => d.split(/\r?\n/).filter(Boolean).forEach(onLine),
      stderr: (d) => d.split(/\r?\n/).filter(Boolean).forEach(onLine)
    })
    this.proc = sup
    void sup.done.then((r) => {
      if (this.proc !== sup) return
      this.proc = null
      this.stopPolling()
      this.extensionConnected = false
      if (!this.stopping) {
        this.state = 'error'
        this.error =
          r.spawnError ??
          (this.sawAddrInUse
            ? `The engine could not use port ${cfg.port}: another program is already listening on it. Turn Computer use off and on again to move to a free port, or change "port" in ${this.configFile}.`
            : `The engine exited (code ${r.code ?? r.signal}). See the log.`)
        this.o.onLog(this.error)
      } else this.state = 'stopped'
      void this.changed()
    })
    // wait for /health
    const deadline = Date.now() + START_TIMEOUT_MS
    while (Date.now() < deadline && this.proc === sup) {
      const hh = await this.health(cfg.port)
      if (hh.ok) {
        this.state = 'running'
        this.extensionConnected = hh.extension
        this.startPolling(cfg.port)
        await this.changed()
        return cfg
      }
      await new Promise((r) => setTimeout(r, 500))
    }
    if (this.proc === sup) {
      await this.stop()
      this.state = 'error'
      this.error = 'The engine did not become ready within a minute. See the log.'
      await this.changed()
    }
    throw new Error(this.error ?? 'The engine failed to start.')
  }

  /**
   * The usual holder of Forge's port is Forge's own engine left over from an earlier run (Forge
   * crashed or was killed, and Windows does not end a child with its parent). It does not answer
   * /health in time or has another token, so it is not attached to: stop it and take the port back.
   * Only a process started through forge_launch.py is ever stopped.
   */
  private async reclaimPort(port: number, olderBuild = false): Promise<void> {
    const owner = await portOwner(port).catch(() => null)
    if (!owner || !isForgeEngineCommand(owner.commandLine) || owner.pid === this.proc?.pid) return
    this.o.onLog(
      olderBuild
        ? `Stopping the Forge engine from an older Forge build (pid ${owner.pid}).`
        : `Port ${port} is held by a Forge engine left over from an earlier run (pid ${owner.pid}); stopping it.`
    )
    await killTree(owner.pid)
    for (let i = 0; i < 20 && !(await portFree(port)); i++) await new Promise((r) => setTimeout(r, 250))
  }

  async stop(): Promise<void> {
    this.stopPolling()
    if (this.attached) {
      // not ours: just stop using it
      this.attached = false
    }
    const p = this.proc
    if (p) {
      this.stopping = true
      await killTree(p.pid)
      await Promise.race([p.done, new Promise((r) => setTimeout(r, 5000))])
      this.proc = null
      this.stopping = false
    }
    this.state = 'stopped'
    this.extensionConnected = false
    await this.changed()
  }

  /** Synchronous best effort for app quit. */
  dispose(): void {
    this.stopPolling()
    if (this.proc) {
      this.stopping = true
      // synchronous: the app exits right after, an async taskkill may never run
      killTreeSync(this.proc.pid)
    }
  }
}

/** Environment for Forge's engine process: Forge's config and state dirs, never Cindro's. */
export function engineEnv(o: { venvDir: string; configDir: string; stateDir: string; build?: string }): NodeJS.ProcessEnv {
  // no bytecode next to the bundled sources (read-only in an installed app)
  const env = commandEnv({
    // reported at /forge-build so a later Forge can tell whether this engine runs its build
    FORGE_ENGINE_BUILD: o.build ?? '',
    VIRTUAL_ENV: o.venvDir,
    PYTHONUNBUFFERED: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    FORGE_CU_CONFIG_DIR: o.configDir,
    FORGE_CU_STATE_DIR: o.stateDir,
    JARVIS_CONFIG_DIR: join(o.stateDir, 'jarvis-config'),
    // the launcher exits when this process is gone, so no engine outlives Forge
    FORGE_PARENT_PID: String(process.pid)
  })
  delete env.PYTHONPATH
  // a Cindro agent session's variables must not leak into Forge's engine
  for (const k of Object.keys(env)) if (/^JARVIS_/.test(k) && k !== 'JARVIS_CONFIG_DIR') delete env[k]
  return env
}

/** Rebrand one file of the vendored extension for Forge (name, ports, wording; no side panel). */
export function brandExtensionFile(name: string, text: string): string {
  if (name === 'manifest.json') {
    const m = JSON.parse(text) as Record<string, unknown> & { permissions?: string[]; action?: Record<string, unknown> }
    m.name = 'Forge Computer Use'
    m.description = 'Connects this browser to Forge\'s computer-use engine so Claude can drive it from your Forge session.'
    m.action = { ...(m.action ?? {}), default_title: 'Forge — computer use' }
    delete m.side_panel
    if (Array.isArray(m.permissions)) m.permissions = m.permissions.filter((p) => p !== 'sidePanel')
    return JSON.stringify(m, null, 2) + '\n'
  }
  let out = text.replace(/\b8794\b/g, String(DEFAULT_PORT)).replace(/\b8795\b/g, String(PAIR_PORT))
  if (name === 'options.html' || name === 'options.js') out = out.replace(/Cindro co-worker side panel/g, 'Side panel (not used by Forge)').replace(/the Cindro app/g, 'Forge').replace(/Cindro/g, 'Forge')
  return out
}
