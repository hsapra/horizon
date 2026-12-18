import { type Crew, type CrewStatus, crewStatus } from "@horizon/core";
import { Check, ChevronDown } from "lucide-react";
import { useCallback, useRef, useState } from "react";
import { StatusDot } from "../../components/StatusDot";
import { useDismiss } from "../../components/useDismiss";

const STATUS_COPY: Record<CrewStatus, { readonly label: string; readonly hint: string }> = {
  active: { label: "Active", hint: "Works toward its goals on its own" },
  dry_run: { label: "Dry run", hint: "Drafts everything, sends nothing" },
  paused: { label: "Paused", hint: "Stops all work until you resume" },
};

const OPTIONS: readonly { readonly id: CrewStatus; readonly label: string }[] = [
  { id: "active", label: "Active" },
  { id: "dry_run", label: "Dry run" },
  { id: "paused", label: "Pause crew" },
];

export function StatusMenu({
  crew,
  onChange,
  canSteer = true,
  canPause = true,
}: {
  readonly crew: Crew;
  readonly onChange: (status: CrewStatus) => void;
  readonly canSteer?: boolean;
  readonly canPause?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  const status = crewStatus(crew);
  const dotTone = status === "active" ? "live" : status === "dry_run" ? "attention" : "idle";

  if (!canSteer) {
    return (
      <div className="flex shrink-0 items-center gap-2">
        <span className="glass-panel flex h-8 items-center gap-2 rounded-[8px] border border-[var(--border-chrome)] px-3 text-[13px] font-medium text-[var(--ink-secondary)]">
          <StatusDot tone={dotTone} />
          {STATUS_COPY[status].label}
        </span>
        {canPause && status !== "paused" ? (
          <button
            type="button"
            onClick={() => onChange("paused")}
            className="glass-panel flex h-8 items-center rounded-[8px] border border-[var(--border-chrome)] px-3 text-[13px] font-medium text-[var(--danger)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel-strong)]"
          >
            Pause crew
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="glass-panel flex h-8 items-center gap-2 rounded-[8px] border border-[var(--border-chrome)] px-3 text-[13px] font-medium text-[var(--ink)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-panel-strong)]"
      >
        <StatusDot tone={dotTone} />
        {STATUS_COPY[status].label}
        <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-[var(--muted)]" />
      </button>
      {open ? (
        <div className="fade-in absolute top-10 right-0 z-[var(--z-dropdown)] w-[260px] rounded-[10px] border border-[var(--border)] bg-[var(--bg)] p-1 shadow-[var(--shadow-pop)]">
          {OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={status === option.id}
              onClick={() => {
                onChange(option.id);
                setOpen(false);
              }}
              className="flex w-full items-start gap-2.5 rounded-[7px] px-2.5 py-2 text-left hover:bg-[var(--surface-hover)]"
            >
              <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium text-[var(--ink)]">
                  {option.label}
                </span>
                <span className="block text-[12px] text-[var(--muted)]">
                  {STATUS_COPY[option.id].hint}
                </span>
              </span>
              {status === option.id ? (
                <Check aria-hidden="true" className="mt-0.5 h-4 w-4" />
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
