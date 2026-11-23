"""Native clipboard, window, application and Mission Control implementations.

Window identifiers contain CGWindowIDs rather than array indexes. Spaces use the
WindowServer's persistent IDs for Forge aliases; mutation is through Mission
Control's Accessibility interface, not a scripting addition or a SIP bypass.
"""
from __future__ import annotations

import csv
import ctypes
import difflib
import html
import io
import json
import os
import plistlib
import re
import subprocess
import threading
import time
from collections import deque
from pathlib import Path

import backend_macos as _bw

_LOCK = threading.RLock()
_RESTORE: dict[str, list[int]] = {}


def _appkit():
    return _bw._framework("AppKit")


def _uia():
    _bw._input_permission()
    import mac_uia
    return mac_uia


def rows_to_tsv(rows):
    out = io.StringIO()
    writer = csv.writer(out, delimiter="\t", lineterminator="\r\n", quoting=csv.QUOTE_MINIMAL)
    for row in rows:
        writer.writerow(["" if x is None else str(x) for x in row])
    return out.getvalue()


def tsv_to_rows(text):
    return list(csv.reader(io.StringIO(text), delimiter="\t")) if text else []


def rows_to_html(rows):
    return "<table>" + "".join("<tr>" + "".join("<td>" + html.escape("" if x is None else str(x)) + "</td>"
                                              for x in row) + "</tr>" for row in rows) + "</table>"


def clipboard_snapshot():
    """Snapshot every representation, so a temporary paste preserves images/files."""
    pasteboard = _appkit().NSPasteboard.generalPasteboard()
    return [[(str(kind), bytes(data)) for kind in item.types()
             if (data := item.dataForType_(kind)) is not None]
            for item in (pasteboard.pasteboardItems() or [])]


def clipboard_restore(snapshot):
    appkit = _appkit()
    foundation = _bw._framework("Foundation")
    items = []
    for representations in snapshot:
        item = appkit.NSPasteboardItem.alloc().init()
        for kind, value in representations:
            data = foundation.NSData.dataWithBytes_length_(value, len(value))
            item.setData_forType_(data, kind)
        items.append(item)
    pasteboard = appkit.NSPasteboard.generalPasteboard()
    pasteboard.clearContents()
    if items and not pasteboard.writeObjects_(items):
        raise RuntimeError("macOS refused to restore the clipboard.")


def clipboard_copy(text, which="active"):
    _bw.get_session(which)
    appkit = _appkit()
    p = appkit.NSPasteboard.generalPasteboard()
    p.clearContents()
    if not p.setString_forType_(str(text), appkit.NSPasteboardTypeString):
        raise RuntimeError("macOS refused to write text to the clipboard.")


def clipboard_paste(which="active"):
    _bw.get_session(which)
    appkit = _appkit()
    return str(appkit.NSPasteboard.generalPasteboard().stringForType_(appkit.NSPasteboardTypeString) or "")


def clipboard_set_table(rows, include_html=False):
    appkit = _appkit()
    p = appkit.NSPasteboard.generalPasteboard()
    p.clearContents()
    if not p.setString_forType_(rows_to_tsv(rows), appkit.NSPasteboardTypeString):
        raise RuntimeError("macOS refused to put the table on the clipboard.")
    if include_html and not p.setString_forType_(rows_to_html(rows), appkit.NSPasteboardTypeHTML):
        raise RuntimeError("macOS refused to put table HTML on the clipboard.")
    return {"rows": len(rows), "cols": max((len(r) for r in rows), default=0), "html": include_html}


def clipboard_get_table():
    return tsv_to_rows(clipboard_paste())


def clipboard_formats():
    return [str(t) for t in (_appkit().NSPasteboard.generalPasteboard().types() or [])]


def parse_window_id(window_id):
    text = str(window_id)
    if text.startswith("mac:"):
        text = text[4:]
    return int(text) if text.isdecimal() else None


def _cg_windows():
    q = _bw._quartz()
    windows = q.CGWindowListCopyWindowInfo(q.kCGWindowListOptionAll | q.kCGWindowListExcludeDesktopElements,
                                          q.kCGNullWindowID) or []
    return [w for w in windows if int(w.get("kCGWindowLayer", 0)) == 0
            and float(w.get("kCGWindowAlpha", 1)) > 0]


def _host_windows():
    ui = _uia()
    ax = ui._ax()
    appkit = _appkit()
    front = appkit.NSWorkspace.sharedWorkspace().frontmostApplication()
    front_pid = int(front.processIdentifier()) if front else None
    cg = _cg_windows()
    out, used = [], set()
    for app in appkit.NSWorkspace.sharedWorkspace().runningApplications():
        if app.activationPolicy() != appkit.NSApplicationActivationPolicyRegular:
            continue
        pid = int(app.processIdentifier())
        root = ax.AXUIElementCreateApplication(pid)
        ax.AXUIElementSetMessagingTimeout(root, 0.5)
        candidates = [w for w in cg if int(w.get("kCGWindowOwnerPID", 0)) == pid]
        try:
            focused_window = ui._get(root, "AXFocusedWindow", None)
            windows = list(ui._get(root, "AXWindows", []) or [])
            # Key dialogs/panels may be absent from AXWindows. The main
            # document can retain AXMain while one of these owns keyboard focus.
            if focused_window is not None and not any(win == focused_window for win in windows):
                windows.append(focused_window)
        except RuntimeError:
            # One hung app must not prevent access to the rest of the desktop.
            continue
        for index, win in enumerate(windows):
            _bw._check_cancel()
            ax.AXUIElementSetMessagingTimeout(win, 0.5)
            try:
                rect = ui._rect(win)
                title = str(ui._get(win, "AXTitle", "") or "")
                minimized = bool(ui._get(win, "AXMinimized", False))
                main = bool(ui._get(win, "AXMain", False))
                focused = pid == front_pid and focused_window is not None and win == focused_window
                fullscreen = bool(ui._get(win, "AXFullScreen", False))
            except RuntimeError:
                continue  # window was closed while enumerating
            # CGWindowID is stable while the window exists. Geometry disambiguates
            # windows with identical titles (browsers and unsaved documents).
            scores = []
            for row in candidates:
                wid = int(row["kCGWindowNumber"])
                if wid in used:
                    continue
                b = row.get("kCGWindowBounds", {})
                delta = sum(abs(float(b.get(k, 0)) - rect[i]) for i, k in enumerate(("X", "Y", "Width", "Height")))
                score = delta + (0 if str(row.get("kCGWindowName", "")) == title else 10000)
                scores.append((score, wid, row))
            match = min(scores, default=None, key=lambda x: x[0])
            if match and match[0] < 10000:
                _, wid, cgrow = match
                used.add(wid)
                ident = f"mac:{wid}"
            else:
                # Minimized/protected windows can be missing from CG's inventory.
                # AX IDs use a live cache and cannot silently resolve a different
                # window after the application changes its windows array.
                ident = _remember_ax_window(pid, win)
                cgrow = {}
            out.append({"id": ident, "window_id": ident, "pid": pid, "title": title,
                        "app": str(app.localizedName() or ""), "bundle_id": str(app.bundleIdentifier() or ""),
                        "x": rect[0], "y": rect[1], "w": rect[2], "h": rect[3],
                        "rect": dict(zip(("x", "y", "w", "h"), rect)), "active": focused,
                        "focused": focused, "main": main, "minimized": minimized,
                        "visible": bool(cgrow.get("kCGWindowIsOnscreen", not minimized)),
                        "fullscreen": fullscreen, "_ax": win})
    return out


_AX_WINDOWS: dict[str, tuple[int, object]] = {}
_AX_COUNTER = 0


def _remember_ax_window(pid, window):
    global _AX_COUNTER
    for ident, (old_pid, old_window) in _AX_WINDOWS.items():
        if pid == old_pid and old_window == window:
            return ident
    _AX_COUNTER += 1
    ident = f"mac-ax:{pid}:{_AX_COUNTER}"
    if len(_AX_WINDOWS) >= 500:
        _AX_WINDOWS.pop(next(iter(_AX_WINDOWS)))
    _AX_WINDOWS[ident] = (pid, window)
    return ident


def _public_window(row):
    return {k: v for k, v in row.items() if not k.startswith("_")}


def list_windows(which="all"):
    if which in ("sway", "agent") and not _bw.in_sandbox():
        return []  # desktop_reset must never see the user's host windows.
    _bw.get_session("active" if which == "all" else which)
    return [_public_window(w) for w in _host_windows()]


def _resolve_window_row(window=None):
    rows = _host_windows()
    if window is None or str(window).lower() in ("foreground", "active", "focused"):
        row = next((w for w in rows if w["active"]), None)
        if row is None:
            raise RuntimeError("No focused application window. Focus a window first.")
        return row
    identifier = parse_window_id(window)
    if identifier is not None or str(window).startswith("mac-ax:"):
        ident = f"mac:{identifier}" if identifier is not None else str(window)
        row = next((w for w in rows if w["id"] == ident), None)
        if row is None:
            raise RuntimeError("Window no longer exists. Call window_list again.")
        return row
    name = str(window).casefold()
    matches = [w for w in rows if name in w["title"].casefold() or name == w["app"].casefold()
               or name == w["bundle_id"].casefold()]
    focused = next((w for w in matches if w["active"]), None)
    if focused:
        return focused
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise RuntimeError("Window title is ambiguous. Use an id returned by window_list.")
    raise RuntimeError(f"No window matches {window!r}. Call window_list first.")


def resolve_window(window=None):
    return _public_window(_resolve_window_row(window))


def resolve_ax_window(window=None):
    row = _resolve_window_row(window)
    return _public_window(row), row["_ax"]


def activate(window_id):
    ui = _uia()
    row, win = resolve_ax_window(window_id)
    if row["minimized"]:
        ui._set(win, "AXMinimized", False)
    appkit = _appkit()
    app = appkit.NSRunningApplication.runningApplicationWithProcessIdentifier_(row["pid"])
    if not app or not app.activateWithOptions_(appkit.NSApplicationActivateIgnoringOtherApps):
        raise RuntimeError("macOS refused to activate the application.")
    ui._action(win, "AXRaise")
    ax = ui._ax()
    root = ax.AXUIElementCreateApplication(row["pid"])
    ax.AXUIElementSetMessagingTimeout(root, 0.5)

    def has_focus():
        current = appkit.NSWorkspace.sharedWorkspace().frontmostApplication()
        return bool(current and int(current.processIdentifier()) == row["pid"]
                    and ui._get(root, "AXFocusedWindow", None) == win)

    if not has_focus():
        if ui._settable(root, "AXFocusedWindow"):
            ui._set(root, "AXFocusedWindow", win)
        elif ui._settable(win, "AXFocused"):
            ui._set(win, "AXFocused", True)
        elif ui._settable(win, "AXMain"):
            # Some apps expose only AXMain as the focus request. It is never
            # treated as proof: a modal dialog can keep the actual key focus.
            ui._set(win, "AXMain", True)
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        if has_focus():
            return {"activated": row["id"], "foreground": True}
        _bw._sleep(0.05)
    raise RuntimeError("The requested window did not gain keyboard focus. Check the application for a modal dialog.")


def close(window_id):
    ui = _uia()
    row, win = resolve_ax_window(window_id)
    close_button = ui._get(win, "AXCloseButton", None)
    if close_button is None:
        raise RuntimeError("This window has no accessible close button.")
    ui._action(close_button, "AXPress")
    return {"closed": row["id"], "note": "Close requested; unsaved changes may require confirmation."}


def _ax_geometry(ui, window, x, y, w, h):
    if w <= 0 or h <= 0:
        raise ValueError("Window width and height must be positive.")
    ax = ui._ax()
    point = ax.AXValueCreate(ax.kAXValueCGPointType, (float(x), float(y)))
    size = ax.AXValueCreate(ax.kAXValueCGSizeType, (float(w), float(h)))
    before = ui._rect(window)
    ui._set(window, "AXPosition", point)
    ui._set(window, "AXSize", size)
    time.sleep(0.12)
    actual = ui._rect(window)
    requested = [x, y, w, h]
    if any(abs(a - b) > 2 for a, b in zip(before, requested)) and actual == before:
        raise RuntimeError("The application ignored the requested window geometry.")
    return dict(zip(("x", "y", "w", "h"), actual))


def _visible_rect(output):
    q = _bw._quartz()
    primary_height = q.CGDisplayBounds(q.CGMainDisplayID()).size.height
    for native_screen in _appkit().NSScreen.screens():
        if int(native_screen.deviceDescription().get("NSScreenNumber", 0)) != output.display_id:
            continue
        frame = native_screen.visibleFrame()
        # AppKit uses bottom-left origins; Quartz input/AX uses top-left.
        return [round(frame.origin.x), round(primary_height - frame.origin.y - frame.size.height),
                round(frame.size.width), round(frame.size.height)]
    raise RuntimeError("The window's display disconnected. Refresh window_list before maximizing.")


def set_state(window_id, action, x=None, y=None, w=None, h=None):
    ui = _uia()
    row, win = resolve_ax_window(window_id)
    before = [row[k] for k in ("x", "y", "w", "h")]
    result = {"window": row["id"], "action": action}
    if action in ("minimize", "unminimize"):
        target = action == "minimize"
        ui._set(win, "AXMinimized", target)
        if bool(ui._get(win, "AXMinimized", not target)) != target:
            raise RuntimeError(f"Window did not {action}.")
    elif action == "fullscreen":
        ui._set(win, "AXFullScreen", True)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline and not ui._get(win, "AXFullScreen", False):
            time.sleep(0.1)
        if not ui._get(win, "AXFullScreen", False):
            raise RuntimeError("The application did not enter fullscreen.")
    elif action == "maximize":
        output = next((o for o in _bw.get_session().outputs if o.contains(before[0] + before[2] / 2,
                                                                                    before[1] + before[3] / 2)),
                      _bw.get_session().outputs[0])
        result["rect"] = _ax_geometry(ui, win, *_visible_rect(output))
        _RESTORE.setdefault(row["id"], before)
    elif action in ("restore", "move_resize"):
        if row["fullscreen"]:
            ui._set(win, "AXFullScreen", False)
            time.sleep(0.5)
        if row["minimized"]:
            ui._set(win, "AXMinimized", False)
        if action == "restore":
            geom = _RESTORE.get(row["id"], before)
        else:
            geom = [old if new is None else int(new) for old, new in zip(before, (x, y, w, h))]
        result["rect"] = _ax_geometry(ui, win, *geom)
        if action == "restore":
            _RESTORE.pop(row["id"], None)
    else:
        raise ValueError("action must be minimize/unminimize/maximize/fullscreen/restore/move_resize")
    return result


def _bundle_paths(root):
    if not root.is_dir():
        return
    for base, dirs, _files in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in list(dirs):
            if name.endswith(".app"):
                yield Path(base) / name
                dirs.remove(name)


def list_apps(filter_text=None):
    apps, seen = [], set()
    for root in (Path.home() / "Applications", Path("/Applications"), Path("/System/Applications"),
                 Path("/System/Library/CoreServices")):
        for path in _bundle_paths(root):
            try:
                info = plistlib.loads((path / "Contents/Info.plist").read_bytes())
            except (OSError, ValueError, plistlib.InvalidFileException):
                continue
            ident = str(info.get("CFBundleIdentifier") or path)
            if ident in seen:
                continue
            seen.add(ident)
            apps.append({"id": ident, "name": str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or path.stem),
                         "path": str(path), "comment": str(info.get("NSHumanReadableCopyright") or "")})
    if filter_text:
        needle = filter_text.casefold()
        apps = [a for a in apps if needle in (a["name"] + " " + a["id"]).casefold()]
    return sorted(apps, key=lambda a: a["name"].casefold())


def match_app(app, apps):
    needle = str(app).strip().casefold()
    for entry in apps:
        if needle in (entry["id"].casefold(), entry["name"].casefold(), entry.get("path", "").casefold()):
            return entry
    matches = [a for a in apps if needle in a["name"].casefold()]
    if len(matches) == 1:
        return matches[0]
    names = {a["name"].casefold(): a for a in apps}
    close = difflib.get_close_matches(needle, names, n=2, cutoff=0.8)
    return names[close[0]] if len(close) == 1 else None


def launch(app, wait_for_window=True, timeout=10.0, which=None):
    _bw.get_session(which or "active")
    before = {w["id"] for w in list_windows()} if wait_for_window else set()
    entry = match_app(app, list_apps())
    path = Path(app).expanduser()
    if entry:
        args, label = ["/usr/bin/open", "-a", entry["path"]], entry["name"]
    elif path.is_dir() and path.suffix == ".app":
        args, label = ["/usr/bin/open", "-a", str(path)], path.stem
    elif re.match(r"^https?://", app):
        args, label = ["/usr/bin/open", app], app
    else:
        # open's -a resolves LaunchServices-registered application names without
        # executing a shell command supplied by the model.
        args, label = ["/usr/bin/open", "-a", app], app
    proc = subprocess.run(args, capture_output=True, text=True, timeout=15)
    if proc.returncode:
        raise RuntimeError(f"Could not launch {label}: {proc.stderr.strip()}")
    result = {"launched": label, "via": "LaunchServices", "which": which or "active", "new_windows": []}
    if wait_for_window:
        deadline = time.monotonic() + min(30, max(1, timeout))
        while time.monotonic() < deadline:
            new = [w for w in list_windows() if w["id"] not in before]
            if new:
                result["new_windows"] = new
                break
            time.sleep(0.2)
        if not result["new_windows"]:
            result["hint"] = "The app launched without a new window; it may have reused an existing one."
    return result


def _managed_spaces():
    """Read stable IDs/current spaces; no private mutation, entitlements or SIP changes.

    Apple's AX tree exposes space buttons but not their stable WindowServer IDs.
    The read-only SkyLight query is available on the supported macOS versions;
    failure is explicit rather than assigning aliases to the wrong desktop.
    """
    _bw._quartz()  # platform guard
    sky = ctypes.CDLL("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight")
    cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    connection = sky.SLSMainConnectionID
    connection.restype = ctypes.c_uint32
    connection.argtypes = []
    copy = sky.SLSCopyManagedDisplaySpaces
    copy.restype = ctypes.c_void_p
    copy.argtypes = [ctypes.c_uint32]
    cf.CFPropertyListCreateData.restype = ctypes.c_void_p
    cf.CFPropertyListCreateData.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_long,
                                         ctypes.c_ulong, ctypes.c_void_p]
    cf.CFDataGetLength.restype = ctypes.c_long
    cf.CFDataGetLength.argtypes = [ctypes.c_void_p]
    cf.CFDataGetBytePtr.restype = ctypes.c_void_p
    cf.CFDataGetBytePtr.argtypes = [ctypes.c_void_p]
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    cf.CFRelease.restype = None
    raw = copy(connection())
    if not raw:
        raise RuntimeError("WindowServer did not return the Mission Control desktops.")
    data = None
    try:
        data = cf.CFPropertyListCreateData(None, raw, 200, 0, None)
        if not data:
            raise RuntimeError("Could not read Mission Control desktop identifiers.")
        return plistlib.loads(ctypes.string_at(cf.CFDataGetBytePtr(data), cf.CFDataGetLength(data)))
    finally:
        if data:
            cf.CFRelease(data)
        cf.CFRelease(raw)


def _aliases_path():
    root = os.environ.get("FORGE_CU_STATE_DIR")
    if not root:
        raise RuntimeError("Forge's private engine state directory is not configured.")
    return Path(root) / "workspace-names.json"


def _aliases():
    try:
        data = json.loads(_aliases_path().read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_aliases(aliases):
    path = _aliases_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(aliases, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _space_id(space):
    return str(space.get("uuid") or space.get("id64") or space.get("ManagedSpaceID"))


def _numeric_space_id(space):
    return str(space.get("ManagedSpaceID") or space.get("id64") or space.get("uuid"))


def _space_rows(managed, aliases):
    rows = []
    for display_index, display in enumerate(managed):
        display_id = str(display.get("Display Identifier", display_index))
        current = _numeric_space_id(display.get("Current Space", {}))
        for index, space in enumerate(display.get("Spaces", [])):
            stable = _space_id(space)
            if stable == "None":
                raise RuntimeError("Mission Control returned a Space without an identifier.")
            key = display_id + ":" + stable
            fullscreen = int(space.get("type", 0)) != 0
            native_name = f"{'Fullscreen' if fullscreen else 'Desktop'} {index + 1}"
            rows.append({"id": key, "num": len(rows) + 1, "name": aliases.get(key, native_name),
                         "system_name": native_name, "focused": _numeric_space_id(space) == current,
                         "visible": _numeric_space_id(space) == current, "output": display_id,
                         "display_index": display_index, "display_num": index + 1,
                         "fullscreen": fullscreen, "name_scope": "forge"})
    if not rows:
        raise RuntimeError("No Mission Control desktops were found.")
    return rows


def list_workspaces(which="active"):
    _bw.get_session(which)
    with _LOCK:
        aliases = _aliases()
        rows = _space_rows(_managed_spaces(), aliases)
        # Never reuse a deleted desktop's alias for a newly numbered desktop.
        valid = {r["id"] for r in rows}
        cleaned = {key: value for key, value in aliases.items() if key in valid}
        if aliases != cleaned:
            _save_aliases(cleaned)
        return {"compositor": "macos", "which": which, "workspaces": rows}


def _ax_remaining(deadline):
    _bw._check_cancel()
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError("Mission Control's accessibility tree exceeded the time limit. Let the Dock finish responding, then retry.")
    return remaining


def _ax_timeout(ax, element, deadline):
    # AX timeouts belong to individual element references. Setting only the
    # application root does not bound requests on child references.
    error = ax.AXUIElementSetMessagingTimeout(element, min(0.5, _ax_remaining(deadline)))
    if error:
        raise RuntimeError(f"Could not limit Mission Control's accessibility response time (AX error {error}).")


def _walk_ax(ui, root, max_nodes=2000, *, deadline=None):
    """Bound native requests, elapsed time, queue size and cycles together."""
    if deadline is None:
        deadline = time.monotonic() + 4.0
    limit = max(1, min(2000, int(max_nodes)))
    ax = ui._ax()

    def identity(element):
        try:
            hash(element)
            return element
        except TypeError:
            return id(element)

    pending = deque([root])
    # Retain references as well as identities so an unhashable wrapper's id
    # cannot be reused during this walk. Neither collection exceeds the budget.
    seen = {identity(root): root}
    truncated = False
    while pending:
        item = pending.popleft()
        _ax_timeout(ax, item, deadline)
        yield item
        # A caller may query attributes while the generator is suspended.
        # Recheck the shared deadline before making the next native request.
        _ax_timeout(ax, item, deadline)
        children = ui._get(item, "AXChildren", []) or []
        _ax_remaining(deadline)
        for child in children:
            _ax_remaining(deadline)
            key = identity(child)
            if key in seen:
                continue
            if len(seen) >= limit:
                truncated = True
                break
            seen[key] = child
            pending.append(child)
    if truncated:
        raise RuntimeError("Mission Control's accessibility tree exceeded the node limit. Refresh its controls and retry.")


def _mission_control():
    # Polls share one deadline; a fresh budget per walk could otherwise turn
    # the four-second polling loop into many long native traversals.
    deadline = time.monotonic() + 8.0
    ui = _uia()
    dock_apps = _appkit().NSRunningApplication.runningApplicationsWithBundleIdentifier_("com.apple.dock")
    if not dock_apps:
        raise RuntimeError("The Dock is not running; Mission Control is unavailable.")
    ax = ui._ax()
    root = ax.AXUIElementCreateApplication(int(dock_apps[0].processIdentifier()))
    _ax_timeout(ax, root, deadline)
    def find_lists():
        return [node for node in _walk_ax(ui, root, deadline=deadline)
                if str(ui._get(node, "AXIdentifier", "")) == "mc.spaces.list"]
    lists = find_lists()
    if not lists:
        subprocess.run(["/usr/bin/open", "/System/Applications/Mission Control.app"],
                       check=True, capture_output=True, timeout=min(5, _ax_remaining(deadline)))
        while time.monotonic() < deadline:
            lists = find_lists()
            if lists:
                break
            _bw._sleep(min(0.1, _ax_remaining(deadline)))
    if not lists:
        raise RuntimeError("Mission Control's Space controls were not accessible. Check Accessibility permission.")
    return ui, root, lists


def _space_list_for_row(ui, lists, row):
    # AX lists are ordered by display origin, while WindowServer's managed list
    # uses its own display ordering. First use AX display identity when present.
    for group in lists:
        parent = ui._get(group, "AXParent", None)
        description = str(ui._get(parent, "AXDescription", "") if parent else "")
        if row["output"] in description:
            return group
    if len(lists) == 1:
        return lists[0]
    # For multiple displays, compare their onscreen AX list's center with the
    # CGDisplay UUID. No guessed cross-display index is used.
    q = _bw._quartz()
    cf = _bw._framework("CoreFoundation")
    for output in _bw.get_session().outputs:
        uuid = q.CGDisplayCreateUUIDFromDisplayID(output.display_id)
        ident = str(cf.CFUUIDCreateString(None, uuid)) if uuid else ""
        if ident != row["output"] and not (row["output"] == "Main" and q.CGDisplayIsMain(output.display_id)):
            continue
        for group in lists:
            rect = ui._rect(group)
            if output.contains(rect[0] + rect[2] / 2, rect[1] + rect[3] / 2):
                return group
    raise RuntimeError("Could not match Mission Control's controls to the requested display. Refresh workspace_list.")


def _space_at_cursor(rows):
    focused = [r for r in rows if r["focused"]]
    if len(focused) == 1:
        return focused[0]
    q = _bw._quartz()
    cf = _bw._framework("CoreFoundation")
    pos = _bw._cursor_pos()
    display = next((o for o in _bw.get_session().outputs if o.contains(*pos)), None)
    if display:
        uuid = q.CGDisplayCreateUUIDFromDisplayID(display.display_id)
        ident = str(cf.CFUUIDCreateString(None, uuid)) if uuid else ""
        match = next((r for r in focused if r["output"] == ident or
                      (r["output"] == "Main" and q.CGDisplayIsMain(display.display_id))), None)
        if match:
            return match
    raise ValueError("Could not determine the active display; specify the old workspace name.")


def switch_workspace(name=None, num=None, which="active"):
    if (name is None) == (num is None):
        raise ValueError("Specify exactly one workspace name or number.")
    with _LOCK:
        rows = list_workspaces(which)["workspaces"]
        matches = [r for r in rows if (r["num"] == int(num) if num is not None else r["name"].casefold() == str(name).casefold())]
        if len(matches) != 1:
            raise ValueError("Workspace does not exist or its name is ambiguous; use workspace_list and a number.")
        target = matches[0]
        if not target["focused"]:
            ui, _root, lists = _mission_control()
            group = _space_list_for_row(ui, lists, target)
            buttons = [x for x in ui._get(group, "AXChildren", []) if ui._get(x, "AXRole") == "AXButton"]
            if len(buttons) < target["display_num"]:
                raise RuntimeError("Mission Control changed during selection. Refresh workspace_list.")
            ui._action(buttons[target["display_num"] - 1], "AXPress")
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                current = list_workspaces(which)["workspaces"]
                if any(r["id"] == target["id"] and r["focused"] for r in current):
                    break
                time.sleep(0.1)
            else:
                raise RuntimeError("Mission Control did not switch to the requested desktop.")
        return {"switched_to": target["name"], "num_or_name": name or num,
                "id": target["id"], "compositor": "macos", "which": which}


def create_workspace(name, switch=True, which="active"):
    if not str(name).strip():
        raise ValueError("Workspace name must not be empty.")
    with _LOCK:
        before = list_workspaces(which)["workspaces"]
        if any(r["name"].casefold() == name.casefold() for r in before):
            raise ValueError("That workspace name already exists.")
        ui, root, lists = _mission_control()
        # Create on the first/main display, consistently with workspace numbering.
        group = _space_list_for_row(ui, lists, before[0])
        parent = ui._get(group, "AXParent", root)
        add = next((x for x in _walk_ax(ui, parent)
                    if str(ui._get(x, "AXIdentifier", "")) == "mc.spaces.add"), None)
        if add is None:
            # macOS uses the add button as a sibling of the list's parent on
            # some releases; select one geometrically on this same display.
            rect = ui._rect(group)
            candidates = [x for x in _walk_ax(ui, root)
                          if str(ui._get(x, "AXIdentifier", "")) == "mc.spaces.add"]
            add = min(candidates, default=None, key=lambda x: abs(ui._rect(x)[1] - rect[1]) + abs(ui._rect(x)[0] - (rect[0] + rect[2])))
        if add is None:
            raise RuntimeError("Mission Control's Add Desktop button was not available (the desktop limit may be reached).")
        ui._action(add, "AXPress")
        ids = {r["id"] for r in before}
        deadline = time.monotonic() + 4
        created = []
        while time.monotonic() < deadline:
            created = [r for r in list_workspaces(which)["workspaces"] if r["id"] not in ids]
            if created:
                break
            time.sleep(0.1)
        if len(created) != 1:
            raise RuntimeError("Could not verify creation of exactly one Mission Control desktop.")
        row = created[0]
        aliases = _aliases()
        aliases[row["id"]] = name.strip()
        _save_aliases(aliases)
        if switch:
            switch_workspace(num=row["num"], which=which)
        else:
            _bw.key_press("escape")
        return {"created": name.strip(), "id": row["id"], "num": row["num"], "switched": switch,
                "compositor": "macos", "which": which, "name_scope": "forge"}


def rename_workspace(name, old=None, which="active"):
    if not str(name).strip():
        raise ValueError("Workspace name must not be empty.")
    with _LOCK:
        rows = list_workspaces(which)["workspaces"]
        matches = [r for r in rows if r["name"].casefold() == old.casefold()] if old is not None else [_space_at_cursor(rows)]
        if len(matches) != 1:
            raise ValueError("Specify old= with an unambiguous workspace name (multiple displays may each have an active Space).")
        target = matches[0]
        if any(r["id"] != target["id"] and r["name"].casefold() == name.casefold() for r in rows):
            raise ValueError("That workspace name already exists.")
        aliases = _aliases()
        aliases[target["id"]] = name.strip()
        _save_aliases(aliases)
        return {"renamed": name.strip(), "old": target["name"], "id": target["id"],
                "compositor": "macos", "which": which, "name_scope": "forge",
                "note": "Forge's name is updated; Apple's Desktop labels are unchanged."}


PATCHES = {"clipboard": {"copy": clipboard_copy, "paste": clipboard_paste},
           "windows": {"list_windows": list_windows, "activate": activate, "close": close, "set_state": set_state},
           "apps": {"list_apps": list_apps, "launch": launch},
           "workspaces": {"list_workspaces": list_workspaces, "switch_workspace": switch_workspace,
                          "create_workspace": create_workspace, "rename_workspace": rename_workspace}}
