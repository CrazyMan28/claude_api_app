import type { ReactNode } from 'react'
import { BookOpen, Bot, CircleHelp, Clock, FileCode2, FilePen, FilePlus2, FolderTree, GitBranch, GitCompare, GitMerge, History, ListChecks, ListTodo, Plug, Search, SearchCode, SquareTerminal, Trash2, Wrench, XCircle } from 'lucide-react'
import { str, todoProgress, todosFromInput } from '../lib'

export type ToolCategory = 'read' | 'edit' | 'exec' | 'git' | 'agent' | 'mcp'

export interface ToolDisplay {
  icon: ReactNode
  category: ToolCategory
  label: string
  title: ReactNode
}

/** "mcp__k2_gateway__list_products" → { server: "k2_gateway", tool: "list_products" } */
export function parseMcpName(name: string): { server: string; tool: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  return m ? { server: m[1]!, tool: m[2]! } : null
}

/** How each tool call is presented in the chat (e.g. "Read src/app.ts", "Run `npm test`"). */
export function toolDisplay(name: string, input: Record<string, unknown>): ToolDisplay {
  const s = 14
  const path = str(input.path)
  const id = str(input.agent_id).slice(0, 8)
  const job = str(input.job_id)
  switch (name) {
    case 'read_file':
      return { icon: <FileCode2 size={s} />, category: 'read', label: 'Read', title: <>Read <code>{path}</code></> }
    case 'write_file':
      return { icon: <FilePlus2 size={s} />, category: 'edit', label: 'Write', title: <>Write <code>{path}</code></> }
    case 'edit_file':
      return { icon: <FilePen size={s} />, category: 'edit', label: 'Edit', title: <>Edit <code>{path}</code></> }
    case 'list_dir':
      return { icon: <FolderTree size={s} />, category: 'read', label: 'List', title: <>List <code>{path || '.'}</code></> }
    case 'glob':
      return { icon: <Search size={s} />, category: 'read', label: 'Glob', title: <>Find <code>{str(input.pattern)}</code></> }
    case 'grep':
      return { icon: <SearchCode size={s} />, category: 'read', label: 'Grep', title: <>Search <code>{str(input.pattern)}</code>{input.include ? <> in <code>{str(input.include)}</code></> : null}</> }
    case 'run_command':
      return { icon: <SquareTerminal size={s} />, category: 'exec', label: 'Bash', title: <>{input.run_in_background ? <span className="muted">background · </span> : null}<code>{str(input.command)}</code></> }
    case 'command_status':
      return { icon: <ListChecks size={s} />, category: 'exec', label: 'Job', title: <>Job status <code>{job}</code></> }
    case 'command_output':
      return { icon: <SquareTerminal size={s} />, category: 'exec', label: 'Job', title: <>Read output of <code>{job}</code></> }
    case 'command_wait':
      return { icon: <History size={s} />, category: 'exec', label: 'Job', title: <>Wait for <code>{job}</code>{input.timeout_seconds ? <span className="muted"> · up to {str(input.timeout_seconds)}s</span> : null}</> }
    case 'command_kill':
      return { icon: <XCircle size={s} />, category: 'exec', label: 'Job', title: <>Stop <code>{job}</code></> }
    case 'command_extend_timeout':
      return { icon: <Clock size={s} />, category: 'exec', label: 'Job', title: <>Extend <code>{job}</code> to {str(input.max_runtime_seconds)}s</> }
    case 'command_list':
      return { icon: <ListChecks size={s} />, category: 'exec', label: 'Jobs', title: <>List background jobs</> }
    case 'git_status':
      return { icon: <GitBranch size={s} />, category: 'git', label: 'Git', title: <>git status</> }
    case 'git_diff':
      return { icon: <GitCompare size={s} />, category: 'git', label: 'Git', title: <>git diff{input.staged ? ' --staged' : ''}{input.path ? <> <code>{str(input.path)}</code></> : null}</> }
    case 'git_log':
      return { icon: <History size={s} />, category: 'git', label: 'Git', title: <>git log</> }
    case 'task':
      return {
        icon: <Bot size={s} />,
        category: 'agent',
        label: 'Subagent',
        title: (
          <>
            {input.mode === 'background' ? 'Background subagent' : 'Subagent'}: {str(input.description) || 'task'}
            {input.model ? <span className="muted"> · {str(input.model)}</span> : null}
          </>
        )
      }
    case 'agent_status':
      return { icon: <ListChecks size={s} />, category: 'agent', label: 'Subagents', title: <>Check subagents{id ? <> <code>{id}</code></> : null}</> }
    case 'agent_wait':
      return { icon: <History size={s} />, category: 'agent', label: 'Wait', title: <>Wait for subagent <code>{id}</code></> }
    case 'agent_cancel':
      return { icon: <XCircle size={s} />, category: 'agent', label: 'Cancel', title: <>Cancel subagent <code>{id}</code></> }
    case 'agent_changes':
      return { icon: <GitCompare size={s} />, category: 'agent', label: 'Changes', title: <>Review changes of <code>{id}</code></> }
    case 'agent_integrate':
      return { icon: <GitMerge size={s} />, category: 'edit', label: 'Integrate', title: <>Integrate worktree of <code>{id}</code></> }
    case 'agent_discard':
      return { icon: <Trash2 size={s} />, category: 'edit', label: 'Discard', title: <>Remove worktree of <code>{id}</code></> }
    case 'agent_retry':
      return { icon: <Bot size={s} />, category: 'agent', label: 'Retry', title: <>Retry subagent <code>{id}</code></> }
    case 'load_skill':
      return { icon: <BookOpen size={s} />, category: 'read', label: 'Skill', title: <>Load skill <code>{str(input.name)}</code></> }
    case 'read_skill_file':
      return { icon: <BookOpen size={s} />, category: 'read', label: 'Skill', title: <>Read <code>{str(input.path)}</code> from skill <code>{str(input.skill)}</code></> }
    case 'ask_user_question':
      return { icon: <CircleHelp size={s} />, category: 'agent', label: 'Question', title: <>Asked you {Array.isArray(input.questions) && input.questions.length > 1 ? `${input.questions.length} questions` : 'a question'}</> }
    case 'todo_write': {
      const p = todoProgress(todosFromInput(input))
      return {
        icon: <ListTodo size={s} />,
        category: 'agent',
        label: 'Todos',
        title: p.total ? <>Updated plan <span className="muted">· {p.done}/{p.total} done</span></> : <>Cleared plan</>
      }
    }
    default: {
      const mcp = parseMcpName(name)
      if (mcp) return { icon: <Plug size={s} />, category: 'mcp', label: 'MCP', title: <><span className="muted">{mcp.server} ·</span> {mcp.tool}</> }
      return { icon: <Wrench size={s} />, category: 'read', label: name, title: name }
    }
  }
}
