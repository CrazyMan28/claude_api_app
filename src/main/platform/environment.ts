import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import { existsSync } from 'node:fs'

const START = '\0FORGE_PATH_START\0'
const END = '\0FORGE_PATH_END\0'
const PROVIDER_SECRET = /^(ANTHROPIC_.*|CLAUDE_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)$/i

/** Keep API credentials out of shell, hook, and local MCP child environments. */
export function withoutProviderSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !PROVIDER_SECRET.test(key)))
}

/** Read only the explicitly delimited PATH, never shell startup output or exported secrets. */
export function parseLoginPath(output: string): string | undefined {
  const start = output.lastIndexOf(START)
  if (start < 0) return undefined
  const end = output.indexOf(END, start + START.length)
  if (end < 0) return undefined
  const value = output.slice(start + START.length, end).replace(/\r?\n$/, '')
  return value && !/[\0\r\n]/.test(value) ? value : undefined
}

/** Preserve toolchain priority, reject relative entries, and include Finder-safe fallbacks. */
export function macCommandPath(loginPath?: string, inheritedPath?: string, home = homedir()): string {
  const entries = [loginPath, inheritedPath, [
    posix.join(home, '.local', 'bin'), posix.join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin',
    '/usr/bin', '/bin', '/usr/sbin', '/sbin'
  ].join(':')].filter(Boolean).flatMap((p) => p!.split(':'))
  return [...new Set(entries.filter((p) => posix.isAbsolute(p) && !/[\0\r\n]/.test(p)))].join(':')
}

/** A broken/interactive shell startup file must never prevent Forge from opening. */
export function readLoginPath(shell: string, env: NodeJS.ProcessEnv, timeoutMs = 3000): Promise<string | undefined> {
  return new Promise((resolve) => {
    let output = ''
    let finished = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (finished) return
      finished = true
      clearTimeout(timer)
      resolve(parseLoginPath(output))
    }
    // printenv uses the exported PATH on both Bourne-family shells and fish.
    const script = "printf '\\0FORGE_PATH_START\\0'; /usr/bin/printenv PATH; printf '\\0FORGE_PATH_END\\0'"
    const child = spawn(shell, ['-i', '-l', '-c', script], {
      env: { ...withoutProviderSecrets(env), TERM: 'dumb' },
      stdio: ['ignore', 'pipe', 'ignore'], detached: true
    })
    const stop = (): void => {
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
      finish()
    }
    child.stdout?.on('data', (data: Buffer) => {
      output += data.toString()
      if (output.length > 65_536) { output = ''; stop() }
    })
    child.once('error', finish)
    child.once('close', finish)
    timer = setTimeout(stop, timeoutMs)
    timer.unref()
  })
}

let initialized: Promise<void> | undefined

/** Call once before starting managers: Finder does not inherit the user's shell PATH. */
export function initializePlatformEnvironment(): Promise<void> {
  if (process.platform !== 'darwin') return Promise.resolve()
  initialized ??= (async () => {
    const configured = process.env.SHELL
    const shell = configured && posix.isAbsolute(configured) && existsSync(configured) ? configured : '/bin/zsh'
    const inherited = process.env.PATH
    // Make common tooling available even when shell initialization times out.
    process.env.PATH = macCommandPath(undefined, inherited)
    const loginPath = await readLoginPath(shell, process.env)
    process.env.PATH = macCommandPath(loginPath, inherited)
  })()
  return initialized
}
