import pytest

from core.video import compute_target_bitrates


def test_target_bitrate_math_exact():
    # 5 MiB over 60 s, silent: total = 5*8*1048576/60/1000*0.98
    est = compute_target_bitrates(5.0, 60.0, 0.0)
    assert est["total_kbps"] == pytest.approx(685.07, abs=0.5)
    assert est["video_kbps"] == pytest.approx(est["total_kbps"])


def test_target_bitrate_subtracts_audio():
    est = compute_target_bitrates(10.0, 60.0, 128.0)
    assert est["video_kbps"] == pytest.approx(est["total_kbps"] - 128.0)
    assert est["audio_kbps"] == 128.0


def test_target_bitrate_scaling():
    # Double the target at same duration -> double the budget.
    a = compute_target_bitrates(10.0, 300.0, 0.0)["total_kbps"]
    b = compute_target_bitrates(20.0, 300.0, 0.0)["total_kbps"]
    assert b == pytest.approx(2 * a)


@pytest.mark.parametrize("target,dur,audio", [
    (0.01, 3600.0, 128.0),   # audio alone busts the budget
    (1.0, 0.0, 0.0),         # unknown duration
    (1.0, -5.0, 0.0),
])
def test_target_bitrate_rejects(target, dur, audio):
    with pytest.raises(ValueError):
        compute_target_bitrates(target, dur, audio)
