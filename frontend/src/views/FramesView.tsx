import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, Download, ScanSearch, Upload } from "lucide-react";
import type { Job, MediaInfo, ScanCandidate, ViewProps } from "../types";
import * as api from "../api";
import { formatTimecode, isTypingTarget } from "../lib";
import { EncodeButton, ErrorBar, Field, MeterBar, Segmented } from "../components/ui";

interface GalleryItem {
  file_id: string;
  ts: number;
  source: "capture" | "scan";
  candidate?: ScanCandidate;
}

/** Micro-meter normalization, mirroring core/frames.py scoring factors. */
function factors(c: ScanCandidate) {
  return {
    sharp: Math.min(Math.log1p(c.sharpness) / 7.0, 1),
    luma: Math.max(0, 1 - Math.abs(c.brightness - 135) / 100),
    detail: Math.min(c.edge_density / 0.15, 1),
  };
}

export default function FramesView(props: ViewProps) {
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [curTime, setCurTime] = useState(0);
  const [fmt, setFmt] = useState("jpg");
  const [quality, setQuality] = useState(90);
  const [candidatesInput, setCandidatesInput] = useState(40);
  const [gallery, setGallery] = useState<GalleryItem[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [stripIds, setStripIds] = useState<string[]>([]);
  const [zipId, setZipId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const subRef = useRef<(() => void) | null>(null);
  const handledNonce = useRef(0);
  const stateRef = useRef({ info, curTime, fmt, quality, active: props.active });
  stateRef.current = { info, curTime, fmt, quality, active: props.active };

  const scanning = job?.status === "running" || job?.status === "queued";
  const duration = info?.duration_s ?? 0;

  useEffect(() => () => subRef.current?.(), []);

  useEffect(() => {
    props.onCommand(
      `ffmpeg -y -ss ${curTime.toFixed(3)} -i "${info?.name ?? "input.mp4"}" -frames:v 1 -q:v 2 frame.${fmt}`,
    );
  }, [curTime, fmt, info]);

  useEffect(() => {
    if (props.clearNonce > 0) {
      subRef.current?.();
      setInfo(null);
      setJob(null);
      setError(null);
      setGallery([]);
      setStripIds([]);
      setSelected(new Set());
      setZipId(null);
      props.onFilename(null);
      props.onActiveJob(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.clearNonce]);

  useEffect(() => {
    if (!props.injected || props.injected.nonce === handledNonce.current) return;
    handledNonce.current = props.injected.nonce;
    if (props.injected.kind === "info") void acceptInfo(props.injected.info);
    else void handleFile(props.injected.file);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.injected?.nonce]);

  async function acceptInfo(i: MediaInfo) {
    setInfo(i);
    setJob(null);
    setError(null);
    setGallery([]);
    setStripIds([]);
    setSelected(new Set());
    setZipId(null);
    props.onFilename(i.name);
    try {
      const strip = await api.stripFrames(i.file_id, 12, "jpg");
      setStripIds(strip.file_ids);
    } catch {
      setStripIds([]);
    }
  }

  async function handleFile(file: File) {
    setBusy(true);
    setError(null);
    try {
      await acceptInfo(await api.uploadFile(file));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const captureAt = useCallback(async (ts: number) => {
    const s = stateRef.current;
    if (!s.info) return;
    try {
      const { file_id } = await api.captureFrame(
        s.info.file_id, ts, s.fmt, s.quality,
      );
      setGallery((g) => [{ file_id, ts, source: "capture" }, ...g]);
      setSelected((sel) => new Set(sel).add(file_id));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);

  // C captures the current frame (when not typing).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!stateRef.current.active) return;
      if ((e.key === "c" || e.key === "C") && !e.metaKey && !e.ctrlKey && !isTypingTarget(e)) {
        e.preventDefault();
        void captureAt(stateRef.current.curTime);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [captureAt]);

  async function startScan() {
    if (!info) return;
    setError(null);
    subRef.current?.();
    props.onCommand(
      `opencv score_frames("${info.name}", candidates=${candidatesInput}, top_k=6)  # sharpness + luma + edges`,
    );
    try {
      const started = await api.startJob("/jobs/frames/scan", {
        file_id: info.file_id,
        n_candidates: candidatesInput,
        format: fmt,
      });
      setJob(started);
      props.onActiveJob(true);
      subRef.current = api.subscribeJob(started.id, (j) => {
        setJob(j);
        props.onLog(j.log_tail ?? []);
        props.onActiveJob(j.status === "running" || j.status === "queued");
        if (j.status === "done" && j.result?.candidates) {
          const cands = j.result.candidates as ScanCandidate[];
          setGallery((g) => [
            ...cands.map((c) => ({
              file_id: c.file_id,
              ts: c.timestamp_s,
              source: "scan" as const,
              candidate: c,
            })),
            ...g.filter((x) => x.source === "capture"),
          ]);
          setSelected(new Set(cands.map((c) => c.file_id)));
        }
        if (j.status === "failed") setError(j.error || "Scan failed.");
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function downloadZip() {
    const ids = gallery.filter((g) => selected.has(g.file_id)).map((g) => g.file_id);
    if (!ids.length) return;
    try {
      const { file_id } = await api.zipFrames(ids);
      setZipId(file_id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function toggleSelected(id: string) {
    setSelected((sel) => {
      const next = new Set(sel);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function seek(ts: number) {
    const v = videoRef.current;
    if (v) v.currentTime = ts;
    setCurTime(ts);
  }

  const stripTs = (idx: number) => {
    if (!duration || stripIds.length === 0) return 0;
    const lo = duration * 0.05;
    const hi = duration * 0.95;
    if (stripIds.length === 1) return (lo + hi) / 2;
    return lo + (idx * (hi - lo)) / (stripIds.length - 1);
  };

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
              {busy ? "Reading media…" : "Drop video or click to browse"}
            </div>
            <div className="tnum text-[11px] tracking-wide text-mut">MP4 · MOV · MKV · WEBM</div>
          </div>
        ) : (
          <>
            <div className="overflow-hidden rounded-lg border border-line bg-black">
              <video
                ref={videoRef}
                src={api.contentUrl(info.file_id)}
                className="aspect-video w-full bg-black"
                onTimeUpdate={() => setCurTime(videoRef.current?.currentTime ?? 0)}
                controls
              />
            </div>
            <div className="tnum mt-2 text-[11px] text-mut">
              {formatTimecode(curTime)} · press C to capture this frame
            </div>

            {/* filmstrip */}
            {stripIds.length > 0 && (
              <div className="mt-3 flex gap-1.5 overflow-x-auto pb-1">
                {stripIds.map((id, i) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => seek(stripTs(i))}
                    className="group relative w-[120px] shrink-0"
                  >
                    <img
                      src={api.contentUrl(id)}
                      alt=""
                      className="aspect-video w-full rounded border border-line object-cover group-hover:border-line2"
                    />
                    <span className="tnum absolute bottom-1 left-1 rounded bg-black/75 px-1 py-px text-[9px] text-sec">
                      {formatTimecode(stripTs(i)).slice(0, 8)}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* gallery */}
            {gallery.length > 0 && (
              <div className="mt-5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[12px] font-medium text-sec">
                    Captured ({gallery.length})
                  </span>
                  <span className="tnum text-[11px] text-mut">
                    {selected.size} selected
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-3 xl:grid-cols-3">
                  {gallery.map((g) => {
                    const f = g.candidate ? factors(g.candidate) : null;
                    const isSel = selected.has(g.file_id);
                    return (
                      <div
                        key={g.file_id}
                        className={`overflow-hidden rounded-lg border bg-bay ${
                          isSel ? "border-line2" : "border-line opacity-70"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => toggleSelected(g.file_id)}
                          className="relative block w-full"
                        >
                          <img
                            src={api.contentUrl(g.file_id)}
                            alt=""
                            className="aspect-video w-full object-cover"
                          />
                          <span
                            className={`absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded border ${
                              isSel
                                ? "border-signal bg-signal text-white"
                                : "border-line2 bg-black/60 text-transparent"
                            }`}
                          >
                            <Check size={12} strokeWidth={2} />
                          </span>
                          {g.candidate && (
                            <span className="tnum absolute left-2 top-2 rounded bg-black/75 px-1.5 py-0.5 text-[10px] text-tx">
                              {g.candidate.score.toFixed(1)}
                            </span>
                          )}
                        </button>
                        <div className="space-y-1.5 p-2.5">
                          <div className="tnum text-[11px] text-sec">
                            t = {formatTimecode(g.ts)}
                            {g.candidate
                              ? ` · sharp ${g.candidate.sharpness.toFixed(0)} · luma ${g.candidate.brightness.toFixed(0)} · detail ${(g.candidate.edge_density * 100).toFixed(1)}%`
                              : ""}
                          </div>
                          {f && (
                            <>
                              <MeterBar label="Sharp" value={f.sharp} />
                              <MeterBar label="Luma" value={f.luma} />
                              <MeterBar label="Detail" value={f.detail} />
                            </>
                          )}
                          <a
                            href={api.downloadUrl(g.file_id)}
                            className="tnum flex items-center gap-1 pt-0.5 text-[11px] text-sec hover:text-tx"
                          >
                            <Download size={12} strokeWidth={1.5} /> frame.{fmt}
                          </a>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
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

      <aside className="flex w-[340px] shrink-0 flex-col border-l border-line bg-panel">
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          <Field label="Export format">
            <Segmented
              value={fmt}
              onChange={(v) => setFmt(v)}
              options={[
                { value: "png", label: "PNG" },
                { value: "webp", label: "WEBP" },
                { value: "jpg", label: "JPG" },
              ]}
            />
          </Field>
          <div>
            <div className="mb-1 flex items-baseline justify-between">
              <span className="text-[12px] font-medium text-sec">Quality</span>
              <span className="tnum text-[12px] text-tx">{quality}</span>
            </div>
            <input
              type="range"
              min={1}
              max={100}
              value={quality}
              onChange={(e) => setQuality(Number(e.target.value))}
              disabled={fmt === "png"}
              className="w-full disabled:opacity-40"
              aria-label="Quality"
            />
            <div className="text-[11px] text-mut">
              {fmt === "png" ? "PNG is lossless; quality does not apply." : "JPEG/WebP only."}
            </div>
          </div>
          <Field label="Candidates to score">
            <input
              type="number"
              min={10}
              max={120}
              step={5}
              value={candidatesInput}
              onChange={(e) =>
                setCandidatesInput(Math.max(10, Math.min(120, Number(e.target.value) || 40)))
              }
              className="tnum h-8 w-full rounded-md border border-line bg-bay px-2.5 text-[13px] text-tx outline-none hover:border-line2 focus:border-line2"
            />
            <div className="mt-1.5 text-[11px] leading-relaxed text-mut">
              Heuristic CV, not AI: Laplacian sharpness ×0.5, Canny edge density ×0.3,
              exposure (ideal luma ≈135) ×0.2. Skips the first/last 5%.
            </div>
          </Field>
          {job?.status === "failed" && (
            <div className="rounded-md border border-line bg-bay px-3 py-2 text-[12px] text-[#FCA5A5]">
              {job.error}
            </div>
          )}
        </div>
        <div className="space-y-2 border-t border-line p-3">
          <EncodeButton
            label="Scan Best Frames"
            running={Boolean(scanning)}
            progress={job?.progress ?? null}
            speed={job?.speed ?? null}
            disabled={!info || busy}
            onClick={() => void startScan()}
            onCancel={() => {
              if (job) void api.cancelJob(job.id);
            }}
          />
          <button
            type="button"
            disabled={!info}
            onClick={() => void captureAt(curTime)}
            className="flex h-9 w-full items-center justify-center gap-2 rounded-md border border-line bg-bay text-[12px] font-medium text-tx hover:border-line2 disabled:opacity-40"
          >
            <Camera size={14} strokeWidth={1.5} /> Capture Frame
            <kbd className="tnum rounded border border-line2 bg-raise px-1 text-[10px] text-sec">C</kbd>
          </button>
          {zipId ? (
            <a
              href={api.downloadUrl(zipId)}
              className="flex h-9 items-center justify-center gap-2 rounded-md bg-signal text-[12px] font-semibold text-white hover:bg-signalh"
            >
              <Download size={14} strokeWidth={1.5} /> Download ZIP ({selected.size})
            </a>
          ) : (
            <button
              type="button"
              disabled={selected.size === 0}
              onClick={() => void downloadZip()}
              className="flex h-9 w-full items-center justify-center gap-2 rounded-md border border-line bg-bay text-[12px] font-medium text-sec hover:border-line2 hover:text-tx disabled:opacity-40"
            >
              <ScanSearch size={14} strokeWidth={1.5} /> Download Selected as ZIP
            </button>
          )}
        </div>
      </aside>
    </div>
  );
}
