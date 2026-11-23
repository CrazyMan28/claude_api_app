# Forge

A desktop coding agent for Windows 11, Linux, and Intel Macs, with an Android companion app, that runs Claude or Codex (OpenAI) through the **official Anthropic Messages and OpenAI Responses APIs** with your own API keys. It does not use subscription logins or require a CLI. See [provider setup and mixed-provider subagents](docs/providers.md).

![Forge conversation](docs/conversation.png)

## Why it bills your API credits

Anthropic's monthly API credits for Max and Team plans cover "The Claude API (Messages API and Message Batches API)", the Console Playground, Managed Agents and the Agent SDK. They exclude "Interactive Claude Code in the terminal, IDE, desktop, or web" ([support article](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-and-team-plans)). Forge calls `POST /v1/messages` on `api.anthropic.com` directly with the key you enter, so its usage is ordinary Claude API usage on that key's Console organization. It doesn't use any workaround.

## Install

1. Download `Forge-Setup-<version>.exe` (installer) or `Forge-Portable-<version>.exe` (no install) from [Releases](../../releases/latest).
2. The build is not code-signed, so SmartScreen may warn you. Click **More info → Run anyway**.
3. On first launch, choose **Claude** or **Codex (OpenAI)**, paste the matching API key and press **Save & test**. The test sends one small paid request to confirm API access.
4. Choose a project folder and start asking.

### Upgrading from an earlier Forge

Install the new version over the old one; Forge keeps all your data. Your saved key is imported automatically into a named API profile, and you don't have to enter it again. A one-time prompt asks what to call it; if you skip it, the key keeps working as *Imported API Key*.

Your sessions, history, project folders, usage, settings and paired phones are preserved, and `api-key.bin` is left untouched. Details: [docs/profiles.md](docs/profiles.md).

### macOS (Intel, macOS 13 or later)

Download `Forge-<version>-mac-x64.dmg` from [Releases](../../releases/latest), drag **Forge** into **Applications**, and open it there. The ZIP contains the same app. These builds have no Apple Developer ID or notarization: after the first blocked launch, use **System Settings → Privacy & Security → Open Anyway**.

The download includes Forge's Mac computer-use engine and its Python runtime; Python and Homebrew are not prerequisites. In **Settings → Computer use**, enable the engine, grant **Screen Recording** and **Accessibility**, and request **Automation** access for the apps you want to control. Native Office tools require the corresponding Microsoft Excel, Word, or PowerPoint app. Project commands and local MCP servers still need their own tools (Git, Node, etc.).

Mac shortcuts use **Command**. Closing the window keeps agents, jobs, and phone connections running; use the Dock to reopen it or **Forge → Quit Forge** to stop everything. Replacement upgrades retain your data and Keychain-encrypted credentials.

#### Build and install on your own Mac

You can build the DMG locally without waiting for a GitHub download. Use an **Intel Mac with macOS 13+**; Apple Silicon and Rosetta builds are not supported by this installer.

Open this repository in GitHub, select the `codex/macos-full-support` branch while [PR #18](../../pull/18) is under review, then choose **Code → Download ZIP** and extract it. The repository is private, so a friend needs repository access first. In Terminal, change into the extracted folder and run:

```bash
bash scripts/macos-install.sh --fix
```

The installer checks the build tools, repairs supported setup problems, builds and verifies the bundled engine and DMG/ZIP, and installs Forge into your user Applications folder. It preserves your sessions, settings, and Keychain credentials. Quit any running Forge instance before replacing it.

Use the doctor to diagnose a failed setup or repair it before building:

```bash
bash scripts/macos-install.sh --doctor
bash scripts/macos-install.sh --doctor --fix
```

To produce the DMG/ZIP without installing, use `bash scripts/macos-install.sh --build-only --fix`. A first-time build needs Node, Python 3.12, and Xcode Command Line Tools; the script explains any setup steps it cannot complete automatically. The finished app bundles Python and does not need these build tools to run. Gatekeeper, Accessibility, Screen Recording, and Automation approvals remain normal macOS prompts.

See [Mac setup and development](docs/macos.md) and the [feature parity and acceptance checklist](docs/macos-parity.md). Native permissions, Office behavior, and display accuracy must be checked on the target Mac before declaring the port fully validated. iOS is not included.

### Linux

Same app, same UI and features as on Windows. Download one of these from [Releases](../../releases/latest):

- `Forge-<version>-x86_64.AppImage` runs on most distros: `chmod +x Forge-*.AppImage && ./Forge-*.AppImage`. Older distros may need `libfuse2` to run AppImages.
- `Forge-<version>-amd64.deb` for Debian/Ubuntu: `sudo apt install ./Forge-<version>-amd64.deb`, then start **Forge** from the app menu or run `forge`.

On Linux the API key is encrypted with the desktop keyring (GNOME Keyring / KWallet, through libsecret). Most desktops already run one; if Settings says OS-level encryption is unavailable, install and unlock one and restart Forge. `run_command` uses bash. For phone pairing, install Tailscale so the `tailscale` CLI is on your PATH.

## Todos

For multi-step tasks, Claude writes a plan with the `todo_write` tool and ticks items off as it works. You can follow it in three places: a progress pill above the message box, the side panel's **Todos** tab, and *Updated plan* cards in the chat. The phone app shows the same. Each chat has its own list, and only Claude writes it. Details: [docs/todos.md](docs/todos.md).

## Computer use (desktop + Chrome)

Forge bundles Cindro's computer-use engine as a built-in MCP server, so Claude can see your screen, control the mouse and keyboard, and drive Chrome. Turn it on in **Settings → Computer use**. Windows and Linux install the engine on first start using `uv` or Python 3.12+; the Mac download already includes its native engine and Python runtime. The same page walks you through loading the Chrome extension and pairing it with a one-time code. It runs fully separate from a Cindro install (its own port 8796, token, settings and "Forge Computer Use" extension), so both can be on the same machine. Details: [docs/computer-use.md](docs/computer-use.md).

## Forge for Android

Use Forge from your phone. You can:

- See, start, rename and delete sessions.
- Chat with live streaming.
- Approve or deny edits, commands and MCP calls.
- Answer Claude's question cards.
- Stop and continue runs, and switch model, effort and the session's API profile.
- Follow subagents (open their conversations, stop or retry them).
- View and stop background jobs.
- Browse the Changes, Git and Usage panels.

The agent still runs on your PC with your PC's API keys; the phone is a remote control over your private [Tailscale](https://tailscale.com) network. It is the same UI as the desktop app, laid out for a phone.

When Claude asks a question, the phone shows a real **Android notification** ("Forge — Input required"), even when the app is in the background. Tapping it opens the question card. Approval requests notify the phone too, while you're away from the PC. See [docs/questions-and-phone.md](docs/questions-and-phone.md).

| Chat | Approve from the phone | Sessions |
|---|---|---|
| ![phone chat](docs/phone-chat.png) | ![phone approval](docs/phone-approval.png) | ![phone sessions](docs/phone-sessions.png) |

**Set up**

1. Install Tailscale on the PC and on the phone, and sign in to the **same** tailnet on both.
2. Download `Forge-Android-<version>.apk` from [Releases](../../releases/latest) on the phone and open it (allow installs from your browser or Files app when Android asks).
3. On the PC: Forge → **Settings → Phone**, turn it on, press **Pair a phone**. If Windows Firewall (or your Linux firewall) asks whether Forge may accept connections, allow it (Forge listens only on the Tailscale address).
4. In Forge on the phone, tap **Scan QR code** and scan the code on the PC screen.

![pairing QR code in Windows Settings](docs/pairing-qr.png)

Settings → Phone on the PC lists paired phones (online or last seen); **Remove** disconnects a phone immediately. A phone can also unpair itself from its own Settings.

**Security model**

- The PC only listens on its **Tailscale address** (100.64.0.0/10 or fd7a:115c:a1e0::/48), never on your LAN or the internet, and drops any connection from outside those ranges. Tailscale (WireGuard) encrypts and authenticates all traffic between the two devices.
- Pairing needs a **single-use code that expires in 5 minutes** and exists only in the QR code. Pairing gives the phone its own random 256-bit token. The PC stores only a SHA-256 hash of it, compares it in constant time, and rate-limits pairing attempts.
- The phone can only call an **allowlist** of actions, with validated arguments. It can never:
  - Read or change API keys, API profiles or the settings.
  - Manage MCP servers, plugins or hooks.
  - Change job runtime limits.
  - Open URLs or dialogs on the PC.
  - Manage phone access.
- Background notifications use the same device token over the same Tailscale-only server, and carry no secrets.
- The phone can only point sessions and the Git panel at **project folders already used on the PC**.
- Phone access is **off by default**.

**Release signing (one time, optional but recommended).** Android only installs an update over an existing app when both are signed with the same key. Create a key once and store it as repository secrets; CI then signs every APK with it:

```bash
keytool -genkeypair -v -keystore forge-release.jks -alias forge -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 forge-release.jks   # on macOS: base64 -i forge-release.jks
```

Add these repository secrets (Settings → Secrets and variables → Actions): `ANDROID_KEYSTORE_BASE64` (the base64 output), `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`forge`) and `ANDROID_KEY_PASSWORD` (the same as the keystore password unless you chose another). Without them CI signs with a throwaway debug key, so each APK must be installed fresh (uninstall the old one first). After switching to your own key, uninstall the debug-signed app once.

## Features

- **Coding agent loop.** Streams `messages.stream` responses and runs tools until the task is done.
  - Tools: `read_file`, `write_file`, `edit_file`, `list_dir`, `glob`, `grep`, `run_command`, `git_status`, `git_diff` and `git_log`.
  - `run_command` uses PowerShell 7 on Windows if installed, otherwise Windows PowerShell, and bash on Linux.
  - Tool inputs are validated with zod and confined to the project folder; symlink and junction escapes are refused.
- **Commands never hang the agent.** A command still running after its foreground timeout keeps running as a background job, and Claude gets its job id right away.
  - Claude is notified when the job ends, and can check, wait for (bounded), stop or extend jobs: `command_status`, `command_output`, `command_wait`, `command_kill`, `command_extend_timeout`, `command_list`.
  - Every job has a maximum runtime, after which its whole process tree is terminated.
  - Jobs show their live status on the tool card that started them, and the side panel's Jobs tab shows live output.
  - See [docs/command-reliability.md](docs/command-reliability.md).
- **Subagents.** Claude delegates to persistent subagents running any model you allow, for example "have an Opus subagent review this".
  - **Permissions:** subagents get the same tools and permissions as the main agent (edits, commands, git, MCP, skills, nested delegation), never more. Their approvals appear on the normal cards, labelled with the asking agent.
  - **Wait or background:** the main agent either waits for the report, or keeps working while the subagent runs in the background. Background reports are delivered exactly once at a safe point in the loop, and an idle main agent wakes up to handle them.
  - **Working strategies:** each subagent works in the shared folder, in an exclusive "serialized writer" lease, or in its own **git worktree**, which you can review and integrate with conflict detection.
  - **Limits:** concurrency, nesting depth, steps, model and effort allowlists, and per-subagent and per-session subagent spending. Forge enforces them itself.
  - **UI:** the **Subagents** tab lists them live. Click one to replace the central chat with its full conversation, with breadcrumbs and **← Return to Main Agent**. Changes, Git and Usage then show that agent only.
  - See [docs/subagents.md](docs/subagents.md).
- **MCP servers.** Connect Streamable HTTP, legacy SSE or local stdio servers. Authentication can be a bearer token, custom headers, or an OAuth 2.1 sign-in (discovery, dynamic client registration, PKCE, loopback callback, refresh, revoke).
  - Servers are global, with per-project enablement.
  - Tools are namespaced and need approval unless the server is trusted and the tool is read-only.
  - **K2 MCPGateway's** two-layer auth (`X-Gateway-Token` + OAuth) is built in as a preset.
  - See [docs/mcp.md](docs/mcp.md).
- **Plugin marketplaces.** Add Claude Code-style marketplaces (GitHub or a local folder), browse, install, update, enable and scope plugins.
  - Supported components: skills (loaded on demand), slash commands, custom agents (as subagent types), hooks (after your approval, and only able to block) and MCP server declarations.
  - See [docs/plugins.md](docs/plugins.md).
- **Claude and Codex.** Select a provider per API profile and switch a conversation while idle. Both providers share Forge tools, skills, approvals and computer use. Optional, independently configured delegation routes let either provider call the other’s subagents. [Setup and compatibility](docs/providers.md).
- **Named API profiles.** Store several encrypted keys (Voidcraft, Business, Personal…), pick the profile per session, and switch it while the session is idle. Usage is tracked per profile. See [docs/profiles.md](docs/profiles.md).
- **Questions.** Claude can ask you a card of single-choice, multiple-choice or free-text questions (`ask_user_question`, main agent only) and resumes with your answers. You can answer on the PC or the phone, and the phone gets a system notification.
- **Models.** Claude Opus 5.5 is the default. Fable 5.1, Sonnet 5.5, Haiku 5.5, Opus 5, Fable 5, Sonnet 5, Opus 4.8 and Opus 4.7 are also available. Effort can be low, medium, high, xhigh or max, with adaptive thinking and summarized thinking shown live.
- **Approvals.** Four modes: ask before edits and commands, auto-approve edits, auto-approve everything, or read-only.
  - The mode applies to the main agent, every subagent, MCP calls and plugin hooks.
  - Approval cards show the exact diff, command or MCP arguments, and which agent is asking.
  - Keys: `Y` approve, `N` deny, plus "always allow" for the rest of the session.
- **Controls.** Stop (Esc) kills running commands (configurable for background jobs) and keeps the partial answer. Continue resumes after a stop, the output limit, the step limit or an error.
- **Sessions.** Create, rename (double-click), delete, search and resume sessions. The full API history is saved to disk, including thinking signatures, so resumed conversations remain valid for the API.
- **Spending.**
  - Every request's token usage (input, output, cache reads and writes) is recorded, and its cost is estimated from Anthropic's published prices.
  - Usage is attributed to the main agent, each subagent, the model, the session and the API profile, without double counting.
  - You can set per-session, daily and monthly limits, which include subagents, plus subagent-specific limits.
  - Limits are checked before each request, with reservations so that concurrent agents cannot jointly overshoot a limit.
  - On rate limits, all agents of a profile back off together.
  - Forge never shows a credit balance, because it cannot read one. Check yours at the Console's Billing page.
- **Git and diffs.** The Changes panel shows the diffs Claude made this session. The Git panel shows status, a per-file `git diff` and recent commits.
- **Security.**
  - API keys, MCP tokens and headers are encrypted through Electron `safeStorage`: Windows DPAPI on Windows, the desktop keyring on Linux, and Keychain on macOS. They are never written in plaintext, sent to the renderer or the model, or logged, and they are redacted from command and tool output.
  - The renderer runs sandboxed with context isolation, no Node access and a strict Content Security Policy.
  - Claude requests go to `https://api.anthropic.com`; OpenAI requests go to `https://api.openai.com/v1`. Explicit `FORGE_*_API_BASE_URL` overrides exist for local mock testing. `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from the environment are ignored.
- **Cost-aware requests.** Prompts are cached, which makes repeated context much cheaper. Tool input is streamed eagerly, so long file writes appear as they're generated. Refusal fallback (`fallbacks: "default"`) is optional and on by default.

| Approvals | Usage |
|---|---|
| ![approval](docs/approval.png) | ![usage](docs/usage.png) |

## Platform notes and limitations

- **Windows, Linux, and macOS** share the coding agent, MCP, plugins, jobs, sessions, and Android remote host. macOS adds native desktop, accessibility, OCR, clipboard, and Office adapters; see the Mac acceptance checklist above.
  - Commands run in PowerShell on Windows and bash on Linux/macOS.
  - Process trees are stopped with `taskkill /T` on Windows and process groups on Linux/macOS.
  - Keys use DPAPI on Windows and the desktop keyring on Linux, and Keychain on macOS. Without OS encryption, Forge refuses to store keys rather than store them in plaintext.
- **Android** is a remote control. Nothing runs on the phone. Background notifications need Tailscale connectivity to the PC, and battery optimisation can delay them; the app says when.
- **Plugins:** Forge runs the documented plugin formats listed in [docs/plugins.md](docs/plugins.md). Claude Code-only parts are listed as unsupported for each plugin instead of being silently ignored. These include output styles, status lines, non-command hooks, the `Notification`/`PreCompact`/`SessionEnd` events, and inline `` !`…` `` shell in commands.
- **Costs** are estimates from published prices. Forge cannot read your Anthropic credit balance.
- **Quitting Forge** stops running commands and subagents and records them as interrupted; you can retry them after the restart.

## Develop

```bash
npm install
npm run dev          # Electron + Vite with hot reload
npm run typecheck
npm test             # unit tests (agent loop, subagents, worktrees, jobs, MCP/OAuth/K2 mock gateway, plugins, profiles, questions, phone server)
npm run test:e2e     # drives the real app against a local mock of the Messages API (use xvfb-run on Linux)
npm run test:gateway # optional: checks a real MCP gateway you configure via FORGE_TEST_GATEWAY_* (see docs/mcp.md)
npm run dist:win     # build the NSIS installer and portable EXE (on Windows)
npm run build:engine:mac # freeze the bundled engine on Intel macOS (Python 3.12 for development only)
npm run dist:mac     # build the Intel DMG/ZIP on macOS
npm run dist:linux   # build the AppImage and .deb (on Linux)
npm run test:e2e:mobile  # pairs the phone web app (in Chromium at a phone size) with the real desktop app
npm run android:apk  # build the Android APK (needs JDK 21 and the Android SDK; ANDROID_HOME set)
```

Stack: Electron 44, React 19, TypeScript, Vite (electron-vite), and the official `@anthropic-ai/sdk` and `openai` SDKs.

- `src/main/agent/agent.ts`: the agent loop.
- `src/main/agent/tools.ts`: the tools.
- `src/main/agent/subagents.ts`, `coord.ts`, `worktree.ts`: subagents, write coordination, rate-limit back-off and git worktrees.
- `src/main/agent/jobs.ts`, `exec.ts`: the background job manager and process supervisor.
- `src/main/mcp`: the MCP client, OAuth and the encrypted server store.
- `src/main/plugins`: marketplaces, plugin components and hooks.
- `src/main/store`: settings, API profiles (with the legacy-key migration), sessions, subagents and the usage ledger.
- `src/renderer/src`: the UI (shared by the desktop and Android apps).
- `src/main/remote`: phone access (Tailscale detection, pairing, device tokens, the HTTP/WebSocket server).
- `src/renderer/src/remote` + `src/renderer/src/mobile-main.tsx`: the Android app's connection to the PC. The Android shell is a Capacitor project in `mobile/android`.

CI (`.github/workflows/release.yml`) does the following on every push:

- Runs the tests on Linux and on Windows, including the phone-to-PC end-to-end test.
- Builds both Windows executables, smoke-tests the packaged `Forge.exe` and uploads the executables as artifacts.
- Builds the Linux AppImage and .deb, smoke-tests the packaged app and uploads them as artifacts.
- Builds the Intel Mac DMG and ZIP, verifies the bundled native runtime, and smoke-tests the packaged app with real Keychain storage.
- Builds the Android APK (`Forge-Android-<version>.apk`) and uploads it as an artifact.
- On `main`, also publishes a GitHub Release `v1.0.<run>` with the installer, the portable EXE, the AppImage, the .deb, the Mac DMG/ZIP and the APK.

To trigger a fresh release build, merge a pull request into `main`; the workflow runs on pushes to that branch.
