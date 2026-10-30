import { spawn, spawnSync, type ChildProcess } from 'node:child_process'

export interface ExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  aborted: boolean
}

const MAX_CAPTURE = 2_000_000
/** after the process exits, how long to wait for its output pipes to close (grandchildren can hold them open) */
const CLOSE_GRACE_MS = 2_000
/** after a kill, how long before the supervisor gives up waiting for the OS and settles anyway */
const KILL_WATCHDOG_MS = 5_000

/** Environment variables never handed to processes the agent (or a plugin hook) starts. */
const SECRET_ENV = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_API_KEY|CLAUDE_CODE_OAUTH_TOKEN)$/i

/** process.env without Anthropic credentials, plus non-interactive defaults for git and pagers. */
export function commandEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!SECRET_ENV.test(k)) env[k] = v
  return { ...env, GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', ...extra }
}

/**
 * Terminate a process and all of its descendants. Windows: `taskkill /T /F` (the tree is
 * walked by the OS). Linux/macOS: the child is started in its own process group, which is
 * killed as a whole. Resolves once the kill was issued (bounded: never hangs).
 */
export function killTree(pid: number | undefined | null): Promise<void> {
  if (!pid) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        clearTimeout(t)
        resolve()
      }
      const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      const t = setTimeout(() => {
        try {
          k.kill()
          process.kill(pid)
        } catch {
          /* already gone */
        }
        finish()
      }, KILL_WATCHDOG_MS)
      k.on('exit', finish)
      k.on('error', () => {
        try {
          process.kill(pid)
        } catch {
          /* already gone */
        }
        finish()
      })
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
  return Promise.resolve()
}

/**
 * Synchronous variant for app shutdown, when there is no event loop left to wait on. Several
 * trees are killed with one bounded taskkill call on Windows (quitting never waits per job).
 */
export function killTreeSync(pids: number | undefined | null | readonly (number | null | undefined)[]): void {
  const list = (Array.isArray(pids) ? pids : [pids]).filter((p): p is number => typeof p === 'number' && p > 0)
  if (!list.length) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', [...list.flatMap((p) => ['/pid', String(p)]), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 })
    for (const p of list) {
      try {
        process.kill(p) // in case taskkill was too slow: at least the direct child goes
      } catch {
        /* already gone */
      }
    }
    return
  }
  for (const p of list) {
    try {
      process.kill(-p, 'SIGKILL')
    } catch {
      try {
        process.kill(p, 'SIGKILL')
      } catch {
        /* already gone */
      }
    }
  }
}

let winShell: string | null = null

/** On Windows prefer PowerShell 7 (`pwsh`, supports && and ||); fall back to Windows PowerShell 5.1. */
export function windowsShell(): string {
  if (winShell === null) {
    const r = spawnSync('where.exe', ['pwsh.exe'], { windowsHide: true, encoding: 'utf8', timeout: 5000 })
    winShell = r.status === 0 && r.stdout.trim() ? 'pwsh.exe' : 'powershell.exe'
  }
  return winShell
}

/** Human-readable name of the shell `run_command` uses, for the tool description and system prompt. */
export function shellName(): string {
  if (process.platform !== 'win32') return 'bash'
  return windowsShell() === 'pwsh.exe' ? 'PowerShell 7 (pwsh)' : 'Windows PowerShell 5.1 (no && or || operators; chain with ";" and check $LASTEXITCODE)'
}

/** Shell used for `run_command`: PowerShell on Windows, bash elsewhere. */
export function shellFor(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    const prelude = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference="SilentlyContinue"; '
    return {
      file: windowsShell(),
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', prelude + command]
    }
  }
  return { file: '/bin/bash', args: ['-c', command] }
}

export interface SupervisedExit {
  code: number | null
  signal: NodeJS.Signals | null
  /** the process could not be started (e.g. ENOENT) */
  spawnError: string | null
}

export interface Supervised {
  child: ChildProcess
  pid: number | null
  /** settles exactly once: on exit (after a bounded wait for the pipes), spawn failure, or forceSettle */
  done: Promise<SupervisedExit>
  /** stop waiting for the OS (used after a kill that did not take effect in time) */
  forceSettle(): void
}

/**
 * Spawn a process under supervision. Output arrives through callbacks as text. The returned
 * `done` promise always settles: a process whose descendants keep its stdout/stderr open
 * after it exited does not keep the caller waiting (the pipes are closed after a grace period).
 */
export function spawnSupervised(
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string },
  on: { stdout?(text: string): void; stderr?(text: string): void } = {}
): Supervised {
  let settle!: (r: SupervisedExit) => void
  const done = new Promise<SupervisedExit>((r) => (settle = r))
  let settled = false
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
  let graceTimer: NodeJS.Timeout | null = null
  const child = spawn(file, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // own process group on POSIX so the whole tree can be killed
    detached: process.platform !== 'win32'
  })
  const finish = (r: SupervisedExit): void => {
    if (settled) return
    settled = true
    if (graceTimer) clearTimeout(graceTimer)
    child.stdout?.destroy()
    child.stderr?.destroy()
    settle(r)
  }
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (d: string) => on.stdout?.(d))
  child.stderr?.on('data', (d: string) => on.stderr?.(d))
  child.stdout?.on('error', () => undefined)
  child.stderr?.on('error', () => undefined)
  child.on('error', (err) => {
    // spawn failure (no pid); errors after a successful start (e.g. a failed kill) are not an exit
    if (child.pid === undefined) finish({ code: null, signal: null, spawnError: err.message })
  })
  child.on('exit', (code, signal) => {
    exitInfo = { code, signal }
    graceTimer = setTimeout(() => finish({ ...exitInfo!, spawnError: null }), CLOSE_GRACE_MS)
  })
  child.on('close', (code, signal) => finish({ code: exitInfo?.code ?? code, signal: exitInfo?.signal ?? signal, spawnError: null }))
  if (opts.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => undefined)
    child.stdin.end(opts.stdin)
  }
  return {
    child,
    pid: child.pid ?? null,
    done,
    forceSettle: () => finish({ code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, spawnError: null })
  }
}

/**
 * Run a process to completion with a hard deadline. Never hangs: on timeout or abort the
 * whole process tree is killed, and if the OS does not report the exit soon after, the
 * result is returned anyway.
 */
export function runProcess(
  file: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv; stdin?: string; replaceEnv?: boolean }
): Promise<ExecResult> {
  let stdout = ''
  let stderr = ''
  let timedOut = false
  let aborted = false
  let sup: Supervised
  try {
    sup = spawnSupervised(file, args, { cwd: opts.cwd, env: opts.replaceEnv ? (opts.env ?? {}) : commandEnv(opts.env), stdin: opts.stdin }, {
      stdout: (d) => {
        if (stdout.length < MAX_CAPTURE) stdout += d
      },
      stderr: (d) => {
        if (stderr.length < MAX_CAPTURE) stderr += d
      }
    })
  } catch (err) {
    return Promise.resolve({ exitCode: null, stdout: '', stderr: (err as Error).message, timedOut: false, aborted: false })
  }
  let watchdog: NodeJS.Timeout | null = null
  const kill = (): void => {
    void killTree(sup.pid)
    watchdog ??= setTimeout(() => sup.forceSettle(), KILL_WATCHDOG_MS)
  }
  const onAbort = (): void => {
    aborted = true
    kill()
  }
  const timer = setTimeout(() => {
    timedOut = true
    kill()
  }, opts.timeoutMs)
  if (opts.signal?.aborted) onAbort()
  else opts.signal?.addEventListener('abort', onAbort, { once: true })
  return sup.done.then((r) => {
    clearTimeout(timer)
    if (watchdog) clearTimeout(watchdog)
    opts.signal?.removeEventListener('abort', onAbort)
    if (r.spawnError) stderr += `${stderr ? '\n' : ''}${r.spawnError}`
    return { exitCode: r.spawnError ? null : r.code, stdout, stderr, timedOut, aborted }
  })
}

/** Keep the head and tail of long output so the model sees both the start and the error at the end. */
export function truncateMiddle(text: string, max = 30_000): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n\n… [${text.length - max} characters truncated] …\n\n${text.slice(-half)}`
}

/** Drop secrets from command output before it is stored, shown or sent to the model. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text
  for (const s of secrets) if (s && s.length >= 8 && out.includes(s)) out = out.split(s).join('[REDACTED]')
  return out
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[REDACTED]')
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1[REDACTED]')
    .replace(/(X-Gateway-Token\s*[:=]\s*)\S+/gi, '$1[REDACTED]')
}
