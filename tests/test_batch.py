"""Batch processing and two-pass compression tests (ffmpeg-gated)."""
import shutil
import subprocess
import zipfile

import pytest

from core.batch import run_batch, zip_files
from core.video import compress_video

pytestmark = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe not on PATH",
)


def _make_video(path, duration=2):
    subprocess.run(
        [
            shutil.which("ffmpeg"), "-y",
            "-f", "lavfi", "-i", f"testsrc=duration={duration}:size=320x240:rate=25",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest", str(path),
        ],
        check=True,
        capture_output=True,
    )
    return path


def _make_wav(path, duration=1):
    subprocess.run(
        [
            shutil.which("ffmpeg"), "-y",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration}",
            str(path),
        ],
        check=True,
        capture_output=True,
    )
    return path


def test_zip_files_dedupes_basenames(tmp_path):
    dir_a = tmp_path / "a"
    dir_b = tmp_path / "b"
    dir_a.mkdir()
    dir_b.mkdir()
    f1 = dir_a / "name.txt"
    f2 = dir_b / "name.txt"
    f1.write_text("first", encoding="utf-8")
    f2.write_text("second", encoding="utf-8")

    out_zip = zip_files([f1, f2], tmp_path / "bundle.zip")
    with zipfile.ZipFile(out_zip, "r") as zf:
        assert sorted(zf.namelist()) == ["name.txt", "name_2.txt"]
        assert zf.read("name.txt") == b"first"
        assert zf.read("name_2.txt") == b"second"


def test_run_batch_skips_missing_stream(tmp_path):
    video = _make_video(tmp_path / "clip.mp4", duration=1)
    audio_only = _make_wav(tmp_path / "tone.wav", duration=1)
    out_dir = tmp_path / "batch_out"

    results = run_batch([video, audio_only], "Small 480p (CRF 28)", out_dir)
    assert len(results) == 2
    assert results[0]["status"] == "done", results[0].get("error")
    assert results[1]["status"] == "skipped"


def test_compress_video_two_pass_target_size(tmp_path):
    src = _make_video(tmp_path / "src.mp4", duration=2)
    out_path = tmp_path / "out" / "compressed.mp4"

    out, _warnings = compress_video(
        src,
        out_path,
        mode="target",
        target_mb=0.5,
        codec="H.264",
        audio_mode="strip",
        preset="ultrafast",
    )
    assert out.is_file() and out.stat().st_size > 0
    assert list(out.parent.glob("*.passlog*")) == []
