// Execute Forge's Python-generated Mac keyboard events in a real Chromium
// editor. The Mac Electron UI suite imports this helper; it can also run against
// local headless Chromium to verify Blink editing behavior on a Linux runner.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const generator = `
import json, sys
from pathlib import Path
sys.path.insert(0, str(Path('resources/computer-use').resolve()))
from computer_use_mcp import browser_visual as bv
host = sys.platform
# Override only this module's detection in this fixture subprocess, allowing
# Linux Chromium to exercise the same Mac CDP payload. Never change sys.platform.
bv._HOST_PLATFORM = 'darwin'
request = json.load(sys.stdin)
result = {
    'keys': {combo: bv.combo_events(combo) for combo in request['keys']},
    'text': {text: bv.text_events(text, delay_ms=0) for text in request['text']},
}
assert sys.platform == host
print(json.dumps(result))
`

export async function verifyMacBrowserShortcuts(page, python = 'python3') {
  const keys = [
    'cmd+a', 'cmd+c', 'cmd+x', 'cmd+v', 'cmd+z', 'cmd+shift+z',
    'cmd+left', 'cmd+right', 'cmd+up', 'cmd+down', 'cmd+backspace',
    'cmd+shift+left', 'cmd+shift+right', 'cmd+shift+up', 'cmd+shift+down',
    'option+left', 'option+right', 'option+shift+left', 'option+backspace', 'option+delete',
    'ctrl+a', 'ctrl+e', 'ctrl+b', 'ctrl+f', 'ctrl+h', 'ctrl+d', 'ctrl+k', 'ctrl+t'
  ]
  const generated = spawnSync(python, ['-c', generator], {
    cwd: root, encoding: 'utf8', input: JSON.stringify({ keys, text: ['after', 'a\nb'] })
  })
  assert.equal(generated.status, 0, `Python keyboard fixture failed: ${generated.error ?? generated.stderr}`)
  const events = JSON.parse(generated.stdout)
  const cdp = await page.context().newCDPSession(page)
  const id = 'forge-cdp-shortcut-test'
  await page.evaluate((id) => {
    if (document.getElementById(id)) throw new Error('Shortcut fixture already exists')
    const area = document.createElement('textarea')
    area.id = id
    area.rows = 8
    area.cols = 80
    area.style.cssText = 'position:fixed;top:12px;left:12px;z-index:2147483647;font:16px monospace;white-space:pre'
    document.body.append(area)
    area.focus()
  }, id)
  const set = async (value, start = value.length, end = start) => page.evaluate(({ id, value, start, end }) => {
    const area = document.getElementById(id)
    area.value = value
    area.focus()
    area.setSelectionRange(start, end)
  }, { id, value, start, end })
  const state = async () => page.evaluate((id) => {
    const area = document.getElementById(id)
    return { value: area.value, start: area.selectionStart, end: area.selectionEnd,
      selected: area.value.slice(area.selectionStart, area.selectionEnd) }
  }, id)
  const send = async (sequence) => {
    for (const event of sequence) {
      if (event.delayMs) await new Promise((resolve) => setTimeout(resolve, event.delayMs))
      await cdp.send(event.method, event.params)
    }
  }
  const press = (combo) => send(events.keys[combo])
  const pasted = async (value, message) => {
    // Native clipboard reads may complete after dispatchKeyEvent is acknowledged.
    await page.waitForFunction(({ id, value }) => document.getElementById(id)?.value === value,
      { id, value }, { timeout: 3000 })
    assert.equal((await state()).value, value, message)
  }
  const selection = async (start, end = start, message) => {
    const actual = await state()
    assert.deepEqual([actual.start, actual.end], [start, end], message)
  }
  try {
    await set('before')
    await press('cmd+a')
    await selection(0, 6, 'Command+A selects the entire editor')
    await send(events.text.after)
    assert.equal((await state()).value, 'after', 'typing replaces selected text')
    await press('cmd+z')
    assert.equal((await state()).value, 'before', 'Command+Z restores the edit')
    await press('cmd+shift+z')
    assert.equal((await state()).value, 'after', 'Command+Shift+Z reapplies the edit')

    // These trusted key commands exercise the browser's real clipboard, not
    // navigator.clipboard or mocked paste handlers. No clipboard API grants are
    // needed, including on Electron's file:// renderer origin.
    await set('copy me')
    await press('cmd+a')
    await press('cmd+c')
    await set('paste: ')
    await press('cmd+v')
    await pasted('paste: copy me', 'Command+C/V uses the clipboard')
    await set('cut me')
    await press('cmd+a')
    await press('cmd+x')
    assert.equal((await state()).value, '', 'Command+X cuts the selection')
    await press('cmd+v')
    await pasted('cut me', 'Command+V restores the cut content')

    const lines = 'alpha beta\ngamma delta\nomega'
    const lineStart = lines.indexOf('gamma'), lineEnd = lines.indexOf('\nomega')
    await set(lines, lineStart + 2)
    await press('cmd+left')
    await selection(lineStart, lineStart, 'Command+Left moves to line start')
    await press('cmd+right')
    await selection(lineEnd, lineEnd, 'Command+Right moves to line end')
    await press('cmd+shift+left')
    assert.equal((await state()).selected, 'gamma delta', 'Command+Shift+Left selects to line start')
    await set(lines, lineStart)
    await press('cmd+shift+right')
    assert.equal((await state()).selected, 'gamma delta', 'Command+Shift+Right selects to line end')
    await press('cmd+up')
    await selection(0, 0, 'Command+Up moves to document start')
    await press('cmd+shift+down')
    await selection(0, lines.length, 'Command+Shift+Down extends to document end')
    await press('cmd+down')
    await selection(lines.length, lines.length, 'Command+Down moves to document end')
    await press('cmd+shift+up')
    await selection(0, lines.length, 'Command+Shift+Up extends to document start')
    await set(lines, lineEnd)
    await press('cmd+backspace')
    assert.equal((await state()).value, 'alpha beta\n\nomega', 'Command+Backspace deletes to line start')

    await set('alpha beta')
    await press('option+left')
    await selection(6, 6, 'Option+Left moves one word')
    await set('alpha beta', 0)
    await press('option+right')
    await selection(5, 5, 'Option+Right moves one word')
    await set('alpha beta')
    await press('option+shift+left')
    assert.equal((await state()).selected, 'beta', 'Option+Shift+Left selects one word')
    await set('alpha beta')
    await press('option+backspace')
    assert.equal((await state()).value, 'alpha ', 'Option+Backspace deletes one word')
    await set('alpha beta', 0)
    await press('option+delete')
    assert.equal((await state()).value, ' beta', 'Option+Delete deletes the next word')

    await set('alpha beta', 3)
    await press('ctrl+a')
    await selection(0, 0, 'Control+A preserves Cocoa paragraph navigation')
    await press('ctrl+e')
    await selection(10, 10, 'Control+E moves to paragraph end')
    await press('ctrl+b')
    await selection(9, 9, 'Control+B moves backward')
    await press('ctrl+f')
    await selection(10, 10, 'Control+F moves forward')
    await press('ctrl+h')
    assert.equal((await state()).value, 'alpha bet', 'Control+H deletes backward')
    await set('alpha beta', 6)
    await press('ctrl+d')
    assert.equal((await state()).value, 'alpha eta', 'Control+D deletes forward')
    await set('alpha beta', 6)
    await press('ctrl+k')
    assert.equal((await state()).value, 'alpha ', 'Control+K deletes to paragraph end')
    await set('ab')
    await press('ctrl+t')
    assert.equal((await state()).value, 'ba', 'Control+T transposes adjacent letters')
    await set('')
    await send(events.text['a\nb'])
    assert.equal((await state()).value, 'a\nb', 'Enter inserts exactly one newline')

    // Graphical remote desktops consume keyboard events themselves. Editing
    // commands must honor preventDefault instead of changing the host editor.
    await set('remote keyboard', 3)
    await page.evaluate((id) => {
      const area = document.getElementById(id)
      area.addEventListener('keydown', (event) => {
        if (event.code === 'KeyA') {
          event.preventDefault()
          area.dataset.key = JSON.stringify({ trusted: event.isTrusted, meta: event.metaKey, key: event.key })
        }
      })
    }, id)
    await press('cmd+a')
    await selection(3, 3, 'canvas handlers can consume the shortcut without host editing')
    assert.deepEqual(await page.evaluate((id) => JSON.parse(document.getElementById(id).dataset.key), id),
      { trusted: true, meta: true, key: 'a' })
    return { clipboard: true, navigation: true, selection: true, undoRedo: true, cocoaEditing: true }
  } finally {
    await page.evaluate((id) => document.getElementById(id)?.remove(), id)
    await cdp.detach()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { chromium } = await import('playwright-core')
  const browser = await chromium.launch({
    executablePath: process.env.FORGE_CHROMIUM_EXECUTABLE || '/usr/bin/chromium',
    headless: true, args: ['--no-sandbox']
  })
  try {
    const page = await browser.newPage()
    await page.setContent('<title>Forge Mac CDP keyboard regression</title>')
    console.log(await verifyMacBrowserShortcuts(page, process.env.FORGE_TEST_PYTHON || 'python3'))
  } finally {
    await browser.close()
  }
}
