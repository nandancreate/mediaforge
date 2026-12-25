import { useEffect, useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import WaveSurfer from "wavesurfer.js";
import type { Job, MediaInfo, ViewProps } from "../types";
import * as api from "../api";
import { formatBytes, formatDuration, savingsPct } from "../lib";
import { EncodeButton, ErrorBar, Field, SavingsBadge, Segmented, Select } from "../components/ui";

const FORMAT_MAP: Record<string, string> = {
  OPUS: "Opus",
  MP3: "MP3",
  AAC: "AAC (.m4a)",
  FLAC: "FLAC (lossless)",
  WAV: "WAV (lossless)",
};

interface AudioParams {
  format: string;
  bitrate: number;
  sampleRate: number; // 0 = source
  channels: string;
  loudnorm: number; // 0 = off, else -LUFS target (negative value stored positive? use signed)
}

function buildCommand(p: AudioParams, info: MediaInfo | null): string {
  const parts = ["ffmpeg", "-y", "-i", `"${info?.name ?? "input"}"`];
  if (p.loudnorm !== 0)
    parts.push("-af", `loudnorm=I=${p.loudnorm}:TP=-1.5:LRA=11`);
  parts.push("-vn");
  const enc: Record<string, string> = {
    MP3: "libmp3lame",
    Opus: "libopus",
    "AAC (.m4a)": "aac",
    "FLAC (lossless)": "flac",
    "WAV (lossless)": "pcm_s16le",
  };
  parts.push("-c:a", enc[p.format] ?? "libmp3lame");
  if (p.format !== "FLAC (lossless)" && p.format !== "WAV (lossless)")
    parts.push("-b:a", `${p.bitrate}k`);
  if (p.channels === "mono") parts.push("-ac", "1");
  else if (p.channels === "stereo") parts.push("-ac", "2");
  if (p.sampleRate) parts.push("-ar", String(p.sampleRate));
  return parts.join(" ") + " output";
}

export default function AudioView(props: ViewProps) {
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [params, setParams] = useState<AudioParams>({
    format: "MP3",
    bitrate: 128,
    sampleRate: 0,
    channels: "stereo",
    loudnorm: 0,
  });
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [measured, setMeasured] = useState<Record<string, number> | null>(null);
  const [ab, setAb] = useState<"orig" | "proc">("orig");
  const [wsReady, setWsReady] = useState(false);
  const [playT, setPlayT] = useState(0);

  const waveRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const subRef = useRef<(() => void) | null>(null);
  const handledNonce = useRef(0);

  const set = (patch: Partial<AudioParams>) => setParams((p) => ({ ...p, ...patch }));
  const running = job?.status === "running" || job?.status === "queued";
  const result = job?.status === "done" ? job.result : null;
  const lossless = params.format.includes("lossless");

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
      setMeasured(null);
      props.onFilename(null);
      props.onActiveJob(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.clearNonce]);

  useEffect(() => {
    if (!props.injected || props.injected.nonce === handledNonce.current) return;
    handledNonce.current = props.injected.nonce;
    if (props.injected.kind === "info") acceptInfo(props.injected.info);
    else void handleFile(props.injected.file);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.injected?.nonce]);

  function acceptInfo(i: MediaInfo) {
    setInfo(i);
    setJob(null);
    setError(null);
    setAb("orig");
    setMeasured(null);
    if (i.audio?.channels === 1) set({ channels: "mono" });
    props.onFilename(i.name);
    api
      .analyzeLoudness(i.file_id)
      .then(setMeasured)
      .catch(() => setMeasured(null));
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

  // WaveSurfer lifecycle: the waveform container only exists in the loaded
  // state, so (re)create when a file arrives; reload on file / A-B switch.
  useEffect(() => {
    if (!waveRef.current) return;
    if (wsRef.current) {
      const wrapper = wsRef.current.getWrapper();
      if (wrapper?.parentElement === waveRef.current) return; // still attached
      wsRef.current.destroy();
      wsRef.current = null;
    }
    const ws = WaveSurfer.create({
      container: waveRef.current,
      waveColor: "#52525B",
      progressColor: "#FF5500",
      cursorColor: "#FAFAFA",
      cursorWidth: 1,
      barWidth: 2,
      barGap: 1,
      height: 128,
      normalize: true,
    });
    wsRef.current = ws;
    ws.on("ready", () => setWsReady(true));
    ws.on("error", () => setWsReady(false));
    ws.on("timeupdate", (t) => setPlayT(t));
  }, [info?.file_id]);

  useEffect(
    () => () => {
      wsRef.current?.destroy();
      wsRef.current = null;
    },
    [],
  );

  useEffect(() => {
    const ws = wsRef.current;
    const targetId = ab === "proc" && result?.output_file_id ? result.output_file_id : info?.file_id;
    if (!ws || !targetId) return;
    setWsReady(false);
    ws.load(api.contentUrl(targetId)).catch(() => setWsReady(false));
  }, [info?.file_id, ab, result?.output_file_id]);

  async function startEncode() {
    if (!info) return;
    setError(null);
    subRef.current?.();
    try {
      const started = await api.startJob("/jobs/audio", {
        file_id: info.file_id,
        fmt: params.format,
        bitrate_kbps: params.bitrate,
        channels: params.channels,
        loudnorm_lufs: params.loudnorm !== 0 ? params.loudnorm : null,
        sample_rate: params.sampleRate || null,
      });
      setJob(started);
      props.onActiveJob(true);
      subRef.current = api.subscribeJob(started.id, (j) => {
        setJob(j);
        props.onLog(j.log_tail ?? []);
        props.onActiveJob(j.status === "running" || j.status === "queued");
        if (j.status === "done") {
          setAb("proc");
          if (j.result?.output_file_id) {
            api.analyzeLoudness(j.result.output_file_id).then(setMeasured).catch(() => {});
          }
        }
        if (j.status === "failed") setError(j.error || "Conversion failed.");
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto p-4">
        <ErrorBar message={error} />
        {!info ? (
          <div
            role="button"
            tabIndex={0}
            onClick={() => fileInputRef.current?.click()}
            className="flex cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-line2 bg-bay px-6 py-20 text-center transition-colors hover:border-signal"
          >
            <Upload size={22} strokeWidth={1.5} className="text-sec" />
            <div className="text-[13px] text-tx">
              {busy ? "Reading media…" : "Drop audio or video, or click to browse"}
            </div>
            <div className="tnum text-[11px] tracking-wide text-mut">
              WAV · FLAC · MP3 · M4A · OGG · OPUS · MP4 · MKV
            </div>
            <div className="text-[12px] text-mut">
              Video files are accepted — the audio track is extracted.
            </div>
          </div>
        ) : (
          <>
            <div className="rounded-lg border border-line bg-bay px-4 pb-3 pt-4">
              <div ref={waveRef} className="waveform-host min-h-[128px] w-full" />
              {!wsReady && info && (
                <audio controls src={api.contentUrl(info.file_id)} className="mt-2 w-full" />
              )}
              <div className="mt-2 flex items-center justify-between">
                <span className="tnum text-[11px] text-mut">
                  {formatDuration(playT)} / {formatDuration(info.duration_s)}
                </span>
                {measured ? (
                  <span className="tnum text-[11px] text-sec">
                    {measured.input_i?.toFixed(1)} LUFS integrated · TP{" "}
                    {measured.input_tp?.toFixed(1)} dBTP
                  </span>
                ) : (
                  <span className="tnum text-[11px] text-mut">measuring loudness…</span>
                )}
              </div>
            </div>

            {result && (
              <div className="mt-3 flex items-center gap-3">
                <Segmented
                  value={ab}
                  onChange={(v) => setAb(v)}
                  options={[
                    { value: "orig", label: "Original" },
                    { value: "proc", label: "Processed" },
                  ]}
                />
                <span className="tnum text-[11px] text-sec">
                  {formatBytes(info.size_bytes)} → {formatBytes(result.output_bytes)}
                </span>
                <SavingsBadge pct={savingsPct(info.size_bytes ?? 0, result.output_bytes)} />
                <a
                  href={api.downloadUrl(result.output_file_id)}
                  className="tnum ml-auto flex items-center gap-1.5 text-[12px] text-tx hover:text-sec"
                >
                  <Download size={14} strokeWidth={1.5} /> {result.output_name}
                </a>
              </div>
            )}

            <div className="tnum mt-3 text-[11px] text-mut">
              {info.audio
                ? `${info.audio.codec.toUpperCase()} · ${info.audio.sample_rate} Hz · ${info.audio.channels} ch · ${formatBytes(info.size_bytes)}`
                : "No audio stream"}
            </div>
          </>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,video/*,.flac,.ogg,.opus,.mkv,.mov"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void handleFile(f);
            e.target.value = "";
          }}
        />
      </div>

      <aside className="flex w-[340px] shrink-0 flex-col border-l border-line bg-panel">
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <Field label="Output format">
            <Segmented
              value={params.format}
              onChange={(v) => set({ format: v })}
              options={Object.keys(FORMAT_MAP).map((k) => ({
                value: FORMAT_MAP[k],
                label: k,
              }))}
            />
          </Field>
          <Field label="Bitrate">
            <Segmented
              value={params.bitrate}
              onChange={(v) => set({ bitrate: v })}
              disabled={lossless}
              options={[64, 96, 128, 192, 320].map((k) => ({ value: k, label: `${k}k` }))}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Sample rate">
              <Select
                value={params.sampleRate}
                onChange={(v) => set({ sampleRate: v })}
                mono
                options={[
                  { value: 0, label: "Source" },
                  { value: 44100, label: "44.1 kHz" },
                  { value: 48000, label: "48 kHz" },
                ]}
              />
            </Field>
            <Field label="Channels">
              <Segmented
                value={params.channels}
                onChange={(v) => set({ channels: v })}
                options={[
                  { value: "stereo", label: "Stereo" },
                  { value: "mono", label: "Mono" },
                ]}
              />
            </Field>
          </div>
          <Field label="Loudness normalization">
            <Segmented
              value={params.loudnorm}
              onChange={(v) => set({ loudnorm: v })}
              options={[
                { value: 0, label: "Off" },
                { value: -14, label: "-14 LUFS" },
                { value: -16, label: "-16 LUFS" },
                { value: -24, label: "-24 LUFS" },
              ]}
            />
            <div className="mt-1.5 text-[11px] text-mut">
              −14 streaming · −16 podcast · −24 broadcast
            </div>
          </Field>
          {!lossless && (
            <div className="tnum text-[11px] leading-relaxed text-mut">
              64k voice · 96k speech+ · 128k standard · 192k high · 320k max.
              Loudness uses FFmpeg's two-pass measured loudnorm.
            </div>
          )}
        </div>
        <div className="space-y-2 border-t border-line p-3">
          {result ? (
            <a
              href={api.downloadUrl(result.output_file_id)}
              className="flex h-10 items-center justify-center gap-2 rounded-md bg-signal text-[13px] font-semibold text-white hover:bg-signalh"
            >
              <Download size={15} strokeWidth={1.5} /> Download Output
            </a>
          ) : (
            <EncodeButton
              label="Convert Audio"
              running={Boolean(running)}
              progress={job?.progress ?? null}
              speed={job?.speed ?? null}
              disabled={!info || busy || !info.audio}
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
