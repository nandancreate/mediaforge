import { Command } from "cmdk";
import {
  ArrowRight,
  AudioLines,
  Clapperboard,
  FileVideo,
  FolderOpen,
  Layers,
  ScanSearch,
  Trash2,
} from "lucide-react";
import { VIDEO_PRESETS } from "../views/VideoView";
import type { ViewKey } from "../types";

export interface PaletteActions {
  goto: (v: ViewKey) => void;
  applyVideoPreset: (name: string) => void;
  loadSample: () => void;
  clearTemp: () => void;
}

const VIEW_ITEMS: { key: ViewKey; label: string; icon: typeof Clapperboard; hint: string }[] = [
  { key: "video", label: "Video Compressor", icon: Clapperboard, hint: "1" },
  { key: "audio", label: "Audio Optimizer", icon: AudioLines, hint: "2" },
  { key: "frames", label: "Frames", icon: ScanSearch, hint: "3" },
  { key: "batch", label: "Batch Queue", icon: Layers, hint: "4" },
  { key: "inspector", label: "Inspector", icon: FolderOpen, hint: "5" },
];

export default function CommandPalette({
  open,
  onClose,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  actions: PaletteActions;
}) {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[12vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <Command label="Command palette" loop>
        <Command.Input placeholder="Type a command or search…" autoFocus />
        <Command.List>
          <Command.Empty>No results.</Command.Empty>
          <Command.Group heading="Go to tool">
            {VIEW_ITEMS.map((item) => {
              const Icon = item.icon;
              return (
                <Command.Item
                  key={item.key}
                  value={`go to ${item.label} navigate switch tool ${item.key}`}
                  onSelect={() => {
                    actions.goto(item.key);
                    onClose();
                  }}
                >
                  <Icon size={15} strokeWidth={1.5} />
                  <span className="flex-1">{item.label}</span>
                  <kbd className="tnum rounded border border-line2 bg-raise px-1.5 text-[10px] text-mut">
                    {item.hint}
                  </kbd>
                </Command.Item>
              );
            })}
          </Command.Group>
          <Command.Group heading="Video presets">
            {Object.keys(VIDEO_PRESETS).map((name) => (
              <Command.Item
                key={name}
                value={`apply preset ${name} video preset ${name.toLowerCase()}`}
                onSelect={() => {
                  actions.applyVideoPreset(name);
                  onClose();
                }}
              >
                <Clapperboard size={15} strokeWidth={1.5} />
                <span className="flex-1">Apply preset: {name}</span>
                <ArrowRight size={13} strokeWidth={1.5} className="text-mut" />
              </Command.Item>
            ))}
          </Command.Group>
          <Command.Group heading="Actions">
            <Command.Item
              value="load sample clip media"
              onSelect={() => {
                actions.loadSample();
                onClose();
              }}
            >
              <FileVideo size={15} strokeWidth={1.5} />
              <span className="flex-1">Load sample clip</span>
            </Command.Item>
            <Command.Item
              value="clear temp workspace delete temp files cleanup"
              onSelect={() => {
                actions.clearTemp();
                onClose();
              }}
            >
              <Trash2 size={15} strokeWidth={1.5} />
              <span className="flex-1">Clear temp workspace</span>
            </Command.Item>
          </Command.Group>
        </Command.List>
      </Command>
    </div>
  );
}
