import { z } from 'zod'
import type { TodoItem } from '@shared/types'

export const MAX_TODOS = 50

export const todoWriteSchema = z
  .object({
    todos: z
      .array(
        z
          .object({
            content: z.string().min(1).max(300).describe('What needs doing, imperative form, e.g. "Run the tests"'),
            active_form: z.string().min(1).max(300).describe('Present continuous form shown while it is in progress, e.g. "Running the tests"'),
            status: z.enum(['pending', 'in_progress', 'completed'])
          })
          .strict()
      )
      .max(MAX_TODOS)
      .describe('The complete, updated list. It replaces the previous one; an empty list clears it.')
  })
  .strict()

export type TodoWriteInput = z.infer<typeof todoWriteSchema>

/** Validate the model's list and give each item a stable id. Returns an error message on bad input. */
export function normalizeTodos(input: TodoWriteInput): TodoItem[] | string {
  const items = input.todos.map((t) => ({ content: t.content.trim(), activeForm: t.active_form.trim(), status: t.status }))
  if (items.some((t) => !t.content || !t.activeForm)) return 'Every todo needs non-empty content and active_form.'
  const seen = new Set<string>()
  for (const t of items) {
    const key = t.content.toLowerCase()
    if (seen.has(key)) return `Duplicate todo: "${t.content}". Each item must be distinct.`
    seen.add(key)
  }
  if (items.filter((t) => t.status === 'in_progress').length > 1) return 'Only one todo can be in_progress at a time. Finish (complete) the current one before starting the next.'
  return items.map((t, i) => ({ id: `t${i + 1}`, ...t }))
}

const MARK: Record<TodoItem['status'], string> = { pending: '[ ]', in_progress: '[~]', completed: '[x]' }

/** The tool result the model receives. */
export function formatTodos(items: TodoItem[]): string {
  if (!items.length) return 'Todo list cleared.'
  const done = items.filter((t) => t.status === 'completed').length
  const lines = [`Todos updated (${done}/${items.length} done). The user sees this list live:`, ...items.map((t) => `${MARK[t.status]} ${t.content}`)]
  if (done < items.length) lines.push('', 'Keep exactly one item in_progress while you work, and mark each item completed as soon as it is done.')
  return lines.join('\n')
}
