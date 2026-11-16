import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type Anthropic from '@anthropic-ai/sdk'
import { JobManager } from '../src/main/agent/jobs'
import { Agent } from '../src/main/agent/agent'
import { executeTool, toolByName, ALL_TOOLS, type AgentIdentity, type ToolContext } from '../src/main/agent/tools'
import { DEFAULT_JOBS, SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { redactSecrets, runProcess, shellFor } from '../src/main/agent/exec'
import type { AgentEvent, JobSettings } from '../src/shared/types'
import { RoutedStreamer, fakeCipher, message, subagentIdOf, tempDir, waitFor } from './helpers'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming

// real processes (and PowerShell start-up on Windows) make these slower than pure unit tests
vi.setConfig({ testTimeout: 60_000 })

let dataDir: string
let projectDir: string
const managers: JobManager[] = []

const SCRIPTS: Record<string, string> = {
  'ok.js': "console.log('hello out'); console.error('hello err')",
  'fail.js': "console.error('boom'); process.exit(1)",
  // the original failure: a command that never exits
  'hang.js': "console.log('started'); setInterval(() => {}, 1000)",
  'sleep.js': "const ms = Number(process.argv[2] || 1000); setTimeout(() => console.log('slept ' + ms), ms)",
  'tick.js': "let n = 0; const max = Number(process.argv[2] || 5); const t = setInterval(() => { console.log('line ' + (++n)); if (n >= max) clearInterval(t) }, 150)",
  'tree.js':
    "const { spawn } = require('child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('fs').writeFileSync(process.argv[2], String(c.pid)); console.log('spawned'); setInterval(() => {}, 1000)",
  'secret.js': "console.log('key=sk-ant-api03-abcdefghijklmnop and token my-super-secret-token-123 done')",
  // keeps stdout open in a grandchild after the parent exits (pipe-holding descendant)
  // (its pid is written to argv[2] so the test can clean it up and leave no process behind)
  'orphan.js':
    "const { spawn } = require('child_process'); const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true }); c.unref(); require('fs').writeFileSync(process.argv[2], String(c.pid)); console.log('parent done')"
}

beforeEach(() => {
  dataDir = tempDir('forge-jobs-data-')
  projectDir = tempDir('forge-jobs-proj-')
  for (const [n, s] of Object.entries(SCRIPTS)) writeFileSync(join(projectDir, n), s)
})

afterEach(async () => {
  // never leave processes behind
  for (const m of managers.splice(0)) m.shutdown()
})

const main: AgentIdentity = { id: null, key: 'main:s1', label: 'the main agent', isMain: true, depth: 0 }
const sub = (id: string): AgentIdentity => ({ id, key: id, label: `subagent "${id}"`, isMain: false, depth: 1 })
const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function makeJobs(over: Partial<JobSettings> = {}, opts: { live?: Set<string>; parents?: Map<string, string>; dir?: string } = {}) {
  const pending: { sid: string; key: string; quiet: boolean }[] = []
  const events: AgentEvent[] = []
  const settings: JobSettings = { ...DEFAULT_JOBS, ...over }
  const live = opts.live ?? new Set<string>()
  const parents = opts.parents ?? new Map<string, string>()
  const jm = new JobManager({
    dataDir: opts.dir ?? dataDir,
    settings: () => settings,
    emit: (_s, e) => events.push(e),
    secrets: () => ['my-super-secret-token-123'],
    onPending: (sid, key, quiet) => pending.push({ sid, key, quiet }),
    isLiveAgent: (id) => live.has(id),
    isWithin: (a, anc) => {
      let cur = a
      for (let i = 0; cur && i < 10; i++) {
        if (cur === anc) return true
        cur = parents.get(cur) ?? null
      }
      return false
    }
  })
  managers.push(jm)
  return { jm, pending, events, settings, live }
}

const jobIdOf = (text: string): string => /job-[0-9a-f]{8}/.exec(text)![0]
const never = new AbortController().signal

describe('foreground and background commands', () => {
  it('returns normal output when the command finishes within the foreground timeout', async () => {
    const { jm, pending } = makeJobs()
    const api = jm.toolApi('s1', main)
    const r = await api.run({ command: 'node ok.js', cwd: projectDir, toolUseId: 't1', timeoutSeconds: 60 }, never)
    expect(r.isError).toBeFalsy()
    expect(r.content).toContain('hello out')
    expect(r.content).toContain('[stderr]\nhello err')
    expect(r.content).toContain('[exit code: 0]')
    const j = jm.get(r.meta!.jobId!)!
    expect(j.status).toBe('completed')
    expect(j.delivered).toBe(true)
    await new Promise((res) => setTimeout(res, 50))
    expect(pending).toHaveLength(0) // the result went to the tool call: no extra notification
    expect(await jm.drainInbox('main:s1')).toEqual([])
  })

  it('REGRESSION: a command that never exits returns control after the foreground timeout and keeps running', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const t0 = Date.now()
    const r = await api.run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't1', timeoutSeconds: 2 }, never)
    const took = Date.now() - t0
    expect(took).toBeGreaterThanOrEqual(1900)
    expect(took).toBeLessThan(15_000)
    expect(r.isError).toBeFalsy()
    expect(r.content).toMatch(/moved to the background \(it was NOT stopped\)/)
    const id = jobIdOf(r.content)
    expect(r.meta?.jobId).toBe(id)
    expect(jm.isRunning(id)).toBe(true)
    const j = jm.get(id)!
    expect(j.background).toBe(true)
    expect(isAlive(j.pid!)).toBe(true)
    // the agent can carry on: status/output work while the process keeps running
    expect((await api.status(id)).content).toContain('Status: running')
    await waitFor(async () => (await api.output(id, {})).content.includes('started'))
    // and it can be stopped later, process tree included
    const k = await api.kill(id)
    expect(k.content).toMatch(/was cancelled/)
    expect(jm.get(id)!.status).toBe('cancelled')
    await waitFor(() => !isAlive(j.pid!))
  })

  it('run_in_background returns immediately with a job id; command_wait collects the result', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const t0 = Date.now()
    const r = await api.run({ command: 'node sleep.js 1500', cwd: projectDir, toolUseId: 't1', background: true }, never)
    expect(Date.now() - t0).toBeLessThan(1500)
    expect(r.content).toMatch(/^Background job started\nJob ID: job-[0-9a-f]{8}\nStatus: running\nCommand: node sleep\.js 1500/)
    const id = jobIdOf(r.content)
    const w1 = await api.wait(id, 1, never)
    if (jm.isRunning(id)) expect(w1.content).toMatch(/still running after waiting 1s/)
    const w2 = await api.wait(id, 60, never)
    expect(w2.content).toContain('completed successfully')
    expect(w2.content).toContain('slept 1500')
    expect(jm.get(id)!.delivered).toBe(true)
  })

  it('notifies about successful and failed background jobs exactly once', async () => {
    const { jm, pending } = makeJobs()
    const api = jm.toolApi('s1', main)
    const ok = jobIdOf((await api.run({ command: 'node ok.js', cwd: projectDir, toolUseId: 'a', background: true }, never)).content)
    const bad = jobIdOf((await api.run({ command: 'node fail.js', cwd: projectDir, toolUseId: 'b', background: true }, never)).content)
    await waitFor(() => pending.length === 2)
    expect(pending.every((p) => p.key === 'main:s1' && !p.quiet)).toBe(true)
    const blocks = await jm.drainInbox('main:s1')
    const text = blocks.map((b) => String(b.text)).join('\n')
    expect(text).toContain(`<background-job job_id="${ok}" status="completed">`)
    expect(text).toContain(`Background job ${ok} completed successfully. Exit code 0.`)
    expect(text).toContain(`Background job ${bad} failed. Exit code 1.`)
    expect(text).toContain('Use command_output to inspect the failure.')
    expect(text).toContain('boom')
    expect(await jm.drainInbox('main:s1')).toEqual([]) // no duplicates
    // delivery state is persisted
    const saved = JSON.parse(readFileSync(join(dataDir, 'jobs', 'index.json'), 'utf8')) as { jobs: { id: string; delivered: boolean }[] }
    await waitFor(() => JSON.parse(readFileSync(join(dataDir, 'jobs', 'index.json'), 'utf8')).jobs.every((j: { delivered: boolean }) => j.delivered))
    expect(saved.jobs.map((j) => j.id).sort()).toEqual([ok, bad].sort())
  })

  it('terminates a job at its maximum runtime and reports it', async () => {
    const { jm, pending } = makeJobs()
    const api = jm.toolApi('s1', main)
    const r = await api.run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't', background: true, maxRuntimeSeconds: 2 }, never)
    const id = jobIdOf(r.content)
    const pid = jm.get(id)!.pid!
    await waitFor(() => jm.get(id)!.status === 'timed_out', 20_000)
    await waitFor(() => !isAlive(pid))
    await waitFor(() => pending.length === 1)
    const text = String((await jm.drainInbox('main:s1'))[0]!.text)
    expect(text).toContain(`Background job ${id} exceeded its maximum runtime (2s) and was terminated.`)
    expect(text).toContain('started') // captured output preserved
  })

  it('extends the maximum runtime within the Settings cap', async () => {
    const { jm } = makeJobs({ maxRuntimeCapSeconds: 120 })
    const api = jm.toolApi('s1', main)
    const id = jobIdOf((await api.run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't', background: true, maxRuntimeSeconds: 2 }, never)).content)
    const ext = await api.extend(id, 60)
    expect(ext.isError).toBeFalsy()
    expect(ext.content).toMatch(/up to 1m in total/)
    const tooMuch = await api.extend(id, 500)
    expect(tooMuch.isError).toBe(true)
    expect(tooMuch.content).toMatch(/above the maximum runtime allowed/)
    await new Promise((res) => setTimeout(res, 3000))
    expect(jm.get(id)!.status).toBe('running') // the old 2s deadline no longer applies
    expect(jm.get(id)!.maxRuntimeSec).toBe(60)
    const over = await api.run({ command: 'node ok.js', cwd: projectDir, toolUseId: 'x', maxRuntimeSeconds: 500 }, never)
    expect(over.isError).toBe(true)
    await api.kill(id)
  })

  it('kills the whole process tree (child processes included)', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const pidFile = join(projectDir, 'child.pid')
    const id = jobIdOf((await api.run({ command: `node tree.js "${pidFile}"`, cwd: projectDir, toolUseId: 't', background: true }, never)).content)
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0, 20_000)
    const childPid = Number(readFileSync(pidFile, 'utf8'))
    expect(isAlive(childPid)).toBe(true)
    await api.kill(id)
    await waitFor(() => !isAlive(childPid), 15_000)
    expect(jm.get(id)!.status).toBe('cancelled')
  })

  it('runs concurrent jobs and enforces the concurrency limit', async () => {
    const { jm } = makeJobs({ maxConcurrentJobs: 3 })
    const api = jm.toolApi('s1', main)
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push(jobIdOf((await api.run({ command: 'node sleep.js 1500', cwd: projectDir, toolUseId: `t${i}`, background: true }, never)).content))
    expect(jm.runningCount()).toBe(3)
    const fourth = await api.run({ command: 'node ok.js', cwd: projectDir, toolUseId: 't4', background: true }, never)
    expect(fourth.isError).toBe(true)
    expect(fourth.content).toMatch(/already running/)
    await waitFor(() => ids.every((id) => jm.get(id)!.status === 'completed'), 20_000)
    const list = await api.list(true)
    for (const id of ids) expect(list.content).toContain(id)
  })

  it('captures stdout/stderr incrementally with offsets', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const id = jobIdOf((await api.run({ command: 'node tick.js 8', cwd: projectDir, toolUseId: 't', background: true }, never)).content)
    await waitFor(async () => (await jm.output(id)).text.includes('line 2'), 15_000)
    const first = await jm.output(id, { offset: 0 })
    expect(first.text).toContain('line 1')
    await waitFor(() => jm.get(id)!.status === 'completed', 15_000)
    const next = await jm.output(id, { offset: first.nextOffset })
    expect(next.text).toContain('line 8')
    expect(next.text).not.toContain('line 1\n')
    const viaTool = await api.output(id, { offset: first.nextOffset })
    expect(viaTool.content).toContain(`next_offset=${next.nextOffset}`)
    // stdout and stderr are also kept apart
    const f = await api.run({ command: 'node fail.js', cwd: projectDir, toolUseId: 'f', timeoutSeconds: 60 }, never)
    expect((await jm.output(f.meta!.jobId!, { stream: 'stderr' })).text).toContain('boom')
    expect((await jm.output(f.meta!.jobId!, { stream: 'stdout' })).text).not.toContain('boom')
  })

  it('redacts credentials from captured output', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const r = await api.run({ command: 'node secret.js', cwd: projectDir, toolUseId: 't', timeoutSeconds: 60 }, never)
    expect(r.content).not.toContain('abcdefghijklmnop')
    expect(r.content).not.toContain('my-super-secret-token-123')
    expect(r.content).toContain('[REDACTED]')
    const logPath = join(dataDir, 'jobs', `${r.meta!.jobId}.log`)
    await waitFor(() => existsSync(logPath) && readFileSync(logPath, 'utf8').includes('done'))
    expect(readFileSync(logPath, 'utf8')).not.toContain('my-super-secret-token-123')
    expect(redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123')).toBe('Authorization: Bearer [REDACTED]')
  })

  it('never hangs on a command whose child keeps the output pipes open', async () => {
    const t0 = Date.now()
    const pidFile = join(projectDir, 'orphan.pid')
    const sh = shellFor(`node orphan.js "${pidFile}"`)
    try {
      const r = await runProcess(sh.file, sh.args, { cwd: projectDir, timeoutMs: 60_000 })
      expect(r.stdout).toContain('parent done')
      expect(Date.now() - t0).toBeLessThan(20_000)
    } finally {
      // the detached grandchild would otherwise hold inherited handles (and the test runner) for 30s
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, 'utf8')))
        } catch {
          /* already gone */
        }
      }
    }
  })

  it('a background job whose grandchild keeps the output pipes open still completes and notifies', async () => {
    const { jm, pending } = makeJobs()
    const api = jm.toolApi('s1', main)
    const pidFile = join(projectDir, 'orphan-bg.pid')
    try {
      const id = jobIdOf((await api.run({ command: `node orphan.js "${pidFile}"`, cwd: projectDir, toolUseId: 't', background: true }, never)).content)
      await waitFor(() => jm.get(id)!.status === 'completed', 20_000)
      expect((await jm.output(id)).text).toContain('parent done')
      await waitFor(() => pending.length === 1)
      expect(jm.runningCount()).toBe(0)
    } finally {
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, 'utf8')))
        } catch {
          /* already gone */
        }
      }
    }
  })

  it('reports a command that cannot be started as an error instead of hanging', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const t0 = Date.now()
    const r = await api.run({ command: 'node ok.js', cwd: join(projectDir, 'no-such-dir'), toolUseId: 't', timeoutSeconds: 30 }, never)
    expect(Date.now() - t0).toBeLessThan(15_000)
    expect(r.isError).toBe(true)
    expect(jm.runningCount()).toBe(0)
    if (r.meta?.jobId) expect(jm.get(r.meta.jobId)!.status).toBe('failed')
  })

  it('works with the native shell of this platform (PowerShell on Windows, bash on Linux)', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const cmd = process.platform === 'win32' ? '$x = 6 * 7; Write-Output "answer $x"' : 'x=$((6*7)); echo "answer $x"'
    const r = await api.run({ command: cmd, cwd: projectDir, toolUseId: 't', timeoutSeconds: 60 }, never)
    expect(r.content).toContain('answer 42')
  })
})

describe('races and exactly-once delivery', () => {
  it('a command finishing right at the foreground timeout gets exactly one result', async () => {
    const { jm, pending } = makeJobs()
    const api = jm.toolApi('s1', main)
    const outcomes: { id: string; foreground: boolean }[] = []
    await Promise.all(
      [900, 1000, 1100, 1200].map(async (ms, i) => {
        const r = await api.run({ command: `node sleep.js ${ms}`, cwd: projectDir, toolUseId: `t${i}`, timeoutSeconds: 1 }, never)
        outcomes.push({ id: r.meta!.jobId!, foreground: !/moved to the background/.test(r.content) })
      })
    )
    await waitFor(() => outcomes.every((o) => jm.get(o.id)!.status === 'completed'), 20_000)
    await new Promise((res) => setTimeout(res, 100))
    const notified = (await jm.drainInbox('main:s1')).map((b) => /job_id="([^"]+)"/.exec(String(b.text))![1])
    for (const o of outcomes) {
      // either the tool call returned the final output, or a notification carries it — never both, never neither
      expect(o.foreground ? !notified.includes(o.id) : notified.includes(o.id)).toBe(true)
      expect(jm.get(o.id)!.delivered).toBe(true)
    }
    expect(pending.length).toBe(outcomes.filter((o) => !o.foreground).length)
  })

  it('stopping the run during a foreground wait stops the command and resolves the tool call', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(), 1500)
    const r = await api.run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't', timeoutSeconds: 120 }, ctl.signal)
    expect(r.content).toContain('[stopped]')
    expect(jm.get(r.meta!.jobId!)!.status).toBe('cancelled')
  })
})

describe('restart, shutdown and ownership', () => {
  it('marks jobs of a crashed Forge as interrupted on restart and notifies once', async () => {
    const first = makeJobs()
    const id = jobIdOf((await first.jm.toolApi('s1', main).run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't', background: true }, never)).content)
    await waitFor(async () => (await first.jm.output(id)).text.includes('started'))
    await new Promise((res) => setTimeout(res, 100)) // index written
    // a second manager on the same data folder = Forge restarted after a crash
    const second = makeJobs({}, { dir: dataDir })
    const fixed = await second.jm.load()
    expect(fixed.map((j) => j.id)).toEqual([id])
    expect(second.jm.get(id)!.status).toBe('interrupted')
    expect(second.jm.isRunning(id)).toBe(false) // never claims an unsupervised process is running
    expect(second.jm.pendingCount('main:s1')).toBe(1)
    expect(second.jm.pendingCount('main:s1', true)).toBe(0) // quiet: no automatic run at startup
    const text = String((await second.jm.drainInbox('main:s1'))[0]!.text)
    expect(text).toMatch(/was interrupted/)
    expect((await second.jm.output(id)).text).toContain('started') // output kept from the log file
    expect(await second.jm.drainInbox('main:s1')).toEqual([])
    first.jm.shutdown()
  })

  it('kills running jobs at shutdown and records them as interrupted', async () => {
    const { jm } = makeJobs()
    const api = jm.toolApi('s1', main)
    const pidFile = join(projectDir, 'child.pid')
    const id = jobIdOf((await api.run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't', background: true }, never)).content)
    const id2 = jobIdOf((await api.run({ command: `node tree.js "${pidFile}"`, cwd: projectDir, toolUseId: 't2', background: true }, never)).content)
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').length > 0, 20_000)
    const childPid = Number(readFileSync(pidFile, 'utf8'))
    const pid = jm.get(id)!.pid!
    const t0 = Date.now()
    jm.shutdown()
    expect(Date.now() - t0).toBeLessThan(8000) // quitting never waits per job
    await waitFor(() => !isAlive(pid) && !isAlive(childPid), 15_000)
    const saved = JSON.parse(readFileSync(join(dataDir, 'jobs', 'index.json'), 'utf8')) as { jobs: { id: string; status: string }[] }
    expect(saved.jobs.find((j) => j.id === id)!.status).toBe('interrupted')
    expect(saved.jobs.find((j) => j.id === id2)!.status).toBe('interrupted')
    expect(jm.runningCount()).toBe(0)
  })

  it('a save still in flight at shutdown cannot overwrite the interrupted record', async () => {
    const { jm } = makeJobs({ maxRuntimeCapSeconds: 600 })
    const api = jm.toolApi('s1', main)
    const id = jobIdOf((await api.run({ command: 'node hang.js', cwd: projectDir, toolUseId: 't', background: true }, never)).content)
    const pid = jm.get(id)!.pid!
    jm.extend(id, 500) // queues an async save of the record while it is still running
    jm.shutdown()
    await waitFor(() => !isAlive(pid), 15_000)
    await new Promise((r) => setTimeout(r, 300)) // let any queued write land
    const saved = JSON.parse(readFileSync(join(dataDir, 'jobs', 'index.json'), 'utf8')) as { jobs: { id: string; status: string }[] }
    expect(saved.jobs.find((j) => j.id === id)!.status).toBe('interrupted')
  })

  it('subagents only reach their own (and their children\'s) jobs; notifications go to the launcher', async () => {
    const live = new Set(['A', 'B'])
    const parents = new Map([['A2', 'A']])
    const { jm, pending } = makeJobs({}, { live, parents })
    const mainJob = jobIdOf((await jm.toolApi('s1', main).run({ command: 'node hang.js', cwd: projectDir, toolUseId: 'm', background: true }, never)).content)
    const aJob = jobIdOf((await jm.toolApi('s1', sub('A')).run({ command: 'node ok.js', cwd: projectDir, toolUseId: 'a', background: true }, never)).content)
    const a2Job = jobIdOf((await jm.toolApi('s1', sub('A2')).run({ command: 'node hang.js', cwd: projectDir, toolUseId: 'a2', background: true }, never)).content)
    const b = jm.toolApi('s1', sub('B'))
    expect((await b.status(mainJob)).isError).toBe(true)
    expect((await b.kill(aJob)).isError).toBe(true)
    expect((await b.list(true)).content).not.toContain(aJob)
    const a = jm.toolApi('s1', sub('A'))
    expect((await a.status(a2Job)).isError).toBeFalsy() // its child's job
    expect((await a.status(mainJob)).isError).toBe(true)
    expect((await jm.toolApi('s1', main).status(aJob)).isError).toBeFalsy() // the main agent sees everything in its session
    expect((await jm.toolApi('other-session', main).status(mainJob)).isError).toBe(true)
    await waitFor(() => pending.some((p) => p.key === 'A'))
    expect(await jm.drainInbox('main:s1')).toEqual([]) // A's result is A's
    expect((await jm.drainInbox('A')).length).toBe(1)
    // a subagent that ended: its jobs report to the main agent
    live.delete('A2')
    await jm.toolApi('s1', main).kill(a2Job)
    const forMain = (await jm.drainInbox('main:s1')).map((t) => String(t.text))
    expect(forMain.some((t) => t.includes(a2Job))).toBe(false) // killed by the main agent: already delivered to it
    await jm.terminate(mainJob, 'cancelled')
  })

  it('applies the stop policy to a session and to a stopped subagent', async () => {
    const parents = new Map([['A', 'X']])
    const { jm, settings } = makeJobs({}, { parents })
    const j1 = jobIdOf((await jm.toolApi('s1', main).run({ command: 'node hang.js', cwd: projectDir, toolUseId: '1', background: true }, never)).content)
    const j2 = jobIdOf((await jm.toolApi('s1', sub('A')).run({ command: 'node hang.js', cwd: projectDir, toolUseId: '2', background: true }, never)).content)
    await jm.stopForAgent('X')
    expect(jm.get(j2)!.status).toBe('cancelled')
    expect(jm.get(j1)!.status).toBe('running')
    settings.stopPolicy = 'keep'
    await jm.stopForSession('s1')
    expect(jm.get(j1)!.status).toBe('running')
    settings.stopPolicy = 'kill'
    await jm.stopForSession('s1')
    expect(jm.get(j1)!.status).toBe('cancelled')
    expect(jm.pendingCount('main:s1', true)).toBe(0) // stopped by the user: no automatic run
  })
})

// ---------------------------------------------------------------- through the agent loop

describe('agent loop integration', () => {
  let settings: SettingsStore
  let sessions: SessionStore
  let ledger: Ledger
  let store: SubagentStore
  let events: AgentEvent[]

  beforeEach(async () => {
    settings = new SettingsStore(dataDir, fakeCipher)
    await settings.load()
    sessions = new SessionStore(dataDir)
    ledger = new Ledger(dataDir)
    await ledger.load()
    store = new SubagentStore(dataDir)
    events = []
  })

  const tool = (id: string, name: string, input: Record<string, unknown>) => message([{ type: 'tool_use', id, name, input }], 'tool_use')
  const text = (t: string) => message([{ type: 'text', text: t }], 'end_turn')
  const lastBlocks = (p: Params): { type: string; text?: string; content?: string; tool_use_id?: string; is_error?: boolean }[] => p.messages.at(-1)!.content as never
  const makeAgent = (streamer: RoutedStreamer): Agent => {
    const a = new Agent({ settings, sessions, ledger, subagentStore: store, worktreeRoot: tempDir('forge-wt-'), jobsDir: join(dataDir, 'jobs'), platform: process.platform, streamer: () => streamer, emit: (_id, ev) => events.push(ev) })
    managers.push(a.jobs)
    return a
  }
  const runEnds = () => events.filter((e) => e.type === 'run_end')

  it('the main agent keeps working after a hanging command and gets its notification while busy', async () => {
    await settings.update({ approvalMode: 'auto' })
    let jobId = ''
    const steps: ((p: Params) => Anthropic.Beta.BetaMessage | Promise<Anthropic.Beta.BetaMessage>)[] = [
      () => tool('t1', 'run_command', { command: 'node sleep.js 2500', timeout_seconds: 1 }),
      async (p) => {
        const r = lastBlocks(p)[0]!
        expect(r.tool_use_id).toBe('t1')
        expect(r.content).toMatch(/moved to the background/)
        jobId = jobIdOf(String(r.content))
        // Claude continues with other work while the job runs; this tool call outlasts the job
        return tool('t2', 'command_list', {})
      },
      async () => {
        // still busy with other work when the job ends
        await waitFor(() => agent.jobs.get(jobId)?.status === 'completed', 20_000)
        return tool('t3', 'list_dir', {})
      },
      (p) => {
        // delivered exactly once, at a loop boundary, after that turn's tool results
        const userTurns = p.messages.filter((m) => m.role === 'user' && Array.isArray(m.content)) as unknown as { content: { type: string; text?: string }[] }[]
        const withNote = userTurns.filter((m) => m.content.some((b) => b.type === 'text' && String(b.text).includes(`Background job ${jobId} completed successfully. Exit code 0.`)))
        expect(withNote).toHaveLength(1)
        expect(withNote[0]!.content[0]!.type).toBe('tool_result')
        return text('all done')
      }
    ]
    const agent = makeAgent(new RoutedStreamer((p) => steps.shift()!(p)))
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'build it')
    expect(steps).toHaveLength(0)
    expect(runEnds().at(-1)).toMatchObject({ status: 'completed' })
    expect(agent.jobs.get(jobId)!.delivered).toBe(true)
  })

  it('resumes the idle main agent automatically when a background job finishes', async () => {
    await settings.update({ approvalMode: 'auto' })
    let jobId = ''
    const steps: ((p: Params) => Anthropic.Beta.BetaMessage)[] = [
      () => tool('t1', 'run_command', { command: 'node sleep.js 1500', run_in_background: true }),
      (p) => {
        jobId = jobIdOf(String(lastBlocks(p)[0]!.content))
        return text('Started the build in the background.')
      },
      (p) => {
        const note = lastBlocks(p).find((b) => b.type === 'text')!
        expect(note.text).toMatch(new RegExp(`<background-job job_id="${jobId}" status="completed">`))
        return text('The build finished.')
      }
    ]
    const agent = makeAgent(new RoutedStreamer((p) => steps.shift()!(p)))
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'start the build')
    expect(agent.isRunning(s.id)).toBe(false)
    await waitFor(() => runEnds().length === 2, 20_000)
    expect(steps).toHaveLength(0)
    const saved = await sessions.get(s.id)
    expect(JSON.stringify(saved!.messages)).toContain('The build finished.')
  })

  it('after Stop, a job result waits for the next message instead of starting a run', async () => {
    await settings.update({ approvalMode: 'auto', jobs: { ...DEFAULT_JOBS, stopPolicy: 'keep' } })
    let third = false
    const streamer = new RoutedStreamer((p, signal, n) => {
      if (n === 1) return tool('t1', 'run_command', { command: 'node sleep.js 1200', run_in_background: true })
      if (n === 2) {
        // still "streaming" when the user presses Stop
        return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }))
      }
      third = true
      expect(JSON.stringify(p.messages)).toContain('<background-job')
      return text('seen')
    })
    const agent = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    const sending = agent.send(s.id, 'go')
    await waitFor(() => streamer.requests.length === 2)
    agent.stop(s.id)
    await sending
    const job = agent.jobs.list(s.id)[0]!
    await waitFor(() => agent.jobs.get(job.id)!.status === 'completed', 20_000) // policy "keep": it ran on
    await new Promise((r) => setTimeout(r, 300))
    expect(runEnds()).toHaveLength(1) // no surprise run
    await agent.send(s.id, 'what happened?')
    expect(third).toBe(true)
    expect(agent.jobs.get(job.id)!.delivered).toBe(true)
  })

  it('background commands need the same approval as foreground ones', async () => {
    await settings.update({ approvalMode: 'ask' })
    const steps: ((p: Params) => Anthropic.Beta.BetaMessage)[] = [
      () => tool('t1', 'run_command', { command: 'node hang.js', run_in_background: true }),
      (p) => {
        expect(lastBlocks(p)[0]!.content).toMatch(/denied/)
        return text('ok')
      }
    ]
    const agent = makeAgent(new RoutedStreamer((p) => steps.shift()!(p)))
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    const sending = agent.send(s.id, 'serve')
    await waitFor(() => agent.pendingApprovals().length === 1)
    const req = agent.pendingApprovals()[0]!
    expect(req.tool).toBe('run_command')
    expect(req.summary).toMatch(/in the background/)
    expect(agent.jobs.list(s.id)).toHaveLength(0) // nothing started before the decision
    agent.respondApproval(req.requestId, 'deny')
    await sending
    expect(agent.jobs.list(s.id)).toHaveLength(0)
    // read-only mode refuses outright
    await settings.update({ approvalMode: 'read-only' })
    const runCmd = toolByName(ALL_TOOLS, 'run_command')!
    const ctx: ToolContext = { projectDir, signal: never, toolUseId: 'x', agent: main, requestApproval: async () => false, jobs: agent.jobs.toolApi(s.id, main) }
    const r = await executeTool(runCmd, { command: 'node ok.js', run_in_background: true }, ctx)
    expect(r.isError).toBe(true)
    expect(agent.jobs.list(s.id)).toHaveLength(0)
  })

  it("subagents run commands in their own directory and cannot touch the main agent's jobs", async () => {
    await settings.update({ approvalMode: 'auto' })
    let mainJob = ''
    const streamer = new RoutedStreamer((p) => {
      if (subagentIdOf(p)) {
        const last = lastBlocks(p)
        if (last[0]?.type === 'text') return tool('s1', 'command_kill', { job_id: mainJob })
        if (last[0]?.tool_use_id === 's1') {
          expect(last[0].is_error).toBe(true)
          expect(last[0].content).toMatch(/No background job/)
          return tool('s2', 'run_command', { command: 'node ok.js', timeout_seconds: 60 })
        }
        expect(last[0]!.content).toContain('hello out')
        return text('sub done')
      }
      const last = lastBlocks(p)
      if (p.messages.length === 1) return tool('m1', 'run_command', { command: 'node hang.js', run_in_background: true })
      if (last[0]?.tool_use_id === 'm1') {
        mainJob = jobIdOf(String(last[0].content))
        return tool('m2', 'task', { description: 'try to kill', prompt: 'kill it', model: 'claude-sonnet-5-5' })
      }
      return text('main done')
    })
    const agent = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'go')
    expect(agent.jobs.get(mainJob)!.status).toBe('running')
    const subJob = agent.jobs.list(s.id).find((j) => j.agentId !== null)!
    expect(subJob.agentLabel).toMatch(/subagent/)
    await agent.jobs.terminate(mainJob, 'cancelled')
  })

  it('Agent.shutdown stops running jobs (lifecycle policy) and a restart reports them as interrupted', async () => {
    await settings.update({ approvalMode: 'auto' })
    let jobId = ''
    const streamer = new RoutedStreamer((p, _signal, n) => {
      if (n === 1) return tool('t1', 'run_command', { command: 'node hang.js', run_in_background: true })
      jobId = jobIdOf(String(lastBlocks(p)[0]!.content))
      return text('started')
    })
    const agent = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'serve')
    const pid = agent.jobs.get(jobId)!.pid!
    expect(isAlive(pid)).toBe(true)
    agent.shutdown()
    await waitFor(() => !isAlive(pid), 15_000)
    const restarted = makeAgent(streamer)
    await restarted.init()
    expect(restarted.jobs.get(jobId)!.status).toBe('interrupted')
    expect(restarted.jobs.isRunning(jobId)).toBe(false)
  })
})
