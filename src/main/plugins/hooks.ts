import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import type { ApprovalMode } from '@shared/types'
import type { HookEvent, HookInput, HookResult, HookRunner } from '../agent/runtime'
import { shellFor } from '../agent/exec'
import type { HookDef } from './manifest'

export interface ActiveHook {
  pluginId: string
  pluginName: string
  root: string
  hook: HookDef
}

/** Forge tool name → the Claude Code tool names hook matchers are written against. */
const CLAUDE_NAMES: Record<string, string[]> = {
  read_file: ['Read'],
  write_file: ['Write'],
  edit_file: ['Edit', 'MultiEdit'],
  run_command: ['Bash'],
  glob: ['Glob'],
  grep: ['Grep'],
  list_dir: ['LS'],
  task: ['Task', 'Agent']
}

export function claudeNames(tool: string): string[] {
  return CLAUDE_NAMES[tool] ?? [tool]
}

export function matcherMatches(matcher: string | null, tool: string | undefined): boolean {
  if (!matcher || matcher === '*' || matcher === '') return true
  if (!tool) return false
  let re: RegExp
  try {
    re = new RegExp(`^(?:${matcher})$`)
  } catch {
    return false
  }
  return claudeNames(tool).some((n) => re.test(n)) || re.test(tool)
}

function globToRegex(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${esc}$`, 's')
}

/** Claude Code permission-rule style condition, e.g. "Bash(git push *)" or "Edit(src/**)". */
export function conditionMatches(cond: string | null, tool: string | undefined, input: Record<string, unknown> | undefined): boolean {
  if (!cond) return true
  const m = /^([A-Za-z]+)\((.*)\)$/.exec(cond.trim())
  if (!m || !tool) return false
  if (!claudeNames(tool).includes(m[1]!)) return false
  const subject = String(input?.command ?? input?.path ?? input?.file_path ?? input?.pattern ?? '')
  return globToRegex(m[2]!).test(subject.trim())
}

/** Hook stdin in the shape Claude Code hooks expect. */
function hookPayload(event: HookEvent, input: HookInput): Record<string, unknown> {
  const toolName = input.toolName ? claudeNames(input.toolName)[0] : undefined
  const ti = { ...(input.toolInput ?? {}) }
  if (typeof ti.path === 'string' && input.projectDir) ti.file_path = isAbsolute(ti.path) ? ti.path : join(input.projectDir, ti.path)
  return {
    session_id: input.sessionId,
    transcript_path: '',
    cwd: input.projectDir ?? '',
    hook_event_name: event,
    permission_mode: 'default',
    ...(input.agentId ? { agent_id: input.agentId } : {}),
    ...(toolName ? { tool_name: toolName, tool_input: ti } : {}),
    ...(input.toolResponse ? { tool_response: input.toolResponse } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {})
  }
}

interface ProcResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

function runHookProcess(command: string, cwd: string, env: NodeJS.ProcessEnv, stdin: string, timeoutMs: number, signal: AbortSignal): Promise<ProcResult> {
  return new Promise((resolve) => {
    // PowerShell -Command reports any failing native program as exit code 1; hooks rely on the
    // exact code (2 = block), so pass the program's own exit code through.
    const sh = shellFor(process.platform === 'win32' ? `${command}\nif ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }` : command)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const child = spawn(sh.file, sh.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const kill = (): void => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already gone */
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    const onAbort = (): void => kill()
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < 200_000) stdout += d.toString()
    })
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 200_000) stderr += d.toString()
    })
    child.on('error', (e) => {
      stderr += e.message
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolve({ code, stdout, stderr, timedOut })
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(stdin)
  })
}

/**
 * Runs approved plugin hooks. Security boundaries:
 *  - only hooks of enabled plugins whose current content the user approved (activeHooks)
 *  - never in read-only approval mode
 *  - Anthropic credentials are stripped from the environment
 *  - a hook can only deny / block or add context: "allow" decisions are ignored, so hooks can
 *    never skip Forge's own approval prompts
 */
export class PluginHookRunner implements HookRunner {
  constructor(
    private readonly activeHooks: (projectDir: string | null) => ActiveHook[],
    private readonly approvalMode: () => ApprovalMode
  ) {}

  async run(event: HookEvent, input: HookInput, signal: AbortSignal): Promise<HookResult> {
    const result: HookResult = { block: null, context: [], notices: [] }
    if (this.approvalMode() === 'read-only') return result
    const hooks = this.activeHooks(input.projectDir).filter(
      (h) => h.hook.supported && h.hook.event === event && (event === 'PreToolUse' || event === 'PostToolUse' || event === 'PostToolUseFailure' ? matcherMatches(h.hook.matcher, input.toolName) && conditionMatches(h.hook.condition, input.toolName, input.toolInput) : true)
    )
    if (!hooks.length) return result
    const payload = JSON.stringify(hookPayload(event, input))
    const base: NodeJS.ProcessEnv = { ...process.env }
    for (const k of Object.keys(base)) if (/^ANTHROPIC_|^FORGE_/i.test(k)) delete base[k]
    await Promise.all(
      hooks.map(async (h) => {
        const command = h.hook.rawCommand.split('${CLAUDE_PLUGIN_ROOT}').join(h.root).split('$CLAUDE_PLUGIN_ROOT').join(h.root)
        const env = { ...base, CLAUDE_PLUGIN_ROOT: h.root, CLAUDE_PROJECT_DIR: input.projectDir ?? '', FORGE_HOOK: '1' }
        const cwd = input.projectDir ?? h.root
        const timeoutMs = (h.hook.timeout ?? 60) * 1000
        const exec = runHookProcess(command, cwd, env, payload, timeoutMs, signal)
        if (h.hook.async) {
          void exec
          return
        }
        const r = await exec
        const label = `${h.pluginName} (${event} hook)`
        if (r.timedOut) {
          result.notices.push(`${label} timed out after ${h.hook.timeout ?? 60}s and was ignored.`)
          return
        }
        if (r.code === 2) {
          result.block ??= (r.stderr.trim() || r.stdout.trim() || `Blocked by ${label}.`).slice(0, 4000)
          return
        }
        if (r.code !== 0) {
          result.notices.push(`${label} failed (exit ${r.code ?? 'none'}): ${(r.stderr.trim() || r.stdout.trim()).slice(0, 300)}`)
          return
        }
        const out = r.stdout.trim()
        if (out.startsWith('{')) {
          try {
            const j = JSON.parse(out) as Record<string, unknown>
            const hso = (j.hookSpecificOutput ?? {}) as Record<string, unknown>
            const reason = String(j.reason ?? hso.permissionDecisionReason ?? j.stopReason ?? '').slice(0, 4000)
            // Only restrictive decisions are honoured ("allow" / "approve" never bypass Forge's approvals).
            if (j.decision === 'block' || hso.permissionDecision === 'deny' || j.continue === false) result.block ??= reason || `Blocked by ${label}.`
            const ctx = hso.additionalContext ?? j.additionalContext
            if (typeof ctx === 'string' && ctx.trim()) result.context.push(ctx.slice(0, 10_000))
            if (typeof j.systemMessage === 'string' && j.systemMessage.trim()) result.notices.push(`${label}: ${j.systemMessage.slice(0, 500)}`)
          } catch {
            result.notices.push(`${label} printed invalid JSON; ignored.`)
          }
        } else if (out && (event === 'SessionStart' || event === 'UserPromptSubmit')) {
          result.context.push(out.slice(0, 10_000))
        }
      })
    )
    return result
  }
}
