import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { randomInt } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { PAIR_PORT } from './engine'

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
export function findChromium(): string | null {
  if (process.platform === 'win32') {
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
  const url = exe.toLowerCase().includes('msedge') || exe.includes('microsoft-edge') ? 'edge://extensions' : 'chrome://extensions'
  const child = spawn(exe, [url], { detached: true, stdio: 'ignore' })
  child.on('error', () => undefined)
  child.unref()
  return true
}
