#!/usr/bin/env python3
"""Local Mac build diagnosis and transactional user Applications installation."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import uuid

ROOT = Path(__file__).resolve().parents[2]
GENERATED = (
    '.tmp', '.tmp/macos-engine', '.tmp/macos-engine/venv', '.tmp/macos-engine/wheels',
    '.tmp/macos-engine/dist', '.tmp/macos-engine/dist/Forge Computer Use.app',
    '.tmp/macos-engine/freeze', '.tmp/macos-engine/freeze/engine',
    '.tmp/macos-launcher', '.tmp/macos-launcher/bin', '.tmp/macos-launcher/bin/python3',
    'node_modules', 'out', 'out/main', 'out/preload', 'out/renderer',
    'dist', 'dist/mac', 'dist/mac-x64', 'dist/mac/Forge.app', 'dist/mac-x64/Forge.app',
    'resources/computer-use-macos/Forge Computer Use.app',
    'resources/computer-use-macos/engine-manifest.json',
)


def safe_path(path: Path, boundary: Path) -> None:
    """Reject links on the path being replaced; internal app/framework links are valid."""
    path = Path(os.path.abspath(path))
    boundary = Path(os.path.abspath(boundary))
    relative = path.relative_to(boundary)
    cursor = boundary
    for part in ('', *relative.parts):
        cursor = cursor / part
        if cursor.is_symlink():
            raise RuntimeError(f'Refusing symlinked generated/install path: {cursor}')


def check_paths(root: Path) -> None:
    for name in GENERATED:
        safe_path(root / name, root)


def sha256(path: Path) -> str:
    with path.open('rb') as handle:
        return hashlib.file_digest(handle, 'sha256').hexdigest()


def check_sources(root: Path) -> None:
    required = ('package.json', 'package-lock.json', 'electron-builder.yml',
                'build/macos/build_engine.py', 'build/macos/verify_artifacts.py',
                'build/macos/sign_engine.py', 'build/macos/helper.entitlements.plist',
                'resources/computer-use-macos/server_macos.py',
                'resources/computer-use-macos/requirements-macos.txt',
                'resources/computer-use-macos/requirements-macos.lock',
                'resources/computer-use/PLAYWRIGHT-NOTICE.txt')
    for name in required:
        if not (root / name).is_file():
            raise RuntimeError(f'Missing repository file: {name}. Extract/clone the complete Mac branch again.')
    package = json.loads((root / 'package.json').read_text())
    lock = json.loads((root / 'package-lock.json').read_text())
    for field in ('dependencies', 'devDependencies', 'optionalDependencies'):
        if package.get(field, {}) != lock.get('packages', {}).get('', {}).get(field, {}):
            raise RuntimeError(f'package-lock.json does not match package.json ({field}); obtain matching source files.')
    locked = {}
    for line in (root / 'resources/computer-use-macos/requirements-macos.lock').read_text().splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        match = re.fullmatch(r'([\w.-]+)==([^\s]+) --hash=sha256:([0-9a-f]{64})', line)
        if not match:
            raise RuntimeError('The Mac Python lock contains an unpinned or unhashed dependency.')
        locked[match[1].lower().replace('_', '-')] = match[2]
    for line in (root / 'resources/computer-use-macos/requirements-macos.txt').read_text().splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        name, version = line.split('==', 1)
        if locked.get(name.lower().replace('_', '-')) != version:
            raise RuntimeError(f'The Python lock does not match the requirement for {name}. Obtain matching source files.')


def check_node_dependencies(root: Path) -> None:
    package = json.loads((root / 'package.json').read_text())
    lock = json.loads((root / 'package-lock.json').read_text())['packages']
    for name in {**package.get('dependencies', {}), **package.get('devDependencies', {})}:
        installed = root / 'node_modules' / name / 'package.json'
        if not installed.is_file() or json.loads(installed.read_text()).get('version') != lock.get(f'node_modules/{name}', {}).get('version'):
            raise RuntimeError(f'Node dependency missing/out of date: {name}. Run --doctor --fix or --fix.')


def verifier(root: Path):
    spec = importlib.util.spec_from_file_location('forge_artifact_verifier', root / 'build/macos/verify_artifacts.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def check_engine_files(directory: Path) -> None:
    manifest = json.loads((directory / 'engine-manifest.json').read_text())
    if manifest.get('schema') != 1 or manifest.get('bundle') != 'Forge Computer Use.app' or not manifest.get('files'):
        raise RuntimeError('Invalid bundled engine manifest; rebuild with --fix.')
    helper = directory / 'Forge Computer Use.app'
    if helper.is_symlink():
        raise RuntimeError('The helper app must not be a symlink.')
    for name, expected in manifest['files'].items():
        relative = Path(name)
        if relative.is_absolute() or '..' in relative.parts:
            raise RuntimeError('Invalid path in bundled engine manifest.')
        path = helper / relative
        if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(helper.resolve()) or sha256(path) != expected:
            raise RuntimeError(f'Bundled engine integrity check failed: {name}. Rebuild with --fix.')


def verify_app(root: Path, app: Path) -> None:
    verifier(root).verify_bundle(app)
    check_engine_files(app / 'Contents/Resources/computer-use-macos')


def verify_release(root: Path) -> Path:
    check_paths(root)
    version = json.loads((root / 'package.json').read_text())['version']
    wanted = {f'Forge-{version}-mac-x64.dmg', f'Forge-{version}-mac-x64.zip'}
    sums = root / 'dist/Forge-mac-x64-SHA256SUMS.txt'
    found = {}
    for line in sums.read_text().splitlines():
        match = re.fullmatch(r'([0-9a-f]{64})  ([^/\\]+)', line)
        if not match:
            raise RuntimeError('Invalid release checksum file; rebuild with --fix.')
        found[match[2]] = match[1]
    for name in wanted:
        artifact = root / 'dist' / name
        safe_path(artifact, root)
        if name not in found or not artifact.is_file() or sha256(artifact) != found[name]:
            raise RuntimeError(f'Download checksum failed: {name}. Rebuild with --fix.')
    candidates = [root / name for name in ('dist/mac/Forge.app', 'dist/mac-x64/Forge.app') if (root / name).is_dir()]
    if len(candidates) > 1:
        raise RuntimeError('Multiple Mac app outputs exist; run --fix to rebuild an unambiguous current app.')
    for app in candidates:
        if app.is_dir():
            info = plistlib.loads((app / 'Contents/Info.plist').read_bytes())
            if info.get('CFBundleShortVersionString') == version:
                verify_app(root, app)
                return app
    raise RuntimeError('No matching packaged Forge.app found. Run --fix to build it.')


def prepare_build(root: Path) -> None:
    """Discard only generated app candidates, never installers or other platforms."""
    check_paths(root)
    for name in ('dist/mac/Forge.app', 'dist/mac-x64/Forge.app'):
        app = root / name
        if app.exists():
            if not app.is_dir():
                raise RuntimeError(f'Expected a generated app directory: {app}')
            shutil.rmtree(app)


def forge_running() -> bool:
    result = subprocess.run(['pgrep', '-x', 'Forge'], capture_output=True, text=True, timeout=5)
    if result.returncode == 0:
        return True
    if result.returncode != 1:
        raise RuntimeError('Could not check running Forge processes; quit Forge and check pgrep availability.')
    # macOS truncates the process name used by pgrep. The 18-character helper
    # name exceeds that limit, so inspect its full bundled executable path.
    processes = subprocess.run(['ps', '-axww', '-o', 'command='], capture_output=True, text=True, timeout=5)
    if processes.returncode:
        raise RuntimeError('Could not check the running computer-use helper; quit Forge before installing.')
    helper = re.compile(r'(^|/)Forge Computer Use\.app/Contents/MacOS/Forge Computer Use(?:\s|$)')
    return any(helper.search(command) for command in processes.stdout.splitlines())


def install_app(root: Path, source: Path, applications: Path, *, check=None, running=None, copy=None) -> Path:
    check = check or (lambda path: verify_app(root, path))
    running = running or forge_running
    copy = copy or (lambda src, dst: subprocess.run(['ditto', str(src), str(dst)], check=True))
    target = applications / 'Forge.app'
    safe_path(target, applications.parent)
    if target.exists() and not target.is_dir():
        raise RuntimeError(f'Refusing to replace a non-app file: {target}')
    if running():
        raise RuntimeError('Forge is running. Use Forge → Quit Forge, wait for jobs to stop, then rerun. No process was killed.')
    check(source)
    applications.mkdir(parents=True, exist_ok=True)
    stage = applications / f'.Forge-install-{uuid.uuid4().hex}.app'
    backup = applications / f'Forge-previous-{uuid.uuid4().hex[:8]}.app'
    moved_old = False
    installed_new = False
    try:
        safe_path(stage, applications.parent)
        copy(source, stage)
        safe_path(stage, applications.parent)
        check(stage)
        if running():
            raise RuntimeError('Forge started during the build. Quit it, then rerun; the existing app is unchanged.')
        safe_path(target, applications.parent)
        if target.exists():
            safe_path(backup, applications.parent)
            target.rename(backup)
            moved_old = True
        stage.rename(target)
        installed_new = True
        check(target)
    except BaseException:
        if installed_new:
            safe_path(target, applications.parent)
            target.rename(stage)
        if moved_old:
            backup.rename(target)
        raise
    finally:
        if stage.exists() and not stage.is_symlink():
            safe_path(stage, applications.parent)
            shutil.rmtree(stage)
    if moved_old:
        print(f'Previous app preserved at: {backup}')
    print(f'Installed: {target}\nSessions, settings and Keychain credentials were not changed.')
    return target


def doctor(root: Path, fix: bool = False) -> int:
    errors = []
    check_paths(root)
    check_sources(root)
    for label, check in [('Node dependencies', lambda: check_node_dependencies(root))]:
        try:
            check()
            print(f'OK: {label}')
        except Exception as exc:
            errors.append(str(exc))
    venv = root / '.tmp/macos-engine/venv'
    if venv.exists():
        try:
            subprocess.run([str(venv / 'bin/python'), '-IB', '-m', 'pip', 'check'], check=True, capture_output=True, text=True, timeout=60)
            print('OK: generated Python build environment')
        except (OSError, subprocess.SubprocessError):
            if fix:
                safe_path(venv, root)
                shutil.rmtree(venv)
                print('Removed the corrupt generated Python build environment; the next build recreates it.')
            else:
                errors.append('Generated Python build environment is corrupt. Run --doctor --fix.')
    helper = root / 'resources/computer-use-macos/Forge Computer Use.app'
    if helper.exists():
        try:
            verifier(root).verify_bundle(helper)
            check_engine_files(helper.parent)
            print('OK: existing frozen engine')
        except Exception as exc:
            errors.append(f'Existing engine needs rebuilding with --fix: {exc}')
    if any((root / name).exists() for name in ('dist/mac/Forge.app', 'dist/mac-x64/Forge.app', 'dist/Forge-mac-x64-SHA256SUMS.txt')):
        try:
            verify_release(root)
            print('OK: existing app, DMG/ZIP checksums and engine manifest')
        except Exception as exc:
            errors.append(f'Build outputs need rebuilding with --fix: {exc}')
    else:
        print('INFO: no Mac app has been built yet. Run --fix to build and install it.')
    for error in errors:
        print(f'NEEDS ATTENTION: {error}', file=sys.stderr)
    return 1 if errors else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('preflight', 'doctor', 'install', 'verify', 'prepare-build'))
    parser.add_argument('--fix', action='store_true')
    args = parser.parse_args()
    try:
        check_paths(ROOT)
        check_sources(ROOT)
        if args.action == 'doctor':
            return doctor(ROOT, args.fix)
        if args.action == 'prepare-build':
            prepare_build(ROOT)
        if args.action in ('install', 'verify'):
            app = verify_release(ROOT)
            if args.action == 'install':
                install_app(ROOT, app, Path.home() / 'Applications')
    except Exception as exc:
        print(f'ERROR: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
