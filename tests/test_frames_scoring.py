import numpy as np
import pytest

from core.frames import WEIGHTS, sample_timestamps, score_frame


def _checkerboard(size=240, cell=12):
    img = np.zeros((size, size, 3), dtype=np.uint8)
    for y in range(size):
        for x in range(size):
            if (x // cell + y // cell) % 2 == 0:
                img[y, x] = (200, 200, 200)
            else:
                img[y, x] = (40, 40, 40)
    return img


def test_flat_dark_frame_scores_low():
    flat = np.full((120, 160, 3), 15, dtype=np.uint8)  # near-black, no detail
    sharp, bright, edges, score = score_frame(flat)
    assert bright == pytest.approx(15, abs=1)
    assert edges == pytest.approx(0, abs=0.01)
    assert score < 25


def test_checkerboard_scores_higher():
    _, _, _, flat_score = score_frame(np.full((120, 160, 3), 135, dtype=np.uint8))
    sharp, bright, edges, score = score_frame(_checkerboard())
    assert sharp > 100
    assert edges > 0.02
    assert score > flat_score


def test_weights_sum_to_one():
    assert sum(WEIGHTS.values()) == pytest.approx(1.0)


def test_sample_timestamps_bounds():
    ts = sample_timestamps(100.0, 10)
    assert len(ts) == 10
    assert ts[0] == pytest.approx(5.0)
    assert ts[-1] == pytest.approx(95.0)
    assert all(5.0 <= t <= 95.0 for t in ts)
    assert all(b > a for a, b in zip(ts, ts[1:]))


def test_sample_timestamps_single_and_invalid():
    assert sample_timestamps(100.0, 1) == [50.0]
    with pytest.raises(ValueError):
        sample_timestamps(100.0, 0)
