"""FastAPI integration tests against a tiny generated clip (ffmpeg-gated)."""
import io
import shutil
import subprocess
import time

import pytest
from fastapi.testclient import TestClient

from backend.main import app

pytestmark = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe not on PATH",
)


@pytest.fixture(scope="module")
def client():
    return TestClient(app)


@pytest.fixture(scope="module")
def clip_bytes(tmp_path_factory):
    path = tmp_path_factory.mktemp("clip") / "tiny clip.mp4"
    subprocess.run(
        [shutil.which("ffmpeg"), "-y",
         "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=25",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
         "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
         "-c:a", "aac", "-shortest", str(path)],
        check=True, capture_output=True,
    )
    return path.read_bytes()


def _upload(client, name, data):
    r = client.post("/api/files", files={"file": (name, io.BytesIO(data))})
    assert r.status_code == 200, r.text
    return r.json()["file_id"]


def test_health_shape(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ffmpeg"] and body["ffprobe"]
    assert "temp_bytes" in body and "encoders" in body


def test_upload_and_inspect(client, clip_bytes):
    fid = _upload(client, "tiny clip.mp4", clip_bytes)
    r = client.get(f"/api/files/{fid}/info")
    assert r.status_code == 200, r.text
    info = r.json()
    assert info["video"]["width"] == 320 and info["video"]["height"] == 240
    assert info["audio"]["codec"] == "aac"
    assert info["duration_s"] == pytest.approx(2.0, abs=0.5)


def test_inspect_unknown_file_404(client):
    assert client.get("/api/files/deadbeefdeadbeef/info").status_code == 404


def test_corrupt_upload_info_422(client):
    fid = _upload(client, "corrupt.mp4", b"not a video" * 100)
    assert client.get(f"/api/files/{fid}/info").status_code == 422


def test_frame_capture(client, clip_bytes):
    fid = _upload(client, "tiny clip.mp4", clip_bytes)
    r = client.post("/api/frames/capture",
                    json={"file_id": fid, "timestamp_s": 1.0, "format": "jpg"})
    assert r.status_code == 200, r.text
    img = client.get(f"/api/files/{r.json()['file_id']}/content")
    assert img.status_code == 200
    assert img.content[:2] == b"\xff\xd8"  # JPEG magic


def test_video_job_end_to_end(client, clip_bytes):
    fid = _upload(client, "tiny clip.mp4", clip_bytes)
    r = client.post("/api/jobs/video", json={
        "file_id": fid, "mode": "quality", "crf": 35, "height": 120,
        "codec": "H.264", "audio_mode": "copy", "preset": "ultrafast"})
    assert r.status_code == 200, r.text
    job_id = r.json()["id"]
    deadline = time.time() + 180
    while time.time() < deadline:
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in ("done", "failed", "cancelled"):
            break
        time.sleep(0.3)
    assert job["status"] == "done", job.get("error")
    out = client.get(f"/api/files/{job['result']['output_file_id']}/info").json()
    assert out["video"]["height"] == 120


def test_clear_workspace_invalidates_files(client, clip_bytes):
    fid = _upload(client, "tiny clip.mp4", clip_bytes)
    assert client.post("/api/workspace/clear").status_code == 200
    assert client.get(f"/api/files/{fid}/info").status_code == 404
