import { existsSync, promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import type { ComputerUseChromeInfo, ComputerUseStatus } from '@shared/types'
import { commandEnv, killTree, runProcess, spawnSupervised, type Supervised } from '../agent/exec'

/**
 * Supervisor for the bundled computer-use engine (Cindro's FastMCP server, vendored unchanged
 * under resources/). Forge installs it into its own venv, runs it on loopback and talks to it
 * as an ordinary Streamable-HTTP MCP server. The engine's Python is never modified: on Windows
 * it runs through the vendored `server_windows.py` shim, exactly as Cindro's Windows edition does.
 */

export const DEFAULT_PORT = 8794
const HEALTH_POLL_MS = 3_000
const START_TIMEOUT_MS = 60_000
const INSTALL_TIMEOUT_MS = 30 * 60_000

export interface EngineConfig {
  bearer: string | null
  port: number
  host: string | null
}

/** Minimal reader for the engine's flat ~/.computer-use/config.yaml (written by PyYAML's dump). */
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
  /** override for tests */
  homeDir?: string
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

  constructor(private readonly o: EngineOptions) {}

  // ------------------------------------------------------------ paths

  get engineDir(): string {
    return join(this.o.resourcesDir, 'computer-use')
  }
  get windowsDir(): string {
    return join(this.o.resourcesDir, 'computer-use-windows')
  }
  get extensionDir(): string {
    return join(this.o.resourcesDir, 'chrome-extension')
  }
  get venvDir(): string {
    return join(this.o.dataDir, 'computer-use', 'venv')
  }
  private get stampFile(): string {
    return join(this.venvDir, '.forge-engine-stamp')
  }
  get configFile(): string {
    return join(this.o.homeDir ?? homedir(), '.computer-use', 'config.yaml')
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

  /** Create the engine config (loopback, random token) when there is none yet; an existing one (e.g. Cindro's) is kept. */
  async ensureConfig(): Promise<EngineConfig> {
    if (!existsSync(this.configFile)) {
      await fs.mkdir(join(this.configFile, '..'), { recursive: true })
      await fs.writeFile(this.configFile, freshEngineConfig(), { mode: 0o600 })
    }
    return this.readConfig()
  }

  async chromeInfo(): Promise<ComputerUseChromeInfo> {
    const c = await this.readConfig()
    return { extensionPath: this.extensionDir, port: c.port, token: c.bearer }
  }

  // ------------------------------------------------------------ status

  /** Hash of the vendored engine sources: a Forge update that ships a newer engine reinstalls it. */
  private async sourceStamp(): Promise<string> {
    const h = createHash('sha256')
    for (const f of [join(this.engineDir, 'pyproject.toml'), join(this.o.resourcesDir, 'VENDORED.md'), join(this.windowsDir, 'requirements-windows.txt')]) {
      h.update(await fs.readFile(f).catch(() => Buffer.alloc(0)))
    }
    return h.digest('hex')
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

  /** Start the engine, or attach to one already answering on the port (Cindro's own, or a leftover). */
  async start(): Promise<EngineConfig> {
    if (this.proc || this.attached) return this.readConfig()
    this.error = null
    const cfg = await this.ensureConfig()
    await this.checkPrerequisites()
    const h = await this.health(cfg.port)
    if (h.ok) {
      this.attached = true
      this.state = 'attached'
      this.extensionConnected = h.extension
      this.o.onLog(`An engine is already running on port ${cfg.port}; using it.`)
      this.startPolling(cfg.port)
      await this.changed()
      return cfg
    }
    if (!(await this.isInstalled()) || !(await this.isCurrent())) {
      this.o.onLog((await this.isInstalled()) ? 'The bundled engine changed; reinstalling…' : 'Installing the engine…')
      await this.install()
    }
    this.state = 'starting'
    await this.changed()
    const win = process.platform === 'win32'
    const file = win ? this.venvPython() : join(this.venvDir, 'bin', 'computer-use-mcp')
    const args = win ? [join(this.windowsDir, 'server_windows.py')] : []
    // no bytecode next to the bundled sources (read-only in an installed app)
    const env = commandEnv({ PYTHONPATH: undefined, VIRTUAL_ENV: this.venvDir, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' })
    delete env.PYTHONPATH
    this.o.onLog(`Starting the engine on 127.0.0.1:${cfg.port}…`)
    const sup = spawnSupervised(file, args, { cwd: win ? this.windowsDir : this.venvDir, env }, {
      stdout: (d) => d.split(/\r?\n/).filter(Boolean).forEach((l) => this.o.onLog(l)),
      stderr: (d) => d.split(/\r?\n/).filter(Boolean).forEach((l) => this.o.onLog(l))
    })
    this.proc = sup
    void sup.done.then((r) => {
      if (this.proc !== sup) return
      this.proc = null
      this.stopPolling()
      this.extensionConnected = false
      if (!this.stopping) {
        this.state = 'error'
        this.error = r.spawnError ?? `The engine exited (code ${r.code ?? r.signal}). See the log.`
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
      void killTree(this.proc.pid)
    }
  }
}
