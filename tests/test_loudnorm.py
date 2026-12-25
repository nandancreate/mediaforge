"""Two-pass loudnorm: output must land near the target LUFS."""
import shutil
import subprocess

import pytest

from core.audio import analyze_loudness, transcode_audio

pytestmark = pytest.mark.skipif(
    shutil.which("ffmpeg") is None or shutil.which("ffprobe") is None,
    reason="ffmpeg/ffprobe not on PATH",
)


@pytest.fixture(scope="module")
def tone_wav(tmp_path_factory):
    path = tmp_path_factory.mktemp("loud") / "tone.wav"
    # Quiet-ish 440 Hz tone, ~-31 LUFS integrated: needs real gain to hit -16.
    subprocess.run(
        [shutil.which("ffmpeg"), "-y", "-f", "lavfi",
         "-i", "sine=frequency=440:duration=3", "-af", "volume=0.03",
         "-c:a", "pcm_s16le", str(path)],
        check=True, capture_output=True,
    )
    return path


def test_two_pass_loudnorm_hits_target(tmp_path, tone_wav):
    before = analyze_loudness(tone_wav, -16.0)["input_i"]
    out = transcode_audio(tone_wav, tmp_path / "out.wav", fmt="WAV (lossless)",
                          loudnorm_lufs=-16.0)
    after = analyze_loudness(out, -16.0)["input_i"]
    assert after == pytest.approx(-16.0, abs=1.0), f"before={before} after={after}"


def test_transcode_mono_mp3_without_loudnorm(tmp_path, tone_wav):
    from core.ffmpeg_runner import probe_media

    out = transcode_audio(tone_wav, tmp_path / "out.mp3", fmt="MP3",
                          bitrate_kbps=64, channels="mono")
    info = probe_media(out)
    assert info.audio.codec == "mp3"
    assert info.audio.channels == 1
