"""Portable tests of Mac geometry and native input lifecycle; no GUI mocks-as-parity.

These protect math/protocol/safety behavior. Darwin also runs a permission-free
native keyboard layout test; actual posted input and Quartz/AX/TCC interaction
remain covered by the real-Mac acceptance checklist.
"""
import io
import asyncio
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
sys.path.insert(0, str(ROOT / "resources/computer-use-macos"))
sys.path.insert(0, str(ROOT / "resources/computer-use"))

from PIL import Image
from computer_use_mcp import screen
import backend_macos as backend
import mac_platform as platform


class GeometryTests(unittest.TestCase):
    def setUp(self):
        self.outputs = [backend.Output("LEFT", -100, -20, 100, 100, 1),
                        backend.Output("RETINA", 0, 0, 100, 100, 2)]
        self.info = backend.SessionInfo(outputs=self.outputs)
        self.capture = lambda o: Image.new("RGB", (int(o.w * o.scale), int(o.h * o.scale)),
                                           "red" if o.name == "LEFT" else "blue")

    def test_mixed_retina_and_negative_origin_use_uniform_point_plane(self):
        image = backend.compose_capture(self.outputs, screen.Rect(-100, -20, 200, 120), self.capture, 2)
        self.assertEqual(image.size, (400, 240))
        self.assertEqual(image.getpixel((50, 50)), (255, 0, 0))
        self.assertEqual(image.getpixel((250, 100)), (0, 0, 255))
        self.assertEqual(image.getpixel((250, 10)), (0, 0, 0))  # monitor-layout dead zone

    def test_region_crossing_displays_crops_before_compositing(self):
        image = backend.compose_capture(self.outputs, screen.Rect(-20, 20, 40, 20), self.capture)
        self.assertEqual(image.size, (40, 20))
        self.assertEqual(image.getpixel((19, 10)), (255, 0, 0))
        self.assertEqual(image.getpixel((20, 10)), (0, 0, 255))

    def test_invalid_capture_and_empty_region_fail(self):
        with self.assertRaises(ValueError):
            backend.compose_capture(self.outputs, screen.Rect(0, 0, 0, 20), self.capture)
        with self.assertRaises(ValueError):
            backend.compose_capture(self.outputs, screen.Rect(300, 0, 20, 20), self.capture)

    def test_image_transform_checks_layout_age_and_bounds(self):
        shot = {"origin": (-100, -20), "scale": 2, "image_w": 400, "image_h": 240,
                "session_kind": "macos", "taken_at": time.time(),
                "display_layout": backend.layout_signature(self.outputs)}
        with patch.object(backend, "get_session", return_value=self.info), \
             patch.object(screen.session, "get_session", return_value=self.info), \
             patch.object(screen, "LAST_SHOT", shot):
            self.assertEqual(backend.map_to_desktop(250, 100), (25, 30))
            with self.assertRaises(ValueError):
                backend.map_to_desktop(401, 100)
            with self.assertRaises(RuntimeError):
                backend.map_to_desktop(250, 10)  # dead zone between displays
            shot["taken_at"] = time.time() - 180
            with self.assertRaisesRegex(RuntimeError, "older"):
                backend.map_to_desktop(250, 100)
            shot["taken_at"] = time.time()
            self.outputs[0].scale = 2
            with self.assertRaisesRegex(RuntimeError, "layout changed"):
                backend.map_to_desktop(250, 100)

    def test_screenshot_metadata_is_exact_after_resize(self):
        with patch.object(backend, "get_session", return_value=self.info), \
             patch.object(backend, "_capture_permission"), \
             patch.object(backend, "_capture_display", side_effect=self.capture), \
             patch.object(backend, "_cursor_pos", return_value=(20, 30)):
            png, meta = backend.take_screenshot(max_width=300)
        self.assertEqual(Image.open(io.BytesIO(png)).size, (300, 180))
        self.assertEqual(meta["scale"], 1.5)
        self.assertEqual(meta["captured_rect"], {"x": -100, "y": -20, "w": 200, "h": 120})
        self.assertEqual(screen.LAST_SHOT["origin"], (-100, -20))


class InputTests(unittest.TestCase):
    def test_cancelled_input_cannot_post_late_down_events_but_can_release(self):
        with patch.object(backend, "_check_cancel", side_effect=InterruptedError("cancelled")), \
             patch.object(backend, "_quartz") as quartz, \
             patch.object(backend, "_cursor_pos", return_value=(0, 0)):
            for action in (lambda: backend._post_key(55, True),
                           lambda: backend._mouse_event("left", True),
                           lambda: backend._move_abs(20, 30)):
                with backend._INPUT_LOCK, self.assertRaises(InterruptedError):
                    action()
                quartz.assert_not_called()
            # Cancellation must never prevent the matching key/button up.
            with backend._INPUT_LOCK:
                backend._post_key(55, False)
                backend._mouse_event("left", False)
            self.assertEqual(quartz.return_value.CGEventPost.call_count, 2)

    def setUp(self):
        backend._HELD.clear()
        backend._HELD_COMBOS.clear()
        backend.set_cancel_check(lambda: None)
        us_layout = {name: (code, ()) for name, code in backend._KEYS.items() if len(name) == 1}
        us_layout["+"] = (24, (56,))
        self.layout = patch.object(backend, "_keyboard_map", return_value=us_layout)
        self.layout.start()
        self.permission = patch.object(backend, "_input_permission")
        self.permission.start()
        self.timer = patch.object(backend, "_arm_watchdog")
        self.timer.start()

    def tearDown(self):
        backend._HELD.clear()
        backend._HELD_COMBOS.clear()
        backend.set_cancel_check(lambda: None)
        self.permission.stop()
        self.timer.stop()
        self.layout.stop()

    def test_mac_ansi_letter_codes_and_modifiers_are_distinct(self):
        expected = {"a": 0, "b": 11, "c": 8, "d": 2, "e": 14, "f": 3, "g": 5,
                    "h": 4, "i": 34, "j": 38, "k": 40, "l": 37, "m": 46,
                    "n": 45, "o": 31, "p": 35, "q": 12, "r": 15, "s": 1,
                    "t": 17, "u": 32, "v": 9, "w": 13, "x": 7, "y": 16, "z": 6}
        for letter, code in expected.items():
            self.assertEqual(backend._keys(letter), [code], letter)
        self.assertEqual(backend._keys("cmd+shift+equal"), [55, 56, 24])
        self.assertNotEqual(backend._keys("ctrl+c"), backend._keys("cmd+c"))

    def test_modifier_flags_do_not_add_duplicate_left_right_bits(self):
        backend._HELD.update({("key", 55): 0, ("key", 54): 0})
        self.assertEqual(backend._flags(), 1 << 20)

    def test_key_press_preserves_preexisting_hold_and_releases_new_keys(self):
        backend._HELD[("key", 59)] = 0
        events = []
        with patch.object(backend, "_post_key", side_effect=lambda k, d: events.append((k, d, backend._flags()))):
            backend.key_press("cmd+c")
        self.assertEqual([(k, d) for k, d, _ in events], [(55, True), (8, True), (8, False), (55, False)])
        self.assertEqual(set(backend._HELD), {("key", 59)})
        self.assertEqual(events[1][2], (1 << 20) | (1 << 18))

    def test_failed_release_remains_tracked_for_recovery(self):
        backend._HELD[("key", 55)] = 1
        with patch.object(backend, "_post_key", side_effect=RuntimeError("post failed")):
            result = backend.release_all()
        self.assertEqual(result["released"], 0)
        self.assertEqual(result["errors"], ["post failed"])
        self.assertIn(("key", 55), backend._HELD)

    def test_failed_click_mouse_up_preserves_hold_and_click_count_for_recovery(self):
        events = []
        def post(button, down, count=1):
            events.append((button, down, count))
            if not down and count == 2:
                raise RuntimeError("mouse-up post failed")
        with patch.object(backend, "_cursor_pos", return_value=(0, 0)), \
             patch.object(backend, "_mouse_event", side_effect=post), \
             patch.object(backend, "_sleep"), \
             patch.object(backend, "_arm_watchdog") as retry:
            with self.assertRaisesRegex(RuntimeError, "mouse-up post failed"):
                backend.click_ex(clicks=2)
            self.assertIn(("button", "left"), backend._HELD)
            retry.assert_called()
            self.assertEqual(events, [("left", True, 1), ("left", False, 1),
                                      ("left", True, 2), ("left", False, 2)])
            self.assertEqual(backend.release_all(), {"released": 1, "errors": []})
        self.assertEqual(backend._HELD, {})

    def test_drag_releases_button_when_native_move_fails(self):
        events = []
        with patch.object(backend, "map_to_desktop", side_effect=lambda x, y, *_: (x, y)), \
             patch.object(backend, "_cursor_pos", return_value=(0, 0)), \
             patch.object(backend, "_move_abs", side_effect=[None, RuntimeError("display unplugged")]), \
             patch.object(backend, "_mouse_event", side_effect=lambda b, d, *_: events.append((b, d))):
            with self.assertRaisesRegex(RuntimeError, "unplugged"):
                backend.drag_smooth(0, 0, 10, 10, steps=2, jitter=0)
        self.assertEqual(events, [("left", True), ("left", False)])
        self.assertEqual(backend._HELD, {})

    def test_cancelled_hold_releases_button_and_modifiers(self):
        events = []
        def cancel():
            if ("button", "left") in backend._HELD:
                raise RuntimeError("cancelled")
        backend.set_cancel_check(cancel)
        with patch.object(backend, "_cursor_pos", return_value=(0, 0)), \
             patch.object(backend, "_post_key"), \
             patch.object(backend, "_mouse_event", side_effect=lambda b, d, *_: events.append((b, d))):
            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                backend.click_ex(modifiers="shift", hold_ms=1000)
        self.assertEqual(events, [("left", True), ("left", False)])
        self.assertEqual(backend._HELD, {})

    def test_watchdog_only_releases_expired_entries(self):
        backend._HELD.update({("key", 55): 0, ("button", "left"): 9})
        with patch.object(backend, "_post_key"), patch.object(backend, "_mouse_event"):
            backend._watchdog_sweep(16)
        self.assertEqual(set(backend._HELD), {("button", "left")})

    def test_key_up_releases_original_keys_after_input_source_changes(self):
        events = []
        with patch.object(backend, "_keyboard_map", side_effect=[{"z": (16, ())}, {"z": (6, ())}]) as layout, \
             patch.object(backend, "_post_key", side_effect=lambda key, down: events.append((key, down))):
            backend.key_down("cmd+z")
            backend.key_up("z+command")
        self.assertEqual(events, [(55, True), (16, True), (16, False), (55, False)])
        self.assertEqual(layout.call_count, 1)
        self.assertFalse(backend._HELD)
        self.assertFalse(backend._HELD_COMBOS)

    def test_printable_alias_releases_original_implicit_modifiers_after_layout_change(self):
        events = []
        with patch.object(backend, "_keyboard_map", return_value={"/": (26, (56,))}) as layout, \
             patch.object(backend, "_post_key", side_effect=lambda key, down: events.append((key, down))):
            backend.key_down("cmd+slash")
            layout.side_effect = AssertionError("Must use original binding when releasing")
            backend.key_up("command+/")
        self.assertEqual(events, [(55, True), (56, True), (26, True),
                                  (26, False), (56, False), (55, False)])
        self.assertFalse(backend._HELD)
        self.assertFalse(backend._HELD_COMBOS)


class KeyboardLayoutTests(unittest.TestCase):
    def setUp(self):
        backend._layout_key_map.cache_clear()
        backend._HELD.clear()

    def tearDown(self):
        backend._layout_key_map.cache_clear()
        backend._HELD.clear()

    @staticmethod
    def translate(layout, keyboard_type, code, modifiers):
        if layout == b"german":
            text = {0: "a", 6: "y", 8: "c", 16: "z", 26: "7"}.get(code, "")
            if code == 26 and modifiers & 2:
                return "/"
        elif layout == b"azerty":
            if code == 18 and modifiers & 2:
                return "1"
            text = {0: "q", 12: "a", 13: "z", 6: "w", 18: "&"}.get(code, "")
        elif layout == b"dvorak" or layout == b"dvorak-command" and not modifiers & 1:
            text = {0: "a", 34: "c", 44: "z"}.get(code, "")
        else:
            text = {0: "a", 6: "z", 8: "c", 16: "y", 24: "=", 44: "/"}.get(code, "")
            if code == 24 and modifiers & 2:
                return "+"
        return text.upper() if modifiers & 2 else text

    def test_qwertz_shortcuts_and_shifted_punctuation_use_logical_keys(self):
        with patch.object(backend, "_keyboard_layout", return_value=(b"german", 40)), \
             patch.object(backend, "_layout_character", side_effect=self.translate):
            self.assertEqual(backend._keys("cmd+z"), [55, 16])
            self.assertEqual(backend._keys("ctrl+shift+z"), [59, 56, 16])
            self.assertEqual(backend._keys("cmd+slash"), [55, 56, 26])
            self.assertEqual(backend._keys("cmd+c"), [55, 8])

    def test_dvorak_qwerty_command_uses_command_layer_including_held_command(self):
        with patch.object(backend, "_keyboard_layout", return_value=(b"dvorak-command", 40)), \
             patch.object(backend, "_layout_character", side_effect=self.translate):
            self.assertEqual(backend._keys("c"), [34])
            self.assertEqual(backend._keys("z"), [44])
            self.assertEqual(backend._keys("cmd+c"), [55, 8])
            backend._HELD[("key", 55)] = time.monotonic()
            self.assertEqual(backend._keys("z"), [6])

    def test_dvorak_and_azerty_preserve_logical_letters_and_number_keys(self):
        with patch.object(backend, "_layout_character", side_effect=self.translate):
            with patch.object(backend, "_keyboard_layout", return_value=(b"dvorak", 40)):
                self.assertEqual(backend._keys("cmd+c"), [55, 34])
                self.assertEqual(backend._keys("cmd+z"), [55, 44])
            with patch.object(backend, "_keyboard_layout", return_value=(b"azerty", 40)):
                self.assertEqual(backend._keys("cmd+a"), [55, 12])
                self.assertEqual(backend._keys("cmd+z"), [55, 13])
                self.assertEqual(backend._keys("cmd+1"), [55, 56, 18])

    def test_input_source_change_refreshes_map_without_changing_named_keys(self):
        with patch.object(backend, "_keyboard_layout", side_effect=[(b"german", 40), (b"us", 40)]) as source, \
             patch.object(backend, "_layout_character", side_effect=self.translate):
            self.assertEqual(backend._keys("cmd+z"), [55, 16])
            self.assertEqual(backend._keys("cmd+z"), [55, 6])
            self.assertEqual(backend._keys("rightctrl+rightshift+left"), [62, 60, 123])
            self.assertEqual(backend._keys("kpplus"), [69])
        self.assertEqual(source.call_count, 2)

    def test_missing_printable_key_fails_before_input_instead_of_using_us_position(self):
        with patch.object(backend, "_keyboard_map", return_value={}), \
             patch.object(backend, "_input_permission"), patch.object(backend, "_post_key") as post:
            with self.assertRaisesRegex(ValueError, "current Mac keyboard layout"):
                backend.key_press("cmd+z")
        post.assert_not_called()
        self.assertFalse(backend._HELD)


@unittest.skipUnless(sys.platform == "darwin", "Native keyboard layout APIs require macOS")
class NativeKeyboardLayoutTests(unittest.TestCase):
    def test_worker_resolves_current_layout_without_permissions_or_input(self):
        from concurrent.futures import ThreadPoolExecutor
        def check():
            backend._layout_key_map.cache_clear()
            layout, keyboard_type = backend._keyboard_layout()
            self.assertGreater(len(layout), 0)
            for char in ("c", "z", "/", "="):
                keys = backend._keys("cmd+" + char)
                self.assertIn(55, keys)
                modifiers = 1 | (2 if 56 in keys else 0) | (8 if 58 in keys else 0)
                actual = backend._layout_character(layout, keyboard_type, keys[-1], modifiers)
                self.assertEqual(actual.lower(), char)
            self.assertEqual(backend._keys("cmd+left"), [55, 123])
        async def scenario():
            from server_macos import _main_thread_dispatcher
            loop = asyncio.get_running_loop()
            backend.set_main_thread_dispatch(_main_thread_dispatcher(loop), required=True)
            try:
                with ThreadPoolExecutor(max_workers=1) as native_worker:
                    await asyncio.wait_for(loop.run_in_executor(native_worker, check), timeout=20)
            finally:
                backend.set_main_thread_dispatch(None)
        with patch.object(backend, "_input_permission", side_effect=AssertionError("Must not request TCC")), \
             patch.object(backend, "_post_key", side_effect=AssertionError("Must not post input")):
            asyncio.run(scenario())


class KeyboardDispatcherTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        backend.set_main_thread_dispatch(None)
        backend.set_cancel_check(lambda: None)

    def tearDown(self):
        backend.set_main_thread_dispatch(None)
        backend.set_cancel_check(lambda: None)

    async def test_worker_dispatches_snapshot_to_main_without_input_lock_deadlock(self):
        from server_macos import _main_thread_dispatcher
        main = threading.get_ident()
        observed = []
        def read():
            observed.append(threading.get_ident())
            return b"layout", 40
        def worker():
            self.assertNotEqual(threading.get_ident(), main)
            with backend._INPUT_LOCK:
                return backend._keyboard_layout()
        backend.set_main_thread_dispatch(_main_thread_dispatcher(asyncio.get_running_loop()), required=True)
        with patch.object(backend, "_read_keyboard_layout", side_effect=read):
            self.assertEqual(await asyncio.to_thread(worker), (b"layout", 40))
            self.assertEqual(backend._keyboard_layout(), (b"layout", 40))  # no self-dispatch deadlock
        self.assertEqual(observed, [main, main])

    async def test_stalled_loop_times_out_and_queued_snapshot_cannot_run_late(self):
        from server_macos import _main_thread_dispatcher
        callbacks = []
        loop = SimpleNamespace(call_soon_threadsafe=callbacks.append)
        backend.set_main_thread_dispatch(_main_thread_dispatcher(loop), required=True)
        with patch.object(backend, "_MAIN_THREAD_WAIT_S", 0.02), \
             patch.object(backend, "_read_keyboard_layout") as read:
            with self.assertRaisesRegex(RuntimeError, "did not answer"):
                await asyncio.to_thread(backend._keyboard_layout)
            self.assertEqual(len(callbacks), 1)
            callbacks[0]()
        read.assert_not_called()

    async def test_cancelled_snapshot_and_shutdown_never_fall_back_to_worker_tis(self):
        from server_macos import _main_thread_dispatcher
        callbacks = []
        loop = SimpleNamespace(call_soon_threadsafe=callbacks.append)
        backend.set_main_thread_dispatch(_main_thread_dispatcher(loop), required=True)
        with patch.object(backend, "_check_cancel", side_effect=RuntimeError("cancelled")), \
             patch.object(backend, "_read_keyboard_layout") as read:
            with self.assertRaisesRegex(RuntimeError, "cancelled"):
                await asyncio.to_thread(backend._keyboard_layout)
            callbacks[0]()
        read.assert_not_called()
        backend.set_main_thread_dispatch(None, required=True)
        with patch.object(backend, "_read_keyboard_layout") as read:
            with self.assertRaisesRegex(RuntimeError, "dispatcher is unavailable"):
                await asyncio.to_thread(backend._keyboard_layout)
        read.assert_not_called()


class PlatformTests(unittest.TestCase):
    def _activation_fixture(self, *, focused=True, accepts_focus=True):
        root, window, other = object(), object(), object()
        current = [window if focused else other]
        app = SimpleNamespace(processIdentifier=lambda: 42, activateWithOptions_=Mock(return_value=True))
        workspace = SimpleNamespace(frontmostApplication=lambda: app)
        appkit = SimpleNamespace(NSApplicationActivateIgnoringOtherApps=2,
            NSWorkspace=SimpleNamespace(sharedWorkspace=lambda: workspace),
            NSRunningApplication=SimpleNamespace(runningApplicationWithProcessIdentifier_=lambda _: app))
        ax = SimpleNamespace(AXUIElementCreateApplication=lambda _: root,
                             AXUIElementSetMessagingTimeout=lambda *_: 0)
        def get(element, attribute, default=None):
            if element is root and attribute == "AXFocusedWindow":
                return current[0]
            return True if attribute == "AXMain" else default
        def set_value(element, attribute, value):
            if accepts_focus and element is root and attribute == "AXFocusedWindow":
                current[0] = value
        ui = SimpleNamespace(_ax=lambda: ax, _get=get, _set=Mock(side_effect=set_value),
                             _action=Mock(), _settable=Mock(return_value=True))
        row = {"id": "mac:7", "pid": 42, "minimized": False}
        return ui, appkit, row, window, root

    def test_activate_focused_modal_does_not_require_it_to_become_main(self):
        ui, appkit, row, window, _root = self._activation_fixture()
        ui._settable.side_effect = AssertionError("A focused modal needs no focus attribute mutation")
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=appkit), \
             patch.object(platform, "resolve_ax_window", return_value=(row, window)):
            self.assertEqual(platform.activate("mac:7"), {"activated": "mac:7", "foreground": True})
        ui._action.assert_called_once_with(window, "AXRaise")
        ui._set.assert_not_called()

    def test_activate_requests_and_verifies_actual_focused_window(self):
        ui, appkit, row, window, root = self._activation_fixture(focused=False)
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=appkit), \
             patch.object(platform, "resolve_ax_window", return_value=(row, window)):
            self.assertTrue(platform.activate("mac:7")["foreground"])
        ui._set.assert_called_once_with(root, "AXFocusedWindow", window)

    def test_activate_rejects_main_document_when_modal_keeps_focus(self):
        ui, appkit, row, window, root = self._activation_fixture(focused=False, accepts_focus=False)
        clock = iter((0, 0.5, 1.0, 1.5, 2.1))
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=appkit), \
             patch.object(platform, "resolve_ax_window", return_value=(row, window)), \
             patch.object(platform.time, "monotonic", side_effect=lambda: next(clock)), \
             patch.object(backend, "_sleep"):
            with self.assertRaisesRegex(RuntimeError, "did not gain keyboard focus"):
                platform.activate("mac:7")
        ui._set.assert_called_once_with(root, "AXFocusedWindow", window)

    def test_repeated_maximize_restores_original_geometry_only_after_success(self):
        rect = [100, 80, 500, 300]
        original = list(rect)
        maximized = [0, 24, 1440, 800]
        def resolve(_):
            return {"id": "mac:7", **dict(zip(("x", "y", "w", "h"), rect)),
                    "fullscreen": False, "minimized": False}, object()
        def geometry(ui, window, *requested):
            rect[:] = requested
            return dict(zip(("x", "y", "w", "h"), requested))
        with patch.object(platform, "_uia"), \
             patch.object(platform, "resolve_ax_window", side_effect=resolve), \
             patch.object(backend, "get_session", return_value=SimpleNamespace(outputs=[backend.Output("Main", 0, 0, 1440, 900)])), \
             patch.object(platform, "_visible_rect", return_value=maximized), \
             patch.object(platform, "_ax_geometry", side_effect=geometry), \
             patch.dict(platform._RESTORE, clear=True):
            platform.set_state("mac:7", "maximize")
            platform.set_state("mac:7", "maximize")
            self.assertEqual(rect, maximized)
            self.assertEqual(platform._RESTORE["mac:7"], original)
            platform.set_state("mac:7", "restore")
            self.assertEqual(rect, original)
            self.assertNotIn("mac:7", platform._RESTORE)

    def test_failed_maximize_or_restore_does_not_corrupt_restore_geometry(self):
        row = {"id": "mac:7", "x": 0, "y": 24, "w": 1440, "h": 800,
               "fullscreen": False, "minimized": False}
        original = [100, 80, 500, 300]
        with patch.object(platform, "_uia"), \
             patch.object(platform, "resolve_ax_window", return_value=(row, object())), \
             patch.object(backend, "get_session", return_value=SimpleNamespace(outputs=[backend.Output("Main", 0, 0, 1440, 900)])), \
             patch.object(platform, "_visible_rect", return_value=[0, 24, 1440, 800]), \
             patch.object(platform, "_ax_geometry", side_effect=RuntimeError("geometry refused")), \
             patch.dict(platform._RESTORE, clear=True):
            with self.assertRaisesRegex(RuntimeError, "geometry refused"):
                platform.set_state("mac:7", "maximize")
            self.assertNotIn("mac:7", platform._RESTORE)
            platform._RESTORE["mac:7"] = original
            for action in ("maximize", "restore"):
                with self.assertRaisesRegex(RuntimeError, "geometry refused"):
                    platform.set_state("mac:7", action)
                self.assertEqual(platform._RESTORE["mac:7"], original)

    def _window_focus_fixture(self, *, listed_dialog=True, front_pid=42, focused="dialog"):
        # Distinct wrappers for the same AX reference ensure comparison uses
        # native element equality, not Python object identity or list indexes.
        class Window:
            def __init__(self, reference):
                self.reference = reference
            def __eq__(self, other):
                return isinstance(other, Window) and self.reference == other.reference
        document, dialog = Window("document"), Window("dialog")
        windows = [document, dialog] if listed_dialog else [document]
        roots = {42: object(), 99: object()}
        timeouts = set()
        def timeout(element, seconds):
            self.assertEqual(seconds, 0.5)
            timeouts.add(id(element))
            return 0
        ax = SimpleNamespace(AXUIElementCreateApplication=lambda pid: roots[pid],
                             AXUIElementSetMessagingTimeout=timeout)
        def get(element, attribute, default=None):
            self.assertIn(id(element), timeouts)
            if element is roots[42]:
                return {"AXWindows": windows,
                        "AXFocusedWindow": Window(focused) if focused else None}.get(attribute, default)
            if isinstance(element, Window):
                return {"AXTitle": "Budget.xlsx" if element.reference == "document" else "Paste Special",
                        "AXMain": element.reference == "document"}.get(attribute, default)
            return default
        app = SimpleNamespace(activationPolicy=lambda: 0, processIdentifier=lambda: 42,
                              localizedName=lambda: "Microsoft Excel", bundleIdentifier=lambda: "com.microsoft.Excel")
        workspace = SimpleNamespace(runningApplications=lambda: [app],
                                    frontmostApplication=lambda: SimpleNamespace(processIdentifier=lambda: front_pid))
        appkit = SimpleNamespace(NSApplicationActivationPolicyRegular=0,
                                 NSWorkspace=SimpleNamespace(sharedWorkspace=lambda: workspace))
        ui = SimpleNamespace(_ax=lambda: ax, _get=get,
                             _rect=lambda _: [0, 0, 500, 300])
        return ui, appkit, windows

    def test_foreground_uses_focused_dialog_while_document_remains_main(self):
        ui, appkit, _windows = self._window_focus_fixture()
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=appkit), \
             patch.object(platform, "_cg_windows", return_value=[]), \
             patch.dict(platform._AX_WINDOWS, clear=True):
            rows = platform._host_windows()
            document = next(row for row in rows if row["title"] == "Budget.xlsx")
            dialog = next(row for row in rows if row["title"] == "Paste Special")
            self.assertTrue(document["main"])
            self.assertFalse(document["active"])
            self.assertFalse(dialog["main"])
            self.assertTrue(dialog["focused"])
            self.assertEqual(len(rows), 2)  # equal focused reference must not duplicate the dialog
            self.assertEqual(platform.resolve_ax_window("foreground")[0]["id"], dialog["id"])
            self.assertEqual(platform.resolve_window("Microsoft Excel")["id"], dialog["id"])

    def test_focused_dialog_missing_from_axwindows_is_available_to_foreground_tools(self):
        ui, appkit, native_windows = self._window_focus_fixture(listed_dialog=False)
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=appkit), \
             patch.object(platform, "_cg_windows", return_value=[]), \
             patch.dict(platform._AX_WINDOWS, clear=True):
            row, element = platform.resolve_ax_window("foreground")
            self.assertEqual(row["title"], "Paste Special")
            self.assertEqual(element.reference, "dialog")
            self.assertEqual((row["x"], row["y"], row["w"], row["h"]), (0, 0, 500, 300))
            self.assertEqual(len(native_windows), 1)  # do not mutate the app's AXWindows array
            self.assertEqual(platform.resolve_window(row["id"])["id"], row["id"])

    def test_background_or_unfocused_main_document_is_not_reported_as_foreground(self):
        for front_pid, focused in ((99, "document"), (42, None)):
            with self.subTest(front_pid=front_pid, focused=focused):
                ui, appkit, _windows = self._window_focus_fixture(front_pid=front_pid, focused=focused)
                with patch.object(platform, "_uia", return_value=ui), \
                     patch.object(platform, "_appkit", return_value=appkit), \
                     patch.object(platform, "_cg_windows", return_value=[]), \
                     patch.dict(platform._AX_WINDOWS, clear=True):
                    self.assertTrue(any(row["main"] for row in platform._host_windows()))
                    with self.assertRaisesRegex(RuntimeError, "No focused application window"):
                        platform.resolve_window("foreground")

    def test_mission_control_walk_limits_native_calls_and_deduplicates_cycles(self):
        configured = {}
        calls = []
        children = {"dock": ["list", "list"], "list": ["dock", "button"], "button": []}
        def timeout(element, seconds):
            configured[element] = seconds
            return 0
        def get(element, attribute, default=None):
            self.assertGreater(configured[element], 0)
            self.assertLessEqual(configured[element], 0.5)
            calls.append((element, attribute))
            return children[element]
        ax = SimpleNamespace(AXUIElementSetMessagingTimeout=timeout)
        ui = SimpleNamespace(_ax=lambda: ax, _get=get)
        self.assertEqual(list(platform._walk_ax(ui, "dock")), ["dock", "list", "button"])
        self.assertEqual(calls, [(node, "AXChildren") for node in ("dock", "list", "button")])

    def test_mission_control_walk_enforces_elapsed_deadline_between_native_calls(self):
        clock = [0.0]
        timeouts = []
        def timeout(element, seconds):
            timeouts.append((element, seconds))
            return 0
        def get(element, attribute, default=None):
            clock[0] += 0.3
            return ["child"] if element == "dock" else []
        ui = SimpleNamespace(_ax=lambda: SimpleNamespace(AXUIElementSetMessagingTimeout=timeout), _get=get)
        with patch.object(platform.time, "monotonic", side_effect=lambda: clock[0]):
            with self.assertRaisesRegex(RuntimeError, "time limit"):
                list(platform._walk_ax(ui, "dock", deadline=0.4))
        self.assertAlmostEqual(clock[0], 0.6)
        self.assertTrue(all(0 < seconds <= 0.4 for _, seconds in timeouts))
        self.assertAlmostEqual(timeouts[-1][1], 0.1)

    def test_mission_control_walk_bounds_wide_child_queue_and_reports_truncation(self):
        consumed = []
        def children():
            for index in range(100_000):
                consumed.append(index)
                yield f"child:{index}"
        ui = SimpleNamespace(
            _ax=lambda: SimpleNamespace(AXUIElementSetMessagingTimeout=lambda *_: 0),
            _get=lambda node, *_: children() if node == "dock" else [])
        visited = []
        with self.assertRaisesRegex(RuntimeError, "node limit"):
            for node in platform._walk_ax(ui, "dock", max_nodes=3):
                visited.append(node)
        self.assertEqual(visited, ["dock", "child:0", "child:1"])
        self.assertEqual(consumed, [0, 1, 2])

    def test_mission_control_sets_root_timeout_before_inspecting_dock(self):
        configured = {}
        def timeout(element, seconds):
            configured[element] = seconds
            return 0
        def get(element, attribute, default=None):
            self.assertIn(element, configured)
            if attribute == "AXIdentifier":
                return "mc.spaces.list" if element == "spaces" else ""
            return ["spaces"] if element == "dock" else []
        ax = SimpleNamespace(AXUIElementSetMessagingTimeout=timeout,
                             AXUIElementCreateApplication=lambda pid: "dock")
        ui = SimpleNamespace(_ax=lambda: ax, _get=get)
        apps = SimpleNamespace(runningApplicationsWithBundleIdentifier_=lambda _: [
            SimpleNamespace(processIdentifier=lambda: 42)])
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=SimpleNamespace(NSRunningApplication=apps)), \
             patch.object(platform.subprocess, "run") as launch:
            self.assertEqual(platform._mission_control(), (ui, "dock", ["spaces"]))
        launch.assert_not_called()
        self.assertLessEqual(configured["dock"], 0.5)

    def test_mission_control_polls_share_one_deadline(self):
        clock = [0.0]
        deadlines = []
        def walk(ui, root, **kwargs):
            deadlines.append(kwargs["deadline"])
            clock[0] += 2.0
            return []
        ui = SimpleNamespace(_ax=lambda: SimpleNamespace(
            AXUIElementCreateApplication=lambda _: "dock",
            AXUIElementSetMessagingTimeout=lambda *_: 0))
        apps = SimpleNamespace(runningApplicationsWithBundleIdentifier_=lambda _: [
            SimpleNamespace(processIdentifier=lambda: 42)])
        with patch.object(platform, "_uia", return_value=ui), \
             patch.object(platform, "_appkit", return_value=SimpleNamespace(NSRunningApplication=apps)), \
             patch.object(platform, "_walk_ax", side_effect=walk), \
             patch.object(platform.subprocess, "run") as launch, \
             patch.object(platform.time, "monotonic", side_effect=lambda: clock[0]), \
             patch.object(backend, "_sleep"):
            with self.assertRaisesRegex(RuntimeError, "time limit"):
                platform._mission_control()
        self.assertEqual(deadlines, [8.0] * 4)
        self.assertEqual(launch.call_count, 1)
        self.assertLessEqual(launch.call_args.kwargs["timeout"], 5)

    def test_mission_control_refuses_unbounded_native_request_when_timeout_fails(self):
        ui = SimpleNamespace(_ax=lambda: SimpleNamespace(
            AXUIElementSetMessagingTimeout=lambda *_: -25202), _get=Mock())
        with self.assertRaisesRegex(RuntimeError, "AX error -25202"):
            list(platform._walk_ax(ui, "stale-dock"))
        ui._get.assert_not_called()

    def test_clipboard_table_round_trip_preserves_tabs_quotes_newlines_unicode(self):
        rows = [["Hello\tworld", 'a"b', "line1\nline2", "你好"], ["", "42", "=SUM(A1:A2)", "😀"]]
        self.assertEqual(platform.tsv_to_rows(platform.rows_to_tsv(rows)), rows)
        self.assertIn("&lt;script&gt;", platform.rows_to_html([["<script>"]]))

    def test_space_alias_survives_reorder_but_not_deleted_space(self):
        def managed(order):
            return [{"Display Identifier": "Main", "Current Space": {"id64": 2},
                     "Spaces": [{"id64": i, "type": 0} for i in order]}]
        aliases = {"Main:2": "Research", "Main:99": "Deleted"}
        rows = platform._space_rows(managed([2, 1]), aliases)
        self.assertEqual(rows[0]["name"], "Research")
        self.assertEqual(rows[0]["num"], 1)
        self.assertTrue(rows[0]["focused"])
        self.assertEqual(rows[1]["name"], "Desktop 2")
        with tempfile.TemporaryDirectory() as state, patch.dict(os.environ, {"FORGE_CU_STATE_DIR": state}), \
             patch.object(backend, "get_session"), patch.object(platform, "_managed_spaces", return_value=managed([1, 2])):
            platform._save_aliases(aliases)
            platform.list_workspaces()
            self.assertEqual(platform._aliases(), {"Main:2": "Research"})

    def test_host_desktop_reset_inventory_is_empty(self):
        with patch.object(backend, "in_sandbox", return_value=False), patch.object(platform, "_host_windows") as host:
            self.assertEqual(platform.list_windows("agent"), [])
            self.assertEqual(platform.list_windows("sway"), [])
            host.assert_not_called()

    def test_app_matching_rejects_ambiguous_substrings(self):
        apps = [{"id": "a", "name": "Google Chrome"}, {"id": "b", "name": "Google Chrome Canary"}]
        self.assertEqual(platform.match_app("Google Chrome", apps), apps[0])
        self.assertIsNone(platform.match_app("Google", apps))


if __name__ == "__main__":
    unittest.main()
