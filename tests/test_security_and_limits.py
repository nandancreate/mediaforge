"""Targeted tests for security, limits, session isolation, and cancellation."""
import io
import shutil
import subprocess
import threading

import pytest
from fastapi.testclient import TestClient

from backend.main import app
from backend.services.ffmpeg_service import STORE
from core.ffmpeg_runner import JobCancelled
from core.frames import extract_every_n_seconds, pick_best_frames


def test_extract_every_n_seconds_rejects_bad_format(tmp_path):
    with pytest.raises(ValueError):
        extract_every_n_seconds(tmp_path / "dummy.mp4", 1.0, tmp_path / "out", fmt="mp4")


@pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe not on PATH",
)
def test_pick_best_frames_respects_cancel_event(tmp_path):
    clip = tmp_path / "tiny.mp4"
    subprocess.run(
        [
            shutil.which("ffmpeg"), "-y",
            "-f", "lavfi", "-i", "testsrc=duration=1:size=160x120:rate=10",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            str(clip),
        ],
        check=True,
        capture_output=True,
    )
    ev = threading.Event()
    ev.set()
    with pytest.raises(JobCancelled):
        pick_best_frames(clip, tmp_path / "frames", cancel_event=ev)


def test_upload_exceeding_max_mb_returns_413(monkeypatch):
    monkeypatch.setenv("MEDIAFORGE_MAX_UPLOAD_MB", "1")
    before = set(STORE.upload_dir.iterdir())
    client = TestClient(app)
    payload = b"x" * ((1 << 20) + 1024)

    r = client.post("/api/files", files={"file": ("too_big.bin", io.BytesIO(payload))})
    assert r.status_code == 413
    assert set(STORE.upload_dir.iterdir()) == before


def test_session_isolation_blocks_cross_session_access_and_clear():
    client_a = TestClient(app)
    client_b = TestClient(app)

    r = client_a.post("/api/files", files={"file": ("a.bin", io.BytesIO(b"hello session a"))})
    assert r.status_code == 200, r.text
    fid = r.json()["file_id"]

    assert client_b.get(f"/api/files/{fid}/info").status_code == 404
    assert client_b.post("/api/workspace/clear").status_code == 200
    assert client_a.get(f"/api/files/{fid}/content").status_code == 200

    # Clean up client A's file
    assert client_a.post("/api/workspace/clear").status_code == 200


def test_content_disposition_sanitizes_quotes():
    client = TestClient(app)
    r = client.post("/api/files", files={"file": ('bad"name.mp4', io.BytesIO(b"dummy"))})
    assert r.status_code == 200, r.text
    fid = r.json()["file_id"]

    dl = client.get(f"/api/files/{fid}/download")
    assert dl.status_code == 200
    cd = dl.headers.get("content-disposition", "")
    assert cd.startswith('attachment; filename="') and cd.endswith('"')
    filename_part = cd[len('attachment; filename="'):-1]
    assert '"' not in filename_part

    client.post("/api/workspace/clear")
