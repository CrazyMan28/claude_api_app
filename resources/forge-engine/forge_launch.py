"""Forge's launcher for the vendored computer-use engine.

Keeps Forge's engine fully separate from a Cindro install on the same machine
without editing the vendored sources:

- config (bearer token, host, port) comes from FORGE_CU_CONFIG_DIR instead of
  ~/.computer-use, so Forge has its own token and its own port;
- the engine's private state files (trust policies, logs, todos, ...) resolve
  under FORGE_CU_STATE_DIR instead of ~/.config/jarvis and ~/.local/share/jarvis,
  so Cindro's policies and data are never read or written;
- the Cindro daemon is never contacted (its token is looked up in Forge's
  private dir, where there is none);
- Cindro's Plan Mode gate is turned off. It asks Cindro's daemon whether the
  session is planning and fails CLOSED when the daemon can't be reached, which
  in Forge is always, so it blocked every write tool ("PLAN mode is active
  (unreachable)") even in auto-approve. Forge has no Cindro plan mode: its own
  approval mode governs every MCP call.

The XDG variables are only swapped while the engine's modules are imported
(they resolve their paths at import time); the originals are put back before
the server starts, so apps the engine launches see the user's real environment.

Usage: python forge_launch.py [path/to/server_windows.py]
"""

from __future__ import annotations

import os
import runpy
import sys
from pathlib import Path


def _private_env() -> dict[str, str | None]:
    state = Path(os.environ["FORGE_CU_STATE_DIR"])
    swap = {
        "XDG_CONFIG_HOME": str(state / "config"),
        "XDG_DATA_HOME": str(state / "data"),
    }
    for p in swap.values():
        Path(p).mkdir(parents=True, exist_ok=True)
    saved = {k: os.environ.get(k) for k in swap}
    os.environ.update(swap)
    return saved


def _restore(saved: dict[str, str | None]) -> None:
    for k, v in saved.items():
        if v is None:
            os.environ.pop(k, None)
        else:
            os.environ[k] = v


def _point_config() -> None:
    from computer_use_mcp import config

    d = Path(os.environ["FORGE_CU_CONFIG_DIR"])
    config.CONFIG_DIR = d
    config.CONFIG_FILE = d / "config.yaml"


# modules that resolve state paths at import time; imported explicitly in case the
# server only imports some of them lazily
_PATH_MODULES = ("agent_bus", "ask_bus", "browser_bridge", "policy", "saved_widgets", "selfheal", "tools_todo")


def _import_path_modules() -> None:
    import importlib

    for m in _PATH_MODULES:
        try:
            importlib.import_module(f"computer_use_mcp.{m}")
        except Exception:  # noqa: BLE001 — a module this platform cannot load is simply not used
            pass


def _jarvis_overrides() -> None:
    """The engine's own per-file overrides, for paths it resolves lazily (after the XDG swap
    is undone). jarvis-specific, so they stay set: no app the engine launches reads them."""
    state = Path(os.environ["FORGE_CU_STATE_DIR"])
    data = state / "data" / "jarvis"
    data.mkdir(parents=True, exist_ok=True)
    os.environ.update({
        "JARVIS_CONFIG_DIR": str(state / "jarvis-config"),
        "JARVIS_TRUST_POLICIES_FILE": str(state / "config" / "jarvis" / "trust_policies.json"),
        "JARVIS_PHONE_POLICY_FILE": str(state / "jarvis-config" / "phone_policy.json"),
        "JARVIS_AGENT_POINTER_LOG": str(data / "agent_pointer.jsonl"),
        "JARVIS_QUESTIONS_DIR": str(data / "questions"),
        "JARVIS_BG_JOBS_DIR": str(data / "bg_jobs"),
        "JARVIS_LSP_DIR": str(data / "lsp"),
        "JARVIS_TODOS_DIR": str(data / "todos"),
        "JARVIS_SAVED_WIDGETS": str(data / "saved_widgets.json"),
        "JARVIS_WIDGETS_LOG": str(data / "widgets.jsonl"),
        "JARVIS_WIDGET_JOBS": str(data / "widget_jobs"),
        "JARVIS_WIDGET_VIEWERS": str(data / "widget_viewers"),
        "JARVIS_WIDGET_SUPERVISOR_PID": str(data / "widget_supervisor.pid"),
    })


def _not_planning(sid: str | None = None) -> tuple[bool, str]:
    """Stand-in for policy._plan_status: Forge never runs in Cindro's Plan Mode."""
    return False, ""


def _forge_policy() -> None:
    """Disable the engine's daemon-backed Plan Mode gate (see the module docstring).

    The gate looks _plan_status up as a module global on every call, so replacing it
    here takes effect without editing the vendored policy.py. The trust-policy gate
    (Forge's private, empty rules file) and the command scanner stay as they are."""
    try:
        from computer_use_mcp import policy
    except Exception:  # noqa: BLE001 — no policy module, nothing to gate
        return
    policy._plan_status = _not_planning
    policy._PLAN_CACHE.clear()


def _exit_with_parent() -> None:
    """Exit as soon as Forge (FORGE_PARENT_PID) is gone, however it went.

    Without this, an engine whose Forge quit uncleanly or crashed (on Windows nothing
    kills a child when its parent dies, and the venv's python.exe is only a redirector
    in front of the real interpreter) keeps holding Forge's port, and the next Forge
    finds the port "in use by another program"."""
    import threading

    try:
        ppid = int(os.environ.get("FORGE_PARENT_PID") or 0)
    except ValueError:
        ppid = 0
    if ppid <= 0:
        return
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenProcess.restype = wintypes.HANDLE
        k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        k32.WaitForSingleObject.restype = wintypes.DWORD
        k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        synchronize = 0x00100000
        handle = k32.OpenProcess(synchronize, False, ppid)
        if not handle:
            if ctypes.get_last_error() == 87:  # ERROR_INVALID_PARAMETER: no such process
                os._exit(0)
            return  # cannot watch it (access denied): Forge still kills the tree itself

        def wait() -> None:
            # a handle (not a pid) cannot be fooled by pid reuse
            k32.WaitForSingleObject(handle, 0xFFFFFFFF)
            os._exit(0)
    else:
        import time

        start_ppid = os.getppid()

        def wait() -> None:
            while True:
                time.sleep(2)
                if os.getppid() != start_ppid:
                    os._exit(0)
                try:
                    os.kill(ppid, 0)
                except ProcessLookupError:
                    os._exit(0)
                except OSError:
                    pass

    threading.Thread(target=wait, name="forge-parent-watch", daemon=True).start()


def main() -> None:
    _exit_with_parent()
    _jarvis_overrides()
    windows_shim = sys.argv[1] if len(sys.argv) > 1 else None
    saved = _private_env()
    try:
        if windows_shim:
            # the shim patches os.getuid and stubs Linux-only modules before the
            # engine is imported; run it as a module (not __main__) so it does not start yet
            shim = runpy.run_path(windows_shim, run_name="forge_windows_shim")
            _point_config()
            from computer_use_mcp import server  # noqa: F401  (import under the private env)
            _import_path_modules()
            _forge_policy()
            start = shim["main"]
        else:
            _point_config()
            from computer_use_mcp import server

            _import_path_modules()
            _forge_policy()
            start = server.main
    finally:
        _restore(saved)
    start()


if __name__ == "__main__":
    main()
