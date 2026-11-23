# Forge on macOS

The Mac build targets **Intel x64 Macs running macOS 13 Ventura or newer**, including
2019 Intel Macs. Sonoma 14 is the primary physical-machine acceptance target. The
computer-use engine and its Python runtime are bundled in the download; installing
Python, uv, or Homebrew is not required to use that engine.

## Install from GitHub Releases

1. Download `Forge-<version>-mac-x64.dmg` from the repository's Releases page.
2. Open the disk image and drag **Forge** into **Applications**. Eject the disk image.
3. Open Forge from Applications. The build is ad-hoc signed, without an Apple Developer
   ID or notarization. If macOS blocks the initial launch, open **System Settings →
   Privacy & Security → Open Anyway**, then confirm opening Forge.
4. Add your Anthropic API key, select a project, and start a session.

The ZIP contains the same `Forge.app`; extract it into Applications before launching.
`Forge-mac-x64-SHA256SUMS.txt` contains SHA-256 hashes of both downloads. In the download
directory, `shasum -a 256 -c Forge-mac-x64-SHA256SUMS.txt` verifies them.

See Apple's [instructions for opening an unidentified developer's app](https://support.apple.com/en-us/102445).
Managed Macs can have policies that prevent this override; the build does not change
Gatekeeper settings or remove quarantine automatically.

## Enable computer use

In **Settings → Computer use**, enable the engine and follow the permission controls:

- **Accessibility** allows mouse/keyboard input and reading or acting on native controls.
- **Screen Recording** allows screenshots, OCR, and visual screen-change detection.
- **Automation** is requested for the particular application being controlled, such as
  Microsoft Excel, Word, PowerPoint, or System Events.

The settings panel identifies the process that needs access. Depending on macOS's
responsible-process attribution, that may be Forge or **Forge Computer Use**, the
helper inside Forge's app bundle. Grant the named item in System Settings, then use
the permission refresh/retry control. macOS may require restarting the app after
changing Screen Recording access. Granting permission to a Terminal Python process
does not grant it to the installed helper.

Install the Forge browser extension using the existing **Browser extension** controls.
Chrome, Edge, Brave, and Chromium app bundles are discovered in Applications and your
user Applications folder. Pair the extension using Forge's one-time code. The extension
continues to use the authenticated local browser bridge.

Native Office tools require the corresponding licensed Office for Mac applications.
Git operations require Git; project commands and local MCP servers still require their
own runtimes and dependencies. Forge's PATH discovery supports tools installed through
the login shell and common Homebrew locations even when Forge is opened from Finder.

## Mac behavior

- Use Command-N for a session, Command-comma for settings, and Command-B for the side panel.
- The red close button hides the window while agents, streams, commands, and phone access
  continue. Click Forge in the Dock to reopen it. Command-Q explicitly quits and stops
  owned commands and the engine.
- Commands and command hooks use bash. Native mouse/keyboard tools distinguish Command,
  Option, and Control. Printable shortcuts follow the active keyboard layout, including
  layouts that change while Command is held.
- API keys and MCP secrets use the macOS Keychain through Electron `safeStorage`.
- Workspace names assigned by Forge are Forge aliases for Spaces. They do not rename
  Apple's labels in Mission Control.
- The Android companion can connect to the Mac host over Tailscale. This release does
  not add an iOS application.

## Upgrade and troubleshooting

Quit Forge, replace the app in Applications with the new version, then reopen it.
User data stays in Electron's existing application-data directory. The app bundle
contains read-only code; engine state, pairing configuration, logs, and credentials
remain outside it. Do not delete the user-data directory when updating.

Unsigned/ad-hoc updates can require renewed macOS permission approval. If desktop
control stops working, inspect the permission status, remove a stale permission entry
if macOS shows one, add the current app/helper, and retry. A missing Office application,
denied permission, occupied engine port, or disconnected extension is reported in
settings or the tool result rather than reported as a successful action.

Use **Settings → Computer use → Copy log** to copy the complete engine log to the
clipboard when reporting a startup failure. An error containing **different Team IDs**
or **Failed to load Python shared library** indicates a broken bundled-runtime build.
Install a build containing the helper-signing fix, or rebuild from updated source;
installing system Python or granting desktop permissions cannot repair that bundle.
The doctor now checks the helper's library-loading and callback-memory entitlements
and signatures. Release verification starts the actual helper after extracting both
the DMG and ZIP.

## Build and test

### Build and install on a friend's Intel Mac

Use a real Intel Mac running macOS 13 or newer, including the 2019 Intel models.
Apple Silicon and Rosetta build sessions are not supported. Your friend needs access
to this private repository to obtain the source. Select `main` in GitHub and
download/extract **Code → Download ZIP**, or:

```bash
git clone --branch main https://github.com/CrazyMan28/claude_api_app.git
cd claude_api_app
bash scripts/macos-install.sh --fix
```

A source ZIP works without Git metadata. The script always
uses its own repository directory, so it also works when invoked by an absolute path.
Double-click **Build Forge for Mac.command** for the same build/install flow; its
Terminal window waits for Return to keep errors readable.

The installer checks the Intel hardware and macOS version, Node 22+ with npm, Python
**3.12**, and Xcode Command Line Tools. It selects Python 3.12 privately even if your
usual `python3` is newer. With `--fix`, it can start Apple's Command Line Tools installer
and install missing Node/Python packages through an **existing** Homebrew installation.
Finish Apple's installer and rerun the command if prompted. It does not run a remote
Homebrew installer or hidden `sudo`, or change global PATH/shell configuration.

For manual prerequisite setup:

```bash
xcode-select --install
brew install node@22 python@3.12
```

If Homebrew is absent, follow [Homebrew's setup instructions](https://brew.sh/) yourself,
or use the official [Node installer](https://nodejs.org/) and
[Python 3.12 macOS installer](https://www.python.org/downloads/macos/). For other build
commands, this optional PATH setting affects only the current Terminal session:

```bash
export PATH="/usr/local/opt/node@22/bin:/usr/local/opt/python@3.12/libexec/bin:$PATH"
```

The script runs `npm ci`, typechecking, JavaScript tests, the full Intel app/DMG/ZIP
build, and the native Python tests. It verifies binary architecture, minimum OS,
signatures, engine file hashes, and download checksums before installing. The first
build needs internet access and can take several minutes.

Quit Forge using **Forge → Quit Forge** before installation; the installer refuses to
replace a running app rather than stopping active jobs. It stages and verifies the new
app in `~/Applications`, keeps an existing app as `Forge-previous-<id>.app`, and restores
it if replacement verification fails. Sessions, settings, and Keychain credentials are
untouched. Remove the previous app manually only after confirming the new one works.
The app is ad-hoc signed: if macOS blocks it, use **Privacy & Security → Open Anyway**.
Grant computer-use permissions through the normal macOS prompts described above.

```bash
bash scripts/macos-install.sh --doctor             # diagnose without changing files
bash scripts/macos-install.sh --doctor --fix       # repair prerequisites/dependencies only
bash scripts/macos-install.sh --build-only --fix   # build DMG/ZIP; do not install
```

The doctor checks repository/lock files, installed direct Node dependencies, the
existing Python build environment, and any existing helper/app/checksum files. Repair
reinstalls repository Node dependencies from the lock and removes a corrupt generated
Python build environment so the next build can recreate it. It reports corrupt or
ambiguous app outputs for a normal `--fix` rebuild; it does not install an app in doctor
mode. Normal builds discard only the old generated `dist/mac*/Forge.app` candidates,
keeping other platform outputs and existing installers. Symlinked generated/output
or installation paths are rejected before replacement or cleanup.

These repairs cannot override network policies, free disk space, approve Gatekeeper
or privacy permissions, or fix a damaged macOS installation. The script does not alter
TCC databases, remove quarantine, erase app data, or automatically kill Forge processes.
Set `FORGE_BUILD_NO_PAUSE=1` to suppress the Finder launcher's final pause when unattended.

### Develop and run the test suites

Use an Intel Mac with Python 3.12, Node 22, and Xcode Command Line Tools for development:

```bash
npm ci
npm run build:engine:mac
npm run dev
```

`build:engine:mac` creates an isolated build environment under `.tmp/macos-engine`,
downloads the hash-locked CPython 3.12/macOS 13 Intel wheels, and freezes the helper.
It generates `resources/computer-use-macos/Forge Computer Use.app` and
`resources/computer-use-macos/engine-manifest.json`; neither is committed to Git.
The manifest records exact dependency versions, source digests, and bundled file hashes.

```bash
npm run typecheck
npm test
.tmp/macos-engine/venv/bin/python -m unittest discover -s tests/macos -p 'test_*.py'
npm run dist:mac
node e2e/packaged-smoke.mjs
node e2e/packaged-engine.e2e.mjs
node e2e/packaged-jobs.e2e.mjs
```

CI uses `macos-15-intel`, explicitly packages x64, checks every bundled Mach-O Intel
slice's minimum OS, verifies ad-hoc signatures and the helper integrity manifest, and
generates DMG/ZIP checksums. The helper smoke test runs with a minimal PATH and verifies
the actual MCP tool list against the Windows/common baseline without requesting TCC
permissions. Native desktop input and Office acceptance must also be completed on a
real Mac using [the parity checklist](macos-parity.md).

The private helper retains hardened runtime with two process-scoped exceptions in
`build/macos/helper.entitlements.plist`:

- `disable-library-validation` lets its consistently ad-hoc-signed private Python
  framework and extensions load without a Developer Team ID.
- `allow-unsigned-executable-memory` permits the Intel system-libffi callback
  trampolines used by PyObjC. The pinned PyObjC 11.1 implementation uses system
  `ffi_closure_alloc` on macOS 10.15 and newer (see `Modules/objc/libffi_extra.m` in
  [the exact 11.1 source archive](https://files.pythonhosted.org/packages/e8/e9/0b85c81e2b441267bca707b5d89f56c2f02578ef8f3eafddf0e0c0b8848c/pyobjc_core-11.1.tar.gz)).
  Apple's [Intel libffi configuration](https://github.com/apple-oss-distributions/libffi/blob/72e95a49029b75b2a0de094477f8410a32013c87/darwin/include/fficonfig_x86_64.h#L18-L28)
  enables writable/executable allocation and disables both static trampoline modes.
  Its [allocator](https://github.com/apple-oss-distributions/libffi/blob/72e95a49029b75b2a0de094477f8410a32013c87/src/closures.c#L917-L960)
  requests executable `mmap` without `MAP_JIT`, with an unsigned file-mapping fallback;
  `allow-jit` alone cannot authorize that allocation.

These exceptions apply only to the nested helper, not the parent app or macOS security
settings. Verification checks the actual executable's entitlements and every bundled
Mach-O signature. The frozen self-test invokes a real Objective-C block callback, and
both distributed archives are extracted and tested outside their build paths. Hosted
CI does not replace testing the downloaded build on an Intel Mac with normal SIP/AMFI
and privacy protections enabled.

With licensed Excel, Word, and PowerPoint installed, the opt-in Office tests create
fresh documents, verify edits and readback, and export each supported format:

```bash
FORGE_NATIVE_OFFICE_TESTS=1 .tmp/macos-engine/venv/bin/python -m unittest discover -s tests/macos -p test_office.py
```

Run these in an interactive Mac session and approve the per-app Automation requests.
Development Python and the packaged helper have separate privacy identities; repeat
the Office scenarios through the installed Forge app to verify its permission attribution.

To update Python dependencies, change `requirements-macos.txt`, run
`python3 build/macos/lock_requirements.py`, review the generated lock, and repeat the
Mac build and acceptance tests. The locking script can resolve Mac wheels on Linux.

## Validation status

The Linux development workspace can validate source contracts, syntax, Python helper
logic, and cross-platform application tests. It cannot prove Mac permission attribution,
native framework behavior, Office automation, or a downloaded DMG's first-launch flow.
Do not describe the Mac port as fully verified until the checklist has evidence from
the actual downloaded app on the Intel Mac. A passing package build is only one check.
