import type { EngineInfo, Job, MediaInfo } from "./types";

const API = "/api";

const FINAL_JOB_STATUSES = new Set(["done", "failed", "cancelled"]);

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, init);
  if (!res.ok) {
    let detail = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body?.detail) detail = String(body.detail);
    } catch {
      /* keep status text */
    }
    throw new Error(detail);
  }
  return res.json() as Promise<T>;
}

function postJson<T>(path: string, body: unknown): Promise<T> {
  return json<T>(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function uploadFile(file: File): Promise<MediaInfo> {
  const form = new FormData();
  form.append("file", file);
  const up = await json<{ file_id: string }>("/files", { method: "POST", body: form });
  return getInfo(up.file_id);
}

export function getInfo(fileId: string): Promise<MediaInfo> {
  return json<MediaInfo>(`/files/${fileId}/info`);
}

export const contentUrl = (fileId: string) => `${API}/files/${fileId}/content`;
export const downloadUrl = (fileId: string) => `${API}/files/${fileId}/download`;
export const frameUrl = (fileId: string, ts: number, fmt = "jpg", quality?: number) =>
  `${API}/files/${fileId}/frame?timestamp=${ts.toFixed(2)}&format=${fmt}` +
  (quality ? `&quality=${quality}` : "");

export function startJob<T extends Record<string, unknown>>(path: string, body: T): Promise<Job> {
  return postJson<Job>(path, body);
}

export function subscribeJob(
  jobId: string,
  onJob: (job: Job) => void,
): () => void {
  let stopped = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const es = new EventSource(`${API}/jobs/${jobId}/events`);
  es.onmessage = (ev) => {
    stopPolling();
    try {
      onJob(JSON.parse(ev.data) as Job);
    } catch {
      /* ignore malformed frames */
    }
  };
  es.onerror = () => {
    if (stopped || pollTimer) return;
    // The SSE connection failed (e.g., the Vercel rewrite proxy dropped
    // it). EventSource auto-reconnects, but as a safety net fall back to
    // polling the job so the UI still learns its final state.
    pollTimer = setInterval(async () => {
      if (stopped) {
        stopPolling();
        return;
      }
      try {
        const res = await fetch(`${API}/jobs/${jobId}`);
        if (!res.ok) return;
        const j = (await res.json()) as Job;
        onJob(j);
        if (j.status && FINAL_JOB_STATUSES.has(j.status)) stopPolling();
      } catch {
        /* transient network error; retry on next tick */
      }
    }, 5000);
  };
  return () => {
    stopped = true;
    stopPolling();
    es.close();
  };
}

export function cancelJob(jobId: string): Promise<Job> {
  return json<Job>(`/jobs/${jobId}/cancel`, { method: "POST" });
}

export function captureFrame(
  fileId: string,
  timestampS: number,
  format: string,
  quality?: number,
): Promise<{ file_id: string }> {
  return postJson("/frames/capture", {
    file_id: fileId,
    timestamp_s: timestampS,
    format,
    quality: quality ?? null,
  });
}

export function stripFrames(
  fileId: string,
  count = 12,
  format = "jpg",
): Promise<{ file_ids: string[] }> {
  return postJson("/frames/strip", { file_id: fileId, count, format });
}

export function zipFrames(fileIds: string[]): Promise<{ file_id: string }> {
  return postJson("/frames/zip", { file_ids: fileIds });
}

export function analyzeLoudness(fileId: string): Promise<Record<string, number>> {
  return postJson("/audio/loudness", { file_id: fileId });
}

export function loadSample(): Promise<MediaInfo> {
  return postJson<MediaInfo>("/sample", {});
}

export function clearWorkspace(): Promise<{ temp_bytes: number }> {
  return json("/workspace/clear", { method: "POST" });
}

export function getHealth(): Promise<EngineInfo> {
  return json<EngineInfo>("/health");
}
