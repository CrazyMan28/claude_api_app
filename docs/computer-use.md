# Computer use (desktop + Chrome)

Forge ships Cindro's computer-use engine as a built-in MCP server. It lets Claude see the screen, move the
mouse, type, manage windows and apps, and drive Chrome through a browser extension.

## What's bundled

These folders are Forge's own code. They started as a copy of Cindro's computer-use engine, but Forge now
owns and changes them directly; they are not synced from Cindro (see `resources/COMPUTER_USE.md`):

| Folder | What it is |
|---|---|
| `resources/computer-use/` | The Python FastMCP engine (`computer-use-mcp`) |
| `resources/computer-use-windows/` | The Win32 shim that runs the same engine on Windows |
| `resources/chrome-extension/` | The Chrome/Edge extension (MV3) |

Forge offers Claude only the engine's desktop and browser tools (plus the Windows edition's OCR / UI
Automation / Office helpers). The leftover tools from Cindro, such as memory, phone, widgets, schedules and
workflows, need Cindro's daemon, so Forge hides them.

## Turning it on

Go to **Settings → Computer use** and turn it on.

On the first start, Forge creates its own Python environment in `<Forge data>/computer-use/venv` and
installs the engine there. It uses `uv` when it is on PATH, otherwise Python 3.12+. Install output appears
under **Show log**.

The engine listens on `127.0.0.1:8796` and appears as the built-in **Computer Use** server under
Settings → MCP servers.

### Permissions

Computer use follows Forge's approval mode (Settings → approval mode), exactly like any other MCP server:

| Approval mode | Computer-use tool calls |
|---|---|
| Ask | Forge asks before each call (or "Always allow" that tool for the session) |
| Auto-approve edits | Forge asks before each call (computer use is not a file edit) |
| Auto-approve everything | Run without asking |
| Read-only | Blocked |

The engine has no permission layer of its own. Cindro's engine-side gates (Plan Mode, the trust-policy
file, phone policy and command-scanner prompts) answer to Cindro's daemon and settings, so they are not in
Forge's engine.

### When the port is busy

- The engine exits on its own when Forge does, however Forge ends (quit, crash, Task Manager): the
  launcher watches Forge's process and stops with it. So no old engine keeps holding the port.
- If an engine from an earlier Forge run still holds the port (for example from a Forge version
  before this check), Forge finds the process listening on the port (`netstat` on Windows, `lsof`/`ss`
  elsewhere). If it was started through `forge_launch.py`, Forge stops it and keeps its port, so
  Chrome needs no change. Forge never stops any other program.
- If another program holds the port, Forge moves its engine to the next free port, names that program
  in the log, and keeps the new port. Pair Chrome again (Settings → Computer use) so it uses the new port.

### Separate from Cindro

Forge's computer use is fully isolated, so Forge and Cindro can be installed on the same machine:

| | Cindro | Forge |
|---|---|---|
| Engine port | 8794 | 8796 |
| Pairing port | 8795 (daemon) | 8797 |
| Config (token, port) | `~/.computer-use/config.yaml` | `<Forge data>/computer-use/config/config.yaml` |
| Engine state (logs, todos, …) | `~/.config/jarvis`, `~/.local/share/jarvis` | `<Forge data>/computer-use/state` |
| Chrome extension | "Computer Use Bridge" | "Forge Computer Use", from `<Forge data>/computer-use/chrome-extension` |

- Forge creates its config on first start with a loopback-only host and a random token. It never reads or
  writes `~/.computer-use`. A Forge config that points at 8794 or 8795 is moved to 8796.
- Forge reuses an engine already answering on its port only if it accepts Forge's token and reports this
  exact Forge build at `/forge-build`. A Forge engine from an older build (for example one still carrying
  Cindro's plan-mode gate) is stopped and Forge starts its own, reinstalling the engine if it changed.
  Anything else on that port, such as Cindro's engine, is never used. Forge shows an error instead.
- The engine is started through `resources/forge-engine/forge_launch.py`. This launcher points the engine
  at Forge's config and state folders, and it never contacts Cindro's daemon.

Platform requirements:

- **macOS (Intel, 13+):** the download includes the engine runtime. Grant Screen Recording and
  Accessibility in Settings → Computer use, then grant Automation for the applications you use.
  Permission status is checked by the helper that performs the operation. See [Mac setup](macos.md).

- **Linux:** desktop control needs a Wayland session (KDE or Sway), `ydotool` with `ydotoold` running, and
  `grim` or `spectacle`. Settings lists anything missing.
- **Windows:** needs Python 3.12+ or `uv`. The Windows dependencies (`pywin32`, `mss`, `uiautomation`, …) are
  installed automatically.

## Adding Chrome

1. In Settings → Computer use → Browser extension, click **Open chrome://extensions**. If no browser is
   found, open it yourself.
2. Turn on **Developer mode**, click **Load unpacked**, and pick the folder shown. **Copy path** and
   **Open folder** help with this. This is Forge's own copy of the extension, called **Forge Computer
   Use**. It is separate from Cindro's "Computer Use Bridge", so load it even if Cindro's is installed;
   both can stay. If you loaded the extension from Forge's `resources/chrome-extension` folder before,
   remove that copy.
3. Click **Generate pairing code**. In the Forge extension's Options, paste the code under **Pair with a code**.
   - The code is single use and expires after 5 minutes.
   - Forge serves the pairing on `127.0.0.1:8797`, which is the extension's default. If that port is busy,
     Forge picks another one and shows it next to the code; enter it as the pairing port.
   - You can also enter the port and token by hand.
4. The status line switches to **Chrome is connected**.

Forge's copy leaves out Cindro's chat side panel. Claude drives the browser from your Forge session.
