"""Offline macOS Vision OCR with Forge's existing OCR tool contracts.

Vision reports normalized rectangles from a bottom-left origin. The conversion
here returns top-left global *desktop points*, accounting for capture upscaling
and Retina before another tool uses a result to click. No network OCR service,
model download, or external executable is required.
"""

from __future__ import annotations

import importlib
import io
import math
import re
import sys

_MAX_DIM = 4096


def _vision():
    if sys.platform != "darwin":
        raise RuntimeError("The macOS OCR backend requires macOS.")
    return importlib.import_module("Vision")


def normalized_box(box, width: int, height: int) -> tuple[float, float, float, float]:
    """Vision's normalized bottom-left CGRect -> top-left image pixels."""
    try:
        x, y, w, h = box.origin.x, box.origin.y, box.size.width, box.size.height
    except AttributeError:
        (x, y), (w, h) = box
    values = [float(value) for value in (x, y, w, h)]
    if not all(math.isfinite(value) for value in values) or width <= 0 or height <= 0:
        raise ValueError("Invalid Vision bounding box or image dimensions.")
    x, y, w, h = values
    left, right = max(0.0, x), min(1.0, x + max(0.0, w))
    top, bottom = max(0.0, 1.0 - y - max(0.0, h)), min(1.0, 1.0 - y)
    return (left * width, top * height, max(0.0, right - left) * width,
            max(0.0, bottom - top) * height)


def utf16_range(text: str, start: int, end: int) -> tuple[int, int]:
    """Python character offsets -> NSRange's UTF-16 offsets (including emoji)."""
    if not 0 <= start <= end <= len(text):
        raise ValueError("Invalid text range.")
    location = len(text[:start].encode("utf-16-le")) // 2
    return location, len(text[start:end].encode("utf-16-le")) // 2


def _recognize(png: bytes, lang: str | None):
    import backend_macos
    backend_macos._check_cancel()
    vision = _vision()
    foundation = importlib.import_module("Foundation")
    from PIL import Image
    with Image.open(io.BytesIO(png)) as image:
        width, height = image.size
    # An explicit autorelease pool bounds transient Vision/NSString allocations
    # when MCP executes this method on a long-lived worker thread.
    import objc
    with objc.autorelease_pool():
        request = vision.VNRecognizeTextRequest.alloc().init()
        request.setRecognitionLevel_(vision.VNRequestTextRecognitionLevelAccurate)
        request.setUsesLanguageCorrection_(True)
        if lang:
            requested = lang.strip().replace("_", "-")
            supported, error = request.supportedRecognitionLanguagesAndReturnError_(None)
            if error is not None:
                raise RuntimeError(f"Vision could not enumerate OCR languages: {error}")
            supported = [str(value) for value in supported or []]
            chosen = next((value for value in supported if value.casefold() == requested.casefold()), None)
            if chosen is None and "-" not in requested:
                chosen = next((value for value in supported
                               if value.split("-")[0].casefold() == requested.casefold()), None)
            if chosen is None:
                raise ValueError(f"OCR language {lang!r} is not available in Vision. Supported: {', '.join(supported)}")
            request.setRecognitionLanguages_([chosen])
        elif hasattr(request, "setAutomaticallyDetectsLanguage_"):
            request.setAutomaticallyDetectsLanguage_(True)
        data = foundation.NSData.dataWithBytes_length_(png, len(png))
        handler = vision.VNImageRequestHandler.alloc().initWithData_options_(data, {})
        ok, error = handler.performRequests_error_([request], None)
        backend_macos._check_cancel()
        if not ok:
            raise RuntimeError(f"Vision OCR failed: {error or 'request rejected'}")
        raw = []
        for observation in request.results() or []:
            candidates = observation.topCandidates_(1)
            if not candidates:
                continue
            candidate = candidates[0]
            text = str(candidate.string())
            words = []
            for match in re.finditer(r"\S+", text):
                location, length = utf16_range(text, match.start(), match.end())
                rectangle, error = candidate.boundingBoxForRange_error_(
                    foundation.NSMakeRange(location, length), None)
                if rectangle is not None and error is None:
                    x, y, w, h = normalized_box(rectangle.boundingBox(), width, height)
                    if w > 0 and h > 0:
                        words.append((match.group(), x, y, w, h))
            if not words and text.strip():
                # Vision occasionally cannot subdivide a line (e.g. ligatures).
                # Keep its real line rectangle rather than invent word boxes.
                words = [(text, *normalized_box(observation.boundingBox(), width, height))]
            if words:
                raw.append((text, words))
        raw.sort(key=lambda line: (min(word[2] for word in line[1]), min(word[1] for word in line[1])))
        return raw


def map_box(x: float, y: float, w: float, h: float, origin: tuple[int, int],
            scale: float) -> list[int]:
    """OCR pixels on the scaled capture -> global desktop points."""
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError("OCR capture scale must be positive and finite.")
    return [round(origin[0] + x / scale), round(origin[1] + y / scale),
            max(1, round(w / scale)), max(1, round(h / scale))]


def union(boxes: list[list[int]]) -> list[int]:
    if not boxes:
        raise ValueError("Cannot combine an empty set of OCR boxes.")
    x, y = min(box[0] for box in boxes), min(box[1] for box in boxes)
    right = max(box[0] + box[2] for box in boxes)
    bottom = max(box[1] + box[3] for box in boxes)
    return [x, y, right - x, bottom - y]


def build_lines(raw, origin: tuple[int, int], scale: float) -> list[dict]:
    result = []
    for text, words in raw:
        mapped = [{"text": word, "rect": map_box(x, y, w, h, origin, scale)}
                  for word, x, y, w, h in words]
        if mapped:
            result.append({"text": text, "rect": union([word["rect"] for word in mapped]), "words": mapped})
    return result


def _norm(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip().casefold()


def find_phrase(lines: list[dict], text: str, exact: bool = False) -> list[dict]:
    """Find minimal matching word runs, preserving the Windows result contract."""
    target = _norm(text)
    if not target:
        raise ValueError("text is empty")
    span = len(target.split(" ")) + 2
    hits = []
    for number, line in enumerate(lines):
        words = line["words"]
        def joined(start, end):
            return _norm(" ".join(word["text"] for word in words[start:end]))
        for start in range(len(words)):
            for end in range(start + 1, min(len(words), start + span) + 1):
                value = joined(start, end)
                matches = value == target if exact else (
                    target in value and not (end - start > 1 and target in joined(start + 1, end)))
                if matches:
                    rectangle = union([word["rect"] for word in words[start:end]])
                    hits.append({"text": " ".join(word["text"] for word in words[start:end]),
                                 "line": number, "rect": rectangle,
                                 "center": [rectangle[0] + rectangle[2] // 2,
                                            rectangle[1] + rectangle[3] // 2]})
                    break
                if not exact and target in value:
                    break
    return hits


def window_rect(window: str) -> dict:
    import mac_platform
    row = mac_platform.resolve_window(window)
    return {name: int(row[name]) for name in ("x", "y", "w", "h")}


def _capture_rect(region: dict | None, window: str | None):
    import backend_macos as backend
    bounds = backend.get_session("active").bbox
    if not bounds:
        raise RuntimeError("No active Mac display is available for OCR.")
    area = window_rect(window) if window else region or bounds
    coordinates = [float(area[key]) for key in ("x", "y", "w", "h")]
    if not all(math.isfinite(value) for value in coordinates):
        raise ValueError("OCR region coordinates must be finite.")
    x, y, w, h = coordinates
    if w <= 0 or h <= 0:
        raise ValueError("OCR region width and height must be positive.")
    x0, y0 = max(math.floor(x), bounds["x"]), max(math.floor(y), bounds["y"])
    x1, y1 = min(math.ceil(x + w), bounds["x"] + bounds["w"]), min(math.ceil(y + h), bounds["y"] + bounds["h"])
    if x1 <= x0 or y1 <= y0:
        raise RuntimeError("The requested OCR area is off-screen.")
    return backend._screen.Rect(x0, y0, x1 - x0, y1 - y0)


def read(region: dict | None = None, window: str | None = None, scale: float = 2.0,
         lang: str | None = None) -> dict:
    from PIL import Image
    from mac_permissions import require_screen
    import backend_macos as backend
    backend._check_cancel()
    require_screen()
    if not math.isfinite(float(scale)):
        raise ValueError("OCR scale must be finite.")
    rect = _capture_rect(region, window)
    # backend._grab_region deliberately produces one pixel per desktop point;
    # mixed Retina/non-Retina layouts therefore have one unambiguous transform.
    image = backend._grab_region(rect).convert("RGB")
    wanted = max(1.0, min(4.0, float(scale)))
    wanted = min(wanted, _MAX_DIM / max(image.width, image.height))
    width = max(1, round(image.width * wanted))
    height = max(1, round(image.height * wanted))
    if (width, height) != image.size:
        image = image.resize((width, height), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    raw = _recognize(buffer.getvalue(), lang)
    # Rounding a large screenshot can make X and Y scales slightly different.
    # Normalize native OCR coordinates before the common mapping helper.
    scale_x, scale_y = width / rect.w, height / rect.h
    normalized = [(text, [(word, x / scale_x, y / scale_y, w / scale_x, h / scale_y)
                          for word, x, y, w, h in words]) for text, words in raw]
    lines = build_lines(normalized, (rect.x, rect.y), 1.0)
    return {"captured_rect": rect.as_dict(), "scale": round(scale_x, 6),
            "scale_y": round(scale_y, 6), "text": "\n".join(line["text"] for line in lines),
            "lines": lines}
