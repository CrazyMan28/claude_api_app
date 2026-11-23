import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { glob } from 'tinyglobby'
import { createTwoFilesPatch } from 'diff'
import type Anthropic from '@anthropic-ai/sdk'
import { EFFORTS, findModel } from '@shared/models'
import type { ApprovalMode, JobSettings, QuestionItem, TodoItem, ToolMeta } from '@shared/types'
import { displayPath, resolveInProject } from './pathsafe'
import { runProcess, shellFor, shellName, truncateMiddle } from './exec'
import { git } from './git'
import { formatTodos, normalizeTodos, todoWriteSchema } from './todos'

/**
 * 'job': managing background jobs the agent already started (with approval)
 * 'todo': the main agent's own plan checklist (touches nothing in the project)
 */
export type ToolKind = 'read' | 'edit' | 'exec' | 'agent' | 'mcp' | 'question' | 'job' | 'todo'

export interface ToolOutput {
  images?: import('@shared/types').ApiBlock[]
  content: string
  isError?: boolean
  meta?: Partial<ToolMeta>
}

export interface ApprovalAsk {
  summary: string
  diff?: string
  /** approval category when it differs from the tool's own kind (e.g. integrating a worktree is an edit) */
  kind?: ToolKind
}

/** Who is calling a tool. */
export interface AgentIdentity {
  /** null for the main agent */
  id: string | null
  /** stable key for locks: the agent id, or "main:<sessionId>" */
  key: string
  label: string
  isMain: boolean
  depth: number
}

export interface SpawnArgs {
  provider?: import('@shared/models').Provider
  description: string
  prompt: string
  model?: string
  effort?: string
  mode: 'wait' | 'background'
  strategy: 'shared' | 'worktree' | 'serialized'
  agentType?: string
}

/** Orchestration operations the agent tools call into (implemented by the SubagentManager). */
export interface SubagentToolApi {
  spawn(args: SpawnArgs, signal: AbortSignal): Promise<ToolOutput>
  status(agentId?: string): Promise<ToolOutput>
  wait(agentId: string, timeoutSeconds: number, signal: AbortSignal): Promise<ToolOutput>
  cancel(agentId: string): Promise<ToolOutput>
  changes(agentId: string): Promise<ToolOutput>
  integrate(agentId: string, approve: (ask: ApprovalAsk) => Promise<boolean>): Promise<ToolOutput>
  discard(agentId: string, approve: (ask: ApprovalAsk) => Promise<boolean>): Promise<ToolOutput>
  retry(agentId: string, mode: 'wait' | 'background', signal: AbortSignal): Promise<ToolOutput>
}

export interface JobRunArgs {
  command: string
  /** absolute, already confined to the agent's directory */
  cwd: string
  toolUseId: string | null
  timeoutSeconds?: number
  maxRuntimeSeconds?: number
  background?: boolean
}

/** Background command jobs of one agent (implemented by the JobManager; ownership enforced there). */
export interface JobToolApi {
  limits(): JobSettings
  /** start a command; `onEnd` runs when the process really ends (releases write coordination) */
  run(args: JobRunArgs, signal: AbortSignal, onEnd?: () => void): Promise<ToolOutput>
  status(jobId: string): Promise<ToolOutput>
  output(jobId: string, o: { stream?: 'combined' | 'stdout' | 'stderr'; offset?: number; maxChars?: number }): Promise<ToolOutput>
  wait(jobId: string, seconds: number, signal: AbortSignal): Promise<ToolOutput>
  kill(jobId: string): Promise<ToolOutput>
  extend(jobId: string, maxRuntimeSeconds: number): Promise<ToolOutput>
  list(includeFinished: boolean): Promise<ToolOutput>
}

export interface SkillToolApi {
  load(name: string): Promise<ToolOutput>
  readFile(name: string, path: string): Promise<ToolOutput>
}

export interface ToolContext {
  projectDir: string
  signal: AbortSignal
  toolUseId: string
  agent: AgentIdentity
  /** Resolves true when the user (or the approval mode) allows the action. */
  requestApproval(ask: ApprovalAsk): Promise<boolean>
  /**
   * Shared-directory write coordination: returns an error when another agent holds the
   * project's exclusive writer lease. Worktree agents and the main agent's own tree pass.
   */
  beginWrite?(): { error: string } | { release: () => void }
  /** serialize writes to one file across agents */
  withFileLock?<T>(absPath: string, fn: () => Promise<T>): Promise<T>
  subagents?: SubagentToolApi
  skills?: SkillToolApi
  /** background command jobs of this agent */
  jobs?: JobToolApi
  /** main agent only */
  askUser?(questions: QuestionItem[]): Promise<ToolOutput>
  /** main agent only: replace this session's todo list */
  setTodos?(todos: TodoItem[]): Promise<void>
}

/** Values tool descriptions depend on (allowlists, custom agents...). */
export interface ToolEnv {
  allowedModels: string[]
  allowedEfforts: string[]
  defaultModel: string
  defaultEffort: string
  customAgents: { name: string; description: string }[]
  canNest: boolean
  isMain: boolean
  /** command timeout settings (for the run_command description) */
  jobs?: JobSettings
}

export interface ToolDef<S extends z.ZodType> {
  name: string
  kind: ToolKind
  description: string
  /** dynamic description (e.g. lists the allowed subagent models) */
  describe?(env: ToolEnv): string
  schema: S
  /** raw JSON schema for the API (MCP tools); otherwise derived from `schema` */
  jsonSchema?: Record<string, unknown>
  /** MCP: tool declared readOnlyHint and the server is trusted to say so */
  trustedReadOnly?: boolean
  run(input: z.infer<S>, ctx: ToolContext): Promise<ToolOutput>
}

const IGNORE = ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/out/**', '**/.next/**', '**/__pycache__/**', '**/.venv/**']
const MAX_READ_CHARS = 250_000

export function defineTool<S extends z.ZodType>(d: ToolDef<S>): ToolDef<S> {
  return d
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

async function readTextFile(abs: string): Promise<string> {
  const buf = await fs.readFile(abs)
  if (isBinary(buf)) throw new Error('File appears to be binary; refusing to read it as text.')
  return buf.toString('utf8')
}

async function readIfExists(abs: string): Promise<string | null> {
  try {
    return await readTextFile(abs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

function makeDiff(path: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, '', '', { context: 3 })
}

const lock = <T>(ctx: ToolContext, abs: string, fn: () => Promise<T>): Promise<T> => (ctx.withFileLock ? ctx.withFileLock(abs, fn) : fn())

const CHANGED_MSG = (rel: string): string =>
  `${rel} changed after you read it (another agent or the user edited it while this change waited), so the write was not applied. Read the file again and redo the change.`

const readFile = defineTool({
  name: 'read_file',
  kind: 'read',
  description:
    'Read a text file from the project. Returns lines prefixed with line numbers (1-based). Use offset/limit for large files.',
  schema: z
    .object({
      path: z.string().describe('File path, relative to the project root'),
      offset: z.number().int().min(1).optional().describe('First line to return (1-based)'),
      limit: z.number().int().min(1).max(5000).optional().describe('Maximum number of lines (default 2000)')
    })
    .strict(),
  async run(input, ctx) {
    const abs = await resolveInProject(ctx.projectDir, input.path)
    const text = await readTextFile(abs)
    const lines = text.split(/\r?\n/)
    const start = (input.offset ?? 1) - 1
    const slice = lines.slice(start, start + (input.limit ?? 2000))
    let out = slice.map((l, i) => `${String(start + i + 1).padStart(6)}\t${l}`).join('\n')
    if (out.length > MAX_READ_CHARS) out = out.slice(0, MAX_READ_CHARS) + '\n… [truncated; use offset/limit]'
    const more = start + slice.length < lines.length ? `\n\n(${lines.length} lines total; showing ${start + 1}-${start + slice.length})` : ''
    return { content: (out || '(empty file)') + more, meta: { path: displayPath(ctx.projectDir, abs) } }
  }
})

const writeFile = defineTool({
  name: 'write_file',
  kind: 'edit',
  description:
    'Create a new file or completely overwrite an existing one with the given content. Prefer edit_file for changes to existing files.',
  schema: z
    .object({
      path: z.string().describe('File path, relative to the project root'),
      content: z.string().describe('The complete new file content')
    })
    .strict(),
  async run(input, ctx) {
    const abs = await resolveInProject(ctx.projectDir, input.path)
    const rel = displayPath(ctx.projectDir, abs)
    const before = await readIfExists(abs)
    const diff = makeDiff(rel, before ?? '', input.content)
    const ok = await ctx.requestApproval({ summary: `${before !== null ? 'Overwrite' : 'Create'} ${rel}`, diff })
    if (!ok) return { content: 'The user denied this file write.', isError: true, meta: { status: 'denied', path: rel, diff } }
    const guard = ctx.beginWrite?.()
    if (guard && 'error' in guard) return { content: guard.error, isError: true, meta: { path: rel } }
    try {
      return await lock(ctx, abs, async () => {
        if ((await readIfExists(abs)) !== before) return { content: CHANGED_MSG(rel), isError: true, meta: { path: rel } }
        await fs.mkdir(dirname(abs), { recursive: true })
        await fs.writeFile(abs, input.content, 'utf8')
        const lines = input.content.split('\n').length
        return { content: `${before !== null ? 'Overwrote' : 'Created'} ${rel} (${lines} lines).`, meta: { path: rel, diff } }
      })
    } finally {
      if (guard && 'release' in guard) guard.release()
    }
  }
})

const editFile = defineTool({
  name: 'edit_file',
  kind: 'edit',
  description:
    'Replace an exact string in a file. old_string must match the file exactly (including indentation) and be unique unless replace_all is true. Read the file first.',
  schema: z
    .object({
      path: z.string().describe('File path, relative to the project root'),
      old_string: z.string().min(1).describe('Exact text to replace'),
      new_string: z.string().describe('Replacement text'),
      replace_all: z.boolean().optional().describe('Replace every occurrence (default false)')
    })
    .strict(),
  async run(input, ctx) {
    const abs = await resolveInProject(ctx.projectDir, input.path)
    const rel = displayPath(ctx.projectDir, abs)
    const before = await readTextFile(abs)
    let oldS = input.old_string
    let newS = input.new_string
    // Windows files are often CRLF while the model writes LF.
    if (!before.includes(oldS) && before.includes('\r\n') && !oldS.includes('\r\n')) {
      const crlf = oldS.replace(/\n/g, '\r\n')
      if (before.includes(crlf)) {
        oldS = crlf
        newS = newS.replace(/\r?\n/g, '\r\n')
      }
    }
    const count = before.split(oldS).length - 1
    if (count === 0) {
      return { content: `old_string was not found in ${rel}. Read the file again and copy the text exactly.`, isError: true }
    }
    if (count > 1 && !input.replace_all) {
      return {
        content: `old_string occurs ${count} times in ${rel}. Add surrounding context to make it unique, or set replace_all.`,
        isError: true
      }
    }
    const after = input.replace_all ? before.split(oldS).join(newS) : before.replace(oldS, () => newS)
    const diff = makeDiff(rel, before, after)
    const ok = await ctx.requestApproval({ summary: `Edit ${rel}`, diff })
    if (!ok) return { content: 'The user denied this edit.', isError: true, meta: { status: 'denied', path: rel, diff } }
    const guard = ctx.beginWrite?.()
    if (guard && 'error' in guard) return { content: guard.error, isError: true, meta: { path: rel } }
    try {
      return await lock(ctx, abs, async () => {
        if ((await readIfExists(abs)) !== before) return { content: CHANGED_MSG(rel), isError: true, meta: { path: rel } }
        await fs.writeFile(abs, after, 'utf8')
        return { content: `Edited ${rel} (${input.replace_all ? count : 1} replacement${count > 1 && input.replace_all ? 's' : ''}).`, meta: { path: rel, diff } }
      })
    } finally {
      if (guard && 'release' in guard) guard.release()
    }
  }
})

const listDir = defineTool({
  name: 'list_dir',
  kind: 'read',
  description: 'List the entries of a directory in the project (directories end with "/").',
  schema: z.object({ path: z.string().optional().describe('Directory, relative to the project root (default ".")') }).strict(),
  async run(input, ctx) {
    const abs = await resolveInProject(ctx.projectDir, input.path ?? '.')
    const entries = await fs.readdir(abs, { withFileTypes: true })
    const rows = entries
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 1000)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    return { content: rows.length ? rows.join('\n') : '(empty directory)' }
  }
})

const globTool = defineTool({
  name: 'glob',
  kind: 'read',
  description: 'Find files by glob pattern (e.g. "src/**/*.ts"). Ignores node_modules, .git and build output.',
  schema: z
    .object({
      pattern: z.string().min(1).describe('Glob pattern relative to the search directory'),
      path: z.string().optional().describe('Directory to search from (default project root)')
    })
    .strict(),
  async run(input, ctx) {
    const abs = await resolveInProject(ctx.projectDir, input.path ?? '.')
    const files = await glob(input.pattern, { cwd: abs, ignore: IGNORE, dot: true, onlyFiles: true })
    files.sort()
    const shown = files.slice(0, 500)
    const note = files.length > shown.length ? `\n… and ${files.length - shown.length} more` : ''
    return { content: shown.length ? shown.join('\n') + note : 'No files matched.' }
  }
})

const grepTool = defineTool({
  name: 'grep',
  kind: 'read',
  description:
    'Search file contents with a JavaScript regular expression. Returns "path:line: text" matches. Use include to restrict files (glob).',
  schema: z
    .object({
      pattern: z.string().min(1).describe('Regular expression'),
      path: z.string().optional().describe('Directory to search (default project root)'),
      include: z.string().optional().describe('Glob of files to search, e.g. "**/*.ts" (default all files)'),
      case_insensitive: z.boolean().optional(),
      files_only: z.boolean().optional().describe('Only list matching file paths')
    })
    .strict(),
  async run(input, ctx) {
    const abs = await resolveInProject(ctx.projectDir, input.path ?? '.')
    let re: RegExp
    try {
      re = new RegExp(input.pattern, input.case_insensitive ? 'i' : '')
    } catch (err) {
      return { content: `Invalid regular expression: ${(err as Error).message}`, isError: true }
    }
    const files = await glob(input.include ?? '**/*', { cwd: abs, ignore: IGNORE, dot: true, onlyFiles: true })
    files.sort()
    const out: string[] = []
    const MAX = 300
    for (const f of files) {
      if (ctx.signal.aborted) break
      if (out.length >= MAX) break
      const full = `${abs}/${f}`
      let buf: Buffer
      try {
        const st = await fs.stat(full)
        if (st.size > 2_000_000) continue
        buf = await fs.readFile(full)
      } catch {
        continue
      }
      if (isBinary(buf)) continue
      const lines = buf.toString('utf8').split(/\r?\n/)
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i] ?? '')) {
          if (input.files_only) {
            out.push(f)
            break
          }
          out.push(`${f}:${i + 1}: ${(lines[i] ?? '').slice(0, 300)}`)
          if (out.length >= MAX) break
        }
      }
    }
    if (!out.length) return { content: 'No matches.' }
    return { content: out.join('\n') + (out.length >= MAX ? `\n… (stopped at ${MAX} results; narrow the search)` : '') }
  }
})

const runCommand = defineTool({
  name: 'run_command',
  kind: 'exec',
  get description() {
    return `Run a shell command in the project directory using ${shellName()}. Use for builds, tests, package managers and git. Commands are non-interactive (no stdin); stdout and stderr are returned.`
  },
  describe(env) {
    const j = env.jobs
    return [
      `Run a shell command in the project directory using ${shellName()}. Use for builds, tests, package managers and git. Commands are non-interactive (no stdin); stdout and stderr are returned.`,
      j
        ? `timeout_seconds (default ${j.defaultForegroundSeconds}, max ${j.maxForegroundSeconds}) is how long to wait in the foreground. A command still running after that is NOT killed: it continues as a background job and you get its job id right away, then a <background-job> notification when it ends.`
        : 'timeout_seconds is how long to wait for the command.',
      j
        ? `run_in_background: true starts it as a background job immediately (dev servers, long test suites, watchers). max_runtime_seconds (default ${j.defaultMaxRuntimeSeconds}, max ${j.maxRuntimeCapSeconds}) is the real deadline: the process tree is terminated after it.`
        : '',
      'Manage jobs with command_status, command_output, command_wait, command_kill, command_extend_timeout and command_list. Background commands need the same approval as foreground ones.'
    ]
      .filter(Boolean)
      .join('\n')
  },
  schema: z
    .object({
      command: z.string().min(1).describe('The command line to run'),
      timeout_seconds: z.number().int().min(1).max(3600).optional().describe('Foreground wait in seconds before the command moves to the background (it keeps running)'),
      run_in_background: z.boolean().optional().describe('Start as a background job and return its id immediately'),
      max_runtime_seconds: z.number().int().min(1).max(7 * 86400).optional().describe('Hard deadline for the process; it is terminated after this'),
      cwd: z.string().optional().describe('Working directory relative to the project root (default root)')
    })
    .strict(),
  async run(input, ctx) {
    const cwd = await resolveInProject(ctx.projectDir, input.cwd ?? '.')
    const ok = await ctx.requestApproval({ summary: input.run_in_background ? `${input.command}  (in the background)` : input.command })
    if (!ok) return { content: 'The user denied running this command.', isError: true, meta: { status: 'denied' } }
    const guard = ctx.beginWrite?.()
    if (guard && 'error' in guard) return { content: guard.error, isError: true }
    if (ctx.jobs) {
      // The write lease (shared-folder coordination) is held until the process really ends,
      // also when it continues in the background.
      const release = guard && 'release' in guard ? guard.release : undefined
      return ctx.jobs.run(
        { command: input.command, cwd, toolUseId: ctx.toolUseId, timeoutSeconds: input.timeout_seconds, maxRuntimeSeconds: input.max_runtime_seconds, background: input.run_in_background },
        ctx.signal,
        release
      )
    }
    try {
      const sh = shellFor(input.command)
      const r = await runProcess(sh.file, sh.args, { cwd, timeoutMs: (input.timeout_seconds ?? 120) * 1000, signal: ctx.signal })
      const parts: string[] = []
      if (r.stdout.trim()) parts.push(r.stdout.trimEnd())
      if (r.stderr.trim()) parts.push(`[stderr]\n${r.stderr.trimEnd()}`)
      if (r.timedOut) parts.push(`[timed out after ${input.timeout_seconds ?? 120}s]`)
      if (r.aborted) parts.push('[stopped by user]')
      parts.push(`[exit code: ${r.exitCode ?? 'none'}]`)
      return { content: truncateMiddle(parts.join('\n\n')), isError: r.exitCode !== 0 }
    } finally {
      if (guard && 'release' in guard) guard.release()
    }
  }
})

const gitStatusTool = defineTool({
  name: 'git_status',
  kind: 'read',
  description: 'Show the git branch and working tree status of the project.',
  schema: z.object({}).strict(),
  async run(_input, ctx) {
    const r = await git(ctx.projectDir, ['status', '--short', '--branch'], ctx.signal)
    return r.ok ? { content: r.out.trim() || 'Clean working tree.' } : { content: r.err || 'Not a git repository.', isError: true }
  }
})

const gitDiffTool = defineTool({
  name: 'git_diff',
  kind: 'read',
  description: 'Show uncommitted changes (git diff). Set staged to see the index, path to limit to one file.',
  schema: z.object({ staged: z.boolean().optional(), path: z.string().optional() }).strict(),
  async run(input, ctx) {
    const args = ['diff', '--no-ext-diff', '--stat', '--patch']
    if (input.staged) args.push('--cached')
    if (input.path) args.push('--', await resolveInProject(ctx.projectDir, input.path))
    const r = await git(ctx.projectDir, args, ctx.signal)
    return r.ok ? { content: truncateMiddle(r.out.trim() || 'No changes.') } : { content: r.err, isError: true }
  }
})

const gitLogTool = defineTool({
  name: 'git_log',
  kind: 'read',
  description: 'Show recent commits (one line each).',
  schema: z.object({ count: z.number().int().min(1).max(200).optional() }).strict(),
  async run(input, ctx) {
    const r = await git(ctx.projectDir, ['log', `-n${input.count ?? 20}`, '--oneline', '--decorate'], ctx.signal)
    return r.ok ? { content: r.out.trim() || 'No commits yet.' } : { content: r.err, isError: true }
  }
})

// ---------------------------------------------------------------- background command jobs

const noJobs: ToolOutput = { content: 'Background jobs are not available here.', isError: true }
const jobId = z.string().regex(/^job-[0-9a-f]{8}$/).describe('The job id returned by run_command')

const commandStatusTool = defineTool({
  name: 'command_status',
  kind: 'job',
  description: 'Status of a background command job: running or how it ended, elapsed time, exit code, maximum runtime.',
  schema: z.object({ job_id: jobId }).strict(),
  async run(input, ctx) {
    return ctx.jobs ? ctx.jobs.status(input.job_id) : noJobs
  }
})

const commandOutputTool = defineTool({
  name: 'command_output',
  kind: 'job',
  description:
    'Read the captured output of a background job. Without offset you get the latest output; pass the returned next_offset as offset later to read only what was printed since (incremental).',
  schema: z
    .object({
      job_id: jobId,
      stream: z.enum(['combined', 'stdout', 'stderr']).optional().describe('Default combined (stdout and stderr interleaved)'),
      offset: z.number().int().min(0).optional().describe('Character offset to read from (next_offset of a previous call)'),
      max_chars: z.number().int().min(100).max(200_000).optional().describe('Default 20000')
    })
    .strict(),
  async run(input, ctx) {
    return ctx.jobs ? ctx.jobs.output(input.job_id, { stream: input.stream, offset: input.offset, maxChars: input.max_chars }) : noJobs
  }
})

const commandWaitTool = defineTool({
  name: 'command_wait',
  kind: 'job',
  description: 'Wait for a background job to finish, at most timeout_seconds. If it is still running then, its status is returned (it keeps running) instead of waiting longer.',
  schema: z.object({ job_id: jobId, timeout_seconds: z.number().int().min(1).max(3600).optional().describe('Default 60; capped by Settings') }).strict(),
  async run(input, ctx) {
    return ctx.jobs ? ctx.jobs.wait(input.job_id, input.timeout_seconds ?? 60, ctx.signal) : noJobs
  }
})

const commandKillTool = defineTool({
  name: 'command_kill',
  kind: 'job',
  description: 'Stop a background job: terminates its process and all child processes. Its captured output stays readable.',
  schema: z.object({ job_id: jobId }).strict(),
  async run(input, ctx) {
    return ctx.jobs ? ctx.jobs.kill(input.job_id) : noJobs
  }
})

const commandExtendTool = defineTool({
  name: 'command_extend_timeout',
  kind: 'job',
  description: "Change a running job's maximum runtime (total seconds since it started), within the limit set in Settings.",
  schema: z.object({ job_id: jobId, max_runtime_seconds: z.number().int().min(1).max(7 * 86400) }).strict(),
  async run(input, ctx) {
    return ctx.jobs ? ctx.jobs.extend(input.job_id, input.max_runtime_seconds) : noJobs
  }
})

const commandListTool = defineTool({
  name: 'command_list',
  kind: 'job',
  description: 'List your background jobs: running ones and finished ones whose result you have not seen (include_finished for all recent jobs).',
  schema: z.object({ include_finished: z.boolean().optional() }).strict(),
  async run(input, ctx) {
    return ctx.jobs ? ctx.jobs.list(!!input.include_finished) : noJobs
  }
})

// ---------------------------------------------------------------- subagent orchestration

const noSubagents: ToolOutput = { content: 'Subagents are not available here.', isError: true }
const agentId = z.string().min(1).max(64).describe('The subagent id returned by task')

const modelList = (env: ToolEnv): string =>
  env.allowedModels.length ? env.allowedModels.map((m) => `${m} (${findModel(m)?.label ?? 'unknown price'})`).join(', ') : '(none: delegation is disabled in Settings)'

const taskTool = defineTool({
  name: 'task',
  kind: 'agent',
  description: 'Delegate a self-contained task to a subagent.',
  describe(env) {
    const agents = env.customAgents.length
      ? `\n\nCustom agent types (agent_type): ${env.customAgents.map((a) => `${a.name}: ${a.description.slice(0, 160)}`).join('; ')}.`
      : ''
    return [
      'Delegate a self-contained task to a subagent that has the same tools and the same approval rules as you (it cannot do anything you cannot).',
      `Model: choose one of the allowed models: ${modelList(env)}. Default: ${env.defaultModel}. Pick a stronger model for reviews and hard reasoning, a cheaper one for simple searches. Requests for any other model are refused.`,
      `Effort: one of ${env.allowedEfforts.join(', ')} (default ${env.defaultEffort}).`,
      'mode "wait" (default) blocks until the subagent finishes and returns its report. mode "background" returns an agent id immediately; keep working, check progress with agent_status, block on it later with agent_wait, and you will be notified with its report when it finishes.',
      'strategy: "shared" (default) works in the project folder directly and suits reads/investigation; "worktree" gives it an isolated git worktree for parallel coding (review with agent_changes, apply with agent_integrate); "serialized" lets it edit the shared folder with exclusive write access (other agents cannot write there until it ends).',
      'Give it a complete standalone prompt: it does not see this conversation. It cannot ask the user questions.' + agents
    ].join('\n')
  },
  schema: z
    .object({
      description: z.string().min(1).max(120).describe('Short (3-8 word) label for the task'),
      prompt: z.string().min(1).describe('Full instructions for the subagent'),
      model: z.string().max(100).optional().describe('Model id (or opus/sonnet/haiku) from the allowed list'),
      effort: z.enum(EFFORTS as [string, ...string[]]).optional().describe('Thinking effort'),
      mode: z.enum(['wait', 'background']).optional().describe('wait (default) or background'),
      strategy: z.enum(['shared', 'worktree', 'serialized']).optional().describe('Working-directory strategy (default shared)'),
      provider: z.enum(['anthropic', 'openai']).optional().describe('Choose a provider explicitly; when model is omitted use its configured delegation default. Cross-provider routes must be enabled in Settings.'),
      agent_type: z.string().max(120).optional().describe('Run as a custom agent definition from an installed plugin')
    })
    .strict(),
  async run(input, ctx) {
    if (!ctx.subagents) return noSubagents
    return ctx.subagents.spawn(
      {
        description: input.description,
        prompt: input.prompt,
        model: input.model,
        effort: input.effort,
        mode: input.mode ?? 'wait',
        strategy: input.strategy ?? 'shared',
        provider: input.provider,
        agentType: input.agent_type
      },
      ctx.signal
    )
  }
})

const agentStatusTool = defineTool({
  name: 'agent_status',
  kind: 'agent',
  description: 'Show the status, progress and cost of your subagents (or one of them). Completed background reports are included once.',
  schema: z.object({ agent_id: agentId.optional() }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.status(input.agent_id) : noSubagents
  }
})

const agentWaitTool = defineTool({
  name: 'agent_wait',
  kind: 'agent',
  description: 'Block until a background subagent finishes (or the timeout passes) and return its report.',
  schema: z.object({ agent_id: agentId, timeout_seconds: z.number().int().min(1).max(3600).optional().describe('Default 600') }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.wait(input.agent_id, input.timeout_seconds ?? 600, ctx.signal) : noSubagents
  }
})

const agentCancelTool = defineTool({
  name: 'agent_cancel',
  kind: 'agent',
  description: 'Stop one of your subagents (and its own subagents). Its history and any worktree are kept.',
  schema: z.object({ agent_id: agentId }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.cancel(input.agent_id) : noSubagents
  }
})

const agentChangesTool = defineTool({
  name: 'agent_changes',
  kind: 'agent',
  description: "Show what a subagent changed: for worktree agents the full diff of its worktree against where it started; for shared/serialized agents the file edits it made.",
  schema: z.object({ agent_id: agentId }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.changes(input.agent_id) : noSubagents
  }
})

const agentIntegrateTool = defineTool({
  name: 'agent_integrate',
  kind: 'agent',
  description:
    "Apply a finished worktree subagent's changes to the project folder. Conflicts with the current files are detected first and nothing is applied in that case (you then get the conflicting files to resolve by hand). Follows the edit approval rules.",
  schema: z.object({ agent_id: agentId }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.integrate(input.agent_id, (ask) => ctx.requestApproval({ ...ask, kind: 'edit' })) : noSubagents
  }
})

const agentDiscardTool = defineTool({
  name: 'agent_discard',
  kind: 'agent',
  description: "Remove a worktree subagent's worktree without applying it. Its work is committed to its branch first, so it stays recoverable. Follows the edit approval rules.",
  schema: z.object({ agent_id: agentId }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.discard(input.agent_id, (ask) => ctx.requestApproval({ ...ask, kind: 'edit' })) : noSubagents
  }
})

const agentRetryTool = defineTool({
  name: 'agent_retry',
  kind: 'agent',
  description: 'Run a failed, cancelled or interrupted subagent again with the same task, model and strategy (as a new subagent).',
  schema: z.object({ agent_id: agentId, mode: z.enum(['wait', 'background']).optional() }).strict(),
  async run(input, ctx) {
    return ctx.subagents ? ctx.subagents.retry(input.agent_id, input.mode ?? 'wait', ctx.signal) : noSubagents
  }
})

// ---------------------------------------------------------------- skills

const loadSkillTool = defineTool({
  name: 'load_skill',
  kind: 'read',
  description: 'Load the full instructions (SKILL.md) of one of the available skills listed in your system prompt. Load a skill when its description matches the task.',
  schema: z.object({ name: z.string().min(1).max(200).describe('Skill name as listed') }).strict(),
  async run(input, ctx) {
    return ctx.skills ? ctx.skills.load(input.name) : { content: 'No skills are available.', isError: true }
  }
})

const readSkillFileTool = defineTool({
  name: 'read_skill_file',
  kind: 'read',
  description: 'Read a supporting file (template, reference, script source) that ships with a skill. Paths are relative to the skill folder.',
  schema: z.object({ skill: z.string().min(1).max(200), path: z.string().min(1).max(500) }).strict(),
  async run(input, ctx) {
    return ctx.skills ? ctx.skills.readFile(input.skill, input.path) : { content: 'No skills are available.', isError: true }
  }
})

// ---------------------------------------------------------------- ask_user_question (main agent only)

const questionSchema = z
  .object({
    header: z.string().min(1).max(40).describe('Very short heading, e.g. "Database"'),
    question: z.string().min(1).max(1000).describe('The question'),
    description: z.string().max(2000).optional().describe('Optional context shown under the question'),
    type: z.enum(['single', 'multi', 'text']).describe('single: radio options; multi: checkboxes; text: free-form answer'),
    options: z
      .array(z.object({ label: z.string().min(1).max(200), description: z.string().max(500).optional() }).strict())
      .max(10)
      .optional()
      .describe('Choices for single/multi (2-10)'),
    allow_other: z.boolean().optional().describe('Offer an "Other" free-text choice (single/multi)'),
    required: z.boolean().optional().describe('Default true'),
    placeholder: z.string().max(200).optional()
  })
  .strict()

export function normalizeQuestions(input: z.infer<typeof questionSchema>[]): QuestionItem[] | string {
  const out: QuestionItem[] = []
  for (const [i, q] of input.entries()) {
    const options = q.options ?? []
    if (q.type !== 'text' && options.length < 2 && !q.allow_other) return `Question ${i + 1} ("${q.header}") needs at least 2 options or allow_other.`
    if (new Set(options.map((o) => o.label)).size !== options.length) return `Question ${i + 1} has duplicate option labels.`
    out.push({
      id: `q${i + 1}`,
      header: q.header,
      question: q.question,
      ...(q.description ? { description: q.description } : {}),
      type: q.type,
      options: q.type === 'text' ? [] : options,
      allowOther: q.type !== 'text' && !!q.allow_other,
      required: q.required ?? true,
      ...(q.placeholder ? { placeholder: q.placeholder } : {})
    })
  }
  return out
}

const askUserQuestionTool = defineTool({
  name: 'ask_user_question',
  kind: 'question',
  description:
    'Ask the user one or more clarifying questions in a single interactive card (radio choices, checkboxes, free text, optional "Other"). The run pauses until they answer on the PC or their phone. Use it only when you genuinely cannot proceed well without their decision; group related questions into one call.',
  schema: z.object({ questions: z.array(questionSchema).min(1).max(6) }).strict(),
  async run(input, ctx) {
    // Enforced here as well as in the tool registry: subagents never get this tool.
    if (!ctx.agent.isMain || !ctx.askUser) {
      return { content: 'ask_user_question is only available to the main agent. Report what you need clarified in your final report instead.', isError: true }
    }
    const qs = normalizeQuestions(input.questions)
    if (typeof qs === 'string') return { content: qs, isError: true }
    return ctx.askUser(qs)
  }
})

const todoWriteTool = defineTool({
  name: 'todo_write',
  kind: 'todo',
  description:
    "Create and update your plan for the current task as a checklist the user sees live (side panel, chat and phone). Use it for work with 3 or more distinct steps, or when the user gives you several things to do; skip it for trivial one-step requests. Send the COMPLETE list every time (it replaces the previous one). Keep exactly one item in_progress while you work, mark items completed as soon as they are done (never batch), add items you discover, and remove ones that no longer apply. Only mark an item completed when it is really finished (tests pass, nothing left half-done). The user cannot edit this list; it is your progress report.",
  schema: todoWriteSchema,
  async run(input, ctx) {
    if (!ctx.agent.isMain || !ctx.setTodos) {
      return { content: 'todo_write is only available to the main agent. Track your steps in your final report instead.', isError: true }
    }
    const items = normalizeTodos(input)
    if (typeof items === 'string') return { content: items, isError: true }
    await ctx.setTodos(items)
    return { content: formatTodos(items) }
  }
})

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDef<any>

export const CORE_TOOLS: AnyTool[] = [readFile, writeFile, editFile, listDir, globTool, grepTool, runCommand, gitStatusTool, gitDiffTool, gitLogTool]
/** background job management (available wherever run_command is) */
export const JOB_TOOLS: AnyTool[] = [commandStatusTool, commandOutputTool, commandWaitTool, commandKillTool, commandExtendTool, commandListTool]
export const AGENT_TOOLS: AnyTool[] = [taskTool, agentStatusTool, agentWaitTool, agentCancelTool, agentChangesTool, agentIntegrateTool, agentDiscardTool, agentRetryTool]
export const SKILL_TOOLS: AnyTool[] = [loadSkillTool, readSkillFileTool]
export const QUESTION_TOOL: AnyTool = askUserQuestionTool
export const TODO_TOOL: AnyTool = todoWriteTool
/** Everything a main agent with a project can get (MCP tools are added per session). */
export const ALL_TOOLS: AnyTool[] = [...CORE_TOOLS, ...JOB_TOOLS, ...AGENT_TOOLS, ...SKILL_TOOLS, QUESTION_TOOL, TODO_TOOL]

/** Claude Code tool names (used by plugin agents and hooks) mapped to Forge tools. */
export const CLAUDE_TOOL_ALIASES: Record<string, string[]> = {
  Read: ['read_file'],
  Write: ['write_file'],
  Edit: ['edit_file'],
  MultiEdit: ['edit_file'],
  NotebookEdit: ['edit_file'],
  Bash: ['run_command'],
  Glob: ['glob'],
  Grep: ['grep'],
  LS: ['list_dir'],
  Task: ['task'],
  Agent: ['task'],
  TodoWrite: ['todo_write']
}

export interface ToolSetOptions {
  isMain: boolean
  hasProject: boolean
  /** may this agent delegate further */
  canDelegate: boolean
  hasSkills: boolean
  mcpTools: AnyTool[]
  /** custom agent definition: restrict to these (Forge or Claude Code names); never widens */
  allow?: string[] | null
}

/**
 * The tool set for one agent. Subagents get the same tools as the main agent (permissions are
 * enforced at approval time), minus ask_user_question and todo_write, minus delegation past the depth limit.
 */
export function buildToolSet(o: ToolSetOptions): AnyTool[] {
  if (!o.hasProject) return []
  let tools: AnyTool[] = [...CORE_TOOLS, ...JOB_TOOLS]
  if (o.canDelegate) tools.push(...AGENT_TOOLS)
  else tools.push(...AGENT_TOOLS.filter((t) => t.name !== 'task' && t.name !== 'agent_retry'))
  if (o.hasSkills) tools.push(...SKILL_TOOLS)
  tools.push(...o.mcpTools)
  if (o.isMain) tools.push(QUESTION_TOOL, TODO_TOOL)
  if (o.allow && o.allow.length) {
    const names = new Set<string>()
    for (const a of o.allow) {
      const trimmed = a.trim()
      for (const n of CLAUDE_TOOL_ALIASES[trimmed] ?? [trimmed]) names.add(n)
    }
    // agent bookkeeping tools follow "task"; MCP tools match mcp__server__* prefixes too
    tools = tools.filter(
      (t) =>
        names.has(t.name) ||
        (t.kind === 'agent' && names.has('task')) ||
        (t.kind === 'job' && names.has('run_command')) ||
        (t.kind === 'read' && (t.name.startsWith('git_') || t.name.endsWith('_skill') || t.name === 'read_skill_file')) ||
        [...names].some((n) => n.endsWith('*') && t.name.startsWith(n.slice(0, -1)))
    )
  }
  return tools
}

export function toolByName(tools: AnyTool[], name: string): AnyTool | undefined {
  return tools.find((t) => t.name === name)
}

/** API tool definitions; eager_input_streaming because every request is streamed. */
export function apiToolDefs(tools: AnyTool[], env?: ToolEnv): Anthropic.Beta.BetaTool[] {
  return tools.map((t) => {
    let schema: Record<string, unknown>
    if (t.jsonSchema) {
      schema = { ...t.jsonSchema }
    } else {
      schema = z.toJSONSchema(t.schema) as Record<string, unknown>
    }
    delete schema.$schema
    if (schema.type !== 'object') schema = { type: 'object', properties: {} }
    return {
      name: t.name,
      description: (env && t.describe ? t.describe(env) : t.description).slice(0, 10_000),
      input_schema: schema as Anthropic.Beta.BetaTool['input_schema'],
      eager_input_streaming: true
    }
  })
}

/** Decide whether a tool call needs a prompt, runs automatically, or is refused. */
export function approvalPolicy(mode: ApprovalMode, kind: ToolKind, opts: { trustedReadOnly?: boolean } = {}): 'allow' | 'ask' | 'deny' {
  // 'job': status/output/wait/kill/extend of processes the agent already got approval to start
  if (kind === 'read' || kind === 'agent' || kind === 'question' || kind === 'job' || kind === 'todo') return 'allow'
  if (kind === 'mcp' && opts.trustedReadOnly) return 'allow'
  switch (mode) {
    case 'auto':
      return 'allow'
    case 'auto-edits':
      // remote MCP actions are not file edits: they still ask
      return kind === 'edit' ? 'allow' : 'ask'
    case 'read-only':
      return 'deny'
    default:
      return 'ask'
  }
}

/** Validate model input against the tool's schema before running (eager streaming skips server validation). */
export async function executeTool(tool: AnyTool, rawInput: unknown, ctx: ToolContext): Promise<ToolOutput> {
  if ((tool.kind === 'question' || tool.kind === 'todo') && !ctx.agent.isMain) {
    return { content: `${tool.name} is only available to the main agent.`, isError: true }
  }
  const parsed = tool.schema.safeParse(rawInput)
  if (!parsed.success) {
    return {
      content: JSON.stringify({ INVALID_INPUT: parsed.error.issues.map((i: z.core.$ZodIssue) => `${i.path.join('.')}: ${i.message}`), received: rawInput }),
      isError: true
    }
  }
  try {
    return await tool.run(parsed.data, ctx)
  } catch (err) {
    return { content: `Error: ${(err as Error).message}`, isError: true }
  }
}
