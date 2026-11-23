import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macCommandPath, parseLoginPath, readLoginPath, withoutProviderSecrets } from '../src/main/platform/environment'
import { canonicalPathIdentity, macVolumeSensitivity, volumeCaseSensitive } from '../src/main/platform/paths'
import { WriteCoordinator } from '../src/main/agent/coord'
import { resolveInProject } from '../src/main/agent/pathsafe'
import { findChromium } from '../src/main/computerUse/chrome'
import { tailscaleCli } from '../src/main/remote/tailscale'
import { primaryModifier, shortcutLabel } from '../src/renderer/src/lib'
import { systemPrompt } from '../src/main/agent/prompt'

const directories: string[] = []
function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-mac-platform-'))
  directories.push(dir)
  return dir
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('Finder process environment', () => {
  it('imports only the delimited PATH, not startup output or environment secrets', () => {
    expect(parseLoginPath('startup secret=hidden\n\0FORGE_PATH_START\0/custom/bin:/usr/bin\n\0FORGE_PATH_END\0after')).toBe('/custom/bin:/usr/bin')
    expect(parseLoginPath('PATH=/malicious/bin')).toBeUndefined()
    expect(parseLoginPath('\0FORGE_PATH_START\0/bin\nSECRET=bad\0FORGE_PATH_END\0')).toBeUndefined()
    expect(withoutProviderSecrets({ PATH: '/bin', ANTHROPIC_API_KEY: 'secret', anthropic_auth_token: 'secret', CLAUDE_API_KEY: 'secret', CLAUDE_CODE_OAUTH_TOKEN: 'secret', PROJECT_TOKEN: 'allowed' })).toEqual({ PATH: '/bin', PROJECT_TOKEN: 'allowed' })
  })

  it('keeps user toolchain order and adds Homebrew/uv fallbacks without relative PATH entries', () => {
    const paths = macCommandPath('/custom/tool/bin:/usr/bin:.:relative:\\windows-relative', '/usr/bin:/bin', '/Users/Person With Spaces').split(':')
    expect(paths[0]).toBe('/custom/tool/bin')
    expect(paths.filter((p) => p === '/usr/bin')).toHaveLength(1)
    expect(paths).toContain('/Users/Person With Spaces/.local/bin')
    expect(paths).toContain('/opt/homebrew/bin')
    expect(paths).not.toContain('.')
    expect(paths).not.toContain('relative')
    expect(paths).not.toContain('\\windows-relative')
  })

  it.skipIf(process.platform === 'win32')('bounds broken shell initialization and handles a missing shell', async () => {
    const dir = temporary()
    const shell = join(dir, 'slow-shell')
    writeFileSync(shell, '#!/bin/sh\nsleep 20\n', { mode: 0o700 })
    const start = Date.now()
    expect(await readLoginPath(shell, {}, 80)).toBeUndefined()
    expect(Date.now() - start).toBeLessThan(2500)
    expect(await readLoginPath(join(dir, 'missing-shell'), {}, 80)).toBeUndefined()
  })
})

describe('Mac applications', () => {
  it('discovers system/user Chromium bundles with browser preference preserved', () => {
    const home = '/Users/Person With Spaces'
    const chrome = '/Users/Person With Spaces/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
    expect(findChromium('darwin', home, (p) => [chrome, edge].includes(p))).toBe(chrome)
    expect(findChromium('darwin', home, (p) => p === edge)).toBe(edge)
    const chromium = '/Applications/Chromium.app/Contents/MacOS/Chromium'
    expect(findChromium('darwin', home, (p) => p === chromium)).toBe(chromium)
  })

  it('finds Tailscale application and Homebrew installations', () => {
    const app = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
    expect(tailscaleCli('darwin', '/Users/test', (p) => p === app)).toBe(app)
    const userApp = '/Users/Person With Spaces/Applications/Tailscale.app/Contents/MacOS/Tailscale'
    expect(tailscaleCli('darwin', '/Users/Person With Spaces', (p) => p === userApp)).toBe(userApp)
    expect(tailscaleCli('darwin', '/Users/test', (p) => p === '/usr/local/bin/tailscale')).toBe('/usr/local/bin/tailscale')
    expect(tailscaleCli('darwin', '/Users/test', () => false)).toBe('tailscale')
  })

  it('uses Command shortcuts and describes BSD commands accurately', () => {
    expect(primaryModifier({ metaKey: true, ctrlKey: false }, 'darwin')).toBe(true)
    expect(primaryModifier({ metaKey: false, ctrlKey: true }, 'darwin')).toBe(false)
    expect(primaryModifier({ metaKey: false, ctrlKey: true }, 'win32')).toBe(true)
    expect(shortcutLabel('N', 'darwin')).toBe('Cmd+N')
    expect(shortcutLabel(',', 'linux')).toBe('Ctrl+,')
    expect(systemPrompt({ projectDir: '/project', platform: 'darwin' })).toContain('BSD variants')
  })
})

describe('project and file identities', () => {
  it('distinguishes APFS volume personalities even when the parent mountpoint uses different casing rules', () => {
    expect(macVolumeSensitivity('<plist><dict><key>FileSystemPersonality</key><string>Case-sensitive APFS</string></dict></plist>')).toBe(true)
    expect(macVolumeSensitivity('<plist><dict><key>FilesystemName</key><string>APFS</string></dict></plist>')).toBe(false)
    expect(macVolumeSensitivity('<plist><dict><key>FileSystemPersonality</key><string>Case-sensitive Journaled HFS+</string></dict></plist>')).toBe(true)
    expect(macVolumeSensitivity('<plist><dict><key>FilesystemName</key><string>Unknown network filesystem</string></dict></plist>')).toBeUndefined()
  })
  it('coordinates the same project reached through a symlink, including new file paths', async () => {
    const root = temporary()
    const project = join(root, 'project')
    const alias = join(root, 'alias')
    mkdirSync(project)
    symlinkSync(project, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(canonicalPathIdentity(join(alias, 'new-file'))).toBe(canonicalPathIdentity(join(project, 'new-file')))
    const coord = new WriteCoordinator()
    const release = await coord.acquireExclusive(project, { key: 'a', label: 'Writer A' }, new AbortController().signal)
    try { expect(coord.beginWrite(alias, { key: 'b', label: 'Writer B' })).toHaveProperty('error') } finally { release() }
    await expect(resolveInProject(project, '../alias/new-file')).rejects.toThrow('outside the project')
  })

  it('respects the actual volume case behavior, including a not-yet-created file', () => {
    const root = temporary()
    const upper = join(root, 'Upper')
    mkdirSync(upper)
    const a = canonicalPathIdentity(join(upper, 'NewFile'), 'darwin')
    const b = canonicalPathIdentity(join(upper, 'newfile'), 'darwin')
    if (volumeCaseSensitive(root)) expect(a).not.toBe(b)
    else expect(a).toBe(b)
  })

  it('continues to reject symlink escapes', async () => {
    const root = temporary()
    const outside = temporary()
    symlinkSync(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(resolveInProject(root, 'escape/file')).rejects.toThrow('outside the project')
  })
})
