#!/usr/bin/env python3
"""Resolve/hash the Mac wheel closure; works on Linux as well as macOS."""
from __future__ import annotations

import email
import hashlib
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

root = Path(__file__).resolve().parents[2]
source = root / 'resources' / 'computer-use-macos'
with tempfile.TemporaryDirectory(prefix='forge-mac-lock-') as directory:
    subprocess.run([
        sys.executable, '-m', 'pip', 'download', '--only-binary=:all:',
        '--platform', 'macosx_13_0_x86_64', '--python-version', '312',
        '--implementation', 'cp', '--abi', 'cp312', '--dest', directory,
        '-r', str(source / 'requirements-macos.txt')
    ], check=True)
    rows = []
    for path in Path(directory).glob('*.whl'):
        with zipfile.ZipFile(path) as wheel:
            filename = next(n for n in wheel.namelist() if n.endswith('.dist-info/METADATA'))
            metadata = email.message_from_bytes(wheel.read(filename))
        with path.open('rb') as handle:
            sha = hashlib.file_digest(handle, 'sha256').hexdigest()
        rows.append((metadata['Name'], metadata['Version'], sha))
    header = (
        '# Fully resolved Intel macOS 13 / CPython 3.12 wheels, including build tools.\n'
        '# Regenerate with build/macos/lock_requirements.py after changing requirements-macos.txt.\n'
        '# Download for macosx_13_0_x86_64 first; installation uses that exact wheelhouse.\n'
    )
    body = ''.join(f'{name}=={version} --hash=sha256:{sha}\n' for name, version, sha in sorted(rows, key=lambda r: r[0].lower()))
    (source / 'requirements-macos.lock').write_text(header + body)
    print(f'Locked {len(rows)} compatible wheels in resources/computer-use-macos/requirements-macos.lock')
