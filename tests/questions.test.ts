import { beforeEach, describe, expect, it } from 'vitest'
import type Anthropic from '@anthropic-ai/sdk'
import { Agent } from '../src/main/agent/agent'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { validateAnswers } from '../src/main/agent/questions'
import type { AgentEvent, PendingQuestion } from '../src/shared/types'
import { ScriptedStreamer, fakeCipher, message, tempDir, waitFor } from './helpers'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming

let dataDir: string
let projectDir: string
let settings: SettingsStore
let events: AgentEvent[]
let notified: PendingQuestion[]

beforeEach(async () => {
  dataDir = tempDir('forge-q-')
  projectDir = tempDir('forge-q-proj-')
  settings = new SettingsStore(dataDir, fakeCipher)
  await settings.load()
  events = []
  notified = []
})

function makeAgent(streamer: ScriptedStreamer, sessions = new SessionStore(dataDir)): { agent: Agent; sessions: SessionStore } {
  const agent = new Agent({
    settings,
    sessions,
    ledger: new Ledger(dataDir),
    subagentStore: new SubagentStore(dataDir),
    streamer: () => streamer,
    emit: (_s, e) => events.push(e),
    onQuestion: (q) => notified.push(q),
    platform: 'linux'
  })
  return { agent, sessions }
}

const QUESTIONS = [
  { header: 'Database', question: 'Which database should I use?', type: 'single', options: [{ label: 'PostgreSQL', description: 'Relational' }, { label: 'SQLite' }], allow_other: true },
  { header: 'Features', question: 'Which features?', type: 'multi', options: [{ label: 'Auth' }, { label: 'Billing' }, { label: 'Search' }], required: false },
  { header: 'Notes', question: 'Anything else?', type: 'text', required: false }
]
const ask = () => message([{ type: 'tool_use', id: 'ask1', name: 'ask_user_question', input: { questions: QUESTIONS } }], 'tool_use')
const result = (p: Params): { content: string; is_error?: boolean; tool_use_id: string } => (p.messages.at(-1)!.content as never[])[0]!
const questionEvent = (): PendingQuestion => (events.find((e) => e.type === 'question') as Extract<AgentEvent, { type: 'question' }>).question

describe('ask_user_question', () => {
  it('pauses the run, notifies, accepts the first valid answer exactly once and resumes', async () => {
    const streamer = new ScriptedStreamer([
      ask,
      (p) => {
        const r = result(p)
        expect(r.tool_use_id).toBe('ask1')
        expect(r.is_error).toBeUndefined()
        expect(r.content).toBe(
          'The user answered:\n1. [Database] Which database should I use?\n   → Other: "CockroachDB"\n2. [Features] Which features?\n   → Auth; Search\n3. [Notes] Anything else?\n   → "Keep it simple"'
        )
        return message([{ type: 'text', text: 'Using CockroachDB.' }], 'end_turn')
      }
    ])
    const { agent, sessions } = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    const run = agent.send(s.id, 'build it')
    await waitFor(() => events.some((e) => e.type === 'question'))
    const q = questionEvent()
    expect(q.questions.map((x) => [x.id, x.type, x.required, x.allowOther])).toEqual([
      ['q1', 'single', true, true],
      ['q2', 'multi', false, false],
      ['q3', 'text', false, false]
    ])
    expect(notified.map((n) => n.id)).toEqual([q.id]) // pushed to the phone
    expect(agent.isRunning(s.id)).toBe(true) // the run waits
    expect(agent.pendingQuestions().map((x) => x.id)).toEqual([q.id])
    expect((await new SessionStore(dataDir).get(s.id))!.pendingQuestion!.id).toBe(q.id) // persisted

    // validation: nothing is consumed by an invalid submission
    await expect(agent.answerQuestion(q.id, [{ id: 'q1', selected: ['MongoDB'] }], 'desktop')).rejects.toThrow(/Unknown option/)
    await expect(agent.answerQuestion(q.id, [], 'desktop')).rejects.toThrow(/Please answer "Database"/)
    await expect(agent.answerQuestion(q.id, [{ id: 'q1', selected: ['SQLite'], other: 'x' }], 'desktop')).rejects.toThrow(/Choose one/)

    const answers = [
      { id: 'q1', selected: [], other: 'CockroachDB' },
      { id: 'q2', selected: ['Auth', 'Search'] },
      { id: 'q3', selected: [], text: 'Keep it simple' }
    ]
    const [first, second] = await Promise.allSettled([agent.answerQuestion(q.id, answers, 'phone'), agent.answerQuestion(q.id, answers, 'desktop')])
    expect(first.status).toBe('fulfilled')
    expect(second.status).toBe('rejected')
    expect((first as PromiseFulfilledResult<PendingQuestion>).value.answeredBy).toBe('phone')
    await run
    const resolved = events.filter((e) => e.type === 'question_resolved') as Extract<AgentEvent, { type: 'question_resolved' }>[]
    expect(resolved).toHaveLength(1)
    expect(resolved[0]!.question).toMatchObject({ status: 'answered', answeredBy: 'phone' })
    expect(events.filter((e) => e.type === 'run_end').at(-1)).toMatchObject({ status: 'completed' })
    expect((await sessions.get(s.id))!.pendingQuestion).toBeNull()
    expect(agent.pendingQuestions()).toEqual([])
  })

  it('handles dismissal and stop', async () => {
    const streamer = new ScriptedStreamer([
      ask,
      (p) => {
        expect(result(p).content).toMatch(/dismissed the question/)
        return ask()
      }
    ])
    const { agent, sessions } = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    const run = agent.send(s.id, 'go')
    await waitFor(() => events.filter((e) => e.type === 'question').length === 1)
    await agent.cancelQuestion(questionEvent().id)
    await waitFor(() => events.filter((e) => e.type === 'question').length === 2)
    agent.stop(s.id)
    await run
    expect(events.filter((e) => e.type === 'run_end').at(-1)).toMatchObject({ status: 'stopped' })
    const saved = (await sessions.get(s.id))!
    expect(saved.pendingQuestion).toBeNull()
    const last = saved.messages.at(-1)!.content as { type: string; is_error?: boolean; content: string }[]
    expect(last[0]).toMatchObject({ type: 'tool_result', is_error: true })
    expect(last[0]!.content).toMatch(/stopped before the user answered/)
  })

  it('survives an app restart: the pending card comes back and answering resumes the run', async () => {
    const first = new ScriptedStreamer([ask])
    const { agent: a1, sessions: s1 } = makeAgent(first)
    const s = await s1.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    void a1.send(s.id, 'go')
    await waitFor(() => events.some((e) => e.type === 'question'))
    const q = questionEvent()
    // Forge is closed while the question is open: a new process with fresh stores
    events = []
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const second = new ScriptedStreamer([
      async (p) => {
        const r = result(p)
        expect(r.tool_use_id).toBe('ask1')
        expect(r.content).toContain('PostgreSQL')
        await held // the resumed run is still working…
        return message([{ type: 'text', text: 'Resumed with Postgres.' }], 'end_turn')
      }
    ])
    const { agent: a2, sessions: s2 } = makeAgent(second, new SessionStore(dataDir))
    await a2.init()
    expect(a2.pendingQuestions().map((x) => x.id)).toEqual([q.id])
    // a background result arriving now must not start a run that would cancel the open question
    a2.deliverIdle(s.id)
    expect(a2.isRunning(s.id)).toBe(false)
    // …but the submission returns (and the card closes everywhere) as soon as the run started
    await a2.answerQuestion(q.id, [{ id: 'q1', selected: ['PostgreSQL'] }], 'phone')
    expect(a2.isRunning(s.id)).toBe(true)
    expect(events.some((e) => e.type === 'question_resolved')).toBe(true)
    release()
    await waitFor(() => events.some((e) => e.type === 'run_end'))
    expect(events.filter((e) => e.type === 'run_end').at(-1)).toMatchObject({ status: 'completed' })
    expect(events.some((e) => e.type === 'question_resolved')).toBe(true)
    const saved = (await s2.get(s.id))!
    expect(saved.pendingQuestion).toBeNull()
    expect(a2.pendingQuestions()).toEqual([])
    await expect(a2.answerQuestion(q.id, [{ id: 'q1', selected: ['SQLite'] }], 'desktop')).rejects.toThrow(/already answered|no longer open/)
  })

  it('a new message instead of an answer closes the question and keeps history valid', async () => {
    const first = new ScriptedStreamer([ask])
    const { agent: a1, sessions: s1 } = makeAgent(first)
    const s = await s1.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    void a1.send(s.id, 'go')
    await waitFor(() => events.some((e) => e.type === 'question'))
    const second = new ScriptedStreamer([
      (p) => {
        // the dangling tool_use got a result before the new user turn
        const msgs = p.messages
        expect((msgs[2]!.content as { type: string }[])[0]!.type).toBe('tool_result')
        expect(JSON.stringify(msgs.at(-1))).toContain('never mind')
        return message([{ type: 'text', text: 'ok' }], 'end_turn')
      }
    ])
    const { agent: a2 } = makeAgent(second, new SessionStore(dataDir))
    await a2.init()
    await a2.send(s.id, 'never mind')
    expect(a2.pendingQuestions()).toEqual([])
  })

  it('validates question definitions from the model', async () => {
    const streamer = new ScriptedStreamer([
      () => message([{ type: 'tool_use', id: 'bad', name: 'ask_user_question', input: { questions: [{ header: 'X', question: 'Pick', type: 'single', options: [{ label: 'only one' }] }] } }], 'tool_use'),
      (p) => {
        expect(result(p).is_error).toBe(true)
        expect(result(p).content).toMatch(/needs at least 2 options/)
        return message([{ type: 'text', text: 'ok' }], 'end_turn')
      }
    ])
    const { agent, sessions } = makeAgent(streamer)
    await agent.send((await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })).id, 'go')
    expect(events.some((e) => e.type === 'question')).toBe(false)
    expect(() => validateAnswers([{ id: 'q1', header: 'T', question: 'Q', type: 'text', options: [], allowOther: false, required: true }], [{ id: 'q1', selected: [], text: 'x'.repeat(10_001) }])).toThrow(/too long/)
    expect(() => validateAnswers([], [{ id: 'zz', selected: [] }])).toThrow(/Unknown question/)
  })
})
