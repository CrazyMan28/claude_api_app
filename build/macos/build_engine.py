#!/usr/bin/env python3
"""Build Forge's self-contained Intel Mac engine. Run on macOS, never cross-freeze.

Only generated paths are modified: .tmp/macos-engine and the helper/manifest in
resources/computer-use-macos. The server uses Forge's writable user-data directory.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / "resources" / "computer-use-macos"
WORK = ROOT / ".tmp" / "macos-engine"
APP_NAME = "Forge Computer Use.app"


def run(*args: str | Path, **kwargs) -> None:
    subprocess.run([str(a) for a in args], check=True, cwd=ROOT, **kwargs)


def digest(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def main() -> None:
    if sys.platform != "darwin" or platform.machine() != "x86_64":
        raise SystemExit("Build the Intel engine on an Intel Mac (GitHub runner: macos-15-intel).")
    if sys.version_info[:2] != (3, 12):
        raise SystemExit("Use Python 3.12 to build the locked Mac runtime.")
    if not (SOURCE / "server_macos.py").is_file():
        raise SystemExit("Missing Mac engine entrypoint: resources/computer-use-macos/server_macos.py")
    WORK.mkdir(parents=True, exist_ok=True)
    venv = WORK / "venv"
    if venv.exists():
        shutil.rmtree(venv)
    run(sys.executable, "-m", "venv", venv)
    py = venv / "bin" / "python"
    wheelhouse = WORK / "wheels"
    if wheelhouse.exists():
        shutil.rmtree(wheelhouse)
    # Download against the oldest supported OS even when the CI host is newer.
    # This avoids pip preferring a macOS 14+ wheel for the same pinned version.
    lock = SOURCE / "requirements-macos.lock"
    run(py, "-m", "pip", "download", "--disable-pip-version-check", "--require-hashes",
        "--only-binary=:all:", "--platform", "macosx_13_0_x86_64", "--python-version", "312",
        "--implementation", "cp", "--abi", "cp312", "--dest", wheelhouse, "-r", lock)
    run(py, "-m", "pip", "install", "--disable-pip-version-check", "--require-hashes",
        "--no-index", "--find-links", wheelhouse, "-r", lock)
    run(py, "-m", "pip", "check")
    # Build-time wheels can load frameworks dynamically; PyInstaller's explicit
    # hidden-import list in the spec keeps the frozen runtime self-contained.
    env = {**os.environ, "MACOSX_DEPLOYMENT_TARGET": "13.0", "PYTHONHASHSEED": "0",
           "PYINSTALLER_STRICT_BUNDLE_CODESIGN_ERROR": "1", "PYINSTALLER_VERIFY_BUNDLE_SIGNATURE": "1"}
    run(py, "-m", "PyInstaller", "--clean", "--noconfirm", "--distpath", WORK / "dist",
        "--workpath", WORK / "freeze", ROOT / "build" / "macos" / "engine.spec", env=env)
    bundle = SOURCE / APP_NAME
    if bundle.exists():
        shutil.rmtree(bundle)
    shutil.copytree(WORK / "dist" / APP_NAME, bundle, symlinks=True)
    # Normalize nested code before hashing it: vendor Python/framework Team IDs
    # must not survive beside an ad-hoc hardened bootloader.
    run(sys.executable, ROOT / "build/macos/sign_engine.py", bundle)
    run("/usr/bin/codesign", "--verify", "--deep", "--strict", bundle)
    run(sys.executable, ROOT / "build" / "macos" / "verify_artifacts.py", "--bundle", bundle)
    probe_env = {**os.environ, "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
    for key in list(probe_env):
        if key in {"PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV"} or key.startswith("DYLD_"):
            probe_env.pop(key, None)
    probe = subprocess.run([str(bundle / "Contents" / "MacOS" / "Forge Computer Use"), "--self-test"],
                           env=probe_env, capture_output=True, text=True, timeout=60)
    if probe.returncode:
        raise RuntimeError(f"Frozen helper self-test failed: {probe.stderr}")
    report = json.loads(probe.stdout)
    if report.get("ok") is not True or report.get("platform") != "darwin" or report.get("tool_count", 0) < 96 or report.get("native_callback") is not True:
        raise RuntimeError(f"Frozen helper reported an incomplete tool registry: {report}")
    print(f"Frozen helper self-test passed ({report['tool_count']} tools, native callback, minimal PATH)")

    files = {p.relative_to(bundle).as_posix(): digest(p)
             for p in sorted(bundle.rglob("*")) if p.is_file() and not p.is_symlink()}
    sources = {p.relative_to(ROOT).as_posix(): digest(p) for p in sorted(SOURCE.glob("*.py"))}
    for filename in ("requirements-macos.txt", "requirements-macos.lock"):
        sources[f"resources/computer-use-macos/{filename}"] = digest(SOURCE / filename)
    for filename in ("engine.spec", "helper.entitlements.plist", "sign_engine.py", "build_engine.py", "verify_artifacts.py"):
        sources[f"build/macos/{filename}"] = digest(ROOT / "build/macos" / filename)
    for directory in (ROOT / "resources" / "computer-use" / "computer_use_mcp", ROOT / "resources" / "forge-engine"):
        for p in sorted(directory.rglob("*.py")):
            sources[p.relative_to(ROOT).as_posix()] = digest(p)
    dependencies = json.loads(subprocess.check_output(
        [str(py), "-m", "pip", "list", "--format=json", "--disable-pip-version-check"], text=True))
    manifest = {
        "schema": 1, "architecture": "x64", "minimumSystemVersion": "13.0",
        "bundle": APP_NAME, "executable": "Contents/MacOS/Forge Computer Use",
        "python": platform.python_version(), "dependencies": dependencies,
        "sources": sources, "files": files,
    }
    manifest["build"] = hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    (SOURCE / "engine-manifest.json").write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    print(f"Built {bundle} ({len(files)} verified files; build {manifest['build'][:12]})")


if __name__ == "__main__":
    main()
