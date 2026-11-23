"""macOS privacy permissions, always queried by the process doing the work.

No TCC database reads or writes. Only Apple's public preflight/request APIs are
used. A missing grant is not distinguishable from a never-requested grant for
Accessibility/Screen Recording, so we remember our own request attempts.
"""
from __future__ import annotations

import ctypes
from contextlib import nullcontext
import json
import os
from pathlib import Path
import sys
import threading

AUTOMATION_APPS = {
    "excel": "com.microsoft.Excel",
    "word": "com.microsoft.Word",
    "powerpoint": "com.microsoft.Powerpoint",
    "systemEvents": "com.apple.systemevents",
}
REQUEST_KINDS = {
    "accessibility", "screen", "automation-excel", "automation-word",
    "automation-powerpoint", "automation-system-events",
}
_LOCK = threading.RLock()


def owner() -> str:
    path = Path(sys.executable).resolve()
    for parent in path.parents:
        if parent.suffix == ".app":
            return str(parent)
    return str(path)


def _history_path() -> Path:
    root = os.environ.get("FORGE_CU_STATE_DIR")
    if not root:
        raise RuntimeError("Forge's private engine state directory was not supplied")
    return Path(root) / "permission-requests.json"


def _requested() -> set[str]:
    try:
        value = json.loads(_history_path().read_text(encoding="utf-8"))
        return set(x for x in value if isinstance(x, str)) if isinstance(value, list) else set()
    except (OSError, ValueError, RuntimeError):
        return set()


def _record(kind: str) -> None:
    with _LOCK:
        path = _history_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        values = _requested() | {kind}
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(sorted(values)), encoding="utf-8")
        temp.chmod(0o600)
        temp.replace(path)


def _native() -> None:
    if sys.platform != "darwin":
        raise RuntimeError("macOS privacy APIs require macOS")


def _accessibility(prompt: bool = False) -> bool:
    _native()
    import ApplicationServices as AX
    return bool(AX.AXIsProcessTrustedWithOptions({AX.kAXTrustedCheckOptionPrompt: prompt}))


def _screen(prompt: bool = False) -> bool:
    _native()
    import Quartz
    if Quartz.CGPreflightScreenCaptureAccess():
        return True
    return bool(Quartz.CGRequestScreenCaptureAccess()) if prompt else False


class _AEDesc(ctypes.Structure):
    # AEDataModel.h declares AEDesc under #pragma pack(push, 2), including LP64.
    _pack_ = 2
    _fields_ = [("descriptorType", ctypes.c_uint32), ("dataHandle", ctypes.c_void_p)]


def _ostype(value: str) -> int:
    return int.from_bytes(value.encode("ascii"), "big")


def _automation_permission(bundle_id: str, prompt: bool) -> int:
    """OSStatus from the public Apple Events consent preflight (no app launch)."""
    _native()
    ae = ctypes.CDLL("/System/Library/Frameworks/CoreServices.framework/CoreServices")
    ae.AECreateDesc.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_long, ctypes.POINTER(_AEDesc)]
    ae.AECreateDesc.restype = ctypes.c_int16
    ae.AEDisposeDesc.argtypes = [ctypes.POINTER(_AEDesc)]
    ae.AEDisposeDesc.restype = ctypes.c_int16
    ae.AEDeterminePermissionToAutomateTarget.argtypes = [
        ctypes.POINTER(_AEDesc), ctypes.c_uint32, ctypes.c_uint32, ctypes.c_ubyte,
    ]
    ae.AEDeterminePermissionToAutomateTarget.restype = ctypes.c_int32
    raw = bundle_id.encode("utf-8")
    address = _AEDesc()
    err = ae.AECreateDesc(_ostype("bund"), raw, len(raw), ctypes.byref(address))
    if err:
        raise RuntimeError(f"Unable to prepare Automation permission request ({err})")
    try:
        return int(ae.AEDeterminePermissionToAutomateTarget(
            ctypes.byref(address), _ostype("****"), _ostype("****"), int(prompt)))
    finally:
        ae.AEDisposeDesc(ctypes.byref(address))


def automation_status(name: str, prompt: bool = False) -> str:
    if name not in AUTOMATION_APPS:
        raise ValueError("Unknown Automation application")
    code = _automation_permission(AUTOMATION_APPS[name], prompt)
    if code == 0:
        return "granted"
    if code == -1743:  # errAEEventNotPermitted
        return "denied"
    if code in (-1744, -600):  # needs user consent / application is not running
        return "not_determined"
    return "restricted"


def application_installed(name: str) -> bool:
    if name not in AUTOMATION_APPS:
        raise ValueError("Unknown Automation application")
    _native()
    from AppKit import NSWorkspace
    return NSWorkspace.sharedWorkspace().URLForApplicationWithBundleIdentifier_(AUTOMATION_APPS[name]) is not None


def _grant_state(granted: bool, kind: str, requested: set[str]) -> str:
    return "granted" if granted else "denied" if kind in requested else "not_determined"


def status() -> dict:
    _native()
    if sys.platform == "darwin":
        import objc
        pool = objc.autorelease_pool()
    else:
        pool = nullcontext()  # pure permission-state tests substitute native probes
    with pool:
        requested = _requested()
        return {
            "owner": owner(),
            "accessibility": _grant_state(_accessibility(), "accessibility", requested),
            "screen": _grant_state(_screen(), "screen", requested),
            "automation": {name: automation_status(name) for name in AUTOMATION_APPS},
            "applications": {name: application_installed(name) for name in ("excel", "word", "powerpoint")},
        }


def request(kind: str) -> dict:
    if kind not in REQUEST_KINDS:
        raise ValueError("Unknown macOS permission request")
    _native()
    _record(kind)
    if kind == "accessibility":
        _accessibility(prompt=True)
    elif kind == "screen":
        _screen(prompt=True)
    else:
        name = kind.removeprefix("automation-")
        if name == "system-events":
            name = "systemEvents"
        if not application_installed(name):
            raise RuntimeError(f"Install {name} before requesting its Automation permission")
        # AEDeterminePermissionToAutomateTarget cannot ask about a stopped app.
        # Launch only this explicitly requested, allowlisted target before prompting.
        from AppKit import NSWorkspace
        workspace = NSWorkspace.sharedWorkspace()
        app_url = workspace.URLForApplicationWithBundleIdentifier_(AUTOMATION_APPS[name])
        if app_url is not None:
            launched, error = workspace.launchApplicationAtURL_options_configuration_error_(app_url, 0x200, {}, None)
            if launched is None or error is not None:
                raise RuntimeError(f"Unable to launch {name} for Automation permission: {error}")
            import time
            end = time.monotonic() + 5
            while not launched.isFinishedLaunching() and time.monotonic() < end:
                time.sleep(0.05)
        automation_status(name, prompt=True)
    return status()


def require_accessibility() -> None:
    if not _accessibility():
        raise PermissionError(
            "Accessibility permission is required. In Forge → Settings → Computer use, "
            "grant Accessibility to the displayed Forge/helper application, then retry.")


def require_screen() -> None:
    if not _screen():
        raise PermissionError(
            "Screen Recording permission is required. In Forge → Settings → Computer use, "
            "grant Screen Recording to the displayed Forge/helper application, then restart the engine.")
