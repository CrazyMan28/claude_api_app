import { gzipSync } from 'node:zlib'

export interface TarEntry {
  name: string
  content?: string
  /** '0' file (default), '5' directory, '2' symlink, '1' hardlink */
  type?: '0' | '5' | '2' | '1'
  linkname?: string
}

function header(name: string, size: number, type: string, linkname = ''): Buffer {
  const h = Buffer.alloc(512, 0)
  const put = (s: string, off: number, len: number): void => {
    h.write(s.slice(0, len), off, 'utf8')
  }
  let prefix = ''
  let n = name
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf('/', 154)
    prefix = name.slice(0, cut)
    n = name.slice(cut + 1)
  }
  put(n, 0, 100)
  put('0000644\0', 100, 8)
  put('0000000\0', 108, 8)
  put('0000000\0', 116, 8)
  put(size.toString(8).padStart(11, '0') + '\0', 124, 12)
  put('00000000000\0', 136, 12)
  put('        ', 148, 8)
  put(type, 156, 1)
  put(linkname, 157, 100)
  put('ustar\0', 257, 6)
  put('00', 263, 2)
  put(prefix, 345, 155)
  let sum = 0
  for (const b of h) sum += b
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return h
}

/** Build a .tar.gz like GitHub's codeload archives (everything under `<root>/`). */
export function makeTarGz(entries: TarEntry[], root = 'repo-0123abc'): Buffer {
  const parts: Buffer[] = []
  for (const e of entries) {
    const type = e.type ?? '0'
    const name = e.name.startsWith('/') || e.name.startsWith('..') || /^[A-Za-z]:/.test(e.name) ? e.name : `${root}/${e.name}`
    const data = type === '0' ? Buffer.from(e.content ?? '') : Buffer.alloc(0)
    parts.push(header(name, data.length, type, e.linkname))
    if (data.length) parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512, 0))
  }
  parts.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(parts))
}
