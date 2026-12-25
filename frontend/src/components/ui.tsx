import { ReactNode } from "react";
import { ChevronDown, Loader2, X } from "lucide-react";

/** Shared dense controls. Matte obsidian tokens only; signal orange reserved
 *  for the execute CTA, active progress, and active nav tick. */

export function Label({ children }: { children: ReactNode }) {
  return <div className="mb-1.5 text-[12px] font-medium text-[#A1A1AA]">{children}</div>;
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <Label>{label}</Label>
      {children}
    </div>
  );
}

interface SegOption<T extends string | number> {
  value: T;
  label: string;
}

export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  disabled,
}: {
  options: SegOption<T>[];
  value: T;
  onChange: (v: T) => void;
  disabled?: boolean;
}) {
  return (
    <div
      className={`flex rounded-md border border-line bg-bay p-0.5 ${
        disabled ? "opacity-40 pointer-events-none" : ""
      }`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={String(opt.value)}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`flex min-h-6 min-w-0 flex-1 items-center justify-center rounded px-1.5 py-1 text-center text-[12px] font-medium leading-tight transition-colors ${
              active
                ? "bg-raise text-tx shadow-[inset_0_0_0_1px_#2E2E34]"
                : "text-sec hover:text-tx"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function Select<T extends string | number>({
  value,
  onChange,
  options,
  disabled,
  mono,
}: {
  value: T;
  onChange: (v: T) => void;
  options: SegOption<T>[];
  disabled?: boolean;
  mono?: boolean;
}) {
  return (
    <div className="relative">
      <select
        value={String(value)}
        disabled={disabled}
        onChange={(e) => {
          const raw = e.target.value;
          const opt = options.find((o) => String(o.value) === raw);
          if (opt) onChange(opt.value);
        }}
        className={`h-8 w-full appearance-none rounded-md border border-line bg-bay pl-2.5 pr-8 text-[13px] text-tx outline-none transition-colors hover:border-line2 focus:border-line2 disabled:opacity-40 ${
          mono ? "tnum" : ""
        }`}
      >
        {options.map((o) => (
          <option key={String(o.value)} value={String(o.value)} className="bg-panel">
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown
        size={14}
        strokeWidth={1.5}
        className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-mut"
      />
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-5 w-9 shrink-0 rounded-full border transition-colors ${
        checked ? "border-signal bg-signal" : "border-line2 bg-bay"
      } ${disabled ? "opacity-40" : ""}`}
    >
      <span
        className={`absolute top-1/2 h-3.5 w-3.5 -translate-y-1/2 rounded-full transition-all ${
          checked ? "left-[18px] bg-white" : "left-[3px] bg-sec"
        }`}
      />
    </button>
  );
}

/** The one signal-orange execute surface. During an encode it becomes the
 *  progress bar itself, with speed + cancel. */
export function EncodeButton({
  label,
  running,
  progress,
  speed,
  onClick,
  onCancel,
  disabled,
}: {
  label: string;
  running: boolean;
  progress: number | null;
  speed: number | null;
  onClick: () => void;
  onCancel: () => void;
  disabled?: boolean;
}) {
  if (running) {
    const pct = progress == null ? null : Math.round(progress * 100);
    return (
      <div className="relative h-10 w-full overflow-hidden rounded-md border border-line2 bg-bay">
        <div
          className="absolute inset-y-0 left-0 bg-signal transition-[width] duration-200"
          style={{ width: `${pct ?? 4}%` }}
        />
        <div className="absolute inset-0 flex items-center justify-between px-3">
          <span className="tnum flex items-center gap-2 text-[12px] font-medium text-white">
            <Loader2 size={14} strokeWidth={1.5} className="animate-spin" />
            {pct != null ? `${pct}%` : "Encoding…"}
            {speed ? ` · ${speed.toFixed(1)}×` : ""}
          </span>
          <button
            type="button"
            onClick={onCancel}
            className="flex items-center gap-1 rounded px-2 py-1 text-[12px] font-medium text-white hover:bg-black/25"
          >
            <X size={14} strokeWidth={1.5} /> Cancel
          </button>
        </div>
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="h-10 w-full rounded-md bg-signal text-[13px] font-semibold text-white transition-colors hover:bg-signalh disabled:opacity-40"
    >
      {label}
    </button>
  );
}

export function SavingsBadge({ pct }: { pct: number }) {
  if (pct >= 0) {
    return (
      <span className="tnum inline-flex items-center rounded bg-phosphor/15 px-1.5 py-0.5 text-[11px] font-medium text-phosphor">
        −{pct.toFixed(0)}%
      </span>
    );
  }
  return (
    <span className="tnum inline-flex items-center rounded border border-line bg-bay px-1.5 py-0.5 text-[11px] font-medium text-sec">
      +{Math.abs(pct).toFixed(0)}%
    </span>
  );
}

export function ErrorBar({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="mb-3 rounded-md border border-[#7F1D1D] bg-[#450A0A]/40 px-3 py-2 text-[12px] text-[#FCA5A5]">
      {message}
    </div>
  );
}

export function MeterBar({ label, value }: { label: string; value: number }) {
  const pct = Math.max(0, Math.min(100, value * 100));
  return (
    <div className="flex items-center gap-2">
      <span className="w-11 text-[11px] text-sec">{label}</span>
      <div className="h-1 flex-1 rounded-full bg-bay">
        <div className="h-full rounded-full bg-sec" style={{ width: `${pct}%` }} />
      </div>
      <span className="tnum w-9 text-right text-[11px] text-mut">{Math.round(pct)}</span>
    </div>
  );
}
