import { useEffect, useRef, useState } from "react";
import { Download, FolderPlus, Play, Trash2 } from "lucide-react";
import type { BatchResultRow, Job, MediaInfo, ViewProps } from "../types";
import * as api from "../api";
import { formatBytes, formatDuration, savingsPct } from "../lib";
import { ErrorBar, SavingsBadge, Select } from "../components/ui";

const PROFILES = [
  "Web 720p H.264",
  "Archive quality (keep resolution, CRF 18)",
  "Small 480p (CRF 28)",
  "Audio 128k MP3",
  "Voice 64k mono MP3",
  "Extract best frame (PNG)",
];

interface QueueItem {
  file_id: string;
  name: string;
  info: MediaInfo | null;
  error: string | null;
  status: string;
  progress: number | null;
  output_file_id: string | null;
  before: number | null;
  after: number | null;
  resultError: string;
}

export default function BatchView(props: ViewProps) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [profile, setProfile] = useState(PROFILES[0]);
  const [appliedProfile, setAppliedProfile] = useState(PROFILES[0]);
  const [job, setJob] = useState<Job | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [zipId, setZipId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const subRef = useRef<(() => void) | null>(null);
  const startIdsRef = useRef<string[]>([]);
  const handledNonce = useRef(0);

  const running = job?.status === "running" || job?.status === "queued";

  useEffect(() => () => subRef.current?.(), []);

  useEffect(() => {
    props.onCommand(
      `mediaforge batch --profile "${appliedProfile}" --files ${items.length}  # sequential ffmpeg`,
    );
    props.onActiveJob(Boolean(running));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [profile, appliedProfile, items.length, running]);

  useEffect(() => {
    if (props.clearNonce > 0) {
      subRef.current?.();
      setItems([]);
      setJob(null);
      setError(null);
      setZipId(null);
      props.onFilename(null);
      props.onActiveJob(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.clearNonce]);

  useEffect(() => {
    if (!props.injected || props.injected.nonce === handledNonce.current) return;
    handledNonce.current = props.injected.nonce;
    if (props.injected.kind === "file") void addFiles([props.injected.file]);
    else void addInfo(props.injected.info);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.injected?.nonce]);

  async function addInfo(info: MediaInfo) {
    setItems((prev) => [
      ...prev,
      {
        file_id: info.file_id,
        name: info.name,
        info,
        error: null,
        status: "queued",
        progress: null,
        output_file_id: null,
        before: info.size_bytes,
        after: null,
        resultError: "",
      },
    ]);
  }

  async function addFiles(files: File[]) {
    setBusy(true);
    setError(null);
    for (const f of files) {
      try {
        const info = await api.uploadFile(f);
        await addInfo(info);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setItems((prev) => [
          ...prev,
          {
            file_id: "",
            name: f.name,
            info: null,
            error: msg,
            status: "unreadable",
            progress: null,
            output_file_id: null,
            before: f.size,
            after: null,
            resultError: msg,
          },
        ]);
      }
    }
    setBusy(false);
  }

  function applyResults(results: BatchResultRow[]) {
    setItems((prev) =>
      prev.map((item) => {
        const idPos = startIdsRef.current.indexOf(item.file_id);
        const r = idPos >= 0 ? results[idPos] : undefined;
        if (!r) return item;
        return {
          ...item,
          status: r.status,
          output_file_id: r.output_file_id ?? item.output_file_id,
          after: r.after_bytes,
          resultError: r.error || "",
        };
      }),
    );
  }

  async function startQueue() {
    const ids = items.filter((i) => i.file_id).map((i) => i.file_id);
    if (!ids.length) return;
    setError(null);
    setZipId(null);
    subRef.current?.();
    startIdsRef.current = ids;
    setAppliedProfile(profile);
    setItems((prev) =>
      prev.map((i) => ({ ...i, status: i.file_id ? "queued" : i.status, progress: null })),
    );
    try {
      const started = await api.startJob("/jobs/batch", {
        file_ids: ids,
        profile,
        hardware: props.hardware,
      });
      setJob(started);
      props.onActiveJob(true);
      subRef.current = api.subscribeJob(started.id, (j) => {
        setJob(j);
        props.onLog(j.log_tail ?? []);
        props.onActiveJob(j.status === "running" || j.status === "queued");
        if (j.results) applyResults(j.results as BatchResultRow[]);
        // active-row progress from overall fraction
        if (j.progress != null && startIdsRef.current.length) {
          const n = startIdsRef.current.length;
          const idx = Math.min(n - 1, Math.floor(j.progress * n));
          const activeId = startIdsRef.current[idx];
          setItems((prev) =>
            prev.map((i) =>
              i.file_id === activeId && i.status !== "done"
                ? {
                    ...i,
                    status: "processing",
                    progress: Math.max(0, Math.min(1, j.progress! * n - idx)),
                  }
                : i,
            ),
          );
        }
        if (j.status === "done") {
          if (j.result?.zip_file_id) setZipId(j.result.zip_file_id);
        }
        if (j.status === "failed") setError(j.error || "Batch failed.");
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const doneItems = items.filter((i) => i.status === "done");
  const totalBefore = doneItems.reduce((s, i) => s + (i.before ?? 0), 0);
  const totalAfter = doneItems.reduce((s, i) => s + (i.after ?? 0), 0);

  function specs(i: QueueItem): string {
    if (!i.info) return "unreadable";
    const v = i.info.video;
    const a = i.info.audio;
    const parts: string[] = [];
    if (v) parts.push(`${v.codec.toUpperCase()} ${v.width}×${v.height}`);
    if (a) parts.push(`${a.codec.toUpperCase()} ${a.channels}ch`);
    return parts.join(" · ") || i.info.format_name;
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto p-4">
      <ErrorBar message={error} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="flex h-8 items-center gap-2 rounded-md border border-line bg-bay px-3 text-[12px] font-medium text-tx hover:border-line2"
        >
          <FolderPlus size={14} strokeWidth={1.5} /> Add Files
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="video/*,audio/*,.mkv,.mov,.webm,.flac,.ogg,.opus"
          className="hidden"
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            if (files.length) void addFiles(files);
            e.target.value = "";
          }}
        />
        <div className="w-[280px]">
          <Select
            value={profile}
            onChange={(v) => setProfile(v)}
            options={PROFILES.map((p) => ({ value: p, label: p }))}
          />
        </div>
        <button
          type="button"
          onClick={() => setAppliedProfile(profile)}
          className="h-8 rounded-md border border-line bg-bay px-3 text-[12px] text-sec hover:border-line2 hover:text-tx"
        >
          Apply Preset to All
        </button>
        <div className="ml-auto flex items-center gap-2">
          {zipId && (
            <a
              href={api.downloadUrl(zipId)}
              className="flex h-8 items-center gap-2 rounded-md border border-line bg-bay px-3 text-[12px] font-medium text-tx hover:border-line2"
            >
              <Download size={14} strokeWidth={1.5} /> Download All (.zip)
            </a>
          )}
          <button
            type="button"
            disabled={running || items.filter((i) => i.file_id).length === 0 || busy}
            onClick={() => void startQueue()}
            className="flex h-8 items-center gap-2 rounded-md bg-signal px-3.5 text-[12px] font-semibold text-white hover:bg-signalh disabled:opacity-40"
          >
            <Play size={14} strokeWidth={1.5} /> Start Queue
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-lg border border-line">
        <table className="w-full text-left text-[12px]">
          <thead>
            <tr className="border-b border-line bg-panel text-mut">
              <th className="px-3 py-2 font-medium">File</th>
              <th className="px-3 py-2 font-medium">Input Specs</th>
              <th className="px-3 py-2 font-medium">Duration</th>
              <th className="px-3 py-2 font-medium">Preset</th>
              <th className="w-[220px] px-3 py-2 font-medium">Status / Progress</th>
              <th className="px-3 py-2 font-medium">Size Delta</th>
              <th className="px-3 py-2 text-right font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-mut">
                  Queue is empty. Drag files anywhere, or use Add Files.
                </td>
              </tr>
            )}
            {items.map((i, idx) => (
              <tr key={`${i.file_id}-${idx}`} className="border-b border-line/60 hover:bg-raise/40">
                <td className="max-w-[220px] truncate px-3 py-2 text-tx" title={i.name}>
                  {i.name}
                </td>
                <td className="tnum px-3 py-2 text-sec">{specs(i)}</td>
                <td className="tnum px-3 py-2 text-sec">
                  {i.info ? formatDuration(i.info.duration_s) : "—"}
                </td>
                <td className="px-3 py-2 text-sec">{appliedProfile}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`tnum text-[11px] ${
                        i.status === "done"
                          ? "text-phosphor"
                          : i.status === "processing"
                            ? "text-signal"
                            : i.status === "failed" || i.status === "unreadable"
                              ? "text-[#F87171]"
                              : "text-mut"
                      }`}
                    >
                      {i.status}
                      {i.status === "processing" && job?.speed
                        ? ` · ${job.speed.toFixed(1)}×`
                        : ""}
                    </span>
                  </div>
                  {(i.status === "processing" || running) && i.progress != null && (
                    <div className="mt-1 h-[3px] w-full rounded-full bg-bay">
                      <div
                        className="h-full rounded-full bg-signal transition-[width] duration-200"
                        style={{ width: `${Math.round(i.progress * 100)}%` }}
                      />
                    </div>
                  )}
                  {i.resultError && i.status !== "processing" && (
                    <div className="mt-0.5 max-w-[220px] truncate text-[11px] text-[#F87171]" title={i.resultError}>
                      {i.resultError}
                    </div>
                  )}
                </td>
                <td className="px-3 py-2">
                  {i.after != null && i.before != null ? (
                    <span className="flex items-center gap-2">
                      <span className="tnum text-sec">
                        {formatBytes(i.before)} → {formatBytes(i.after)}
                      </span>
                      <SavingsBadge pct={savingsPct(i.before, i.after)} />
                    </span>
                  ) : (
                    <span className="tnum text-mut">{formatBytes(i.before)}</span>
                  )}
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center justify-end gap-1">
                    {i.output_file_id && (
                      <a
                        href={api.downloadUrl(i.output_file_id)}
                        aria-label={`Download output for ${i.name}`}
                        className="flex h-7 w-7 items-center justify-center rounded-md border border-line bg-bay text-sec hover:border-line2 hover:text-tx"
                      >
                        <Download size={13} strokeWidth={1.5} />
                      </a>
                    )}
                    <button
                      type="button"
                      aria-label={`Remove ${i.name}`}
                      disabled={running}
                      onClick={() =>
                        setItems((prev) => prev.filter((_, j) => j !== idx))
                      }
                      className="flex h-7 w-7 items-center justify-center rounded-md border border-line bg-bay text-sec hover:border-line2 hover:text-tx disabled:opacity-40"
                    >
                      <Trash2 size={13} strokeWidth={1.5} />
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {job && job.status !== "queued" && (
        <div className="mt-3 flex items-center gap-3">
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-bay">
            <div
              className="h-full bg-signal transition-[width] duration-200"
              style={{
                width: `${job.status === "done" ? 100 : Math.round((job.progress ?? 0) * 100)}%`,
              }}
            />
          </div>
          <span className="tnum text-[11px] text-sec">
            {job.message}
            {job.speed ? ` · ${job.speed.toFixed(1)}×` : ""}
          </span>
          {running && (
            <button
              type="button"
              onClick={() => job && void api.cancelJob(job.id)}
              className="h-7 rounded-md border border-line bg-bay px-2.5 text-[12px] text-sec hover:border-line2 hover:text-tx"
            >
              Cancel queue
            </button>
          )}
        </div>
      )}

      {doneItems.length > 0 && (
        <div className="tnum mt-3 flex items-center gap-4 text-[12px] text-sec">
          <span>
            {doneItems.length}/{items.filter((i) => i.file_id).length} complete
          </span>
          <span>
            {formatBytes(totalBefore)} → {formatBytes(totalAfter)}
          </span>
          <SavingsBadge pct={savingsPct(totalBefore, totalAfter)} />
        </div>
      )}

    </div>
  );
}
