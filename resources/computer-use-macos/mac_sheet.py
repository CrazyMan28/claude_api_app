"""Address-based spreadsheet control for Excel, Excel web, and Google Sheets.

Uses Accessibility for the Name Box and formula bar, then native keyboard input.
The Go To fallback requires an identifiable focused reference field: a mere
screen change is never enough evidence to type a cell address into an app.
"""
from __future__ import annotations

import re
import sys
import time

SHORTCUTS = {
    "undo": "cmd+z", "redo": "cmd+shift+z", "copy": "cmd+c", "cut": "cmd+x",
    "paste": "cmd+v", "paste_values": "cmd+shift+v",
    "bold": "cmd+b", "italic": "cmd+i", "underline": "cmd+u",
    "fill_down": "cmd+d", "fill_right": "cmd+r", "select_all": "cmd+a",
    "select_column": "ctrl+space", "select_row": "shift+space",
    "extend_down": "cmd+shift+down", "extend_up": "cmd+shift+up",
    "extend_right": "cmd+shift+right", "extend_left": "cmd+shift+left",
    "jump_down": "cmd+down", "jump_up": "cmd+up", "jump_right": "cmd+right",
    "jump_left": "cmd+left", "go_top": "ctrl+home", "go_last_cell": "ctrl+end",
    "next_sheet": "alt+right", "prev_sheet": "alt+left", "edit_cell": "f2",
    "clear": "backspace", "cancel": "escape", "confirm": "enter", "next_cell": "tab",
    "new_line_in_cell": "ctrl+alt+enter", "find": "cmd+f", "replace": "cmd+shift+h",
    "insert_link": "cmd+k", "insert_cells": "ctrl+shift+equal", "delete_cells": "ctrl+minus",
    "format_currency": "ctrl+shift+4", "format_percent": "ctrl+shift+5",
    "format_cells": "cmd+1", "save": "cmd+s",
}
_SHEETS_OVERRIDES = {"go_top": "cmd+home", "go_last_cell": "cmd+end",
                     "new_line_in_cell": "cmd+enter", "insert_cells": "cmd+alt+equal",
                     "delete_cells": "cmd+alt+minus"}
_REF_RE = re.compile(
    r"^(?:(?:'(?:[^'\r\n]|'')+'|[^!\r\n]+)!)?"
    r"(?:\$?[A-Za-z]{1,3}\$?[1-9]\d*(?::\$?[A-Za-z]{1,3}\$?[1-9]\d*)?"
    r"|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?[1-9]\d*:\$?[1-9]\d*)$"
)


def valid_ref(ref: str) -> bool:
    return isinstance(ref, str) and bool(_REF_RE.fullmatch(ref.strip()))


def top_left(ref: str) -> str:
    if not valid_ref(ref):
        raise ValueError("Expected an A1 cell or range reference")
    prefix, separator, rest = ref.strip().rpartition("!")
    if not separator:
        prefix = ""
    first = rest.split(":", 1)[0].replace("$", "")
    if first.isalpha():
        first += "1"
    elif first.isdigit():
        first = "A" + first
    return (prefix + "!" if separator else "") + first


def _context(window: str | None = "foreground") -> tuple[str, str]:
    import mac_platform
    row, _ = mac_platform.resolve_ax_window(window or "foreground")
    title = str(row.get("title", ""))
    # Use the window's pid, not whichever app happens to be frontmost, when a
    # caller explicitly supplied a window. No app launch is needed to discover it.
    if sys.platform == "darwin":
        from AppKit import NSRunningApplication
        app = NSRunningApplication.runningApplicationWithProcessIdentifier_(int(row["pid"]))
        return str(app.bundleIdentifier() or "") if app else "", title
    return str(row.get("bundle_id", "")), title


def _name_box(window: str | None) -> dict | None:
    import mac_uia
    result = mac_uia.find(name="name box", window=window, max_results=12, max_depth=40, max_nodes=8000)
    nodes = [node for node in result["elements"]
             if node.get("type") in ("Edit", "ComboBox") and len(node.get("rect", [])) == 4
             and node["rect"][2] > 0 and node["rect"][3] > 0]
    return min(nodes, key=lambda node: node["rect"][2] * node["rect"][3]) if nodes else None


def _same_control(first: dict, second: dict | None) -> bool:
    return bool(second and first.get("type") == second.get("type")
                and first.get("rect") == second.get("rect") and first.get("name") == second.get("name"))


def _type_into_box(node: dict, text: str, window: str | None = "foreground") -> None:
    import backend_macos
    import mac_uia
    mac_uia.click(eid=node["eid"], window=window, method="mouse")
    if not _same_control(node, mac_uia.focused().get("element")):
        raise RuntimeError("The spreadsheet address box did not gain focus; no address was typed.")
    mac_uia.set_value(text, eid=node["eid"], window=window)
    backend_macos.key_press("enter")


def _reference_field(window: str | None) -> dict | None:
    """Find an actual Go To dialog and its focused address field."""
    import mac_uia
    focused = mac_uia.focused().get("element")
    if not focused or focused.get("type") not in ("Edit", "ComboBox"):
        return None
    label = str(focused.get("name", "")).casefold()
    if not any(term in label for term in ("reference", "range", "go to")):
        return None
    nodes = mac_uia.find(name="go to", window=window, max_results=12, max_depth=35, max_nodes=6000)["elements"]
    return focused if any(node.get("type") in ("Window", "Group", "Pane", "Button", "Text") for node in nodes) else None


def _confirm_address(ref: str, window: str | None, *, required: bool = True) -> None:
    """Require Name Box readback after a submitted address when exposed."""
    expected = top_left(ref).rpartition("!")[2].replace("$", "").casefold()
    deadline = time.monotonic() + 2.5
    seen = None
    while time.monotonic() < deadline:
        node = _name_box(window)
        if node is None:
            # Only a separately verified Go To dismissal permits this. The
            # Name Box path must observe a matching address before succeeding.
            if not required:
                return
            time.sleep(0.1)
            continue
        value = str(node.get("value", ""))
        if value and valid_ref(value):
            seen = top_left(value).rpartition("!")[2].replace("$", "").casefold()
            if seen == expected:
                return
        time.sleep(0.1)
    raise RuntimeError(f"The spreadsheet did not confirm selection of {ref!r} (Name Box: {seen!r}).")


def goto(ref: str, window: str | None = None, method: str = "auto") -> dict:
    if not valid_ref(ref):
        raise ValueError(f"{ref!r} is not an A1 cell or range reference")
    if method not in ("auto", "namebox", "dialog"):
        raise ValueError("method must be auto, namebox, or dialog")
    import backend_macos
    import mac_platform
    import mac_uia
    if window and window != "foreground":
        mac_platform.activate(window)
    if method in ("auto", "namebox"):
        node = _name_box(window)
        if node is not None:
            _type_into_box(node, ref, window)
            _confirm_address(ref, window)
            return {"goto": ref, "via": "name_box"}
        if method == "namebox":
            raise RuntimeError("The spreadsheet does not expose its Name Box to Accessibility. Use method='dialog' to open Go To.")
    # Both Excel for Mac and Google Sheets use CONTROL-G for Go To. Cmd-G is
    # browser Find Next and must never be substituted here.
    backend_macos.key_press("ctrl+g")
    deadline = time.monotonic() + 3.0
    field = None
    while time.monotonic() < deadline:
        field = _reference_field(window)
        if field is not None:
            break
        time.sleep(0.15)
    if field is None:
        raise RuntimeError("Could not verify a Go To reference field. No text was entered; open the spreadsheet's Go To dialog or Name Box and retry.")
    mac_uia.set_value(ref, eid=field["eid"], window=window)
    backend_macos.key_press("enter")
    deadline = time.monotonic() + 2.5
    while time.monotonic() < deadline:
        if _reference_field(window) is None:
            _confirm_address(ref, window, required=False)
            return {"goto": ref, "via": "goto_dialog"}
        time.sleep(0.1)
    raise RuntimeError("Go To remained open after submitting the address; inspect its error before retrying.")


def active_cell(window: str | None = None) -> dict:
    import mac_uia
    out = {"cell": None, "formula_bar": None}
    node = _name_box(window)
    if node:
        out["cell"] = node.get("value") or None
    results = mac_uia.find(name="formula", window=window, max_results=12, max_depth=40, max_nodes=8000)
    for node in results["elements"]:
        if node.get("type") in ("Edit", "Document", "ComboBox") and "value" in node:
            out["formula_bar"] = node["value"]
            break
    if out["cell"] is None and out["formula_bar"] is None:
        out["hint"] = "The spreadsheet did not expose its Name Box or formula bar. Use sheet_read_range or screen_ocr to inspect the selected cells."
    return out


def _paste_special_dialog() -> bool:
    import mac_uia
    nodes = mac_uia.find(name="paste special", window="foreground", max_results=12,
                         max_depth=30, max_nodes=4000)["elements"]
    return any(node.get("type") in ("Window", "Group", "Pane", "Text") for node in nodes)


def _excel_paste_values() -> None:
    """Use Excel's real dialog; Paste Values has no stock Mac keyboard chord."""
    import backend_macos
    import mac_uia
    backend_macos.key_press("cmd+ctrl+v")
    deadline = time.monotonic() + 3.0
    values = None
    while time.monotonic() < deadline:
        if _paste_special_dialog():
            nodes = mac_uia.find(name="values", control_type="RadioButton", window="foreground",
                                 max_results=12, max_depth=30, max_nodes=4000)["elements"]
            values = next((node for node in nodes if str(node.get("name", "")).casefold() == "values"
                           and node.get("enabled", True)), None)
            if values:
                break
        time.sleep(0.1)
    if values is None:
        raise RuntimeError("Excel did not expose the Paste Special Values option. Confirm the clipboard contains copied cells; nothing was submitted.")
    # select() verifies the radio's AX state, so another paste mode is never
    # silently accepted. Limit OK lookup to the already verified modal window.
    mac_uia.select(eid=values["eid"], window="foreground")
    nodes = mac_uia.find(name="OK", control_type="Button", window="foreground",
                         max_results=12, max_depth=30, max_nodes=4000)["elements"]
    okay = next((node for node in nodes if str(node.get("name", "")).casefold() == "ok"
                 and node.get("enabled", True)), None)
    if okay is None:
        raise RuntimeError("Paste Special has no enabled OK button; no paste was submitted.")
    mac_uia.click(eid=okay["eid"], window="foreground", method="invoke")
    deadline = time.monotonic() + 3.0
    while time.monotonic() < deadline:
        if not _paste_special_dialog():
            return
        time.sleep(0.1)
    raise RuntimeError("Paste Special did not close after submission. Inspect Excel for an error before retrying.")


def shortcut(action: str, repeat: int = 1) -> dict:
    action = action.strip().lower()
    if action not in SHORTCUTS:
        raise ValueError(f"Unknown action {action!r}. Known: {', '.join(sorted(SHORTCUTS))}")
    import backend_macos
    bundle, title = _context()
    combo = SHORTCUTS[action]
    count = max(1, min(100, int(repeat)))
    if "google sheets" in title.casefold():
        combo = _SHEETS_OVERRIDES.get(action, combo)
    elif bundle.casefold() == "com.microsoft.excel":
        if action == "paste_values":
            for _ in range(count):
                _excel_paste_values()
            return {"action": action, "keys": "cmd+ctrl+v; Values; OK", "repeat": count, "via": "paste_special"}
        elif action == "redo":
            combo = "cmd+y"
    backend_macos.key_press(combo, count)
    return {"action": action, "keys": combo, "repeat": count}
