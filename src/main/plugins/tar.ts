import { gunzipSync } from 'node:zlib'
import { promises as fs } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

export interface ExtractLimits {
  maxTotalBytes: number
  maxFiles: number
  maxFileBytes: number
}

export const DEFAULT_LIMITS: ExtractLimits = { maxTotalBytes: 150 * 1024 * 1024, maxFiles: 20_000, maxFileBytes: 25 * 1024 * 1024 }

/**
 * Normalize an archive path to safe relative segments, or null when it must be refused:
 * absolute paths, drive letters, "..", NUL bytes and Windows-reserved characters are rejected.
 */
export function safeRelative(name: string): string[] | null {
  if (!name || name.includes('\0')) return null
  const unified = name.replace(/\\/g, '/')
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) return null
  const parts = unified.split('/').filter((p) => p && p !== '.')
  for (const p of parts) {
    if (p === '..' || /[<>:"|?*\u0000-\u001f]/.test(p)) return null
  }
  return parts
}

export function safeJoin(root: string, rel: string): string {
  const parts = safeRelative(rel)
  if (!parts) throw new Error(`Refusing unsafe path: ${rel}`)
  const target = resolve(root, ...parts)
  const r = resolve(root)
  if (target !== r && !target.startsWith(r + sep)) throw new Error(`Path escapes its folder: ${rel}`)
  return target
}

function str(buf: Buffer, start: number, len: number): string {
  const s = buf.subarray(start, start + len)
  const nul = s.indexOf(0)
  return s.subarray(0, nul === -1 ? s.length : nul).toString('utf8')
}

function octal(buf: Buffer, start: number, len: number): number {
  const s = str(buf, start, len).trim()
  return s ? parseInt(s, 8) : 0
}

function parsePax(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {}
  let i = 0
  while (i < data.length) {
    const space = data.indexOf(0x20, i)
    if (space === -1) break
    const len = parseInt(data.subarray(i, space).toString('utf8'), 10)
    if (!len || len < 0) break
    const rec = data.subarray(space + 1, i + len - 1).toString('utf8')
    const eq = rec.indexOf('=')
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1)
    i += len
  }
  return out
}

/**
 * Extract a .tar.gz into dest. Only regular files and directories are created; symlinks,
 * hardlinks and devices are skipped. `stripComponents` drops the leading folder GitHub adds.
 * Returns the extracted relative file paths.
 */
export async function extractTarGz(gz: Buffer, dest: string, opts: { stripComponents?: number; limits?: ExtractLimits } = {}): Promise<string[]> {
  const limits = opts.limits ?? DEFAULT_LIMITS
  let tar: Buffer
  try {
    tar = gunzipSync(gz, { maxOutputLength: limits.maxTotalBytes + 10 * 1024 * 1024 })
  } catch (e) {
    throw new Error(`Could not decompress the archive: ${(e as Error).message}`)
  }
  const files: string[] = []
  let total = 0
  let off = 0
  let longName: string | null = null
  let pax: Record<string, string> = {}
  const strip = opts.stripComponents ?? 0
  await fs.mkdir(dest, { recursive: true })
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512)
    if (header.every((b) => b === 0)) break
    const size = octal(header, 124, 12)
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = off + 512
    const data = tar.subarray(dataStart, dataStart + size)
    off = dataStart + Math.ceil(size / 512) * 512
    if (type === 'x') {
      pax = parsePax(data)
      continue
    }
    if (type === 'g') continue
    if (type === 'L') {
      longName = str(data, 0, data.length)
      continue
    }
    const prefix = str(header, 345, 155)
    const rawName = pax.path ?? longName ?? (prefix ? `${prefix}/${str(header, 0, 100)}` : str(header, 0, 100))
    longName = null
    pax = {}
    if (type !== '0' && type !== '\0' && type !== '5' && type !== '7') continue // links, devices, fifos: skipped
    const parts = safeRelative(rawName)
    if (!parts) throw new Error(`The archive contains an unsafe path: ${rawName}`)
    const rel = parts.slice(strip)
    if (!rel.length) continue
    const target = safeJoin(dest, rel.join('/'))
    if (type === '5') {
      await fs.mkdir(target, { recursive: true })
      continue
    }
    if (size > limits.maxFileBytes) throw new Error(`The archive contains a file that is too large: ${rel.join('/')}`)
    total += size
    if (total > limits.maxTotalBytes) throw new Error('The archive is too large.')
    if (files.length >= limits.maxFiles) throw new Error('The archive contains too many files.')
    await fs.mkdir(dirname(target), { recursive: true })
    await fs.writeFile(target, data, { mode: 0o644 })
    files.push(rel.join('/'))
  }
  return files
}

/** Copy a local folder (no symlinks followed or copied), with the same limits. */
export async function copyTreeSafe(src: string, dest: string, limits: ExtractLimits = DEFAULT_LIMITS): Promise<string[]> {
  const files: string[] = []
  let total = 0
  const walk = async (rel: string): Promise<void> => {
    const entries = await fs.readdir(join(src, rel), { withFileTypes: true })
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (!safeRelative(r)) throw new Error(`Unsafe path: ${r}`)
      if (e.isSymbolicLink()) continue
      if (e.isDirectory()) {
        await fs.mkdir(safeJoin(dest, r), { recursive: true })
        await walk(r)
      } else if (e.isFile()) {
        const st = await fs.stat(join(src, r))
        if (st.size > limits.maxFileBytes) throw new Error(`File too large: ${r}`)
        total += st.size
        if (total > limits.maxTotalBytes) throw new Error('The folder is too large.')
        if (files.length >= limits.maxFiles) throw new Error('The folder contains too many files.')
        const target = safeJoin(dest, r)
        await fs.mkdir(dirname(target), { recursive: true })
        await fs.copyFile(join(src, r), target)
        files.push(r)
      }
    }
  }
  await fs.mkdir(dest, { recursive: true })
  await walk('')
  return files
}
