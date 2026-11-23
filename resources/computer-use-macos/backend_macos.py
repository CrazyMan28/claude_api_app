"""macOS desktop primitives. Coordinates are Quartz desktop *points*, never pixels.

All Apple frameworks are imported lazily so geometry and input-lifecycle tests run
on every CI platform. Captures normalize each display's backing scale before they
are composed; image-space input is mapped through the exact saved capture transform.
"""
from __future__ import annotations

import atexit
import importlib
import io
import math
import os
import platform
import random
import sys
import threading
import time
from dataclasses import dataclass, field


def __getattr__(name):
    if name == "_screen":
        return importlib.import_module("computer_use_mcp.screen")
    raise AttributeError(name)


def _framework(name):
    if sys.platform != "darwin":
        raise RuntimeError("The macOS desktop backend requires macOS.")
    return importlib.import_module(name)


def _quartz():
    return _framework("Quartz")


def _input_permission():
    from mac_permissions import require_accessibility
    require_accessibility()


def _capture_permission():
    from mac_permissions import require_screen
    require_screen()


def _config():
    from computer_use_mcp.config import load_config
    return load_config()


@dataclass
class Output:
    name: str
    x: int
    y: int
    w: int
    h: int
    scale: float = 1.0
    display_id: int = 0

    def contains(self, x, y):
        return self.x <= x < self.x + self.w and self.y <= y < self.y + self.h

    def as_dict(self):
        return {"name": self.name, "x": self.x, "y": self.y, "w": self.w,
                "h": self.h, "scale": self.scale, "display_id": self.display_id}


@dataclass
class SessionInfo:
    kind: str = "macos"
    session_id: str = "macos"
    active: bool = True
    outputs: list[Output] = field(default_factory=list)
    outputs_unavailable_reason: str | None = None

    @property
    def bbox(self):
        if not self.outputs:
            return None
        x = min(o.x for o in self.outputs)
        y = min(o.y for o in self.outputs)
        return {"x": x, "y": y,
                "w": max(o.x + o.w for o in self.outputs) - x,
                "h": max(o.y + o.h for o in self.outputs) - y}

    def as_dict(self):
        return {"kind": self.kind, "session_id": self.session_id,
                "active": self.active, "outputs": [o.as_dict() for o in self.outputs],
                "bbox": self.bbox, "outputs_unavailable_reason": self.outputs_unavailable_reason,
                "coordinate_unit": "point"}

    def env(self):
        return dict(os.environ)


def _enumerate_monitors():
    q = _quartz()
    err, displays, _count = q.CGGetActiveDisplayList(32, None, None)
    if err:
        raise RuntimeError(f"Display enumeration failed (Quartz {err}).")
    outputs = []
    for display in displays:
        bounds = q.CGDisplayBounds(display)
        w, h = int(bounds.size.width), int(bounds.size.height)
        if not w or not h or q.CGDisplayMirrorsDisplay(display):
            continue
        mode = q.CGDisplayCopyDisplayMode(display)
        pixels = q.CGDisplayModeGetPixelWidth(mode) if mode else q.CGDisplayPixelsWide(display)
        outputs.append(Output(f"DISPLAY{display}", round(bounds.origin.x), round(bounds.origin.y),
                              w, h, pixels / w, int(display)))
    return outputs


def detect(refresh=False):
    # Enumeration is cheap; do not cache a stale layout after hot-plug/sleep.
    info = SessionInfo()
    try:
        info.outputs = _enumerate_monitors()
        if not info.outputs:
            info.outputs_unavailable_reason = "No active displays. Unlock the Mac and connect a display."
    except Exception as exc:
        info.outputs_unavailable_reason = str(exc)
    return {"active": info, "sessions": [info]}


def in_sandbox():
    # Set only by a launcher running INSIDE an OS-isolated desktop/VM. A Space is
    # not an isolation boundary and must never enable desktop_reset on the host.
    return os.environ.get("FORGE_CU_ISOLATED") == "1"


def get_session(which="active"):
    if which == "agent" and not in_sandbox():
        raise RuntimeError("This engine controls your real Mac desktop. An isolated 'agent' session "
                           "must run inside an isolated OS session; use which='active' for this Mac.")
    if which not in ("active", "macos", "all", "agent"):
        raise ValueError(f"Unknown Mac session {which!r}; use 'active' or 'macos'.")
    return detect()["active"]


def compositor_hint():
    return "macos"


def layout_signature(outputs):
    return tuple((o.name, o.x, o.y, o.w, o.h, o.scale) for o in outputs)


def map_to_desktop(x, y, coord_space="image", which="active"):
    from computer_use_mcp import screen
    if not math.isfinite(float(x)) or not math.isfinite(float(y)):
        raise ValueError("Coordinates must be finite numbers.")
    target = get_session(which)
    if coord_space == "image":
        with screen._LOCK:
            shot = screen.LAST_SHOT
        if shot and shot.get("display_layout") != layout_signature(target.outputs):
            raise RuntimeError("Display layout changed. Take a new screenshot before using image coordinates.")
        if shot and not (0 <= x < shot["image_w"] and 0 <= y < shot["image_h"]):
            raise ValueError("Point is outside the last screenshot.")
    return screen.map_to_desktop(x, y, coord_space, which)


_INPUT_LOCK = threading.RLock()
_HELD: dict[tuple[str, object], float] = {}
_HOLD_MAX_S = 15.0
_WATCHDOG: threading.Timer | None = None
_CANCEL_CHECK = lambda: None


def set_cancel_check(check):
    """Install the server's per-request cancellation check (thread-local context)."""
    global _CANCEL_CHECK
    _CANCEL_CHECK = check


def _check_cancel():
    _CANCEL_CHECK()


def _sleep(seconds):
    end = time.monotonic() + max(0, seconds)
    while time.monotonic() < end:
        _check_cancel()
        time.sleep(min(0.05, max(0, end - time.monotonic())))


_KEYS = {"a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7,
         "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
         "y": 16, "t": 17, "u": 32, "i": 34, "o": 31, "p": 35}
_KEYS.update(dict(zip("123465=97-80]o[uip", [18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 33, 32, 34, 35])))
_KEYS.update({"l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
              "/": 44, "n": 45, "m": 46, ".": 47, "`": 50, "return": 36, "enter": 36,
              "tab": 48, "space": 49, "backspace": 51, "delete": 117, "forwarddelete": 117,
              "escape": 53, "esc": 53, "cmd": 55, "command": 55, "meta": 55, "super": 55,
              "win": 55, "shift": 56, "capslock": 57, "alt": 58, "option": 58,
              "ctrl": 59, "control": 59, "fn": 63, "left": 123, "right": 124,
              "down": 125, "up": 126, "home": 115, "end": 119, "pageup": 116,
              "pagedown": 121, "plus": 24, "minus": 27})
_KEYS.update({"equal": 24, "leftbrace": 33, "rightbrace": 30, "semicolon": 41,
              "apostrophe": 39, "grave": 50, "backslash": 42, "comma": 43,
              "dot": 47, "period": 47, "slash": 44, "del": 117, "pgup": 116,
              "pgdn": 121, "rightctrl": 62, "rightshift": 60, "rightalt": 61,
              "altgr": 61, "rightmeta": 54, "rightcmd": 54, "kp0": 82,
              "kp1": 83, "kp2": 84, "kp3": 85, "kp4": 86, "kp5": 87,
              "kp6": 88, "kp7": 89, "kp8": 91, "kp9": 92, "kpenter": 76,
              "kpplus": 69, "kpminus": 78, "kpasterisk": 67, "kpslash": 75,
              "kpdot": 65, "kpequal": 81, "clear": 71})
_KEYS.update(dict(zip((f"f{i}" for i in range(1, 21)), [122, 120, 99, 118, 96, 97, 98, 100, 101, 109,
                                                           103, 111, 105, 107, 113, 106, 64, 79, 80, 90])))
_MOD_FLAGS = {55: 1 << 20, 54: 1 << 20, 56: 1 << 17, 60: 1 << 17, 57: 1 << 16,
              58: 1 << 19, 61: 1 << 19, 59: 1 << 18, 62: 1 << 18, 63: 1 << 23}
_BUTTONS = {"left": 0, "right": 1, "middle": 2, "back": 3, "forward": 4}


def _keys(combo):
    names = [x.strip().lower() for x in combo.split("+") if x.strip()]
    if not names:
        raise ValueError("Empty key combination.")
    try:
        return list(dict.fromkeys(_KEYS[x] for x in names))
    except KeyError as exc:
        raise ValueError(f"Unknown key {exc.args[0]!r}; use Command/Option/Control/Shift or a named key.") from exc


def _flags():
    flags = 0
    for key, flag in _MOD_FLAGS.items():
        if ("key", key) in _HELD:
            flags |= flag
    return flags


def _source():
    q = _quartz()
    return q.CGEventSourceCreate(q.kCGEventSourceStateHIDSystemState)


def _post_key(key, down):
    q = _quartz()
    event = q.CGEventCreateKeyboardEvent(_source(), key, down)
    q.CGEventSetFlags(event, _flags())
    q.CGEventPost(q.kCGHIDEventTap, event)


def _cursor_pos():
    q = _quartz()
    p = q.CGEventGetLocation(q.CGEventCreate(None))
    return round(p.x), round(p.y)


def _mouse_event(button, down, count=1):
    if button not in _BUTTONS:
        raise ValueError(f"Unknown mouse button {button!r}.")
    q = _quartz()
    kind = {"left": (q.kCGEventLeftMouseDown, q.kCGEventLeftMouseUp),
            "right": (q.kCGEventRightMouseDown, q.kCGEventRightMouseUp)}.get(
                button, (q.kCGEventOtherMouseDown, q.kCGEventOtherMouseUp))[0 if down else 1]
    event = q.CGEventCreateMouseEvent(_source(), kind, _cursor_pos(), _BUTTONS[button])
    q.CGEventSetFlags(event, _flags())
    q.CGEventSetIntegerValueField(event, q.kCGMouseEventClickState, count)
    q.CGEventPost(q.kCGHIDEventTap, event)


def _move_abs(x, y):
    q = _quartz()
    held = next((b for b in _BUTTONS if ("button", b) in _HELD), None)
    kind = {"left": q.kCGEventLeftMouseDragged, "right": q.kCGEventRightMouseDragged}.get(
        held, q.kCGEventOtherMouseDragged if held else q.kCGEventMouseMoved)
    event = q.CGEventCreateMouseEvent(_source(), kind, (x, y), _BUTTONS.get(held, 0))
    q.CGEventSetFlags(event, _flags())
    q.CGEventPost(q.kCGHIDEventTap, event)


def _release(key, click_count=1):
    since = _HELD.pop(key, None)
    try:
        if key[0] == "key":
            _post_key(key[1], False)
        else:
            _mouse_event(key[1], False, click_count)
    except Exception:
        if since is not None:
            _HELD[key] = since
            _arm_watchdog()
        raise


def _watchdog_sweep(now=None):
    now = time.monotonic() if now is None else now
    released = []
    with _INPUT_LOCK:
        for key, since in list(_HELD.items())[::-1]:
            if now - since >= _HOLD_MAX_S:
                try:
                    _release(key)
                    released.append(str(key))
                except Exception:
                    # Keep the entry for the next recovery attempt.
                    _HELD[key] = since
    return released


def _watchdog_fire():
    global _WATCHDOG
    with _INPUT_LOCK:
        _WATCHDOG = None
        _watchdog_sweep()
        if _HELD:
            _arm_watchdog()


def _arm_watchdog():
    global _WATCHDOG
    if _WATCHDOG is None:
        _WATCHDOG = threading.Timer(1, _watchdog_fire)
        _WATCHDOG.daemon = True
        _WATCHDOG.start()


def release_all():
    global _WATCHDOG
    errors = []
    with _INPUT_LOCK:
        count = len(_HELD)
        for key in list(_HELD)[::-1]:
            try:
                _release(key)
            except Exception as exc:
                errors.append(str(exc))
        if _WATCHDOG:
            _WATCHDOG.cancel()
            _WATCHDOG = None
        if _HELD:
            _arm_watchdog()
    return {"released": count - len(_HELD), "errors": errors}


atexit.register(release_all)


def move(x, y, coord_space="image", which="active"):
    _check_cancel()
    _input_permission()
    pos = map_to_desktop(x, y, coord_space, which)
    with _INPUT_LOCK:
        _move_abs(*pos)
    return pos


def mouse_down(x=None, y=None, button="left", coord_space="image", which="active"):
    _input_permission()
    with _INPUT_LOCK:
        pos = move(x, y, coord_space, which) if x is not None and y is not None else _cursor_pos()
        _mouse_event(button, True)
        _HELD[("button", button)] = time.monotonic()
        _arm_watchdog()
    return {"down": button, "desktop_pos": list(pos), "auto_release_after_s": _HOLD_MAX_S}


def mouse_up(x=None, y=None, button="left", coord_space="image", which="active"):
    with _INPUT_LOCK:
        pos = move(x, y, coord_space, which) if x is not None and y is not None else _cursor_pos()
        _release(("button", button))
    return {"up": button, "desktop_pos": list(pos)}


def key_down(combo):
    _input_permission()
    with _INPUT_LOCK:
        try:
            for key in _keys(combo):
                _HELD[("key", key)] = time.monotonic()
                _post_key(key, True)
        finally:
            if _HELD:
                _arm_watchdog()
    return {"down": combo, "auto_release_after_s": _HOLD_MAX_S}


def key_up(combo):
    with _INPUT_LOCK:
        for key in reversed(_keys(combo)):
            _release(("key", key))
    return {"up": combo}


def key_press(combo, repeat=1):
    _input_permission()
    keys = _keys(combo)
    repeat = max(1, min(1000, int(repeat)))
    with _INPUT_LOCK:
        for _ in range(repeat):
            _check_cancel()
            fresh = [key for key in keys if ("key", key) not in _HELD]
            try:
                for key in fresh:
                    _HELD[("key", key)] = time.monotonic()
                    _post_key(key, True)
                _sleep(0.02)
            finally:
                for key in reversed(fresh):
                    _release(("key", key))
    return {"pressed": combo, "repeat": repeat}


def click_ex(x=None, y=None, button="left", clicks=1, modifiers="", hold_ms=0,
             coord_space="image", which="active"):
    _input_permission()
    clicks, hold_ms = max(1, min(3, int(clicks))), max(0, min(10000, int(hold_ms)))
    with _INPUT_LOCK:
        pos = move(x, y, coord_space, which) if x is not None and y is not None else _cursor_pos()
        mods = [k for k in _keys(modifiers) if ("key", k) not in _HELD] if modifiers else []
        try:
            for key in mods:
                _HELD[("key", key)] = time.monotonic()
                _post_key(key, True)
            for n in range(1, clicks + 1):
                _check_cancel()
                _mouse_event(button, True, n)
                _HELD[("button", button)] = time.monotonic()
                try:
                    _sleep(hold_ms / 1000 or 0.04)
                finally:
                    _release(("button", button), click_count=n)
                if n < clicks:
                    _sleep(0.08)
        finally:
            for key in reversed(mods):
                _release(("key", key))
    return {"clicked": button, "clicks": clicks, "modifiers": modifiers or None,
            "hold_ms": hold_ms, "desktop_pos": list(pos)}


def click(x=None, y=None, button="left", double=False, coord_space="image", which="active"):
    result = click_ex(x, y, button, 2 if double else 1, coord_space=coord_space, which=which)
    return {**result, "double": double}


def smooth_path(g1, g2, steps, jitter=2, rng=None):
    steps = max(1, int(steps))
    rng = rng or random
    out = []
    for i in range(1, steps + 1):
        t = i / steps
        x, y = round(g1[0] + (g2[0] - g1[0]) * t), round(g1[1] + (g2[1] - g1[1]) * t)
        if i < steps and jitter:
            x += rng.randint(-max(0, int(jitter)), max(0, int(jitter)))
            y += rng.randint(-max(0, int(jitter)), max(0, int(jitter)))
        out.append((x, y))
    return out


def drag_smooth(from_x, from_y, to_x, to_y, steps=12, step_delay_ms=30, button="left",
                coord_space="desktop", which="active", jitter=2):
    _input_permission()
    g1 = map_to_desktop(from_x, from_y, coord_space, which)
    g2 = map_to_desktop(to_x, to_y, coord_space, which)
    steps = max(1, min(200, int(steps)))
    delay = min(max(0, int(step_delay_ms)) / 1000, 10 / steps)
    with _INPUT_LOCK:
        mouse_down(*g1, button, "desktop", which)
        try:
            _sleep(0.08)
            for pos in smooth_path(g1, g2, steps, jitter):
                _check_cancel()
                _move_abs(*pos)
                _sleep(delay)
            _sleep(0.05)
        finally:
            mouse_up(button=button)
    return {"dragged": True, "from": list(g1), "to": list(g2), "button": button,
            "steps": steps, "step_delay_ms": round(delay * 1000)}


def drag(x1, y1, x2, y2, button="left", coord_space="image", steps=14, which="active"):
    return drag_smooth(x1, y1, x2, y2, steps, 20, button, coord_space, which, 0)


def hover(x, y, dwell_ms=600, coord_space="image", which="active"):
    _input_permission()
    target = map_to_desktop(x, y, coord_space, which)
    with _INPUT_LOCK:
        for p in smooth_path(_cursor_pos(), target, 8, 0):
            _check_cancel()
            _move_abs(*p)
            _sleep(0.012)
    _sleep(max(0, min(10000, int(dwell_ms))) / 1000)
    return {"hovered": list(target), "dwell_ms": int(dwell_ms)}


def scroll_smooth(amount=1, direction="down", x=None, y=None, delta_per_step=40,
                  coord_space="image", which="active"):
    _input_permission()
    if direction not in ("up", "down", "left", "right") or not math.isfinite(float(amount)):
        raise ValueError("Use a finite scroll amount and up/down/left/right direction.")
    q = _quartz()
    total, step = min(12000, max(1, round(abs(amount) * 120))), max(1, min(120, int(delta_per_step)))
    step = max(step, math.ceil(total / 400))  # at most ~5 seconds of scrolling
    sign = 1 if direction in ("up", "left") else -1
    if direction in ("up", "down") and _config().get("scroll_invert"):
        sign *= -1
    with _INPUT_LOCK:
        pos = move(x, y, coord_space, which) if x is not None and y is not None else _cursor_pos()
        for n in range(0, total, step):
            _check_cancel()
            d = min(step, total - n) * sign
            event = q.CGEventCreateScrollWheelEvent(_source(), q.kCGScrollEventUnitPixel, 2,
                                                  d if direction in ("up", "down") else 0,
                                                  d if direction in ("left", "right") else 0)
            q.CGEventSetFlags(event, _flags())
            q.CGEventPost(q.kCGHIDEventTap, event)
            _sleep(0.012)
    return {"scrolled": direction, "wheel_delta": total, "notches": total / 120,
            "desktop_pos": list(pos)}


def scroll(amount=3, direction="down", x=None, y=None, coord_space="image", which="active"):
    return scroll_smooth(amount, direction, x, y, 120, coord_space, which)


def type_text(text, method="auto"):
    if method not in ("auto", "type", "paste"):
        raise ValueError("method must be auto/type/paste")
    _input_permission()
    if method == "paste":
        import mac_platform
        saved = mac_platform.clipboard_snapshot()
        try:
            mac_platform.clipboard_copy(text)
            key_press("cmd+v")
            _sleep(0.5)
        finally:
            mac_platform.clipboard_restore(saved)
        return {"typed_chars": len(text), "method": "paste"}
    q = _quartz()
    with _INPUT_LOCK:
        for char in text.replace("\r\n", "\n").replace("\r", "\n"):
            _check_cancel()
            if char in ("\n", "\t"):
                key_press("return" if char == "\n" else "tab")
                continue
            for down in (True, False):
                event = q.CGEventCreateKeyboardEvent(_source(), 0, down)
                q.CGEventKeyboardSetUnicodeString(event, len(char.encode("utf-16-le")) // 2, char)
                q.CGEventSetFlags(event, 0)
                q.CGEventPost(q.kCGHIDEventTap, event)
    return {"typed_chars": len(text), "method": "unicode"}


def type_text_paced(text, delay_ms=12):
    delay_ms = max(0, min(1000, int(delay_ms)))
    for char in text.replace("\r\n", "\n"):
        _check_cancel()
        type_text(char)
        _sleep(delay_ms / 1000)
    return {"typed_chars": len(text), "method": "unicode-paced", "delay_ms": delay_ms}


def mouse_position():
    return {"desktop_pos": list(_cursor_pos()), "coordinate_unit": "point"}


def _cg_to_image(cgimage):
    from PIL import Image
    appkit = _framework("AppKit")
    rep = appkit.NSBitmapImageRep.alloc().initWithCGImage_(cgimage)
    data = rep.representationUsingType_properties_(appkit.NSBitmapImageFileTypePNG, {})
    if data is None:
        raise RuntimeError("macOS returned an empty capture image.")
    return Image.open(io.BytesIO(bytes(data))).convert("RGB")


def _await_callback(start, timeout=12):
    ready, result = threading.Event(), []
    def complete(value, error):
        result.extend((value, error))
        ready.set()
    start(complete)
    deadline = time.monotonic() + timeout
    while not ready.wait(0.05):
        _check_cancel()
        if time.monotonic() >= deadline:
            raise TimeoutError("ScreenCaptureKit did not answer. Check Screen Recording permission and unlock the Mac.")
    if result[1] is not None or result[0] is None:
        raise RuntimeError(f"Screen capture failed: {result[1] or 'empty capture'}")
    return result[0]


def _capture_display(output):
    q = _quartz()
    major = int(platform.mac_ver()[0].split(".")[0])
    if major >= 14:
        sc = _framework("ScreenCaptureKit")
        content = _await_callback(lambda done: sc.SCShareableContent.getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler_(False, True, done))
        display = next((d for d in content.displays() if int(d.displayID()) == output.display_id), None)
        if display is None:
            raise RuntimeError("Display was disconnected. Refresh the screenshot.")
        content_filter = sc.SCContentFilter.alloc().initWithDisplay_excludingWindows_(display, [])
        cfg = sc.SCStreamConfiguration.alloc().init()
        cfg.setWidth_(round(output.w * output.scale))
        cfg.setHeight_(round(output.h * output.scale))
        cfg.setShowsCursor_(False)
        cg = _await_callback(lambda done: sc.SCScreenshotManager.captureImageWithFilter_configuration_completionHandler_(content_filter, cfg, done))
    else:
        # Ventura's SCScreenshotManager is unavailable. Quartz is supported there.
        cg = q.CGWindowListCreateImage(q.CGRectMake(output.x, output.y, output.w, output.h),
                                     q.kCGWindowListOptionOnScreenOnly, q.kCGNullWindowID,
                                     q.kCGWindowImageDefault | q.kCGWindowImageBestResolution)
    if cg is None:
        raise RuntimeError("Screen capture returned no image. Grant Screen Recording access and restart the engine.")
    return _cg_to_image(cg)


def compose_capture(outputs, rect, capture, scale=1.0):
    """Normalize differing display backing scales into one affine image plane."""
    from PIL import Image
    if rect.w <= 0 or rect.h <= 0 or not math.isfinite(scale) or scale <= 0:
        raise ValueError("Capture dimensions and scale must be positive.")
    width, height = max(1, round(rect.w * scale)), max(1, round(rect.h * scale))
    if width * height > 80_000_000:
        raise ValueError("Capture is too large; select a monitor/region or set max_width.")
    canvas = Image.new("RGB", (width, height), "black")
    any_display = False
    for out in outputs:
        _check_cancel()
        x, y = max(rect.x, out.x), max(rect.y, out.y)
        right, bottom = min(rect.x + rect.w, out.x + out.w), min(rect.y + rect.h, out.y + out.h)
        if x >= right or y >= bottom:
            continue
        any_display = True
        image = capture(out)
        sx, sy = image.width / out.w, image.height / out.h
        crop = image.crop((round((x - out.x) * sx), round((y - out.y) * sy),
                           round((right - out.x) * sx), round((bottom - out.y) * sy)))
        left_px, top_px = round((x - rect.x) * scale), round((y - rect.y) * scale)
        right_px, bottom_px = round((right - rect.x) * scale), round((bottom - rect.y) * scale)
        crop = crop.resize((max(1, right_px - left_px), max(1, bottom_px - top_px)), Image.Resampling.LANCZOS)
        canvas.paste(crop, (left_px, top_px))
    if not any_display:
        raise ValueError("Capture region is outside every connected display.")
    return canvas


def _grab_region(rect):
    """Return a PIL image at exactly 1 pixel per logical desktop point (OCR contract)."""
    _capture_permission()
    return compose_capture(get_session().outputs, rect, _capture_display)


def take_screenshot(output=None, region=None, max_width=None, include_cursor=False, which="active"):
    from computer_use_mcp import screen
    from PIL import ImageDraw
    _capture_permission()
    info = get_session(which)
    if not info.outputs:
        raise RuntimeError(info.outputs_unavailable_reason or "No connected display.")
    if output:
        selected = next((o for o in info.outputs if o.name.lower() == output.lower()), None)
        if selected is None:
            raise ValueError(f"Unknown monitor {output!r}. Use session_info to list displays.")
        area = selected.as_dict()
    else:
        area = region or info.bbox
    rect = screen.Rect(area["x"], area["y"], area["w"], area["h"])
    if rect.w <= 0 or rect.h <= 0:
        raise ValueError("Capture width and height must be positive.")
    if max_width is None:
        max_width = int(_config().get("max_image_width", 1536))
    if max_width is not None and max_width < 0:
        raise ValueError("max_width must be non-negative.")
    scale = max(o.scale for o in info.outputs)
    if max_width:
        scale = min(scale, max_width / rect.w)
    # Actual image width is integral: keep the image-to-point ratio exact.
    scale = max(1, round(rect.w * scale)) / rect.w
    image = compose_capture(info.outputs, rect, _capture_display, scale)
    cursor = _cursor_pos()
    if include_cursor and cursor:
        x, y = (cursor[0] - rect.x) * scale, (cursor[1] - rect.y) * scale
        draw = ImageDraw.Draw(image)
        draw.ellipse((x - 7, y - 7, x + 7, y + 7), outline="red", width=2)
        draw.line((x - 10, y, x + 10, y), fill="white", width=1)
        draw.line((x, y - 10, x, y + 10), fill="white", width=1)
    with screen._LOCK:
        screen.LAST_SHOT = {"origin": (rect.x, rect.y), "scale": scale,
                            "session_kind": info.kind, "output": output,
                            "image_w": image.width, "image_h": image.height,
                            "taken_at": time.time(), "display_layout": layout_signature(info.outputs)}
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue(), {"coord_space": "image", "coordinate_unit": "point",
                           "captured_rect": rect.as_dict(), "image_size": {"w": image.width, "h": image.height},
                           "scale": scale, "session": info.kind, "output": output,
                           "outputs": [o.as_dict() for o in info.outputs], "include_cursor": include_cursor,
                           "cursor_desktop_pos": list(cursor),
                           "note": "Image coordinates map to Quartz desktop points using origin + image/scale. "
                                   "Retina backing pixels are normalized across displays."}


def grab_jpeg_frame(which="agent", *, width=None, quality=70, include_cursor=False):
    from computer_use_mcp import screen
    from PIL import Image
    # Background video must not replace the screenshot used by an agent's click.
    with screen._LOCK:
        saved = screen.LAST_SHOT
    try:
        png, _ = take_screenshot(max_width=width or 1280, include_cursor=include_cursor, which=which)
    finally:
        with screen._LOCK:
            screen.LAST_SHOT = saved
    out = io.BytesIO()
    Image.open(io.BytesIO(png)).convert("RGB").save(out, format="JPEG", quality=max(1, min(95, int(quality))))
    return out.getvalue()
