"""Mac engine contract/transport tests runnable without a Mac desktop.

Real AX, Screen Recording and Office tests are separately required on macOS.
These tests cover the actual MCP registry, auth, process ownership and permission
boundaries without pretending simulated native grants prove OS integration.
"""
from __future__ import annotations

import ast
import ctypes
import asyncio
import inspect
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
MAC = ROOT / "resources" / "computer-use-macos"
sys.path[:0] = [str(MAC), str(ROOT / "resources" / "computer-use")]
import mac_permissions
import server_macos


def tool_functions(path: Path) -> dict:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    return {node.name: node for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and any(
                isinstance(d, ast.Call) and isinstance(d.func, ast.Attribute)
                and d.func.attr == "tool" for d in node.decorator_list)}


def signature_contract(node) -> dict:
    return {
        "args": [arg.arg for arg in node.args.args],
        "defaults": [ast.dump(value) for value in node.args.defaults],
        "kwonly": [arg.arg for arg in node.args.kwonlyargs],
    }


class ToolContractTests(unittest.TestCase):
    def test_every_desktop_and_windows_tool_retains_its_contract(self):
        expected = tool_functions(ROOT / "resources/computer-use/computer_use_mcp/tools_desktop.py")
        # ask_user is an unused Cindro daemon proxy excluded by Forge's allowlist.
        expected.pop("ask_user")
        expected.update(tool_functions(ROOT / "resources/computer-use-windows/tools_windows.py"))
        actual = tool_functions(MAC / "tools_macos.py")
        self.assertEqual(set(actual), set(expected))
        for name, contract in expected.items():
            with self.subTest(tool=name):
                self.assertEqual(signature_contract(actual[name]), signature_contract(contract))

    def test_no_linux_or_windows_native_dependency_is_imported(self):
        for filename in ("server_macos.py", "tools_macos.py", "mac_permissions.py"):
            tree = ast.parse((MAC / filename).read_text())
            imports = []
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    imports.extend(n.name for n in node.names)
                elif isinstance(node, ast.ImportFrom):
                    imports.append(node.module or "")
            for name in imports:
                self.assertNotIn(name.split(".")[0], {"evdev", "dbus_fast", "pywayland", "win32api", "win32com"})
                self.assertNotIn(name, {"computer_use_mcp.server", "computer_use_mcp.tools_desktop"})


class PermissionTests(unittest.TestCase):
    def test_apple_event_descriptor_uses_carbon_packing(self):
        self.assertEqual(mac_permissions._AEDesc.dataHandle.offset, 4)
        self.assertEqual(ctypes.sizeof(mac_permissions._AEDesc), 4 + ctypes.sizeof(ctypes.c_void_p))

    def test_unknown_request_cannot_invoke_a_native_api(self):
        with patch.object(mac_permissions, "_native") as native:
            with self.assertRaises(ValueError):
                mac_permissions.request("automation-arbitrary-app")
            native.assert_not_called()

    def test_automation_osstatus_is_never_silently_granted(self):
        for code, expected in [(0, "granted"), (-1743, "denied"), (-1744, "not_determined"), (-600, "not_determined"), (-1, "restricted")]:
            with self.subTest(code=code), patch.object(mac_permissions, "_automation_permission", return_value=code):
                self.assertEqual(mac_permissions.automation_status("excel"), expected)
        with self.assertRaises(ValueError):
            mac_permissions.automation_status("com.attacker.app")

    def test_requests_are_private_and_revocation_overrides_history(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {"FORGE_CU_STATE_DIR": d}), \
                patch.object(mac_permissions, "_native"), \
                patch.object(mac_permissions, "_accessibility", return_value=False) as ax, \
                patch.object(mac_permissions, "_screen", return_value=False), \
                patch.object(mac_permissions, "automation_status", return_value="not_determined"), \
                patch.object(mac_permissions, "application_installed", return_value=False):
            self.assertEqual(mac_permissions.status()["accessibility"], "not_determined")
            result = mac_permissions.request("accessibility")
            self.assertEqual(result["accessibility"], "denied")
            ax.assert_any_call(prompt=True)
            record = Path(d) / "permission-requests.json"
            self.assertEqual(record.stat().st_mode & 0o777, 0o600)
            ax.return_value = True
            self.assertEqual(mac_permissions.status()["accessibility"], "granted")
            ax.return_value = False
            self.assertEqual(mac_permissions.status()["accessibility"], "denied")

    def test_permission_errors_name_the_required_user_action(self):
        with patch.object(mac_permissions, "_accessibility", return_value=False):
            with self.assertRaisesRegex(PermissionError, "Settings.*Accessibility"):
                mac_permissions.require_accessibility()
        with patch.object(mac_permissions, "_screen", return_value=False):
            with self.assertRaisesRegex(PermissionError, "Settings.*Screen Recording"):
                mac_permissions.require_screen()


class NativeCallbackProbeTests(unittest.TestCase):
    def fixture(self, executes):
        pool = Mock()
        operation = Mock()
        native = SimpleNamespace(NSAutoreleasePool=Mock(), NSBlockOperation=Mock())
        native.NSAutoreleasePool.alloc.return_value.init.return_value = pool
        def make_operation(callback):
            if executes:
                operation.start.side_effect = callback
            return operation
        native.NSBlockOperation.blockOperationWithBlock_.side_effect = make_operation
        return native, pool

    def test_native_probe_requires_the_callback_to_execute(self):
        native, pool = self.fixture(True)
        with patch.dict(sys.modules, {"Foundation": native}):
            self.assertTrue(server_macos._native_callback_probe())
        pool.drain.assert_called_once()

    def test_native_probe_failure_is_not_reported_as_success(self):
        native, pool = self.fixture(False)
        with patch.dict(sys.modules, {"Foundation": native}):
            with self.assertRaisesRegex(RuntimeError, "native Objective-C callback"):
                server_macos._native_callback_probe()
        pool.drain.assert_called_once()


class ParentTests(unittest.TestCase):
    def test_reparenting_is_not_mistaken_for_a_live_owner(self):
        with patch.object(os, "getppid", return_value=1), patch.object(os, "kill") as kill:
            self.assertFalse(server_macos._parent_alive(123, 123))
            kill.assert_not_called()
        with patch.object(os, "getppid", return_value=123), patch.object(os, "kill", side_effect=ProcessLookupError):
            self.assertFalse(server_macos._parent_alive(123, 123))
        with patch.object(os, "getppid", return_value=123), patch.object(os, "kill", side_effect=PermissionError):
            self.assertTrue(server_macos._parent_alive(123, 123))

    def test_invalid_parent_is_rejected(self):
        with patch.dict(os.environ, {"FORGE_PARENT_PID": "1"}):
            with self.assertRaisesRegex(RuntimeError, "owning Forge"):
                server_macos.watch_parent()


class ServiceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.env = patch.dict(os.environ, {
            "FORGE_CU_CONFIG_DIR": str(Path(self.temp.name) / "config"),
            "FORGE_CU_STATE_DIR": str(Path(self.temp.name) / "state"),
            "FORGE_ENGINE_BUILD": "test-build",
            "FORGE_PARENT_PID": "",
        })
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_registered_surface_and_http_auth(self):
        from fastapi.testclient import TestClient
        from starlette.websockets import WebSocketDisconnect
        import backend_macos
        app = server_macos.create_app()
        token = app.state.forge_config["bearer_token"]
        headers = {"Authorization": f"Bearer {token}"}
        names = set(app.state.forge_mcp._tool_manager._tools)
        expected = set(tool_functions(MAC / "tools_macos.py"))
        expected.update(tool_functions(ROOT / "resources/computer-use/computer_use_mcp/tools_browser.py"))
        expected.update(tool_functions(ROOT / "resources/computer-use/computer_use_mcp/tools_browser_visual.py"))
        self.assertEqual(names, expected)
        with patch.object(backend_macos, "release_all", return_value={}) as release, \
                patch.object(mac_permissions, "status", return_value={"owner": "test-helper", "screen": "denied"}), \
                TestClient(app) as client:
            self.assertEqual(client.get("/health").status_code, 200)
            self.assertEqual(client.get("/forge-build").status_code, 401)
            self.assertEqual(client.get("/forge-permissions").status_code, 401)
            self.assertEqual(client.post("/forge-input-release").status_code, 401)
            self.assertEqual(client.post("/forge-permissions/screen").status_code, 401)
            self.assertEqual(client.get("/forge-build", headers=headers).json(), {"build": "test-build"})
            self.assertEqual(client.get("/forge-permissions", headers=headers).json()["owner"], "test-helper")
            self.assertEqual(client.post("/forge-permissions/arbitrary", headers=headers).status_code, 400)
            self.assertEqual(client.post("/forge-input-release", headers=headers).json(), {"released": True})
            release.assert_called()
            with self.assertRaises(WebSocketDisconnect):
                with client.websocket_connect("/ws/extension") as websocket:
                    websocket.receive_json()

    def test_emergency_release_reports_native_failures_instead_of_success(self):
        from fastapi.testclient import TestClient
        import backend_macos
        app = server_macos.create_app()
        headers = {"Authorization": "Bearer " + app.state.forge_config["bearer_token"]}
        with patch.object(backend_macos, "release_all", return_value={"released": 1, "errors": ["mouse-up failed"]}), TestClient(app) as client:
            response = client.post("/forge-input-release", headers=headers)
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.json()["detail"], {
                "released": False, "released_count": 1, "errors": ["mouse-up failed"],
            })
            self.assertEqual(client.get("/health").status_code, 200)

    def test_mcp_dispatch_preserves_arguments_and_does_not_replay_mutation(self):
        import tools_macos
        app = server_macos.create_app()
        with patch.object(tools_macos.bw, "key_press", return_value={"pressed": "cmd+c"}) as press, \
                patch.object(tools_macos.selfheal, "_thumb", return_value=None):
            result = asyncio.run(app.state.forge_mcp.call_tool("key_press", {"combo": "cmd+c"}))
            content = result[0] if isinstance(result, tuple) else result
            self.assertEqual(json.loads(content[0].text)["pressed"], "cmd+c")
            press.assert_called_once_with("cmd+c", 1)
        with patch.object(tools_macos.bw, "key_press", side_effect=RuntimeError("injection failed after partial input")) as press, \
                patch.object(tools_macos.selfheal, "_thumb", return_value=None):
            result = asyncio.run(app.state.forge_mcp.call_tool("key_press", {"combo": "cmd+c"}))
            content = result[0] if isinstance(result, tuple) else result
            self.assertIn("injection failed", json.loads(content[0].text)["error"])
            press.assert_called_once()

    def test_clipboard_formats_are_restored_even_when_paste_or_copy_fails(self):
        import tools_macos
        snapshot = [[("public.png", b"image"), ("public.html", b"<b>original</b>")]]
        with patch.object(tools_macos.wp, "clipboard_snapshot", return_value=snapshot), \
                patch.object(tools_macos.wp, "clipboard_restore") as restore, \
                patch.object(tools_macos.wp, "clipboard_set_table", return_value={}), \
                patch.object(tools_macos.wp, "clipboard_copy"), \
                patch.object(tools_macos.bw, "key_press", side_effect=InterruptedError("cancelled")):
            with self.assertRaises(InterruptedError):
                tools_macos.paste_table([["hello"]])
            restore.assert_called_once_with(snapshot)
            restore.reset_mock()
            with self.assertRaises(InterruptedError):
                tools_macos.read_selection()
            restore.assert_called_once_with(snapshot)

    def test_permission_probe_and_emergency_release_bypass_a_busy_native_worker(self):
        from fastapi.testclient import TestClient
        import backend_macos
        import tools_macos
        app = server_macos.create_app()
        headers = {"Authorization": "Bearer " + app.state.forge_config["bearer_token"]}
        started, unblock, finished = threading.Event(), threading.Event(), threading.Event()
        def blocked_operation():
            started.set()
            unblock.wait(3)
            finished.set()
        def run_operation():
            asyncio.run(tools_macos.native_call(blocked_operation))
        worker = threading.Thread(target=run_operation)
        worker.start()
        self.assertTrue(started.wait(1))
        try:
            with patch.object(backend_macos, "release_all", return_value={}), \
                    patch.object(mac_permissions, "status", return_value={"owner": "test-helper"}), \
                    TestClient(app) as client:
                self.assertEqual(client.get("/forge-permissions", headers=headers).status_code, 200)
                self.assertFalse(finished.is_set(), "permission check waited for the desktop worker")
                self.assertEqual(client.post("/forge-input-release", headers=headers).status_code, 200)
                self.assertFalse(finished.is_set(), "emergency release waited for the desktop worker")
        finally:
            unblock.set()
            worker.join(3)

    def test_service_rejects_nonloopback_binding(self):
        path = Path(self.temp.name) / "config"
        path.mkdir()
        (path / "config.yaml").write_text("host: 0.0.0.0\nport: 8796\nbearer_token: test\n")
        with self.assertRaisesRegex(RuntimeError, "127.0.0.1"):
            server_macos.create_app()

    def test_recovery_interrupts_a_locked_gesture_and_discards_queued_work(self):
        from fastapi.testclient import TestClient
        import backend_macos
        import tools_macos
        app = server_macos.create_app()
        headers = {"Authorization": "Bearer " + app.state.forge_config["bearer_token"]}
        # Exercise the real backend mutex, sleep cancellation and held-button
        # bookkeeping. Only the OS event injection is replaced on Linux.
        with patch.object(backend_macos, "_mouse_event") as mouse, TestClient(app) as client:
            for recovery in ("http", "mcp", "shutdown"):
                with self.subTest(recovery=recovery):
                    started = threading.Event()
                    queued = threading.Event()
                    queued_ran = threading.Event()
                    outcomes = []

                    def gesture():
                        with backend_macos._INPUT_LOCK:
                            backend_macos._HELD[("button", "left")] = time.monotonic()
                            started.set()
                            backend_macos._sleep(10)

                    async def operations():
                        active = asyncio.create_task(tools_macos.native_call(gesture))
                        await asyncio.to_thread(started.wait, 1)
                        pending = asyncio.create_task(tools_macos.native_call(queued_ran.set))
                        await asyncio.sleep(0)  # Submit both calls before recovery.
                        queued.set()
                        outcomes.extend(await asyncio.gather(active, pending, return_exceptions=True))

                    worker = threading.Thread(target=lambda: asyncio.run(operations()))
                    worker.start()
                    try:
                        self.assertTrue(started.wait(1))
                        self.assertTrue(queued.wait(1))
                        before = time.monotonic()
                        if recovery == "http":
                            response = client.post("/forge-input-release", headers=headers)
                            self.assertEqual(response.status_code, 200)
                            self.assertEqual(response.json(), {"released": True})
                        elif recovery == "mcp":
                            result = asyncio.run(app.state.forge_mcp.call_tool("input_release_all", {}))
                            content = result[0] if isinstance(result, tuple) else result
                            self.assertEqual(json.loads(content[0].text)["errors"], [])
                        else:
                            server_macos._release_input()
                        self.assertLess(time.monotonic() - before, 1.5,
                                        "recovery exceeded Forge's two-second shutdown budget")
                        worker.join(1)
                        self.assertFalse(worker.is_alive())
                        self.assertEqual(len(outcomes), 2)
                        self.assertTrue(all(isinstance(outcome, InterruptedError) for outcome in outcomes))
                        self.assertFalse(queued_ran.is_set(), "queued input ran after the emergency")
                        self.assertFalse(backend_macos._HELD)
                        mouse.assert_called_with("left", False, 1)
                        self.assertEqual(asyncio.run(tools_macos.native_call(lambda: 42)), 42)
                    finally:
                        tools_macos.cancel_native_calls()
                        worker.join(2)
                        backend_macos.release_all()

    def test_fresh_calls_wait_for_recovery_without_inheriting_cancellation(self):
        import backend_macos
        import tools_macos
        releasing, proceed = threading.Event(), threading.Event()
        submitted, executed = threading.Event(), threading.Event()
        results = []

        def release():
            releasing.set()
            proceed.wait(3)
            return {"released": 0, "errors": []}

        async def fresh_call():
            pending = asyncio.create_task(tools_macos.native_call(lambda: (executed.set(), 42)[1]))
            await asyncio.sleep(0)
            submitted.set()
            results.append(await pending)

        with patch.object(backend_macos, "release_all", side_effect=release):
            recovery = threading.Thread(target=tools_macos.emergency_release_input)
            worker = threading.Thread(target=lambda: asyncio.run(fresh_call()))
            recovery.start()
            try:
                self.assertTrue(releasing.wait(1))
                worker.start()
                self.assertTrue(submitted.wait(1))
                self.assertFalse(executed.wait(0.1), "fresh input overlapped emergency cleanup")
                proceed.set()
                recovery.join(1)
                worker.join(1)
                self.assertFalse(recovery.is_alive())
                self.assertFalse(worker.is_alive())
                self.assertEqual(results, [42])
            finally:
                proceed.set()
                recovery.join(2)
                if worker.ident is not None:
                    worker.join(2)

    def test_native_worker_serializes_and_does_not_block_the_event_loop(self):
        import tools_macos
        active = 0
        maximum = 0
        workers = []
        lock = threading.Lock()
        def operation(value):
            nonlocal active, maximum
            with lock:
                active += 1
                maximum = max(maximum, active)
                workers.append(threading.get_ident())
            time.sleep(0.06)
            with lock:
                active -= 1
            return value
        async def check():
            first = asyncio.create_task(tools_macos.native_call(operation, 1))
            second = asyncio.create_task(tools_macos.native_call(operation, 2))
            await asyncio.sleep(0.01)
            self.assertFalse(first.done())
            self.assertEqual(await asyncio.gather(first, second), [1, 2])
        asyncio.run(check())
        self.assertEqual(maximum, 1)
        self.assertEqual(len(set(workers)), 1)

    def test_cancellation_releases_input_after_the_inflight_operation(self):
        import backend_macos
        import tools_macos
        started = threading.Event()
        proceed = threading.Event()
        def operation():
            started.set()
            proceed.wait(2)
        async def check():
            task = asyncio.create_task(tools_macos.native_call(operation))
            await asyncio.to_thread(started.wait, 1)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            proceed.set()
            # This barrier is queued behind cleanup on the same worker.
            await tools_macos.native_call(lambda: None)
        with patch.object(backend_macos, "release_all", return_value={}) as release:
            asyncio.run(check())
            release.assert_called_once()


if __name__ == "__main__":
    unittest.main()
