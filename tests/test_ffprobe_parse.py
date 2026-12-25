from core.ffmpeg_runner import parse_ffprobe

DATA = {
    "format": {
        "format_name": "mov,mp4,m4a,3gp,3g2,mj2",
        "duration": "375.304127",
        "size": "10940863",
        "bit_rate": "233215",
    },
    "streams": [
        {"codec_type": "video", "codec_name": "h264", "profile": "High",
         "width": 1280, "height": 720, "avg_frame_rate": "60/1",
         "pix_fmt": "yuv420p", "bit_rate": "92101"},
        {"codec_type": "audio", "codec_name": "aac", "sample_rate": "44100",
         "channels": 2, "bit_rate": "127999"},
        {"codec_type": "subtitle", "codec_name": "subrip"},
    ],
}


def test_parse_full():
    info = parse_ffprobe(DATA, "village.mp4")
    assert info.format_name.startswith("mov,mp4")
    assert abs(info.duration_s - 375.304) < 0.01
    assert info.size_bytes == 10940863
    assert info.bit_rate_bps == 233215
    assert info.video.codec == "h264"
    assert (info.video.width, info.video.height) == (1280, 720)
    assert info.video.fps == 60.0
    assert info.video.pix_fmt == "yuv420p"
    assert info.audio.codec == "aac"
    assert info.audio.sample_rate == 44100
    assert info.audio.channels == 2
    assert info.has_video and info.has_audio


def test_parse_fractional_fps():
    data = {"format": {}, "streams": [
        {"codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080,
         "avg_frame_rate": "30000/1001"}]}
    info = parse_ffprobe(data, "x.mp4")
    assert abs(info.video.fps - 29.97) < 0.01


def test_parse_audio_only_and_missing_fields():
    data = {"format": {"duration": "12.5"}, "streams": [
        {"codec_type": "audio", "codec_name": "mp3", "sample_rate": "48000", "channels": 1}]}
    info = parse_ffprobe(data, "a.mp3")
    assert info.video is None and not info.has_video
    assert info.audio.channels == 1
    assert info.bit_rate_bps is None
    assert info.raw is data


def test_parse_zero_fps():
    data = {"format": {}, "streams": [
        {"codec_type": "video", "codec_name": "h264", "avg_frame_rate": "0/0"}]}
    assert parse_ffprobe(data, "x.mp4").video.fps is None
