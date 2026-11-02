# Computer use (desktop + Chrome)

Forge ships Cindro's computer-use engine as a built-in MCP server. It lets Claude see the screen, move the
mouse, type, manage windows and apps, and drive Chrome through a browser extension.

## What's bundled

These folders are copied unchanged from Cindro by `scripts/sync-computer-use.sh` (see `resources/VENDORED.md`):

| Folder | What it is |
|---|---|
| `resources/computer-use/` | The Python FastMCP engine (`computer-use-mcp`) |
| `resources/computer-use-windows/` | Cindro's Win32 shim that runs the same engine on Windows |
| `resources/chrome-extension/` | The "Computer Use Bridge" Chrome/Edge extension (MV3) |

Forge never edits the engine. It only limits which of the engine's tools it offers Claude: the desktop and
browser tools (plus the Windows edition's OCR / UI Automation / Office helpers). The Cindro-only tools,
such as memory, phone, widgets, schedules and workflows, need Cindro's daemon, so Forge hides them.

## Turning it on

Go to **Settings → Computer use** and turn it on.

On the first start, Forge creates its own Python environment in `<Forge data>/computer-use/venv` and
installs the engine there. It uses `uv` when it is on PATH, otherwise Python 3.12+. Install output appears
under **Show log**.

The engine listens on `127.0.0.1:8794` and appears as the built-in **Computer Use** server under
Settings → MCP servers. Every tool call goes through Forge's normal approval mode.

Configuration:

- The engine uses `~/.computer-use/config.yaml`. If the file doesn't exist, Forge creates it with a
  loopback-only host and a random token.
- If Cindro is installed, its existing config is used as-is.
- If an engine is already answering on the port, for example Cindro's, Forge uses it instead of starting a
  second one.

Platform requirements:

- **Linux:** desktop control needs a Wayland session (KDE or Sway), `ydotool` with `ydotoold` running, and
  `grim` or `spectacle`. Settings lists anything missing.
- **Windows:** needs Python 3.12+ or `uv`. The Windows dependencies (`pywin32`, `mss`, `uiautomation`, …) are
  installed automatically.

## Adding Chrome

1. In Settings → Computer use → Browser extension, click **Open chrome://extensions**. If no browser is
   found, open it yourself.
2. Turn on **Developer mode**, click **Load unpacked**, and pick the folder shown. **Copy path** and
   **Open folder** help with this.
3. Click **Generate pairing code**. In the extension's Options, paste the code under **Pair with a code**.
   - The code is single use and expires after 5 minutes.
   - Forge serves the pairing on `127.0.0.1:8795`. If Cindro is already using that port, Forge picks another
     one and shows it next to the code; enter it as the pairing port.
   - You can also enter the port and token by hand.
4. The status line switches to **Chrome is connected**.

The extension's chat side panel is a Cindro feature and does nothing in Forge. Claude drives the browser from
your Forge session.
