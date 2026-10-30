import type { ReactNode } from 'react'
import { Bot, Clock, FileCode2, FilePen, FilePlus2, FolderTree, GitBranch, GitCompare, History, ListChecks, Search, SearchCode, SquareTerminal, Wrench, XCircle } from 'lucide-react'
import { str } from '../lib'

export type ToolCategory = 'read' | 'edit' | 'exec' | 'git' | 'agent'

export interface ToolDisplay {
  icon: ReactNode
  category: ToolCategory
  label: string
  title: ReactNode
}

/** How each tool call is presented in the chat (e.g. "Read src/app.ts", "Run `npm test`"). */
export function toolDisplay(name: string, input: Record<string, unknown>): ToolDisplay {
  const s = 14
  const path = str(input.path)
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
      return { icon: <Bot size={s} />, category: 'agent', label: 'Subagent', title: <>Subagent: {str(input.description) || 'task'}</> }
    default:
      return { icon: <Wrench size={s} />, category: 'read', label: name, title: name }
  }
}
