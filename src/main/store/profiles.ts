import type { Provider } from '@shared/models'
import { join } from 'node:path'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { ApiProfileView, MigrationState } from '@shared/types'
import { writeFileAtomic } from './fsutil'

/** Encrypts secrets at rest. In the app this is Electron safeStorage (DPAPI on Windows, the keyring on Linux). */
export interface SecretCipher {
  isAvailable(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
}

interface StoredProfile {
  credentialRevision?: string
  provider?: Provider
  id: string
  name: string
  keyHint: string
  createdAt: number
  imported: boolean
}

interface ProfilesFile {
  version: 1
  defaultProfileId: string | null
  profiles: StoredProfile[]
  migration: {
    /** the legacy single key has been imported and verified */
    legacyImported: boolean
    legacyProfileId: string | null
    needsName: boolean
    verifiedAt: number | null
  }
}

const KEY_RE = /^sk-ant-[A-Za-z0-9_-]{10,}$/
const ID_RE = /^[0-9a-f-]{36}$/
export const IMPORTED_PROFILE_NAME = 'Imported API Key'

export function keyHint(k: string): string {
  return `${k.slice(0, 10)}…${k.slice(-4)}`
}

function cleanName(name: string): string {
  return String(name ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 60)
}

function emptyFile(): ProfilesFile {
  return { version: 1, defaultProfileId: null, profiles: [], migration: { legacyImported: false, legacyProfileId: null, needsName: false, verifiedAt: null } }
}

/**
 * Named Anthropic API profiles. Each key is encrypted separately with the OS cipher and lives
 * only in the main process; the metadata file never contains key material.
 *
 * Layout under userData:
 *   api-profiles.json            names, masked hints, default, migration state
 *   profile-keys/<id>.bin        one encrypted key per profile
 *   api-key.bin                  legacy single key (pre-profiles Forge). Never modified: it is
 *                                imported by copying its encrypted bytes, verified, and kept so
 *                                an older Forge build still finds it.
 */
export class ProfileStore {
  private file: ProfilesFile = emptyFile()
  private keys = new Map<string, string>()
  private unreadable = new Set<string>()
  private legacyUnreadable = false
  private readonly path: string
  private readonly keyDir: string
  private readonly legacyPath: string

  constructor(
    private readonly dataDir: string,
    private readonly cipher: SecretCipher
  ) {
    this.path = join(dataDir, 'api-profiles.json')
    this.keyDir = join(dataDir, 'profile-keys')
    this.legacyPath = join(dataDir, 'api-key.bin')
  }

  private keyPath(id: string): string {
    if (!ID_RE.test(id)) throw new Error('invalid profile id')
    return join(this.keyDir, `${id}.bin`)
  }

  async load(): Promise<void> {
    this.file = (await this.readFile()) ?? emptyFile()
    this.keys.clear()
    this.unreadable.clear()
    for (const p of this.file.profiles) {
      try {
        this.keys.set(p.id, this.cipher.decrypt(await fs.readFile(this.keyPath(p.id))))
      } catch {
        // missing file or undecryptable (e.g. copied from another OS user): keep the profile, mark it
        this.unreadable.add(p.id)
      }
    }
    if (this.file.defaultProfileId && !this.file.profiles.some((p) => p.id === this.file.defaultProfileId)) {
      this.file.defaultProfileId = this.file.profiles[0]?.id ?? null
    }
    await this.migrateLegacy()
  }

  private async readFile(): Promise<ProfilesFile | null> {
    for (const p of [this.path, `${this.path}.bak`]) {
      try {
        const raw = JSON.parse(await fs.readFile(p, 'utf8')) as Partial<ProfilesFile>
        if (!raw || !Array.isArray(raw.profiles)) continue
        const base = emptyFile()
        return {
          version: 1,
          defaultProfileId: typeof raw.defaultProfileId === 'string' ? raw.defaultProfileId : null,
          profiles: raw.profiles.filter((x): x is StoredProfile => !!x && typeof x.id === 'string' && ID_RE.test(x.id) && typeof x.name === 'string'),
          migration: { ...base.migration, ...(raw.migration ?? {}) }
        }
      } catch {
        // missing or corrupt: try the backup, then start empty (the key files are left in place)
      }
    }
    return null
  }

  private async save(): Promise<void> {
    const data = JSON.stringify(this.file, null, 2)
    // keep the previous good copy so a damaged file never loses the profile list
    await fs.copyFile(this.path, `${this.path}.bak`).catch(() => undefined)
    await writeFileAtomic(this.path, data)
  }

  /**
   * One-time, idempotent import of the single key older Forge versions stored in api-key.bin.
   * The encrypted bytes are copied unchanged (same DPAPI / keyring protection), the copy is
   * decrypted to verify it, and only then is the import recorded. api-key.bin itself is never
   * modified. If the legacy key cannot be decrypted right now (keyring locked...), nothing is
   * touched and the import is retried on the next launch.
   */
  private async migrateLegacy(): Promise<void> {
    this.legacyUnreadable = false
    if (this.file.migration.legacyImported) return
    let raw: Buffer
    try {
      raw = await fs.readFile(this.legacyPath)
    } catch {
      return // fresh install: nothing to import
    }
    let key: string
    try {
      key = this.cipher.decrypt(raw).trim()
      if (!key) throw new Error('empty')
    } catch {
      this.legacyUnreadable = true
      return
    }
    // A profile with the same key already exists (e.g. the user re-entered it): just link it.
    const existing = [...this.keys.entries()].find(([, k]) => k === key)?.[0]
    let id = existing
    if (!id) {
      id = randomUUID()
      const dest = this.keyPath(id)
      await writeFileAtomic(dest, raw)
      let verified = false
      try {
        verified = this.cipher.decrypt(await fs.readFile(dest)).trim() === key
      } catch {
        verified = false
      }
      if (!verified) {
        await fs.rm(dest, { force: true })
        this.legacyUnreadable = true
        return
      }
      this.file.profiles.push({ id, name: IMPORTED_PROFILE_NAME, keyHint: keyHint(key), createdAt: Date.now(), imported: true })
      this.keys.set(id, key)
    }
    this.file.defaultProfileId ??= id
    this.file.migration = { legacyImported: true, legacyProfileId: id, needsName: !existing, verifiedAt: Date.now() }
    await this.save()
  }

  isAvailable(): boolean {
    return this.cipher.isAvailable()
  }

  list(): ApiProfileView[] {
    return this.file.profiles.map((p) => ({
      provider: p.provider ?? 'anthropic',
      id: p.id,
      name: p.name,
      keyHint: this.keys.has(p.id) ? p.keyHint : null,
      createdAt: p.createdAt,
      imported: p.imported,
      unreadable: this.unreadable.has(p.id)
    }))
  }

  revision(id?: string | null): string {
    const p = this.file.profiles.find(p => p.id === (id ?? this.file.defaultProfileId))
    return p?.credentialRevision ?? String(p?.createdAt ?? 0)
  }

  provider(id?: string | null): Provider {
    return this.file.profiles.find(p => p.id === (id ?? this.file.defaultProfileId))?.provider ?? 'anthropic'
  }

  defaultId(): string | null {
    return this.file.defaultProfileId
  }

  exists(id: string): boolean {
    return this.file.profiles.some((p) => p.id === id)
  }

  name(id: string | null | undefined): string | null {
    const p = this.file.profiles.find((x) => x.id === (id ?? this.file.defaultProfileId))
    return p?.name ?? null
  }

  /**
   * The key for a profile; `null`/`undefined` means the default profile. Never falls back to a
   * different profile when the requested one is missing.
   */
  getKey(id?: string | null): string | null {
    const target = id ?? this.file.defaultProfileId
    return target ? (this.keys.get(target) ?? null) : null
  }

  hasAnyKey(): boolean {
    return this.keys.size > 0
  }

  migrationState(): MigrationState {
    return {
      needsName: this.file.migration.needsName && !!this.file.migration.legacyProfileId && this.exists(this.file.migration.legacyProfileId),
      profileId: this.file.migration.legacyProfileId,
      legacyUnreadable: this.legacyUnreadable
    }
  }

  private validateKey(key: string, provider: Provider = 'anthropic'): string {
    const trimmed = String(key ?? '').trim()
    if (!trimmed) throw new Error('API key is empty')
    if (!(provider === 'anthropic' ? KEY_RE.test(trimmed) : /^sk-[A-Za-z0-9_-]{10,}$/.test(trimmed) && !trimmed.startsWith('sk-ant-'))) throw new Error(`That does not look like a ${provider === 'anthropic' ? 'Claude (sk-ant-…)' : 'OpenAI (sk-…)'} API key.`)
    if (!this.cipher.isAvailable()) throw new Error('Secure storage is not available on this system, so the key cannot be stored safely.')
    return trimmed
  }

  private validateName(name: string, exceptId?: string): string {
    const clean = cleanName(name)
    if (!clean) throw new Error('Give the profile a name.')
    if (this.file.profiles.some((p) => p.id !== exceptId && p.name.toLowerCase() === clean.toLowerCase())) {
      throw new Error(`A profile named "${clean}" already exists.`)
    }
    return clean
  }

  async add(name: string, key: string, provider: Provider = 'anthropic'): Promise<string> {
    if (provider !== 'anthropic' && provider !== 'openai') throw new Error('Unknown API provider.')
    const k = this.validateKey(key, provider)
    const n = this.validateName(name)
    const id = randomUUID()
    await writeFileAtomic(this.keyPath(id), this.cipher.encrypt(k))
    this.keys.set(id, k)
    this.file.profiles.push({ provider, id, name: n, keyHint: keyHint(k), createdAt: Date.now(), imported: false })
    this.file.defaultProfileId ??= id
    await this.save()
    return id
  }

  async rename(id: string, name: string): Promise<void> {
    const p = this.file.profiles.find((x) => x.id === id)
    if (!p) throw new Error('Profile not found.')
    p.name = this.validateName(name, id)
    if (this.file.migration.legacyProfileId === id) this.file.migration.needsName = false
    await this.save()
  }

  async replaceKey(id: string, key: string): Promise<void> {
    const p = this.file.profiles.find((x) => x.id === id)
    if (!p) throw new Error('Profile not found.')
    const k = this.validateKey(key, p.provider ?? 'anthropic')
    await writeFileAtomic(this.keyPath(id), this.cipher.encrypt(k))
    this.keys.set(id, k)
    this.unreadable.delete(id)
    p.keyHint = keyHint(k)
    p.credentialRevision = randomUUID()
    await this.save()
  }

  async delete(id: string): Promise<void> {
    if (!this.exists(id)) throw new Error('Profile not found.')
    this.file.profiles = this.file.profiles.filter((p) => p.id !== id)
    this.keys.delete(id)
    this.unreadable.delete(id)
    if (this.file.defaultProfileId === id) this.file.defaultProfileId = this.file.profiles[0]?.id ?? null
    const wasLegacy = this.file.migration.legacyProfileId === id
    if (wasLegacy) this.file.migration.needsName = false
    await this.save()
    await fs.rm(this.keyPath(id), { force: true })
    // Deleting the imported profile is an explicit "remove this key": the legacy copy goes too.
    if (wasLegacy) await fs.rm(this.legacyPath, { force: true })
  }

  async setDefault(id: string): Promise<void> {
    if (!this.exists(id)) throw new Error('Profile not found.')
    this.file.defaultProfileId = id
    await this.save()
  }

  /** The one-time naming prompt: name the imported key, or keep the temporary name. */
  async completeMigration(name: string | null): Promise<void> {
    const id = this.file.migration.legacyProfileId
    if (id && name !== null && cleanName(name)) await this.rename(id, name)
    this.file.migration.needsName = false
    await this.save()
  }
}
