export type ViewKey = "video" | "audio" | "frames" | "batch" | "inspector";

export interface StreamInfo {
  codec: string;
  width: number | null;
  height: number | null;
  fps: number | null;
  pix_fmt: string | null;
  profile: string | null;
  sample_rate: number | null;
  channels: number | null;
  bit_rate_bps: number | null;
}

export interface MediaInfo {
  file_id: string;
  name: string;
  path: string;
  format_name: string;
  duration_s: number | null;
  size_bytes: number | null;
  bit_rate_bps: number | null;
  video: StreamInfo | null;
  audio: StreamInfo | null;
  raw: any;
}

export interface Job {
  id: string;
  kind: string;
  status: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: number | null;
  speed: number | null;
  message: string;
  log_tail: string[];
  error: string;
  result: any | null;
  results: any[] | null;
}

export interface BatchResultRow {
  input: string;
  output: string | null;
  output_file_id?: string | null;
  status: string;
  error: string;
  before_bytes: number | null;
  after_bytes: number | null;
}

export interface EngineInfo {
  ffmpeg: boolean;
  ffprobe: boolean;
  ffmpeg_version: string;
  encoders: Record<string, boolean>;
  temp_bytes: number;
}

export interface ScanCandidate {
  file_id: string;
  timestamp_s: number;
  sharpness: number;
  brightness: number;
  edge_density: number;
  score: number;
}

export type Injected =
  | { kind: "file"; file: File; nonce: number }
  | { kind: "info"; info: MediaInfo; nonce: number }
  | null;

export interface VideoPresetRequest {
  name: string;
  nonce: number;
}

export interface ViewProps {
  hardware: string;
  /** True only for the currently visible tool (views stay mounted). */
  active?: boolean;
  injected: Injected;
  clearNonce: number;
  onCommand: (cmd: string) => void;
  onLog: (lines: string[]) => void;
  onFilename: (name: string | null) => void;
  onActiveJob: (active: boolean) => void;
  onSample: () => void;
}
