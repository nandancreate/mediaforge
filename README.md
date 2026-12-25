<div align="center">

# MediaForge

**A fast, honest, studio-grade local media workbench.**

Video compression · Audio optimization · Frame extraction · Batch queue · ffprobe inspector —
wrapped in a precision instrument UI and powered by local FFmpeg. No uploads, no accounts, no "AI" claims.

![Python](https://img.shields.io/badge/Python-3.10%2B-3776AB?style=flat-square&logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?style=flat-square&logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5.6-3178C6?style=flat-square&logo=typescript&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-0.110%2B-009688?style=flat-square&logo=fastapi&logoColor=white)
![FFmpeg](https://img.shields.io/badge/FFmpeg-7.1%2B-007808?style=flat-square&logo=ffmpeg&logoColor=white)
![Tests](https://img.shields.io/badge/tests-34%20passing-22C55E?style=flat-square)

**Live demo:** [mediaforge-nu.vercel.app](https://mediaforge-nu.vercel.app) — fully functional: Vercel frontend → `/api` rewrite → Render backend ([mediaforge-661f.onrender.com](https://mediaforge-661f.onrender.com)) running FastAPI + FFmpeg in Docker. Free-tier note: the Render service sleeps after ~15 min idle, so the first request after a pause can take ~30–60s to wake.

![MediaForge — Video Compressor](docs/images/video.png)

</div>

---

## What it does

| Tool | Purpose |
|---|---|
| **Video Compressor** | CRF quality presets, target-file-size mode (e.g. Discord 10/25 MB), resolution/FPS scaling, H.264 / H.265 / AV1, audio copy · AAC · strip, CPU / NVENC / QSV / VideoToolbox |
| **Audio Optimizer** | MP3 / AAC / Opus / FLAC / WAV, 64–320 kb/s, mono downmix, 44.1/48 kHz, two-pass loudness normalization (−14 / −16 / −24 LUFS), extracts audio from video |
| **Frames** | Manual timestamp capture, filmstrip scrubbing, and an honest OpenCV **Auto Frame Picker** (Laplacian sharpness + Canny edges + exposure — published weights, raw scores shown) |
| **Batch Queue** | One profile applied to many files, sequential processing with per-file status, aggregate savings, download-all ZIP |
| **Inspector** | Container / duration / bitrate, full stream topology, and searchable raw `ffprobe` JSON |

Everything runs on your machine through FFmpeg/ffprobe. The UI is keyboard-first
(`1`–`5` switches tools, `⌘K` opens the command palette, `C` captures a frame),
drags-and-drops anywhere, and shows the live FFmpeg command being generated in
the bottom ribbon — with a streaming stderr log drawer during encodes.

---

## Screenshots

### Video Compressor — before / after curtain

Drag the orange handle to compare the original frame against the compressed preview at the same timestamp.

![Before/after split-curtain compare](docs/images/compare.png)

### Audio Optimizer — waveform, loudness, A/B audition

![Audio waveform with loudness readout](docs/images/audio.png)

### Frames — Auto Frame Picker with transparent scores

Every candidate shows *why* it ranked where it did: sharpness, luma, and edge-detail micro-meters.

![Top-6 scored frame candidates](docs/images/frames.png)

### Batch Queue

![Batch queue with per-file status and size deltas](docs/images/batch.png)

### Inspector

![ffprobe metric strip and stream topology](docs/images/inspector.png)

---

## Quick start

**Requirements:** Python 3.10+, Node 18+, and **FFmpeg + ffprobe on PATH**

- Windows: `winget install Gyan.FFmpeg`
- macOS: `brew install ffmpeg`
- Linux: `sudo apt install ffmpeg`

### Production (one server serves API + UI)

```bash
pip install -r requirements.txt
cd frontend && npm install && npm run build && cd ..
python -m uvicorn backend.main:app --port 8000 --host 127.0.0.1
# → http://127.0.0.1:8000
```

### Deploy the backend on Render (permanent public backend)

The frontend can be hosted anywhere static (e.g. Vercel); the transcoding
backend needs a real server with FFmpeg. [render.yaml](render.yaml) + the
root [Dockerfile](Dockerfile) define a one-click deployment:

<a href="https://render.com/deploy?repo=https://github.com/nandancreate/mediaforge"><img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render"></a>

1. Open the button above, sign up/log in to Render (GitHub sign-in is fastest).
2. Authorize Render to read this repository and confirm the blueprint
   (service `mediaforge`, Docker runtime, free plan, health check `/api/health`).
3. Wait for the first deploy to go live, then copy the service URL
   (`https://mediaforge-xxxx.onrender.com`).
4. Point the frontend at it: in `frontend/vercel.json` set the `/api/:path*`
   rewrite destination to `<service-url>/api/:path*` and redeploy the frontend.

Notes: the free plan spins down after ~15 minutes idle (first request then
takes ~30–60s to wake) and the filesystem is ephemeral — uploads/outputs live
in temp storage for the session, which is exactly how the app is designed.
Long encodes keep working while a request is in flight; SSE progress
reconnects automatically if the proxy drops a stream.

### Development (hot-reload UI)

```bash
python -m uvicorn backend.main:app --port 8000 --host 127.0.0.1 --reload   # terminal 1
cd frontend && npm run dev                                                  # terminal 2 → http://localhost:5173
```

The Vite dev server proxies `/api` to port 8000.

### Tests

```bash
pip install -r requirements-dev.txt
python -m pytest tests -q
```

Unit tests cover formatters, target-bitrate math, ffprobe parsing, and frame
scoring; ffmpeg-gated integration tests cover two-pass loudness accuracy and
the HTTP API. They skip cleanly when ffmpeg/ffprobe are absent.

---

## Keyboard shortcuts

| Key | Action |
|---|---|
| `1` – `5` | Switch tool (Video / Audio / Frames / Batch / Inspector) |
| `⌘K` / `Ctrl+K` | Command palette |
| `C` | Capture frame at playhead (Frames view) |
| `Esc` | Close palette / popovers |

---

## Architecture

```
┌──────────────────────────── browser ────────────────────────────┐
│  React 18 + TypeScript + Tailwind v4                            │
│  Inverted-L shell · 5 workbenches · cmdk palette · WaveSurfer   │
└──────────────────────────────┬──────────────────────────────────┘
                               │  REST + SSE (live progress)
┌──────────────────────────────▼──────────────────────────────────┐
│  FastAPI  (backend/)                                            │
│  file store · threaded jobs · cancel · SSE snapshots            │
└──────────────────────────────┬──────────────────────────────────┘
                               │
┌──────────────────────────────▼──────────────────────────────────┐
│  core/  pure engines (no UI imports, unit-tested)               │
│  ffmpeg_runner · video · audio · frames · batch                 │
└──────────────────────────────┬──────────────────────────────────┘
                               │  argv-list subprocess (no shell)
                        ffmpeg / ffprobe / OpenCV
```

```
mediaforge/
├── frontend/src/
│   ├── App.tsx              Shell: rail, top bar, command ribbon, ⌘K, drag-drop
│   ├── api.ts               Uploads, jobs, SSE subscription
│   ├── components/          ui.tsx (Segmented/EncodeButton…), CommandPalette
│   └── views/               Video / Audio / Frames / Batch / Inspector
├── backend/
│   ├── main.py              FastAPI routes + SSE + static dist serving
│   └── services/
│       ├── ffmpeg_service.py   File store, job threads, cancel, register outputs
│       └── frame_scorer.py     Scan/capture wrappers over core.frames
├── core/                    Pure FFmpeg/OpenCV engines
├── utils/                   Formatters, temp workspace (legacy helpers)
└── tests/                   pytest unit + integration suites
```

---

## API overview

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | ffmpeg/ffprobe presence, version, encoder availability, temp usage |
| `POST /api/files` | Upload → `{file_id}` |
| `GET /api/files/{id}/info` | ffprobe MediaInfo + raw JSON |
| `GET /api/files/{id}/content` | Inline media (player/waveform source) |
| `GET /api/files/{id}/download` | Attachment download |
| `GET /api/files/{id}/frame?timestamp=` | Cached single-frame extraction |
| `POST /api/jobs/video` | CRF / target-size encode job |
| `POST /api/jobs/audio` | Format/bitrate/channels/rate/loudnorm job |
| `POST /api/jobs/frames/scan` | Top-6 scored frame candidates |
| `POST /api/jobs/frames/every` | Every-N-seconds frames → ZIP |
| `POST /api/frames/capture · strip · zip` | Single frame, filmstrip set, selected-frames ZIP |
| `POST /api/audio/loudness` | Measured LUFS/TP via loudnorm analysis |
| `POST /api/jobs/batch` | Sequential profile over many files → ZIP |
| `GET /api/jobs/{id}/events` | SSE: progress, speed, log tail, result |
| `POST /api/jobs/{id}/cancel` | Kills the running ffmpeg |
| `POST /api/sample` | Generates a sample clip locally |
| `POST /api/workspace/clear` | Deletes all session temp files |

Jobs run on background threads; progress, encoding speed, and a stderr tail
stream over Server-Sent Events. Cancellation takes effect immediately and is
reported as `cancelled`, not `failed`.

---

## Engineering notes (the honest bits)

- **Target-size mode** computes the required video bitrate from the ffprobe
  duration and an audio budget, then encodes **two-pass on CPU** (single-pass
  ABR badly undershoots easy content). Measured: 4.94 MiB for a 5 MB target.
- **Loudness normalization is two-pass** — measure first, then encode with the
  measured values. Verified on real content: −16 LUFS target → −16.00 measured.
- **Already-compressed sources:** CRF mode on a heavily compressed file
  (very low bits-per-pixel) can *grow* the file. The Video view detects this
  and steers you to Target Size mode before you waste an encode.
- **Hardware encoders** (NVENC / QSV / VideoToolbox) are used only when both
  compiled in *and* usable; otherwise encoding falls back to CPU with an
  explanation instead of failing. `Auto` picks NVENC → VideoToolbox → CPU.
- **Auto Frame Picker is heuristic CV, not AI:** candidates are sampled
  between 5%–95% of runtime and scored
  `0.5·sharpness + 0.3·edge-density + 0.2·exposure` (ideal luma ≈ 135).
  Weights live in `core/frames.py` and every score is shown in the UI.
- **Safety:** FFmpeg is always invoked with argv lists (never a shell), uploads
  live in a per-session temp directory, and **Clear Temp** wipes everything.

---

## Stack

| Layer | Choice |
|---|---|
| Frontend | Vite · React 18 · TypeScript · Tailwind CSS v4 · Framer Motion · cmdk · lucide-react · WaveSurfer.js |
| Backend | FastAPI · Uvicorn · SSE · threaded jobs |
| Engines | FFmpeg / ffprobe (subprocess) · OpenCV headless · NumPy · Pillow |
| Design | Matte obsidian (`#000` / `#09090B`), hairline `#222226`, one signal orange (`#FF5500`) for execute actions, phosphor green only for savings/status, JetBrains Mono telemetry |

</div>
