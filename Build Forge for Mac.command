#!/bin/bash
# Finder launcher; all setup/install behavior is shared with the documented CLI.
ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)" || exit 1
bash "$ROOT/scripts/macos-install.sh" --fix "$@"
status=$?
if [[ "${FORGE_BUILD_NO_PAUSE:-0}" != 1 && -t 0 && -t 1 ]]; then
  read -r -p 'Press Return to close this launcher...' _ || true
fi
exit "$status"
