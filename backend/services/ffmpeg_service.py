"""File store + background job runner over the core/ engines.

Jobs run on daemon threads; progress/cancel flow through threading.Events and
small dataclasses so the FastAPI layer can stream snapshots over SSE.
Original logic stays in core/: this module only adapts I/O and lifecycle.
"""
from __future__ import annotations

import hashlib
import re
import shutil
import subprocess
import tempfile
import threading
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path

from core import audio as audio_engine
from core import frames as frames_engine
from core import video as video_engine
from core.batch import run_batch, zip_files
from core.ffmpeg_runner import (
    FFmpegError,
    JobCancelled,
    available_encoders,
    find_binary,
    probe_media,
    run_ffmpeg,
)
from backend.services import frame_scorer


class FileStore:
    """Every uploaded/output file gets an opaque id; bytes stay in one temp root."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._files: dict[str, dict] = {}
        self._reset_root()

    def _reset_root(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="mediaforge-api-"))
        self.upload_dir = self.root / "uploads"
        self.output_dir = self.root / "outputs"
        self.cache_dir = self.root / "cache"
        for d in (self.upload_dir, self.output_dir, self.cache_dir):
            d.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def _safe_name(name: str) -> str:
        return Path(name).name.strip() or "upload"

    def register(self, path: Path, name: str | None = None) -> str:
        file_id = uuid.uuid4().hex[:16]
        with self._lock:
            self._files[file_id] = {"path": path, "name": name or path.name}
        return file_id

    def save_upload(self, name: str, data: bytes) -> str:
        safe = self._safe_name(name)
        dest = self.upload_dir / f"{uuid.uuid4().hex[:8]}_{safe}"
        dest.write_bytes(data)
        return self.register(dest, safe)

    def get(self, file_id: str) -> dict:
        with self._lock:
            entry = self._files.get(file_id)
        if entry is None or not Path(entry["path"]).is_file():
            raise KeyError(f"Unknown file_id: {file_id}")
        return entry

    def path_of(self, file_id: str) -> Path:
        return Path(self.get(file_id)["path"])

    def jobs_dir(self, job_id: str) -> Path:
        folder = self.output_dir / job_id
        folder.mkdir(parents=True, exist_ok=True)
        return folder

    def temp_bytes(self) -> int:
        total = 0
        for p in self.root.rglob("*"):
            if p.is_file():
                total += p.stat().st_size
        return total

    def clear(self) -> None:
        with self._lock:
            self._files.clear()
        shutil.rmtree(self.root, ignore_errors=True)
        self._reset_root()


STORE = FileStore()


@dataclass
class Job:
    id: str
    kind: str
    status: str = "queued"  # queued | running | done | failed | cancelled
    progress: float | None = None
    speed: float | None = None
    message: str = ""
    log_tail: list[str] = field(default_factory=list)
    result: dict | None = None
    results: list[dict] | None = None  # batch per-file snapshots
    error: str = ""
    cancel_event: threading.Event = field(default_factory=threading.Event)

    def snapshot(self) -> dict:
        # Manual copy: asdict() would deepcopy the Event's internal lock.
        return {
            "id": self.id,
            "kind": self.kind,
            "status": self.status,
            "progress": self.progress,
            "speed": self.speed,
            "message": self.message,
            "log_tail": list(self.log_tail),
            "result": self.result,
            "results": self.results,
            "error": self.error,
        }

    def log(self, line: str) -> None:
        self.log_tail.append(line)
        if len(self.log_tail) > 120:
            self.log_tail.pop(0)


JOBS: dict[str, Job] = {}
_JOBS_LOCK = threading.Lock()
FINAL_STATUSES = ("done", "failed", "cancelled")


def get_job(job_id: str) -> Job:
    with _JOBS_LOCK:
        job = JOBS.get(job_id)
    if job is None:
        raise KeyError(f"Unknown job_id: {job_id}")
    return job


def _progress_cb(job: Job, lo: float = 0.0, hi: float = 1.0):
    def _cb(frac, elapsed, speed):
        if frac is not None:
            job.progress = lo + (hi - lo) * frac
        job.speed = speed
        job.message = f"{elapsed:.1f}s processed" + (f" · {speed:g}×" if speed else "")
        job.log(f"frame time={elapsed:.2f}s speed={speed if speed else '?'}x")
    return _cb


def _start_job(kind: str, fn) -> Job:
    job = Job(id=uuid.uuid4().hex[:16], kind=kind)
    with _JOBS_LOCK:
        JOBS[job.id] = job

    def _run():
        job.status = "running"
        job.log(f"job {job.id} ({kind}) started")
        try:
            fn(job)
            if not job.cancel_event.is_set():
                job.progress = 1.0  # before flipping status: SSE readers stop at final
            job.status = "cancelled" if job.cancel_event.is_set() else "done"
        except JobCancelled:
            job.status = "cancelled"
            job.error = "Cancelled by user."
        except (FFmpegError, ValueError, OSError) as exc:
            job.status = "failed"
            job.error = str(exc)[:2000]
            job.log(f"error: {job.error}")
        finally:
            job.log(f"job {job.id} {job.status}")

    threading.Thread(target=_run, daemon=True, name=f"mf-{kind}-{job.id[:6]}").start()
    return job


def media_info_dict(file_id: str) -> dict:
    path = STORE.path_of(file_id)
    info = probe_media(path)
    data = asdict(info)
    data["path"] = Path(info.path).name
    data["file_id"] = file_id
    data["name"] = STORE.get(file_id)["name"]
    return data


# --- video / audio jobs -------------------------------------------------------

def create_video_job(file_id: str, params: dict) -> Job:
    src = STORE.path_of(file_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        out_path = out_dir / f"{src.stem}_compressed.mp4"
        out, warnings = video_engine.compress_video(
            src, out_path, progress_cb=_progress_cb(job),
            cancel_event=job.cancel_event, **params)
        job.result = {
            "output_file_id": STORE.register(out),
            "output_name": out.name,
            "warnings": warnings,
            "output_bytes": out.stat().st_size,
        }

    return _start_job("video", _fn)


def create_audio_job(file_id: str, params: dict) -> Job:
    src = STORE.path_of(file_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        fmt = params.get("fmt", "MP3")
        ext = audio_engine.FORMATS[fmt][0]
        out_path = out_dir / f"{src.stem}_audio{ext}"
        out = audio_engine.transcode_audio(
            src, out_path, progress_cb=_progress_cb(job),
            cancel_event=job.cancel_event, **params)
        job.result = {
            "output_file_id": STORE.register(out),
            "output_name": out.name,
            "warnings": [],
            "output_bytes": out.stat().st_size,
        }

    return _start_job("audio", _fn)


# --- frames -------------------------------------------------------------------

def create_scan_job(file_id: str, n_candidates: int, fmt: str) -> Job:
    src = STORE.path_of(file_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        job.message = "Scoring sampled frames (OpenCV)…"
        picks = frame_scorer.scan_best_frames(
            src, out_dir, n_candidates=n_candidates, top_k=6, fmt=fmt)
        job.result = {
            "candidates": [
                {"file_id": STORE.register(Path(p["path"])),
                 "timestamp_s": p["timestamp_s"], "sharpness": p["sharpness"],
                 "brightness": p["brightness"], "edge_density": p["edge_density"],
                 "score": p["score"]}
                for p in picks
            ]
        }
        job.log(f"scan complete: {len(picks)} candidates")

    return _start_job("frames-scan", _fn)


def create_every_job(file_id: str, interval_s: float, fmt: str) -> Job:
    src = STORE.path_of(file_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        frames = frames_engine.extract_every_n_seconds(src, interval_s, out_dir, fmt)
        zip_path = zip_files([str(f) for f in frames], out_dir / "frames.zip")
        job.result = {"zip_file_id": STORE.register(zip_path),
                      "count": len(frames), "output_name": zip_path.name}
        job.log(f"extracted {len(frames)} frames")

    return _start_job("frames-every", _fn)


def capture_frame_file(file_id: str, timestamp_s: float, fmt: str,
                       quality: int | None = None) -> str:
    src = STORE.path_of(file_id)
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    out = frame_scorer.capture_frame(src, out_dir / "frame", timestamp_s, fmt, quality)
    return STORE.register(out)


def frame_at_path(file_id: str, timestamp_s: float, fmt: str,
                  quality: int | None = None) -> Path:
    """Cached single-frame extraction for previews/filmstrip (by content hash)."""
    src = STORE.path_of(file_id)
    key = hashlib.sha1(
        f"{file_id}:{timestamp_s:.2f}:{fmt}:{quality}".encode()).hexdigest()[:20]
    out = STORE.cache_dir / f"{key}.{fmt.lower().lstrip('.')}"
    if not out.is_file():
        frame_scorer.capture_frame(src, out.with_suffix(""), timestamp_s, fmt, quality)
    return out


def strip_frame_ids(file_id: str, count: int, fmt: str) -> list[str]:
    src = STORE.path_of(file_id)
    info = probe_media(src)
    if not info.duration_s:
        return []
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    ids = []
    for ts in frame_scorer.strip_timestamps(info.duration_s, count):
        out = frame_scorer.capture_frame(src, out_dir / f"strip_{ts:.1f}", ts, fmt)
        ids.append(STORE.register(out))
    return ids


def zip_frame_files(file_ids: list[str]) -> str:
    paths = [STORE.path_of(fid) for fid in file_ids]
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    return STORE.register(zip_files([str(p) for p in paths], out_dir / "frames.zip"))


# --- batch --------------------------------------------------------------------

def create_batch_job(file_ids: list[str], profile_name: str, hardware: str) -> Job:
    srcs = [STORE.path_of(fid) for fid in file_ids]
    # progress callbacks carry server-side paths; map back to original names
    name_by_basename = {p.name: STORE.get(fid)["name"]
                        for fid, p in zip(file_ids, srcs)}

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        total = max(len(srcs), 1)

        def _cb(frac, msg):
            job.progress = frac
            job.message = name_by_basename.get(msg, msg)

        def _status(results):
            job.results = [
                {**r,
                 "output_file_id": (STORE.register(Path(r["output"]))
                                    if r["status"] == "done" and r["output"] else None)}
                for r in results
            ]

        results = run_batch(srcs, profile_name, out_dir, hardware=hardware,
                            progress_cb=_cb, status_cb=_status,
                            cancel_event=job.cancel_event)
        _status(results)
        done_outputs = [r["output"] for r in results
                        if r["status"] == "done" and r["output"]]
        zip_id = None
        if done_outputs:
            zip_id = STORE.register(
                zip_files(done_outputs, out_dir / "batch_outputs.zip"))
        job.result = {"zip_file_id": zip_id, "total": total}
        job.log(f"batch finished: {len(done_outputs)}/{total} done")

    return _start_job("batch", _fn)


# --- loudness, sample, engine -------------------------------------------------

def analyze_loudness(file_id: str) -> dict:
    """Measured loudness via the shared core analyzer (two-pass source)."""
    src = STORE.path_of(file_id)
    measured = audio_engine.analyze_loudness(src)
    return {k: measured[k] for k in
            ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")
            if k in measured}


_sample_id: str | None = None


def sample_clip() -> str:
    global _sample_id
    if _sample_id and _sample_id in STORE._files:
        return _sample_id
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        raise FFmpegError("ffmpeg not found on PATH.")
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    dest = out_dir / "sample-clip.mp4"
    run_ffmpeg(["-y",
                "-f", "lavfi", "-i", "testsrc=duration=8:size=1280x720:rate=30",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=8",
                "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(dest)])
    _sample_id = STORE.register(dest, "sample-clip.mp4")
    return _sample_id


def engine_info() -> dict:
    ffmpeg = find_binary("ffmpeg")
    version = "not found"
    if ffmpeg:
        try:
            proc = subprocess.run([ffmpeg, "-version"], capture_output=True,
                                  text=True, timeout=15)
            first = (proc.stdout or "").splitlines()[0] if proc.stdout else ""
            token = first.replace("ffmpeg version", "").strip().split()[0] if first.strip() else ""
            m = re.match(r"(\d+\.\d+(?:\.\d+)?)", token)
            version = m.group(1) if m else (token or "found")
        except (OSError, subprocess.TimeoutExpired):
            version = "found"
    encoders = available_encoders()
    return {
        "ffmpeg": bool(ffmpeg),
        "ffprobe": find_binary("ffprobe") is not None,
        "ffmpeg_version": version,
        "encoders": {name: name in encoders for name in (
            "libx264", "libx265", "libsvtav1", "h264_nvenc", "h264_qsv",
            "h264_videotoolbox", "libmp3lame", "libopus")},
        "temp_bytes": STORE.temp_bytes(),
    }
