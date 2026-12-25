"""Human-readable formatting and timestamp parsing. Pure functions."""
from __future__ import annotations

import re


def format_bytes(num_bytes: float) -> str:
    size = float(num_bytes or 0)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if size < 1024 or unit == "TiB":
            return f"{size:.0f} {unit}" if unit == "B" else f"{size:.2f} {unit}"
        size /= 1024
    return f"{size:.2f} TiB"  # unreachable


def format_bitrate(bps: float | None) -> str:
    if not bps:
        return "—"
    if bps >= 1_000_000:
        return f"{bps / 1_000_000:.2f} Mb/s"
    return f"{bps / 1_000:.0f} kb/s"


def format_duration(seconds: float | None) -> str:
    if seconds is None:
        return "—"
    total = int(round(seconds))
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def format_timestamp(seconds: float) -> str:
    total_ms = int(round(seconds * 1000))
    h, rem = divmod(total_ms, 3_600_000)
    m, rem = divmod(rem, 60_000)
    s, ms = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}.{ms:03d}"


_TIMESTAMP_RE = re.compile(
    r"^(?:(?P<h>\d+):)?(?P<m>\d+):(?P<s>\d+(?:\.\d+)?)$"
)


def parse_timestamp(value: str) -> float:
    """Parse 'HH:MM:SS.ms', 'MM:SS.ms', or plain seconds ('83.5') to seconds."""
    text = value.strip()
    if not text:
        raise ValueError("Timestamp is empty.")
    if ":" not in text:
        seconds = float(text)  # ValueError propagates with a clear message
        if seconds < 0:
            raise ValueError("Timestamp cannot be negative.")
        return seconds
    match = _TIMESTAMP_RE.match(text)
    if not match:
        raise ValueError(f"Cannot parse timestamp {value!r}. Use HH:MM:SS.ms, MM:SS, or seconds.")
    hours = int(match.group("h") or 0)
    return hours * 3600 + int(match.group("m")) * 60 + float(match.group("s"))


def savings_pct(before: float, after: float) -> float:
    if not before:
        return 0.0
    return (1.0 - after / before) * 100.0
