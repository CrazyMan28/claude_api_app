import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { SettingsStore } from '../src/main/store/settings'
import { SessionStore } from '../src/main/store/sessions'
import { Ledger } from '../src/main/store/ledger'
import { DeviceStore } from '../src/main/remote/devices'
import { IMPORTED_PROFILE_NAME, ProfileStore } from '../src/main/store/profiles'
import { fakeCipher, tempDir } from './helpers'

const LEGACY_KEY = 'sk-ant-api03-legacy-key-from-v1-0-14-AbCdEf123456'
const SESSION_ID = '5b2f8c1e-9d3a-4c7b-8e6f-1a2b3c4d5e6f'

/** userData exactly as Forge 1.0.14 (single key, no profiles) leaves it. */
function legacyDataDir(): string {
  const dir = tempDir('forge-legacy-')
  writeFileSync(join(dir, 'api-key.bin'), fakeCipher.encrypt(LEGACY_KEY))
  writeFileSync(
    join(dir, 'settings.json'),
    JSON.stringify(
      {
        defaultModel: 'claude-opus-5-5',
        defaultEffort: 'high',
        approvalMode: 'auto-edits',
        refusalFallback: false,
        subagentModel: 'claude-haiku-5-5',
        subagentEffort: 'low',
        maxStepsPerRun: 120,
        limitPerSession: 5,
        limitDaily: 20,
        limitMonthly: 100,
        lastProjectDir: 'C:\\Users\\me\\proj',
        remote: { enabled: true, port: 47999 }
      },
      null,
      2
    )
  )
  mkdirSync(join(dir, 'sessions'))
  writeFileSync(
    join(dir, 'sessions', `${SESSION_ID}.json`),
    JSON.stringify({
      id: SESSION_ID,
      title: 'Fix the login bug',
      createdAt: 1767225600000,
      updatedAt: 1767229200000,
      projectDir: 'C:\\Users\\me\\proj',
      model: 'claude-opus-5-5',
      effort: 'high',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Fix the login bug' }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'look', signature: 'sig' }, { type: 'tool_use', id: 'toolu_old', name: 'task', input: { description: 'find', prompt: 'find it' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_old', content: 'auth.ts:12' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] }
      ],
      toolMeta: { toolu_old: { status: 'ok', subagent: { model: 'claude-sonnet-5-5', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 0.25, steps: 3 } } },
      usage: [{ index: 1, model: 'claude-opus-5-5', usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 1.5, stopReason: 'tool_use' }],
      lastStop: 'completed'
    })
  )
  const now = Date.now()
  writeFileSync(
    join(dir, 'usage.jsonl'),
    [
      { ts: now, sessionId: SESSION_ID, model: 'claude-opus-5-5', usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 1.5 },
      { ts: now, sessionId: SESSION_ID, model: 'claude-sonnet-5-5', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 }, cost: 0.25, subagent: true }
    ]
      .map((e) => JSON.stringify(e))
      .join('\n') + '\n'
  )
  writeFileSync(join(dir, 'remote-devices.json'), JSON.stringify([{ id: 'dev-1', name: 'Pixel 9', tokenHash: 'ab'.repeat(32), createdAt: 1767225600000, lastSeen: 1767229200000 }]))
  return dir
}

describe('API profiles', () => {
  it('stores several separately encrypted keys and manages them', async () => {
    const dir = tempDir()
    const s = new SettingsStore(dir, fakeCipher)
    await s.load()
    const voidcraft = await s.profiles.add('Voidcraft', 'sk-ant-api03-voidcraft-0000000000000')
    const business = await s.profiles.add('Business', 'sk-ant-api03-business-1111111111111')
    await expect(s.profiles.add('business', 'sk-ant-api03-another-22222222222')).rejects.toThrow(/already exists/)
    await expect(s.profiles.add('Bad', 'not-a-key')).rejects.toThrow(/sk-ant-/)
    await expect(s.profiles.add('  ', 'sk-ant-api03-blank-3333333333333')).rejects.toThrow(/name/)
    expect(s.publicView().defaultProfileId).toBe(voidcraft)
    expect(s.getApiKey(business)).toBe('sk-ant-api03-business-1111111111111')
    expect(s.getApiKey(null)).toBe('sk-ant-api03-voidcraft-0000000000000')
    // masked hints only; no key material in the view or the metadata file
    const view = JSON.stringify(s.publicView())
    expect(view).not.toContain('voidcraft-0000')
    expect(s.publicView().profiles.map((p) => p.keyHint)).toEqual(['sk-ant-api…0000', 'sk-ant-api…1111'])
    expect(readFileSync(join(dir, 'api-profiles.json'), 'utf8')).not.toContain('sk-ant-api03')
    expect(readdirSync(join(dir, 'profile-keys')).sort()).toEqual([`${business}.bin`, `${voidcraft}.bin`].sort())
    for (const f of readdirSync(join(dir, 'profile-keys'))) expect(readFileSync(join(dir, 'profile-keys', f), 'utf8')).not.toContain('sk-ant')

    await s.profiles.rename(business, 'Work')
    await s.profiles.setDefault(business)
    await s.profiles.replaceKey(business, 'sk-ant-api03-replaced-9999999999999')
    const again = new SettingsStore(dir, fakeCipher)
    await again.load()
    expect(again.publicView().profiles.map((p) => p.name)).toEqual(['Voidcraft', 'Work'])
    expect(again.publicView().defaultProfileId).toBe(business)
    expect(again.getApiKey(null)).toBe('sk-ant-api03-replaced-9999999999999')
    await again.profiles.delete(business)
    expect(again.publicView().defaultProfileId).toBe(voidcraft)
    expect(existsSync(join(dir, 'profile-keys', `${business}.bin`))).toBe(false)
    // a missing profile never falls back to another profile's key
    expect(again.getApiKey(business)).toBeNull()
  })

  it('refuses to store keys without OS encryption, and survives undecryptable or damaged files', async () => {
    const s = new SettingsStore(tempDir(), { ...fakeCipher, isAvailable: () => false })
    await s.load()
    await expect(s.profiles.add('A', 'sk-ant-api03-abcdefghijklmnop')).rejects.toThrow(/Secure storage/)

    const dir = tempDir()
    const ok = new SettingsStore(dir, fakeCipher)
    await ok.load()
    const id = await ok.profiles.add('Home', 'sk-ant-api03-home-key-000000000000')
    // copied to another OS account: the key cannot be decrypted; the profile is kept, marked
    const other = new SettingsStore(dir, { ...fakeCipher, decrypt: () => { throw new Error('wrong user') } })
    await other.load()
    expect(other.publicView().profiles[0]).toMatchObject({ id, name: 'Home', unreadable: true, keyHint: null })
    expect(other.publicView().hasApiKey).toBe(false)
    // a damaged metadata file falls back to the previous good copy
    await ok.profiles.add('Second', 'sk-ant-api03-second-key-1111111111')
    writeFileSync(join(dir, 'api-profiles.json'), '{ broken')
    const recovered = new SettingsStore(dir, fakeCipher)
    await recovered.load()
    expect(recovered.publicView().profiles.map((p) => p.name)).toContain('Home')
  })
})

describe('upgrade from a single-key Forge', () => {
  it('imports the legacy key without re-entry and preserves sessions, usage, settings and phones', async () => {
    const dir = legacyDataDir()
    const legacyBytes = readFileSync(join(dir, 'api-key.bin'))
    const settings = new SettingsStore(dir, fakeCipher)
    await settings.load()
    const v = settings.publicView()
    expect(v.profiles).toHaveLength(1)
    expect(v.profiles[0]).toMatchObject({ name: IMPORTED_PROFILE_NAME, imported: true, keyHint: 'sk-ant-api…3456' })
    expect(v.migration).toEqual({ needsName: true, profileId: v.profiles[0]!.id, legacyUnreadable: false })
    expect(settings.getApiKey(null)).toBe(LEGACY_KEY)
    // same encryption identity: the encrypted bytes were copied unchanged; the legacy file is untouched
    expect(readFileSync(join(dir, 'profile-keys', `${v.profiles[0]!.id}.bin`)).equals(legacyBytes)).toBe(true)
    expect(readFileSync(join(dir, 'api-key.bin')).equals(legacyBytes)).toBe(true)
    // settings kept, the single subagent model carried over into the allowlist
    expect(v).toMatchObject({ approvalMode: 'auto-edits', refusalFallback: false, maxStepsPerRun: 120, limitPerSession: 5, limitDaily: 20, limitMonthly: 100, lastProjectDir: 'C:\\Users\\me\\proj', remote: { enabled: true, port: 47999 } })
    expect(v.subagents.defaultModel).toBe('claude-haiku-5-5')
    expect(v.subagents.defaultEffort).toBe('low')
    expect(v.subagents.allowedModels).toContain('claude-haiku-5-5')
    // sessions and their history
    const sessions = new SessionStore(dir)
    const list = await sessions.list()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: SESSION_ID, title: 'Fix the login bug', profileId: null, messageCount: 4 })
    expect(list[0]!.cost).toBeCloseTo(1.75) // main + legacy inline subagent, no double counting
    const s = (await sessions.get(SESSION_ID))!
    expect(s.messages[1]!.content).toEqual([{ type: 'thinking', thinking: 'look', signature: 'sig' }, { type: 'tool_use', id: 'toolu_old', name: 'task', input: { description: 'find', prompt: 'find it' } }])
    // usage records
    const ledger = new Ledger(dir)
    await ledger.load()
    expect(ledger.spentInSession(SESSION_ID)).toBeCloseTo(1.75)
    expect(ledger.sessionUsage(SESSION_ID)).toMatchObject({ main: { requests: 1 }, subagents: { requests: 1 } })
    expect(ledger.summary().byProfile).toEqual([{ profileId: null, name: 'Before API profiles', cost: 1.75, requests: 2 }])
    // phone pairings
    const devices = new DeviceStore(dir)
    await devices.load()
    expect(devices.list().map((d) => d.name)).toEqual(['Pixel 9'])
  })

  it('is idempotent, lets the user name (or skip naming) the key, and only removes the legacy copy on deletion', async () => {
    const dir = legacyDataDir()
    const a = new SettingsStore(dir, fakeCipher)
    await a.load()
    const b = new SettingsStore(dir, fakeCipher)
    await b.load()
    expect(b.publicView().profiles).toHaveLength(1)
    await b.profiles.completeMigration('Voidcraft')
    const c = new SettingsStore(dir, fakeCipher)
    await c.load()
    expect(c.publicView().profiles[0]!.name).toBe('Voidcraft')
    expect(c.publicView().migration.needsName).toBe(false)

    const dir2 = legacyDataDir()
    const d = new SettingsStore(dir2, fakeCipher)
    await d.load()
    await d.profiles.completeMigration(null) // "Skip for now"
    const e = new SettingsStore(dir2, fakeCipher)
    await e.load()
    expect(e.publicView().profiles[0]!.name).toBe(IMPORTED_PROFILE_NAME)
    expect(e.publicView().migration.needsName).toBe(false)
    expect(e.getApiKey(null)).toBe(LEGACY_KEY)
    // renaming later works like any profile
    await e.profiles.rename(e.publicView().profiles[0]!.id, 'Personal')
    expect(existsSync(join(dir2, 'api-key.bin'))).toBe(true)
    await e.profiles.delete(e.publicView().profiles[0]!.id)
    expect(existsSync(join(dir2, 'api-key.bin'))).toBe(false)
    const f = new SettingsStore(dir2, fakeCipher)
    await f.load()
    expect(f.publicView().profiles).toHaveLength(0) // not re-imported
  })

  it('leaves an undecryptable legacy key untouched and imports it once it can be read', async () => {
    const dir = legacyDataDir()
    const bytes = readFileSync(join(dir, 'api-key.bin'))
    const locked = new ProfileStore(dir, { ...fakeCipher, decrypt: () => { throw new Error('keyring locked') } })
    await locked.load()
    expect(locked.list()).toHaveLength(0)
    expect(locked.migrationState().legacyUnreadable).toBe(true)
    expect(readFileSync(join(dir, 'api-key.bin')).equals(bytes)).toBe(true)
    expect(existsSync(join(dir, 'api-profiles.json'))).toBe(false)
    const unlocked = new ProfileStore(dir, fakeCipher)
    await unlocked.load()
    expect(unlocked.list()).toHaveLength(1)
    expect(unlocked.getKey(null)).toBe(LEGACY_KEY)
  })

  it('recovers from an interrupted migration without duplicating the profile', async () => {
    const dir = legacyDataDir()
    // crash after the key copy was written but before api-profiles.json existed
    mkdirSync(join(dir, 'profile-keys'))
    writeFileSync(join(dir, 'profile-keys', '00000000-0000-4000-8000-000000000000.bin'), readFileSync(join(dir, 'api-key.bin')))
    const s = new SettingsStore(dir, fakeCipher)
    await s.load()
    expect(s.publicView().profiles).toHaveLength(1)
    expect(s.getApiKey(null)).toBe(LEGACY_KEY)
  })

  it('links the legacy key to an existing profile with the same key instead of duplicating it', async () => {
    const dir = legacyDataDir()
    // while the keyring was locked the import could not run, and the user re-entered the same key
    const locked = new ProfileStore(dir, { ...fakeCipher, decrypt: () => { throw new Error('locked') } })
    await locked.load()
    const mine = await locked.add('Mine', LEGACY_KEY)
    const s = new SettingsStore(dir, fakeCipher)
    await s.load()
    expect(s.publicView().profiles.map((p) => [p.id, p.name])).toEqual([[mine, 'Mine']])
    expect(s.publicView().migration.needsName).toBe(false) // it already has a name
    expect(s.getApiKey(null)).toBe(LEGACY_KEY)
  })
})
