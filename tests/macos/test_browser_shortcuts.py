"""CDP keyboard protocol contracts; real textarea behavior is tested in E2E."""
import sys
from pathlib import Path
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "resources/computer-use"))
from computer_use_mcp import browser_visual as bv


class BrowserShortcutTests(unittest.TestCase):
    def mac_combo(self, combo, **kwargs):
        with patch.object(bv, "_HOST_PLATFORM", "darwin"):
            return bv.combo_events(combo, **kwargs)

    def test_command_editing_navigation_selection_and_deletion(self):
        cases = {
            "cmd+a": "selectAll", "command+c": "copy", "meta+v": "paste",
            "cmd+x": "cut", "cmd+z": "undo", "cmd+shift+z": "redo",
            "shift+command+Z": "redo", "cmd+left": "moveToLeftEndOfLine",
            "cmd+right": "moveToRightEndOfLine", "cmd+up": "moveToBeginningOfDocument",
            "cmd+down": "moveToEndOfDocument", "cmd+backspace": "deleteToBeginningOfLine",
            "cmd+shift+left": "moveToLeftEndOfLineAndModifySelection",
            "shift+cmd+right": "moveToRightEndOfLineAndModifySelection",
            "cmd+shift+up": "moveToBeginningOfDocumentAndModifySelection",
            "cmd+shift+down": "moveToEndOfDocumentAndModifySelection",
        }
        for combo, command in cases.items():
            with self.subTest(combo=combo):
                commands = [event["params"]["commands"] for event in self.mac_combo(combo)
                            if "commands" in event["params"]]
                self.assertEqual(commands, [[command]])

    def test_option_words_and_cocoa_control_bindings(self):
        cases = {
            "option+left": ["moveWordLeft"], "alt+right": ["moveWordRight"],
            "option+shift+left": ["moveWordLeftAndModifySelection"],
            "shift+alt+right": ["moveWordRightAndModifySelection"],
            "option+backspace": ["deleteWordBackward"], "option+delete": ["deleteWordForward"],
            "option+up": ["moveBackward", "moveToBeginningOfParagraph"],
            "option+down": ["moveForward", "moveToEndOfParagraph"],
            "ctrl+a": ["moveToBeginningOfParagraph"], "ctrl+e": ["moveToEndOfParagraph"],
            "ctrl+b": ["moveBackward"], "ctrl+f": ["moveForward"],
            "ctrl+h": ["deleteBackward"], "ctrl+d": ["deleteForward"],
            "ctrl+k": ["deleteToEndOfParagraph"], "ctrl+t": ["transpose"],
            "ctrl+alt+shift+b": ["moveWordBackwardAndModifySelection"],
        }
        for combo, expected in cases.items():
            with self.subTest(combo=combo):
                commands = [command for event in self.mac_combo(combo)
                            for command in event["params"].get("commands", [])]
                self.assertEqual(commands, expected)

    def test_commands_apply_only_to_key_down_and_respect_held_modifiers(self):
        events = self.mac_combo("z", base_modifiers=bv.MOD_META | bv.MOD_SHIFT)
        self.assertEqual(events[0]["params"]["commands"], ["redo"])
        for event in self.mac_combo("cmd+shift+a") + bv.release_modifier_events():
            if event["params"]["type"] == "keyUp" or event["params"]["key"] in {"Meta", "Shift"}:
                self.assertNotIn("commands", event["params"])
        self.assertFalse(any(event["params"].get("commands") for event in self.mac_combo("ctrl+cmd+a")))

    def test_mac_does_not_send_windows_vk_as_native_keycode_or_duplicate_insertion(self):
        original_platform = sys.platform
        with patch.object(bv, "_HOST_PLATFORM", "darwin"):
            events = bv.text_events("a\nb") + bv.combo_events("cmd+a")
            self.assertEqual(sys.platform, original_platform, "platform detection must remain process-local")
        self.assertTrue(all("nativeVirtualKeyCode" not in event["params"] for event in events))
        letter = events[0]["params"]
        self.assertEqual((letter["code"], letter["windowsVirtualKeyCode"]), ("KeyA", 65))
        self.assertEqual(sum(event["params"].get("text") == "\r" for event in events), 1)
        self.assertFalse(any(command.startswith("insert") for event in events
                             for command in event["params"].get("commands", [])))

    def test_other_platform_protocol_remains_unchanged(self):
        expected = [
            {"method": "Input.dispatchKeyEvent", "params": {"type": "rawKeyDown", "modifiers": 2,
                "key": "Control", "code": "ControlLeft", "windowsVirtualKeyCode": 17,
                "nativeVirtualKeyCode": 17, "location": 1}},
            {"method": "Input.dispatchKeyEvent", "params": {"type": "rawKeyDown", "modifiers": 2,
                "key": "a", "code": "KeyA", "windowsVirtualKeyCode": 65, "nativeVirtualKeyCode": 65}},
            {"method": "Input.dispatchKeyEvent", "params": {"type": "keyUp", "modifiers": 2,
                "key": "a", "code": "KeyA", "windowsVirtualKeyCode": 65, "nativeVirtualKeyCode": 65}},
            {"method": "Input.dispatchKeyEvent", "params": {"type": "keyUp", "modifiers": 0,
                "key": "Control", "code": "ControlLeft", "windowsVirtualKeyCode": 17,
                "nativeVirtualKeyCode": 17, "location": 1}},
        ]
        for platform in ("win32", "linux", "android"):
            with self.subTest(platform=platform), patch.object(bv, "_HOST_PLATFORM", platform):
                self.assertEqual(bv.combo_events("ctrl+a"), expected)
                for event in bv.combo_events("cmd+shift+z") + bv.text_events("a\nB"):
                    self.assertNotIn("commands", event["params"])
                    self.assertEqual(event["params"]["nativeVirtualKeyCode"], event["params"]["windowsVirtualKeyCode"])


if __name__ == "__main__":
    unittest.main()
