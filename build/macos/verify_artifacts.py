#!/usr/bin/env python3
"""Check bundled Mach-O compatibility/integrity and write release SHA-256 sums."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
MACH_MAGICS = {b'\xfe\xed\xfa\xce', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xcf\xfa\xed\xfe',
               b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca', b'\xca\xfe\xba\xbf', b'\xbf\xba\xfe\xca'}


def version(value: str) -> tuple[int, ...]:
    parts = tuple(int(v) for v in value.split('.'))
    return (parts + (0, 0, 0))[:3]


def load_commands(path: Path) -> str:
    # otool treats a name ending in '(...)' as an archive member, even when
    # subprocess receives the path as one argument. Electron's GPU/Renderer
    # helper names have exactly that form. A safe alias preserves the actual
    # signed bytes while avoiding otool's filename grammar.
    with tempfile.TemporaryDirectory(prefix='forge-macho-verify-') as directory:
        alias = Path(directory) / 'binary'
        alias.symlink_to(path.resolve())
        return subprocess.check_output(['/usr/bin/otool', '-arch', 'x86_64', '-l', str(alias)], text=True)


def verify_bundle(bundle: Path) -> None:
    info = plistlib.loads((bundle / 'Contents' / 'Info.plist').read_bytes())
    if version(info.get('LSMinimumSystemVersion', '0')) > (13, 0, 0):
        raise RuntimeError(f'{bundle}: minimum OS exceeds macOS 13')
    checked = 0
    for path in sorted(bundle.rglob('*')):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open('rb') as handle:
            magic = handle.read(4)
        if magic not in MACH_MAGICS:
            continue
        arch = subprocess.check_output(['/usr/bin/lipo', '-archs', str(path)], text=True).split()
        if 'x86_64' not in arch:
            raise RuntimeError(f'{path}: missing Intel slice ({arch})')
        # Read only the Intel load commands; an optional ARM slice may legitimately
        # have a higher deployment target.
        load = load_commands(path)
        for block in re.split(r'(?m)^Load command \d+\s*$', load):
            match = re.search(r'(?m)^\s*cmd (LC_BUILD_VERSION|LC_VERSION_MIN_MACOSX)\s*$', block)
            if not match:
                continue
            field = 'minos' if match[1] == 'LC_BUILD_VERSION' else 'version'
            value = re.search(rf'(?m)^\s*{field}\s+(\d+(?:\.\d+)+)\s*$', block)
            if value and version(value[1]) > (13, 0, 0):
                raise RuntimeError(f'{path}: deployment target {value[1]} exceeds macOS 13')
        checked += 1
    if not checked:
        raise RuntimeError(f'{bundle}: no native executables found')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', str(bundle)], check=True)
    print(f'Verified Intel architecture, deployment target and signatures: {checked} Mach-O files in {bundle.name}')


def verify_manifest(bundle: Path) -> None:
    directory = bundle / 'Contents' / 'Resources' / 'computer-use-macos'
    manifest = json.loads((directory / 'engine-manifest.json').read_text())
    helper = directory / manifest['bundle']
    for name, expected in manifest['files'].items():
        path = helper / name
        if not path.is_file() or path.is_symlink():
            raise RuntimeError(f'Missing engine resource: {name}')
        with path.open('rb') as handle:
            actual = hashlib.file_digest(handle, 'sha256').hexdigest()
        if actual != expected:
            raise RuntimeError(f'Bundled engine integrity mismatch: {name}')
    print(f'Verified bundled engine manifest ({len(manifest["files"])} files)')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bundle', type=Path)
    args = parser.parse_args()
    if sys.platform != 'darwin':
        raise SystemExit('macOS is required to verify Mach-O binaries and signatures.')
    if args.bundle:
        verify_bundle(args.bundle)
        return
    bundles = sorted((ROOT / 'dist').glob('mac*/Forge.app'))
    if not bundles:
        raise SystemExit('No packaged Forge.app found under dist/mac*. Run npm run dist:mac.')
    for bundle in bundles:
        verify_bundle(bundle)
        verify_manifest(bundle)
    artifacts = sorted(p for p in (ROOT / 'dist').glob('Forge-*-mac-x64.*') if p.suffix in {'.dmg', '.zip'})
    if {p.suffix for p in artifacts} != {'.dmg', '.zip'}:
        raise SystemExit('Both Intel DMG and ZIP release artifacts are required.')
    lines = []
    for path in artifacts:
        with path.open('rb') as handle:
            lines.append(f'{hashlib.file_digest(handle, "sha256").hexdigest()}  {path.name}\n')
    (ROOT / 'dist' / 'Forge-mac-x64-SHA256SUMS.txt').write_text(''.join(lines))
    print('Wrote dist/Forge-mac-x64-SHA256SUMS.txt')


if __name__ == '__main__':
    main()
