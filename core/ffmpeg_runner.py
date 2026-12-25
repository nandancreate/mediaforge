"""Safe FFmpeg/ffprobe subprocess wrapper.

- argv lists only (never shell=True): weird filenames cannot inject commands.
- Progress parsed from FFmpeg's stderr `time=` / `speed=` fields.
- ffprobe output parsed into a typed MediaInfo (pure, testable separately).
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import time
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

_TIME_RE = re.compile(r"time=(\d+):(\d+):([\d.]+)")
_SPEED_RE = re.compile(r"speed=\s*([\d.]+)x")


class FFmpegError(RuntimeError):
    pass


class JobCancelled(FFmpegError):
    pass


def find_binary(name: str) -> str | None:
    return shutil.which(name)


def ffmpeg_available() -> bool:
    return find_binary("ffmpeg") is not None and find_binary("ffprobe") is not None


def available_encoders() -> set[str]:
    """Encoder names compiled into the local ffmpeg (e.g. libx264, h264_nvenc)."""
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        return set()
    try:
        out = subprocess.run(
            [ffmpeg, "-hide_banner", "-encoders"],
            capture_output=True, text=True, timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired):
        return set()
    names = set()
    for line in (out.stdout or "").splitlines():
        parts = line.split()
        if len(parts) >= 2 and len(parts[0]) == 6:  # flag field, then name
            names.add(parts[1])
    return names


def parse_progress_line(line: str) -> tuple[float, float | None] | None:
    """Return (elapsed_seconds, speed_x) from an ffmpeg status line, or None."""
    m = _TIME_RE.search(line)
    if not m:
        return None
    elapsed = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
    sm = _SPEED_RE.search(line)
    return elapsed, (float(sm.group(1)) if sm else None)


def run_ffmpeg(
    cmd: list[str],
    total_duration: float | None = None,
    progress_cb=None,
    timeout: float | None = None,
    cancel_event=None,
) -> float:
    """Run ffmpeg (cmd excludes the binary). Returns wall-clock seconds.

    progress_cb(fraction|None, elapsed_media_s, speed_x) is called per status line.
    """
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        raise FFmpegError("ffmpeg not found on PATH. Install FFmpeg (see README) and restart.")
    start = time.monotonic()
    tail: list[str] = []
    try:
        proc = subprocess.Popen(
            [ffmpeg, *cmd],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as exc:
        raise FFmpegError(f"Could not launch ffmpeg: {exc}") from exc
    assert proc.stderr is not None
    for line in proc.stderr:
        tail.append(line.rstrip())
        if len(tail) > 40:
            tail.pop(0)
        if timeout and time.monotonic() - start > timeout:
            proc.kill()
            proc.wait()
            raise FFmpegError("ffmpeg timed out.")
        if cancel_event is not None and cancel_event.is_set():
            proc.kill()
            proc.wait()  # reap before raising so file handles are released (Windows)
            raise JobCancelled("Encode cancelled by user.")
        if progress_cb:
            parsed = parse_progress_line(line)
            if parsed:
                media_elapsed, speed = parsed
                frac = (media_elapsed / total_duration) if total_duration else None
                progress_cb(min(frac, 1.0) if frac is not None else None, media_elapsed, speed)
    return_code = proc.wait()
    if return_code != 0:
        detail = "\n".join(tail[-12:])
        raise FFmpegError(f"ffmpeg failed (exit {return_code}):\n{detail}")
    return time.monotonic() - start


@dataclass
class StreamInfo:
    codec: str = "—"
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    pix_fmt: str | None = None
    profile: str | None = None
    sample_rate: int | None = None
    channels: int | None = None
    bit_rate_bps: int | None = None


@dataclass
class MediaInfo:
    path: str
    format_name: str = "—"
    duration_s: float | None = None
    size_bytes: int | None = None
    bit_rate_bps: int | None = None
    video: StreamInfo | None = None
    audio: StreamInfo | None = None
    raw: dict = field(default_factory=dict)

    @property
    def has_video(self) -> bool:
        return self.video is not None

    @property
    def has_audio(self) -> bool:
        return self.audio is not None


def _fps(rate: str | None) -> float | None:
    if not rate or rate == "0/0":
        return None
    try:
        value = float(Fraction(rate))
    except (ValueError, ZeroDivisionError):
        return None
    return value or None


def _stream(raw: dict, is_video: bool) -> StreamInfo:
    bitrate = raw.get("bit_rate")
    return StreamInfo(
        codec=raw.get("codec_name", "—"),
        width=raw.get("width") if is_video else None,
        height=raw.get("height") if is_video else None,
        fps=_fps(raw.get("avg_frame_rate")) if is_video else None,
        pix_fmt=raw.get("pix_fmt") if is_video else None,
        profile=raw.get("profile") if is_video else None,
        sample_rate=int(raw["sample_rate"]) if raw.get("sample_rate") else None,
        channels=raw.get("channels") if not is_video else None,
        bit_rate_bps=int(bitrate) if bitrate else None,
    )


def parse_ffprobe(data: dict, path: str) -> MediaInfo:
    """Pure ffprobe-JSON -> MediaInfo parsing (unit-testable without ffmpeg)."""
    fmt = data.get("format", {})
    streams = data.get("streams", [])
    video_raw = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio_raw = next((s for s in streams if s.get("codec_type") == "audio"), None)
    duration = fmt.get("duration")
    bitrate = fmt.get("bit_rate")
    return MediaInfo(
        path=path,
        format_name=fmt.get("format_name", "—"),
        duration_s=float(duration) if duration else None,
        size_bytes=int(fmt["size"]) if fmt.get("size") else _disk_size(path),
        bit_rate_bps=int(bitrate) if bitrate else None,
        video=_stream(video_raw, True) if video_raw else None,
        audio=_stream(audio_raw, False) if audio_raw else None,
        raw=data,
    )


def _disk_size(path: str) -> int | None:
    try:
        return Path(path).stat().st_size
    except OSError:
        return None


def probe_media(path: str | Path) -> MediaInfo:
    ffprobe = find_binary("ffprobe")
    if not ffprobe:
        raise FFmpegError("ffprobe not found on PATH. Install FFmpeg (see README) and restart.")
    if not Path(path).is_file():
        raise FFmpegError(f"File not found: {path}")
    try:
        proc = subprocess.run(
            [ffprobe, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", str(path)],
            capture_output=True, text=True, timeout=60,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise FFmpegError(f"ffprobe failed: {exc}") from exc
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        raise FFmpegError(
            f"Could not probe this file (corrupt or unsupported?): {path}\n{(proc.stderr or '')[-500:]}"
        )
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise FFmpegError(f"ffprobe returned invalid JSON for {path}") from exc
    return parse_ffprobe(data, str(path))
