"""File store + background job runner over the core/ engines.

Jobs run on a bounded thread pool; progress/cancel flow through
threading.Events and small dataclasses so the FastAPI layer can stream
snapshots over SSE. Original logic stays in core/: this module only adapts
I/O and lifecycle.
"""
from __future__ import annotations

import concurrent.futures
import hashlib
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from collections import deque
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


def _ttl_seconds() -> float:
    raw = os.environ.get("MEDIAFORGE_TTL_SECONDS")
    if raw is not None:
        try:
            return max(0.0, float(raw))
        except ValueError:
            pass
    return 7200.0


def _max_workers() -> int:
    raw = os.environ.get("MEDIAFORGE_MAX_WORKERS")
    if raw is not None:
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    if os.environ.get("MEDIAFORGE_FFMPEG_THREADS") == "1":
        return 1
    return 2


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
        cleaned = Path(name).name.strip()
        for ch in ('"', "\\", "\r", "\n"):
            cleaned = cleaned.replace(ch, "")
        return cleaned.strip() or "upload"

    def new_upload_path(self, name: str) -> tuple[Path, str]:
        self.prune_expired()
        safe = self._safe_name(name)
        dest = self.upload_dir / f"{uuid.uuid4().hex[:8]}_{safe}"
        return dest, safe

    def register(self, path: Path, name: str | None = None,
                 session_id: str | None = None) -> str:
        self.prune_expired()
        file_id = uuid.uuid4().hex[:16]
        safe = self._safe_name(name or path.name)
        with self._lock:
            self._files[file_id] = {
                "path": path,
                "name": safe,
                "session_id": session_id,
                "created_at": time.monotonic(),
            }
        return file_id

    def save_upload(self, name: str, data: bytes,
                    session_id: str | None = None) -> str:
        dest, safe = self.new_upload_path(name)
        dest.write_bytes(data)
        return self.register(dest, safe, session_id=session_id)

    def get(self, file_id: str, session_id: str | None = None) -> dict:
        with self._lock:
            entry = self._files.get(file_id)
        if entry is None or not Path(entry["path"]).is_file():
            raise KeyError(f"Unknown file_id: {file_id}")
        owner = entry.get("session_id")
        if owner is not None and owner != session_id:
            raise KeyError(f"Unknown file_id: {file_id}")
        return entry

    def path_of(self, file_id: str, session_id: str | None = None) -> Path:
        return Path(self.get(file_id, session_id=session_id)["path"])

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

    def prune_expired(self, ttl_seconds: float | None = None) -> int:
        ttl = _ttl_seconds() if ttl_seconds is None else ttl_seconds
        now = time.monotonic()
        expired_paths: list[Path] = []
        with self._lock:
            expired_ids = [
                fid for fid, entry in self._files.items()
                if now - entry["created_at"] > ttl
            ]
            for fid in expired_ids:
                entry = self._files.pop(fid)
                expired_paths.append(Path(entry["path"]))
        for p in expired_paths:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass
        return len(expired_paths)

    def clear(self, session_id: str | None = None) -> None:
        if session_id is None:
            with self._lock:
                self._files.clear()
            shutil.rmtree(self.root, ignore_errors=True)
            self._reset_root()
            return
        removed_paths: list[Path] = []
        with self._lock:
            to_remove = [
                fid for fid, entry in self._files.items()
                if entry.get("session_id") == session_id
            ]
            for fid in to_remove:
                entry = self._files.pop(fid)
                removed_paths.append(Path(entry["path"]))
        for p in removed_paths:
            try:
                p.unlink(missing_ok=True)
            except OSError:
                pass


STORE = FileStore()


@dataclass
class Job:
    id: str
    kind: str
    session_id: str | None = None
    status: str = "queued"  # queued | running | done | failed | cancelled
    progress: float | None = None
    speed: float | None = None
    message: str = ""
    log_tail: deque[str] = field(default_factory=lambda: deque(maxlen=120))
    result: dict | None = None
    results: list[dict] | None = None  # batch per-file snapshots
    error: str = ""
    cancel_event: threading.Event = field(default_factory=threading.Event)
    created_at: float = field(default_factory=time.monotonic)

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


JOBS: dict[str, Job] = {}
_JOBS_LOCK = threading.Lock()
_EXECUTOR = concurrent.futures.ThreadPoolExecutor(
    max_workers=_max_workers(), thread_name_prefix="mf-job"
)
FINAL_STATUSES = ("done", "failed", "cancelled")


def prune_expired_jobs(ttl_seconds: float | None = None) -> int:
    ttl = _ttl_seconds() if ttl_seconds is None else ttl_seconds
    now = time.monotonic()
    with _JOBS_LOCK:
        expired_ids = [
            jid for jid, job in JOBS.items()
            if job.status in FINAL_STATUSES and (now - job.created_at) > ttl
        ]
        for jid in expired_ids:
            JOBS.pop(jid, None)
    return len(expired_ids)


def clear_workspace(session_id: str | None = None) -> int:
    STORE.clear(session_id=session_id)
    with _JOBS_LOCK:
        if session_id is None:
            for job in JOBS.values():
                job.cancel_event.set()
            JOBS.clear()
        else:
            to_remove = [
                jid for jid, job in JOBS.items()
                if job.session_id == session_id
            ]
            for jid in to_remove:
                job = JOBS.pop(jid)
                job.cancel_event.set()
    return STORE.temp_bytes()


def get_job(job_id: str, session_id: str | None = None) -> Job:
    with _JOBS_LOCK:
        job = JOBS.get(job_id)
    if job is None or (job.session_id is not None and job.session_id != session_id):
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


def _start_job(kind: str, fn, session_id: str | None = None) -> Job:
    STORE.prune_expired()
    prune_expired_jobs()
    job = Job(id=uuid.uuid4().hex[:16], kind=kind, session_id=session_id)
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

    _EXECUTOR.submit(_run)
    return job


def media_info_dict(file_id: str, session_id: str | None = None) -> dict:
    entry = STORE.get(file_id, session_id=session_id)
    path = Path(entry["path"])
    info = probe_media(path)
    data = asdict(info)
    data["path"] = Path(info.path).name
    data["file_id"] = file_id
    data["name"] = entry["name"]
    return data


# --- video / audio jobs -------------------------------------------------------

def create_video_job(file_id: str, params: dict,
                     session_id: str | None = None) -> Job:
    src = STORE.path_of(file_id, session_id=session_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        out_path = out_dir / f"{src.stem}_compressed.mp4"
        out, warnings = video_engine.compress_video(
            src, out_path, progress_cb=_progress_cb(job),
            cancel_event=job.cancel_event, **params)
        job.result = {
            "output_file_id": STORE.register(out, session_id=session_id),
            "output_name": out.name,
            "warnings": warnings,
            "output_bytes": out.stat().st_size,
        }

    return _start_job("video", _fn, session_id=session_id)


def create_audio_job(file_id: str, params: dict,
                     session_id: str | None = None) -> Job:
    src = STORE.path_of(file_id, session_id=session_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        fmt = params.get("fmt", "MP3")
        ext = audio_engine.FORMATS[fmt][0]
        out_path = out_dir / f"{src.stem}_audio{ext}"
        out = audio_engine.transcode_audio(
            src, out_path, progress_cb=_progress_cb(job),
            cancel_event=job.cancel_event, **params)
        job.result = {
            "output_file_id": STORE.register(out, session_id=session_id),
            "output_name": out.name,
            "warnings": [],
            "output_bytes": out.stat().st_size,
        }

    return _start_job("audio", _fn, session_id=session_id)


# --- frames -------------------------------------------------------------------

def create_scan_job(file_id: str, n_candidates: int, fmt: str,
                    session_id: str | None = None) -> Job:
    src = STORE.path_of(file_id, session_id=session_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        job.message = "Scoring sampled frames (OpenCV)…"
        picks = frames_engine.pick_best_frames(
            src, out_dir, n_candidates=n_candidates, top_k=6, fmt=fmt,
            cancel_event=job.cancel_event)
        job.result = {
            "candidates": [
                {"file_id": STORE.register(Path(p["path"]), session_id=session_id),
                 "timestamp_s": p["timestamp_s"], "sharpness": p["sharpness"],
                 "brightness": p["brightness"], "edge_density": p["edge_density"],
                 "score": p["score"]}
                for p in picks
            ]
        }
        job.log(f"scan complete: {len(picks)} candidates")

    return _start_job("frames-scan", _fn, session_id=session_id)


def create_every_job(file_id: str, interval_s: float, fmt: str,
                     session_id: str | None = None) -> Job:
    src = STORE.path_of(file_id, session_id=session_id)

    def _fn(job: Job):
        out_dir = STORE.jobs_dir(job.id)
        frames = frames_engine.extract_every_n_seconds(
            src, interval_s, out_dir, fmt, cancel_event=job.cancel_event)
        zip_path = zip_files([str(f) for f in frames], out_dir / "frames.zip")
        job.result = {"zip_file_id": STORE.register(zip_path, session_id=session_id),
                      "count": len(frames), "output_name": zip_path.name}
        job.log(f"extracted {len(frames)} frames")

    return _start_job("frames-every", _fn, session_id=session_id)


def capture_frame_file(file_id: str, timestamp_s: float, fmt: str,
                       quality: int | None = None,
                       session_id: str | None = None) -> str:
    src = STORE.path_of(file_id, session_id=session_id)
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    out = frames_engine.extract_frame_at(
        src, timestamp_s, out_dir / "frame", fmt, quality=quality)
    return STORE.register(out, session_id=session_id)


def frame_at_path(file_id: str, timestamp_s: float, fmt: str,
                  quality: int | None = None,
                  session_id: str | None = None) -> Path:
    """Cached single-frame extraction for previews/filmstrip (by content hash)."""
    src = STORE.path_of(file_id, session_id=session_id)
    key = hashlib.sha1(
        f"{file_id}:{timestamp_s:.2f}:{fmt}:{quality}".encode()).hexdigest()[:20]
    out = STORE.cache_dir / f"{key}.{fmt.lower().lstrip('.')}"
    if not out.is_file():
        frames_engine.extract_frame_at(
            src, timestamp_s, out.with_suffix(""), fmt, quality=quality)
    return out


def strip_frame_ids(file_id: str, count: int, fmt: str,
                    session_id: str | None = None) -> list[str]:
    src = STORE.path_of(file_id, session_id=session_id)
    info = probe_media(src)
    if not info.duration_s:
        return []
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    ids = []
    for ts in frames_engine.sample_timestamps(info.duration_s, count):
        out = frames_engine.extract_frame_at(
            src, ts, out_dir / f"strip_{ts:.1f}", fmt)
        ids.append(STORE.register(out, session_id=session_id))
    return ids


def zip_frame_files(file_ids: list[str],
                    session_id: str | None = None) -> str:
    paths = [STORE.path_of(fid, session_id=session_id) for fid in file_ids]
    out_dir = STORE.jobs_dir(uuid.uuid4().hex[:12])
    return STORE.register(
        zip_files([str(p) for p in paths], out_dir / "frames.zip"),
        session_id=session_id,
    )


# --- batch --------------------------------------------------------------------

def create_batch_job(file_ids: list[str], profile_name: str, hardware: str,
                     session_id: str | None = None) -> Job:
    srcs = [STORE.path_of(fid, session_id=session_id) for fid in file_ids]
    # progress callbacks carry server-side paths; map back to original names
    name_by_basename = {p.name: STORE.get(fid, session_id=session_id)["name"]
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
                 "output_file_id": (STORE.register(Path(r["output"]), session_id=session_id)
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
                zip_files(done_outputs, out_dir / "batch_outputs.zip"),
                session_id=session_id,
            )
        job.result = {"zip_file_id": zip_id, "total": total}
        job.log(f"batch finished: {len(done_outputs)}/{total} done")

    return _start_job("batch", _fn, session_id=session_id)


# --- loudness, sample, engine -------------------------------------------------

def analyze_loudness(file_id: str, session_id: str | None = None) -> dict:
    """Measured loudness via the shared core analyzer (two-pass source)."""
    src = STORE.path_of(file_id, session_id=session_id)
    measured = audio_engine.analyze_loudness(src)
    return {k: measured[k] for k in
            ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset")
            if k in measured}


_SAMPLE_LOCK = threading.Lock()
_sample_id: str | None = None


def sample_clip() -> str:
    global _sample_id
    with _SAMPLE_LOCK:
        if _sample_id:
            try:
                STORE.get(_sample_id, session_id=None)
                return _sample_id
            except KeyError:
                _sample_id = None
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
        _sample_id = STORE.register(dest, "sample-clip.mp4", session_id=None)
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
