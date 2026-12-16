import type { GlobalBusEvent } from "@horizon/core";
import { ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/Button";
import { ExpandableCodeBlock, ExpandableText } from "../../components/ExpandableText";
import { StatusDot } from "../../components/StatusDot";

type BusFilter = "all" | GlobalBusEvent["boundaryStatus"];

const FILTERS: readonly { readonly id: BusFilter; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "allowed", label: "Allowed" },
  { id: "redacted", label: "Redacted" },
  { id: "blocked", label: "Blocked" },
];

const STATUS_TONE = {
  allowed: "live",
  redacted: "attention",
  blocked: "danger",
} as const;

export function EventBusPanel({
  events,
  onProbe,
}: {
  readonly events: readonly GlobalBusEvent[];
  readonly onProbe: () => void;
}) {
  const [filter, setFilter] = useState<BusFilter>("all");
  const visible = events.filter((e) => filter === "all" || e.boundaryStatus === filter);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <fieldset className="inline-flex rounded-[9px] bg-[var(--surface-hover)] p-0.5">
          <legend className="sr-only">Filter by boundary status</legend>
          {FILTERS.map((f) => (
            <label
              key={f.id}
              className={`cursor-pointer rounded-[7px] px-3 py-1 text-[12.5px] font-medium transition-colors duration-150 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-[var(--ring)] ${
                filter === f.id
                  ? "bg-[var(--bg)] text-[var(--ink)] shadow-[0_1px_2px_oklch(0_0_0/0.06)]"
                  : "text-[var(--muted)] hover:text-[var(--ink)]"
              }`}
            >
              <input
                type="radio"
                name="bus-filter"
                checked={filter === f.id}
                onChange={() => setFilter(f.id)}
                className="sr-only"
              />
              {f.label}
            </label>
          ))}
        </fieldset>
        <Button onClick={onProbe}>
          <ShieldCheck className="h-3.5 w-3.5" /> Test boundary firewall
        </Button>
      </div>

      <ul className="mt-5">
        {visible.map((event) => (
          <li key={event.id} className="border-t border-[var(--border)] last:border-b">
            <details className="group">
              <summary className="flex cursor-pointer list-none items-start gap-4 rounded-[6px] px-1 py-3 transition-colors duration-150 hover:bg-[var(--surface-subtle)] [&::-webkit-details-marker]:hidden">
                <span className="tabular-nums font-mono-code w-[72px] shrink-0 pt-px text-[12px] text-[var(--muted)]">
                  {event.timestamp}
                </span>
                <div className="min-w-0 flex-1">
                  <ExpandableText
                    text={event.summary}
                    maxLines={2}
                    className="text-[13px] leading-[1.45] text-[var(--ink)]"
                  />
                  <div
                    title={`${event.topic} · ${event.sourcePrincipal} → ${event.targetScope}`}
                    className="font-mono-code mt-0.5 break-all text-[11.5px] leading-snug text-[var(--muted)]"
                  >
                    {event.topic} · {event.sourcePrincipal} → {event.targetScope}
                  </div>
                </div>
                <span
                  className={`inline-flex w-[88px] shrink-0 items-center justify-end gap-1.5 text-[12.5px] capitalize ${
                    event.boundaryStatus === "blocked"
                      ? "text-[var(--danger)]"
                      : "text-[var(--ink-secondary)]"
                  }`}
                >
                  <StatusDot tone={STATUS_TONE[event.boundaryStatus]} />
                  {event.boundaryStatus}
                </span>
              </summary>
              <div className="mb-3 rounded-[8px] bg-[var(--surface-subtle)] px-3 py-2 sm:ml-[88px]">
                <ExpandableCodeBlock
                  content={event.payloadPreview}
                  defaultMaxLines={12}
                  collapsedMaxHeightClass="max-h-[280px]"
                  contentClassName="text-[12px] text-[var(--ink-secondary)]"
                />
              </div>
            </details>
          </li>
        ))}
        {visible.length === 0 ? (
          <li className="border-t border-[var(--border)] py-6 text-[13px] text-[var(--muted)]">
            {filter === "all" ? "No events yet." : `No ${filter} events yet.`}
          </li>
        ) : null}
      </ul>
    </div>
  );
}
