import { useEffect, useRef, useState } from "react";
import {
  ChevronsLeftRight,
  Columns2,
  Download,
  Pause,
  Play,
  StepBack,
  StepForward,
  Upload,
} from "lucide-react";
import type { Job, MediaInfo, ViewProps, VideoPresetRequest } from "../types";
import * as api from "../api";
import { formatBytes, formatTimecode, savingsPct, targetVideoKbps } from "../lib";
import { EncodeButton, ErrorBar, Field, Label, SavingsBadge, Segmented, Select } from "../components/ui";

interface VideoParams {
  mode: "quality" | "target" | "preset";
  crf: number;
  targetMb: number;
  height: number; // 0 = source
  fps: number; // 0 = source
  codec: string;
  audio: string;
  speed: string;
}

const DEFAULTS: VideoParams = {
  mode: "quality",
  crf: 23,
  targetMb: 10,
  height: 0,
  fps: 0,
  codec: "H.264",
  audio: "copy",
  speed: "medium",
};

export const VIDEO_PRESETS: Record<string, Partial<VideoParams>> = {
  "Web 1080p": { mode: "quality", crf: 23, height: 1080, codec: "H.264", audio: "copy" },
  "Discord 10MB": { mode: "target", targetMb: 10, height: 720, codec: "H.264", audio: "copy" },
  "WhatsApp 16MB": { mode: "target", targetMb: 16, height: 720, codec: "H.264", audio: "copy" },
  "Archive H.265": { mode: "quality", crf: 18, height: 0, codec: "H.265", audio: "copy" },
};

const CRF_PRESETS: Record<string, number> = {
  "Archive · 18": 18,
  "Balanced · 23": 23,
  "Web small · 28": 28,
};

// Retry a frame image once on load error (transient proxy 502s should not
// leave the compare curtain permanently broken).
function retryFrameImg(img: HTMLImageElement, src: string) {
  if (img.dataset.retry) return;
  img.dataset.retry = "1";
  img.src = `${src}${src.includes("?") ? "&" : "?"}retry=${Date.now()}`;
}

function crfLabel(crf: number): string {
  if (crf <= 19) return "Archive";
  if (crf <= 24) return "Balanced";
  if (crf <= 28) return "Web";
  return "Small";
}

function buildCommand(p: VideoParams, info: MediaInfo | null): string {
  const inName = info?.name ?? "input.mp4";
  const parts = ["ffmpeg", "-y", "-i", `"${inName}"`];
  const filters: string[] = [];
  if (p.height) filters.push(`scale=-2:${p.height}`);
  if (p.fps) filters.push(`fps=${p.fps}`);
  if (filters.length) parts.push("-vf", filters.join(","));
  const enc =
    p.codec === "H.265" ? "libx265" : p.codec === "AV1" ? "libsvtav1" : "libx264";
  parts.push("-c:v", enc, "-preset", p.speed);
  if (p.mode === "target" && info?.duration_s) {
    const audioK =
      p.audio === "strip" || !info.audio
        ? 0
        : p.audio === "aac128"
          ? 128
          : (info.audio.bit_rate_bps ?? 128000) / 1000;
    const v = targetVideoKbps(p.targetMb, info.duration_s, audioK);
    if (v) parts.push("-b:v", `${Math.round(v)}k`, "-maxrate", `${Math.round(v)}k`);
    else parts.push("-crf", String(p.crf));
  } else {
    parts.push("-crf", String(p.crf));
  }
  if (p.audio === "strip") parts.push("-an");
  else if (p.audio === "aac128") parts.push("-c:a", "aac", "-b:a", "128k");
  else parts.push("-c:a", "copy");
  parts.push("-movflags", "+faststart", "output.mp4");
  return parts.join(" ");
}

interface RecentJob {
  name: string;
  before: number;
  after: number;
}

function loadRecent(): RecentJob[] {
  try {
    return JSON.parse(localStorage.getItem("mf_recent_jobs") ?? "[]") as RecentJob[];
  } catch {
    return [];
  }
}

export default function VideoView(
  props: ViewProps & { videoPreset: VideoPresetRequest | null },
) {
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [params, setParams] = useState<VideoParams>(DEFAULTS);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [curTime, setCurTime] = useState(0);
  const [compare, setCompare] = useState(false);
  const [curtain, setCurtain] = useState(50);
  const [recent, setRecent] = useState<RecentJob[]>(loadRecent);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const subRef = useRef<(() => void) | null>(null);
  const curtainDrag = useRef(false);
  const handledNonce = useRef(0);
  const handledPresetNonce = useRef(0);

  const set = (patch: Partial<VideoParams>) => setParams((p) => ({ ...p, ...patch }));
  const running = job?.status === "running" || job?.status === "queued";
  const result = job?.status === "done" ? job.result : null;

  useEffect(() => () => subRef.current?.(), []);

  useEffect(() => {
    props.onCommand(buildCommand(params, info));
  }, [params, info]);

  useEffect(() => {
    if (props.clearNonce > 0) {
      subRef.current?.();
      setInfo(null);
      setJob(null);
      setError(null);
      props.onFilename(null);
      props.onActiveJob(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.clearNonce]);

  useEffect(() => {
    if (!props.injected || props.injected.nonce === handledNonce.current) return;
    handledNonce.current = props.injected.nonce;
    if (props.injected.kind === "info") {
      acceptInfo(props.injected.info);
    } else {
      void handleFile(props.injected.file);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.injected?.nonce]);

  useEffect(() => {
    if (!props.videoPreset || props.videoPreset.nonce === handledPresetNonce.current) return;
    handledPresetNonce.current = props.videoPreset.nonce;
    const preset = VIDEO_PRESETS[props.videoPreset.name];
    if (preset) {
      setParams((p) => ({ ...p, ...preset }));
      setCompare(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.videoPreset?.nonce]);

  function acceptInfo(i: MediaInfo) {
    setInfo(i);
    setJob(null);
    setError(null);
    setCurTime(0);
    setCompare(false);
    props.onFilename(i.name);
  }

  async function handleFile(file: File) {
    setBusy(true);
    setError(null);
    try {
      acceptInfo(await api.uploadFile(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function startEncode() {
    if (!info) return;
    setError(null);
    subRef.current?.();
    try {
      const started = await api.startJob("/jobs/video", {
        file_id: info.file_id,
        mode: params.mode === "target" ? "target" : "quality",
        crf: params.crf,
        target_mb: params.mode === "target" ? params.targetMb : null,
        height: params.height || null,
        fps: params.fps || null,
        codec: params.codec,
        audio_mode: params.audio,
        hardware: props.hardware,
        preset: params.speed,
      });
      setJob(started);
      props.onActiveJob(true);
      subRef.current = api.subscribeJob(started.id, (j) => {
        setJob(j);
        props.onLog(j.log_tail ?? []);
        props.onActiveJob(j.status === "running" || j.status === "queued");
        if (j.status === "done" && j.result?.output_bytes && info) {
          const entry: RecentJob = {
            name: info.name,
            before: info.size_bytes ?? 0,
            after: j.result.output_bytes,
          };
          setRecent((prev) => {
            const next = [entry, ...prev.filter((r) => r.name !== entry.name)].slice(0, 3);
            localStorage.setItem("mf_recent_jobs", JSON.stringify(next));
            return next;
          });
        }
        if (j.status === "failed") setError(j.error || "Encode failed.");
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function stepBy(dir: 1 | -1) {
    const v = videoRef.current;
    if (!v) return;
    const fps = info?.video?.fps || 30;
    v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + dir / fps));
  }

  const duration = info?.duration_s ?? videoRef.current?.duration ?? 0;
  const compareTs = Math.round((compare ? curTime || duration * 0.25 : 0) * 2) / 2;
  const audioBudgetK =
    params.audio === "strip" || !info?.audio
      ? 0
      : params.audio === "aac128"
        ? 128
        : (info.audio.bit_rate_bps ?? 128000) / 1000;
  const targetKbps =
    params.mode === "target" && info?.duration_s
      ? targetVideoKbps(params.targetMb, info.duration_s, audioBudgetK)
      : null;

  // Bits-per-pixel below ~0.02 means the source is already squeezed hard
  // (e.g. a 92 kb/s 720p60 web video): CRF re-encodes only add bytes back.
  const videoBpp =
    info?.video?.bit_rate_bps && info.video.width && info.video.height && info.video.fps
      ? info.video.bit_rate_bps / (info.video.width * info.video.height * info.video.fps)
      : null;
  const lowBitrate = videoBpp !== null && videoBpp < 0.02;

  function curtainFromEvent(e: React.PointerEvent<HTMLDivElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const pct = ((e.clientX - rect.left) / rect.width) * 100;
    setCurtain(Math.max(2, Math.min(98, pct)));
  }

  return (
    <div className="flex h-full min-h-0">
      {/* Center stage */}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-4">
        <ErrorBar message={error} />
        {!info ? (
          <>
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              className="flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-line2 bg-bay px-6 py-20 text-center transition-colors hover:border-signal"
            >
              <Upload size={22} strokeWidth={1.5} className="text-sec" />
              <div className="text-[13px] text-tx">
                {busy ? "Reading media…" : "Drop video or click to browse"}
              </div>
              <div className="tnum text-[11px] tracking-wide text-mut">
                MP4 · MOV · MKV · WEBM
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  props.onSample();
                }}
                className="text-[12px] text-sec underline decoration-line2 underline-offset-4 hover:text-tx"
              >
                Load sample clip
              </button>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="video/*,.mkv,.mov,.webm"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleFile(f);
                e.target.value = "";
              }}
            />
            {recent.length > 0 && (
              <div className="mt-5">
                <div className="mb-2 text-[12px] font-medium text-sec">Recent Jobs</div>
                <table className="w-full text-left text-[12px]">
                  <thead>
                    <tr className="border-b border-line text-mut">
                      <th className="py-1.5 pr-3 font-medium">File</th>
                      <th className="py-1.5 pr-3 font-medium">Original</th>
                      <th className="py-1.5 pr-3 font-medium">Output</th>
                      <th className="py-1.5 font-medium">Saved</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recent.map((r, i) => (
                      <tr key={i} className="border-b border-line/60">
                        <td className="max-w-[240px] truncate py-1.5 pr-3 text-tx">{r.name}</td>
                        <td className="tnum py-1.5 pr-3 text-sec">{formatBytes(r.before)}</td>
                        <td className="tnum py-1.5 pr-3 text-sec">{formatBytes(r.after)}</td>
                        <td className="py-1.5">
                          <SavingsBadge pct={savingsPct(r.before, r.after)} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : (
          <>
            <div className="relative overflow-hidden rounded-lg border border-line bg-black">
              {compare && result ? (
                <div
                  className="relative aspect-video w-full cursor-ew-resize touch-none select-none"
                  onPointerDown={(e) => {
                    curtainDrag.current = true;
                    e.currentTarget.setPointerCapture(e.pointerId);
                    curtainFromEvent(e);
                  }}
                  onPointerMove={(e) => {
                    if (curtainDrag.current) curtainFromEvent(e);
                  }}
                  onPointerUp={() => (curtainDrag.current = false)}
                >
                  <img
                    src={api.frameUrl(result.output_file_id, compareTs)}
                    alt="Compressed frame"
                    className="absolute inset-0 h-full w-full object-cover"
                    draggable={false}
                    onError={(e) => retryFrameImg(e.currentTarget, api.frameUrl(result.output_file_id, compareTs))}
                  />
                  <img
                    src={api.frameUrl(info.file_id, compareTs)}
                    alt="Original frame"
                    className="absolute inset-0 h-full w-full object-cover"
                    style={{ clipPath: `inset(0 ${100 - curtain}% 0 0)` }}
                    draggable={false}
                    onError={(e) => retryFrameImg(e.currentTarget, api.frameUrl(info.file_id, compareTs))}
                  />
                  <div
                    className="absolute inset-y-0 w-[2px] bg-signal"
                    style={{ left: `${curtain}%` }}
                  >
                    <span className="absolute left-1/2 top-1/2 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-signal text-white">
                      <ChevronsLeftRight size={14} strokeWidth={1.5} />
                    </span>
                  </div>
                  <span className="tnum absolute left-2 top-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-sec">
                    ORIGINAL
                  </span>
                  <span className="tnum absolute bottom-2 right-2 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-sec">
                    OUTPUT
                  </span>
                </div>
              ) : (
                <video
                  ref={videoRef}
                  src={api.contentUrl(info.file_id)}
                  className="aspect-video w-full bg-black"
                  onTimeUpdate={() => setCurTime(videoRef.current?.currentTime ?? 0)}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onClick={() => {
                    const v = videoRef.current;
                    if (v) void (v.paused ? v.play() : v.pause());
                  }}
                />
              )}
              {result && (
                <div className="tnum absolute right-3 top-3 flex items-center gap-2 rounded-md border border-line2 bg-black/80 px-2.5 py-1.5 text-[11px] text-tx">
                  {formatBytes(info.size_bytes)} → ~{formatBytes(result.output_bytes)}
                  <SavingsBadge pct={savingsPct(info.size_bytes ?? 0, result.output_bytes)} />
                </div>
              )}
            </div>

            {/* transport */}
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                aria-label={playing ? "Pause" : "Play"}
                onClick={() => {
                  const v = videoRef.current;
                  if (v) void (v.paused ? v.play() : v.pause());
                }}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-line bg-bay text-tx hover:border-line2"
              >
                {playing ? <Pause size={15} strokeWidth={1.5} /> : <Play size={15} strokeWidth={1.5} />}
              </button>
              <button
                type="button"
                aria-label="Previous frame"
                onClick={() => stepBy(-1)}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-line bg-bay text-sec hover:border-line2 hover:text-tx"
              >
                <StepBack size={15} strokeWidth={1.5} />
              </button>
              <button
                type="button"
                aria-label="Next frame"
                onClick={() => stepBy(1)}
                className="flex h-8 w-8 items-center justify-center rounded-md border border-line bg-bay text-sec hover:border-line2 hover:text-tx"
              >
                <StepForward size={15} strokeWidth={1.5} />
              </button>
              <span className="tnum text-[12px] text-sec">
                {formatTimecode(curTime)} <span className="text-mut">/</span> {formatTimecode(duration)}
              </span>
              <input
                type="range"
                min={0}
                max={duration || 0}
                step={0.01}
                value={curTime}
                onChange={(e) => {
                  const v = videoRef.current;
                  const t = Number(e.target.value);
                  if (v) v.currentTime = t;
                  setCurTime(t);
                }}
                className="mx-2 flex-1"
                aria-label="Seek"
              />
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="h-8 rounded-md border border-line bg-bay px-2.5 text-[12px] text-sec hover:border-line2 hover:text-tx"
              >
                Replace
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept="video/*,.mkv,.mov,.webm"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
                  e.target.value = "";
                }}
              />
            </div>
            <div className="tnum mt-2 text-[11px] text-mut">
              {info.video
                ? `${info.video.codec.toUpperCase()} · ${info.video.width}×${info.video.height} · ${info.video.fps?.toFixed(2) ?? "—"} fps · ${info.format_name}`
                : info.format_name}
              {info.audio ? ` · audio ${info.audio.codec.toUpperCase()}` : " · no audio"}
              {` · ${formatBytes(info.size_bytes)}`}
            </div>
          </>
        )}
      </div>

      {/* Right inspector rail */}
      <aside className="flex w-[340px] shrink-0 flex-col border-l border-line bg-panel">
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <Field label="Mode">
            <Segmented
              value={params.mode}
              onChange={(v) => set({ mode: v })}
              options={[
                { value: "quality", label: "Quality (CRF)" },
                { value: "target", label: "Target Size" },
                { value: "preset", label: "Preset" },
              ]}
            />
          </Field>

          {lowBitrate && params.mode !== "target" && (
            <div className="rounded-md border border-line bg-bay px-3 py-2 text-[12px] leading-snug text-sec">
              Source is already heavily compressed (
              <span className="tnum">
                {Math.round((info?.video?.bit_rate_bps ?? 0) / 1000)} kb/s
              </span>{" "}
              video). Quality (CRF) mode will likely make the file larger —
              <span className="text-tx"> Target Size</span> mode caps the output
              predictably.
            </div>
          )}

          <div>
            <Label>Quick presets</Label>
            <div className="flex flex-wrap gap-1.5">
              {Object.keys(VIDEO_PRESETS).map((name) => (
                <button
                  key={name}
                  type="button"
                  onClick={() => setParams((p) => ({ ...p, ...VIDEO_PRESETS[name] }))}
                  className="h-7 rounded-md border border-line bg-bay px-2.5 text-[12px] text-sec transition-colors hover:border-line2 hover:text-tx"
                >
                  {name}
                </button>
              ))}
            </div>
          </div>

          {params.mode === "preset" && (
            <Field label="Quality preset">
              <Select
                value={Object.keys(CRF_PRESETS).find((k) => CRF_PRESETS[k] === params.crf) ?? "Balanced · 23"}
                onChange={(k) => set({ crf: CRF_PRESETS[k] })}
                options={Object.keys(CRF_PRESETS).map((k) => ({ value: k, label: k }))}
              />
            </Field>
          )}

          {params.mode === "target" ? (
            <Field label="Target size (MB)">
              <input
                type="number"
                min={1}
                step={1}
                value={params.targetMb}
                onChange={(e) => set({ targetMb: Math.max(1, Number(e.target.value) || 1) })}
                className="tnum h-8 w-full rounded-md border border-line bg-bay px-2.5 text-[13px] text-tx outline-none hover:border-line2 focus:border-line2"
              />
              <div className="tnum mt-1.5 text-[11px] text-mut">
                {targetKbps
                  ? `video ≈ ${Math.round(targetKbps)} kb/s (incl. audio budget)`
                  : "target too small for this duration + audio"}
              </div>
            </Field>
          ) : (
            <div>
              <div className="mb-1 flex items-baseline justify-between">
                <span className="text-[12px] font-medium text-sec">CRF</span>
                <span className="tnum text-[12px] text-tx">
                  {params.crf} <span className="text-mut">· {crfLabel(params.crf)}</span>
                </span>
              </div>
              <input
                type="range"
                min={18}
                max={32}
                step={1}
                value={params.crf}
                onChange={(e) => set({ crf: Number(e.target.value) })}
                className="w-full"
                aria-label="CRF"
              />
              <div className="tnum flex justify-between text-[10px] text-mut">
                <span>18 archive</span>
                <span>32 small</span>
              </div>
            </div>
          )}

          <Field label="Codec">
            <Segmented
              value={params.codec}
              onChange={(v) => set({ codec: v })}
              options={[
                { value: "H.264", label: "H.264" },
                { value: "H.265", label: "H.265" },
                { value: "AV1", label: "AV1" },
              ]}
            />
          </Field>
          <Field label="Audio track">
            <Segmented
              value={params.audio}
              onChange={(v) => set({ audio: v })}
              options={[
                { value: "copy", label: "Copy" },
                { value: "aac128", label: "AAC 128k" },
                { value: "strip", label: "Strip Audio" },
              ]}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Resolution">
              <Select
                value={params.height}
                onChange={(v) => set({ height: v })}
                mono
                options={[
                  { value: 0, label: "Source" },
                  { value: 1080, label: "1080p" },
                  { value: 720, label: "720p" },
                  { value: 480, label: "480p" },
                ]}
              />
            </Field>
            <Field label="Frame rate">
              <Select
                value={params.fps}
                onChange={(v) => set({ fps: v })}
                mono
                options={[
                  { value: 0, label: "Source" },
                  { value: 60, label: "60" },
                  { value: 30, label: "30" },
                  { value: 24, label: "24" },
                ]}
              />
            </Field>
          </div>

          <Field label="Encode speed (CPU)">
            <Select
              value={params.speed}
              onChange={(v) => set({ speed: v })}
              mono
              options={["ultrafast", "superfast", "veryfast", "medium", "slow"].map((s) => ({
                value: s,
                label: s,
              }))}
            />
          </Field>

          {job?.status === "failed" && (
            <div className="rounded-md border border-line bg-bay px-3 py-2 text-[12px] text-[#FCA5A5]">
              {job.error}
            </div>
          )}
          {result?.warnings?.length > 0 && (
            <div className="space-y-1">
              {result.warnings.map((w: string, i: number) => (
                <div key={i} className="text-[11px] leading-snug text-sec">
                  {w}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="space-y-2 border-t border-line p-3">
          {result ? (
            <>
              <a
                href={api.downloadUrl(result.output_file_id)}
                className="flex h-10 items-center justify-center gap-2 rounded-md bg-signal text-[13px] font-semibold text-white hover:bg-signalh"
              >
                <Download size={15} strokeWidth={1.5} /> Download Output
              </a>
              <button
                type="button"
                onClick={() => setCompare((c) => !c)}
                className={`flex h-8 w-full items-center justify-center gap-2 rounded-md border text-[12px] font-medium transition-colors ${
                  compare
                    ? "border-signal text-tx"
                    : "border-line bg-bay text-sec hover:border-line2 hover:text-tx"
                }`}
              >
                <Columns2 size={14} strokeWidth={1.5} />
                {compare ? "Exit compare" : "Compare"}
              </button>
            </>
          ) : (
            <EncodeButton
              label="Compress Video"
              running={Boolean(running)}
              progress={job?.progress ?? null}
              speed={job?.speed ?? null}
              disabled={!info || busy}
              onClick={() => void startEncode()}
              onCancel={() => {
                if (job) void api.cancelJob(job.id);
              }}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
