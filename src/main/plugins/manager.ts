import { promises as fs } from 'node:fs'
import { join, isAbsolute, relative, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import type { ApiBlock, InstalledPluginView, MarketplacePluginEntry, MarketplaceView, SkillInfo, SlashCommandInfo } from '@shared/types'
import type { SettingsStore } from '../store/settings'
import type { McpStore } from '../mcp/store'
import { readJson, writeFileAtomic } from '../store/fsutil'
import type { CustomAgentDef, PluginRuntime } from '../agent/runtime'
import type { SkillToolApi, ToolOutput } from '../agent/tools'
import { truncateMiddle } from '../agent/exec'
import { copyTreeSafe, extractTarGz, safeJoin } from './tar'
import { PLUGIN_NAME, authorName, parseFrontmatter, readMarketplace, readPluginComponents, relativeSource, type Marketplace, type MarketplacePlugin, type PluginComponents } from './manifest'
import { PluginHookRunner, type ActiveHook } from './hooks'

type Source = { type: 'github'; owner: string; repo: string; ref: string | null } | { type: 'local'; path: string }

interface MarketplaceRecord {
  id: string
  name: string
  source: Source
  trusted: boolean
  lastFetched: number | null
  error: string | null
}

interface InstalledRecord {
  id: string
  name: string
  marketplaceId: string
  marketplaceName: string
  version: string | null
  description: string | null
  contentHash: string
  enabled: boolean
  scope: 'user' | 'project'
  projects: string[]
  installedAt: number
  updatedAt: number
  /** hooks may run only while this equals contentHash */
  hooksApprovedHash: string | null
}

interface StateFile {
  version: 1
  marketplaces: MarketplaceRecord[]
  installed: InstalledRecord[]
}

export interface PluginManagerOptions {
  settings: SettingsStore
  mcpStore: McpStore
  fetch?: typeof fetch
  /** https://codeload.github.com (tests point this at a local server) */
  codeloadBase?: string
  onChange?(): void
}

const MAX_DOWNLOAD = 80 * 1024 * 1024

export function parseSource(raw: string): Source {
  const t = raw.trim()
  const gh = /^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([\w./-]+))?\/?(?:@([\w./-]+))?$/.exec(t)
  if (gh && !isAbsolute(t)) return { type: 'github', owner: gh[1]!, repo: gh[2]!, ref: gh[4] ?? gh[3] ?? null }
  if (isAbsolute(t)) return { type: 'local', path: resolve(t) }
  throw new Error('Enter a GitHub repository (owner/repo, owner/repo@ref or its github.com URL) or an absolute path to a local folder.')
}

function sourceLabel(s: Source): string {
  return s.type === 'github' ? `${s.owner}/${s.repo}${s.ref ? `@${s.ref}` : ''}` : s.path
}

async function hashTree(dir: string): Promise<string> {
  const h = createHash('sha256')
  const walk = async (rel: string): Promise<void> => {
    const entries = (await fs.readdir(join(dir, rel), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) await walk(r)
      else if (e.isFile()) {
        h.update(r).update('\0').update(await fs.readFile(join(dir, r))).update('\0')
      }
    }
  }
  await walk('')
  return h.digest('hex')
}

/**
 * Claude Code-compatible plugin marketplaces. Marketplace content is untrusted until the user
 * trusts the source and installs a plugin; installed hooks never run until approved for the
 * exact installed content; plugin MCP servers are registered disabled.
 */
export class PluginManager implements PluginRuntime {
  private state: StateFile = { version: 1, marketplaces: [], installed: [] }
  private manifests = new Map<string, Marketplace>()
  private components = new Map<string, PluginComponents>()
  private projectCache = new Map<string, { at: number; comps: PluginComponents }>()
  private readonly root: string
  readonly hooks: PluginHookRunner

  constructor(
    dataDir: string,
    private readonly opts: PluginManagerOptions
  ) {
    this.root = join(dataDir, 'plugins')
    this.hooks = new PluginHookRunner((dir) => this.activeHooks(dir), () => opts.settings.get().approvalMode)
  }

  private get statePath(): string {
    return join(this.root, 'state.json')
  }

  private mpDir(id: string): string {
    return join(this.root, 'marketplaces', id)
  }

  private pluginDir(r: { marketplaceName: string; name: string }): string {
    return safeJoin(join(this.root, 'installed'), `${r.marketplaceName}/${r.name}`)
  }

  async load(): Promise<void> {
    const s = await readJson<StateFile>(this.statePath).catch(() => null)
    this.state = s && Array.isArray(s.marketplaces) ? { version: 1, marketplaces: s.marketplaces, installed: s.installed ?? [] } : { version: 1, marketplaces: [], installed: [] }
    for (const m of this.state.marketplaces) {
      try {
        this.manifests.set(m.id, await readMarketplace(this.mpDir(m.id)))
      } catch (e) {
        m.error = (e as Error).message
      }
    }
    for (const p of this.state.installed) {
      try {
        this.components.set(p.id, await readPluginComponents(this.pluginDir(p)))
      } catch {
        p.enabled = false
      }
    }
  }

  private async save(): Promise<void> {
    await writeFileAtomic(this.statePath, JSON.stringify(this.state, null, 2))
    this.opts.onChange?.()
  }

  // ------------------------------------------------------------ fetching

  private async download(owner: string, repo: string, ref: string | null, dest: string): Promise<void> {
    const base = this.opts.codeloadBase ?? process.env.FORGE_CODELOAD_BASE ?? 'https://codeload.github.com'
    const url = `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tar.gz/${ref ? ref.split('/').map(encodeURIComponent).join('/') : 'HEAD'}`
    const r = await (this.opts.fetch ?? fetch)(url, { redirect: 'follow' })
    if (r.status === 404) throw new Error(`GitHub repository ${owner}/${repo}${ref ? `@${ref}` : ''} was not found (or is private).`)
    if (!r.ok) throw new Error(`Downloading ${owner}/${repo} failed (HTTP ${r.status}).`)
    const len = Number(r.headers.get('content-length') ?? 0)
    if (len > MAX_DOWNLOAD) throw new Error('The repository archive is too large.')
    const buf = Buffer.from(await r.arrayBuffer())
    if (buf.length > MAX_DOWNLOAD) throw new Error('The repository archive is too large.')
    await extractTarGz(buf, dest, { stripComponents: 1 })
  }

  /** Fetch a source into a fresh folder, then swap it into place. */
  private async snapshot(source: Source, dest: string): Promise<void> {
    const tmp = `${dest}.${randomUUID()}.tmp`
    try {
      if (source.type === 'github') await this.download(source.owner, source.repo, source.ref, tmp)
      else await copyTreeSafe(source.path, tmp)
      await fs.rm(dest, { recursive: true, force: true })
      await fs.rename(tmp, dest)
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
      throw e
    }
  }

  // ------------------------------------------------------------ marketplaces

  private entryView(m: MarketplaceRecord, p: MarketplacePlugin): MarketplacePluginEntry {
    const installed = this.state.installed.find((i) => i.marketplaceId === m.id && i.name === p.name)
    let reason: string | null = null
    if (!PLUGIN_NAME.test(p.name)) reason = 'Invalid plugin name.'
    else if (typeof p.source === 'string') {
      if (!relativeSource(p.source, (this.manifests.get(m.id)?.metadata?.pluginRoot as string | undefined) ?? undefined)) reason = 'The plugin path points outside the marketplace.'
    } else if ((p.source as { source: string }).source !== 'github') {
      reason = `Source type "${(p.source as { source: string }).source}" is not supported (in-repo paths and GitHub repositories are).`
    }
    return {
      name: p.name,
      description: p.description ?? null,
      version: p.version ?? null,
      author: authorName(p.author),
      sourceSupported: !reason,
      unsupportedReason: reason,
      installedId: installed?.id ?? null,
      installedVersion: installed?.version ?? null,
      updateAvailable: !!installed && !!p.version && !!installed.version && p.version !== installed.version
    }
  }

  private view(m: MarketplaceRecord): MarketplaceView {
    const man = this.manifests.get(m.id)
    return {
      id: m.id,
      name: m.name,
      source: sourceLabel(m.source),
      sourceType: m.source.type,
      trusted: m.trusted,
      description: man?.metadata?.description ?? man?.description ?? null,
      owner: man?.owner?.name ?? null,
      plugins: (man?.plugins ?? []).map((p) => this.entryView(m, p)),
      lastFetched: m.lastFetched,
      error: m.error
    }
  }

  marketplaces(): MarketplaceView[] {
    return this.state.marketplaces.map((m) => this.view(m))
  }

  async addMarketplace(raw: string): Promise<MarketplaceView> {
    const source = parseSource(raw)
    if (this.state.marketplaces.some((m) => sourceLabel(m.source).toLowerCase() === sourceLabel(source).toLowerCase())) throw new Error('That marketplace is already added.')
    if (source.type === 'local') {
      const st = await fs.stat(source.path).catch(() => null)
      if (!st?.isDirectory()) throw new Error('That folder does not exist.')
    }
    const id = randomUUID()
    await this.snapshot(source, this.mpDir(id))
    let manifest: Marketplace
    try {
      manifest = await readMarketplace(this.mpDir(id))
    } catch (e) {
      await fs.rm(this.mpDir(id), { recursive: true, force: true })
      throw e
    }
    if (this.state.marketplaces.some((m) => m.name === manifest.name)) {
      await fs.rm(this.mpDir(id), { recursive: true, force: true })
      throw new Error(`A marketplace named "${manifest.name}" is already added.`)
    }
    const rec: MarketplaceRecord = { id, name: manifest.name.replace(/[^A-Za-z0-9._-]/g, '-'), source, trusted: false, lastFetched: Date.now(), error: null }
    this.manifests.set(id, manifest)
    this.state.marketplaces.push(rec)
    await this.save()
    return this.view(rec)
  }

  async refreshMarketplace(id: string): Promise<MarketplaceView> {
    const m = this.state.marketplaces.find((x) => x.id === id)
    if (!m) throw new Error('Marketplace not found.')
    try {
      await this.snapshot(m.source, this.mpDir(id))
      this.manifests.set(id, await readMarketplace(this.mpDir(id)))
      m.error = null
      m.lastFetched = Date.now()
    } catch (e) {
      m.error = (e as Error).message
    }
    await this.save()
    return this.view(m)
  }

  async removeMarketplace(id: string): Promise<void> {
    if (this.state.installed.some((p) => p.marketplaceId === id)) throw new Error('Uninstall the plugins from this marketplace first.')
    this.state.marketplaces = this.state.marketplaces.filter((m) => m.id !== id)
    this.manifests.delete(id)
    await fs.rm(this.mpDir(id), { recursive: true, force: true })
    await this.save()
  }

  async trustMarketplace(id: string, trusted: boolean): Promise<MarketplaceView> {
    const m = this.state.marketplaces.find((x) => x.id === id)
    if (!m) throw new Error('Marketplace not found.')
    m.trusted = trusted
    await this.save()
    return this.view(m)
  }

  // ------------------------------------------------------------ install

  private async materialize(m: MarketplaceRecord, entry: MarketplacePlugin, dest: string): Promise<void> {
    const tmp = `${dest}.${randomUUID()}.tmp`
    try {
      if (typeof entry.source === 'string') {
        const rel = relativeSource(entry.source, (this.manifests.get(m.id)?.metadata?.pluginRoot as string | undefined) ?? undefined)
        if (!rel) throw new Error('The plugin path points outside the marketplace.')
        const src = safeJoin(this.mpDir(m.id), rel)
        if (!(await fs.stat(src).catch(() => null))?.isDirectory()) throw new Error(`The plugin folder ${rel} does not exist in the marketplace.`)
        await copyTreeSafe(src, tmp)
      } else if ((entry.source as { source: string }).source === 'github') {
        const g = entry.source as { repo: string; ref?: string; path?: string }
        const [owner, repo] = g.repo.split('/')
        const repoTmp = `${tmp}.repo`
        try {
          await this.download(owner!, repo!, g.ref ?? null, repoTmp)
          const src = g.path ? safeJoin(repoTmp, g.path) : repoTmp
          await copyTreeSafe(src, tmp)
        } finally {
          await fs.rm(repoTmp, { recursive: true, force: true })
        }
      } else {
        throw new Error('This plugin source type is not supported.')
      }
      await fs.mkdir(join(dest, '..'), { recursive: true })
      await fs.rm(dest, { recursive: true, force: true })
      await fs.rename(tmp, dest)
    } catch (e) {
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined)
      throw e
    }
  }

  private async syncMcp(p: InstalledRecord, comps: PluginComponents): Promise<void> {
    for (const d of comps.mcp) {
      await this.opts.mcpStore.upsertPluginServer(p.id, { name: `${p.name}: ${d.name}`.slice(0, 60), transport: d.transport, url: d.url, command: d.command, args: d.args, env: d.env, headerNames: d.headerNames, contentHash: p.contentHash })
    }
    await this.opts.mcpStore.removePluginServers(p.id, comps.mcp.map((d) => `${p.name}: ${d.name}`.slice(0, 60)))
  }

  async install(marketplaceId: string, name: string): Promise<InstalledPluginView> {
    const m = this.state.marketplaces.find((x) => x.id === marketplaceId)
    if (!m) throw new Error('Marketplace not found.')
    if (!m.trusted) throw new Error('Mark this marketplace as trusted before installing from it.')
    const entry = this.manifests.get(m.id)?.plugins.find((p) => p.name === name)
    if (!entry) throw new Error('Plugin not found in this marketplace.')
    const ev = this.entryView(m, entry)
    if (!ev.sourceSupported) throw new Error(ev.unsupportedReason ?? 'Unsupported plugin.')
    const id = `${entry.name}@${m.name}`
    const existing = this.state.installed.find((p) => p.id === id)
    const rec: InstalledRecord = existing ?? {
      id,
      name: entry.name,
      marketplaceId: m.id,
      marketplaceName: m.name,
      version: null,
      description: null,
      contentHash: '',
      enabled: true,
      scope: 'user',
      projects: [],
      installedAt: Date.now(),
      updatedAt: Date.now(),
      hooksApprovedHash: null
    }
    const dir = this.pluginDir(rec)
    await this.materialize(m, entry, dir)
    const comps = await readPluginComponents(dir, entry)
    const hash = await hashTree(dir)
    rec.version = comps.manifest.version ?? entry.version ?? null
    rec.description = comps.manifest.description ?? entry.description ?? null
    // changed content: hooks need approval again
    if (rec.hooksApprovedHash !== hash) rec.hooksApprovedHash = null
    rec.contentHash = hash
    rec.updatedAt = Date.now()
    this.components.set(id, comps)
    if (!existing) this.state.installed.push(rec)
    await this.syncMcp(rec, comps)
    await this.save()
    return this.installedView(rec)
  }

  async update(id: string): Promise<InstalledPluginView> {
    const p = this.state.installed.find((x) => x.id === id)
    if (!p) throw new Error('Plugin not installed.')
    await this.refreshMarketplace(p.marketplaceId)
    return this.install(p.marketplaceId, p.name)
  }

  async uninstall(id: string): Promise<void> {
    const p = this.state.installed.find((x) => x.id === id)
    if (!p) throw new Error('Plugin not installed.')
    this.state.installed = this.state.installed.filter((x) => x.id !== id)
    this.components.delete(id)
    await this.opts.mcpStore.removePluginServers(id)
    await fs.rm(this.pluginDir(p), { recursive: true, force: true })
    await this.save()
  }

  async setEnabled(id: string, enabled: boolean): Promise<InstalledPluginView> {
    const p = this.state.installed.find((x) => x.id === id)
    if (!p) throw new Error('Plugin not installed.')
    p.enabled = enabled
    await this.save()
    return this.installedView(p)
  }

  async setScope(id: string, scope: 'user' | 'project', projects: string[]): Promise<InstalledPluginView> {
    const p = this.state.installed.find((x) => x.id === id)
    if (!p) throw new Error('Plugin not installed.')
    p.scope = scope
    p.projects = scope === 'project' ? [...new Set(projects.filter((d) => isAbsolute(d)))].slice(0, 100) : []
    await this.save()
    return this.installedView(p)
  }

  async approveHooks(id: string, approved: boolean): Promise<InstalledPluginView> {
    const p = this.state.installed.find((x) => x.id === id)
    if (!p) throw new Error('Plugin not installed.')
    p.hooksApprovedHash = approved ? p.contentHash : null
    await this.save()
    return this.installedView(p)
  }

  private installedView(p: InstalledRecord): InstalledPluginView {
    const c = this.components.get(p.id)
    return {
      id: p.id,
      name: p.name,
      marketplaceId: p.marketplaceId,
      marketplaceName: p.marketplaceName,
      version: p.version,
      description: p.description,
      enabled: p.enabled,
      scope: p.scope,
      projects: p.projects,
      installedAt: p.installedAt,
      updatedAt: p.updatedAt,
      components: {
        skills: (c?.skills ?? []).map((x) => ({ name: x.name, description: x.description })),
        commands: (c?.commands ?? []).map((x) => ({ name: `${p.name}:${x.name}`, description: x.description ?? '' })),
        agents: (c?.agents ?? []).map((x) => ({ name: `${p.name}:${x.name}`, description: x.description, model: x.model })),
        hooks: (c?.hooks ?? []).map(({ rawCommand: _r, ...h }) => h),
        mcpServers: (c?.mcp ?? []).map((x) => x.name)
      },
      hooksApproved: !!p.hooksApprovedHash && p.hooksApprovedHash === p.contentHash,
      unsupported: c?.unsupported ?? []
    }
  }

  installed(): InstalledPluginView[] {
    return this.state.installed.map((p) => this.installedView(p))
  }

  // ------------------------------------------------------------ runtime

  private applies(p: InstalledRecord, projectDir: string | null): boolean {
    if (!p.enabled) return false
    if (p.scope === 'user') return true
    return !!projectDir && p.projects.some((d) => resolve(d) === resolve(projectDir))
  }

  /** <project>/.claude/{skills,commands,agents} (cached briefly; the project's own instructions). */
  private projectComponents(projectDir: string | null): PluginComponents | null {
    if (!projectDir || !this.opts.settings.get().loadProjectClaudeDir) return null
    const hit = this.projectCache.get(projectDir)
    if (hit && Date.now() - hit.at < 10_000) return hit.comps
    // refresh in the background; serve the stale copy (or nothing) meanwhile
    void readPluginComponents(join(projectDir, '.claude'))
      .then((comps) => {
        // project folders never run hooks or register MCP servers from here
        this.projectCache.set(projectDir, { at: Date.now(), comps: { ...comps, hooks: [], mcp: [] } })
      })
      .catch(() => undefined)
    return hit?.comps ?? null
  }

  /** Load project components synchronously-ish before a run (await once). */
  async warmProject(projectDir: string | null): Promise<void> {
    if (!projectDir || !this.opts.settings.get().loadProjectClaudeDir) return
    const comps = await readPluginComponents(join(projectDir, '.claude')).catch(() => null)
    if (comps) this.projectCache.set(projectDir, { at: Date.now(), comps: { ...comps, hooks: [], mcp: [] } })
  }

  private allSkills(projectDir: string | null): (SkillInfo & { dir: string })[] {
    const out: (SkillInfo & { dir: string })[] = []
    for (const p of this.state.installed) {
      if (!this.applies(p, projectDir)) continue
      for (const s of this.components.get(p.id)?.skills ?? []) out.push({ name: `${p.name}:${s.name}`, description: s.description, source: p.id, dir: s.dir })
    }
    for (const s of this.projectComponents(projectDir)?.skills ?? []) out.push({ name: s.name, description: s.description, source: 'project', dir: s.dir })
    return out
  }

  skills(projectDir: string | null): SkillInfo[] {
    return this.allSkills(projectDir).map(({ dir: _d, ...s }) => s)
  }

  private findSkill(projectDir: string | null, name: string): (SkillInfo & { dir: string }) | undefined {
    const all = this.allSkills(projectDir)
    const n = name.trim()
    return all.find((s) => s.name === n) ?? all.find((s) => s.name.split(':').pop() === n)
  }

  /**
   * Symlinks are followed by the OS, so a lexical check is not enough: the real path of what is
   * read must stay inside the skill's folder, and a project skill's folder inside the project
   * (a repo could otherwise ship `.claude/skills/x/leak -> ~/.ssh/id_rsa`).
   */
  private async skillPathOk(s: { dir: string; source: string }, projectDir: string | null, target: string): Promise<boolean> {
    const inside = async (root: string, p: string): Promise<boolean> => {
      try {
        const [r, t] = await Promise.all([fs.realpath(root), fs.realpath(p)])
        const rel = relative(r, t)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      } catch {
        return false
      }
    }
    if (s.source === 'project' && (!projectDir || !(await inside(projectDir, s.dir)))) return false
    return inside(s.dir, target)
  }

  skillApi(projectDir: string | null): SkillToolApi {
    return {
      load: async (name): Promise<ToolOutput> => {
        const s = this.findSkill(projectDir, name)
        if (!s) return { content: `No skill named "${name}". Available: ${this.allSkills(projectDir).map((x) => x.name).join(', ') || 'none'}.`, isError: true }
        const mdPath = (await fs.stat(join(s.dir, 'SKILL.md')).then(() => true, () => false)) ? join(s.dir, 'SKILL.md') : join(s.dir, 'skill.md')
        if (!(await this.skillPathOk(s, projectDir, mdPath))) return { content: `The skill ${s.name} points outside its folder and was not loaded.`, isError: true }
        const text = await fs.readFile(mdPath, 'utf8')
        const files: string[] = []
        const walk = async (rel: string, depth: number): Promise<void> => {
          for (const e of await fs.readdir(join(s.dir, rel), { withFileTypes: true }).catch(() => [])) {
            const r = rel ? `${rel}/${e.name}` : e.name
            if (e.isDirectory() && depth > 0) await walk(r, depth - 1)
            else if (e.isFile() && !/^skill\.md$/i.test(r)) files.push(r)
            if (files.length > 60) return
          }
        }
        await walk('', 3)
        const { body } = parseFrontmatter(text)
        return { content: `# Skill: ${s.name}\n${files.length ? `Supporting files (read with read_skill_file): ${files.join(', ')}\n` : ''}\n${truncateMiddle(body, 100_000)}` }
      },
      readFile: async (name, path): Promise<ToolOutput> => {
        const s = this.findSkill(projectDir, name)
        if (!s) return { content: `No skill named "${name}".`, isError: true }
        let abs: string
        try {
          abs = safeJoin(s.dir, path)
        } catch (e) {
          return { content: (e as Error).message, isError: true }
        }
        const st = await fs.stat(abs).catch(() => null)
        if (!st?.isFile()) return { content: `No file ${path} in skill ${s.name}.`, isError: true }
        if (!(await this.skillPathOk(s, projectDir, abs))) return { content: `${path} points outside the skill's folder.`, isError: true }
        if (st.size > 400_000) return { content: 'File too large to read.', isError: true }
        const buf = await fs.readFile(abs)
        if (buf.subarray(0, 8000).includes(0)) return { content: 'That file is binary.', isError: true }
        return { content: truncateMiddle(buf.toString('utf8'), 200_000) }
      }
    }
  }

  customAgents(projectDir: string | null): CustomAgentDef[] {
    const out: CustomAgentDef[] = []
    for (const p of this.state.installed) {
      if (!this.applies(p, projectDir)) continue
      for (const a of this.components.get(p.id)?.agents ?? []) out.push({ name: `${p.name}:${a.name}`, description: a.description, tools: a.tools, model: a.model, prompt: a.prompt, source: p.id })
    }
    for (const a of this.projectComponents(projectDir)?.agents ?? []) out.push({ name: a.name, description: a.description, tools: a.tools, model: a.model, prompt: a.prompt, source: 'project' })
    return out
  }

  private allCommands(projectDir: string | null): (SlashCommandInfo & { body: string })[] {
    const out: (SlashCommandInfo & { body: string })[] = []
    for (const p of this.state.installed) {
      if (!this.applies(p, projectDir)) continue
      for (const c of this.components.get(p.id)?.commands ?? []) out.push({ name: `${p.name}:${c.name}`, description: c.description, argumentHint: c.argumentHint, source: 'plugin', body: c.body })
    }
    for (const c of this.projectComponents(projectDir)?.commands ?? []) out.push({ name: c.name, description: c.description, argumentHint: c.argumentHint, source: 'project', body: c.body })
    return out
  }

  listCommands(projectDir: string | null): SlashCommandInfo[] {
    return this.allCommands(projectDir).map(({ body: _b, ...c }) => c)
  }

  async expandCommand(text: string, projectDir: string | null): Promise<{ blocks: ApiBlock[] } | null> {
    const m = /^\/([A-Za-z0-9:._-]+)(?:\s+([\s\S]*))?$/.exec(text.trim())
    if (!m) return null
    await this.warmProject(projectDir)
    const all = this.allCommands(projectDir)
    const name = m[1]!
    const cmd = all.find((c) => c.name === name) ?? (all.filter((c) => c.name.split(':').pop() === name).length === 1 ? all.find((c) => c.name.split(':').pop() === name) : undefined)
    if (!cmd) return null
    const args = (m[2] ?? '').trim()
    const positional = args.match(/"[^"]*"|'[^']*'|\S+/g)?.map((a) => a.replace(/^["']|["']$/g, '')) ?? []
    let body = cmd.body.split('$ARGUMENTS').join(args)
    body = body.replace(/\$([1-9])/g, (_s, d: string) => positional[Number(d) - 1] ?? '')
    if (!cmd.body.includes('$ARGUMENTS') && args && !/\$[1-9]/.test(cmd.body)) body += `\n\nARGUMENTS: ${args}`
    return {
      blocks: [
        { type: 'text', text: `<command-name>/${cmd.name}</command-name>\n<command-args>${args}</command-args>` },
        { type: 'text', text: body.trim() || `(the /${cmd.name} command has no instructions)` }
      ]
    }
  }

  activeHooks(projectDir: string | null): ActiveHook[] {
    const out: ActiveHook[] = []
    for (const p of this.state.installed) {
      if (!this.applies(p, projectDir) || !p.hooksApprovedHash || p.hooksApprovedHash !== p.contentHash) continue
      for (const h of this.components.get(p.id)?.hooks ?? []) out.push({ pluginId: p.id, pluginName: p.name, root: this.pluginDir(p), hook: h })
    }
    return out
  }
}
