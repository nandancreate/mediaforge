import { useCallback, useEffect, useRef, useState } from "react";
import { motion, useReducedMotion } from "framer-motion";
import {
  AudioLines,
  Check,
  ChevronDown,
  ChevronUp,
  Clapperboard,
  Copy,
  FolderOpen,
  Layers,
  PanelLeftClose,
  PanelLeftOpen,
  ScanSearch,
  Search,
  Settings2,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import type { EngineInfo, Injected, VideoPresetRequest, ViewKey } from "./types";
import * as api from "./api";
import { formatBytes, isTypingTarget } from "./lib";
import CommandPalette from "./components/CommandPalette";
import VideoView from "./views/VideoView";
import AudioView from "./views/AudioView";
import FramesView from "./views/FramesView";
import BatchView from "./views/BatchView";
import InspectorView from "./views/InspectorView";

const NAV: { key: ViewKey; label: string; icon: typeof Clapperboard; hint: string }[] = [
  { key: "video", label: "Video Compressor", icon: Clapperboard, hint: "1" },
  { key: "audio", label: "Audio Optimizer", icon: AudioLines, hint: "2" },
  { key: "frames", label: "Frames", icon: ScanSearch, hint: "3" },
  { key: "batch", label: "Batch Queue", icon: Layers, hint: "4" },
  { key: "inspector", label: "Inspector", icon: FolderOpen, hint: "5" },
];

const HARDWARE_OPTIONS = [
  { value: "Auto", label: "Auto" },
  { value: "NVIDIA NVENC", label: "NVENC" },
  { value: "Apple VideoToolbox", label: "VideoToolbox" },
  { value: "Intel QSV", label: "QSV" },
  { value: "CPU (libx264/libx265)", label: "CPU x264" },
];

function highlightCommand(cmd: string) {
  return cmd.split(/\s+/).map((tok, i) => {
    let cls = "text-sec";
    if (i === 0) cls = "text-signal";
    else if (tok.startsWith("-")) cls = "text-tx";
    else if (tok.startsWith('"')) cls = "text-sec";
    return (
      <span key={i} className={cls}>
        {tok}{" "}
      </span>
    );
  });
}

export default function App() {
  const [view, setView] = useState<ViewKey>("video");
  const [collapsed, setCollapsed] = useState(false);
  const [hardware, setHardware] = useState("Auto");
  const [engine, setEngine] = useState<EngineInfo | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Injected files/samples are routed only to the view active at drop/load
  // time — never replayed into a view the user merely navigates to later.
  const [injected, setInjected] = useState<{
    payload: Injected;
    target: ViewKey;
  } | null>(null);
  const [clearNonce, setClearNonce] = useState(0);
  const [filename, setFilename] = useState<string | null>(null);
  const [batchActive, setBatchActive] = useState(false);
  const [ribbonCmd, setRibbonCmd] = useState("ffmpeg — load media to preview the generated command");
  const [ribbonLog, setRibbonLog] = useState<string[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [videoPreset, setVideoPreset] = useState<VideoPresetRequest | null>(null);

  const dragDepth = useRef(0);
  const reduceMotion = useReducedMotion();

  const [healthFailed, setHealthFailed] = useState(false);
  const refreshEngine = useCallback(async () => {
    try {
      setEngine(await api.getHealth());
      setHealthFailed(false);
    } catch {
      setEngine(null);
      setHealthFailed(true);
    }
  }, []);

  useEffect(() => {
    void refreshEngine();
  }, [refreshEngine]);

  // Views stay mounted (hidden) so loaded files/jobs survive navigation.
  // Ribbon command/log/filename are tracked per view and restored on switch.
  const cmdByView = useRef<Partial<Record<ViewKey, string>>>({});
  const logByView = useRef<Partial<Record<ViewKey, string[]>>>({});
  const filenameByView = useRef<Partial<Record<ViewKey, string | null>>>({});
  const activeRef = useRef<ViewKey>(view);
  useEffect(() => {
    activeRef.current = view;
  }, [view]);

  const goto = useCallback((v: ViewKey) => {
    setView(v);
    setFilename(filenameByView.current[v] ?? null);
    setRibbonCmd(
      cmdByView.current[v] ??
        "ffmpeg — load media to preview the generated command",
    );
    setRibbonLog(logByView.current[v] ?? []);
    setSettingsOpen(false);
  }, []);

  const loadSample = useCallback(async () => {
    try {
      const info = await api.loadSample();
      setView("video");
      setInjected({
        payload: { kind: "info", info, nonce: Date.now() },
        target: "video",
      });
      void refreshEngine();
    } catch {
      /* surfaced by the view's own error state after injection attempts */
    }
  }, [refreshEngine]);

  const clearTemp = useCallback(async () => {
    try {
      await api.clearWorkspace();
    } catch {
      /* still reset local state */
    }
    setInjected(null);
    setFilename(null);
    setClearNonce((n) => n + 1);
    void refreshEngine();
  }, [refreshEngine]);

  const applyVideoPreset = useCallback((name: string) => {
    setView("video");
    setVideoPreset({ name, nonce: Date.now() });
  }, []);

  // keyboard: ⌘K palette, 1-5 tools
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        return;
      }
      if (e.key === "Escape") {
        setPaletteOpen(false);
        setSettingsOpen(false);
        return;
      }
      if (paletteOpen || isTypingTarget(e)) return;
      const idx = ["1", "2", "3", "4", "5"].indexOf(e.key);
      if (idx >= 0) goto(NAV[idx].key);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [paletteOpen, goto]);

  // global drag & drop
  useEffect(() => {
    const hasFiles = (e: DragEvent) => e.dataTransfer?.types.includes("Files");
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current += 1;
      setDragActive(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragActive(false);
    };
    const onOver = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepth.current = 0;
      setDragActive(false);
      const f = e.dataTransfer?.files?.[0];
      if (f)
        setInjected({
          payload: { kind: "file", file: f, nonce: Date.now() },
          target: activeRef.current,
        });
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  const engineReady = Boolean(engine?.ffmpeg && engine?.ffprobe);
  const ffmpegVer = engine?.ffmpeg_version?.split(" ")[0] ?? "—";
  const viewLabel = NAV.find((n) => n.key === view)?.label ?? "MediaForge";

  const propsFor = (k: ViewKey) => ({
    hardware,
    active: view === k,
    injected:
      view === k && injected?.target === k ? injected.payload : null,
    clearNonce,
    onCommand: (c: string) => {
      cmdByView.current[k] = c;
      if (activeRef.current === k) setRibbonCmd(c);
    },
    onLog: (l: string[]) => {
      logByView.current[k] = l;
      if (activeRef.current === k) setRibbonLog(l);
    },
    onFilename: (name: string | null) => {
      filenameByView.current[k] = name;
      if (activeRef.current === k) setFilename(name);
    },
    onActiveJob:
      k === "batch" ? (a: boolean) => setBatchActive(a) : (_a: boolean) => {},
    onSample: () => void loadSample(),
  });

  const renderView = (k: ViewKey) => {
    switch (k) {
      case "video":
        return <VideoView {...propsFor(k)} videoPreset={videoPreset} />;
      case "audio":
        return <AudioView {...propsFor(k)} />;
      case "frames":
        return <FramesView {...propsFor(k)} />;
      case "batch":
        return <BatchView {...propsFor(k)} />;
      case "inspector":
        return <InspectorView {...propsFor(k)} />;
    }
  };

  return (
    <div className="flex h-screen overflow-hidden bg-ink text-tx">
      {/* Left rail */}
      <aside
        className={`flex shrink-0 flex-col border-r border-line bg-panel transition-[width] duration-150 ${
          collapsed ? "w-[56px]" : "w-[220px]"
        }`}
      >
        <div className="flex h-11 items-center gap-2 border-b border-line px-3">
          {collapsed ? (
            <span className="tnum mx-auto text-[11px] font-semibold text-tx">MF</span>
          ) : (
            <>
              <span className="text-[13px] font-semibold tracking-[-0.01em] text-tx">
                MediaForge
              </span>
              <span className="tnum rounded border border-line bg-bay px-1 py-px text-[10px] text-mut">
                v2.0
              </span>
            </>
          )}
        </div>

        <nav className="flex-1 space-y-0.5 overflow-y-auto p-2">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = view === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => goto(item.key)}
                title={collapsed ? item.label : undefined}
                className={`relative flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] transition-colors ${
                  active ? "bg-raise text-tx" : "text-sec hover:bg-raise/60 hover:text-tx"
                } ${collapsed ? "justify-center px-0" : ""}`}
              >
                {active && (
                  <span className="absolute left-0 top-1/2 h-4 w-[2px] -translate-y-1/2 rounded-full bg-signal" />
                )}
                <Icon size={16} strokeWidth={1.5} className="shrink-0" />
                {!collapsed && <span className="flex-1 truncate">{item.label}</span>}
                {!collapsed && item.key === "batch" && batchActive && (
                  <span className="tnum rounded bg-signal px-1.5 py-px text-[10px] font-medium text-white">
                    1
                  </span>
                )}
                {!collapsed && (
                  <kbd className="tnum rounded border border-line bg-bay px-1 text-[10px] text-mut">
                    {item.hint}
                  </kbd>
                )}
              </button>
            );
          })}
        </nav>

        {/* hardware & engine strip */}
        <div className="border-t border-line p-2.5">
          {!collapsed ? (
            <>
              <div className="relative mb-2">
                <select
                  value={hardware}
                  aria-label="Hardware encoder"
                  onChange={(e) => setHardware(e.target.value)}
                  className="tnum h-8 w-full appearance-none rounded-md border border-line bg-bay pl-2.5 pr-8 text-[12px] text-tx outline-none hover:border-line2 focus:border-line2"
                >
                  {HARDWARE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value} className="bg-panel">
                      {o.label}
                    </option>
                  ))}
                </select>
                <ChevronDown
                  size={13}
                  strokeWidth={1.5}
                  className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-mut"
                />
              </div>
              <div className="tnum flex items-center gap-1.5 text-[11px] text-mut">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${engineReady ? "bg-phosphor" : "bg-[#F87171]"}`}
                />
                ffmpeg {ffmpegVer}
                <span className="text-line2">•</span>
                {engineReady ? "ffprobe ready" : "engine missing"}
              </div>
            </>
          ) : (
            <div className="mb-2 flex justify-center" title={`ffmpeg ${ffmpegVer}`}>
              <span
                className={`h-2 w-2 rounded-full ${engineReady ? "bg-phosphor" : "bg-[#F87171]"}`}
              />
            </div>
          )}
          {!collapsed && (
            <button
              type="button"
              onClick={() => void clearTemp()}
              className="tnum mt-1.5 flex w-full items-center gap-1.5 rounded px-1 py-1 text-left text-[11px] text-mut transition-colors hover:text-sec"
            >
              <Trash2 size={12} strokeWidth={1.5} />
              Clear Temp ({formatBytes(engine?.temp_bytes ?? 0)})
            </button>
          )}
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            aria-label={collapsed ? "Expand navigation" : "Collapse navigation"}
            className="mt-1.5 flex h-7 w-full items-center justify-center rounded-md border border-line bg-bay text-mut hover:border-line2 hover:text-sec"
          >
            {collapsed ? (
              <PanelLeftOpen size={14} strokeWidth={1.5} />
            ) : (
              <PanelLeftClose size={14} strokeWidth={1.5} />
            )}
          </button>
        </div>
      </aside>

      {/* Main column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="relative flex h-11 shrink-0 items-center gap-3 border-b border-line bg-panel px-4">
          <div className="flex items-center gap-2 text-[13px]">
            <span className="text-mut">MediaForge</span>
            <span className="text-line2">/</span>
            <span className="font-medium text-tx">{viewLabel}</span>
          </div>
          {filename && (
            <span className="tnum max-w-[320px] truncate rounded-md border border-line bg-bay px-2 py-1 text-[11px] text-sec">
              {filename}
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="flex h-8 items-center gap-2 rounded-md border border-line bg-bay px-2.5 text-[12px] text-mut hover:border-line2 hover:text-sec"
            >
              <Search size={14} strokeWidth={1.5} />
              <span className="hidden sm:inline">Commands</span>
              <kbd className="tnum rounded border border-line2 bg-raise px-1.5 text-[10px] text-sec">
                ⌘K
              </kbd>
            </button>
            <div className="relative">
              <button
                type="button"
                aria-label="Hardware and settings"
                onClick={() => setSettingsOpen((o) => !o)}
                className={`flex h-8 w-8 items-center justify-center rounded-md border transition-colors ${
                  settingsOpen
                    ? "border-line2 bg-raise text-tx"
                    : "border-line bg-bay text-sec hover:border-line2 hover:text-tx"
                }`}
              >
                <Settings2 size={15} strokeWidth={1.5} />
              </button>
              {settingsOpen && (
                <div className="absolute right-0 top-10 z-40 w-[248px] rounded-lg border border-line2 bg-panel p-3 shadow-[0_16px_48px_rgba(0,0,0,0.6)]">
                  <div className="mb-2 text-[12px] font-medium text-sec">
                    Hardware encoder
                  </div>
                  <div className="relative">
                    <select
                      value={hardware}
                      aria-label="Hardware encoder"
                      onChange={(e) => setHardware(e.target.value)}
                      className="tnum h-8 w-full appearance-none rounded-md border border-line bg-bay pl-2.5 pr-8 text-[12px] text-tx outline-none hover:border-line2 focus:border-line2"
                    >
                      {HARDWARE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value} className="bg-panel">
                          {o.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      size={13}
                      strokeWidth={1.5}
                      className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-mut"
                    />
                  </div>
                  <div className="tnum mt-3 space-y-1 text-[11px] text-mut">
                    <div>ffmpeg {engine?.ffmpeg ? ffmpegVer : "missing"}</div>
                    <div>ffprobe {engine?.ffprobe ? "ready" : "missing"}</div>
                    <div>temp {formatBytes(engine?.temp_bytes ?? 0)}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => void clearTemp()}
                    className="tnum mt-3 flex h-8 w-full items-center justify-center gap-2 rounded-md border border-line bg-bay text-[12px] text-sec hover:border-line2 hover:text-tx"
                  >
                    <Trash2 size={13} strokeWidth={1.5} /> Clear temp workspace
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {healthFailed && (
          <div className="flex h-8 shrink-0 items-center gap-2 border-b border-line bg-bay px-4 text-[12px] text-sec">
            <span className="tnum text-signal">DEMO</span>
            <span>
              Live UI preview — transcoding needs the local FFmpeg backend.{" "}
              <a
                href="https://github.com/nandancreate/mediaforge#quick-start"
                target="_blank"
                rel="noreferrer"
                className="text-tx underline decoration-line2 underline-offset-4 hover:decoration-tx"
              >
                Run the full app from GitHub
              </a>
            </span>
          </div>
        )}

        <motion.main
          initial={reduceMotion ? false : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.15, ease: "easeOut" }}
          className="min-h-0 flex-1 overflow-hidden"
        >
          {NAV.map((item) => (
            <div
              key={item.key}
              className={view === item.key ? "h-full" : "hidden"}
            >
              {renderView(item.key)}
            </div>
          ))}
        </motion.main>

        {/* Command ribbon */}
        <footer
          className={`shrink-0 border-t border-line bg-panel transition-[height] duration-150 ${
            logOpen ? "h-[196px]" : "h-9"
          }`}
        >
          {!logOpen ? (
            <div className="flex h-9 items-center gap-2 px-3">
              <TerminalSquare size={14} strokeWidth={1.5} className="shrink-0 text-mut" />
              <div className="tnum min-w-0 flex-1 truncate text-[11px]">
                {highlightCommand(ribbonCmd)}
              </div>
              <button
                type="button"
                aria-label="Copy command"
                onClick={() => {
                  void navigator.clipboard?.writeText(ribbonCmd);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }}
                className="tnum flex h-6 shrink-0 items-center gap-1 rounded border border-line bg-bay px-2 text-[11px] text-sec hover:border-line2 hover:text-tx"
              >
                {copied ? <Check size={12} strokeWidth={1.5} /> : <Copy size={12} strokeWidth={1.5} />}
                Copy CLI
              </button>
              <button
                type="button"
                aria-label="Expand encode log"
                onClick={() => setLogOpen(true)}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded border border-line bg-bay text-sec hover:border-line2 hover:text-tx"
              >
                <ChevronUp size={13} strokeWidth={1.5} />
              </button>
            </div>
          ) : (
            <div className="flex h-full flex-col">
              <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3">
                <TerminalSquare size={14} strokeWidth={1.5} className="text-mut" />
                <span className="text-[12px] font-medium text-sec">Encode log</span>
                <span className="tnum truncate text-[11px] text-mut">{ribbonCmd}</span>
                <button
                  type="button"
                  aria-label="Collapse encode log"
                  onClick={() => setLogOpen(false)}
                  className="ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded border border-line bg-bay text-sec hover:border-line2 hover:text-tx"
                >
                  <ChevronDown size={13} strokeWidth={1.5} />
                </button>
              </div>
              <div className="tnum min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 py-2 text-[11px] leading-relaxed text-sec">
                {ribbonLog.length === 0 ? (
                  <div className="text-mut">
                    No active job. FFmpeg stderr will stream here during encodes.
                  </div>
                ) : (
                  ribbonLog.map((line, i) => <div key={i}>{line}</div>)
                )}
              </div>
            </div>
          )}
        </footer>
      </div>

      {/* drop overlay */}
      {dragActive && (
        <div className="pointer-events-none fixed inset-0 z-[60] flex items-center justify-center bg-black/70">
          <div className="flex h-[calc(100vh-32px)] w-[calc(100vw-32px)] items-center justify-center rounded-lg border-2 border-dashed border-signal">
            <div className="tnum text-[14px] text-tx">
              Drop to load into {viewLabel}
            </div>
          </div>
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        actions={{
          goto,
          applyVideoPreset,
          loadSample: () => void loadSample(),
          clearTemp: () => void clearTemp(),
        }}
      />
    </div>
  );
}
