"""macOS Accessibility implementation of Forge's ``ui_*`` tools.

The tool schemas and returned field names are shared with the Windows backend;
AX roles are normalized to those field names. Element ids are opaque, short-lived
references to the *actual* AX element, never child indices that could silently
point at a different control after a page changes. All geometry is in global
desktop points (the same coordinate system as Quartz mouse input).

Native modules are imported lazily so the pure matching/geometry helpers and
contract tests can run on other platforms.
"""

from __future__ import annotations

import importlib
import math
import re
import sys
import threading
import time
import uuid
from collections import OrderedDict, deque
from contextlib import contextmanager
from dataclasses import dataclass
from functools import wraps

_CACHE_MAX = 4000
_CACHE_TTL = 120.0
_VALUE_MAX = 200
_WALK_SECONDS = 8.0
_AX_CALL_SECONDS = 0.5
_BUDGET = threading.local()
_CACHE_LOCK = threading.RLock()
_MISSING = object()

# UIA-compatible names used by tool clients, including the spreadsheet adapter.
_ROLES = {
    "AXApplication": "Application", "AXWindow": "Window", "AXSheet": "Window",
    "AXButton": "Button", "AXMenuButton": "Button", "AXCheckBox": "CheckBox", "AXSwitch": "CheckBox",
    "AXRadioButton": "RadioButton", "AXTextField": "Edit", "AXTextArea": "Edit",
    "AXSecureTextField": "Edit", "AXSearchField": "Edit", "AXComboBox": "ComboBox",
    "AXPopUpButton": "ComboBox", "AXStaticText": "Text", "AXLink": "Hyperlink",
    "AXImage": "Image", "AXMenu": "Menu", "AXMenuBar": "MenuBar",
    "AXMenuBarItem": "MenuItem", "AXMenuItem": "MenuItem", "AXTable": "Table",
    "AXOutline": "Tree", "AXRow": "DataItem", "AXCell": "DataItem",
    "AXColumn": "Header", "AXTabGroup": "Tab", "AXTab": "TabItem",
    "AXScrollArea": "Pane", "AXScrollBar": "ScrollBar", "AXSlider": "Slider",
    "AXIncrementor": "Spinner", "AXProgressIndicator": "ProgressBar",
    "AXGroup": "Group", "AXToolbar": "ToolBar", "AXWebArea": "Document",
    "AXDisclosureTriangle": "Button", "AXSplitGroup": "Pane",
    "AXSplitter": "Thumb", "AXList": "List", "AXListItem": "ListItem",
    "AXOutlineRow": "TreeItem", "AXTabButton": "TabItem",
}
_OPTIONAL_ATTRIBUTE_ERRORS = {-25205, -25208, -25212}  # unsupported / not implemented / no value


class AccessibilityError(RuntimeError):
    pass


class AccessibilityTimeout(AccessibilityError):
    pass


def _remaining(deadline=None) -> float:
    _check_cancel()
    if deadline is None:
        deadline = getattr(_BUDGET, "deadline", None)
    remaining = _WALK_SECONDS if deadline is None else deadline - time.monotonic()
    if remaining <= 0:
        raise AccessibilityTimeout(
            "The accessibility operation exceeded its time limit. Let the application finish responding, "
            "then refresh ui_tree/ui_find. An action already sent may have completed.")
    return remaining


@contextmanager
def _budget():
    """Nested searches, descriptions and actions share one operation deadline."""
    previous = getattr(_BUDGET, "deadline", None)
    _BUDGET.deadline = previous if previous is not None else time.monotonic() + _WALK_SECONDS
    try:
        _remaining()
        yield
        _remaining()
    finally:
        _BUDGET.deadline = previous


def _bounded(function):
    @wraps(function)
    def call(*args, **kwargs):
        with _budget():
            return function(*args, **kwargs)
    return call


def _native(element, method: str, *args):
    """AX timeout settings are per reference, including each returned child.

    Reapply the shrinking budget before *every* request: a description may issue
    many requests on the same element, and cached references outlive operations.
    No timeout of zero is passed because AX interprets zero as its default.
    """
    timeout = min(_AX_CALL_SECONDS, _remaining())
    ax = _ax()
    code = ax.AXUIElementSetMessagingTimeout(element, timeout)
    if code:
        raise _error(code, "limiting response time")
    _remaining()
    result = getattr(ax, method)(element, *args)
    _remaining()
    return result


def _ax():
    if sys.platform != "darwin":
        raise RuntimeError("The macOS Accessibility backend requires macOS.")
    return importlib.import_module("ApplicationServices")


def _require_accessibility() -> None:
    from mac_permissions import require_accessibility
    require_accessibility()


def _check_cancel() -> None:
    import backend_macos
    backend_macos._check_cancel()


def _error(code: int, operation: str) -> AccessibilityError:
    if code == -25211:  # kAXErrorAPIDisabled
        return AccessibilityError(
            "Accessibility permission is unavailable. Enable Forge's computer-use "
            "helper in System Settings → Privacy & Security → Accessibility, then retry.")
    if code == -25202:
        return AccessibilityError(
            f"The accessibility element is no longer valid ({operation}); run ui_tree/ui_find again.")
    if code == -25204:
        return AccessibilityError(
            f"The application did not answer the accessibility request ({operation}). "
            "Dismiss modal dialogs or let the application finish working, then retry.")
    return AccessibilityError(f"macOS Accessibility {operation} failed (AX error {code}).")


def _get(element, attribute: str, default=None):
    code, value = _native(element, "AXUIElementCopyAttributeValue", attribute, None)
    if code == 0:
        return default if value is None else value
    if code in _OPTIONAL_ATTRIBUTE_ERRORS:
        return default
    raise _error(code, f"reading {attribute}")


def _set(element, attribute: str, value) -> None:
    code = _native(element, "AXUIElementSetAttributeValue", attribute, value)
    if code:
        raise _error(code, f"setting {attribute}")


def _action(element, action: str) -> None:
    code = _native(element, "AXUIElementPerformAction", action)
    if code:
        raise _error(code, f"performing {action}")


_perform = _action


def _settable(element, attribute: str) -> bool:
    code, value = _native(element, "AXUIElementIsAttributeSettable", attribute, None)
    if code in _OPTIONAL_ATTRIBUTE_ERRORS:
        return False
    if code:
        raise _error(code, f"checking {attribute}")
    return bool(value)


def _actions(element) -> list[str]:
    code, values = _native(element, "AXUIElementCopyActionNames", None)
    if code in _OPTIONAL_ATTRIBUTE_ERRORS or code == -25206:  # action unsupported
        return []
    if code:
        raise _error(code, "listing actions")
    return list(values or [])


def _pid(element) -> int:
    code, value = _native(element, "AXUIElementGetPid", None)
    if code:
        raise _error(code, "reading process id")
    return int(value)


def _unpack_geometry(value, kind: int):
    ok, result = _ax().AXValueGetValue(value, kind, None)
    if not ok:
        raise AccessibilityError("The application returned invalid accessibility geometry.")
    return result


def _rect(element) -> list[int]:
    position, size = _get(element, "AXPosition"), _get(element, "AXSize")
    if position is None or size is None:
        return [0, 0, 0, 0]
    ax = _ax()
    point = _unpack_geometry(position, ax.kAXValueCGPointType)
    extent = _unpack_geometry(size, ax.kAXValueCGSizeType)
    x, y = float(point[0]), float(point[1])
    w, h = float(extent[0]), float(extent[1])
    if not all(math.isfinite(v) for v in (x, y, w, h)):
        raise AccessibilityError("The application returned non-finite accessibility geometry.")
    return [round(x), round(y), max(0, round(w)), max(0, round(h))]


def _children(element) -> list:
    return list(_get(element, "AXChildren", []) or [])


def _window_root(window: str | None = "foreground"):
    import mac_platform
    row, element = mac_platform.resolve_ax_window(window or "foreground")
    return str(row["id"]), element


def normalize_type(control_type: str | None) -> str | None:
    if not control_type:
        return None
    value = control_type.strip()
    if not value:
        return None
    if value in _ROLES:
        return _ROLES[value] + "Control"
    if value.lower().endswith("control"):
        value = value[:-7]
    names = set(_ROLES.values())
    normal = next((name for name in names if name.casefold() == value.casefold()),
                  value[:1].upper() + value[1:])
    return normal + "Control"


def _role_name(element) -> str:
    role = str(_get(element, "AXRole", ""))
    subrole = str(_get(element, "AXSubrole", ""))
    if subrole in _ROLES:
        return _ROLES[subrole]
    return _ROLES.get(role, role.removeprefix("AX") or "Custom")


def _name(element) -> str:
    for attr in ("AXTitle", "AXDescription", "AXHelp"):
        value = _get(element, attr)
        if value is not None and str(value).strip():
            return str(value)[:200]
    # Static text is commonly exposed only through AXValue, not AXTitle.
    if _get(element, "AXRole") == "AXStaticText":
        return str(_get(element, "AXValue", ""))[:200]
    return ""


@_bounded
def _describe(element, eid: str, depth: int, with_patterns: bool = True) -> dict:
    role = str(_get(element, "AXRole", ""))
    node = {"eid": eid, "depth": depth, "name": _name(element),
            "type": _role_name(element),
            "rect": _rect(element)}
    aid = _get(element, "AXIdentifier")
    if aid:
        node["aid"] = str(aid)[:120]
    if not _get(element, "AXEnabled", True):
        node["enabled"] = False
    if with_patterns:
        actions = _actions(element)
        patterns = []
        if "AXPress" in actions:
            patterns.append("invoke")
        if _settable(element, "AXValue"):
            patterns.append("value")
        if role in ("AXCheckBox", "AXSwitch", "AXRadioButton"):
            patterns.append("toggle")
            toggle_value = _get(element, "AXValue", False)
            node["toggled"] = toggle_value == 1
            if toggle_value == 2:
                node["toggle_state"] = "mixed"
        if _settable(element, "AXExpanded") or "AXShowMenu" in actions:
            patterns.append("expand")
        if _settable(element, "AXSelected") or role in ("AXRadioButton", "AXTab"):
            patterns.append("select")
        if role in ("AXScrollArea", "AXScrollBar"):
            patterns.append("scroll")
        if role in ("AXSlider", "AXIncrementor"):
            patterns.append("range")
        if patterns:
            node["patterns"] = patterns
        # Never expose password contents even if an app erroneously makes them readable.
        if role != "AXSecureTextField" and _get(element, "AXSubrole") != "AXSecureTextField":
            value = _get(element, "AXValue")
            if isinstance(value, (str, int, float)) and value != "":
                node["value"] = str(value)[:_VALUE_MAX]
    return node


@dataclass
class _Reference:
    element: object
    pid: int
    role: str
    identifier: str
    name: str
    created: float


_CACHE: OrderedDict[str, _Reference] = OrderedDict()


@_bounded
def _remember(eid: str | None, element) -> str:
    pid = _pid(element)
    key = eid or f"macax:{pid}:{uuid.uuid4().hex}"
    # Finish native reads before publishing the reference or evicting entries.
    reference = _Reference(element, pid, str(_get(element, "AXRole", "")),
                           str(_get(element, "AXIdentifier", "")), _name(element), time.monotonic())
    with _CACHE_LOCK:
        while len(_CACHE) >= _CACHE_MAX:
            _CACHE.popitem(last=False)
        _CACHE[key] = reference
    return key


def parse_eid(eid: str) -> tuple[int, str]:
    match = re.fullmatch(r"macax:([1-9][0-9]*):([0-9a-f]{32})", str(eid))
    if not match:
        raise ValueError("Invalid Mac accessibility element id; obtain a fresh id from ui_tree/ui_find.")
    return int(match[1]), match[2]


def _walk(root, window_id: str, max_depth: int, max_nodes: int, visible_only: bool):
    """Bounded breadth-first walk; live references prevent path-rebinding errors."""
    del window_id  # ids are per-element references, not child-index paths
    queue = deque([(root, 0)])
    seen = set()
    deadline = getattr(_BUDGET, "deadline", None) or time.monotonic() + _WALK_SECONDS
    count = 0
    while queue and count < max_nodes:
        _remaining(deadline)
        element, depth = queue.popleft()
        try:
            hash(element)
            identity = element
        except TypeError:
            identity = id(element)
        if identity in seen:
            continue
        seen.add(identity)
        if visible_only and (_get(element, "AXHidden", False) or _get(element, "AXMinimized", False)):
            continue
        count += 1
        eid = _remember(None, element)
        yield element, eid, depth
        if depth < max_depth:
            # Bound queue growth even when an application exposes a huge document.
            for child in _children(element)[:max(0, max_nodes - count - len(queue))]:
                queue.append((child, depth + 1))


@_bounded
def tree(window: str | None = "foreground", max_depth: int = 6, max_nodes: int = 300,
         visible_only: bool = True) -> dict:
    _require_accessibility()
    window_id, root = _window_root(window)
    limit = max(1, min(3000, int(max_nodes)))
    start = time.monotonic()
    nodes = [_describe(element, eid, depth) for element, eid, depth in
             _walk(root, window_id, max(0, min(80, int(max_depth))), limit, visible_only)]
    return {"window": window_id, "count": len(nodes), "elements": nodes,
            "truncated": len(nodes) >= limit or time.monotonic() - start >= _WALK_SECONDS}


def _matches(element, name, ctype, aid) -> bool:
    if ctype and _role_name(element) + "Control" != ctype:
        return False
    if aid and str(_get(element, "AXIdentifier", "")) != aid:
        return False
    return not name or str(name).casefold() in _name(element).casefold()


@_bounded
def find(name: str | None = None, control_type: str | None = None,
         automation_id: str | None = None, window: str | None = "foreground",
         max_results: int = 20, max_depth: int = 25, visible_only: bool = True,
         max_nodes: int = 5000) -> dict:
    if not (name or control_type or automation_id):
        raise ValueError("ui_find needs name, control_type and/or automation_id")
    _require_accessibility()
    window_id, root = _window_root(window)
    hits = []
    ctype = normalize_type(control_type)
    for element, eid, depth in _walk(root, window_id, max(0, min(80, int(max_depth))),
                                     max(1, min(10000, int(max_nodes))), visible_only):
        if _matches(element, name, ctype, automation_id):
            hits.append(_describe(element, eid, depth))
            if len(hits) >= max(1, min(1000, int(max_results))):
                break
    return {"window": window_id, "count": len(hits), "elements": hits}


@_bounded
def focused() -> dict:
    _require_accessibility()
    system = _ax().AXUIElementCreateSystemWide()
    element = _get(system, "AXFocusedUIElement")
    return {"element": _describe(element, _remember(None, element), 0) if element is not None else None}


@_bounded
def element_at(x: float, y: float, coord_space: str = "image") -> dict:
    _require_accessibility()
    import backend_macos as backend
    gx, gy = backend.map_to_desktop(x, y, coord_space, "active")
    system = _ax().AXUIElementCreateSystemWide()
    code, element = _native(system, "AXUIElementCopyElementAtPosition", float(gx), float(gy), None)
    if code == -25212:
        element = None
    elif code:
        raise _error(code, "finding element at point")
    return {"element": _describe(element, _remember(None, element), 0) if element is not None else None,
            "desktop_pos": [gx, gy]}


@_bounded
def _resolve(eid: str | None, name: str | None, control_type: str | None,
             automation_id: str | None, window: str | None):
    _require_accessibility()
    if eid:
        parse_eid(eid)
        with _CACHE_LOCK:
            reference = _CACHE.get(eid)
        if reference is None or time.monotonic() - reference.created > _CACHE_TTL:
            raise AccessibilityError("This element id expired; run ui_tree/ui_find again before acting.")
        element = reference.element
        if (_pid(element) != reference.pid or str(_get(element, "AXRole", "")) != reference.role
                or str(_get(element, "AXIdentifier", "")) != reference.identifier
                or _name(element) != reference.name):
            with _CACHE_LOCK:
                _CACHE.pop(eid, None)
            raise AccessibilityError("The referenced control changed; run ui_tree/ui_find again.")
        return element, eid
    result = find(name=name, control_type=control_type, automation_id=automation_id,
                  window=window, max_results=1)
    if not result["elements"]:
        raise AccessibilityError(
            f"No control matches name={name!r}, type={control_type!r}, aid={automation_id!r} "
            f"in {result['window']}.")
    key = result["elements"][0]["eid"]
    with _CACHE_LOCK:
        return _CACHE[key].element, key


def _center(element) -> tuple[int, int]:
    x, y, w, h = _rect(element)
    if w <= 0 or h <= 0 or _get(element, "AXHidden", False):
        raise AccessibilityError("The control has no visible rectangle; scroll it into view first.")
    return x + w // 2, y + h // 2


def _enabled(element) -> None:
    if not _get(element, "AXEnabled", True):
        raise AccessibilityError("The control is disabled in the application.")


@_bounded
def click(eid=None, name=None, control_type=None, automation_id=None,
          window="foreground", method: str = "auto", button: str = "left",
          double: bool = False) -> dict:
    if method not in ("auto", "invoke", "mouse"):
        raise ValueError("method must be auto, invoke, or mouse")
    element, key = _resolve(eid, name, control_type, automation_id, window)
    _enabled(element)
    desc = _describe(element, key, 0, with_patterns=False)
    if method in ("auto", "invoke") and button == "left" and not double and "AXPress" in _actions(element):
        _action(element, "AXPress")
        return {"clicked": desc, "via": "accessibility"}
    if method == "invoke":
        raise AccessibilityError("The control does not expose an AXPress action; use method='mouse'.")
    import backend_macos as backend
    cx, cy = _center(element)
    backend.click(cx, cy, button=button, double=double, coord_space="desktop")
    return {"clicked": desc, "via": "mouse", "desktop_pos": [cx, cy]}


@_bounded
def _wait_attribute(element, attribute: str, expected, timeout: float = 1.5) -> None:
    deadline = time.monotonic() + timeout
    while True:
        got = _get(element, attribute, _MISSING)
        if got is not _MISSING and got == expected:
            return
        if time.monotonic() >= deadline:
            raise AccessibilityError(
                f"The application did not confirm {attribute} changed to the requested value.")
        time.sleep(0.05)


@_bounded
def set_value(text: str, eid=None, name=None, control_type=None, automation_id=None,
              window="foreground") -> dict:
    element, key = _resolve(eid, name, control_type, automation_id, window)
    _enabled(element)
    if _settable(element, "AXValue"):
        _set(element, "AXValue", str(text))
        _wait_attribute(element, "AXValue", str(text))
        return {"set": _describe(element, key, 0), "via": "accessibility"}
    # A mouse fallback must focus THIS control, never type into an unrelated app.
    import backend_macos as backend
    cx, cy = _center(element)
    backend.click(cx, cy, coord_space="desktop")
    time.sleep(0.1)
    if not _get(element, "AXFocused", False):
        raise AccessibilityError("The requested control did not gain focus; no text was entered.")
    backend.key_press("cmd+a")
    backend.type_text(str(text))
    _wait_attribute(element, "AXValue", str(text))
    return {"set": _describe(element, key, 0, with_patterns=False), "via": "keyboard"}


@_bounded
def toggle(eid=None, name=None, control_type=None, automation_id=None,
           window="foreground") -> dict:
    element, key = _resolve(eid, name, control_type, automation_id, window)
    _enabled(element)
    before = _get(element, "AXValue", _MISSING)
    if before is _MISSING or _get(element, "AXRole") not in ("AXCheckBox", "AXRadioButton", "AXSwitch"):
        raise AccessibilityError("This control does not expose a checkbox or toggle state.")
    if before not in (0, 1, 2):
        raise AccessibilityError("The application returned an invalid toggle state.")
    wanted = 0 if before == 1 else 1
    if "AXPress" in _actions(element):
        _action(element, "AXPress")
    elif _settable(element, "AXValue"):
        _set(element, "AXValue", wanted)
    else:
        raise AccessibilityError("This control cannot be toggled through Accessibility.")
    deadline = time.monotonic() + 1.5
    while True:
        after = _get(element, "AXValue", _MISSING)
        if after in (0, 1, 2) and after != before:
            break
        if time.monotonic() >= deadline:
            raise AccessibilityError("The application did not confirm the toggle state changed.")
        time.sleep(0.05)
    return {"toggled": _describe(element, key, 0)}


@_bounded
def expand(expand_: bool = True, eid=None, name=None, control_type=None,
           automation_id=None, window="foreground") -> dict:
    element, key = _resolve(eid, name, control_type, automation_id, window)
    _enabled(element)
    if _settable(element, "AXExpanded"):
        _set(element, "AXExpanded", bool(expand_))
        _wait_attribute(element, "AXExpanded", bool(expand_))
    elif "AXShowMenu" in _actions(element) and expand_:
        _action(element, "AXShowMenu")
        # Popup menus frequently expose no AXExpanded attribute. AXShowMenu's
        # successful OS result is the action acknowledgement in that case.
    elif not expand_ and _get(element, "AXRole") in ("AXMenu", "AXMenuItem", "AXPopUpButton", "AXComboBox"):
        # Escape is directed to the application owning this popup, not whatever
        # app happened to be focused when the tool call arrived.
        import mac_platform
        import backend_macos as backend
        if window and window != "foreground":
            mac_platform.activate(window)
        active = focused().get("element")
        if active is None or parse_eid(active["eid"])[0] != _pid(element):
            raise AccessibilityError("The popup's application is not focused; no Escape key was sent.")
        backend.key_press("escape")
    else:
        raise AccessibilityError("This control does not expose an expand/collapse action.")
    return {"expanded" if expand_ else "collapsed": _describe(element, key, 0, with_patterns=False)}


@_bounded
def select(eid=None, name=None, control_type=None, automation_id=None,
           window="foreground") -> dict:
    element, key = _resolve(eid, name, control_type, automation_id, window)
    _enabled(element)
    if _settable(element, "AXSelected"):
        _set(element, "AXSelected", True)
        _wait_attribute(element, "AXSelected", True)
    elif _get(element, "AXRole") in ("AXRadioButton", "AXTab") and "AXPress" in _actions(element):
        _action(element, "AXPress")
        attribute = "AXSelected" if _get(element, "AXSelected", _MISSING) is not _MISSING else "AXValue"
        _wait_attribute(element, attribute, True)
    else:
        raise AccessibilityError("This control does not expose a selection action.")
    return {"selected": _describe(element, key, 0, with_patterns=False)}
