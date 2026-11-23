#!/usr/bin/env python3
"""Sign/verify the private hardened Python helper, including its dlopen policy."""
from __future__ import annotations

import argparse
from pathlib import Path
import plistlib
import re
import subprocess
import sys

ENTITLEMENTS = Path(__file__).with_name('helper.entitlements.plist')
IDENTIFIER = 'com.crazyman28.forge.computeruse'
LIBRARY_VALIDATION = 'com.apple.security.cs.disable-library-validation'
CALLBACK_MEMORY = 'com.apple.security.cs.allow-unsigned-executable-memory'
MAGICS = {b'\xfe\xed\xfa\xce', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf', b'\xcf\xfa\xed\xfe',
          b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca', b'\xca\xfe\xba\xbf', b'\xbf\xba\xfe\xca'}


def binaries(bundle: Path) -> list[Path]:
    result = []
    for path in sorted(bundle.rglob('*')):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open('rb') as handle:
            if handle.read(4) in MAGICS:
                result.append(path)
    return result


def executable(bundle: Path) -> Path:
    info = plistlib.loads((bundle / 'Contents/Info.plist').read_bytes())
    if info.get('CFBundleIdentifier') != IDENTIFIER:
        raise RuntimeError(f'Refusing unexpected helper identity in {bundle}')
    name = info.get('CFBundleExecutable', '')
    if not name or Path(name).name != name:
        raise RuntimeError('Invalid helper executable name')
    return bundle / 'Contents/MacOS' / name


def normalize_signatures(bundle: Path) -> None:
    """Sign real Mach-O files and framework containers before sealing the app."""
    executable(bundle)
    # Never preserve a Python.org/vendor Team ID on one of the embedded modules.
    # No --deep signing: nested code is explicitly signed from the inside out.
    for path in sorted(binaries(bundle), key=lambda p: len(p.parts), reverse=True):
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none',
                        '--all-architectures', str(path)], check=True)
    frameworks = [p for p in bundle.rglob('*.framework') if p.is_dir() and not p.is_symlink()]
    for framework in sorted(frameworks, key=lambda p: len(p.parts), reverse=True):
        subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none',
                        '--all-architectures', str(framework)], check=True)
    subprocess.run(['/usr/bin/codesign', '--force', '--sign', '-', '--timestamp=none',
                    '--all-architectures', '--options', 'runtime', '--entitlements',
                    str(ENTITLEMENTS), str(bundle)], check=True)


def signature_details(path: Path) -> tuple[int, str, str]:
    result = subprocess.run(['/usr/bin/codesign', '--display', '--verbose=4', str(path)],
                            check=True, capture_output=True, text=True)
    output = result.stdout + '\n' + result.stderr
    flags = re.search(r'\bflags=(0x[0-9a-fA-F]+)', output)
    team = re.search(r'(?m)^TeamIdentifier=(.*)$', output)
    signature = re.search(r'(?m)^Signature=(.*)$', output)
    if not flags or not team or not signature:
        raise RuntimeError(f'Could not inspect the complete code signature: {path}')
    return int(flags[1], 16), team[1].strip(), signature[1].strip()


def verify_helper(bundle: Path) -> None:
    exe = executable(bundle)
    native = binaries(bundle)
    if exe not in native:
        raise RuntimeError('The helper executable is missing or is not Mach-O')
    for path in native:
        subprocess.run(['/usr/bin/codesign', '--verify', '--strict', '--all-architectures', str(path)], check=True)
        flags, team, signature = signature_details(path)
        if not flags & 0x2 or team != 'not set' or signature != 'adhoc':
            raise RuntimeError(f'Expected an ad-hoc, teamless helper binary: {path} (team={team}, signature={signature})')
    flags, _, _ = signature_details(exe)
    if not flags & 0x10000:
        raise RuntimeError('The helper must retain its explicitly configured hardened runtime')
    result = subprocess.run(['/usr/bin/codesign', '--display', '--entitlements', '-', '--xml', str(exe)],
                            check=True, capture_output=True)
    # XML is emitted on stdout; stderr contains codesign's executable diagnostics.
    entitlements = plistlib.loads(result.stdout)
    if entitlements.get(LIBRARY_VALIDATION) is not True:
        raise RuntimeError('Hardened ad-hoc Python helper lacks its required disable-library-validation entitlement')
    if entitlements.get(CALLBACK_MEMORY) is not True:
        raise RuntimeError('Hardened Intel Python helper lacks its required allow-unsigned-executable-memory entitlement for libffi callbacks')
    subprocess.run(['/usr/bin/codesign', '--verify', '--deep', '--strict', '--all-architectures', str(bundle)], check=True)
    print(f'Verified helper hardened runtime, library-loading/callback-memory entitlements and {len(native)} consistent ad-hoc signatures')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('bundle', type=Path)
    parser.add_argument('--verify', action='store_true')
    args = parser.parse_args()
    if sys.platform != 'darwin':
        raise SystemExit('macOS is required to sign or verify the helper.')
    if not args.verify:
        normalize_signatures(args.bundle)
    verify_helper(args.bundle)


if __name__ == '__main__':
    main()
