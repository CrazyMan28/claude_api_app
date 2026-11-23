import { spawn } from 'node:child_process'
import { existsSync, promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, posix } from 'node:path'
import { randomInt } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { PAIR_PORT } from './engine'
import { canonicalPathIdentity } from '../platform/paths'

/**
 * One-paste Chrome pairing, compatible with the extension's Options → "Pair with a code".
 *
 * The extension opens ws://127.0.0.1:<port>/control/pair?code=NNNNNN and expects one JSON
 * message: {ok, bearer, bearer_port, control_token, control_port}. Cindro's daemon serves that
 * on 8795; Forge serves its own on 8797 (Forge's copy of the extension defaults to it), loopback
 * only, just while a code is live (single use, 5 minutes, a few wrong guesses close it). If 8797
 * is taken, another free port is used and shown next to the code. Forge never uses 8795.
 */

export const PAIR_DEFAULT_PORT = PAIR_PORT
const PAIR_TTL_MS = 5 * 60_000
const MAX_BAD_ATTEMPTS = 5

export interface PairingStart {
  code: string
  port: number
  expiresAt: number
}

export class ChromePairing {
  private wss: WebSocketServer | null = null
  private timer: NodeJS.Timeout | null = null
  private code: string | null = null

  constructor(
    private readonly creds: () => Promise<{ bearer: string | null; port: number }>,
    private readonly onPaired: () => void = () => {}
  ) {}

  private listen(port: number): Promise<WebSocketServer> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({ host: '127.0.0.1', port, path: '/control/pair', maxPayload: 4096 })
      wss.once('listening', () => resolve(wss))
      wss.once('error', reject)
    })
  }

  async start(preferredPort = PAIR_DEFAULT_PORT): Promise<PairingStart> {
    this.stop()
    const { bearer } = await this.creds()
    if (!bearer) throw new Error('Start the computer-use engine first (it creates the token the extension needs).')
    let wss: WebSocketServer
    try {
      wss = await this.listen(preferredPort)
    } catch {
      wss = await this.listen(0) // Forge's pairing port is busy: any free loopback port
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    this.wss = wss
    this.code = code
    let bad = 0
    wss.on('connection', (ws, req) => {
      void (async () => {
        const got = new URL(req.url ?? '', 'http://127.0.0.1').searchParams.get('code')
        if (!this.code || got !== this.code) {
          ws.send(JSON.stringify({ ok: false, error: 'invalid or expired code' }))
          ws.close()
          if (++bad >= MAX_BAD_ATTEMPTS) this.stop()
          return
        }
        const c = await this.creds()
        const port = (wss.address() as AddressInfo).port
        ws.send(JSON.stringify({ ok: true, bearer: c.bearer, bearer_port: c.port, control_token: '', control_port: port }))
        ws.close()
        this.stop() // single use
        this.onPaired()
      })()
    })
    const expiresAt = Date.now() + PAIR_TTL_MS
    this.timer = setTimeout(() => this.stop(), PAIR_TTL_MS)
    this.timer.unref?.()
    return { code, port: (wss.address() as AddressInfo).port, expiresAt }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.code = null
    const w = this.wss
    this.wss = null
    if (w) {
      for (const c of w.clients) c.terminate()
      w.close()
    }
  }
}

function which(bin: string): string | null {
  for (const d of (process.env.PATH ?? '').split(delimiter)) {
    if (!d) continue
    for (const ext of process.platform === 'win32' ? ['.exe', ''] : ['']) {
      const p = join(d, bin + ext)
      if (existsSync(p)) return p
    }
  }
  return null
}

/** Installed Chromium-family browser (Chrome first, then Edge/Brave/Chromium), or null. */
export function findChromium(platform = process.platform, home = homedir(), exists: (path: string) => boolean = existsSync): string | null {
  if (platform === 'darwin') {
    const browsers = [
      ['Google Chrome.app', 'Google Chrome'], ['Microsoft Edge.app', 'Microsoft Edge'],
      ['Brave Browser.app', 'Brave Browser'], ['Chromium.app', 'Chromium']
    ]
    for (const [bundle, executable] of browsers) {
      for (const root of ['/Applications', posix.join(home, 'Applications')]) {
        const path = posix.join(root, bundle!, 'Contents', 'MacOS', executable!)
        if (exists(path)) return path
      }
    }
  }
  if (platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[]
    const rel = [join('Google', 'Chrome', 'Application', 'chrome.exe'), join('Microsoft', 'Edge', 'Application', 'msedge.exe'), join('BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe')]
    for (const r of rel) for (const root of roots) if (existsSync(join(root, r))) return join(root, r)
    return which('chrome') ?? which('msedge') ?? which('brave')
  }
  for (const b of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge', 'microsoft-edge-stable', 'msedge']) {
    const p = which(b)
    if (p) return p
  }
  return null
}

/** Launch the browser straight at chrome://extensions (the OS can't route chrome:// URLs). */
export function openExtensionsPage(): boolean {
  const exe = findChromium()
  if (!exe) return false
  const url = /msedge|microsoft[ -]edge/i.test(exe) ? 'edge://extensions' : 'chrome://extensions'
  // LaunchServices reuses the browser's running application; spawning its binary can fail
  // when another browser instance owns the profile lock.
  const bundle = process.platform === 'darwin' ? /^(.+\.app)\/Contents\/MacOS\//.exec(exe)?.[1] : undefined
  const child = bundle
    ? spawn('/usr/bin/open', ['-a', bundle, url], { detached: true, stdio: 'ignore' })
    : spawn(exe, [url], { detached: true, stdio: 'ignore' })
  child.on('error', () => undefined)
  child.unref()
  return true
}

/** Browser user-data roots to scan for loaded unpacked extensions. */
function browserDataDirs(): { browser: string; dir: string }[] {
  const home = homedir()
  if (process.platform === 'win32') {
    const l = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    return [
      { browser: 'Chrome', dir: join(l, 'Google', 'Chrome', 'User Data') },
      { browser: 'Edge', dir: join(l, 'Microsoft', 'Edge', 'User Data') },
      { browser: 'Brave', dir: join(l, 'BraveSoftware', 'Brave-Browser', 'User Data') }
    ]
  }
  if (process.platform === 'darwin') {
    const a = join(home, 'Library', 'Application Support')
    return [
      { browser: 'Chrome', dir: join(a, 'Google', 'Chrome') },
      { browser: 'Edge', dir: join(a, 'Microsoft Edge') },
      { browser: 'Brave', dir: join(a, 'BraveSoftware', 'Brave-Browser') },
      { browser: 'Chromium', dir: join(a, 'Chromium') }
    ]
  }
  return [
    { browser: 'Chrome', dir: join(home, '.config', 'google-chrome') },
    { browser: 'Chromium', dir: join(home, '.config', 'chromium') },
    { browser: 'Edge', dir: join(home, '.config', 'microsoft-edge') },
    { browser: 'Brave', dir: join(home, '.config', 'BraveSoftware', 'Brave-Browser') }
  ]
}

const samePath = (a: string, b: string): boolean => canonicalPathIdentity(a) === canonicalPathIdentity(b)

/**
 * Where (browser + profile) the unpacked extension in `extensionDir` is registered, read from each
 * profile's Secure Preferences. Empty when Chrome never loaded that exact folder. Chrome reloads
 * an already-loaded folder (e.g. Cindro's) when it is picked again, which looks like "nothing
 * was added", so this tells the two apart.
 */
export async function findLoadedExtension(extensionDir: string, roots = browserDataDirs()): Promise<string[]> {
  const found: string[] = []
  for (const { browser, dir } of roots) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const e of entries) {
      if (!e.isDirectory() || !(e.name === 'Default' || /^Profile \d+$/.test(e.name))) continue
      for (const f of ['Secure Preferences', 'Preferences']) {
        const raw = await fs.readFile(join(dir, e.name, f), 'utf8').catch(() => '')
        if (!raw) continue
        let settings: Record<string, { path?: unknown }> = {}
        try {
          settings = JSON.parse(raw)?.extensions?.settings ?? {}
        } catch {
          continue
        }
        if (Object.values(settings).some((v) => typeof v?.path === 'string' && samePath(v.path, extensionDir))) {
          found.push(`${browser} (${e.name})`)
          break
        }
      }
    }
  }
  return found
}
