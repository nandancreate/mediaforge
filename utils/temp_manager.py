"""Session-scoped workspace for uploads/outputs.

One TemporaryDirectory per Streamlit session (held in st.session_state by the
UI layer). Every upload/output lives under it, so nothing orphans files on
disk and 'Clear Workspace' is a single rmtree + recreate.
"""
from __future__ import annotations

import atexit
import shutil
import tempfile
from pathlib import Path


def _safe_name(name: str) -> str:
    # Basename only (blocks traversal); spaces/unicode are fine: every FFmpeg
    # call uses an argv list, never a shell string.
    cleaned = Path(name).name.strip() or "upload"
    return cleaned


class Workspace:
    def __init__(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="mediaforge-"))
        self._seen: dict[tuple[str, int], Path] = {}
        self._reset_dirs()
        atexit.register(self.cleanup)

    def _reset_dirs(self) -> None:
        self.input_dir = self.root / "input"
        self.output_dir = self.root / "output"
        self.frames_dir = self.root / "frames"
        self.batch_dir = self.root / "batch"
        for d in (self.input_dir, self.output_dir, self.frames_dir, self.batch_dir):
            d.mkdir(parents=True, exist_ok=True)

    def save_upload(self, uploaded) -> Path:
        """Persist a Streamlit UploadedFile once; reuse on Streamlit reruns."""
        data = uploaded.getvalue()
        key = (uploaded.name, len(data))
        if key in self._seen and self._seen[key].exists():
            return self._seen[key]
        path = self.input_dir / _safe_name(uploaded.name)
        if path.exists() and path.stat().st_size != len(data):
            stem, suffix = path.stem, path.suffix
            n = 1
            while path.exists() and path.stat().st_size != len(data):
                path = self.input_dir / f"{stem}_{n}{suffix}"
                n += 1
        if not path.exists() or path.stat().st_size != len(data):
            path.write_bytes(data)
        self._seen[key] = path
        return path

    def output_path(self, filename: str, subdir: str = "") -> Path:
        folder = self.output_dir / subdir if subdir else self.output_dir
        folder.mkdir(parents=True, exist_ok=True)
        return folder / _safe_name(filename)

    def clear(self) -> None:
        self._seen.clear()
        shutil.rmtree(self.root, ignore_errors=True)
        self.root = Path(tempfile.mkdtemp(prefix="mediaforge-"))
        self._reset_dirs()

    def cleanup(self) -> None:
        shutil.rmtree(self.root, ignore_errors=True)
