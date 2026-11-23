import { beforeEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type Anthropic from '@anthropic-ai/sdk'
import { Agent } from '../src/main/agent/agent'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { executeTool, QUESTION_TOOL } from '../src/main/agent/tools'
import type { AgentEvent, SubagentRecord, SubagentSummary } from '../src/shared/types'
import { RoutedStreamer, fakeCipher, lastUserText, message, subagentIdOf, tempDir, waitFor } from './helpers'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming
type Step = (p: Params, signal: AbortSignal) => Anthropic.Beta.BetaMessage | Promise<Anthropic.Beta.BetaMessage>

let dataDir: string
let projectDir: string
let settings: SettingsStore
let sessions: SessionStore
let ledger: Ledger
let store: SubagentStore
let events: AgentEvent[]
let profilesUsed: (string | null)[]

beforeEach(async () => {
  dataDir = tempDir('forge-sub-data-')
  projectDir = tempDir('forge-sub-proj-')
  settings = new SettingsStore(dataDir, fakeCipher)
  await settings.load()
  sessions = new SessionStore(dataDir)
  ledger = new Ledger(dataDir)
  await ledger.load()
  store = new SubagentStore(dataDir)
  events = []
  profilesUsed = []
})

/** First user text of a request: the prompt that identifies a subagent. */
const promptOf = (p: Params): string => {
  const c = p.messages[0]!.content
  return typeof c === 'string' ? c : String((c[0] as { text?: string }).text ?? '')
}
const isSub = (p: Params): boolean => subagentIdOf(p) !== null
const toolNames = (p: Params): string[] => (p.tools ?? []).map((t) => (t as { name: string }).name)

/** Script the main agent and each subagent (keyed by its prompt) separately. */
function router(main: Step[], subs: Record<string, Step[]>): RoutedStreamer {
  return new RoutedStreamer(async (p, signal) => {
    if (isSub(p)) {
      const key = promptOf(p)
      const steps = subs[key]
      if (!steps?.length) throw new Error(`no script left for subagent "${key}"`)
      return steps.shift()!(p, signal)
    }
    const step = main.shift()
    if (!step) throw new Error('main script exhausted')
    return step(p, signal)
  })
}

function makeAgent(streamer: RoutedStreamer, extra: Partial<ConstructorParameters<typeof Agent>[0]> = {}): Agent {
  // A previous test's async cleanup must not append to the next test's event log.
  const agentEvents = events
  const agentProfilesUsed = profilesUsed
  return new Agent({
    settings,
    sessions,
    ledger,
    subagentStore: store,
    worktreeRoot: tempDir('forge-wt-'),
    platform: 'linux',
    streamer: (pid) => {
      agentProfilesUsed.push(pid)
      return streamer
    },
    emit: (_id, ev) => agentEvents.push(ev),
    ...extra
  })
}

const gate = (): { wait: Promise<void>; open: () => void } => {
  let open!: () => void
  const wait = new Promise<void>((r) => (open = r))
  return { wait, open }
}
const runEnds = (): Extract<AgentEvent, { type: 'run_end' }>[] => events.filter((e) => e.type === 'run_end') as never
const updates = (): SubagentSummary[] => events.filter((e) => e.type === 'subagent_update').map((e) => (e as Extract<AgentEvent, { type: 'subagent_update' }>).agent)
const task = (id: string, input: Record<string, unknown>) => message([{ type: 'tool_use', id, name: 'task', input }], 'tool_use')
const text = (t: string, model = 'claude-opus-5-5') => message([{ type: 'text', text: t }], 'end_turn', { model })
const resultOf = (p: Params, i = 0): { content: string; is_error?: boolean } => (p.messages.at(-1)!.content as { content: string; is_error?: boolean }[])[i]!
const newSession = () => sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })

describe('model allowlist (enforced by the runtime)', () => {
  it('uses allowed models, resolves aliases and refuses others without substituting', async () => {
    const streamer = router(
      [
        () => task('t1', { description: 'fable review', prompt: 'P-FABLE', model: 'claude-fable-5-1' }),
        (p) => {
          const r = resultOf(p)
          expect(r.is_error).toBe(true)
          expect(r.content).toMatch(/not an allowed subagent model/)
          expect(r.content).toMatch(/never substitutes/)
          return task('t2', { description: 'opus review', prompt: 'P-OPUS', model: 'opus', effort: 'high' })
        },
        (p) => {
          expect(resultOf(p).content).toContain('opus says hi')
          return text('done')
        }
      ],
      {
        'P-OPUS': [
          (p) => {
            expect(p.model).toBe('claude-opus-5-5')
            expect(p.output_config).toEqual({ effort: 'high' })
            return text('opus says hi')
          }
        ]
      }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'review it')
    expect(runEnds().at(-1)!.status).toBe('completed')
    // no subagent was created for the refused model
    const recs = await store.listForSession(s.id)
    expect(recs.map((r) => r.model)).toEqual(['claude-opus-5-5'])
  })

  it('refuses disallowed efforts, models the profile cannot use, and hides task when delegation is off', async () => {
    await settings.update({ subagents: { ...settings.get().subagents, allowedEfforts: ['low', 'medium'] } })
    const streamer = router(
      [
        () => task('t1', { description: 'x', prompt: 'X', effort: 'max' }),
        (p) => {
          expect(resultOf(p).content).toMatch(/Effort "max" is not allowed/)
          return task('t2', { description: 'y', prompt: 'Y', model: 'claude-opus-5-5' })
        },
        (p) => {
          expect(resultOf(p).content).toMatch(/profile cannot use it/)
          return text('ok')
        }
      ],
      {}
    )
    const agent = makeAgent(streamer, { profileModels: () => ['claude-sonnet-5-5', 'claude-haiku-5-5'] })
    const s = await newSession()
    await agent.send(s.id, 'go')
    expect(await store.listForSession(s.id)).toHaveLength(0)

    await settings.update({ subagents: { ...settings.get().subagents, allowedModels: [] } })
    const streamer2 = router([(p) => (expect(toolNames(p)).not.toContain('task'), text('no delegation'))], {})
    await makeAgent(streamer2).send((await newSession()).id, 'go')
    expect(streamer2.requests).toHaveLength(1)
  })
})

describe('blocking and background delegation', () => {
  it('delivers a background report at the next loop boundary, exactly once', async () => {
    const g = gate()
    let agentId = ''
    const streamer = router(
      [
        () => task('bg', { description: 'bg review', prompt: 'REVIEW', mode: 'background' }),
        async (p) => {
          const r = resultOf(p)
          expect(r.content).toMatch(/Started background subagent/)
          agentId = /subagent ([0-9a-f-]{36})/.exec(r.content)![1]!
          // the main agent keeps working while the subagent runs
          g.open()
          await waitFor(async () => (await store.get(agentId))?.status === 'completed')
          return message([{ type: 'tool_use', id: 'ls', name: 'list_dir', input: {} }], 'tool_use')
        },
        (p) => {
          const last = p.messages.at(-1)!.content as { type: string; text?: string; tool_use_id?: string }[]
          expect(last[0]!.type).toBe('tool_result') // valid ordering: results first
          expect(last.some((b) => b.type === 'text' && b.text!.startsWith(`<subagent-result agent_id="${agentId}"`))).toBe(true)
          expect(lastUserText(p)).toContain('all good')
          return text('Integrated the review.')
        }
      ],
      { REVIEW: [async () => (await g.wait, text('Review: all good', 'claude-sonnet-5-5'))] }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'review in the background while you continue')
    expect(runEnds()).toHaveLength(1)
    const saved = (await sessions.get(s.id))!
    const notes = saved.messages.flatMap((m) => (typeof m.content === 'string' ? [] : m.content)).filter((b) => b.type === 'text' && String(b.text).startsWith('<subagent-result'))
    expect(notes).toHaveLength(1)
    expect((await store.get(agentId))!.delivered).toBe(true)
  })

  it('wakes an idle main agent with the report (auto-continue), or holds it for the next message', async () => {
    const g = gate()
    const streamer = router(
      [
        () => task('bg', { description: 'slow', prompt: 'SLOW', mode: 'background' }),
        () => text('Started it; I will wait.'),
        (p) => {
          expect(lastUserText(p)).toContain('<subagent-result')
          expect(lastUserText(p)).toContain('slow result')
          return text('Got the result.')
        }
      ],
      { SLOW: [async () => (await g.wait, text('slow result', 'claude-sonnet-5-5'))] }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'start it')
    expect(runEnds()).toHaveLength(1)
    g.open()
    await waitFor(() => runEnds().length === 2)
    expect(runEnds()[1]!.status).toBe('completed')

    // autoContinue off: a notice, then the report rides along with the next message
    await settings.update({ subagents: { ...settings.get().subagents, autoContinue: false } })
    events = []
    const g2 = gate()
    const streamer2 = router(
      [
        () => task('bg2', { description: 'later', prompt: 'LATER', mode: 'background' }),
        () => text('ok'),
        (p) => {
          const t = lastUserText(p)
          expect(t).toContain('what happened?')
          expect(t).toContain('later result')
          return text('here it is')
        }
      ],
      { LATER: [async () => (await g2.wait, text('later result', 'claude-sonnet-5-5'))] }
    )
    const agent2 = makeAgent(streamer2)
    const s2 = await newSession()
    await agent2.send(s2.id, 'go')
    g2.open()
    await waitFor(async () => (await store.listForSession(s2.id))[0]?.status === 'completed')
    await waitFor(() => events.some((e) => e.type === 'notice' && /next message/.test(e.message)))
    expect(runEnds()).toHaveLength(1)
    await agent2.send(s2.id, 'what happened?')
    expect(runEnds()).toHaveLength(2)
  })

  it('queues subagents beyond the concurrency limit and runs them in order', async () => {
    await settings.update({ subagents: { ...settings.get().subagents, maxConcurrent: 1 } })
    const g1 = gate()
    const streamer = router(
      [
        () =>
          message(
            [
              { type: 'tool_use', id: 'a', name: 'task', input: { description: 'first', prompt: 'ONE', mode: 'background' } },
              { type: 'tool_use', id: 'b', name: 'task', input: { description: 'second', prompt: 'TWO', mode: 'background' } }
            ],
            'tool_use'
          ),
        () => text('both started'),
        () => text('got reports'),
        () => text('got reports 2')
      ],
      { ONE: [async () => (await g1.wait, text('one done', 'claude-sonnet-5-5'))], TWO: [() => text('two done', 'claude-sonnet-5-5')] }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'two at once')
    await waitFor(() => updates().some((u) => u.description === 'second' && u.status === 'queued' && u.waitingFor === 'slot'))
    expect(updates().filter((u) => u.description === 'first').at(-1)!.status).toBe('running')
    expect(agent.subagents.activeCount()).toEqual({ running: 1, queued: 1 })
    g1.open()
    await waitFor(async () => (await store.listForSession(s.id)).every((r) => r.status === 'completed'))
    const firstDone = updates().find((u) => u.description === 'first' && u.status === 'completed')!
    const secondStart = updates().find((u) => u.description === 'second' && u.status === 'running')!
    expect(secondStart.startedAt!).toBeGreaterThanOrEqual(firstDone.endedAt!)
  })
})

describe('nesting, permissions and approvals', () => {
  it('enforces the nesting depth limit', async () => {
    await settings.update({ subagents: { ...settings.get().subagents, maxDepth: 2 } })
    const streamer = router(
      [() => task('t', { description: 'outer', prompt: 'OUTER' }), () => text('done')],
      {
        OUTER: [
          (p) => {
            expect(toolNames(p)).toContain('task')
            return task('t2', { description: 'inner', prompt: 'INNER' })
          },
          (p) => (expect(resultOf(p).content).toContain('inner report'), text('outer report', 'claude-sonnet-5-5'))
        ],
        INNER: [
          (p) => {
            // depth 2 == max: no further delegation offered
            expect(toolNames(p)).not.toContain('task')
            return message([{ type: 'tool_use', id: 'x', name: 'task', input: { description: 'too deep', prompt: 'DEEP' } }], 'tool_use', { model: 'claude-sonnet-5-5' })
          },
          (p) => {
            expect(resultOf(p).content).toMatch(/Unknown tool: task/)
            return text('inner report', 'claude-sonnet-5-5')
          }
        ]
      }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'nest')
    const recs = await store.listForSession(s.id)
    expect(recs.map((r) => [r.description, r.depth])).toEqual([
      ['outer', 1],
      ['inner', 2]
    ])
    expect(recs[1]!.parentId).toBe(recs[0]!.id)
  })

  it('subagents inherit the approval mode: read-only blocks, ask routes approvals with the agent identity, auto-edits passes', async () => {
    await settings.update({ approvalMode: 'read-only' })
    const writeScript = (file: string): Step[] => [
      () => message([{ type: 'tool_use', id: `w-${file}`, name: 'write_file', input: { path: file, content: 'x' } }], 'tool_use', { model: 'claude-sonnet-5-5' }),
      (p) => text(resultOf(p).is_error ? `denied: ${resultOf(p).content}` : 'written', 'claude-sonnet-5-5')
    ]
    const mk = (prompt: string) => router([() => task('t', { description: 'writer', prompt }), () => text('done')], { [prompt]: writeScript(`${prompt}.txt`) })
    let s = await newSession()
    await makeAgent(mk('RO')).send(s.id, 'write')
    expect(existsSync(join(projectDir, 'RO.txt'))).toBe(false)
    expect(events.some((e) => e.type === 'notice' && /Read-only mode: blocked write_file \(subagent "writer"\)/.test(e.message))).toBe(true)
    expect((await store.listForSession(s.id))[0]!.report).toMatch(/^denied/)

    await settings.update({ approvalMode: 'ask' })
    s = await newSession()
    const agent = makeAgent(mk('ASK'))
    const run = agent.send(s.id, 'write')
    await waitFor(() => events.some((e) => e.type === 'approval'))
    const req = (events.find((e) => e.type === 'approval') as Extract<AgentEvent, { type: 'approval' }>).request
    expect(req.agentId).toBeTruthy()
    expect(req.agentName).toBe('subagent "writer"')
    expect(req.diff).toContain('+x')
    expect(updates().some((u) => u.status === 'waiting' && u.waitingFor === 'approval')).toBe(true)
    expect(agent.pendingApprovals().map((a) => a.requestId)).toEqual([req.requestId])
    agent.respondApproval(req.requestId, 'approve')
    await run
    expect(readFileSync(join(projectDir, 'ASK.txt'), 'utf8')).toBe('x')

    await settings.update({ approvalMode: 'auto-edits' })
    events = []
    await makeAgent(mk('AUTO')).send((await newSession()).id, 'write')
    expect(events.some((e) => e.type === 'approval')).toBe(false)
    expect(existsSync(join(projectDir, 'AUTO.txt'))).toBe(true)
  })

  it('never gives ask_user_question to a subagent', async () => {
    const streamer = router([() => task('t', { description: 'q', prompt: 'ASKQ' }), () => text('done')], {
      ASKQ: [
        (p) => {
          expect(toolNames(p)).not.toContain('ask_user_question')
          return message([{ type: 'tool_use', id: 'q1', name: 'ask_user_question', input: { questions: [{ header: 'X', question: 'Y?', type: 'text' }] } }], 'tool_use', { model: 'claude-sonnet-5-5' })
        },
        (p) => (expect(resultOf(p).content).toMatch(/Unknown tool: ask_user_question/), text('reported instead', 'claude-sonnet-5-5'))
      ]
    })
    const agent = makeAgent(streamer)
    await agent.send((await newSession()).id, 'go')
    expect(events.some((e) => e.type === 'question')).toBe(false)
    // and the execution layer refuses it even if handed over directly
    const r = await executeTool(QUESTION_TOOL, { questions: [{ header: 'X', question: 'Y?', type: 'text' }] }, {
      projectDir,
      signal: new AbortController().signal,
      toolUseId: 'z',
      agent: { id: 'a', key: 'a', label: 'sub', isMain: false, depth: 1 },
      requestApproval: async () => true,
      askUser: async () => ({ content: 'should not run' })
    })
    expect(r.isError).toBe(true)
    expect(r.content).toMatch(/only available to the main agent/)
  })
})

describe('cancellation, errors and retry', () => {
  it('stopping one subagent leaves the others running; stopping the session stops all', async () => {
    const gA = gate()
    const gB = gate()
    const streamer = router(
      [
        () =>
          message(
            [
              { type: 'tool_use', id: 'a', name: 'task', input: { description: 'A', prompt: 'A', mode: 'background' } },
              { type: 'tool_use', id: 'b', name: 'task', input: { description: 'B', prompt: 'B', mode: 'background' } },
              { type: 'tool_use', id: 'c', name: 'task', input: { description: 'C', prompt: 'C', mode: 'background' } }
            ],
            'tool_use'
          ),
        () => text('started'),
        () => text('noted'),
        () => text('noted again')
      ],
      {
        A: [(_p, signal) => new Promise((_r, rej) => signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))))],
        B: [async () => (await gB.wait, text('B done', 'claude-sonnet-5-5'))],
        C: [async (_p, signal) => (await gA.wait, signal.aborted ? Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) : text('C done', 'claude-sonnet-5-5'))]
      }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'three')
    await waitFor(async () => (await store.listForSession(s.id)).filter((r) => r.status === 'running').length === 3)
    const [a] = (await store.listForSession(s.id)).filter((r) => r.description === 'A')
    await agent.subagents.uiCancel(a!.id)
    await waitFor(async () => (await store.get(a!.id))!.status === 'cancelled')
    gB.open()
    await waitFor(async () => (await store.listForSession(s.id)).find((r) => r.description === 'B')!.status === 'completed')
    expect(agent.isBusy(s.id)).toBe(true) // C still running
    agent.stop(s.id)
    gA.open()
    await waitFor(async () => (await store.listForSession(s.id)).find((r) => r.description === 'C')!.status === 'cancelled')
    // The cached terminal status precedes final persistence and live-run cleanup.
    await waitFor(() => !agent.isBusy(s.id))
    expect(agent.isBusy(s.id)).toBe(false)
  })

  it('propagates a subagent failure to a waiting parent and supports retry', async () => {
    const Anthropic = (await import('@anthropic-ai/sdk')).default
    const streamer = router(
      [
        () => task('t', { description: 'flaky', prompt: 'FLAKY' }),
        (p) => {
          const r = resultOf(p)
          expect(r.is_error).toBe(true)
          expect(r.content).toMatch(/failed/)
          expect(r.content).toMatch(/Anthropic API error \(500\)|Try again/)
          return text('it failed')
        },
        (p) => (expect(lastUserText(p)).toContain('worked this time'), text('retried ok'))
      ],
      {
        FLAKY: [
          () => {
            throw new Anthropic.InternalServerError(500, { type: 'error', error: { type: 'api_error', message: 'overloaded' } }, 'overloaded', new Headers())
          },
          () => text('worked this time', 'claude-sonnet-5-5')
        ]
      }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'try')
    const [failed] = await store.listForSession(s.id)
    expect(failed!.status).toBe('failed')
    const retried = await agent.subagents.uiRetry(failed!.id)
    expect(retried.retryOf).toBe(failed!.id)
    await waitFor(() => runEnds().length === 2)
    expect((await store.get(retried.id))!.status).toBe('completed')
  })
})

describe('persistence, usage and limits', () => {
  it('persists the full subagent history and marks interrupted runs after a restart', async () => {
    const streamer = router([() => task('t', { description: 'persist', prompt: 'PERSIST' }), () => text('done')], {
      PERSIST: [() => message([{ type: 'tool_use', id: 'g', name: 'list_dir', input: {} }], 'tool_use', { model: 'claude-sonnet-5-5' }), () => text('listed', 'claude-sonnet-5-5')]
    })
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'go')
    const fresh = new SubagentStore(dataDir)
    const [rec] = await fresh.listForSession(s.id)
    expect(rec!.messages).toHaveLength(4)
    expect(rec!.toolMeta['g']!.status).toBe('ok')
    expect(rec!.usageRecords).toHaveLength(2)
    expect(rec!.report).toBe('listed')
    expect(rec!.profileId).toBe(settings.profiles.defaultId())

    // simulate a crash mid-run
    const crashed: SubagentRecord = { ...rec!, id: '11111111-2222-4333-8444-555555555555', status: 'running', endedAt: null }
    await fresh.save(crashed)
    const afterRestart = new SubagentStore(dataDir)
    const fixed = await afterRestart.recoverInterrupted()
    expect(fixed.map((r) => r.id)).toEqual([crashed.id])
    expect((await afterRestart.get(crashed.id))!.status).toBe('interrupted')
    expect((await afterRestart.get(crashed.id))!.error).toMatch(/Retry/)
  })

  it('hands background reports that were never delivered before a restart to the main agent, once, without a surprise run', async () => {
    const s = await newSession()
    const base = (await (async () => {
      const streamer = router([() => task('t', { description: 'seed', prompt: 'SEED' }), () => text('done')], { SEED: [() => text('seeded', 'claude-sonnet-5-5')] })
      await makeAgent(streamer).send(s.id, 'seed')
      return (await store.listForSession(s.id))[0]!
    })())!
    // a background agent that finished but whose report never reached the main agent, and one cut off by the crash
    const finished: SubagentRecord = { ...base, id: '21111111-2222-4333-8444-555555555555', mode: 'background', status: 'completed', delivered: false, report: 'late findings', description: 'late' }
    const cut: SubagentRecord = { ...base, id: '31111111-2222-4333-8444-555555555555', mode: 'background', status: 'running', delivered: false, endedAt: null, report: null, description: 'cut' }
    const disk = new SubagentStore(dataDir)
    await disk.save(finished)
    await disk.save(cut)
    // restart
    store = new SubagentStore(dataDir)
    events = []
    const seen: string[] = []
    const streamer = router(
      [
        (p) => {
          const t = lastUserText(p)
          seen.push(t)
          expect(t).toContain('what did I miss?')
          expect(t).toContain(`<subagent-result agent_id="${finished.id}" status="completed"`)
          expect(t).toContain('late findings')
          expect(t).toContain(`<subagent-result agent_id="${cut.id}" status="interrupted"`)
          return text('caught up')
        },
        () => text('second')
      ],
      {}
    )
    const agent = makeAgent(streamer)
    await agent.init()
    await new Promise((r) => setTimeout(r, 200))
    expect(runEnds()).toHaveLength(0) // nothing started on its own at launch
    expect(events.some((e) => e.type === 'notice' && /before Forge restarted/.test(e.message))).toBe(true)
    await agent.send(s.id, 'what did I miss?')
    await agent.send(s.id, 'and now?')
    expect(seen).toHaveLength(1)
    expect((await store.get(finished.id))!.delivered).toBe(true)
    expect((await store.get(cut.id))!.delivered).toBe(true)
    const all = JSON.stringify((await sessions.get(s.id))!.messages)
    expect(all.split(`agent_id=\\"${finished.id}\\"`).length - 1).toBe(1)
  })

  it('backs off on a rate limit for every agent of the profile and retries instead of failing', async () => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk')
    let n = 0
    const streamer = router(
      [
        () => {
          n++
          throw new Anthropic.RateLimitError(429, { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, 'slow down', new Headers({ 'retry-after': '1' }))
        },
        () => (n++, text('after the back-off'))
      ],
      {}
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    const started = Date.now()
    await agent.send(s.id, 'go')
    expect(n).toBe(2)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900) // waited (bounded to at least 2s)
    expect(runEnds().at(-1)!.status).toBe('completed')
    expect(events.some((e) => e.type === 'notice' && /all agents of this API profile pause/.test(e.message))).toBe(true)
    // the gate is shared: another agent on the same profile would have waited too
    agent.rateGate.pause(settings.profiles.defaultId(), 300)
    expect(agent.rateGate.remaining(settings.profiles.defaultId())).toBeGreaterThan(0)
    expect(agent.rateGate.remaining('another-profile')).toBe(0)
  })

  it('attributes usage per agent without double counting and counts subagents against limits', async () => {
    const streamer = router([() => task('t', { description: 'spender', prompt: 'SPEND' }), () => text('done')], {
      SPEND: [() => message([{ type: 'tool_use', id: 'l', name: 'list_dir', input: {} }], 'tool_use', { model: 'claude-sonnet-5-5' }), () => text('spent', 'claude-sonnet-5-5')]
    })
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'go')
    const [rec] = await store.listForSession(s.id)
    const u = ledger.sessionUsage(s.id)
    expect(u.main.requests).toBe(2)
    expect(u.subagents.requests).toBe(2)
    expect(u.byAgent[rec!.id]!.requests).toBe(2)
    expect(u.subagents.cost).toBeCloseTo(2 * ((1000 * 2 + 500 * 10) / 1e6))
    expect(u.total.cost).toBeCloseTo(u.main.cost + u.subagents.cost)
    const saved = (await sessions.get(s.id))!
    expect(saved.subagentCost).toBeCloseTo(u.subagents.cost)
    expect(rec!.cost).toBeCloseTo(u.subagents.cost)
    // the session list total includes subagents exactly once
    expect((await sessions.list())[0]!.cost).toBeCloseTo(u.total.cost)
    expect(ledger.spentInSession(s.id)).toBeCloseTo(u.total.cost)

    // a session limit counts subagent spend
    await settings.update({ limitPerSession: u.total.cost })
    const streamer2 = router([() => text('should not run')], {})
    await makeAgent(streamer2).send(s.id, 'more')
    expect(streamer2.requests).toHaveLength(0)
    expect(runEnds().at(-1)!.error).toMatch(/Session spending limit reached.*subagents included/)
  })

  it('stops a subagent at its own spending limit and refuses new subagents past the session subagent limit', async () => {
    await settings.update({ subagents: { ...settings.get().subagents, limitPerSubagent: 0.005 } })
    const streamer = router(
      [
        () => task('t', { description: 'pricey', prompt: 'PRICEY' }),
        (p) => (expect(resultOf(p).content).toMatch(/spending limit/), text('ok'))
      ],
      { PRICEY: [() => message([{ type: 'tool_use', id: 'l', name: 'list_dir', input: {} }], 'tool_use', { model: 'claude-sonnet-5-5' })] }
    )
    const agent = makeAgent(streamer)
    const s = await newSession()
    await agent.send(s.id, 'go')
    const [rec] = await store.listForSession(s.id)
    expect(rec!.status).toBe('failed')
    expect(rec!.steps).toBe(1)

    await settings.update({ subagents: { ...settings.get().subagents, limitPerSubagent: 0, limitSubagentsPerSession: 0.001 } })
    const streamer2 = router([() => task('t2', { description: 'another', prompt: 'ANOTHER' }), (p) => (expect(resultOf(p).content).toMatch(/Not starting a subagent/), text('ok'))], {})
    await makeAgent(streamer2).send(s.id, 'again')
    expect(await store.listForSession(s.id)).toHaveLength(1)
  })

  it('runs subagents under the session API profile', async () => {
    await settings.profiles.add('Personal', 'sk-ant-api03-personal-key-0000000000')
    const work = await settings.profiles.add('Work', 'sk-ant-api03-work-key-11111111111111')
    const streamer = router([() => task('t', { description: 'p', prompt: 'PROFILE' }), () => text('done')], { PROFILE: [() => text('ok', 'claude-sonnet-5-5')] })
    const agent = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high', profileId: work })
    await agent.send(s.id, 'go')
    expect(profilesUsed).toEqual([work, work])
    expect((await store.listForSession(s.id))[0]!.profileId).toBe(work)
    expect(ledger.summary(new Date(), (id) => settings.profiles.name(id) ?? '?').byProfile.map((p) => [p.name, p.requests])).toEqual([['Work', 3]])
    expect(ledger.sessionUsage(s.id, (id) => settings.profiles.name(id) ?? '?').byProfile.map((p) => [p.name, p.requests])).toEqual([['Work', 3]])
    await settings.profiles.delete(work)
    await expect(agent.send(s.id, 'again')).rejects.toThrow(/profile was removed/)
  })
})
