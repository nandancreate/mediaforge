"""Audio transcoding / extraction via FFmpeg (no pydub).

Loudness normalization is two-pass: pass 1 measures integrated loudness
(JSON from FFmpeg's loudnorm analysis), pass 2 encodes with those measured
values so the output lands on the requested LUFS target (~±0.1 LUFS)
instead of the ~1 LUFS error of a single dynamic pass.
"""
from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path

from core.ffmpeg_runner import FFmpegError, find_binary, probe_media, run_ffmpeg

# format key -> (extension, encoder args builder needs bitrate only for lossy)
FORMATS: dict[str, tuple[str, str]] = {
    "MP3": (".mp3", "libmp3lame"),
    "AAC (.m4a)": (".m4a", "aac"),
    "Opus": (".opus", "libopus"),
    "FLAC (lossless)": (".flac", "flac"),
    "WAV (lossless)": (".wav", "pcm_s16le"),
}
LOSSLESS_FORMATS = ("FLAC (lossless)", "WAV (lossless)")
BITRATES_KBPS = (64, 128, 192, 320)
LOUDNORM_FILTER = "loudnorm=I=-16:TP=-1.5:LRA=11"  # -16 LUFS, podcast/web standard
_JSON_RE = re.compile(r"\{.*\}", re.S)


def analyze_loudness(input_path: str | Path, target_lufs: float = -16.0) -> dict[str, float]:
    """Measure integrated loudness (LUFS) via FFmpeg loudnorm analysis.

    Returns numeric keys incl. input_i (integrated), input_tp, input_lra,
    input_thresh, target_offset. Raises FFmpegError on failure.
    """
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        raise FFmpegError("ffmpeg not found on PATH.")
    cmd = [ffmpeg, "-hide_banner", "-nostats", "-i", str(input_path), "-vn",
           "-af", f"loudnorm=I={target_lufs:g}:TP=-1.5:LRA=11:print_format=json",
           "-f", "null", "-"]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise FFmpegError(f"loudness analysis failed: {exc}") from exc
    matches = _JSON_RE.findall(proc.stderr or "")
    if not matches:
        raise FFmpegError(f"loudness analysis produced no JSON:\n{(proc.stderr or '')[-800:]}")
    raw = json.loads(matches[-1])
    out: dict[str, float] = {}
    for key, value in raw.items():
        try:
            out[key] = float(value)
        except (TypeError, ValueError):
            continue
    if "input_i" not in out:
        raise FFmpegError("loudness analysis JSON missing input_i")
    out["_linear"] = 1.0 if raw.get("normalization_type") == "linear" else 0.0
    return out


def _loudnorm_filter(target_lufs: float, measured: dict[str, float] | None) -> str:
    base = f"loudnorm=I={target_lufs:g}:TP=-1.5:LRA=11"
    if not measured:
        return base
    needed = ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")
    if not all(k in measured for k in needed):
        return base
    linear = "true" if measured.get("_linear") else "false"
    return (
        f"{base}:measured_I={measured['input_i']:.2f}"
        f":measured_TP={measured['input_tp']:.2f}"
        f":measured_LRA={measured['input_lra']:.2f}"
        f":measured_thresh={measured['input_thresh']:.2f}"
        f":offset={measured['target_offset']:.2f}"
        f":linear={linear}"
    )


def transcode_audio(
    input_path: str | Path,
    output_path: str | Path,
    *,
    fmt: str = "MP3",
    bitrate_kbps: int = 128,
    channels: str = "keep",       # keep | mono | stereo
    loudnorm: bool = False,       # legacy toggle (== -16 LUFS)
    loudnorm_lufs: float | None = None,  # e.g. -14 streaming, -16 podcast, -24 broadcast
    sample_rate: int | None = None,
    progress_cb=None,
    cancel_event=None,
) -> Path:
    """Transcode audio, or extract the audio track from a video file."""
    if fmt not in FORMATS:
        raise ValueError(f"Unknown output format: {fmt}")
    info = probe_media(input_path)
    if not info.has_audio:
        raise FFmpegError("This file has no audio track to extract or transcode.")

    ext, encoder = FORMATS[fmt]
    out = Path(output_path)
    if out.suffix.lower() != ext:
        out = out.with_suffix(ext)
    out.parent.mkdir(parents=True, exist_ok=True)

    target_lufs = loudnorm_lufs if loudnorm_lufs is not None else (-16.0 if loudnorm else None)
    filters: list[str] = []
    encode_cb = progress_cb
    if target_lufs is not None:
        # Pass 1: measure. Pass 2 (the encode below): apply measured values.
        # Analysis failure falls back to a single dynamic pass.
        measured: dict[str, float] | None = None
        try:
            measured = analyze_loudness(input_path, target_lufs)
        except (FFmpegError, ValueError, OSError):
            measured = None
        filters.append(_loudnorm_filter(target_lufs, measured))
        if progress_cb:
            def encode_cb(frac, elapsed, speed, _cb=progress_cb):
                _cb(0.05 + 0.95 * frac if frac is not None else None, elapsed, speed)
    cmd = ["-y", "-i", str(input_path)]
    if filters:
        cmd += ["-af", ",".join(filters)]
    cmd += ["-vn", "-c:a", encoder]
    if fmt not in LOSSLESS_FORMATS:
        cmd += ["-b:a", f"{bitrate_kbps}k"]
    if channels == "mono":
        cmd += ["-ac", "1"]
    elif channels == "stereo":
        cmd += ["-ac", "2"]
    if sample_rate:
        cmd += ["-ar", str(sample_rate)]
    cmd += [str(out)]
    run_ffmpeg(cmd, total_duration=info.duration_s, progress_cb=encode_cb,
               cancel_event=cancel_event)
    if not out.is_file() or out.stat().st_size == 0:
        raise FFmpegError("ffmpeg finished but produced no output file.")
    return out
