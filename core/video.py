"""Video compression via FFmpeg. Pure command-building + target-size math."""
from __future__ import annotations

import os
import shutil
from pathlib import Path

from core.ffmpeg_runner import available_encoders, probe_media, run_ffmpeg

CRF_PRESETS: dict[str, int] = {
    "Archive (CRF 18)": 18,
    "Balanced (CRF 23)": 23,
    "Web small (CRF 28)": 28,
}
RESOLUTIONS: dict[str, int | None] = {
    "Keep original": None,
    "1080p": 1080,
    "720p": 720,
    "480p": 480,
}
CPU_PRESETS = ("ultrafast", "superfast", "veryfast", "medium", "slow")
HARDWARE = ("Auto", "CPU (libx264/libx265)", "NVIDIA NVENC", "Apple VideoToolbox", "Intel QSV")

# libsvtav1 preset scale is numeric 0 (slowest)..13 (fastest)
_SVT_PRESETS = {"ultrafast": 10, "superfast": 8, "veryfast": 6, "medium": 4, "slow": 2}


def _encoder_threads() -> int:
    """Thread cap for software encoders.

    Defaults to min(4, CPUs) locally; deployments on small shared instances
    set MEDIAFORGE_FFMPEG_THREADS=1 (see render.yaml) to keep the API
    responsive and memory low while an encode saturates the CPU.
    """
    raw = os.environ.get("MEDIAFORGE_FFMPEG_THREADS", "").strip()
    try:
        return max(1, int(raw))
    except ValueError:
        return max(1, min(4, os.cpu_count() or 2))


def resolve_hardware(hardware: str, encoders: set[str]) -> str:
    """Map 'Auto' (or a missing encoder's request) to a concrete backend."""
    if hardware == "Auto":
        if "h264_nvenc" in encoders and shutil.which("nvidia-smi"):
            return "NVIDIA NVENC"
        if "h264_videotoolbox" in encoders and shutil.which("xcrun"):
            return "Apple VideoToolbox"
        return "CPU (libx264/libx265)"
    return hardware


def compute_target_bitrates(
    target_mb: float, duration_s: float, audio_kbps: float, safety: float = 0.98
) -> dict[str, float]:
    """Video bitrate (kb/s) needed to land near `target_mb` for this duration.

    total_bits = target_MiB * 8 * 1024 * 1024;  kb/s uses decimal k=1000.
    A 2% safety margin absorbs container overhead.
    """
    if duration_s <= 0:
        raise ValueError("Duration unknown; cannot compute a target bitrate.")
    total_kbps = target_mb * 8 * 1024 * 1024 / duration_s / 1000 * safety
    video_kbps = total_kbps - audio_kbps
    if video_kbps < 30:
        raise ValueError(
            f"Target {target_mb:g} MB is too small for a {duration_s:.0f}s clip "
            f"with {audio_kbps:.0f} kb/s audio. Increase the target size or strip audio."
        )
    return {"total_kbps": total_kbps, "video_kbps": video_kbps, "audio_kbps": audio_kbps}


def _video_codec_args(codec: str, hardware: str, mode: str, crf: int,
                      video_kbps: float | None, preset: str,
                      encoders: set[str], warnings: list[str]) -> tuple[list[str], bool]:
    """Returns (args, is_cpu_encoder). CPU target-mode uses two-pass ABR."""
    hardware = resolve_hardware(hardware, encoders)
    want_h265 = codec == "H.265"
    want_av1 = codec == "AV1"
    is_nvenc = hardware == "NVIDIA NVENC"
    is_vt = hardware == "Apple VideoToolbox"
    is_qsv = hardware == "Intel QSV"
    if mode == "target":
        rate = ["-b:v", f"{video_kbps:.0f}k", "-maxrate", f"{video_kbps:.0f}k",
                "-bufsize", f"{video_kbps * 2:.0f}k"]
    else:
        rate = ["-crf", str(crf)]

    hw_encoders = {
        "nvenc": "av1_nvenc" if want_av1 else ("hevc_nvenc" if want_h265 else "h264_nvenc"),
        "vt": "hevc_videotoolbox" if want_h265 else "h264_videotoolbox",
        "qsv": "av1_qsv" if want_av1 else ("hevc_qsv" if want_h265 else "h264_qsv"),
    }
    if is_nvenc:
        enc = hw_encoders["nvenc"]
        if enc in encoders and shutil.which("nvidia-smi"):
            q = ["-cq", str(crf)] if mode == "quality" else rate
            return ["-c:v", enc, "-preset", "p4", *q], False
        if enc in encoders:
            warnings.append(f"{enc} is compiled in but no NVIDIA driver was found "
                            "(nvidia-smi not on PATH); fell back to CPU encoding.")
        else:
            warnings.append(f"{enc} not available in this ffmpeg build; fell back to CPU encoding.")
        is_nvenc = False
    if is_vt:
        enc = hw_encoders["vt"]
        if want_av1:
            warnings.append("VideoToolbox has no AV1 encoder; fell back to CPU encoding.")
        elif enc in encoders:
            if mode == "quality":
                # VideoToolbox has no CRF; -q:v is 0-100 (higher = better).
                q = ["-q:v", str(max(10, min(95, round(100 - crf * 1.5))))]
            else:
                q = rate
            return ["-c:v", enc, *q], False
        else:
            warnings.append(f"{enc} not available in this ffmpeg build; fell back to CPU encoding.")
        is_vt = False
    if is_qsv:
        enc = hw_encoders["qsv"]
        if enc in encoders:
            q = ["-global_quality", str(crf)] if mode == "quality" else rate
            return ["-c:v", enc, "-preset", "medium", *q], False
        warnings.append(f"{enc} not available in this ffmpeg build; fell back to CPU encoding.")
        is_qsv = False
    if want_av1:
        if "libsvtav1" in encoders:
            threads = _encoder_threads()
            return ["-c:v", "libsvtav1", "-preset", str(_SVT_PRESETS.get(preset, 4)),
                    "-threads", str(threads), "-svtav1-params", f"lp={threads}", *rate], True
        warnings.append("libsvtav1 not available (slow libaom fallback avoided); encoding H.265 instead.")
        want_h265 = True
    enc = "libx265" if want_h265 else "libx264"
    if enc not in encoders and encoders:
        warnings.append(f"{enc} not available; falling back to libx264.")
        want_h265 = False
        enc = "libx264"
    args = ["-c:v", enc, "-preset", preset, "-threads", str(_encoder_threads()), *rate]
    if want_h265:
        args += ["-tag:v", "hvc1"]  # QuickTime/Apple compatibility in MP4
    return args, True


def compress_video(
    input_path: str | Path,
    output_path: str | Path,
    *,
    mode: str = "quality",          # "quality" (CRF) | "target" (file size)
    crf: int = 23,
    target_mb: float | None = None,
    height: int | None = None,
    codec: str = "H.264",
    audio_mode: str = "copy",       # copy | aac128 | strip
    hardware: str = HARDWARE[0],
    preset: str = "medium",
    fps: int | None = None,
    progress_cb=None,
    cancel_event=None,
) -> tuple[Path, list[str]]:
    """Transcode with FFmpeg. Returns (output_path, warnings). Raises FFmpegError."""
    info = probe_media(input_path)
    warnings: list[str] = []
    encoders = available_encoders()

    video_kbps: float | None = None
    if mode == "target":
        if target_mb is None or info.duration_s is None:
            raise ValueError("Target-size mode needs a target MB and a probed duration.")
        if not info.has_audio or audio_mode == "strip":
            audio_kbps = 0.0
        elif audio_mode == "aac128":
            audio_kbps = 128.0
        else:  # copy: budget with the source audio bitrate (fallback 128)
            audio_kbps = (info.audio.bit_rate_bps or 128_000) / 1000
        video_kbps = compute_target_bitrates(target_mb, info.duration_s, audio_kbps)["video_kbps"]

    cmd = ["-y", "-i", str(input_path)]
    filters: list[str] = []
    if height and info.video and info.video.height:
        if height < info.video.height:
            filters.append(f"scale=-2:{height}")  # even width, aspect preserved (incl. portrait)
        else:
            warnings.append(
                f"Source is {info.video.height}p, already at/below the {height}p target; "
                "keeping original resolution (no upscale).")
    if fps:
        filters.append(f"fps={fps}")
    if filters:
        cmd += ["-vf", ",".join(filters)]
    video_args, is_cpu = _video_codec_args(
        codec, hardware, mode, crf, video_kbps, preset, encoders, warnings)
    cmd += video_args

    if audio_mode == "strip" or not info.has_audio:
        if audio_mode != "strip" and not info.has_audio:
            warnings.append("Source has no audio track; output is video-only.")
        audio_args = ["-an"]
    elif audio_mode == "aac128":
        audio_args = ["-c:a", "aac", "-b:a", "128k"]
    else:
        audio_args = ["-c:a", "copy"]
    cmd += audio_args

    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)

    if mode == "target" and is_cpu and video_args[1] in ("libx264", "libx265") and video_kbps:
        # Two-pass ABR: single-pass undershoots badly on easy-to-compress
        # content because the encoder cannot spend bits it does not need.
        # Pass 1 analyzes complexity; pass 2 spends the computed bitrate.
        import os

        base = ["-y", "-i", str(input_path)]
        if "-vf" in cmd:  # reuse the scale filter from the main command
            i = cmd.index("-vf")
            base += ["-vf", cmd[i + 1]]
        rate_args = ["-b:v", f"{video_kbps:.0f}k", "-maxrate", f"{video_kbps:.0f}k",
                     "-bufsize", f"{video_kbps * 2:.0f}k"]
        enc_args = ["-c:v", video_args[1], "-preset", preset,
                    "-threads", str(_encoder_threads()), *rate_args]
        log_prefix = str(out.with_suffix(".passlog"))

        def _scaled(lo: float, hi: float):
            def _cb(frac, elapsed, speed):
                if progress_cb:
                    progress_cb(lo + (hi - lo) * frac if frac is not None else None,
                                elapsed, speed)
            return _cb

        try:
            run_ffmpeg([*base, *enc_args, "-pass", "1", "-passlogfile", log_prefix,
                        "-f", "null", os.devnull],
                       total_duration=info.duration_s, progress_cb=_scaled(0.0, 0.4),
                       cancel_event=cancel_event)
            run_ffmpeg([*base, *enc_args, "-pass", "2", "-passlogfile", log_prefix,
                        *(["-tag:v", "hvc1"] if video_args[1] == "libx265" else []),
                        *audio_args,
                        "-movflags", "+faststart", str(out)],
                       total_duration=info.duration_s, progress_cb=_scaled(0.4, 1.0),
                       cancel_event=cancel_event)
        finally:
            for stale in out.parent.glob(out.with_suffix(".passlog").name + "*"):
                for _attempt in range(5):
                    try:
                        stale.unlink(missing_ok=True)
                        break
                    except OSError:
                        import time as _time
                        _time.sleep(0.05)  # encoder may still be flushing on Windows
    else:
        cmd += ["-movflags", "+faststart", str(out)]
        try:
            run_ffmpeg(cmd, total_duration=info.duration_s, progress_cb=progress_cb,
                       cancel_event=cancel_event)
        except Exception as exc:
            # Hardware encoders can be compiled in yet unusable (no GPU/driver
            # device). Retry once on CPU instead of failing the user's job.
            from core.ffmpeg_runner import FFmpegError, JobCancelled
            if is_cpu or isinstance(exc, JobCancelled) or not isinstance(exc, FFmpegError):
                raise
            warnings.append(
                f"Hardware encoder {video_args[1]} failed ({str(exc)[:120]}...); "
                "retrying with CPU encoding.")
            cpu_args, _ = _video_codec_args(
                codec, "CPU (libx264/libx265)", mode, crf, video_kbps, preset,
                encoders, warnings)
            cut = cmd.index("-c:v")
            head = cmd[:cut]
            retry_cmd = [*head, *cpu_args, *audio_args,
                         "-movflags", "+faststart", str(out)]
            run_ffmpeg(retry_cmd, total_duration=info.duration_s,
                       progress_cb=progress_cb, cancel_event=cancel_event)
    if not out.is_file() or out.stat().st_size == 0:
        from core.ffmpeg_runner import FFmpegError
        raise FFmpegError("ffmpeg finished but produced no output file.")
    return out, warnings
