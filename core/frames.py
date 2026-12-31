"""Frame extraction (FFmpeg) + heuristic best-frame scoring (OpenCV).

This is NOT a neural network. Scoring is transparent arithmetic on three
metrics computed per sampled frame; weights live in WEIGHTS below and are
shown in the UI next to every result.

  sharp_factor    = min(log1p(Var(Laplacian)) / 7.0, 1)   # ~Var 1096 saturates
  edge_factor     = min(Canny edge-pixel fraction / 0.15, 1)
  exposure_factor = max(0, 1 - |mean_luminance - 135| / 100)  # ideal ≈135
  score = 100 * (w_sharp*sharp + w_edge*edge + w_exposure*exposure)
"""
from __future__ import annotations

import math
from dataclasses import asdict, dataclass
from pathlib import Path

import cv2
import numpy as np

from core.ffmpeg_runner import FFmpegError, JobCancelled, probe_media, run_ffmpeg

WEIGHTS = {"sharpness": 0.5, "edges": 0.3, "exposure": 0.2}
IMAGE_FORMATS = ("png", "jpg", "webp")
_SCORE_WIDTH = 640  # downscale for scoring speed; export stays full-res


@dataclass
class FrameScore:
    timestamp_s: float
    sharpness: float      # variance of Laplacian (higher = sharper)
    brightness: float     # mean luminance 0-255 (ideal ~100-170)
    edge_density: float   # fraction of Canny edge pixels 0-1
    score: float          # composite 0-100

    def to_dict(self) -> dict:
        return asdict(self)


def score_frame(frame_bgr: np.ndarray) -> tuple[float, float, float, float]:
    """Return (sharpness, brightness, edge_density, composite_score)."""
    gray = cv2.cvtColor(frame_bgr, cv2.COLOR_BGR2GRAY)
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    brightness = float(np.mean(gray))
    edges = cv2.Canny(gray, 100, 200)
    edge_density = float(np.count_nonzero(edges)) / edges.size

    sharp_factor = min(math.log1p(sharpness) / 7.0, 1.0)
    edge_factor = min(edge_density / 0.15, 1.0)
    exposure_factor = max(0.0, 1.0 - abs(brightness - 135.0) / 100.0)
    score = 100.0 * (
        WEIGHTS["sharpness"] * sharp_factor
        + WEIGHTS["edges"] * edge_factor
        + WEIGHTS["exposure"] * exposure_factor
    )
    return sharpness, brightness, edge_density, score


def extract_frame_at(
    input_path: str | Path,
    timestamp_s: float,
    output_path: str | Path,
    fmt: str = "jpg",
    quality: int | None = None,  # 1-100, JPEG/WebP only
) -> Path:
    """Extract a single full-resolution frame at a timestamp via FFmpeg."""
    fmt = fmt.lower().lstrip(".")
    if fmt not in IMAGE_FORMATS:
        raise ValueError(f"Unsupported image format: {fmt}")
    info = probe_media(input_path)
    if info.duration_s is not None and timestamp_s > info.duration_s:
        raise ValueError(
            f"Timestamp {timestamp_s:.1f}s is past the end ({info.duration_s:.1f}s)."
        )
    out = Path(output_path).with_suffix(f".{fmt}")
    out.parent.mkdir(parents=True, exist_ok=True)
    qscale = 31 - round(max(1, min(100, quality)) * 29 / 100) if quality else 2
    cmd = ["-y", "-ss", f"{timestamp_s:.3f}", "-i", str(input_path),
           "-frames:v", "1", "-q:v", str(qscale), str(out)]
    run_ffmpeg(cmd)
    if not out.is_file() or out.stat().st_size == 0:
        raise FFmpegError("ffmpeg produced no frame (timestamp past end or unreadable video).")
    return out


def extract_every_n_seconds(
    input_path: str | Path,
    interval_s: float,
    output_dir: str | Path,
    fmt: str = "jpg",
    cancel_event=None,
) -> list[Path]:
    """Extract one frame every `interval_s` seconds into output_dir."""
    if interval_s <= 0:
        raise ValueError("Interval must be positive.")
    fmt = fmt.lower().lstrip(".")
    if fmt not in IMAGE_FORMATS:
        raise ValueError(f"Unsupported image format: {fmt}")
    folder = Path(output_dir)
    folder.mkdir(parents=True, exist_ok=True)
    pattern = str(folder / f"frame_%04d.{fmt}")
    cmd = ["-y", "-i", str(input_path), "-vf", f"fps=1/{interval_s:g}",
           "-q:v", "2", pattern]
    run_ffmpeg(cmd, total_duration=probe_media(input_path).duration_s,
               cancel_event=cancel_event)
    return sorted(folder.glob(f"frame_*.{fmt}"))


def sample_timestamps(duration_s: float, n_candidates: int) -> list[float]:
    """Evenly spaced timestamps, avoiding the first/last 5% (fades/black)."""
    if n_candidates < 1:
        raise ValueError("Need at least 1 candidate.")
    lo, hi = duration_s * 0.05, duration_s * 0.95
    if n_candidates == 1:
        return [(lo + hi) / 2]
    step = (hi - lo) / (n_candidates - 1)
    return [lo + i * step for i in range(n_candidates)]


def pick_best_frames(
    input_path: str | Path,
    output_dir: str | Path,
    *,
    n_candidates: int = 40,
    top_k: int = 5,
    fmt: str = "jpg",
    cancel_event=None,
) -> list[dict]:
    """Score sampled frames with OpenCV, export the top-k at full resolution.

    Returns dicts: {path, timestamp_s, sharpness, brightness, edge_density, score}
    sorted by descending score.
    """
    info = probe_media(input_path)
    if not info.has_video or not info.duration_s:
        raise FFmpegError("This file has no video stream to pick frames from.")
    cap = cv2.VideoCapture(str(input_path))
    if not cap.isOpened():
        raise FFmpegError("OpenCV could not open this video.")

    scored: list[FrameScore] = []
    try:
        for ts in sample_timestamps(info.duration_s, n_candidates):
            if cancel_event is not None and cancel_event.is_set():
                raise JobCancelled("Scan cancelled by user.")
            cap.set(cv2.CAP_PROP_POS_MSEC, ts * 1000.0)
            ok, frame = cap.read()
            if not ok or frame is None:
                continue
            h, w = frame.shape[:2]
            if w > _SCORE_WIDTH:
                frame = cv2.resize(frame, (_SCORE_WIDTH, int(h * _SCORE_WIDTH / w)))
            sharp, bright, edges, score = score_frame(frame)
            scored.append(FrameScore(ts, sharp, bright, edges, score))
    finally:
        cap.release()

    if not scored:
        raise FFmpegError("No frames could be read from this video.")
    scored.sort(key=lambda s: s.score, reverse=True)

    folder = Path(output_dir)
    folder.mkdir(parents=True, exist_ok=True)
    results: list[dict] = []
    for rank, cand in enumerate(scored[:top_k], start=1):
        out = extract_frame_at(
            input_path, cand.timestamp_s,
            folder / f"best_{rank:02d}_t{cand.timestamp_s:.1f}s", fmt,
        )
        results.append({"path": str(out), **cand.to_dict()})
    return results
