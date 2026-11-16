import { Circle, CircleCheck, ListTodo, LoaderCircle } from 'lucide-react'
import type { SubagentRecord, TodoItem } from '@shared/types'
import { todoProgress } from '../lib'

function TodoIcon({ status }: { status: TodoItem['status'] }) {
  if (status === 'completed') return <CircleCheck size={15} className="todo-icon done" />
  if (status === 'in_progress') return <LoaderCircle size={15} className="todo-icon active spin" />
  return <Circle size={15} className="todo-icon" />
}

/** Read-only checklist (only Claude writes it). */
export function TodoList({ todos, compact }: { todos: TodoItem[]; compact?: boolean }) {
  return (
    <ul className={`todo-list ${compact ? 'compact' : ''}`}>
      {todos.map((t) => (
        <li key={t.id} className={`todo-item ${t.status}`}>
          <TodoIcon status={t.status} />
          <span className="todo-text">{t.status === 'in_progress' ? t.activeForm : t.content}</span>
        </li>
      ))}
    </ul>
  )
}

export function TodoBar({ done, total }: { done: number; total: number }) {
  return (
    <div className="todo-bar" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done}>
      <span style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
    </div>
  )
}

/** Side panel → Todos: Claude's plan for this chat and how far it got. */
export function TodosTab({ todos, view }: { todos: TodoItem[]; view: SubagentRecord | null }) {
  const p = todoProgress(todos)
  return (
    <div className="panel-section" data-testid="todos-panel">
      {view && <div className="muted" style={{ fontSize: 12 }}>Subagents don't keep todo lists; this is the main agent's plan.</div>}
      {!p.total ? (
        <div className="empty">
          Claude hasn't made a plan for this chat yet.
          <br />
          For tasks with several steps, Claude writes a checklist here and ticks items off as it works.
        </div>
      ) : (
        <>
          <div className="panel-title">
            <span className="grow">Plan</span>
            <span>
              {p.done}/{p.total} done
            </span>
          </div>
          <TodoBar done={p.done} total={p.total} />
          <TodoList todos={todos} />
        </>
      )}
    </div>
  )
}

/** Above the composer while the plan has unfinished items. */
export function TodoPill({ todos, onOpen }: { todos: TodoItem[] | undefined; onOpen(): void }) {
  const p = todoProgress(todos)
  if (!p.total || p.finished) return null
  return (
    <button className="todo-pill" onClick={onOpen} title="Show Claude's plan in the Todos tab" data-testid="todo-pill">
      <ListTodo size={13} />
      <span className="truncate">{p.current ? p.current.activeForm : `Next: ${todos!.find((t) => t.status === 'pending')?.content ?? ''}`}</span>
      <span className="todo-pill-count">
        {p.done}/{p.total}
      </span>
      <TodoBar done={p.done} total={p.total} />
    </button>
  )
}
