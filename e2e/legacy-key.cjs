// Writes <userData>/api-key.bin exactly as Forge 1.0.x did (safeStorage.encryptString of the key),
// so the e2e test can upgrade realistic pre-profiles data with the real OS encryption.
// Usage: electron e2e/legacy-key.cjs <userDataDir> <key>
const { app, safeStorage } = require('electron')
const { writeFileSync, mkdirSync } = require('node:fs')
const { join } = require('node:path')

const [dir, key, name] = process.argv.slice(2)
if (name) app.setName(name)
// safeStorage keys live in the userData folder ("Local State"), exactly as for Forge itself
app.setPath('userData', dir)
app.whenReady().then(() => {
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'api-key.bin'), safeStorage.encryptString(key))
    // a graceful quit flushes "Local State" (which holds the safeStorage key); app.exit() would skip it
    app.quit()
  } catch (e) {
    console.error(e)
    app.exit(1)
  }
})
