import { realpathSync, statSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

const sensitivity = new Map<number, boolean>()

/** Toggle an ASCII letter only; this probes a pathname without creating user files. */
function alternateCase(name: string): string | null {
  const index = name.search(/[A-Za-z]/)
  if (index < 0) return null
  const letter = name[index]!
  return name.slice(0, index) + (letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase()) + name.slice(index + 1)
}

/** diskutil reports the actual filesystem personality, independently of a mountpoint's parent. */
export function macVolumeSensitivity(plist: string): boolean | undefined {
  const personality = /<key>(?:FileSystemPersonality|FilesystemName)<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1]
  if (!personality) return undefined
  if (/case-sensitive/i.test(personality)) return true
  if (/^(APFS|Journaled HFS\+|HFS\+|Mac OS Extended(?: \(Journaled\))?)$/i.test(personality)) return false
  return undefined
}

/** Detect per-volume sensitivity: APFS can be either case-sensitive or insensitive. */
export function volumeCaseSensitive(existingPath: string): boolean {
  let existing: ReturnType<typeof statSync>
  try { existing = statSync(existingPath) } catch { return true }
  const cached = sensitivity.get(existing.dev)
  if (cached !== undefined) return cached
  const probe = (path: string): boolean | undefined => {
    const name = alternateCase(basename(path))
    if (!name) return undefined
    try {
      const original = statSync(path)
      // A mountpoint's name is resolved on its parent filesystem. Probe within the
      // volume, and use directories so case-variant hardlinks cannot fool detection.
      if (!original.isDirectory() || original.dev !== existing.dev || statSync(dirname(path)).dev !== existing.dev) return undefined
      try {
        const alternate = statSync(join(dirname(path), name))
        return alternate.dev !== original.dev || alternate.ino !== original.ino
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? true : undefined
      }
    } catch { return undefined }
  }
  for (let path = existingPath; ; path = dirname(path)) {
    const result = probe(path)
    if (result !== undefined) { sensitivity.set(existing.dev, result); return result }
    if (dirname(path) === path) break
  }
  // A root with no letters in its name can still contain a useful probe entry.
  try {
    const dir = existing.isDirectory() ? existingPath : dirname(existingPath)
    for (const entry of readdirSync(dir).slice(0, 100)) {
      const result = probe(join(dir, entry))
      if (result !== undefined) { sensitivity.set(existing.dev, result); return result }
    }
  } catch { /* permissions can prevent discovery; preserving case is the safe default */ }
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/sbin/diskutil', ['info', '-plist', existingPath], { encoding: 'utf8', timeout: 1000, maxBuffer: 65_536, stdio: ['ignore', 'pipe', 'ignore'] })
    const detected = result.status === 0 ? macVolumeSensitivity(result.stdout ?? '') : undefined
    if (detected !== undefined) { sensitivity.set(existing.dev, detected); return detected }
  }
  return true
}

/** Resolve aliases even for a new file by resolving its nearest existing ancestor. */
export function canonicalPathIdentity(input: string, platform = process.platform): string {
  let current = resolve(input)
  const tail: string[] = []
  for (;;) {
    try {
      const ancestor = realpathSync.native(current)
      let path = resolve(ancestor, ...tail.slice().reverse())
      if (platform === 'win32') return path.toLowerCase()
      if (platform === 'darwin') {
        // APFS/HFS+ compare decomposed/composed Unicode names equivalently.
        path = path.normalize('NFD')
        if (!volumeCaseSensitive(ancestor)) path = path.toLowerCase()
      }
      return path
    } catch {
      const parent = dirname(current)
      if (parent === current) return platform === 'win32' ? resolve(input).toLowerCase() : resolve(input)
      tail.push(basename(current))
      current = parent
    }
  }
}

/** Case comparison for lexical containment, deliberately without following symlinks. */
export function lexicalPathIdentity(input: string, platform = process.platform): string {
  const path = resolve(input)
  if (platform === 'win32') return path.toLowerCase()
  if (platform !== 'darwin') return path
  let ancestor = path
  for (;;) {
    try {
      statSync(ancestor)
      const normalized = path.normalize('NFD')
      return volumeCaseSensitive(ancestor) ? normalized : normalized.toLowerCase()
    } catch {
      const parent = dirname(ancestor)
      if (parent === ancestor) return path
      ancestor = parent
    }
  }
}
