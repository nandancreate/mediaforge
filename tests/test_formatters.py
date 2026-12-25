import pytest

from utils.formatters import (
    format_bitrate,
    format_bytes,
    format_duration,
    format_timestamp,
    parse_timestamp,
    savings_pct,
)


def test_parse_timestamp_variants():
    assert parse_timestamp("00:01:23.500") == 83.5
    assert parse_timestamp("01:23") == 83.0
    assert parse_timestamp("1:23.25") == 83.25
    assert parse_timestamp("83.5") == 83.5
    assert parse_timestamp(" 90 ") == 90.0
    assert parse_timestamp("2:00:00") == 7200.0


@pytest.mark.parametrize("bad", ["", "banana", "1:2:3:4", "12:ab", "-5"])
def test_parse_timestamp_rejects(bad):
    with pytest.raises(ValueError):
        parse_timestamp(bad)


def test_format_roundtrip():
    assert format_timestamp(83.5) == "00:01:23.500"
    assert format_timestamp(0) == "00:00:00.000"
    assert format_timestamp(parse_timestamp("01:02:03.250")) == "01:02:03.250"


def test_format_bytes():
    assert format_bytes(0) == "0 B"
    assert format_bytes(512) == "512 B"
    assert format_bytes(2048) == "2.00 KiB"
    assert format_bytes(5 * 1024 * 1024).startswith("5.00")


def test_format_bitrate_and_duration():
    assert format_bitrate(None) == "—"
    assert format_bitrate(128_000) == "128 kb/s"
    assert format_bitrate(2_500_000) == "2.50 Mb/s"
    assert format_duration(65) == "1:05"
    assert format_duration(3661) == "1:01:01"
    assert format_duration(None) == "—"


def test_savings_pct():
    assert savings_pct(100, 25) == 75.0
    assert savings_pct(100, 100) == 0.0
    assert savings_pct(0, 50) == 0.0
