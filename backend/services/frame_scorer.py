"""Frame extraction / best-frame scanning service (wraps core.frames)."""
from __future__ import annotations

from pathlib import Path

from core.frames import (
    extract_frame_at,
    pick_best_frames,
    sample_timestamps,
)


def capture_frame(path: str | Path, out_path: str | Path, timestamp_s: float,
                  fmt: str = "jpg", quality: int | None = None) -> Path:
    return extract_frame_at(path, timestamp_s, out_path, fmt, quality=quality)


def scan_best_frames(path: str | Path, out_dir: str | Path, n_candidates: int = 40,
                     top_k: int = 6, fmt: str = "jpg") -> list[dict]:
    """Top-k scored frames: {path, timestamp_s, sharpness, brightness, edge_density, score}."""
    return pick_best_frames(path, out_dir, n_candidates=n_candidates,
                            top_k=top_k, fmt=fmt)


def strip_timestamps(duration_s: float, count: int) -> list[float]:
    return sample_timestamps(duration_s, count)
