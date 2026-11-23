#!/bin/bash
# Intel Mac build/install and bounded, opt-in repair. No global PATH or user-data changes.
set -Eeuo pipefail
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
DOCTOR=0
FIX=0
BUILD_ONLY=0
for option in "$@"; do
  case "$option" in
    --doctor) DOCTOR=1 ;;
    --fix) FIX=1 ;;
    --build-only) BUILD_ONLY=1 ;;
    --help|-h)
      printf '%s\n' 'Usage: bash scripts/macos-install.sh [--doctor] [--fix] [--build-only]' \
        'Default: check, build, verify, and install into ~/Applications.' \
        '--doctor: diagnose only; --doctor --fix: repair prerequisites/dependencies only.' \
        '--fix: allow installing missing tools through existing Homebrew.' \
        '--build-only: build DMG/ZIP without installing Forge.'
      exit 0 ;;
    *) printf 'Unknown option: %s\n' "$option" >&2; exit 2 ;;
  esac
done
[[ "$DOCTOR" == 0 || "$BUILD_ONLY" == 0 ]] || { printf '%s\n' '--doctor and --build-only cannot be combined.' >&2; exit 2; }
trap 'printf "\nCommand failed at line %s. Run --doctor for diagnosis; no user data was removed.\n" "$LINENO" >&2' ERR
fail() { printf '\n%s\n' "$*" >&2; exit 1; }
guidance() {
  cat >&2 <<'HELP'
Required: a real Intel Mac with macOS 13+, Xcode Command Line Tools,
Intel Node 22+ with npm, and Intel Python 3.12.
  xcode-select --install
If Homebrew is already installed:
  brew install node@22 python@3.12
Without Homebrew, install it yourself from https://brew.sh/ or use the official
Node (https://nodejs.org/) and Python 3.12 (https://www.python.org/downloads/macos/)
installers. This script never runs a remote installer or hidden sudo command.
Optional PATH for this Terminal session only:
  export PATH="/usr/local/opt/node@22/bin:/usr/local/opt/python@3.12/libexec/bin:$PATH"
HELP
}
cd "$ROOT"
[[ "$(uname -s)" == Darwin ]] || fail 'This launcher requires macOS. Linux/Windows cannot build the Mac app.'
version="$(sw_vers -productVersion)"
major="${version%%.*}"
[[ "$major" =~ ^[0-9]+$ && "$major" -ge 13 ]] || fail "macOS 13+ is required; this Mac reports $version."
arm="$(sysctl -in hw.optional.arm64 2>/dev/null || true)"
translated="$(sysctl -in sysctl.proc_translated 2>/dev/null || true)"
if [[ "$(uname -m)" != x86_64 || "$arm" == 1 || "$translated" == 1 ]]; then
  fail 'This release targets real Intel Macs, including the 2019 Intel models. Apple Silicon and Rosetta build sessions are unsupported.'
fi
if ! xcode-select -p >/dev/null 2>&1 || ! xcrun --find clang >/dev/null 2>&1; then
  guidance
  if [[ "$FIX" == 1 ]]; then
    printf '\nOpening the Apple Command Line Tools installer. Finish it, then rerun this command.\n'
    xcode-select --install || true
  fi
  fail 'Xcode Command Line Tools are missing/not selected. Finish installation (or accept the Xcode license) before continuing.'
fi

# Finder does not load shell startup files. These adjustments affect this process only.
export PATH="$PATH:/usr/local/bin"
if [[ -x "/usr/local/opt/node@22/bin/node" ]]; then export PATH="/usr/local/opt/node@22/bin:$PATH"; fi
unset PYTHONHOME PYTHONPATH VIRTUAL_ENV
export PYTHONDONTWRITEBYTECODE=1
node_ready() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 &&
    node -e 'if (Number(process.versions.node.split(".")[0]) < 22 || process.arch !== "x64") process.exit(1)' >/dev/null 2>&1 && npm --version >/dev/null 2>&1
}
find_python() {
  BUILD_PYTHON=''
  for candidate in python3.12 /usr/local/opt/python@3.12/bin/python3.12 /Library/Frameworks/Python.framework/Versions/3.12/bin/python3.12 python3; do
    resolved="$(command -v "$candidate" 2>/dev/null || true)"
    if [[ -n "$resolved" && -x "$resolved" ]] && "$resolved" -I -c 'import platform, struct, sys; sys.exit(0 if sys.version_info[:2] == (3, 12) and platform.machine() == "x86_64" and struct.calcsize("P") == 8 else 1)' >/dev/null 2>&1; then
      BUILD_PYTHON="$resolved"
      return 0
    fi
  done
  return 1
}
missing=()
missing_count=0
if ! node_ready; then missing+=(node@22); missing_count=$((missing_count + 1)); fi
if ! find_python; then missing+=(python@3.12); missing_count=$((missing_count + 1)); fi
if [[ "$missing_count" -gt 0 && "$FIX" == 1 ]] && command -v brew >/dev/null 2>&1; then
  printf '\nInstalling missing prerequisites using your existing Homebrew: %s\n' "${missing[*]}"
  brew install "${missing[@]}"
  if [[ -x "/usr/local/opt/node@22/bin/node" ]]; then export PATH="/usr/local/opt/node@22/bin:$PATH"; fi
  hash -r
fi
if ! node_ready; then guidance; fail 'A working Intel/x64 Node 22+ installation with npm is required.'; fi
if ! find_python; then guidance; fail 'A working Intel/x64 Python 3.12 installation is required; newer default Python versions do not replace it.'; fi
printf '\nSystem prerequisites passed: macOS %s, Intel x64\n' "$version"
node --version
"$BUILD_PYTHON" --version
"$BUILD_PYTHON" -IB build/macos/local_install.py preflight

if [[ "$DOCTOR" == 1 ]]; then
  if [[ "$FIX" == 1 ]]; then
    printf '\nRepairing repository Node dependencies using the committed lock...\n'
    npm ci
    "$BUILD_PYTHON" -IB build/macos/local_install.py doctor --fix
  else
    "$BUILD_PYTHON" -IB build/macos/local_install.py doctor
  fi
  printf '\nDoctor complete. Build/install with: bash scripts/macos-install.sh --fix\n'
  exit 0
fi

# npm uses python3: select the checked runtime even when the default is 3.14.
mkdir -p .tmp/macos-launcher/bin
printf '#!/bin/bash\nexec %q "$@"\n' "$BUILD_PYTHON" > .tmp/macos-launcher/bin/python3
chmod +x .tmp/macos-launcher/bin/python3
export PATH="$ROOT/.tmp/macos-launcher/bin:$PATH"
export CSC_IDENTITY_AUTO_DISCOVERY=false
npm ci
npm run typecheck
npm test
"$BUILD_PYTHON" -IB build/macos/local_install.py prepare-build
npm run dist:mac
.tmp/macos-engine/venv/bin/python -IB -m unittest discover -s tests/macos -p 'test_*.py'
"$BUILD_PYTHON" -IB build/macos/local_install.py verify
if [[ "$BUILD_ONLY" == 1 ]]; then
  printf '\nValidated DMG, ZIP, and checksums: %s/dist\n' "$ROOT"
  open "$ROOT/dist" || printf 'Open the dist folder above manually.\n'
else
  "$BUILD_PYTHON" -IB build/macos/local_install.py install
  printf '\nOpening the installed app. If macOS blocks it, use System Settings → Privacy & Security → Open Anyway.\n'
  printf '%s\n' 'Enable computer use in Forge and grant Accessibility/Screen Recording/Automation when requested.'
  open "$HOME/Applications/Forge.app" || printf 'Open ~/Applications/Forge.app manually, using Open Anyway if macOS blocks it.\n'
fi
