import { beforeEach, describe, expect, it } from 'vitest'
import type Anthropic from '@anthropic-ai/sdk'
import { Agent } from '../src/main/agent/agent'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { SubagentStore } from '../src/main/store/subagents'
import { formatTodos, normalizeTodos, MAX_TODOS } from '../src/main/agent/todos'
import { approvalPolicy, buildToolSet, executeTool, TODO_TOOL, type ToolContext } from '../src/main/agent/tools'
import { todoProgress, todosFromInput } from '../src/renderer/src/lib'
import type { AgentEvent, TodoItem } from '../src/shared/types'
import { ScriptedStreamer, fakeCipher, message, tempDir } from './helpers'

type Params = Anthropic.Beta.MessageCreateParamsNonStreaming

let dataDir: string
let projectDir: string
let settings: SettingsStore
let events: AgentEvent[]

beforeEach(async () => {
  dataDir = tempDir('forge-todo-')
  projectDir = tempDir('forge-todo-proj-')
  settings = new SettingsStore(dataDir, fakeCipher)
  await settings.load()
  events = []
})

function makeAgent(streamer: ScriptedStreamer, sessions = new SessionStore(dataDir)): { agent: Agent; sessions: SessionStore } {
  const agent = new Agent({
    settings,
    sessions,
    ledger: new Ledger(dataDir),
    subagentStore: new SubagentStore(dataDir),
    streamer: () => streamer,
    emit: (_s, e) => events.push(e),
    platform: 'linux'
  })
  return { agent, sessions }
}

const item = (content: string, status: 'pending' | 'in_progress' | 'completed'): { content: string; active_form: string; status: typeof status } => ({ content, active_form: `${content}ing`, status })
const write = (id: string, todos: unknown[]) => () => message([{ type: 'tool_use', id, name: 'todo_write', input: { todos } }], 'tool_use')
const result = (p: Params): { content: string; is_error?: boolean; tool_use_id: string } => (p.messages.at(-1)!.content as never[])[0]!
const updates = (): TodoItem[][] => events.filter((e): e is Extract<AgentEvent, { type: 'todos_update' }> => e.type === 'todos_update').map((e) => e.todos)

describe('normalizeTodos', () => {
  it('accepts a valid list and assigns ids', () => {
    const r = normalizeTodos({ todos: [{ content: ' Plan ', active_form: ' Planning ', status: 'completed' }, item('Build', 'in_progress'), item('Test', 'pending')] })
    expect(r).toEqual([
      { id: 't1', content: 'Plan', activeForm: 'Planning', status: 'completed' },
      { id: 't2', content: 'Build', activeForm: 'Building', status: 'in_progress' },
      { id: 't3', content: 'Test', activeForm: 'Testing', status: 'pending' }
    ])
  })
  it('rejects more than one in_progress item and duplicates', () => {
    expect(normalizeTodos({ todos: [item('A', 'in_progress'), item('B', 'in_progress')] })).toMatch(/Only one todo/)
    expect(normalizeTodos({ todos: [item('Same', 'pending'), item('same', 'completed')] })).toMatch(/Duplicate/)
    expect(normalizeTodos({ todos: [{ content: '  ', active_form: 'x', status: 'pending' }] })).toMatch(/non-empty/)
  })
  it('allows clearing the list and caps its length', () => {
    expect(normalizeTodos({ todos: [] })).toEqual([])
    expect(formatTodos([])).toBe('Todo list cleared.')
    const big = Array.from({ length: MAX_TODOS + 1 }, (_, i) => item(`Step ${i}`, 'pending'))
    expect(TODO_TOOL.schema.safeParse({ todos: big }).success).toBe(false)
    expect(TODO_TOOL.schema.safeParse({ todos: big.slice(0, MAX_TODOS) }).success).toBe(true)
  })
  it('formats the result the model sees', () => {
    const r = normalizeTodos({ todos: [item('Plan', 'completed'), item('Build', 'in_progress')] }) as TodoItem[]
    expect(formatTodos(r)).toBe(
      'Todos updated (1/2 done). The user sees this list live:\n[x] Plan\n[~] Build\n\nKeep exactly one item in_progress while you work, and mark each item completed as soon as it is done.'
    )
  })
})

describe('todo_write tool', () => {
  it('is main-agent only and never needs approval', async () => {
    const base = { isMain: true, hasProject: true, canDelegate: true, hasSkills: false, mcpTools: [] }
    expect(buildToolSet(base).map((t) => t.name)).toContain('todo_write')
    expect(buildToolSet({ ...base, isMain: false }).map((t) => t.name)).not.toContain('todo_write')
    expect(buildToolSet({ ...base, hasProject: false })).toEqual([])
    for (const mode of ['ask', 'auto', 'auto-edits', 'read-only'] as const) expect(approvalPolicy(mode, 'todo')).toBe('allow')
    const ctx = { agent: { id: 'a1', key: 'a1', label: 'sub', isMain: false, depth: 1 }, setTodos: async () => undefined } as unknown as ToolContext
    const out = await executeTool(TODO_TOOL, { todos: [item('A', 'pending')] }, ctx)
    expect(out.isError).toBe(true)
    expect(out.content).toMatch(/only available to the main agent/)
  })

  it('saves the plan with the session, streams updates and survives a reload', async () => {
    await settings.update({ approvalMode: 'read-only' }) // a plan is not an edit: still allowed
    const streamer = new ScriptedStreamer([
      write('w1', [item('Read code', 'in_progress'), item('Fix bug', 'pending'), item('Run tests', 'pending')]),
      (p) => {
        expect(result(p).content).toMatch(/^Todos updated \(0\/3 done\)/)
        return write('w2', [item('Read code', 'completed'), item('Fix bug', 'in_progress'), item('Fix bug', 'pending')])()
      },
      (p) => {
        expect(result(p)).toMatchObject({ tool_use_id: 'w2', is_error: true })
        expect(result(p).content).toMatch(/Duplicate/)
        return write('w3', [item('Read code', 'completed'), item('Fix bug', 'completed'), item('Run tests', 'in_progress')])()
      },
      () => message([{ type: 'text', text: 'Done.' }], 'end_turn')
    ])
    const { agent, sessions } = makeAgent(streamer)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    expect(s.todos).toEqual([])
    await agent.send(s.id, 'fix it')
    expect(events.filter((e) => e.type === 'run_end').at(-1)).toMatchObject({ status: 'completed' })
    // the invalid call changed nothing
    expect(updates().map((u) => u.map((t) => t.status))).toEqual([
      ['in_progress', 'pending', 'pending'],
      ['completed', 'completed', 'in_progress']
    ])
    const saved = (await new SessionStore(dataDir).get(s.id))!
    expect(saved.todos!.map((t) => [t.content, t.status])).toEqual([
      ['Read code', 'completed'],
      ['Fix bug', 'completed'],
      ['Run tests', 'in_progress']
    ])
  })

  it('old sessions without todos load with an empty list', async () => {
    const sessions = new SessionStore(dataDir)
    const s = await sessions.create({ projectDir, model: 'claude-opus-5-5', effort: 'high' })
    delete (s as { todos?: unknown }).todos
    await sessions.save(s)
    expect((await new SessionStore(dataDir).get(s.id))!.todos).toEqual([])
  })
})

describe('renderer todo helpers', () => {
  it('computes progress and parses tool input', () => {
    expect(todoProgress(undefined)).toEqual({ done: 0, total: 0, current: null, finished: false })
    const list = todosFromInput({ todos: [item('A', 'completed'), item('B', 'in_progress'), { content: '', status: 'pending' }, 'junk', { content: 'C' }] })
    expect(list.map((t) => [t.content, t.status, t.activeForm])).toEqual([
      ['A', 'completed', 'Aing'],
      ['B', 'in_progress', 'Bing'],
      ['C', 'pending', 'C']
    ])
    const p = todoProgress(list)
    expect([p.done, p.total, p.current?.content, p.finished]).toEqual([1, 3, 'B', false])
    expect(todoProgress([{ id: 't1', content: 'A', activeForm: 'A', status: 'completed' }]).finished).toBe(true)
    expect(todosFromInput({})).toEqual([])
  })
})
