import { defaultRoute } from '@shared/delegation'
import { join } from 'node:path'
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, modelProvider, modelEfforts, OPENAI_DEFAULT_MODEL, type Effort } from '@shared/models'
import type { ApprovalMode, JobSettings, PublicSettings, Settings, SubagentSettings } from '@shared/types'
import { readJson, writeFileAtomic } from './fsutil'
import { ProfileStore, type SecretCipher } from './profiles'

export type { SecretCipher } from './profiles'

export const DEFAULT_SUBAGENTS: SubagentSettings = {
  openai: { allowedModels: [OPENAI_DEFAULT_MODEL, 'gpt-6.2-astra'], defaultModel: OPENAI_DEFAULT_MODEL, defaultEffort: 'medium' },
  crossProvider: { anthropic: defaultRoute('anthropic'), openai: defaultRoute('openai') },
  allowedModels: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  allowedEfforts: [...EFFORTS],
  defaultModel: 'claude-sonnet-5-5',
  defaultEffort: 'medium',
  maxConcurrent: 3,
  maxDepth: 2,
  maxStepsPerSubagent: 60,
  limitPerSubagent: 0,
  limitSubagentsPerSession: 0,
  autoContinue: true
}

export const DEFAULT_JOBS: JobSettings = {
  defaultForegroundSeconds: 120,
  maxForegroundSeconds: 600,
  defaultMaxRuntimeSeconds: 1800,
  maxRuntimeCapSeconds: 4 * 3600,
  maxConcurrentJobs: 8,
  stopPolicy: 'kill',
  autoContinue: true
}

export const DEFAULT_SETTINGS: Settings = {
  defaultModel: DEFAULT_MODEL,
  defaultEffort: DEFAULT_EFFORT,
  approvalMode: 'ask',
  refusalFallback: true,
  subagents: DEFAULT_SUBAGENTS,
  jobs: DEFAULT_JOBS,
  maxStepsPerRun: 80,
  limitPerSession: 0,
  limitDaily: 0,
  limitMonthly: 0,
  lastProjectDir: null,
  loadProjectClaudeDir: true,
  remote: { enabled: false, port: 47821 },
  computerUse: { enabled: false, autoStart: true },
  panelWidth: 400
}

export const PANEL_MIN = 280
export const PANEL_MAX = 1400

const APPROVAL_MODES: ApprovalMode[] = ['ask', 'auto-edits', 'auto', 'read-only']
const MODEL_ID = /^[a-z0-9][a-z0-9.\-]{1,99}$/

const num = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined

function sanitizeSubagents(patch: unknown, base: SubagentSettings): SubagentSettings {
  const out: SubagentSettings = { ...base, allowedModels: [...base.allowedModels], allowedEfforts: [...base.allowedEfforts] }
  if (!patch || typeof patch !== 'object') return out
  const p = patch as Partial<SubagentSettings>
  if (Array.isArray(p.allowedModels)) {
    out.allowedModels = [...new Set(p.allowedModels.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m.trim())).map((m) => m.trim()))].slice(0, 30)
  }
  if (Array.isArray(p.allowedEfforts)) {
    const e = EFFORTS.filter((x) => (p.allowedEfforts as unknown[]).includes(x))
    if (e.length) out.allowedEfforts = e
  }
  if (typeof p.defaultModel === 'string' && MODEL_ID.test(p.defaultModel.trim())) out.defaultModel = p.defaultModel.trim()
  if (p.defaultEffort && EFFORTS.includes(p.defaultEffort)) out.defaultEffort = p.defaultEffort
  out.maxConcurrent = Math.round(num(p.maxConcurrent, 1, 16) ?? out.maxConcurrent)
  out.maxDepth = Math.round(num(p.maxDepth, 1, 5) ?? out.maxDepth)
  out.maxStepsPerSubagent = Math.round(num(p.maxStepsPerSubagent, 1, 1000) ?? out.maxStepsPerSubagent)
  out.limitPerSubagent = num(p.limitPerSubagent, 0, 1e6) ?? out.limitPerSubagent
  out.limitSubagentsPerSession = num(p.limitSubagentsPerSession, 0, 1e6) ?? out.limitSubagentsPerSession
  if (typeof p.autoContinue === 'boolean') out.autoContinue = p.autoContinue
  // The default must itself be allowed; an empty allowlist simply disables delegation.
  if (out.allowedModels.length && !out.allowedModels.includes(out.defaultModel)) out.defaultModel = out.allowedModels[0]!
  if (!out.allowedEfforts.includes(out.defaultEffort)) out.defaultEffort = out.allowedEfforts[0]!
  const cleanModels = (value: unknown, provider: 'anthropic' | 'openai', fallback: string[]): string[] =>
    Array.isArray(value) ? [...new Set(value.filter((m): m is string => typeof m === 'string' && MODEL_ID.test(m) && modelProvider(m) === provider))].slice(0, 30) : [...fallback]
  const own = { ...(base.openai ?? DEFAULT_SUBAGENTS.openai!), ...(p.openai ?? {}) }
  own.allowedModels = cleanModels(p.openai?.allowedModels, 'openai', base.openai?.allowedModels ?? [OPENAI_DEFAULT_MODEL])
  if (!own.allowedModels.includes(own.defaultModel)) own.defaultModel = own.allowedModels[0] ?? OPENAI_DEFAULT_MODEL
  if (!out.allowedEfforts.includes(own.defaultEffort) || !modelEfforts(own.defaultModel).includes(own.defaultEffort)) own.defaultEffort = out.allowedEfforts.find(e => modelEfforts(own.defaultModel).includes(e)) ?? 'medium'
  out.openai = own
  out.crossProvider = { anthropic: defaultRoute('anthropic'), openai: defaultRoute('openai') }
  for (const source of ['anthropic', 'openai'] as const) {
    const prev = base.crossProvider?.[source] ?? defaultRoute(source)
    const patch = p.crossProvider?.[source]
    const route = { ...prev }
    if (patch && typeof patch === 'object') {
      if (typeof patch.enabled === 'boolean') route.enabled = patch.enabled
      if (patch.profileId === null || typeof patch.profileId === 'string' && /^[0-9a-f-]{36}$/.test(patch.profileId)) route.profileId = patch.profileId
      route.allowedModels = cleanModels(patch.allowedModels, source === 'anthropic' ? 'openai' : 'anthropic', prev.allowedModels)
      if (typeof patch.defaultModel === 'string') route.defaultModel = patch.defaultModel
      if (EFFORTS.includes(patch.defaultEffort)) route.defaultEffort = patch.defaultEffort
    }
    if (!route.allowedModels.includes(route.defaultModel)) route.defaultModel = route.allowedModels[0] ?? defaultRoute(source).defaultModel
    if (!out.allowedEfforts.includes(route.defaultEffort) || !modelEfforts(route.defaultModel).includes(route.defaultEffort)) route.defaultEffort = out.allowedEfforts.find(e => modelEfforts(route.defaultModel).includes(e)) ?? 'medium'
    out.crossProvider[source] = route
  }
  return out
}

export function sanitizeJobs(patch: unknown, base: JobSettings): JobSettings {
  const out: JobSettings = { ...base }
  if (!patch || typeof patch !== 'object') return out
  const p = patch as Partial<JobSettings>
  const int = (v: unknown, min: number, max: number): number | undefined => {
    const n = num(v, min, max)
    return n === undefined ? undefined : Math.round(n)
  }
  out.maxRuntimeCapSeconds = int(p.maxRuntimeCapSeconds, 60, 7 * 86400) ?? out.maxRuntimeCapSeconds
  out.maxForegroundSeconds = int(p.maxForegroundSeconds, 5, 3600) ?? out.maxForegroundSeconds
  out.defaultForegroundSeconds = int(p.defaultForegroundSeconds, 1, 3600) ?? out.defaultForegroundSeconds
  out.defaultMaxRuntimeSeconds = int(p.defaultMaxRuntimeSeconds, 10, 7 * 86400) ?? out.defaultMaxRuntimeSeconds
  out.maxConcurrentJobs = int(p.maxConcurrentJobs, 1, 64) ?? out.maxConcurrentJobs
  if (p.stopPolicy === 'kill' || p.stopPolicy === 'keep') out.stopPolicy = p.stopPolicy
  if (typeof p.autoContinue === 'boolean') out.autoContinue = p.autoContinue
  // keep the values consistent: defaults within their caps
  out.defaultForegroundSeconds = Math.min(out.defaultForegroundSeconds, out.maxForegroundSeconds)
  out.defaultMaxRuntimeSeconds = Math.min(out.defaultMaxRuntimeSeconds, out.maxRuntimeCapSeconds)
  return out
}

function sanitize(patch: Partial<Settings>, base: Settings): Settings {
  const out: Settings = { ...base }
  if (typeof patch.defaultModel === 'string' && patch.defaultModel.trim()) out.defaultModel = patch.defaultModel.trim()
  if (patch.defaultEffort && EFFORTS.includes(patch.defaultEffort)) out.defaultEffort = patch.defaultEffort
  if (patch.approvalMode && APPROVAL_MODES.includes(patch.approvalMode)) out.approvalMode = patch.approvalMode
  if (typeof patch.refusalFallback === 'boolean') out.refusalFallback = patch.refusalFallback
  out.subagents = sanitizeSubagents(patch.subagents, base.subagents)
  out.jobs = sanitizeJobs(patch.jobs, base.jobs)
  out.maxStepsPerRun = num(patch.maxStepsPerRun, 1, 1000) ?? out.maxStepsPerRun
  out.limitPerSession = num(patch.limitPerSession, 0, 1e6) ?? out.limitPerSession
  out.limitDaily = num(patch.limitDaily, 0, 1e6) ?? out.limitDaily
  out.limitMonthly = num(patch.limitMonthly, 0, 1e6) ?? out.limitMonthly
  if (patch.lastProjectDir === null || typeof patch.lastProjectDir === 'string') out.lastProjectDir = patch.lastProjectDir
  if (typeof patch.loadProjectClaudeDir === 'boolean') out.loadProjectClaudeDir = patch.loadProjectClaudeDir
  out.remote = { ...base.remote }
  if (patch.remote && typeof patch.remote === 'object') {
    if (typeof patch.remote.enabled === 'boolean') out.remote.enabled = patch.remote.enabled
    const port = num(patch.remote.port, 1024, 65535)
    if (port !== undefined) out.remote.port = Math.round(port)
  }
  out.computerUse = { ...(base.computerUse ?? DEFAULT_SETTINGS.computerUse) }
  if (patch.computerUse && typeof patch.computerUse === 'object') {
    if (typeof patch.computerUse.enabled === 'boolean') out.computerUse.enabled = patch.computerUse.enabled
    if (typeof patch.computerUse.autoStart === 'boolean') out.computerUse.autoStart = patch.computerUse.autoStart
  }
  const pw = num(patch.panelWidth, PANEL_MIN, PANEL_MAX)
  out.panelWidth = Math.round(pw ?? base.panelWidth ?? DEFAULT_SETTINGS.panelWidth)
  return out
}

/**
 * Settings saved by Forge before subagent allowlists existed had a single subagentModel /
 * subagentEffort. Carry them over so an upgrade keeps the user's choice.
 */
function upgradeLegacy(saved: Record<string, unknown>): Partial<Settings> {
  if (saved.subagents || (saved.subagentModel === undefined && saved.subagentEffort === undefined)) return saved as Partial<Settings>
  const sub: SubagentSettings = { ...DEFAULT_SUBAGENTS, allowedModels: [...DEFAULT_SUBAGENTS.allowedModels] }
  if (typeof saved.subagentModel === 'string' && MODEL_ID.test(saved.subagentModel)) {
    sub.defaultModel = saved.subagentModel
    if (!sub.allowedModels.includes(saved.subagentModel)) sub.allowedModels.unshift(saved.subagentModel)
  }
  if (typeof saved.subagentEffort === 'string' && EFFORTS.includes(saved.subagentEffort as Effort)) sub.defaultEffort = saved.subagentEffort as Effort
  return { ...(saved as Partial<Settings>), subagents: sub }
}

export class SettingsStore {
  private settings: Settings = { ...DEFAULT_SETTINGS }
  private readonly settingsPath: string
  readonly profiles: ProfileStore

  constructor(dataDir: string, cipher: SecretCipher) {
    this.settingsPath = join(dataDir, 'settings.json')
    this.profiles = new ProfileStore(dataDir, cipher)
  }

  async load(): Promise<void> {
    let saved: Record<string, unknown> | null = null
    try {
      saved = await readJson<Record<string, unknown>>(this.settingsPath)
    } catch {
      saved = null // corrupt settings: run with defaults, leave the file for inspection until the next save
    }
    this.settings = sanitize(upgradeLegacy(saved ?? {}), DEFAULT_SETTINGS)
    await this.profiles.load()
  }

  get(): Settings {
    return { ...this.settings, subagents: { ...this.settings.subagents }, jobs: { ...this.settings.jobs }, computerUse: { ...this.settings.computerUse } }
  }

  /** Key for a profile id; null/undefined selects the default profile. */
  getApiKey(profileId?: string | null): string | null {
    return this.profiles.getKey(profileId)
  }

  publicView(): PublicSettings {
    const def = this.profiles.defaultId()
    const k = this.profiles.getKey(def)
    return {
      ...this.get(),
      hasApiKey: !!k,
      keyHint: k ? `${k.slice(0, 10)}…${k.slice(-4)}` : null,
      encryptionAvailable: this.profiles.isAvailable(),
      profiles: this.profiles.list(),
      defaultProfileId: def,
      migration: this.profiles.migrationState()
    }
  }

  async update(patch: Partial<Settings>): Promise<PublicSettings> {
    this.settings = sanitize(patch, this.settings)
    await writeFileAtomic(this.settingsPath, JSON.stringify(this.settings, null, 2))
    return this.publicView()
  }

  /** Legacy single-key entry point: replaces the default profile's key, or creates a first profile. */
  async setApiKey(key: string, name = 'Personal'): Promise<PublicSettings> {
    const def = this.profiles.defaultId()
    if (def) await this.profiles.replaceKey(def, key)
    else await this.profiles.add(name, key)
    return this.publicView()
  }

  async clearApiKey(): Promise<PublicSettings> {
    const def = this.profiles.defaultId()
    if (def) await this.profiles.delete(def)
    return this.publicView()
  }
}
