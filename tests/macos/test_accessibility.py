"""Portable contract tests for the native AX/Vision adapters.

These deliberately don't claim to test macOS's permission UI or real apps;
those are covered by the Mac acceptance checklist. The fake AX server models
failure codes, live references, actions, and value acknowledgements.
"""

from __future__ import annotations

import math
import sys
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "resources" / "computer-use-macos"))

import mac_ocr as ocr
import mac_uia as uia


class Element:
    def __init__(self, role="AXButton", title="", **attributes):
        self.attributes = {"AXRole": role, "AXTitle": title, "AXPosition": (10.5, -50.5),
                           "AXSize": (90, 30), "AXEnabled": True, **attributes}
        self.settable = set()
        self.actions = []
        self.calls = []
        self.pid = 123
        self.valid = True
        self.acknowledge = True


class FakeAX:
    kAXValueCGPointType = 1
    kAXValueCGSizeType = 2

    def AXUIElementCopyAttributeValue(self, element, attr, unused):
        if not element.valid:
            return -25202, None
        return (0, element.attributes[attr]) if attr in element.attributes else (-25205, None)

    def AXUIElementSetAttributeValue(self, element, attr, value):
        if attr not in element.settable:
            return -25205
        element.calls.append((attr, value))
        if element.acknowledge:
            element.attributes[attr] = value
        return 0

    def AXUIElementCopyActionNames(self, element, unused):
        return 0, element.actions

    def AXUIElementPerformAction(self, element, action):
        if action not in element.actions:
            return -25206
        element.calls.append((action,))
        if action == "AXPress" and element.acknowledge:
            if element.attributes["AXRole"] == "AXCheckBox":
                element.attributes["AXValue"] = 0 if element.attributes.get("AXValue") else 1
            if element.attributes["AXRole"] in ("AXRadioButton", "AXTab"):
                element.attributes["AXValue"] = 1
        return 0

    def AXUIElementIsAttributeSettable(self, element, attr, unused):
        return 0, attr in element.settable

    def AXUIElementGetPid(self, element, unused):
        return (0, element.pid) if element.valid else (-25202, None)

    def AXValueGetValue(self, value, kind, unused):
        return True, value

    def AXUIElementSetMessagingTimeout(self, element, timeout):
        return 0


class AccessibilityTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeAX()
        self.root = Element("AXWindow", "Test", AXChildren=[])
        self.patches = [patch.object(uia, "_ax", return_value=self.fake),
                        patch.object(uia, "_require_accessibility"),
                        patch.object(uia, "_window_root", return_value=("mac:42", self.root))]
        for active in self.patches:
            active.start()
        uia._CACHE.clear()

    def tearDown(self):
        for active in reversed(self.patches):
            active.stop()
        uia._CACHE.clear()

    def test_role_normalization_accepts_uia_and_ax_names(self):
        for value in ("button", "Button", "ButtonControl", "AXButton"):
            self.assertEqual(uia.normalize_type(value), "ButtonControl")
        self.assertEqual(uia.normalize_type("AXTextField"), "EditControl")
        self.assertEqual(uia.normalize_type("combobox"), "ComboBoxControl")
        self.assertIsNone(uia.normalize_type("  "))

    def test_rect_keeps_negative_display_origin(self):
        element = Element(AXPosition=(-1600, 20), AXSize=(200, 100))
        self.assertEqual(uia._rect(element), [-1600, 20, 200, 100])

    def test_invalid_geometry_and_invalid_elements_do_not_become_zero_boxes(self):
        element = Element(AXPosition=(math.nan, 0))
        with self.assertRaises(uia.AccessibilityError):
            uia._rect(element)
        element.valid = False
        with self.assertRaisesRegex(uia.AccessibilityError, "no longer valid"):
            uia._get(element, "AXTitle", "fallback")

    def test_tree_is_bounded_and_handles_cycles(self):
        first, second = Element(title="First"), Element(title="Second")
        self.root.attributes["AXChildren"] = [first, second]
        first.attributes["AXChildren"] = [self.root]
        result = uia.tree(max_nodes=2, max_depth=40)
        self.assertEqual(result["count"], 2)
        self.assertTrue(result["truncated"])
        self.assertEqual(result["window"], "mac:42")
        result = uia.tree(max_nodes=30, max_depth=40)
        self.assertEqual(result["count"], 3)

    def test_distinct_elements_with_same_hash_are_not_dropped(self):
        class Collision(Element):
            def __hash__(self):
                return 7
        self.root.attributes["AXChildren"] = [Collision(title="A"), Collision(title="B")]
        self.assertEqual(uia.tree()["count"], 3)

    def test_hidden_elements_are_excluded_but_zero_size_groups_are_walked(self):
        group = Element("AXGroup", AXSize=(0, 0), AXChildren=[Element(title="Visible")])
        hidden = Element(title="Hidden", AXHidden=True)
        self.root.attributes["AXChildren"] = [group, hidden]
        names = [node["name"] for node in uia.tree()["elements"]]
        self.assertIn("Visible", names)
        self.assertNotIn("Hidden", names)

    def test_find_matches_normalized_type_name_and_identifier(self):
        text = Element("AXTextField", "Name Box", AXIdentifier="sheet-name", AXValue="A1")
        self.root.attributes["AXChildren"] = [text]
        result = uia.find(name="name box", control_type="edit", automation_id="sheet-name")
        self.assertEqual(result["count"], 1)
        self.assertEqual(result["elements"][0]["value"], "A1")
        self.assertEqual(uia.find(name="not here")["elements"], [])

    def test_secure_fields_never_return_values(self):
        secure = Element("AXTextField", "Password", AXSubrole="AXSecureTextField", AXValue="secret")
        secure.settable.add("AXValue")
        result = uia._describe(secure, "example", 0)
        self.assertNotIn("value", result)

    def test_id_resolves_live_element_and_expired_id_never_rebinds(self):
        element = Element(title="Save")
        key = uia._remember(None, element)
        got, returned = uia._resolve(key, None, None, None, "foreground")
        self.assertIs(got, element)
        self.assertEqual(returned, key)
        uia._CACHE[key].created = time.monotonic() - 121
        with self.assertRaisesRegex(uia.AccessibilityError, "expired"):
            uia._resolve(key, None, None, None, "foreground")

    def test_replaced_or_invalid_control_reference_is_rejected(self):
        element = Element(AXIdentifier="old")
        key = uia._remember(None, element)
        element.attributes["AXIdentifier"] = "new"
        with self.assertRaisesRegex(uia.AccessibilityError, "changed"):
            uia._resolve(key, None, None, None, "foreground")
        self.assertNotIn(key, uia._CACHE)

    def test_recycled_virtualized_control_with_new_name_is_rejected(self):
        element = Element(title="Save")
        element.actions.append("AXPress")
        key = uia._remember(None, element)
        element.attributes["AXTitle"] = "Delete"
        with self.assertRaisesRegex(uia.AccessibilityError, "changed"):
            uia.click(eid=key)
        self.assertEqual(element.calls, [])

    def test_click_uses_native_action_and_propagates_failure(self):
        element = Element(title="Save")
        element.actions.append("AXPress")
        key = uia._remember(None, element)
        self.assertEqual(uia.click(eid=key)["via"], "accessibility")
        self.assertEqual(element.calls, [("AXPress",)])
        with patch.object(self.fake, "AXUIElementPerformAction", return_value=-25204):
            with self.assertRaisesRegex(uia.AccessibilityError, "did not answer"):
                uia.click(eid=key)

    def test_disabled_click_does_not_perform_any_action(self):
        element = Element(AXEnabled=False)
        element.actions.append("AXPress")
        key = uia._remember(None, element)
        with self.assertRaisesRegex(uia.AccessibilityError, "disabled"):
            uia.click(eid=key)
        self.assertEqual(element.calls, [])

    def test_set_value_checks_application_acknowledgement(self):
        element = Element("AXTextField", AXValue="before")
        element.settable.add("AXValue")
        key = uia._remember(None, element)
        result = uia.set_value("after 🚀", eid=key)
        self.assertEqual(result["set"]["value"], "after 🚀")
        element.acknowledge = False
        with self.assertRaisesRegex(uia.AccessibilityError, "did not confirm"):
            uia._wait_attribute(element, "AXValue", "ignored", timeout=0)

    def test_toggle_expand_and_select_verify_values(self):
        checkbox = Element("AXCheckBox", AXValue=0)
        checkbox.actions.append("AXPress")
        key = uia._remember(None, checkbox)
        self.assertTrue(uia.toggle(eid=key)["toggled"]["toggled"])
        item = Element("AXRow", AXSelected=False, AXExpanded=False)
        item.settable.update(["AXSelected", "AXExpanded"])
        key = uia._remember(None, item)
        uia.expand(eid=key)
        uia.select(eid=key)
        self.assertTrue(item.attributes["AXSelected"])
        self.assertTrue(item.attributes["AXExpanded"])

    def test_permission_denial_prevents_tree_reads(self):
        with patch.object(uia, "_require_accessibility", side_effect=RuntimeError("Accessibility permission denied")):
            with self.assertRaisesRegex(RuntimeError, "permission denied"):
                uia.tree()

    def test_cancellation_prevents_read_and_mutating_ax_calls(self):
        element = Element(title="Save")
        element.actions.append("AXPress")
        with patch.object(uia, "_check_cancel", side_effect=InterruptedError("cancelled")):
            with self.assertRaises(InterruptedError):
                uia._get(element, "AXTitle")
            with self.assertRaises(InterruptedError):
                uia._action(element, "AXPress")
        self.assertEqual(element.calls, [])

    def test_mixed_checkbox_state_is_preserved(self):
        element = Element("AXCheckBox", AXValue=2)
        element.actions.append("AXPress")
        key = uia._remember(None, element)
        self.assertEqual(uia._describe(element, key, 0)["toggle_state"], "mixed")
        result = uia.toggle(eid=key)
        self.assertNotEqual(element.attributes["AXValue"], 2)
        self.assertNotIn("toggle_state", result["toggled"])


class OcrTests(unittest.TestCase):
    def test_normalized_vision_rect_flips_vertical_axis(self):
        rectangle = ocr.normalized_box(((0.1, 0.7), (0.2, 0.1)), 1000, 500)
        self.assertAlmostEqual(rectangle[0], 100)
        self.assertAlmostEqual(rectangle[1], 100)
        self.assertAlmostEqual(rectangle[2], 200)
        self.assertAlmostEqual(rectangle[3], 50)

    def test_normalized_boxes_are_clipped_and_nan_is_rejected(self):
        self.assertEqual(ocr.normalized_box(((-0.1, 0.8), (0.4, 0.4)), 100, 100),
                         (0, 0, 30.000000000000004, 19.999999999999996))
        with self.assertRaises(ValueError):
            ocr.normalized_box(((math.nan, 0), (1, 1)), 100, 100)

    def test_utf16_range_handles_astral_unicode(self):
        text = "A🚀 Name"
        self.assertEqual(ocr.utf16_range(text, 3, 7), (4, 4))
        self.assertEqual(ocr.utf16_range(text, 1, 2), (1, 2))
        with self.assertRaises(ValueError):
            ocr.utf16_range(text, -1, 2)

    def test_boxes_include_retina_scale_and_negative_origin(self):
        self.assertEqual(ocr.map_box(200, 100, 80, 40, (-1600, 20), 2), [-1500, 70, 40, 20])
        with self.assertRaises(ValueError):
            ocr.map_box(0, 0, 1, 1, (0, 0), 0)

    def test_phrase_matching_returns_minimal_box_and_multiple_matches(self):
        raw = [("the Total amount Total", [("the", 0, 0, 20, 10), ("Total", 25, 0, 30, 10),
                                             ("amount", 60, 0, 40, 10), ("Total", 105, 0, 30, 10)])]
        lines = ocr.build_lines(raw, (0, 0), 1)
        hits = ocr.find_phrase(lines, " total ", exact=True)
        self.assertEqual([hit["rect"] for hit in hits], [[25, 0, 30, 10], [105, 0, 30, 10]])
        self.assertEqual(ocr.find_phrase(lines, "Total amount", exact=True)[0]["rect"], [25, 0, 75, 10])
        with self.assertRaises(ValueError):
            ocr.find_phrase(lines, " ")

    def test_unicode_phrase_matching_is_case_insensitive(self):
        lines = ocr.build_lines([("Straße", [("Straße", 0, 0, 30, 10)])], (0, 0), 1)
        self.assertEqual(len(ocr.find_phrase(lines, "STRASSE", True)), 1)

    def test_capture_rect_clips_window_to_negative_origin_display(self):
        class Rect:
            def __init__(self, x, y, w, h):
                self.x, self.y, self.w, self.h = x, y, w, h
            def as_dict(self):
                return dict(x=self.x, y=self.y, w=self.w, h=self.h)
        backend = types.SimpleNamespace(_screen=types.SimpleNamespace(Rect=Rect),
            get_session=lambda _: types.SimpleNamespace(bbox={"x": -1000, "y": 0, "w": 2000, "h": 1000}))
        with patch.dict(sys.modules, {"backend_macos": backend}):
            area = ocr._capture_rect({"x": -1100, "y": -20, "w": 300, "h": 200}, None)
            self.assertEqual(area.as_dict(), {"x": -1000, "y": 0, "w": 200, "h": 180})
            with self.assertRaisesRegex(RuntimeError, "off-screen"):
                ocr._capture_rect({"x": 2000, "y": 0, "w": 100, "h": 100}, None)


if __name__ == "__main__":
    unittest.main()
