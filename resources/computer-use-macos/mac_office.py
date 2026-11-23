"""Microsoft Office for Mac, through each application's native Apple Events.

User data is passed as typed Apple-event descriptors to a static script handler,
never interpolated into AppleScript. Operations run against live documents, so
formatting, formulas, and unsaved changes remain in the application. Apple's
Automation consent is requested only by an explicitly invoked Office operation.

The dictionaries bundled with the installed Office apps supply enum codes (file
formats and slide layouts). This avoids mistaking Windows COM enum integers for
the entirely different four-character Apple-event codes.
"""
from __future__ import annotations

import datetime as dt
import importlib
import math
import os
from pathlib import Path
import plistlib
import re
import struct
import subprocess
import sys
import threading
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from functools import lru_cache

import backend_macos as _bw

APP_IDS = {"excel": "com.microsoft.Excel", "word": "com.microsoft.Word",
           "powerpoint": "com.microsoft.Powerpoint"}
PROGIDS = APP_IDS  # compatibility with the Windows adapter's inventory
APP_NAMES = {"excel": "Microsoft Excel", "word": "Microsoft Word", "powerpoint": "Microsoft PowerPoint"}
_EXT_APP = {".xlsx": "excel", ".xlsm": "excel", ".xls": "excel", ".csv": "excel",
            ".docx": "word", ".doc": "word", ".rtf": "word", ".txt": "word",
            ".pptx": "powerpoint", ".ppt": "powerpoint"}
_MAX_CELLS = 20_000
_EVENT_TIMEOUT = 30
_LOCK = threading.RLock()


def _native(name: str):
    if sys.platform != "darwin":
        raise RuntimeError("Native Office automation must run in the macOS Forge engine.")
    return importlib.import_module(name)


def _fourcc(value: str) -> int:
    if len(value) != 4:
        raise ValueError("Apple-event codes must contain four characters")
    return int.from_bytes(value.encode("mac_roman"), "big")


@dataclass(frozen=True)
class EnumValue:
    code: int


def _encode(value, cls):
    if isinstance(value, EnumValue):
        return cls.descriptorWithEnumCode_(value.code)
    if isinstance(value, bool):
        return cls.descriptorWithBoolean_(value)
    if value is None:
        return cls.descriptorWithTypeCode_(_fourcc("msng"))
    if isinstance(value, int) and -(2**31) <= value < 2**31:
        return cls.descriptorWithInt32_(value)
    if isinstance(value, (float, int)):
        if not math.isfinite(value) or isinstance(value, int) and abs(value) > 2**53:
            raise ValueError("Office numeric values must be finite and exactly representable; use text for larger integers")
        data = struct.pack("=d", float(value))
        return cls.descriptorWithDescriptorType_bytes_length_(_fourcc("doub"), data, len(data))
    if isinstance(value, str):
        return cls.descriptorWithString_(value)
    if isinstance(value, (list, tuple)):
        result = cls.listDescriptor()
        for i, item in enumerate(value, 1):
            result.insertDescriptor_atIndex_(_encode(item, cls), i)
        return result
    raise ValueError(f"Office value has an unsupported data type: {type(value).__name__}")


def _decode(desc):
    if desc is None:
        return None
    kind = desc.descriptorType()
    if kind == _fourcc("list"):
        return [_decode(desc.descriptorAtIndex_(i)) for i in range(1, desc.numberOfItems() + 1)]
    if kind in (_fourcc("null"), _fourcc("msng")):
        return None
    if kind == _fourcc("type") and desc.typeCodeValue() == _fourcc("msng"):
        return None
    if kind in (_fourcc("bool"), _fourcc("true"), _fourcc("fals")):
        return bool(desc.booleanValue())
    if kind in (_fourcc("long"), _fourcc("shor")):
        return int(desc.int32Value())
    if kind in (_fourcc("doub"), _fourcc("sing"), _fourcc("comp"), _fourcc("magn")):
        data = bytes(desc.coerceToDescriptorType_(_fourcc("doub")).data())
        return plain(struct.unpack("=d", data)[0])
    if kind == _fourcc("enum"):
        return EnumValue(int(desc.enumCodeValue()))
    if kind == _fourcc("ldt "):
        stamp = desc.dateValue().timeIntervalSince1970()
        return dt.datetime.fromtimestamp(stamp, dt.timezone.utc).isoformat()
    value = desc.stringValue()
    if value is None:
        raise RuntimeError(f"Office returned an unexpected Apple-event descriptor: {kind:#x}")
    return str(value)


def _error(app: str, info) -> RuntimeError:
    number = int(info.get("NSAppleScriptErrorNumber", 0))
    message = str(info.get("NSAppleScriptErrorMessage", info))
    if number == -1743:
        return RuntimeError(f"Automation permission for {APP_NAMES[app]} was denied. Open System Settings → Privacy & Security → Automation and allow the Forge computer-use helper to control it, then retry.")
    if number == -1712:
        return RuntimeError(f"{APP_NAMES[app]} did not respond within {_EVENT_TIMEOUT} seconds. Check it for an open dialog. The action may have started; inspect the document before retrying.")
    return RuntimeError(f"{APP_NAMES[app]} automation failed ({number}): {message}")


def _path_for(app: str) -> str | None:
    if app not in APP_IDS:
        raise ValueError(f"Unknown Office app {app!r}")
    if sys.platform != "darwin":
        return None
    workspace = _native("AppKit").NSWorkspace.sharedWorkspace()
    url = workspace.URLForApplicationWithBundleIdentifier_(APP_IDS[app])
    return str(url.path()) if url is not None else None


def installed(app: str) -> bool:
    return _path_for(app) is not None


def _running(app: str) -> bool:
    if sys.platform != "darwin":
        return False
    return any(str(a.bundleIdentifier()) == APP_IDS[app]
               for a in _native("AppKit").NSWorkspace.sharedWorkspace().runningApplications())


def _execute(app: str, body: str, args: list, *, create: bool = False):
    """Execute trusted static source with typed parameters; serialize OSA calls."""
    _bw._check_cancel()
    if not installed(app):
        raise RuntimeError(f"{APP_NAMES[app]} is not installed. Install the Mac desktop app to use native Office tools; browser spreadsheet tools work with web apps.")
    if not create and not _running(app):
        raise RuntimeError(f"{APP_NAMES[app]} is not running. Open a document first with office_open.")
    # Compile only this operation. An Office version lacking one unrelated enum
    # or command must not break all other commands for the application.
    source = ('on forgerun(params)\n'
              f'set forgeDeadline to (current date) + {_EVENT_TIMEOUT}\n'
              f'with timeout of {_EVENT_TIMEOUT} seconds\n'
              f'tell application id "{APP_IDS[app]}"\n' + body +
              '\nend tell\nend timeout\nend forgerun')
    foundation = _native("Foundation")
    cls = foundation.NSAppleEventDescriptor
    with _LOCK:
        _bw._check_cancel()
        pool = foundation.NSAutoreleasePool.alloc().init()
        try:
            script = foundation.NSAppleScript.alloc().initWithSource_(source)
            ok, error = script.compileAndReturnError_(None)
            if not ok:
                raise _error(app, error or {})
            event = cls.appleEventWithEventClass_eventID_targetDescriptor_returnID_transactionID_(
                _fourcc("ascr"), _fourcc("psbr"), None, -1, 0)
            event.setParamDescriptor_forKeyword_(cls.descriptorWithString_("forgerun"), _fourcc("snam"))
            # The handler accepts ONE list parameter, not N positional parameters.
            event.setParamDescriptor_forKeyword_(_encode([args], cls), _fourcc("----"))
            # Compilation and parameter encoding may finish after cancellation.
            # Never begin a fresh document mutation once its caller has stopped.
            _bw._check_cancel()
            result, error = script.executeAppleEvent_error_(event, None)
            if error:
                raise _error(app, error)
            return _decode(result)
        finally:
            pool.drain()


def plain(value):
    if isinstance(value, (list, tuple)):
        return [plain(v) for v in value]
    if isinstance(value, (dt.datetime, dt.date)):
        return value.isoformat()
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


def as_2d(value) -> list[list]:
    if isinstance(value, (list, tuple)):
        return [list(row) if isinstance(row, (list, tuple)) else [row] for row in plain(value)]
    return [[plain(value)]]


def pad_rows(rows: list[list]) -> list[list]:
    if not rows or not all(isinstance(row, list) for row in rows):
        raise ValueError("rows must be a non-empty list of row lists")
    width = max(map(len, rows))
    if width == 0 or len(rows) * width > _MAX_CELLS:
        raise ValueError(f"Write between 1 and {_MAX_CELLS} cells at a time")
    return [["" if cell is None else cell for cell in row] + [""] * (width - len(row)) for row in rows]


def _normalize(term: str) -> str:
    return re.sub(r"[^a-z0-9]", "", term.lower())


@lru_cache(maxsize=12)
def _dictionary(path: str, modified: float) -> dict[str, int]:
    # Read Office's actual dictionary so the codes match the installed version.
    # sdef is an OS utility, not a Python/Homebrew prerequisite.
    bundle = Path(path)
    resources = bundle / "Contents" / "Resources"
    files = []
    try:
        with (bundle / "Contents" / "Info.plist").open("rb") as stream:
            definition = plistlib.load(stream).get("NSScriptingDefinition")
        if definition and Path(definition).name == definition:
            files.append(resources / definition)
    except (OSError, ValueError):
        pass
    files += sorted(resources.glob("*.sdef"))
    files = list(dict.fromkeys(file for file in files if file.is_file()))
    if files:
        roots = [ET.fromstring(file.read_bytes()) for file in files]
    else:
        proc = subprocess.run(["/usr/bin/sdef", path], capture_output=True, timeout=15, check=False)
        if proc.returncode:
            raise RuntimeError(f"Could not read {bundle.name}'s scripting dictionary: {proc.stderr.decode(errors='replace')[:400]}")
        roots = [ET.fromstring(proc.stdout)]
    values = {}
    for root in roots:
        for node in root.findall(".//enumerator"):
            name, code = node.get("name", ""), node.get("code", "")
            if len(code) == 4:
                values[_normalize(name)] = _fourcc(code)
            elif code.startswith("0x"):
                values[_normalize(name)] = int(code, 16)
    return values


def _enums(app: str) -> dict[str, int]:
    path = _path_for(app)
    if path is None:
        raise RuntimeError(f"{APP_NAMES[app]} is not installed")
    return _dictionary(path, os.stat(path).st_mtime)


def _enum(app: str, *terms: str) -> EnumValue:
    values = _enums(app)
    for term in terms:
        if _normalize(term) in values:
            return EnumValue(values[_normalize(term)])
    raise RuntimeError(f"The installed {APP_NAMES[app]} dictionary does not contain {terms[0]!r}. Update Office and retry.")


def status() -> dict:
    out = {}
    for app in APP_IDS:
        entry = {"installed": installed(app), "running": _running(app), "documents": []}
        if entry["running"]:
            try:
                # Do not cause a consent prompt simply by viewing status.
                from mac_permissions import automation_status
                permission = automation_status(app, prompt=False)
                entry["automation"] = permission
                allowed = permission == "granted" or isinstance(permission, dict) and permission.get("state") == "granted"
                if allowed:
                    coll = {"excel": "workbook", "word": "document", "powerpoint": "presentation"}[app]
                    entry["documents"] = _execute(app, f'return name of every {coll}', [])
            except Exception as exc:
                entry["error"] = str(exc)
        out[app] = entry
    return out


def _absolute(path: str) -> str:
    return os.path.abspath(os.path.expandvars(os.path.expanduser(path)))


def open_file(path: str) -> dict:
    path = _absolute(path)
    app = _EXT_APP.get(Path(path).suffix.lower())
    if app is None:
        raise ValueError(f"No Office application is registered for {path!r}")
    if not Path(path).is_file():
        raise FileNotFoundError(path)
    # Excel's native open-workbook command and Office's standard open event
    # accept a file object, avoiding the sandbox-relative POSIX-string problem.
    body = 'activate\nopen (POSIX file (item 1 of params))\n'
    coll = {"excel": "workbook", "word": "document", "powerpoint": "presentation"}[app]
    names = _execute(app, body + f'return name of every {coll}', [path], create=True)
    if Path(path).name.casefold() not in {str(n).casefold() for n in names}:
        raise RuntimeError(f"{APP_NAMES[app]} returned without opening {Path(path).name}; check for a dialog.")
    return {"opened": path, "app": app}


def _sheet_source(create: bool = False) -> str:
    empty = 'make new workbook' if create else 'error "Excel has no open workbook"'
    return f'''set bookName to item 1 of params
set sheetName to item 2 of params
if bookName is "" then
    if (count of workbooks) is 0 then
        {empty}
    end if
    set wb to active workbook
else
    set wb to workbook bookName
end if
if sheetName is "" then
    set ws to active sheet of wb
else
    set ws to worksheet sheetName of wb
end if
'''


def excel_read(range_: str | None = None, sheet: str | None = None,
               book: str | None = None, formulas: bool = False) -> dict:
    result = _execute("excel", _sheet_source() + '''
if (item 3 of params) is "" then
    set targetRange to used range of ws
else
    set targetRange to range (item 3 of params) of ws
end if
if (count of cells of targetRange) > 20000 then error "Read a smaller range (maximum 20000 cells)."
set formulaRows to missing value
if (item 4 of params) then set formulaRows to formula of targetRange
return {name of wb, name of ws, (get address targetRange without row absolute and column absolute), value of targetRange, formulaRows}
''', [book or "", sheet or "", range_ or "", bool(formulas)])
    out = {"book": result[0], "sheet": result[1], "address": result[2].replace("$", ""), "values": as_2d(result[3])}
    if formulas:
        out["formulas"] = as_2d(result[4])
    return out


def _write_address(start: str, height: int, width: int) -> str:
    match = re.fullmatch(r"\$?([A-Za-z]{1,3})\$?([1-9][0-9]*)", start.strip())
    if not match:
        raise ValueError("start must be one A1 cell address; pass the worksheet in sheet")
    column = 0
    for char in match[1].upper():
        column = column * 26 + ord(char) - ord("A") + 1
    end_col, end_row = column + width - 1, int(match[2]) + height - 1
    if end_col > 16384 or end_row > 1048576:
        raise ValueError("Write exceeds Excel's worksheet limits")
    letters = ""
    while end_col:
        end_col, rem = divmod(end_col - 1, 26)
        letters = chr(65 + rem) + letters
    return f"{match[1].upper()}{match[2]}:{letters}{end_row}"


def _formula_key(formula: str) -> str:
    # Function and reference casing may be normalized by Excel. Quoted text
    # and quoted worksheet names are data and must keep their original case.
    parts = re.split(r'("(?:[^"]|"")*"|\'(?:[^\']|\'\')*\')', formula)
    return "".join(part if i % 2 else part.casefold() for i, part in enumerate(parts))


def excel_write(start: str, rows: list[list], sheet: str | None = None,
                book: str | None = None) -> dict:
    data = pad_rows(rows)
    address = _write_address(start, len(data), len(data[0]))
    result = _execute("excel", _sheet_source(True) + '''
set targetRange to range (item 3 of params) of ws
set formula of targetRange to item 4 of params
return {name of wb, name of ws, formula of targetRange}
''', [book or "", sheet or "", address, data], create=True)
    actual = as_2d(result[2])
    # Excel may normalize function/reference casing. Every value and formula
    # must still round-trip; a rejected set must not be reported as success.
    if len(actual) != len(data) or any(len(row) != len(data[0]) for row in actual):
        raise RuntimeError("Excel did not return the written range dimensions; inspect the worksheet before retrying.")
    for expected_row, actual_row in zip(data, actual):
        for expected, got in zip(expected_row, actual_row):
            if isinstance(expected, str) and expected.startswith("="):
                matches = isinstance(got, str) and _formula_key(expected) == _formula_key(got)
            else:
                matches = expected == got or expected == "" and got is None
            if not matches:
                raise RuntimeError("Excel readback differs from the requested values; inspect the worksheet before retrying.")
    return {"book": result[0], "sheet": result[1], "address": address, "rows": len(data), "cols": len(data[0])}


_EXCEL_FORMATS = {".xlsx": ("Excel XML file format",), ".xlsm": ("macro enabled XML file format",),
                  ".xls": ("Excel98to2004", "Excel 98 to 2004 file format"), ".csv": ("CSV file format",)}


def _file_version(path: str) -> tuple | None:
    try:
        value = Path(path).stat()
        return value.st_ino, value.st_mtime_ns, value.st_ctime_ns, value.st_size
    except FileNotFoundError:
        return None


def _verify_saved(path: str, before: tuple | None = None) -> None:
    if not Path(path).is_file() or Path(path).stat().st_size == 0:
        raise RuntimeError(f"Office did not create a non-empty file at {path!r}. Check the app for a file-access or save dialog.")
    if before is not None and _file_version(path) == before:
        raise RuntimeError(f"Office did not update the existing file at {path!r}. Inspect the save dialog and document before retrying.")


def excel_run(action: str, arg: str | None = None, sheet: str | None = None,
              book: str | None = None) -> dict:
    if action == "new_workbook":
        name = _execute("excel", 'set wb to make new workbook\nreturn name of wb', [], create=True)
        return {"action": action, "book": name}
    args = [book or "", sheet or "", arg or ""]
    body = _sheet_source()
    before_save = None
    if action == "save":
        body += 'save wb\nif not (saved of wb) then error "Workbook has not finished saving."\n'
    elif action == "save_as":
        if not arg:
            raise ValueError("save_as needs arg=<path>")
        path = _absolute(arg)
        terms = _EXCEL_FORMATS.get(Path(path).suffix.lower())
        if terms is None:
            raise ValueError("Excel save_as supports .xlsx, .xlsm, .xls, and .csv")
        args = [book or "", sheet or "", path, _enum("excel", *terms)]
        before_save = _file_version(path)
        body += 'save workbook as wb filename ((POSIX file (item 3 of params)) as text) file format (item 4 of params)\n'
    elif action == "recalc":
        body += 'calculate\n'
    elif action == "autofit":
        body += 'autofit every column of used range of ws\n'
    elif action == "add_sheet":
        body += 'set ws to make new worksheet at end of wb\nif (item 3 of params) is not "" then set name of ws to item 3 of params\nreturn name of ws'
        name = _execute("excel", body, args)
        return {"action": action, "sheet": name}
    elif action == "activate_sheet":
        if not arg:
            raise ValueError("activate_sheet needs arg=<sheet name>")
        body += 'set ws to worksheet (item 3 of params) of wb\nactivate object ws\n'
    elif action == "list_sheets":
        result = _execute("excel", body + 'return {name of wb, name of every worksheet of wb}', args)
        return {"action": action, "book": result[0], "sheets": result[1]}
    elif action == "select":
        if not arg:
            raise ValueError("select needs arg=<range>")
        body += 'activate object ws\nselect range (item 3 of params) of ws\n'
    else:
        raise ValueError(f"unknown excel action {action!r}")
    result = _execute("excel", body + 'return {name of wb, name of ws}', args)
    if action == "save_as":
        _verify_saved(args[2], before_save)
    return {"action": action, "book": result[0], "sheet": result[1]}


def _doc_source(create: bool = False) -> str:
    empty = 'make new document' if create else 'error "Word has no open document"'
    return f'''if (item 1 of params) is "" then
    if (count of documents) is 0 then
        {empty}
    end if
    set docRef to active document
else
    set docRef to document (item 1 of params)
end if
'''


def word_read(doc: str | None = None, max_chars: int = 20_000) -> dict:
    result = _execute("word", _doc_source() + 'return {name of docRef, content of text object of docRef}', [doc or ""])
    text = str(result[1]).replace("\r", "\n")
    limit = max(0, int(max_chars))
    return {"document": result[0], "chars": len(text), "text": text[:limit], "truncated": len(text) > limit}


def word_insert(text: str, where: str = "end", doc: str | None = None) -> dict:
    if where not in ("end", "start", "cursor"):
        raise ValueError("where must be end/start/cursor")
    source = _doc_source(True) + '''
if (item 3 of params) is "cursor" then
    if (name of active document) is not (name of docRef) then error "The requested document does not own the current cursor. Activate it before inserting at cursor."
    set targetRange to text object of selection
else
    set positionToInsert to 0
    if (item 3 of params) is "end" then set positionToInsert to (end of content of text object of docRef) - 1
    set targetRange to create range docRef start positionToInsert end positionToInsert
end if
set beforeText to content of text object of docRef
insert text (item 2 of params) at targetRange
return {name of docRef, beforeText, content of text object of docRef}
'''
    result = _execute("word", source, [doc or "", text, where], create=True)
    if text.replace("\n", "\r") not in str(result[2]).replace("\n", "\r") or (text and where != "cursor" and result[1] == result[2]):
        raise RuntimeError("Word did not return the inserted text; inspect the document before retrying.")
    return {"document": result[0], "inserted_chars": len(text), "where": where}


def word_find_replace(find: str, replace: str, doc: str | None = None,
                      match_case: bool = False, whole_word: bool = False) -> dict:
    if not find:
        raise ValueError("find must not be empty")
    result = _execute("word", _doc_source() + '''
set beforeText to content of text object of docRef
set findRef to find object of text object of docRef
clear formatting findRef
clear formatting replacement of findRef
set content of findRef to item 2 of params
set match case of findRef to item 4 of params
set match whole word of findRef to item 5 of params
set match wildcards of findRef to false
set content of replacement of findRef to item 3 of params
execute find findRef replace replace all
return {name of docRef, beforeText, content of text object of docRef}
''', [doc or "", find, replace, bool(match_case), bool(whole_word)])
    pattern = re.escape(find)
    if whole_word:
        pattern = r"(?<!\w)" + pattern + r"(?!\w)"
    count = len(re.findall(pattern, str(result[1]), 0 if match_case else re.IGNORECASE))
    if count and find != replace and result[1] == result[2]:
        raise RuntimeError("Word did not change the matching text; inspect Find options before retrying.")
    return {"document": result[0], "replaced_approx": count}


_WORD_FORMATS = {"docx": ("format document default", "format XML document"),
                 "pdf": ("format PDF",), "txt": ("format text",), "rtf": ("format rtf",)}


def word_save_as(path: str, fmt: str = "docx", doc: str | None = None) -> dict:
    if fmt not in _WORD_FORMATS:
        raise ValueError(f"format must be one of {sorted(_WORD_FORMATS)}")
    path = _absolute(path)
    before_save = _file_version(path)
    _execute("word", _doc_source() + 'save as docRef file name ((POSIX file (item 2 of params)) as text) file format (item 3 of params)\nreturn name of docRef',
             [doc or "", path, _enum("word", *_WORD_FORMATS[fmt])])
    _verify_saved(path, before_save)
    return {"saved": path, "format": fmt}


def _pres_source(create: bool = False) -> str:
    empty = 'make new presentation' if create else 'error "PowerPoint has no open presentation"'
    return f'''if (item 1 of params) is "" then
    if (count of presentations) is 0 then
        {empty}
    end if
    set presRef to active presentation
else
    set presRef to presentation (item 1 of params)
end if
'''


# Windows PpSlideLayout IDs are the public Forge tool contract. The actual Mac
# enum is looked up in the application's dictionary, never cast from that ID.
_LAYOUT_TERMS = {
    1: "title slide", 2: "text slide", 3: "two column text", 4: "table",
    5: "text and chart", 6: "chart and text", 7: "organization chart", 8: "chart",
    9: "text and object", 10: "object and text", 11: "title only", 12: "blank",
    13: "text and media clip", 14: "media clip and text", 15: "object over text",
    16: "text over object", 17: "text and two objects", 18: "two objects and text",
    19: "two objects over text", 20: "four objects", 21: "vertical text",
    22: "clip art and vertical text", 23: "vertical title and text",
    24: "vertical title and text over chart", 25: "two objects", 26: "object and two objects",
    27: "two objects and object", 28: "object", 29: "text and clip art",
    30: "clip art and text", 31: "title text", 32: "section header",
    33: "comparison", 34: "object with caption", 35: "picture with caption", 36: "custom",
}


def _layout_code(layout: int) -> EnumValue:
    if layout not in _LAYOUT_TERMS:
        raise ValueError("layout must be a PowerPoint layout number between 1 and 36")
    term = _LAYOUT_TERMS[layout]
    return _enum("powerpoint", f"slide layout {term}", f"slide layout {term} slide")


def _layout_number(value) -> int | str:
    if not isinstance(value, EnumValue):
        return value
    values = _enums("powerpoint")
    for number, name in _LAYOUT_TERMS.items():
        for term in (f"slide layout {name}", f"slide layout {name} slide"):
            if values.get(_normalize(term)) == value.code:
                return number
    return f"mac:{value.code:08x}"


def ppt_list(pres: str | None = None) -> dict:
    result = _execute("powerpoint", _pres_source() + '''
set slideRows to {}
repeat with si from 1 to count of slides of presRef
    if (current date) > forgeDeadline then error "Reading the presentation exceeded its time limit." number -1712
    set slideRef to slide si of presRef
    set shapeRows to {}
    repeat with sj from 1 to count of shapes of slideRef
        if (current date) > forgeDeadline then error "Reading the presentation exceeded its time limit." number -1712
        set shapeRef to shape sj of slideRef
        set shapeText to missing value
        if (has text frame of shapeRef) then set shapeText to content of text range of text frame of shapeRef
        set end of shapeRows to {sj, name of shapeRef, shapeText}
    end repeat
    set end of slideRows to {si, layout of slideRef, shapeRows}
end repeat
return {name of presRef, slideRows}
''', [pres or ""])
    return {"presentation": result[0], "slides": [
        {"slide": item[0], "layout": _layout_number(item[1]), "shapes": [
            {"index": shape[0], "name": shape[1], "text": str(shape[2]).replace("\r", "\n") if shape[2] is not None else None}
            for shape in item[2]]} for item in result[1]]}


def ppt_add_slide(title: str = "", body: str = "", layout: int = 2,
                  index: int | None = None, pres: str | None = None) -> dict:
    if index is not None and int(index) < 1:
        raise ValueError("index is one-based and must be positive")
    result = _execute("powerpoint", _pres_source(True) + '''
set insertAt to item 5 of params
set beforeCount to count of slides of presRef
if insertAt is 0 then set insertAt to beforeCount + 1
if insertAt > beforeCount + 1 then error "Slide index exceeds presentation length."
if insertAt is beforeCount + 1 then
    set newSlide to make new slide at end of presRef with properties {layout:item 4 of params}
else
    set newSlide to make new slide at before slide insertAt of presRef with properties {layout:item 4 of params}
end if
if (count of slides of presRef) is not beforeCount + 1 then error "PowerPoint did not create the slide."
if (item 2 of params) is not "" then
    if (count of shapes of newSlide) < 1 then error "The slide was created, but this layout has no title placeholder. Choose a text layout or add a text box."
    if not (has text frame of shape 1 of newSlide) then error "The slide was created, but its first shape has no text frame."
    set content of text range of text frame of shape 1 of newSlide to item 2 of params
    if (content of text range of text frame of shape 1 of newSlide) is not (item 2 of params) then error "PowerPoint did not confirm the title text."
end if
if (item 3 of params) is not "" then
    if (count of shapes of newSlide) < 2 then error "The slide was created, but this layout has no body placeholder. Choose a text layout or add a text box."
    if not (has text frame of shape 2 of newSlide) then error "The slide was created, but its second shape has no text frame."
    set content of text range of text frame of shape 2 of newSlide to item 3 of params
    if (content of text range of text frame of shape 2 of newSlide) is not (item 3 of params) then error "PowerPoint did not confirm the body text."
end if
return {name of presRef, insertAt}
''', [pres or "", title.replace("\r\n", "\n").replace("\n", "\r"),
      body.replace("\r\n", "\n").replace("\n", "\r"),
      _layout_code(int(layout)), int(index or 0)], create=True)
    return {"presentation": result[0], "slide": result[1]}


def ppt_set_text(slide: int, shape: str, text: str, pres: str | None = None) -> dict:
    if int(slide) < 1:
        raise ValueError("slide must be positive")
    key = int(shape) if str(shape).isdigit() else shape
    result = _execute("powerpoint", _pres_source() + '''
set slideRef to slide (item 2 of params) of presRef
set shapeRef to shape (item 3 of params) of slideRef
if not (has text frame of shapeRef) then error "The selected shape has no text frame."
set content of text range of text frame of shapeRef to item 4 of params
return {name of presRef, name of shapeRef, content of text range of text frame of shapeRef}
''', [pres or "", int(slide), key, text])
    if str(result[2]).replace("\r", "\n") != text.replace("\r", "\n"):
        raise RuntimeError("PowerPoint text readback did not match the requested text.")
    return {"presentation": result[0], "slide": int(slide), "shape": result[1]}


def ppt_export(path: str, fmt: str = "pptx", pres: str | None = None) -> dict:
    formats = {"pptx": "save as Open XML presentation", "pdf": "save as PDF"}
    if fmt not in formats:
        raise ValueError(f"format must be one of {sorted(formats)}")
    path = _absolute(path)
    before_save = _file_version(path)
    _execute("powerpoint", _pres_source() + 'save presRef in (POSIX file (item 2 of params)) as (item 3 of params)\nreturn name of presRef',
             [pres or "", path, _enum("powerpoint", formats[fmt])])
    _verify_saved(path, before_save)
    return {"saved": path, "format": fmt}
