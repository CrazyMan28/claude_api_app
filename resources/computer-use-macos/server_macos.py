"""Forge's standalone macOS computer-use service.

Only portable browser modules and the native Mac tool implementations are loaded.
The helper never imports the Linux server, Wayland modules, unused Cindro tools,
or a second application's configuration. Forge owns authorization and approves
all MCP calls before sending them to this loopback-only service.
"""
from __future__ import annotations

import argparse
import asyncio
import atexit
from contextlib import asynccontextmanager, redirect_stdout
from concurrent.futures import Future
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time


def _release_input() -> None:
    try:
        import tools_macos
        tools_macos.emergency_release_input()
    except Exception as exc:
        print(f"Input cleanup: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)


def _parent_alive(pid: int, initial_parent: int) -> bool:
    if os.getppid() != initial_parent:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def watch_parent() -> threading.Event:
    """Release held input before exiting if Forge crashes or is forcibly killed."""
    stop = threading.Event()
    raw = os.environ.get("FORGE_PARENT_PID", "")
    if not raw:
        return stop
    try:
        parent = int(raw)
        if parent <= 1:
            raise ValueError()
    except ValueError:
        raise RuntimeError("FORGE_PARENT_PID must identify the owning Forge process") from None
    initial_parent = os.getppid()

    def watch() -> None:
        while not stop.wait(0.25):
            if not _parent_alive(parent, initial_parent):
                _release_input()
                os._exit(0)

    threading.Thread(target=watch, name="forge-parent-watch", daemon=True).start()
    return stop


def configure() -> dict:
    """Resolve private paths before loading the browser bridge or tool registry."""
    from computer_use_mcp import config
    config_dir = os.environ.get("FORGE_CU_CONFIG_DIR")
    state_dir = os.environ.get("FORGE_CU_STATE_DIR")
    if not config_dir or not state_dir:
        raise RuntimeError("Forge must supply FORGE_CU_CONFIG_DIR and FORGE_CU_STATE_DIR")
    config.CONFIG_DIR = Path(config_dir).resolve()
    config.CONFIG_FILE = config.CONFIG_DIR / "config.yaml"
    config.DEFAULT_CONFIG.update(host="127.0.0.1", port=8796, advertise_host="127.0.0.1")
    state = Path(state_dir).resolve()
    state.mkdir(parents=True, exist_ok=True)
    os.environ["JARVIS_AGENT_POINTER_LOG"] = str(state / "agent_pointer.jsonl")
    cfg = config.load_config()
    if cfg["host"] != "127.0.0.1":
        raise RuntimeError("Forge's Mac engine must bind to 127.0.0.1")
    if not 1 <= int(cfg["port"]) <= 65535:
        raise RuntimeError("Invalid Forge engine port")
    # Set module paths explicitly: launched applications keep the user's real
    # environment, while these two portable services use only Forge-owned state.
    from computer_use_mcp import browser_bridge, selfheal
    browser_bridge._LOG_FILE = state / "bridge_log.jsonl"
    selfheal._LOG_FILE = state / "selfheal_log.jsonl"
    return cfg


async def _pump_native_run_loop() -> None:
    """Service Cocoa/LaunchServices callbacks while asyncio runs the HTTP server.

    NSRunningApplication updates and framework completion blocks rely on a live
    main run loop. This helper has no visible window and does not call NSApp.run().
    Each slice is bounded so HTTP and the browser websocket remain responsive.
    """
    if sys.platform != "darwin" or threading.current_thread() is not threading.main_thread():
        return
    import CoreFoundation as CF
    while True:
        CF.CFRunLoopRunInMode(CF.kCFRunLoopDefaultMode, 0.002, True)
        await asyncio.sleep(0.02)


def _main_thread_dispatcher(loop):
    """Schedule small native snapshots; callers wait on their own worker thread."""
    if threading.current_thread() is not threading.main_thread():
        raise RuntimeError("The native dispatcher must be initialized on the main thread.")

    def dispatch(callback):
        pending = Future()

        def run():
            if not pending.set_running_or_notify_cancel():
                return
            try:
                pending.set_result(callback())
            except BaseException as exc:
                pending.set_exception(exc)

        loop.call_soon_threadsafe(run)
        return pending

    return dispatch


def create_app():
    """Construct the HTTP/MCP service without requesting any macOS permissions."""
    global Request, WebSocket
    cfg = configure()
    from fastapi import FastAPI, HTTPException, Request, WebSocket
    from fastapi.responses import JSONResponse
    from mcp.server.fastmcp import FastMCP
    from mcp.server.transport_security import TransportSecuritySettings
    from computer_use_mcp import auth, tools_browser
    from computer_use_mcp.browser_bridge import bridge
    import mac_permissions
    import tools_macos

    mcp = FastMCP(
        "forge-computer-use-macos",
        streamable_http_path="/mcp",
        transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False),
    )
    tools_macos.register(mcp)
    tools_browser.register(mcp)
    mcp_app = mcp.streamable_http_app()

    @asynccontextmanager
    async def lifespan(app):
        import backend_macos
        stop_watch = watch_parent()
        on_main = threading.current_thread() is threading.main_thread()
        if on_main:
            backend_macos.set_main_thread_dispatch(
                _main_thread_dispatcher(asyncio.get_running_loop()), required=True)
        atexit.register(_release_input)
        ping = asyncio.create_task(bridge.ping_loop())
        cocoa = asyncio.create_task(_pump_native_run_loop())
        try:
            async with mcp.session_manager.run():
                yield
        finally:
            if on_main:
                backend_macos.set_main_thread_dispatch(None, required=True)
            stop_watch.set()
            ping.cancel()
            cocoa.cancel()
            await asyncio.gather(ping, cocoa, return_exceptions=True)
            _release_input()
            atexit.unregister(_release_input)

    app = FastAPI(title="Forge Computer Use — macOS", lifespan=lifespan)

    @app.middleware("http")
    async def authenticate(request: Request, call_next):
        if request.url.path != "/health" and not auth.request_ok(request):
            return JSONResponse(status_code=401, content={"error": "Unauthorized"})
        return await call_next(request)

    @app.get("/health")
    async def health():
        # Never wait on AX, Screen Recording, Office, or the native worker here.
        # Startup health says the service runs, not that every permission is granted.
        return {
            "status": "ok", "service": "computer-use-mcp", "platform": "darwin",
            "active_compositor": "macos", "extension_connected": bridge.connected,
        }

    @app.get("/forge-build")
    async def forge_build():
        return {"build": os.environ.get("FORGE_ENGINE_BUILD", "")}

    permission_probe = None

    @app.get("/forge-permissions")
    async def permissions():
        # Read-only preflights must not queue behind a long Office operation.
        # Share any outstanding probe so repeated UI polling cannot create an
        # unbounded set of worker threads when a native API stalls.
        nonlocal permission_probe
        if permission_probe is None or permission_probe.done():
            permission_probe = asyncio.create_task(asyncio.to_thread(mac_permissions.status))
            permission_probe.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)
        try:
            return await asyncio.wait_for(asyncio.shield(permission_probe), timeout=4)
        except asyncio.TimeoutError as exc:
            raise HTTPException(503, "macOS permission check timed out; retry shortly") from exc

    @app.post("/forge-permissions/{kind}")
    async def request_permission(kind: str):
        if kind not in mac_permissions.REQUEST_KINDS:
            raise HTTPException(400, "Unknown macOS permission request")
        try:
            return await tools_macos.native_call(mac_permissions.request, kind)
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.post("/forge-input-release")
    async def release_input():
        # Cancel active/queued work before waiting for the input mutex. A drag
        # holds that mutex across its whole gesture, so release_all alone could
        # otherwise block until after Forge's forced-shutdown timeout.
        result = await asyncio.to_thread(tools_macos.emergency_release_input)
        if result.get("errors"):
            raise HTTPException(503, {"released": False, "released_count": result.get("released", 0),
                                      "errors": result["errors"]})
        return {"released": True}

    @app.websocket("/ws/extension")
    async def extension(websocket: WebSocket):
        await bridge.handle(websocket)

    # Mount last so the MCP subapplication cannot swallow Forge's routes.
    app.mount("/", mcp_app)
    app.state.forge_mcp = mcp
    app.state.forge_config = cfg
    return app


def _native_callback_probe() -> bool:
    """Exercise PyObjC's executable callbacks in the actual signed process."""
    from Foundation import NSAutoreleasePool, NSBlockOperation
    pool = NSAutoreleasePool.alloc().init()
    called = []
    try:
        operation = NSBlockOperation.blockOperationWithBlock_(lambda: called.append(True))
        operation.start()
        if called != [True]:
            raise RuntimeError("The bundled Python runtime could not execute a native Objective-C callback.")
        return True
    finally:
        pool.drain()


def self_test() -> dict:
    """Validate the frozen import closure and full tool registry, without a GUI."""
    with tempfile.TemporaryDirectory(prefix="forge-engine-check-") as directory:
        previous = {k: os.environ.get(k) for k in ("FORGE_CU_CONFIG_DIR", "FORGE_CU_STATE_DIR")}
        os.environ["FORGE_CU_CONFIG_DIR"] = str(Path(directory) / "config")
        os.environ["FORGE_CU_STATE_DIR"] = str(Path(directory) / "state")
        try:
            with redirect_stdout(sys.stderr):
                app = create_app()
            names = sorted(app.state.forge_mcp._tool_manager._tools)
            forbidden = sorted(n for n in sys.modules if n.split(".")[0] in {"evdev", "dbus_fast", "pywayland", "win32api", "win32com"})
            if forbidden:
                raise RuntimeError(f"Platform-only dependencies imported by Mac engine: {forbidden}")
            report = {"ok": True, "platform": sys.platform, "tool_count": len(names), "tools": names}
            if sys.platform == "darwin":
                report["native_callback"] = _native_callback_probe()
            return report
        finally:
            for key, value in previous.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        print(json.dumps(self_test()))
        return
    if sys.platform != "darwin":
        raise RuntimeError("The Mac computer-use helper requires macOS")
    import uvicorn
    from AppKit import NSApplication, NSApplicationActivationPolicyAccessory
    application = NSApplication.sharedApplication()
    application.setActivationPolicy_(NSApplicationActivationPolicyAccessory)
    app = create_app()
    cfg = app.state.forge_config
    uvicorn.run(app, host="127.0.0.1", port=int(cfg["port"]), log_level="info",
                access_log=False, timeout_graceful_shutdown=3)


if __name__ == "__main__":
    main()
