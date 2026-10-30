import { beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type Anthropic from '@anthropic-ai/sdk'
import { Agent } from '../src/main/agent/agent'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { WriteCoordinator } from '../src/main/agent/coord'
import { createWorktree, integrateWorktree, removeWorktree, worktreeDiff } from '../src/main/agent/worktree'
import { CORE_TOOLS, executeTool, toolByName, type ToolContext } from '../src/main/agent/tools'
import type { AgentEvent } from '../src/shared/types'
import type { HookInput, PluginRuntime } from '../src/main/agent/runtime'
import { RoutedStreamer, fakeCipher, message, subagentIdOf, tempDir, waitFor } from './helpers'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming

const lf = (s: string): string => s.replace(/\r\n/g, '\n')
const git = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' })

function repo(): string {
  const dir = tempDir('forge-repo-')
  git(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'line one\nline two\n')
  writeFileSync(join(dir, 'b.txt'), 'bee\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'init')
  return dir
}

describe('git worktree lifecycle', () => {
  it('snapshots uncommitted and untracked work, isolates edits, and integrates them', async () => {
    const root = repo()
    writeFileSync(join(root, 'a.txt'), 'line one\nline two\nuncommitted\n') // user's uncommitted edit
    writeFileSync(join(root, 'new.txt'), 'untracked\n')
    const dest = join(tempDir('forge-wt-'), 'w1')
    const { info, workDir } = await createWorktree(root, dest, 'forge/agent-test1')
    expect(info.snapshotOfUncommitted).toBe(true)
    expect(lf(readFileSync(join(workDir, 'a.txt'), 'utf8'))).toContain('uncommitted')
    expect(lf(readFileSync(join(workDir, 'new.txt'), 'utf8'))).toBe('untracked\n')
    // the user's index and working tree were not touched
    expect(git(root, 'status', '--porcelain')).toContain(' M a.txt')
    expect(git(root, 'status', '--porcelain')).toContain('?? new.txt')
    // the agent works in isolation
    writeFileSync(join(workDir, 'b.txt'), 'bee\nedited by agent\n')
    writeFileSync(join(workDir, 'c.txt'), 'created by agent\n')
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('bee\n')
    const diff = await worktreeDiff(info)
    expect(diff).toContain('+edited by agent')
    expect(diff).toContain('c.txt')
    expect(diff).not.toContain('uncommitted') // the snapshot is the base, not a change
    const r = await integrateWorktree(info)
    expect(r.ok).toBe(true)
    expect(r.files.sort()).toEqual(['b.txt', 'c.txt'])
    expect(lf(readFileSync(join(root, 'b.txt'), 'utf8'))).toBe('bee\nedited by agent\n')
    expect(lf(readFileSync(join(root, 'c.txt'), 'utf8'))).toBe('created by agent\n')
    // the user's own uncommitted work is still there
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toContain('uncommitted')
    expect(existsSync(dest)).toBe(false)
    expect(git(root, 'branch', '--list', 'forge/agent-test1').trim()).toBe('')
  })

  it('detects conflicts and changes nothing instead of overwriting the user', async () => {
    const root = repo()
    const dest = join(tempDir('forge-wt-'), 'w2')
    const { info, workDir } = await createWorktree(root, dest, 'forge/agent-test2')
    writeFileSync(join(workDir, 'a.txt'), 'line one\nAGENT\n')
    writeFileSync(join(root, 'a.txt'), 'line one\nUSER\n') // the user edited the same line meanwhile
    writeFileSync(join(workDir, 'b.txt'), 'bee\nagent\n')
    const r = await integrateWorktree(info)
    expect(r.ok).toBe(false)
    expect(r.conflicts).toContain('a.txt')
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('line one\nUSER\n')
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('bee\n') // all-or-nothing
    expect(existsSync(dest)).toBe(true) // work preserved for manual resolution
  })

  it('discarding keeps the work recoverable on the branch', async () => {
    const root = repo()
    const dest = join(tempDir('forge-wt-'), 'w3')
    const { info, workDir } = await createWorktree(root, dest, 'forge/agent-test3')
    writeFileSync(join(workDir, 'kept.txt'), 'precious\n')
    const r = await removeWorktree(info, { deleteBranch: false, commitMessage: 'discarded' })
    expect(r.committed).toBe(true)
    expect(existsSync(dest)).toBe(false)
    expect(lf(git(root, 'show', 'forge/agent-test3:kept.txt'))).toBe('precious\n')
  })

  it('refuses the worktree strategy in a non-git folder with a clear message', async () => {
    await expect(createWorktree(tempDir(), join(tempDir(), 'w'), 'forge/x')).rejects.toThrow(/not a git repository.*serialized/s)
  })
})

describe('write coordination in the shared folder', () => {
  const ctxFor = (dir: string, coord: WriteCoordinator, key: string, approve: () => Promise<boolean> = async () => true): ToolContext => ({
    projectDir: dir,
    signal: new AbortController().signal,
    toolUseId: 't',
    agent: { id: key, key, label: key, isMain: false, depth: 1 },
    requestApproval: approve,
    beginWrite: () => coord.beginWrite(dir, { key, label: key }),
    withFileLock: (p, fn) => coord.withFileLock(p, fn)
  })

  it('a serialized writer gets exclusive write access; others are refused, reads still work', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'f.txt'), 'x\n')
    const coord = new WriteCoordinator()
    const release = await coord.acquireExclusive(dir, { key: 'writer', label: 'subagent "writer"' })
    const other = ctxFor(dir, coord, 'other')
    const w = await executeTool(toolByName(CORE_TOOLS, 'write_file')!, { path: 'g.txt', content: 'y' }, other)
    expect(w.isError).toBe(true)
    expect(w.content).toMatch(/locked for writing by subagent "writer"/)
    expect(existsSync(join(dir, 'g.txt'))).toBe(false)
    expect((await executeTool(toolByName(CORE_TOOLS, 'read_file')!, { path: 'f.txt' }, other)).isError).toBeFalsy()
    const mine = await executeTool(toolByName(CORE_TOOLS, 'write_file')!, { path: 'h.txt', content: 'z' }, ctxFor(dir, coord, 'writer'))
    expect(mine.isError).toBeFalsy()
    release()
    expect((await executeTool(toolByName(CORE_TOOLS, 'write_file')!, { path: 'g.txt', content: 'y' }, other)).isError).toBeFalsy()
  })

  it('no lost updates: an edit whose file changed while it waited for approval is refused', async () => {
    const dir = tempDir()
    writeFileSync(join(dir, 'f.txt'), 'alpha\nbeta\n')
    const coord = new WriteCoordinator()
    let release!: () => void
    const approval = new Promise<boolean>((r) => (release = () => r(true)))
    const slow = executeTool(toolByName(CORE_TOOLS, 'edit_file')!, { path: 'f.txt', old_string: 'alpha', new_string: 'ALPHA' }, ctxFor(dir, coord, 'A', () => approval))
    // meanwhile another agent edits the same file
    const fast = await executeTool(toolByName(CORE_TOOLS, 'edit_file')!, { path: 'f.txt', old_string: 'beta', new_string: 'BETA' }, ctxFor(dir, coord, 'B'))
    expect(fast.isError).toBeFalsy()
    release()
    const r = await slow
    expect(r.isError).toBe(true)
    expect(r.content).toMatch(/changed after you read it/)
    expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('alpha\nBETA\n')
  })

  it('serializes concurrent writes to the same file', async () => {
    const coord = new WriteCoordinator()
    const order: string[] = []
    await Promise.all(
      ['1', '2', '3'].map((n) =>
        coord.withFileLock('/same/file', async () => {
          order.push(`start${n}`)
          await new Promise((r) => setTimeout(r, 15))
          order.push(`end${n}`)
        })
      )
    )
    expect(order).toEqual(['start1', 'end1', 'start2', 'end2', 'start3', 'end3'])
  })
})

describe('worktree subagents end to end', () => {
  let dataDir: string
  let settings: SettingsStore
  let events: AgentEvent[]
  beforeEach(async () => {
    dataDir = tempDir()
    settings = new SettingsStore(dataDir, fakeCipher)
    await settings.load()
    await settings.update({ approvalMode: 'auto-edits' })
    events = []
  })

  it('a worktree subagent edits in isolation; the main agent reviews and integrates its changes', async () => {
    const root = repo()
    const sessions = new SessionStore(dataDir)
    const ledger = new Ledger(dataDir)
    const store = new SubagentStore(dataDir)
    const prompt = (p: Params): string => String(((p.messages[0]!.content as { text: string }[])[0] ?? { text: '' }).text)
    let agentId = ''
    const mainSteps: ((p: Params) => Anthropic.Beta.BetaMessage)[] = [
      () => message([{ type: 'tool_use', id: 't', name: 'task', input: { description: 'feature', prompt: 'FEATURE', strategy: 'worktree' } }], 'tool_use'),
      (p) => {
        const r = (p.messages.at(-1)!.content as { content: string }[])[0]!.content
        expect(r).toMatch(/isolated worktree/)
        agentId = /Subagent ([0-9a-f-]{36})/.exec(r)![1]!
        // not in the main folder yet
        expect(existsSync(join(root, 'feature.txt'))).toBe(false)
        return message([{ type: 'tool_use', id: 'c', name: 'agent_changes', input: { agent_id: agentId } }], 'tool_use')
      },
      (p) => {
        expect((p.messages.at(-1)!.content as { content: string }[])[0]!.content).toContain('+feature line')
        return message([{ type: 'tool_use', id: 'i', name: 'agent_integrate', input: { agent_id: agentId } }], 'tool_use')
      },
      (p) => {
        expect((p.messages.at(-1)!.content as { content: string }[])[0]!.content).toMatch(/Applied changes to 1 file/)
        return message([{ type: 'text', text: 'Integrated.' }], 'end_turn')
      }
    ]
    const subSteps: ((p: Params) => Anthropic.Beta.BetaMessage)[] = [
      (p) => {
        expect(prompt(p)).toBe('FEATURE')
        return message([{ type: 'tool_use', id: 'w', name: 'write_file', input: { path: 'feature.txt', content: 'feature line\n' } }], 'tool_use', { model: 'claude-sonnet-5-5' })
      },
      () => message([{ type: 'text', text: 'Feature written.' }], 'end_turn', { model: 'claude-sonnet-5-5' })
    ]
    const failures: unknown[] = []
    const guard = (fn: (p: Params) => Anthropic.Beta.BetaMessage) => (p: Params) => { try { return fn(p) } catch (e) { failures.push(e); throw e } }
    const streamer = new RoutedStreamer(async (p) => (subagentIdOf(p) ? guard(subSteps.shift()!)(p) : guard(mainSteps.shift()!)(p)))
    const agent = new Agent({ settings, sessions, ledger, subagentStore: store, worktreeRoot: tempDir('forge-wts-'), streamer: () => streamer, emit: (_s, e) => events.push(e), platform: 'linux' })
    const s = await sessions.create({ projectDir: root, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'build a feature in parallel')
    expect(failures).toEqual([])
    expect(events.filter((e) => e.type === 'run_end').at(-1)).toMatchObject({ status: 'completed', error: undefined })
    expect(lf(readFileSync(join(root, 'feature.txt'), 'utf8'))).toBe('feature line\n')
    const rec = (await store.get(agentId))!
    expect(rec.worktree!.state).toBe('integrated')
    const view = await agent.subagents.gitView(agentId)
    expect(view.strategy).toBe('worktree')
    await waitFor(() => true)
  })

  it('plugin hooks apply to worktree subagents by the session project, and run in the worktree', async () => {
    const root = repo()
    const sessions = new SessionStore(dataDir)
    const inputs: HookInput[] = []
    const plugins: PluginRuntime = {
      skills: () => [],
      skillApi: () => ({ load: async () => ({ content: '' }), readFile: async () => ({ content: '' }) }),
      customAgents: () => [],
      expandCommand: async () => null,
      hooks: {
        run: async (_event, input) => {
          inputs.push(input)
          // a project-scoped guard: blocks writes of "forbidden.txt" wherever the agent works
          const blocked = input.toolName === 'write_file' && String(input.toolInput?.path) === 'forbidden.txt' && input.projectDir === root
          return { block: blocked ? 'not in this project' : null, context: [], notices: [] }
        }
      }
    }
    let subWorkDir = ''
    const mainSteps: ((p: Params) => Anthropic.Beta.BetaMessage)[] = [
      () => message([{ type: 'tool_use', id: 't', name: 'task', input: { description: 'wt', prompt: 'WT', strategy: 'worktree' } }], 'tool_use'),
      () => message([{ type: 'text', text: 'done' }], 'end_turn')
    ]
    const subSteps: ((p: Params) => Anthropic.Beta.BetaMessage)[] = [
      () => message([{ type: 'tool_use', id: 'w', name: 'write_file', input: { path: 'forbidden.txt', content: 'x' } }], 'tool_use', { model: 'claude-sonnet-5-5' }),
      (p) => {
        const r = (p.messages.at(-1)!.content as { content: string; is_error?: boolean }[])[0]!
        expect(r.is_error).toBe(true)
        expect(r.content).toMatch(/plugin hook blocked/)
        return message([{ type: 'text', text: 'blocked as expected' }], 'end_turn', { model: 'claude-sonnet-5-5' })
      }
    ]
    const streamer = new RoutedStreamer(async (p) => (subagentIdOf(p) ? subSteps.shift()!(p) : mainSteps.shift()!(p)))
    const store = new SubagentStore(dataDir)
    const agent = new Agent({ settings, sessions, ledger: new Ledger(dataDir), subagentStore: store, plugins, worktreeRoot: tempDir('forge-wts-'), streamer: () => streamer, emit: (_s, e) => events.push(e), platform: 'linux' })
    const s = await sessions.create({ projectDir: root, model: 'claude-opus-5-5', effort: 'high' })
    await agent.send(s.id, 'go')
    const [rec] = await store.listForSession(s.id)
    subWorkDir = rec!.workDir!
    expect(subWorkDir).not.toBe(root)
    const pre = inputs.find((i) => i.agentId === rec!.id && i.toolName === 'write_file')!
    expect(pre.projectDir).toBe(root) // scope: the session's project
    expect(pre.workDir).toBe(subWorkDir) // where the hook runs
    expect(existsSync(join(subWorkDir, 'forbidden.txt'))).toBe(false)
    expect(subSteps).toHaveLength(0)
  })

  it('a serialized writer reports who blocks it and gives up after its wait limit instead of waiting forever', async () => {
    const dir = tempDir()
    const coord = new WriteCoordinator()
    const job = coord.beginWrite(dir, { key: 'main:s', label: 'the main agent' })
    if ('error' in job) throw new Error(job.error)
    const seen: string[][] = []
    await expect(coord.acquireExclusive(dir, { key: 'sub', label: 'subagent "x"' }, undefined, { maxWaitMs: 150, onBlocked: (b) => seen.push(b) })).rejects.toThrow(/within .*min: the main agent .*background jobs included.*command_kill/s)
    expect(seen[0]![0]).toMatch(/the main agent \(1 running edit\/command/)
    // once the writer is done the lease is granted
    const pending = coord.acquireExclusive(dir, { key: 'sub', label: 'subagent "x"' })
    job.release()
    const release = await pending
    expect(coord.holder(dir)?.key).toBe('sub')
    release()
  })

  it('deleting a session mid-run waits for the run to unwind and never recreates it', async () => {
    const root = repo()
    const sessions = new SessionStore(dataDir)
    const streamer = new RoutedStreamer((_p, signal) => new Promise((_r, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })))
    const agent = new Agent({ settings, sessions, ledger: new Ledger(dataDir), subagentStore: new SubagentStore(dataDir), worktreeRoot: tempDir('forge-wts-'), streamer: () => streamer, emit: (_s, e) => events.push(e), platform: 'linux' })
    const s = await sessions.create({ projectDir: root, model: 'claude-opus-5-5', effort: 'high' })
    const run = agent.send(s.id, 'long task')
    await waitFor(() => streamer.requests.length === 1)
    await agent.deleteSession(s.id)
    expect(agent.isRunning(s.id)).toBe(false)
    await sessions.delete(s.id)
    await run
    await new Promise((r) => setTimeout(r, 100))
    expect(await new SessionStore(dataDir).get(s.id)).toBeNull()
    expect((await sessions.list()).some((x) => x.id === s.id)).toBe(false)
  })
})
