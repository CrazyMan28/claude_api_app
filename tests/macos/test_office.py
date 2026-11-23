"""Portable contracts and opt-in native Office tests.

Run portable tests with ``python3 -m unittest discover -s tests/macos -p test_office.py``.
On an interactive Mac with licensed Office, PyObjC, and Automation permission,
set FORGE_NATIVE_OFFICE_TESTS=1 to also exercise actual Apple Events. Native
tests create their own temporary documents and close only those documents.
Do not interact with Office while this opt-in suite is running. Excel/Word/PPT
installation and successful real exports are required, rather than silently
marking missing Office or denied Automation as a native pass.
"""
from __future__ import annotations

import importlib
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "resources" / "computer-use-macos"))
import mac_office as office
import mac_sheet as sheet


class Descriptor:
    def __init__(self, kind, value=None):
        self.kind, self.value, self.params = kind, value, {}

    @classmethod
    def descriptorWithEnumCode_(cls, value):
        return cls("enum", value)

    @classmethod
    def descriptorWithTypeCode_(cls, value):
        return cls("type", value)

    @classmethod
    def descriptorWithBoolean_(cls, value):
        return cls("bool", value)

    @classmethod
    def descriptorWithInt32_(cls, value):
        return cls("long", value)

    @classmethod
    def descriptorWithString_(cls, value):
        return cls("utxt", value)

    @classmethod
    def descriptorWithDescriptorType_bytes_length_(cls, kind, data, length):
        return cls(kind.to_bytes(4, "big").decode("ascii"), data[:length])

    @classmethod
    def listDescriptor(cls):
        return cls("list", [])

    @classmethod
    def appleEventWithEventClass_eventID_targetDescriptor_returnID_transactionID_(cls, *args):
        return cls("aevt", args)

    def insertDescriptor_atIndex_(self, desc, index):
        self.value.insert(index - 1, desc)

    def setParamDescriptor_forKeyword_(self, desc, keyword):
        self.params[keyword] = desc

    def descriptorType(self):
        return office._fourcc(self.kind)

    def descriptorAtIndex_(self, index):
        return self.value[index - 1]

    def numberOfItems(self):
        return len(self.value)

    def typeCodeValue(self):
        return self.value

    def enumCodeValue(self):
        return self.value

    def booleanValue(self):
        return self.value

    def int32Value(self):
        return self.value

    def stringValue(self):
        return self.value

    def data(self):
        return self.value

    def coerceToDescriptorType_(self, _type):
        return self


class DescriptorTests(unittest.TestCase):
    def test_nested_values_keep_types_and_arbitrary_text(self):
        values = [False, True, 12, 1.25, None, "\"\nend tell\ndo shell script \"bad\"", ["雪", "🙂", "tab\tnewline\n"]]
        self.assertEqual(office._decode(office._encode(values, Descriptor)), values)

    def test_enum_is_a_four_character_code_not_a_windows_integer(self):
        enum = office.EnumValue(office._fourcc("pPDF"))
        self.assertEqual(office._decode(office._encode(enum, Descriptor)), enum)
        self.assertEqual(office._encode(32, Descriptor).kind, "long")

    def test_invalid_numbers_do_not_reach_office(self):
        for value in (float("inf"), float("nan"), 2**60):
            with self.assertRaises(ValueError):
                office._encode(value, Descriptor)

    def test_handler_parameters_are_not_source_interpolation(self):
        captured = {}
        class Script:
            @classmethod
            def alloc(cls):
                return cls()
            def initWithSource_(self, source):
                captured["source"] = source
                return self
            def compileAndReturnError_(self, _):
                return True, None
            def executeAppleEvent_error_(self, event, _):
                captured["event"] = event
                return Descriptor.descriptorWithString_("ok"), None
        class Pool:
            @classmethod
            def alloc(cls):
                return cls()
            def init(self):
                return self
            def drain(self):
                captured["drained"] = True
        native = types.SimpleNamespace(NSAppleScript=Script, NSAppleEventDescriptor=Descriptor, NSAutoreleasePool=Pool)
        attack = '"\nend tell\ndo shell script "touch /tmp/forged"'
        with patch.object(office, "installed", return_value=True), patch.object(office, "_running", return_value=True), patch.object(office, "_native", return_value=native):
            self.assertEqual(office._execute("word", "return item 1 of params", [attack]), "ok")
        self.assertNotIn(attack, captured["source"])
        self.assertIn("with timeout of 30 seconds", captured["source"])
        self.assertEqual(office._decode(captured["event"].params[office._fourcc("----")]), [[attack]])
        self.assertTrue(captured["drained"])

    def test_permission_and_timeout_errors_explain_recovery(self):
        self.assertIn("Automation", str(office._error("excel", {"NSAppleScriptErrorNumber": -1743})))
        self.assertIn("may have started", str(office._error("word", {"NSAppleScriptErrorNumber": -1712})))

    def test_cancellation_during_compile_never_sends_office_mutation(self):
        cancelled = False
        def check():
            if cancelled:
                raise InterruptedError("Office operation cancelled")
        def compile_script(_):
            nonlocal cancelled
            cancelled = True
            return True, None
        script = Mock()
        script.compileAndReturnError_.side_effect = compile_script
        pool = Mock()
        native = types.SimpleNamespace(
            NSAppleScript=Mock(), NSAppleEventDescriptor=Descriptor,
            NSAutoreleasePool=Mock())
        native.NSAppleScript.alloc.return_value.initWithSource_.return_value = script
        native.NSAutoreleasePool.alloc.return_value.init.return_value = pool
        with patch.object(office, "installed", return_value=True), \
                patch.object(office, "_running", return_value=True), \
                patch.object(office, "_native", return_value=native), \
                patch.object(office._bw, "_check_cancel", side_effect=check):
            with self.assertRaisesRegex(InterruptedError, "cancelled"):
                office._execute("word", "set content of active document to item 1 of params", ["replacement"])
        script.executeAppleEvent_error_.assert_not_called()
        pool.drain.assert_called_once()

    def test_cancelled_office_operation_does_not_probe_or_compile(self):
        with patch.object(office._bw, "_check_cancel", side_effect=InterruptedError("cancelled")), \
                patch.object(office, "installed") as installed, patch.object(office, "_native") as native:
            with self.assertRaises(InterruptedError):
                office._execute("excel", "return true", [], create=True)
        installed.assert_not_called()
        native.assert_not_called()

    def test_missing_app_does_not_try_native_automation(self):
        with patch.object(office, "installed", return_value=False), patch.object(office, "_native") as native:
            with self.assertRaisesRegex(RuntimeError, "not installed"):
                office._execute("excel", "return true", [], create=True)
            native.assert_not_called()


class OfficeContractTests(unittest.TestCase):
    def test_range_math_and_bounds(self):
        self.assertEqual(office._write_address("$Z$3", 2, 3), "Z3:AB4")
        self.assertEqual(office._write_address("XFD1048576", 1, 1), "XFD1048576:XFD1048576")
        for start, height, width in (("XFD1", 1, 2), ("A1048576", 2, 1), ("A0", 1, 1), ("A1:B2", 1, 1)):
            with self.assertRaises(ValueError):
                office._write_address(start, height, width)

    def test_ragged_rows_are_padded_without_mutation(self):
        value = [[1, None], ["a"]]
        self.assertEqual(office.pad_rows(value), [[1, ""], ["a", ""]])
        self.assertEqual(value, [[1, None], ["a"]])
        for invalid in ([], [[]], ["not a row"], [[1] * 20_001]):
            with self.assertRaises(ValueError):
                office.pad_rows(invalid)

    def test_scalar_excel_reads_are_two_dimensional(self):
        with patch.object(office, "_execute", return_value=["Book1", "Sheet1", "$A$1", 42, "=6*7"]) as run:
            result = office.excel_read("A1", formulas=True)
        self.assertEqual(result["values"], [[42]])
        self.assertEqual(result["formulas"], [["=6*7"]])
        self.assertEqual(result["address"], "A1")
        self.assertEqual(run.call_args.args[2], ["", "", "A1", True])

    def test_excel_write_requires_readback(self):
        with patch.object(office, "_execute", return_value=["Book1", "Sheet1", [["x", "=1+1"], [3, ""]]]) as run:
            result = office.excel_write("Z2", [["x", "=1+1"], [3]])
        self.assertEqual(result, {"book": "Book1", "sheet": "Sheet1", "address": "Z2:AA3", "rows": 2, "cols": 2})
        self.assertEqual(run.call_args.args[2][3], [["x", "=1+1"], [3, ""]])
        with patch.object(office, "_execute", return_value=["Book1", "Sheet1", [["old"]]]):
            with self.assertRaisesRegex(RuntimeError, "readback differs"):
                office.excel_write("A1", [["new"]])
        with patch.object(office, "_execute", return_value=["Book1", "Sheet1", [["=1+1"]]]):
            with self.assertRaisesRegex(RuntimeError, "readback differs"):
                office.excel_write("A1", [["=2+2"]])
        self.assertEqual(office._formula_key('=SUM(A1)&"Hello"'), '=sum(a1)&"Hello"')
        self.assertNotEqual(office._formula_key('="Hello"'), office._formula_key('="hello"'))

    def test_excel_actions_keep_existing_contract(self):
        with patch.object(office, "_execute", return_value=["Book1", "Sheet1"]):
            for action, arg in (("save", None), ("recalc", None), ("autofit", None), ("activate_sheet", "Sheet2"), ("select", "A1:C3")):
                self.assertEqual(office.excel_run(action, arg)["action"], action)
        with patch.object(office, "_execute", return_value="Book2"):
            self.assertEqual(office.excel_run("new_workbook"), {"action": "new_workbook", "book": "Book2"})
        with patch.object(office, "_execute", return_value="Result"):
            self.assertEqual(office.excel_run("add_sheet", "Result"), {"action": "add_sheet", "sheet": "Result"})
        with patch.object(office, "_execute", return_value=["Book1", ["One", "Two"]]):
            self.assertEqual(office.excel_run("list_sheets")["sheets"], ["One", "Two"])
        with self.assertRaises(ValueError):
            office.excel_run("unexpected")

    def test_word_text_and_replacement_contract(self):
        with patch.object(office, "_execute", return_value=["Doc", "hello\rworld"]):
            self.assertEqual(office.word_read(max_chars=5), {"document": "Doc", "text": "hello", "chars": 11, "truncated": True})
        with patch.object(office, "_execute", return_value=["Doc", "hello", "hello\rworld"]):
            self.assertEqual(office.word_insert("world")["inserted_chars"], 5)
        with patch.object(office, "_execute", return_value=["Doc", "world", "world"]):
            with self.assertRaisesRegex(RuntimeError, "did not return"):
                office.word_insert("world")
        with patch.object(office, "_execute", return_value=["Doc", "Cat scatter cat", "dog scatter dog"]):
            self.assertEqual(office.word_find_replace("cat", "dog", whole_word=True)["replaced_approx"], 2)
        with patch.object(office, "_execute", return_value=["Doc", "same", "same"]):
            with self.assertRaisesRegex(RuntimeError, "did not change"):
                office.word_find_replace("same", "changed")

    def test_presentation_output_shapes_and_readback(self):
        with patch.object(office, "_execute", return_value=["Deck", [[1, 2, [[1, "Title", "Hello\rWorld"], [2, "Picture", None]]]]]):
            output = office.ppt_list()
        self.assertEqual(output["slides"][0]["shapes"][0]["text"], "Hello\nWorld")
        self.assertIsNone(output["slides"][0]["shapes"][1]["text"])
        with patch.object(office, "_execute", return_value=["Deck", "Title", "replacement"]) as run:
            self.assertEqual(office.ppt_set_text(1, "1", "replacement")["shape"], "Title")
            self.assertEqual(run.call_args.args[2], ["", 1, 1, "replacement"])
        with patch.object(office, "_execute", return_value=["Deck", "Title", "unchanged"]):
            with self.assertRaisesRegex(RuntimeError, "readback"):
                office.ppt_set_text(1, "Title", "replacement")

    def test_new_slide_layout_uses_typed_enum(self):
        enum = office.EnumValue(1234)
        with patch.object(office, "_layout_code", return_value=enum), patch.object(office, "_execute", return_value=["Deck", 2]) as run:
            self.assertEqual(office.ppt_add_slide("Title", "Body", 2, 2), {"presentation": "Deck", "slide": 2})
        self.assertIs(run.call_args.args[2][3], enum)

    def test_saving_requires_a_real_output_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = str(Path(directory) / "out.pdf")
            with patch.object(office, "_enum", return_value=office.EnumValue(1234)), patch.object(office, "_execute", return_value="Deck"):
                with self.assertRaisesRegex(RuntimeError, "did not create"):
                    office.ppt_export(path, "pdf")
                Path(path).write_bytes(b"%PDF-1.4\n")
                with self.assertRaisesRegex(RuntimeError, "did not update"):
                    office.ppt_export(path, "pdf")
            with patch.object(office, "_enum", return_value=office.EnumValue(1234)), patch.object(office, "_execute", side_effect=lambda *a, **kw: Path(path).write_bytes(b"%PDF-1.4\nupdated\n")):
                self.assertEqual(office.ppt_export(path, "pdf"), {"saved": path, "format": "pdf"})

    def test_installed_dictionary_enum_lookup(self):
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / "Office.app"
            resources = app / "Contents" / "Resources"
            resources.mkdir(parents=True)
            (resources / "Office.sdef").write_text('<dictionary><suite><enumeration><enumerator name="save as PDF" code="pPDF"/></enumeration></suite></dictionary>')
            values = office._dictionary(str(app), app.stat().st_mtime)
        self.assertEqual(values["saveaspdf"], office._fourcc("pPDF"))

    def test_dictionary_falls_back_when_plist_names_a_missing_file(self):
        import plistlib
        with tempfile.TemporaryDirectory() as directory:
            app = Path(directory) / "Office.app"
            (app / "Contents").mkdir(parents=True)
            (app / "Contents" / "Info.plist").write_bytes(plistlib.dumps({"NSScriptingDefinition": "missing.sdef"}))
            proc = types.SimpleNamespace(returncode=0, stdout=b'<dictionary><enumerator name="save as PDF" code="pPDF"/></dictionary>')
            with patch.object(office.subprocess, "run", return_value=proc) as run:
                values = office._dictionary(str(app), app.stat().st_mtime)
            self.assertEqual(values["saveaspdf"], office._fourcc("pPDF"))
            self.assertEqual(run.call_args.kwargs["timeout"], 15)


class SpreadsheetTests(unittest.TestCase):
    def test_reference_validation_and_top_left(self):
        for value, first in (("B7", "B7"), ("$A$1:D20", "A1"), ("'Bob''s Sheet'!B2:C5", "'Bob''s Sheet'!B2"), ("A:C", "A1"), ("3:5", "A3")):
            self.assertTrue(sheet.valid_ref(value), value)
            self.assertEqual(sheet.top_left(value), first)
        for value in ("A0", "A1\nB2", "=DELETE()", "A-1", "A1:B", "", "'bad\nname'!A1"):
            self.assertFalse(sheet.valid_ref(value), value)

    def test_address_typing_requires_correct_focus(self):
        node = {"eid": "address", "name": "Name Box", "type": "Edit", "rect": [10, 10, 100, 20]}
        backend = types.SimpleNamespace(key_press=Mock())
        uia = types.SimpleNamespace(click=Mock(), set_value=Mock(), focused=Mock(return_value={"element": {"name": "Cell", "type": "Edit", "rect": [50, 50, 20, 20]}}))
        with patch.dict(sys.modules, {"backend_macos": backend, "mac_uia": uia}):
            with self.assertRaisesRegex(RuntimeError, "did not gain focus"):
                sheet._type_into_box(node, "B7")
        uia.set_value.assert_not_called()
        backend.key_press.assert_not_called()

    def test_name_box_submission_checks_selection(self):
        node = {"eid": "address", "name": "Name Box", "type": "Edit", "rect": [10, 10, 100, 20]}
        backend = types.SimpleNamespace(key_press=Mock())
        uia = types.SimpleNamespace(click=Mock(), set_value=Mock(), focused=Mock(return_value={"element": node}))
        with patch.dict(sys.modules, {"backend_macos": backend, "mac_uia": uia}):
            sheet._type_into_box(node, "B7")
        uia.set_value.assert_called_once_with("B7", eid="address", window="foreground")
        backend.key_press.assert_called_once_with("enter")

    def test_no_typing_if_go_to_dialog_is_not_verified(self):
        backend = types.SimpleNamespace(key_press=Mock())
        uia = types.SimpleNamespace(set_value=Mock())
        platform = types.SimpleNamespace(activate=Mock())
        with patch.dict(sys.modules, {"backend_macos": backend, "mac_uia": uia, "mac_platform": platform}), patch.object(sheet, "_name_box", return_value=None), patch.object(sheet, "_reference_field", return_value=None), patch.object(sheet.time, "monotonic", side_effect=[0, 1, 4]), patch.object(sheet.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "No text was entered"):
                sheet.goto("A5")
        backend.key_press.assert_called_once_with("ctrl+g")
        uia.set_value.assert_not_called()

    def test_mac_shortcuts_keep_control_separate_from_command(self):
        backend = types.SimpleNamespace(key_press=Mock())
        with patch.dict(sys.modules, {"backend_macos": backend}), patch.object(sheet, "_context", return_value=("com.microsoft.Excel", "Book1")):
            self.assertEqual(sheet.shortcut("copy")["keys"], "cmd+c")
            self.assertEqual(sheet.shortcut("select_column")["keys"], "ctrl+space")
            self.assertEqual(sheet.shortcut("redo")["keys"], "cmd+y")
        with patch.dict(sys.modules, {"backend_macos": backend}), patch.object(sheet, "_context", return_value=("com.google.Chrome", "Budget - Google Sheets")):
            self.assertEqual(sheet.shortcut("go_top")["keys"], "cmd+home")

    def test_missing_name_box_does_not_claim_address_was_selected(self):
        with patch.object(sheet, "_name_box", return_value=None), patch.object(sheet.time, "monotonic", side_effect=[0, 1, 4]), patch.object(sheet.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "did not confirm selection"):
                sheet._confirm_address("A5", None)
        with patch.object(sheet, "_name_box", return_value=None):
            # This opt-out is reserved for an already verified Go To dismissal.
            sheet._confirm_address("A5", None, required=False)

    def test_excel_paste_values_uses_verified_paste_special_dialog(self):
        backend = types.SimpleNamespace(key_press=Mock())
        uia = types.SimpleNamespace(find=Mock(side_effect=[
            {"elements": [{"eid": "values", "name": "Values", "type": "RadioButton"}]},
            {"elements": [{"eid": "okay", "name": "OK", "type": "Button"}]},
        ]), select=Mock(), click=Mock())
        with patch.dict(sys.modules, {"backend_macos": backend, "mac_uia": uia}), patch.object(sheet, "_paste_special_dialog", side_effect=[True, False]):
            sheet._excel_paste_values()
        backend.key_press.assert_called_once_with("cmd+ctrl+v")
        uia.select.assert_called_once_with(eid="values", window="foreground")
        uia.click.assert_called_once_with(eid="okay", window="foreground", method="invoke")
        with patch.dict(sys.modules, {"backend_macos": backend}), patch.object(sheet, "_context", return_value=("com.microsoft.Excel", "Book1")), patch.object(sheet, "_excel_paste_values") as paste:
            self.assertEqual(sheet.shortcut("paste_values")["via"], "paste_special")
        paste.assert_called_once_with()

    def test_paste_special_does_not_submit_unverified_dialog(self):
        backend = types.SimpleNamespace(key_press=Mock())
        uia = types.SimpleNamespace(select=Mock(), click=Mock())
        with patch.dict(sys.modules, {"backend_macos": backend, "mac_uia": uia}), patch.object(sheet, "_paste_special_dialog", return_value=False), patch.object(sheet.time, "monotonic", side_effect=[0, 1, 4]), patch.object(sheet.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "nothing was submitted"):
                sheet._excel_paste_values()
        uia.select.assert_not_called()
        uia.click.assert_not_called()


@unittest.skipUnless(sys.platform == "darwin" and os.environ.get("FORGE_NATIVE_OFFICE_TESTS") == "1",
                     "Actual Office validation requires an opted-in interactive Mac")
class NativeOfficeTests(unittest.TestCase):
    """Real-app tests: failures are failures, including dictionaries and consent."""

    def _new_document(self, app, collection):
        self.assertTrue(office.installed(app), f"Native acceptance requires {office.APP_NAMES[app]} installed")
        name = office._execute(app, f'set createdDoc to make new {collection}\nreturn name of createdDoc', [], create=True)
        owned = {"name": name}
        def close_created():
            office._execute(app, f'close {collection} (item 1 of params) saving no\nreturn true', [owned["name"]])
        self.addCleanup(close_created)
        return owned

    def test_native_excel_actions_formulas_files_and_reopen(self):
        owned = self._new_document("excel", "workbook")
        with tempfile.TemporaryDirectory(prefix="forge-office-") as directory:
            book = owned["name"]
            first_sheet = office.excel_run("list_sheets", book=book)["sheets"][0]
            office.excel_write("A1", [["雪🙂", 21], ["=B1*2", "quotes \" and newline\nvalue"]], sheet=first_sheet, book=book)
            office.excel_run("recalc", book=book)
            output = office.excel_read("A1:B2", sheet=first_sheet, book=book, formulas=True)
            self.assertEqual(output["values"][0], ["雪🙂", 21])
            self.assertEqual(output["values"][1][0], 42)
            self.assertEqual(output["formulas"][1][0], "=B1*2")
            office.excel_run("add_sheet", "Forge acceptance", book=book)
            self.assertIn("Forge acceptance", office.excel_run("list_sheets", book=book)["sheets"])
            office.excel_run("activate_sheet", first_sheet, book=book)
            office.excel_run("select", "A1:B2", sheet=first_sheet, book=book)
            office.excel_run("autofit", sheet=first_sheet, book=book)
            for suffix in (".xlsx", ".xlsm", ".xls", ".csv"):
                path = str(Path(directory) / ("acceptance" + suffix))
                output = office.excel_run("save_as", path, sheet=first_sheet, book=owned["name"])
                owned["name"] = output["book"]
                self.assertGreater(Path(path).stat().st_size, 0)
            office.excel_run("save", book=owned["name"])
            self.assertEqual(office.open_file(str(Path(directory) / "acceptance.csv"))["app"], "excel")

    def test_native_word_insert_replace_and_all_exports(self):
        owned = self._new_document("word", "document")
        with tempfile.TemporaryDirectory(prefix="forge-office-") as directory:
            doc = owned["name"]
            office.word_insert("Alpha cat\ncat scatter\n雪🙂", doc=doc)
            office.word_insert("START\n", where="start", doc=doc)
            self.assertTrue(office.word_read(doc)["text"].startswith("START\nAlpha cat"))
            self.assertEqual(office.word_find_replace("cat", "dog", doc=doc, whole_word=True)["replaced_approx"], 2)
            self.assertIn("dog scatter", office.word_read(doc)["text"])
            # Exercise cursor insertion in a range belonging to this test only.
            office._execute("word", office._doc_source() + '''
set cursorRange to create range docRef start 0 end 0
select cursorRange
return true''', [doc])
            office.word_insert("CURSOR ", where="cursor", doc=doc)
            self.assertTrue(office.word_read(doc)["text"].startswith("CURSOR START"))
            for fmt in ("docx", "pdf", "txt", "rtf"):
                path = str(Path(directory) / ("acceptance." + fmt))
                office.word_save_as(path, fmt, doc=owned["name"])
                # Word's PDF export retains the original document name;
                # other Save As formats may change it.
                owned["name"] = office._execute("word", "return name of active document", [])
                self.assertGreater(Path(path).stat().st_size, 0)
            self.assertEqual(office.open_file(str(Path(directory) / "acceptance.rtf"))["app"], "word")

    def test_native_powerpoint_layouts_edit_and_exports(self):
        owned = self._new_document("powerpoint", "presentation")
        with tempfile.TemporaryDirectory(prefix="forge-office-") as directory:
            pres = owned["name"]
            first = office.ppt_add_slide("雪🙂 title", "Line one\nLine two", layout=2, pres=pres)
            inserted = office.ppt_add_slide("Inserted", "Before first", layout=2, index=first["slide"], pres=pres)
            rows = office.ppt_list(pres)["slides"]
            self.assertGreaterEqual(len(rows), 2)
            selected = rows[inserted["slide"] - 1]
            self.assertEqual(selected["shapes"][0]["text"], "Inserted")
            office.ppt_set_text(inserted["slide"], "1", "Edited title", pres)
            self.assertEqual(office.ppt_list(pres)["slides"][inserted["slide"] - 1]["shapes"][0]["text"], "Edited title")
            # A blank layout must also round-trip its native enumeration.
            blank = office.ppt_add_slide(layout=12, pres=pres)
            self.assertEqual(office.ppt_list(pres)["slides"][blank["slide"] - 1]["layout"], 12)
            for fmt in ("pptx", "pdf"):
                path = str(Path(directory) / ("acceptance." + fmt))
                office.ppt_export(path, fmt, pres=owned["name"])
                owned["name"] = office._execute("powerpoint", "return name of active presentation", [])
                self.assertGreater(Path(path).stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
