import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Copy, Download, Upload } from "lucide-react";
import type { MediaInfo, ViewProps } from "../types";
import * as api from "../api";
import { formatBitrate, formatBytes, formatDuration } from "../lib";
import { ErrorBar } from "../components/ui";

function fpsOf(s: any): string {
  const r = s?.avg_frame_rate;
  if (!r || r === "0/0") return "—";
  const [n, d] = String(r).split("/").map(Number);
  if (!d) return "—";
  const v = n / d;
  return Number.isFinite(v) && v > 0 ? v.toFixed(2) : "—";
}

function streamDetail(s: any): string {
  if (s.codec_type === "video") {
    return `${s.width}×${s.height} · ${fpsOf(s)} fps · ${s.pix_fmt ?? "—"}`;
  }
  if (s.codec_type === "audio") {
    return `${s.sample_rate} Hz · ${s.channels} ch · ${s.channel_layout ?? ""}`;
  }
  return String(s.codec_name ?? "");
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function highlightJson(escaped: string): string {
  // Single pass so numbers inside strings are never re-highlighted.
  return escaped.replace(
    /("(\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*")(\s*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g,
    (_m, str: string, _g: string, colon: string, num: string) => {
      if (num !== undefined) return `<span style="color:#FF5500">${num}</span>`;
      return colon
        ? `<span style="color:#A1A1AA">${str}</span>${colon}`
        : `<span style="color:#FAFAFA">${str}</span>`;
    },
  );
}

export default function InspectorView(props: ViewProps) {
  const [info, setInfo] = useState<MediaInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const [jsonQuery, setJsonQuery] = useState("");
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handledNonce = useRef(0);

  useEffect(() => {
    props.onCommand(
      info
        ? `ffprobe -v quiet -print_format json -show_format -show_streams "${info.name}"`
        : "ffprobe -v quiet -print_format json -show_format -show_streams <file>",
    );
  }, [info]);

  useEffect(() => {
    if (props.clearNonce > 0) {
      setInfo(null);
      setError(null);
      props.onFilename(null);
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
    setError(null);
    setExpanded(null);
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

  const streams: any[] = useMemo(() => info?.raw?.streams ?? [], [info]);
  const jsonText = useMemo(
    () => (info ? JSON.stringify(info.raw, null, 2) : ""),
    [info],
  );
  const filteredJson = useMemo(() => {
    if (!jsonQuery.trim()) return jsonText;
    const q = jsonQuery.toLowerCase();
    return jsonText
      .split("\n")
      .filter((l) => l.toLowerCase().includes(q))
      .join("\n");
  }, [jsonText, jsonQuery]);

  const videoCell = info?.video
    ? `${info.video.codec.toUpperCase()} · ${info.video.width}×${info.video.height} · ${info.video.fps?.toFixed(2) ?? "—"} fps`
    : "No video stream";
  const audioCell = info?.audio
    ? `${info.audio.codec.toUpperCase()} · ${info.audio.sample_rate} Hz · ${info.audio.channels} ch`
    : "No audio stream";

  return (
    <div className="h-full overflow-y-auto p-4">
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
            {busy ? "Probing…" : "Drop media or click to browse"}
          </div>
          <div className="tnum text-[11px] tracking-wide text-mut">
            VIDEO · AUDIO · CONTAINER — ANALYZED LOCALLY WITH FFPROBE
          </div>
        </div>
      ) : (
        <>
          {/* metric strip */}
          <div className="grid grid-cols-4 overflow-hidden rounded-lg border border-line bg-panel">
            {[
              { label: "Container & Size", value: info.format_name.split(",")[0].toUpperCase(), sub: formatBytes(info.size_bytes) },
              { label: "Duration & Bitrate", value: formatDuration(info.duration_s), sub: formatBitrate(info.bit_rate_bps) },
              { label: "Video Stream", value: videoCell, sub: info.video?.pix_fmt ?? "" },
              { label: "Audio Stream", value: audioCell, sub: info.audio ? formatBitrate(info.audio.bit_rate_bps) : "" },
            ].map((cell, i) => (
              <div
                key={cell.label}
                className={`px-4 py-3 ${i > 0 ? "border-l border-line" : ""}`}
              >
                <div className="text-[11px] font-medium uppercase tracking-wide text-mut">
                  {cell.label}
                </div>
                <div className="tnum mt-1 truncate text-[13px] text-tx" title={cell.value}>
                  {cell.value}
                </div>
                <div className="tnum truncate text-[11px] text-sec">{cell.sub}</div>
              </div>
            ))}
          </div>

          {/* stream topology */}
          <div className="mt-4 overflow-hidden rounded-lg border border-line">
            <table className="w-full text-left text-[12px]">
              <thead>
                <tr className="border-b border-line bg-panel text-mut">
                  <th className="w-8 px-2 py-2" />
                  <th className="px-3 py-2 font-medium">Stream</th>
                  <th className="px-3 py-2 font-medium">Codec</th>
                  <th className="px-3 py-2 font-medium">Profile</th>
                  <th className="px-3 py-2 font-medium">Details</th>
                  <th className="px-3 py-2 font-medium">Bitrate</th>
                  <th className="px-3 py-2 font-medium">Language</th>
                </tr>
              </thead>
              <tbody>
                {streams.map((s, i) => (
                  <Fragment key={i}>
                    <tr
                      onClick={() => setExpanded(expanded === i ? null : i)}
                      className="cursor-pointer border-b border-line/60 hover:bg-raise/50"
                    >
                      <td className="px-2 py-2 text-mut">
                        {expanded === i ? (
                          <ChevronDown size={14} strokeWidth={1.5} />
                        ) : (
                          <ChevronRight size={14} strokeWidth={1.5} />
                        )}
                      </td>
                      <td className="tnum px-3 py-2 uppercase text-sec">{s.codec_type}</td>
                      <td className="tnum px-3 py-2 text-tx">
                        {String(s.codec_name ?? "—").toUpperCase()}
                      </td>
                      <td className="tnum px-3 py-2 text-sec">{s.profile ?? "—"}</td>
                      <td className="tnum px-3 py-2 text-sec">{streamDetail(s)}</td>
                      <td className="tnum px-3 py-2 text-sec">
                        {s.bit_rate ? formatBitrate(Number(s.bit_rate)) : "—"}
                      </td>
                      <td className="tnum px-3 py-2 text-sec">
                        {s.tags?.language ?? "und"}
                      </td>
                    </tr>
                    {expanded === i && (
                      <tr key={`${i}-detail`} className="border-b border-line/60 bg-bay">
                        <td colSpan={7} className="px-4 py-3">
                          <div className="tnum grid grid-cols-3 gap-x-6 gap-y-1 text-[11px] md:grid-cols-4">
                            {Object.entries(s)
                              .filter(([, v]) => v == null || typeof v !== "object")
                              .map(([k, v]) => (
                                <div key={k} className="truncate">
                                  <span className="text-mut">{k}=</span>
                                  <span className="text-sec">{String(v)}</span>
                                </div>
                              ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
                {streams.length === 0 && (
                  <tr>
                    <td colSpan={7} className="px-3 py-6 text-center text-mut">
                      ffprobe returned no streams.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* raw JSON */}
          <div className="mt-4 overflow-hidden rounded-lg border border-line bg-bay">
            <div className="flex items-center gap-2 border-b border-line px-3 py-2">
              <span className="text-[12px] font-medium text-sec">Raw ffprobe JSON</span>
              <input
                value={jsonQuery}
                onChange={(e) => setJsonQuery(e.target.value)}
                placeholder="Search stream fields…"
                className="h-7 w-[220px] rounded-md border border-line bg-panel px-2.5 text-[12px] text-tx outline-none placeholder:text-mut hover:border-line2 focus:border-line2"
              />
              <div className="ml-auto flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(jsonText);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1200);
                  }}
                  className="flex h-7 items-center gap-1.5 rounded-md border border-line bg-panel px-2.5 text-[12px] text-sec hover:border-line2 hover:text-tx"
                >
                  <Copy size={13} strokeWidth={1.5} /> {copied ? "Copied" : "Copy JSON"}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const url = URL.createObjectURL(
                      new Blob([jsonText], { type: "application/json" }),
                    );
                    const a = document.createElement("a");
                    a.href = url;
                    a.download = `${info.name.replace(/\.[^.]+$/, "") || "media"}-ffprobe.json`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="flex h-7 items-center gap-1.5 rounded-md border border-line bg-panel px-2.5 text-[12px] text-sec hover:border-line2 hover:text-tx"
                >
                  <Download size={13} strokeWidth={1.5} /> Export .json
                </button>
              </div>
            </div>
            <pre
              className="tnum max-h-[420px] overflow-auto p-4 text-[11px] leading-relaxed text-sec"
              dangerouslySetInnerHTML={{
                __html: highlightJson(escapeHtml(filteredJson || " ")),
              }}
            />
          </div>
        </>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,audio/*,.mkv,.mov,.webm,.avi,.flac,.ogg,.opus"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFile(f);
          e.target.value = "";
        }}
      />
    </div>
  );
}
