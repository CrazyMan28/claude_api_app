import type { SkillInfo, WorkStrategy } from '@shared/types'
import { shellName } from './exec'

export interface SubagentPromptInfo {
  id: string
  depth: number
  parentLabel: string
  strategy: WorkStrategy
  /** worktree agents: the main project folder their work will be integrated into */
  mainProjectDir: string | null
  canDelegate: boolean
  /** custom agent definition body */
  customPrompt?: string
  customName?: string
}

export interface PromptOptions {
  projectDir: string | null
  platform: string
  skills?: SkillInfo[]
  /** set for subagents */
  subagent?: SubagentPromptInfo
  canDelegate?: boolean
}

function skillsSection(skills: SkillInfo[] | undefined): string | null {
  if (!skills?.length) return null
  const rows = skills.slice(0, 200).map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, ' ').slice(0, 240)}`)
  return ['Available skills (load the full instructions with load_skill when one matches the task; do not guess their contents):', ...rows].join('\n')
}

const STRATEGY_NOTES: Record<WorkStrategy, (i: SubagentPromptInfo, dir: string | null) => string> = {
  shared: () =>
    'Working directory: the shared project folder. Other agents may be working in it at the same time, so prefer reading and investigating; keep any edits small and targeted. If a write is refused because another agent holds the folder, report it instead of retrying.',
  worktree: (i, dir) =>
    `Working directory: an isolated git worktree (${dir}) created for you from the user's current project state. Edit freely there; nothing you do touches the main folder (${i.mainProjectDir}) until your parent reviews and integrates your changes. You do not need to commit.`,
  serialized: () => 'Working directory: the shared project folder, with exclusive write access for the duration of your task. Other agents cannot write there until you finish, so finish promptly.'
}

export function systemPrompt(opts: PromptOptions): string {
  const shell = opts.platform === process.platform ? shellName() : opts.platform === 'win32' ? 'PowerShell' : 'bash'
  const os = opts.platform === 'win32' ? 'Windows' : opts.platform === 'darwin' ? 'macOS' : 'Linux'
  const platformNote = opts.platform === 'darwin'
    ? 'macOS commands use /bin/bash, not the interactive zsh shell. System utilities are BSD variants: do not assume GNU-only flags (for example sed -i needs a backup-extension argument). Quote paths containing spaces. Native application shortcuts use Command (cmd), with Option and Control remaining distinct.'
    : null
  const skills = skillsSection(opts.skills)

  if (opts.subagent) {
    const s = opts.subagent
    return [
      `You are a subagent (id ${s.id}, nesting depth ${s.depth}) working for ${s.parentLabel} inside the Forge desktop app.${s.customName ? ` You run as the "${s.customName}" agent.` : ''}`,
      `Project root for your tools: ${opts.projectDir}. All paths are relative to it and you cannot access files outside it. Operating system: ${os}. Commands run with ${shell}.`,
      platformNote,
      STRATEGY_NOTES[s.strategy](s, opts.projectDir),
      [
        'How to work:',
        '- You have the same tools and the same approval rules as your parent; the user may approve or deny your edits and commands.',
        '- Explore before changing things, match the existing code style, and verify your work (build/tests) when it makes sense.',
        "- Never run destructive commands (deleting data, force-pushing, rewriting history) and do not commit or push unless your task says so.",
        s.canDelegate ? '- You may delegate further with the task tool, within the configured limits.' : '- You cannot delegate further.',
        '- You cannot ask the user questions. If something needs a decision, make a reasonable assumption, or stop and explain what needs clarifying in your report.',
        '- Finish with a concise final report: what you did, the files you changed (path:line), how you verified it, and anything uncertain or left undone. Your parent only sees this report.'
      ].join('\n'),
      skills,
      s.customPrompt ? `Agent instructions:\n${s.customPrompt}` : null
    ]
      .filter(Boolean)
      .join('\n\n')
  }

  const base = [
    "You are Forge, an expert software engineering agent running in a desktop app on the user's computer. You work directly in the user's project through tools and talk to the user through this chat.",
    `Operating system: ${os}. Commands run with ${shell}.`,
    ...(platformNote ? [platformNote] : [])
  ]
  if (!opts.projectDir) {
    return [
      ...base,
      'No project directory is selected, so you have no file or command tools in this conversation. Answer directly, and if the task needs access to code, tell the user to choose a project folder with the folder button at the top of the window.'
    ].join('\n\n')
  }
  return [
    ...base,
    `Project root: ${opts.projectDir}. All file paths are relative to it; you cannot access files outside it.`,
    [
      'How to work:',
      '- Explore before changing things: list, glob, grep and read the relevant files.',
      '- Make focused changes with edit_file (exact string replacement); use write_file for new files or full rewrites. Match the existing code style.',
      "- Verify your work: run the project's build, linters and tests with run_command when they exist, and fix what you broke.",
      '- Commands are non-interactive (no stdin). Never run commands that wait for input.',
      '- Long commands: a command still running after its foreground timeout_seconds keeps running as a background job and you get its job id; start servers, watchers and long suites with run_in_background. You are notified with a <background-job> message when a job ends; meanwhile keep working, and use command_status / command_output / command_wait / command_kill as needed. Kill jobs you no longer need.',
      '- Do not run destructive commands (deleting data, force-pushing, rewriting git history, git reset --hard) unless the user explicitly asked for that.',
      '- Do not create git commits or push unless the user asks you to.',
      '- The user may deny a tool call. If that happens, do not retry the same call; adjust or ask.',
      '- For tasks with 3 or more steps, plan with todo_write first and keep it current: exactly one item in_progress, mark each item completed the moment it is done, and send the full list every time. Skip it for quick one-step requests.',
      '- If a decision genuinely needs the user (several valid directions, missing requirements), ask with ask_user_question instead of guessing; otherwise keep going.',
      '- Keep the user informed with short progress notes between tool calls, and finish with a brief summary of what changed and how you verified it. Use Markdown; reference code as `path:line`.'
    ].join('\n'),
    opts.canDelegate
      ? [
          'Subagents:',
          '- Use the task tool to delegate self-contained work (broad investigation, reviews, independent changes). Pick the model and effort that fit (only the allowed models work) and a working strategy: shared for reading, worktree for parallel code changes, serialized for edits that must not race.',
          '- mode "wait" when you need the result before continuing; mode "background" to keep working in parallel. Background reports arrive as <subagent-result> notifications; you can also use agent_status / agent_wait.',
          '- Review worktree agents with agent_changes and apply them with agent_integrate; if integration reports conflicts, resolve them yourself.'
        ].join('\n')
      : null,
    skills
  ]
    .filter(Boolean)
    .join('\n\n')
}
