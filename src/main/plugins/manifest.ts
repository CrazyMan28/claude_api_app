import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { HookSummary } from '@shared/types'
import { safeJoin, safeRelative } from './tar'

// ---------------------------------------------------------------- frontmatter

/** Minimal YAML frontmatter: scalars, quoted strings, inline [a, b] lists, "- item" lists and | / > blocks. */
export function parseFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const src = text.replace(/^\uFEFF/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(src)
  if (!m) return { data: {}, body: src }
  const lines = m[1]!.split(/\r?\n/)
  const data: Record<string, unknown> = {}
  const unquote = (v: string): string => {
    const t = v.trim()
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1).replace(/\\"/g, '"')
    return t
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1]!
    const rest = kv[2]!.trim()
    if (rest === '|' || rest === '>' || rest === '|-' || rest === '>-') {
      const block: string[] = []
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]!) || lines[i + 1] === '')) block.push(lines[++i]!.trim())
      data[key] = rest.startsWith('|') ? block.join('\n').trim() : block.join(' ').replace(/\s+/g, ' ').trim()
    } else if (rest === '') {
      const items: string[] = []
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1]!)) items.push(unquote(lines[++i]!.replace(/^\s*-\s+/, '')))
      data[key] = items.length ? items : ''
    } else if (rest.startsWith('[') && rest.endsWith(']')) {
      data[key] = rest
        .slice(1, -1)
        .split(',')
        .map((x) => unquote(x))
        .filter(Boolean)
    } else {
      data[key] = unquote(rest)
    }
  }
  return { data, body: src.slice(m[0].length) }
}

const s = (v: unknown, max = 2000): string => (typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, max) : '')

// ---------------------------------------------------------------- manifests

const author = z.union([z.string(), z.object({ name: z.string().optional() }).passthrough()]).optional()

const pluginSource = z.union([
  z.string().min(1).max(500),
  z.object({ source: z.literal('github'), repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/), ref: z.string().max(200).optional(), path: z.string().max(500).optional() }).passthrough(),
  z.object({ source: z.string() }).passthrough()
])

const pathOrPaths = z.union([z.string(), z.array(z.string())]).optional()

export const MarketplaceSchema = z
  .object({
    name: z.string().min(1).max(100),
    owner: z.object({ name: z.string().optional(), email: z.string().optional(), url: z.string().optional() }).passthrough().optional(),
    metadata: z.object({ description: z.string().optional(), version: z.string().optional(), pluginRoot: z.string().optional() }).passthrough().optional(),
    description: z.string().optional(),
    plugins: z
      .array(
        z
          .object({
            name: z.string().min(1).max(100),
            source: pluginSource,
            description: z.string().optional(),
            version: z.string().optional(),
            author,
            homepage: z.string().optional(),
            strict: z.boolean().optional(),
            commands: pathOrPaths,
            agents: pathOrPaths,
            hooks: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
            mcpServers: z.union([z.string(), z.record(z.string(), z.unknown())]).optional()
          })
          .passthrough()
      )
      .max(500)
  })
  .passthrough()

export type Marketplace = z.infer<typeof MarketplaceSchema>
export type MarketplacePlugin = Marketplace['plugins'][number]

export const PluginJsonSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    version: z.string().max(50).optional(),
    description: z.string().max(5000).optional(),
    author,
    commands: pathOrPaths,
    agents: pathOrPaths,
    skills: pathOrPaths,
    hooks: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
    mcpServers: z.union([z.string(), z.record(z.string(), z.unknown())]).optional()
  })
  .passthrough()

export type PluginJson = z.infer<typeof PluginJsonSchema>

export const PLUGIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

export function authorName(a: unknown): string | null {
  if (typeof a === 'string') return a.slice(0, 100)
  if (a && typeof a === 'object' && typeof (a as { name?: unknown }).name === 'string') return String((a as { name: string }).name).slice(0, 100)
  return null
}

/** Resolve an in-repo plugin source ("./plugins/x") to safe relative segments. */
export function relativeSource(src: string, pluginRoot?: string): string | null {
  const joined = pluginRoot && !src.startsWith('./') && !src.startsWith('../') ? `${pluginRoot}/${src}` : src
  const parts = safeRelative(joined)
  return parts ? parts.join('/') : null
}

async function readText(path: string, max = 512 * 1024): Promise<string | null> {
  try {
    const st = await fs.stat(path)
    if (!st.isFile() || st.size > max) return null
    return await fs.readFile(path, 'utf8')
  } catch {
    return null
  }
}

async function readJsonFile(path: string): Promise<unknown> {
  const t = await readText(path)
  if (t === null) return null
  try {
    return JSON.parse(t)
  } catch {
    throw new Error(`Invalid JSON in ${path.split(/[\\/]/).slice(-2).join('/')}`)
  }
}

export async function readMarketplace(root: string): Promise<Marketplace> {
  const raw = await readJsonFile(join(root, '.claude-plugin', 'marketplace.json'))
  if (!raw) throw new Error('No .claude-plugin/marketplace.json found in that repository.')
  const parsed = MarketplaceSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`marketplace.json is not valid: ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
  return parsed.data
}

// ---------------------------------------------------------------- components

export interface SkillDef {
  name: string
  description: string
  /** absolute path of the skill folder */
  dir: string
}

export interface CommandDef {
  name: string
  description: string | null
  argumentHint: string | null
  body: string
}

export interface AgentDef {
  name: string
  description: string
  tools: string[] | null
  model: string | null
  prompt: string
}

export interface HookDef extends HookSummary {
  /** the raw command (before ${CLAUDE_PLUGIN_ROOT} substitution) */
  rawCommand: string
}

export interface McpDecl {
  name: string
  transport: 'http' | 'sse' | 'stdio'
  url?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  headerNames: string[]
  unsupported?: string
}

export interface PluginComponents {
  manifest: PluginJson
  skills: SkillDef[]
  commands: CommandDef[]
  agents: AgentDef[]
  hooks: HookDef[]
  mcp: McpDecl[]
  unsupported: string[]
}

const SUPPORTED_HOOK_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop'])

async function listFiles(dir: string, ext: string, depth = 3): Promise<string[]> {
  const out: string[] = []
  const walk = async (rel: string, d: number): Promise<void> => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(join(dir, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory() && d > 0) await walk(r, d - 1)
      else if (e.isFile() && e.name.toLowerCase().endsWith(ext)) out.push(r)
    }
  }
  await walk('', depth)
  return out.sort()
}

const paths = (v: unknown): string[] => (typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])

export function parseHooksConfig(raw: unknown): { hooks: HookDef[]; unsupported: string[] } {
  const hooks: HookDef[] = []
  const unsupported: string[] = []
  const root = (raw && typeof raw === 'object' && 'hooks' in (raw as object) ? (raw as { hooks: unknown }).hooks : raw) as Record<string, unknown> | null
  if (!root || typeof root !== 'object') return { hooks, unsupported }
  for (const [event, groups] of Object.entries(root)) {
    if (!Array.isArray(groups)) continue
    for (const g of groups) {
      const group = g as { matcher?: unknown; hooks?: unknown }
      const matcher = typeof group.matcher === 'string' && group.matcher ? group.matcher.slice(0, 500) : null
      for (const h of Array.isArray(group.hooks) ? group.hooks : []) {
        const hook = h as Record<string, unknown>
        const cmd = s(hook.command, 4000)
        const supportedEvent = SUPPORTED_HOOK_EVENTS.has(event)
        const supportedType = hook.type === 'command'
        const cond = typeof hook.if === 'string' ? hook.if.slice(0, 500) : null
        const condOk = !cond || /^[A-Za-z]+\(.*\)$/.test(cond)
        let reason: string | null = null
        if (!supportedEvent) reason = `The ${event} event does not exist in Forge.`
        else if (!supportedType) reason = `Hook type "${String(hook.type)}" is not supported (only "command").`
        else if (!condOk) reason = `Unsupported condition "${cond}".`
        else if (!cmd) reason = 'Empty command.'
        hooks.push({
          event,
          matcher,
          command: cmd,
          rawCommand: cmd,
          condition: cond,
          async: hook.async === true,
          timeout: typeof hook.timeout === 'number' && hook.timeout > 0 ? Math.min(600, hook.timeout) : null,
          supported: !reason,
          reason
        })
        if (reason) unsupported.push(`Hook (${event}): ${reason}`)
      }
    }
  }
  return { hooks, unsupported }
}

export function parseMcpConfig(raw: unknown, pluginRoot: string): McpDecl[] {
  const root = (raw && typeof raw === 'object' && 'mcpServers' in (raw as object) ? (raw as { mcpServers: unknown }).mcpServers : raw) as Record<string, unknown> | null
  if (!root || typeof root !== 'object') return []
  const sub = (v: string): string => v.split('${CLAUDE_PLUGIN_ROOT}').join(pluginRoot)
  const out: McpDecl[] = []
  for (const [name, v] of Object.entries(root).slice(0, 50)) {
    const d = (v ?? {}) as Record<string, unknown>
    const type = typeof d.type === 'string' ? d.type : typeof d.command === 'string' ? 'stdio' : 'http'
    const headerNames = Object.keys((d.headers as Record<string, unknown>) ?? {}).filter((h) => /^[A-Za-z0-9-]{1,100}$/.test(h))
    if (type === 'stdio' && typeof d.command === 'string') {
      const env: Record<string, string> = {}
      for (const [k, val] of Object.entries((d.env as Record<string, unknown>) ?? {})) if (typeof val === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) env[k] = sub(val)
      out.push({ name, transport: 'stdio', command: sub(d.command), args: paths(d.args).map(sub), env, headerNames: [] })
    } else if ((type === 'http' || type === 'sse' || type === 'streamable-http') && typeof d.url === 'string') {
      out.push({ name, transport: type === 'sse' ? 'sse' : 'http', url: d.url, headerNames })
    } else {
      out.push({ name, transport: 'http', headerNames, unsupported: `Unsupported MCP server declaration (type ${type}).` })
    }
  }
  return out
}

/** Discover everything a plugin folder provides. All paths stay inside the plugin folder. */
export async function readPluginComponents(dir: string, entry?: MarketplacePlugin): Promise<PluginComponents> {
  const unsupported: string[] = []
  const pj = await readJsonFile(join(dir, '.claude-plugin', 'plugin.json')).catch((e: Error) => {
    unsupported.push(e.message)
    return null
  })
  const parsed = PluginJsonSchema.safeParse(pj ?? {})
  const manifest: PluginJson = parsed.success ? parsed.data : {}
  // marketplace entries may declare components too (strict: false plugins)
  const merged = { ...manifest, ...(entry ? { commands: manifest.commands ?? entry.commands, agents: manifest.agents ?? entry.agents, hooks: manifest.hooks ?? entry.hooks, mcpServers: manifest.mcpServers ?? entry.mcpServers } : {}) }

  // skills: skills/<name>/SKILL.md (+ extra skill folders)
  const skills: SkillDef[] = []
  for (const base of ['skills', ...paths(merged.skills)]) {
    let root: string
    try {
      root = safeJoin(dir, base)
    } catch {
      unsupported.push(`Skipped unsafe skills path ${base}`)
      continue
    }
    for (const rel of await listFiles(root, 'skill.md', 2)) {
      if (!/(^|\/)SKILL\.md$/i.test(rel)) continue
      const text = await readText(join(root, rel), 256 * 1024)
      if (text === null) continue
      const { data } = parseFrontmatter(text)
      const folder = rel.split('/').slice(0, -1).join('/')
      const name = s(data.name, 100) || folder.split('/').pop() || 'skill'
      if (!skills.some((x) => x.name === name)) skills.push({ name, description: s(data.description, 1000) || '(no description)', dir: folder ? join(root, folder) : root })
    }
  }

  // commands: commands/**/*.md → "sub:name"
  const commands: CommandDef[] = []
  for (const base of ['commands', ...paths(merged.commands)]) {
    let root: string
    try {
      root = safeJoin(dir, base)
    } catch {
      unsupported.push(`Skipped unsafe commands path ${base}`)
      continue
    }
    const st = await fs.stat(root).catch(() => null)
    const files = st?.isFile() ? [''] : await listFiles(root, '.md', 2)
    for (const rel of files) {
      const file = rel ? join(root, rel) : root
      const text = await readText(file, 256 * 1024)
      if (text === null) continue
      const { data, body } = parseFrontmatter(text)
      const name = (rel || base.split('/').pop() || 'command').replace(/\.md$/i, '').split('/').join(':')
      if (!/^[A-Za-z0-9:._-]{1,100}$/.test(name) || commands.some((c) => c.name === name)) continue
      if (/!`[^`]+`/.test(body)) unsupported.push(`Command /${name}: inline shell (!\`…\`) is shown to Claude as text, not executed.`)
      commands.push({ name, description: s(data.description, 500) || null, argumentHint: s(data['argument-hint'], 200) || null, body: body.slice(0, 100_000) })
    }
  }

  // agents: agents/*.md
  const agents: AgentDef[] = []
  for (const base of ['agents', ...paths(merged.agents)]) {
    let root: string
    try {
      root = safeJoin(dir, base)
    } catch {
      unsupported.push(`Skipped unsafe agents path ${base}`)
      continue
    }
    const st = await fs.stat(root).catch(() => null)
    const files = st?.isFile() ? [''] : await listFiles(root, '.md', 1)
    for (const rel of files) {
      const text = await readText(rel ? join(root, rel) : root, 256 * 1024)
      if (text === null) continue
      const { data, body } = parseFrontmatter(text)
      const name = s(data.name, 100) || (rel || base).split('/').pop()!.replace(/\.md$/i, '')
      if (agents.some((a) => a.name === name)) continue
      const tools = Array.isArray(data.tools) ? data.tools.map(String) : typeof data.tools === 'string' && data.tools.trim() ? data.tools.split(',').map((t) => t.trim()).filter(Boolean) : null
      agents.push({ name, description: s(data.description, 1000) || '(no description)', tools, model: s(data.model, 100) || null, prompt: body.slice(0, 50_000) })
    }
  }

  // hooks
  let hooks: HookDef[] = []
  const hookSource = typeof merged.hooks === 'object' && merged.hooks ? merged.hooks : await readJsonFile(safeJoin(dir, typeof merged.hooks === 'string' ? merged.hooks : 'hooks/hooks.json')).catch((e: Error) => {
    unsupported.push(e.message)
    return null
  })
  if (hookSource) {
    const r = parseHooksConfig(hookSource)
    hooks = r.hooks
    unsupported.push(...r.unsupported)
  }

  // MCP servers
  const mcpSource = typeof merged.mcpServers === 'object' && merged.mcpServers ? merged.mcpServers : await readJsonFile(safeJoin(dir, typeof merged.mcpServers === 'string' ? merged.mcpServers : '.mcp.json')).catch(() => null)
  const mcp = mcpSource ? parseMcpConfig(mcpSource, dir) : []
  for (const m of mcp) if (m.unsupported) unsupported.push(`MCP server ${m.name}: ${m.unsupported}`)

  return { manifest, skills, commands, agents, hooks, mcp: mcp.filter((m) => !m.unsupported), unsupported }
}
