"""MediaForge FastAPI server.

Run:  uvicorn backend.main:app --port 8000
Binds the React build from frontend/dist when present (single-origin app).
"""
from __future__ import annotations

import asyncio
import json
import mimetypes
import time
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from backend.services import ffmpeg_service as svc
from core.ffmpeg_runner import FFmpegError

app = FastAPI(title="MediaForge API", version="2.0.0")
app.add_middleware(
    CORSMiddleware, allow_origins=["*"],
    allow_methods=["*"], allow_headers=["*"],
)


@app.middleware("http")
async def no_cache_html(request, call_next):
    # index.html references content-hashed assets; a cached stale index would
    # point at deleted bundles and white-screen. Never cache HTML.
    response = await call_next(request)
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
async def upload_file(file: UploadFile = File(...)):
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty upload.")
    file_id = svc.STORE.save_upload(file.filename or "upload", data)
    return {"file_id": file_id, "name": file.filename}


@app.get("/api/files/{file_id}/info")
def file_info(file_id: str):
    try:
        return svc.media_info_dict(file_id)
    except KeyError as exc:
        raise _not_found(exc)
    except FFmpegError as exc:
        raise HTTPException(status_code=422, detail=str(exc))


def _serve(file_id: str, download: bool) -> FileResponse:
    try:
        entry = svc.STORE.get(file_id)
    except KeyError as exc:
        raise _not_found(exc)
    path = Path(entry["path"])
    media_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    disposition = "attachment" if download else "inline"
    return FileResponse(
        path, media_type=media_type,
        headers={"Content-Disposition": f'{disposition}; filename="{entry["name"]}"'})


@app.get("/api/files/{file_id}/content")
def file_content(file_id: str):
    return _serve(file_id, download=False)


@app.get("/api/files/{file_id}/download")
def file_download(file_id: str):
    return _serve(file_id, download=True)


@app.get("/api/files/{file_id}/frame")
def file_frame(file_id: str, timestamp: float = Query(0.0, ge=0),
               format: str = "jpg", quality: int | None = None):
    try:
        path = svc.frame_at_path(file_id, timestamp, format, quality)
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
def video_job(req: VideoJobRequest):
    params = req.model_dump()
    file_id = params.pop("file_id")
    return _start_or_404(lambda: svc.create_video_job(file_id, params))


@app.post("/api/jobs/audio")
def audio_job(req: AudioJobRequest):
    params = req.model_dump()
    file_id = params.pop("file_id")
    return _start_or_404(lambda: svc.create_audio_job(file_id, params))


@app.post("/api/jobs/frames/scan")
def scan_job(req: ScanRequest):
    return _start_or_404(
        lambda: svc.create_scan_job(req.file_id, req.n_candidates, req.format))


@app.post("/api/jobs/frames/every")
def every_job(req: EveryRequest):
    return _start_or_404(
        lambda: svc.create_every_job(req.file_id, req.interval_s, req.format))


@app.post("/api/jobs/batch")
def batch_job(req: BatchRequest):
    return _start_or_404(
        lambda: svc.create_batch_job(req.file_ids, req.profile, req.hardware))


@app.post("/api/frames/capture")
def frames_capture(req: CaptureRequest):
    try:
        file_id = svc.capture_frame_file(req.file_id, req.timestamp_s,
                                         req.format, req.quality)
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    return {"file_id": file_id}


@app.post("/api/frames/strip")
def frames_strip(req: StripRequest):
    try:
        ids = svc.strip_frame_ids(req.file_id, req.count, req.format)
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    return {"file_ids": ids}


@app.post("/api/frames/zip")
def frames_zip(req: ZipRequest):
    try:
        file_id = svc.zip_frame_files(req.file_ids)
    except KeyError as exc:
        raise _not_found(exc)
    return {"file_id": file_id}


@app.post("/api/audio/loudness")
def audio_loudness(req: LoudnessRequest):
    try:
        return svc.analyze_loudness(req.file_id)
    except KeyError as exc:
        raise _not_found(exc)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))


@app.post("/api/sample")
def sample():
    try:
        file_id = svc.sample_clip()
        return svc.media_info_dict(file_id)
    except (FFmpegError, ValueError) as exc:
        raise HTTPException(status_code=422, detail=str(exc))


@app.post("/api/workspace/clear")
def clear_workspace():
    svc.STORE.clear()
    svc.JOBS.clear()
    return {"temp_bytes": 0}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    try:
        return svc.get_job(job_id).snapshot()
    except KeyError as exc:
        raise _not_found(exc)


@app.post("/api/jobs/{job_id}/cancel")
def job_cancel(job_id: str):
    try:
        job = svc.get_job(job_id)
    except KeyError as exc:
        raise _not_found(exc)
    job.cancel_event.set()
    return job.snapshot()


@app.get("/api/jobs/{job_id}/events")
async def job_events(job_id: str):
    try:
        job = svc.get_job(job_id)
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
