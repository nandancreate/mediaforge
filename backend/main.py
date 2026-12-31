"""MediaForge FastAPI server.

Run:  uvicorn backend.main:app --port 8000
Binds the React build from frontend/dist when present (single-origin app).
"""
from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import time
import uuid
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.services import ffmpeg_service as svc
from core.ffmpeg_runner import FFmpegError

SESSION_COOKIE = "mf_session"
_UPLOAD_CHUNK_BYTES = 1 << 20  # 1 MiB

app = FastAPI(title="MediaForge API", version="2.0.0")
app.add_middleware(
    CORSMiddleware, allow_origins=["*"],
    allow_methods=["*"], allow_headers=["*"],
)


def _max_upload_bytes() -> int:
    raw = os.environ.get("MEDIAFORGE_MAX_UPLOAD_MB")
    mb = 500
    if raw is not None:
        try:
            mb = max(1, int(raw))
        except ValueError:
            pass
    return mb * (1 << 20)


def _session_id(request: Request) -> str | None:
    return getattr(request.state, "session_id", None)


@app.middleware("http")
async def session_and_cache_middleware(request: Request, call_next):
    sid = request.cookies.get(SESSION_COOKIE)
    new_session = not sid
    if new_session:
        sid = uuid.uuid4().hex
    request.state.session_id = sid

    response = await call_next(request)
    if new_session:
        response.set_cookie(
            SESSION_COOKIE, sid, httponly=True, samesite="lax", path="/"
        )
    # index.html references content-hashed assets; a cached stale index would
    # point at deleted bundles and white-screen. Never cache HTML.
    if "text/html" in response.headers.get("content-type", ""):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate"
    return response


def _not_found(exc: KeyError) -> HTTPException:
    return HTTPException(status_code=404, detail=str(exc))


class VideoJobRequest(BaseModel):
    file_id: str
    mode: str = "quality"  # quality | target
    crf: int = 23
    target_mb: float | None = None
    height: int | None = None
    fps: int | None = None
    codec: str = "H.264"
    audio_mode: str = "copy"
    hardware: str = "Auto"
    preset: str = "medium"


class AudioJobRequest(BaseModel):
    file_id: str
    fmt: str = "MP3"
    bitrate_kbps: int = 128
    channels: str = "keep"
    loudnorm_lufs: float | None = None
    sample_rate: int | None = None


class ScanRequest(BaseModel):
    file_id: str
    n_candidates: int = 40
    format: str = "jpg"


class EveryRequest(BaseModel):
    file_id: str
    interval_s: float = 10.0
    format: str = "jpg"


class CaptureRequest(BaseModel):
    file_id: str
    timestamp_s: float
    format: str = "jpg"
    quality: int | None = None


class StripRequest(BaseModel):
    file_id: str
    count: int = 12
    format: str = "jpg"


class ZipRequest(BaseModel):
    file_ids: list[str]


class LoudnessRequest(BaseModel):
    file_id: str


class BatchRequest(BaseModel):
    file_ids: list[str] = Field(min_length=1)
    profile: str
    hardware: str = "Auto"


@app.get("/favicon.ico")
def favicon():
    return Response(status_code=204)


@app.get("/api/health")
def health():
    return svc.engine_info()


@app.post("/api/files")
async def upload_file(request: Request, file: UploadFile = File(...)):
    sid = _session_id(request)
    dest, safe_name = svc.STORE.new_upload_path(file.filename or "upload")
    max_bytes = _max_upload_bytes()
    total = 0
    try:
        with dest.open("wb") as out:
            while True:
                chunk = await file.read(_UPLOAD_CHUNK_BYTES)
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise HTTPException(
                        status_code=413,
                        detail=f"Upload exceeds {max_bytes // (1 << 20)} MB limit.",
                    )
                out.write(chunk)
        if total == 0:
            raise HTTPException(status_code=400, detail="Empty upload.")
    except Exception:
        dest.unlink(missing_ok=True)
        raise
    file_id = svc.STORE.register(dest, safe_name, session_id=sid)
    return {"file_id": file_id, "name": safe_name}


@app.get("/api/files/{file_id}/info")
def file_info(file_id: str, request: Request):
    try:
        return svc.media_info_dict(file_id, session_id=_session_id(request))
    except KeyError as exc:
        raise _not_found(exc)
    except FFmpegError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


def _serve(file_id: str, download: bool, session_id: str | None) -> FileResponse:
    try:
        entry = svc.STORE.get(file_id, session_id=session_id)
    except KeyError as exc:
        raise _not_found(exc)
    path = Path(entry["path"])
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    disposition = "attachment" if download else "inline"
    safe_name = svc.STORE._safe_name(entry["name"])
    return FileResponse(
        path, media_type=media_type,
        headers={"Content-Disposition": f'{disposition}; filename="{safe_name}"'})


@app.get("/api/files/{file_id}/content")
def file_content(file_id: str, request: Request):
    return _serve(file_id, download=False, session_id=_session_id(request))


@app.get("/api/files/{file_id}/download")
def file_download(file_id: str, request: Request):
    return _serve(file_id, download=True, session_id=_session_id(request))


@app.get("/api/files/{file_id}/frame")
def file_frame(file_id: str, request: Request, timestamp: float = Query(0.0, ge=0),
               format: str = "jpg", quality: int | None = None):
    try:
        path = svc.frame_at_path(
            file_id, timestamp, format, quality, session_id=_session_id(request)
        )
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    media_type = mimetypes.guess_type(path.name)[0] or "image/jpeg"
    return FileResponse(path, media_type=media_type)


def _start_or_404(make) -> dict:
    try:
        job = make()
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    return job.snapshot()


@app.post("/api/jobs/video")
def video_job(req: VideoJobRequest, request: Request):
    params = req.model_dump()
    file_id = params.pop("file_id")
    sid = _session_id(request)
    return _start_or_404(lambda: svc.create_video_job(file_id, params, session_id=sid))


@app.post("/api/jobs/audio")
def audio_job(req: AudioJobRequest, request: Request):
    params = req.model_dump()
    file_id = params.pop("file_id")
    sid = _session_id(request)
    return _start_or_404(lambda: svc.create_audio_job(file_id, params, session_id=sid))


@app.post("/api/jobs/frames/scan")
def scan_job(req: ScanRequest, request: Request):
    sid = _session_id(request)
    return _start_or_404(
        lambda: svc.create_scan_job(
            req.file_id, req.n_candidates, req.format, session_id=sid
        ))


@app.post("/api/jobs/frames/every")
def every_job(req: EveryRequest, request: Request):
    sid = _session_id(request)
    return _start_or_404(
        lambda: svc.create_every_job(
            req.file_id, req.interval_s, req.format, session_id=sid
        ))


@app.post("/api/jobs/batch")
def batch_job(req: BatchRequest, request: Request):
    sid = _session_id(request)
    return _start_or_404(
        lambda: svc.create_batch_job(
            req.file_ids, req.profile, req.hardware, session_id=sid
        ))


@app.post("/api/frames/capture")
def frames_capture(req: CaptureRequest, request: Request):
    try:
        file_id = svc.capture_frame_file(
            req.file_id, req.timestamp_s, req.format, req.quality,
            session_id=_session_id(request),
        )
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    return {"file_id": file_id}


@app.post("/api/frames/strip")
def frames_strip(req: StripRequest, request: Request):
    try:
        ids = svc.strip_frame_ids(
            req.file_id, req.count, req.format, session_id=_session_id(request)
        )
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    return {"file_ids": ids}


@app.post("/api/frames/zip")
def frames_zip(req: ZipRequest, request: Request):
    try:
        file_id = svc.zip_frame_files(req.file_ids, session_id=_session_id(request))
    except KeyError as exc:
        raise _not_found(exc)
    return {"file_id": file_id}


@app.post("/api/audio/loudness")
def audio_loudness(req: LoudnessRequest, request: Request):
    try:
        return svc.analyze_loudness(req.file_id, session_id=_session_id(request))
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))


@app.post("/api/sample")
def sample(request: Request):
    try:
        file_id = svc.sample_clip()
        return svc.media_info_dict(file_id, session_id=_session_id(request))
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))


@app.post("/api/workspace/clear")
def clear_workspace(request: Request):
    temp_bytes = svc.clear_workspace(session_id=_session_id(request))
    return {"temp_bytes": temp_bytes}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str, request: Request):
    try:
        return svc.get_job(job_id, session_id=_session_id(request)).snapshot()
    except KeyError as exc:
        raise _not_found(exc)


@app.post("/api/jobs/{job_id}/cancel")
def job_cancel(job_id: str, request: Request):
    try:
        job = svc.get_job(job_id, session_id=_session_id(request))
    except KeyError as exc:
        raise _not_found(exc)
    job.cancel_event.set()
    return job.snapshot()


@app.get("/api/jobs/{job_id}/events")
async def job_events(job_id: str, request: Request):
    try:
        job = svc.get_job(job_id, session_id=_session_id(request))
    except KeyError as exc:
        raise _not_found(exc)

    async def stream():
        last = None
        last_heartbeat = 0.0
        for _ in range(3600 * 4):  # up to ~1h at 0.25s polls
            snap = job.snapshot()
            payload = json.dumps(snap, default=str)
            if payload != last:
                yield f"data: {payload}\n\n"
                last = payload
            if snap["status"] in svc.FINAL_STATUSES:
                break
            # Heartbeat comment so proxies (Vercel rewrite target) don't kill
            # the stream while an encode is silent.
            now = time.monotonic()
            if now - last_heartbeat >= 15.0:
                yield ": ping\n\n"
                last_heartbeat = now
            await asyncio.sleep(0.25)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})


# Serve the built React app (production single-origin) when present.
_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if _DIST.is_dir():
    app.mount("/", StaticFiles(directory=_DIST, html=True), name="frontend")
