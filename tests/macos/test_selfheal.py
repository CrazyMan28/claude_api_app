"""Preserve Windows verification feedback without retrying partial mutations."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "resources/computer-use-macos"),
               str(ROOT / "resources/computer-use")]
import tools_macos as tools
from computer_use_mcp import selfheal


class VerificationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.log_path = Path(self.directory.name) / "selfheal.jsonl"
        for item in (
            patch.object(selfheal, "_LOG_FILE", self.log_path),
            patch.object(selfheal, "_misses", {}),
            patch.object(selfheal, "_SETTLE_STEPS", (0, 0, 0)),
            patch.dict(os.environ, {"JARVIS_SELF_HEAL": "1", "JARVIS_AGENT_SESSION": "test-session"}),
        ):
            item.start()
            self.addCleanup(item.stop)

    def logs(self):
        return [json.loads(line) for line in self.log_path.read_text().splitlines()]

    def test_unchanged_screen_escalates_without_replaying_actions(self):
        action = Mock(return_value={"clicked": "left"})
        with patch.object(selfheal, "_thumb", return_value=bytes(1024)):
            first = tools._healed("mouse_click", "active", action)
            tools._healed("mouse_click", "active", action)
            third = tools._healed("mouse_click", "active", action)
        self.assertEqual(action.call_count, 3)
        self.assertFalse(first["screen_changed"])
        self.assertIn("Verify with a screenshot", first["self_heal"]["hint"])
        self.assertIn("STOP", third["self_heal"]["hint"])
        self.assertEqual([entry["attempts"] for entry in self.logs()], [1, 1, 1])
        self.assertEqual(self.logs()[0]["session"], "test-session")

    def test_real_change_clears_previous_misses(self):
        selfheal._misses["active"] = 3
        with patch.object(selfheal, "_thumb", side_effect=[bytes(1024), bytes([255]) * 1024]):
            result = tools._healed("key_press", "active", lambda: {"pressed": "return"})
        self.assertTrue(result["screen_changed"])
        self.assertEqual(selfheal._misses["active"], 0)
        self.assertNotIn("hint", result["self_heal"])
        self.assertTrue(self.logs()[0]["screen_changed"])

    def test_verification_opt_out_still_executes_and_logs_once(self):
        action = Mock(return_value={"typed_chars": 5})
        with patch.dict(os.environ, {"JARVIS_SELF_HEAL": "0"}), patch.object(selfheal, "_thumb") as thumb:
            result = tools._healed("type_text", "active", action)
        action.assert_called_once_with()
        thumb.assert_not_called()
        self.assertEqual(result["self_heal"], {"attempts": 1})
        self.assertIsNone(result["screen_changed"])
        self.assertIsNone(self.logs()[0]["screen_changed"])

    def test_partial_mutation_error_is_logged_and_never_retried(self):
        action = Mock(side_effect=RuntimeError("failed after posting input"))
        with patch.object(selfheal, "_thumb", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "after posting"):
                tools._healed("mouse_drag", "active", action)
        action.assert_called_once_with()
        self.assertEqual(self.logs()[0]["attempts"], 1)
        self.assertEqual(self.logs()[0]["error"], "failed after posting input")

    def test_lost_capture_does_not_report_an_unchanged_screen(self):
        with patch.object(selfheal, "_thumb", side_effect=[bytes(1024), bytes(1024), None]):
            result = tools._healed("scroll", "active", lambda: {"scrolled": "down"})
        self.assertIsNone(result["screen_changed"])
        self.assertNotIn("hint", result["self_heal"])
        self.assertNotIn("active", selfheal._misses)

    def test_cancel_during_capture_prevents_a_late_mutation(self):
        action = Mock()
        with patch.object(selfheal, "_thumb", return_value=bytes(1024)), \
                patch.object(tools, "_check_cancel", side_effect=[None, InterruptedError("cancelled")]):
            with self.assertRaises(InterruptedError):
                tools._healed("mouse_click", "active", action)
        action.assert_not_called()
        self.assertEqual(self.logs()[0]["error"], "cancelled")


if __name__ == "__main__":
    unittest.main()
