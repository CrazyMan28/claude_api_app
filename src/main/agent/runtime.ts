import type { ApiBlock, SkillInfo } from '@shared/types'
import type { AnyTool, SkillToolApi } from './tools'

/** A custom agent definition (plugin `agents/*.md` or project `.claude/agents/*.md`). */
export interface CustomAgentDef {
  /** name used as task agent_type (plugin agents are "plugin:name") */
  name: string
  description: string
  /** Claude Code or Forge tool names; null = inherit all of the parent's tools */
  tools: string[] | null
  /** model reference ("inherit", "opus", a model id...); null = the delegation default */
  model: string | null
  /** extra system prompt (the markdown body) */
  prompt: string
  source: string
}

export type HookEvent = 'SessionStart' | 'UserPromptSubmit' | 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'Stop' | 'SubagentStop'

export interface HookInput {
  sessionId: string
  /** the session's project folder: decides which (project-scoped) plugins apply */
  projectDir: string | null
  /** where the agent works (an isolated worktree for worktree subagents); hooks run there. Default: projectDir */
  workDir?: string | null
  /** agent the event belongs to (null: main agent) */
  agentId: string | null
  toolName?: string
  toolInput?: Record<string, unknown>
  toolResponse?: { content: string; isError: boolean }
  prompt?: string
}

export interface HookResult {
  /** a hook blocked the action (PreToolUse: the tool does not run; Stop: the agent continues) */
  block: string | null
  /** extra context for the model (e.g. from SessionStart / UserPromptSubmit stdout) */
  context: string[]
  /** shown to the user */
  notices: string[]
}

export interface HookRunner {
  run(event: HookEvent, input: HookInput, signal: AbortSignal): Promise<HookResult>
}

export const NO_HOOKS: HookRunner = {
  run: async () => ({ block: null, context: [], notices: [] })
}

/** What the agent loop needs from installed plugins and project `.claude/` folders. */
export interface PluginRuntime {
  skills(projectDir: string | null): SkillInfo[]
  skillApi(projectDir: string | null): SkillToolApi
  customAgents(projectDir: string | null): CustomAgentDef[]
  /** Expand "/name args" into the command's prompt; null when the text is not a known command. */
  expandCommand(text: string, projectDir: string | null): Promise<{ blocks: ApiBlock[] } | null>
  /** load a project's own .claude/ components before a run */
  warmProject?(projectDir: string | null): Promise<void>
  hooks: HookRunner
}

/** MCP tools exposed to a project (already namespaced, with per-project permissions applied). */
export interface McpToolProvider {
  toolsFor(projectDir: string | null): AnyTool[]
  /** connect the project's servers before a run (bounded wait; failures just leave tools out) */
  ensureConnected?(projectDir: string | null): Promise<void>
}
