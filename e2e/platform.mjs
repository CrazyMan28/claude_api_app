import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** Never pass Linux CI workarounds to a Mac: real Keychain and sandbox are tested. */
export const electronTestArgs = () => process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : []

export function packagedExecutable() {
  if (process.platform === 'win32') return join(root, 'dist', 'win-unpacked', 'Forge.exe')
  if (process.platform === 'darwin') {
    const candidates = ['mac', 'mac-x64'].map((d) => join(root, 'dist', d, 'Forge.app', 'Contents', 'MacOS', 'Forge'))
    const exe = candidates.find(existsSync)
    if (!exe) throw new Error('Packaged Intel Forge.app is missing; run npm run dist:mac first.')
    return exe
  }
  return join(root, 'dist', 'linux-unpacked', 'forge')
}
