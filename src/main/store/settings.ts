import { join } from 'node:path'
import { promises as fs } from 'node:fs'
import { DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS } from '@shared/models'
import type { ApprovalMode, JobSettings, PublicSettings, Settings } from '@shared/types'
import { readJson, writeFileAtomic } from './fsutil'

/** Encrypts the API key at rest. In the app this is Electron safeStorage (DPAPI on Windows). */
export interface SecretCipher {
  isAvailable(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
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
  subagentModel: 'claude-sonnet-5-5',
  subagentEffort: 'medium',
  jobs: DEFAULT_JOBS,
  maxStepsPerRun: 80,
  limitPerSession: 0,
  limitDaily: 0,
  limitMonthly: 0,
  lastProjectDir: null,
  remote: { enabled: false, port: 47821 }
}

const APPROVAL_MODES: ApprovalMode[] = ['ask', 'auto-edits', 'auto', 'read-only']

const num = (v: unknown, min: number, max: number): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined)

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
  if (typeof patch.subagentModel === 'string' && patch.subagentModel.trim()) out.subagentModel = patch.subagentModel.trim()
  if (patch.subagentEffort && EFFORTS.includes(patch.subagentEffort)) out.subagentEffort = patch.subagentEffort
  out.jobs = sanitizeJobs(patch.jobs, base.jobs)
  out.maxStepsPerRun = num(patch.maxStepsPerRun, 1, 1000) ?? out.maxStepsPerRun
  out.limitPerSession = num(patch.limitPerSession, 0, 1e6) ?? out.limitPerSession
  out.limitDaily = num(patch.limitDaily, 0, 1e6) ?? out.limitDaily
  out.limitMonthly = num(patch.limitMonthly, 0, 1e6) ?? out.limitMonthly
  if (patch.lastProjectDir === null || typeof patch.lastProjectDir === 'string') out.lastProjectDir = patch.lastProjectDir
  out.remote = { ...base.remote }
  if (patch.remote && typeof patch.remote === 'object') {
    if (typeof patch.remote.enabled === 'boolean') out.remote.enabled = patch.remote.enabled
    const port = num(patch.remote.port, 1024, 65535)
    if (port !== undefined) out.remote.port = Math.round(port)
  }
  return out
}

export class SettingsStore {
  private settings: Settings = { ...DEFAULT_SETTINGS }
  private apiKey: string | null = null
  private readonly settingsPath: string
  private readonly keyPath: string

  constructor(
    dataDir: string,
    private readonly cipher: SecretCipher
  ) {
    this.settingsPath = join(dataDir, 'settings.json')
    this.keyPath = join(dataDir, 'api-key.bin')
  }

  async load(): Promise<void> {
    const saved = await readJson<Partial<Settings>>(this.settingsPath)
    this.settings = sanitize(saved ?? {}, DEFAULT_SETTINGS)
    try {
      const raw = await fs.readFile(this.keyPath)
      this.apiKey = this.cipher.decrypt(raw)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Undecryptable (e.g. copied from another Windows user): treat as unset.
        this.apiKey = null
      }
    }
  }

  get(): Settings {
    return { ...this.settings, jobs: { ...this.settings.jobs } }
  }

  getApiKey(): string | null {
    return this.apiKey
  }

  publicView(): PublicSettings {
    const k = this.apiKey
    return {
      ...this.settings,
      hasApiKey: !!k,
      keyHint: k ? `${k.slice(0, 10)}…${k.slice(-4)}` : null,
      encryptionAvailable: this.cipher.isAvailable()
    }
  }

  async update(patch: Partial<Settings>): Promise<PublicSettings> {
    this.settings = sanitize(patch, this.settings)
    await writeFileAtomic(this.settingsPath, JSON.stringify(this.settings, null, 2))
    return this.publicView()
  }

  async setApiKey(key: string): Promise<PublicSettings> {
    const trimmed = key.trim()
    if (!trimmed) throw new Error('API key is empty')
    if (!/^sk-ant-[A-Za-z0-9_-]{10,}$/.test(trimmed)) {
      throw new Error('That does not look like an Anthropic API key (expected it to start with "sk-ant-").')
    }
    if (!this.cipher.isAvailable()) {
      throw new Error('Secure storage is not available on this system, so the key cannot be stored safely.')
    }
    await writeFileAtomic(this.keyPath, this.cipher.encrypt(trimmed))
    this.apiKey = trimmed
    return this.publicView()
  }

  async clearApiKey(): Promise<PublicSettings> {
    await fs.rm(this.keyPath, { force: true })
    this.apiKey = null
    return this.publicView()
  }
}
