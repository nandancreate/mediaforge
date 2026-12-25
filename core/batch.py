"""Batch queue: one profile applied sequentially to many files + zip output."""
from __future__ import annotations

import zipfile
from pathlib import Path

from core import audio as audio_engine
from core import frames as frames_engine
from core import video as video_engine
from core.ffmpeg_runner import FFmpegError, JobCancelled, probe_media

# profile name -> engine kwargs. Audio profiles also extract from video files.
PROFILES: dict[str, dict] = {
    "Web 720p H.264": {
        "kind": "video",
        "params": dict(mode="quality", crf=23, height=720, codec="H.264", audio_mode="copy"),
    },
    "Archive quality (keep resolution, CRF 18)": {
        "kind": "video",
        "params": dict(mode="quality", crf=18, height=None, codec="H.264", audio_mode="copy"),
    },
    "Small 480p (CRF 28)": {
        "kind": "video",
        "params": dict(mode="quality", crf=28, height=480, codec="H.264", audio_mode="copy"),
    },
    "Audio 128k MP3": {
        "kind": "audio",
        "params": dict(fmt="MP3", bitrate_kbps=128, channels="keep", loudnorm=False),
    },
    "Voice 64k mono MP3": {
        "kind": "audio",
        "params": dict(fmt="MP3", bitrate_kbps=64, channels="mono", loudnorm=False),
    },
    "Extract best frame (PNG)": {
        "kind": "frames",
        "params": dict(n_candidates=40, top_k=1, fmt="png"),
    },
}


def _output_for(profile: dict, src: Path, out_dir: Path) -> Path:
    kind = profile["kind"]
    if kind == "video":
        return out_dir / f"{src.stem}_batch.mp4"
    if kind == "audio":
        ext = audio_engine.FORMATS[profile["params"]["fmt"]][0]
        return out_dir / f"{src.stem}_batch{ext}"
    return out_dir / f"{src.stem}_bestframe.png"


def run_batch(
    input_paths: list[str | Path],
    profile_name: str,
    output_dir: str | Path,
    *,
    hardware: str = video_engine.HARDWARE[0],
    progress_cb=None,   # (overall_fraction, message)
    status_cb=None,     # (results_so_far) for live table updates
    cancel_event=None,
) -> list[dict]:
    """Process files sequentially. Never aborts the queue on a single failure.

    Each result: {input, output, status: done|failed|skipped, error,
                  before_bytes, after_bytes}
    """
    if profile_name not in PROFILES:
        raise ValueError(f"Unknown batch profile: {profile_name}")
    profile = PROFILES[profile_name]
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    total = len(input_paths)
    results: list[dict] = []

    for idx, src_raw in enumerate(input_paths):
        if cancel_event is not None and cancel_event.is_set():
            for remaining in input_paths[idx:]:
                results.append({
                    "input": str(remaining), "output": None, "status": "cancelled",
                    "error": "Cancelled by user.", "before_bytes": _size(Path(remaining)),
                    "after_bytes": None,
                })
            if status_cb:
                status_cb(list(results))
            break
        src = Path(src_raw)
        result = {
            "input": str(src), "output": None, "status": "pending",
            "error": "", "before_bytes": _size(src), "after_bytes": None,
        }

        def _frac(f, _idx=idx, _msg=src.name):
            base = _idx / total
            span = 1.0 / total
            progress_cb(base + span * (f or 0), _msg) if progress_cb else None

        try:
            info = probe_media(src)
            kind = profile["kind"]
            needs_video = kind in ("video", "frames")
            if needs_video and not info.has_video:
                result.update(status="skipped", error="No video stream in this file.")
            elif kind == "audio" and not info.has_audio:
                result.update(status="skipped", error="No audio stream in this file.")
            else:
                target = _output_for(profile, src, out_dir)
                if kind == "video":
                    out, _warnings = video_engine.compress_video(
                        src, target, hardware=hardware, progress_cb=_frac,
                        cancel_event=cancel_event, **profile["params"])
                elif kind == "audio":
                    out = audio_engine.transcode_audio(
                        src, target, progress_cb=_frac, cancel_event=cancel_event,
                        **profile["params"])
                else:
                    picked = frames_engine.pick_best_frames(
                        src, out_dir, **profile["params"])
                    out = Path(picked[0]["path"])
                result.update(output=str(out), status="done", after_bytes=_size(out))
        except JobCancelled:
            result.update(status="cancelled", error="Cancelled by user.")
        except (FFmpegError, ValueError, OSError) as exc:
            result.update(status="failed", error=str(exc)[:600])
        results.append(result)
        if progress_cb:
            progress_cb((idx + 1) / total, src.name)
        if status_cb:
            status_cb(list(results))
    return results


def _size(path: Path) -> int | None:
    try:
        return path.stat().st_size
    except OSError:
        return None


def zip_files(paths: list[str | Path], zip_path: str | Path) -> Path:
    """Zip files flat (basename only); duplicate basenames get _2, _3 suffixes."""
    out = Path(zip_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    used: dict[str, int] = {}
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for raw in paths:
            p = Path(raw)
            if not p.is_file():
                continue
            arcname = p.name
            if arcname in used:
                used[arcname] += 1
                arcname = f"{p.stem}_{used[arcname]}{p.suffix}"
            else:
                used[arcname] = 1
            zf.write(p, arcname)
    return out
