#!/usr/bin/env bash
# Re-vendor Cindro's computer-use engine, its Windows shim and the Chrome extension into
# resources/. The files are copied unchanged; Forge never edits them.
#   scripts/sync-computer-use.sh /path/to/cindro
set -euo pipefail
SRC="${1:?usage: $0 /path/to/cindro}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST="$ROOT/resources"
copy() { # copy <from> <to> [tar --exclude patterns...]
  local from="$1" to="$2"; shift 2
  rm -rf "$to"; mkdir -p "$to"
  local ex=(--exclude=__pycache__ --exclude='*.pyc' --exclude=.venv --exclude=.pytest_cache)
  for e in "$@"; do ex+=("--exclude=$e"); done
  tar -C "$from" "${ex[@]}" -cf - . | tar -C "$to" -xf -
}
copy "$SRC/computer-use" "$DEST/computer-use" ./tests ./systemd ./uv.lock ./extension
copy "$SRC/windows/engine" "$DEST/computer-use-windows" ./tests
copy "$SRC/extension" "$DEST/chrome-extension"
COMMIT="$(git -C "$SRC" rev-parse HEAD 2>/dev/null || echo unknown)"
cat > "$DEST/VENDORED.md" <<MD
# Vendored from Cindro

These folders are copied **unchanged** from the Cindro monorepo by \`scripts/sync-computer-use.sh\`.
Do not edit them here; change them in Cindro and re-run the script.

| Folder | Cindro source |
|---|---|
| \`computer-use/\` | \`computer-use/\` (the FastMCP engine; tests, systemd units and its old duplicate extension/ left out) |
| \`computer-use-windows/\` | \`windows/engine/\` (Win32 shim that runs the same engine on Windows) |
| \`chrome-extension/\` | \`extension/\` (MV3 "Computer Use Bridge" Chrome extension) |

Source commit: \`$COMMIT\`
MD
echo "synced from $SRC @ $COMMIT"
