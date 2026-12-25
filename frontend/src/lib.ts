/** Formatting helpers mirrored from utils/formatters.py (display only). */

export function formatBytes(n: number | null | undefined): string {
  if (!n) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  let v = n;
  for (const u of units) {
    if (v < 1024 || u === "GiB") return u === "B" ? `${v} B` : `${v.toFixed(2)} ${u}`;
    v /= 1024;
  }
  return `${v.toFixed(2)} GiB`;
}

export function formatBitrate(bps: number | null | undefined): string {
  if (!bps) return "—";
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mb/s`;
  return `${Math.round(bps / 1000)} kb/s`;
}

export function formatDuration(sec: number | null | undefined): string {
  if (sec == null) return "—";
  const t = Math.round(sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function formatTimecode(sec: number): string {
  const t = Math.max(0, sec);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = Math.floor(t % 60);
  const f = Math.floor((t % 1) * 30);
  return `${pad(h)}:${pad(m)}:${pad(s)}:${pad(f)}`;
}

function pad(n: number): string {
  return n.toString().padStart(2, "0");
}

export function savingsPct(before: number, after: number): number {
  if (!before) return 0;
  return (1 - after / before) * 100;
}

/** Mirror of core/video.compute_target_bitrates (2% safety margin). */
export function targetVideoKbps(
  targetMb: number,
  durationS: number,
  audioKbps: number,
): number | null {
  if (!durationS || durationS <= 0) return null;
  const total = (targetMb * 8 * 1024 * 1024) / durationS / 1000 * 0.98;
  const video = total - audioKbps;
  return video < 30 ? null : video;
}

export function isTypingTarget(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement | null;
  if (!t) return false;
  if (t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable) {
    return true;
  }
  if (t.tagName === "INPUT") {
    // Sliders/checkboxes keep keyboard shortcuts alive after interaction.
    const type = (t as HTMLInputElement).type;
    return !["range", "checkbox", "radio", "file", "button", "submit"].includes(type);
  }
  return false;
}
