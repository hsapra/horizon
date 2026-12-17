import type { Crew, ResponsibilityMetric } from "@horizon/core";
import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { ExpandableText } from "../../components/ExpandableText";
import { LineChart } from "../../components/LineChart";
import { Sparkline } from "../../components/Sparkline";
import {
  formatCoverage,
  formatMetricNextAction,
  formatMetricStatus,
  metricStatusTone,
} from "./metricFormat";

const YEAR = 2026;

function seriesLabels(metric: ResponsibilityMetric, count: number): readonly string[] {
  const start = metric.seriesStart ? Date.parse(`${metric.seriesStart}, ${YEAR}`) : Number.NaN;
  const end = metric.seriesEnd ? Date.parse(`${metric.seriesEnd}, ${YEAR}`) : Number.NaN;
  const validRange = !Number.isNaN(start) && !Number.isNaN(end) && end > start;
  return Array.from({ length: count }, (_, i) => {
    if (!validRange) {
      return i === count - 1 ? "Now" : `Run ${i + 1}`;
    }
    const at = new Date(start + ((end - start) * i) / Math.max(1, count - 1));
    return at.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  });
}

function toSeconds(text: string): number | null {
  const match = text.match(/(\d+)m\s*(\d+)s/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function formatterFor(metric: ResponsibilityMetric): (v: number) => string {
  const sample = `${metric.current} ${metric.target}`;
  if (toSeconds(metric.current) !== null) {
    return (v) => `${Math.floor(v / 60)}m ${String(Math.round(v % 60)).padStart(2, "0")}s`;
  }
  if (sample.includes("%")) {
    return (v) => `${v.toFixed(1)}%`;
  }
  if (/\d+\s*m\b/i.test(sample)) {
    return (v) => `${v.toFixed(1)}m`;
  }
  if (/day/i.test(sample)) {
    return (v) => `${v.toFixed(1)} days`;
  }
  const unit = metric.current.match(/[a-z]+$/i)?.[0];
  return unit ? (v) => `${v.toFixed(1)} ${unit}` : (v) => Math.round(v).toLocaleString();
}

function targetValue(metric: ResponsibilityMetric): number | undefined {
  const seconds = toSeconds(metric.target);
  if (seconds !== null) {
    return seconds;
  }
  const n = Number(metric.target.match(/[\d.]+/)?.[0]);
  return Number.isFinite(n) ? n : undefined;
}

interface GoalsPanelProps {
  readonly crew: Crew;
  readonly onTarget: (metricId: string, target: string) => void;
  readonly onInspectSession?: (sessionId: string) => void;
}

export function GoalsPanel({ crew, onTarget, onInspectSession }: GoalsPanelProps) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [selectedRunByMetric, setSelectedRunByMetric] = useState<Readonly<Record<string, number>>>(
    {},
  );
  const rows = crew.responsibilities.flatMap((r) => r.metrics);
  const anyRowHasChart = rows.some((m) => Boolean(m.series && m.series.length >= 2));

  return (
    <section aria-labelledby="goals-heading">
      <h2 id="goals-heading" className="text-[13px] font-semibold">
        Goals & KPIs
      </h2>
      <ul className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
        {rows.map((metric) => {
          const open = openId === metric.id;
          const format = formatterFor(metric);
          const isPercent = `${metric.current} ${metric.target}`.includes("%");
          const hasChart = Boolean(metric.series && metric.series.length >= 2);
          const notes = metric.seriesNotes ?? [];
          const sessionIds = metric.seriesSessionIds ?? [];
          const runCount = Math.max(metric.series?.length ?? 0, notes.length);
          const evaluation = metric.evaluation;
          const expandable = hasChart || notes.length > 0 || Boolean(evaluation);
          const labels = runCount > 0 ? seriesLabels(metric, runCount) : [];
          const selectedIdx =
            selectedRunByMetric[metric.id] !== undefined
              ? Math.min(Math.max(0, runCount - 1), selectedRunByMetric[metric.id] ?? 0)
              : Math.max(0, runCount - 1);
          const selectedNote = notes[selectedIdx];
          const selectedSessionId = sessionIds[selectedIdx];
          const selectedValue = metric.series?.[selectedIdx];
          const coverageLabel = formatCoverage(
            evaluation?.coverage,
            evaluation?.sampleSize,
            evaluation?.populationSize,
          );
          const freshnessLabel =
            evaluation?.freshnessOk === false
              ? "Stale"
              : evaluation?.freshnessOk === true
                ? "Fresh"
                : null;
          const ownerLabel = evaluation?.owner ?? crew.access.owner;
          const nextActionLabel = formatMetricNextAction(evaluation?.nextAction);
          const metaParts = [
            coverageLabel,
            freshnessLabel,
            ownerLabel ? `Owner ${ownerLabel}` : null,
            `Next: ${nextActionLabel}`,
          ].filter(Boolean);
          return (
            <li key={metric.id} className="py-3">
              <div className="flex items-start justify-between gap-4">
                <button
                  type="button"
                  aria-expanded={open}
                  disabled={!expandable}
                  onClick={() => setOpenId(open ? null : metric.id)}
                  className="flex min-w-0 flex-1 items-start gap-2 pt-0.5 text-left disabled:cursor-default"
                >
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                      <span className="break-words text-[13px] leading-snug text-[var(--ink)]">
                        {metric.label}
                      </span>
                      <span className={`text-[11.5px] ${metricStatusTone(metric.status)}`}>
                        {formatMetricStatus(metric.status)}
                      </span>
                    </span>
                    <span className="tabular-nums mt-0.5 block text-[11.5px] text-[var(--muted)]">
                      {metaParts.join(" · ")}
                    </span>
                    {evaluation?.blocker ? (
                      <span className="mt-0.5 block text-[11.5px] text-[var(--danger)]">
                        Blocker: {evaluation.blocker}
                      </span>
                    ) : null}
                  </span>
                  {expandable ? (
                    <ChevronDown
                      aria-hidden="true"
                      className={`mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? "rotate-180" : ""}`}
                    />
                  ) : null}
                </button>
                <div className="flex shrink-0 items-center gap-3">
                  {anyRowHasChart ? (
                    <div className="hidden h-6 w-[88px] shrink-0 items-center justify-end sm:flex">
                      {hasChart && metric.series && !open ? (
                        <Sparkline
                          series={metric.series}
                          label={`${metric.label} trend`}
                          width={88}
                          height={24}
                          className="h-6 w-[88px] shrink-0"
                        />
                      ) : null}
                    </div>
                  ) : null}
                  <div className="tabular-nums min-w-[76px] shrink-0 text-right text-[16px] font-medium whitespace-nowrap text-[var(--ink)]">
                    {metric.distribution
                      ? `${metric.distribution[0]?.percent ?? 0}% ${metric.distribution[0]?.label.split(" (")[0] ?? ""}`
                      : metric.current}
                  </div>
                  <TargetField
                    value={metric.target}
                    label={metric.label}
                    onSave={(t) => onTarget(metric.id, t)}
                  />
                </div>
              </div>
              {open ? (
                <div className="mt-3 space-y-3">
                  {hasChart && metric.series ? (
                    <>
                      <LineChart
                        label={`${metric.label} over time`}
                        points={metric.series.map((value, i) => ({
                          value,
                          label: labels[i] ?? `Run ${i + 1}`,
                          ...(notes[i] ? { note: notes[i] } : {}),
                        }))}
                        format={format}
                        {...(isPercent ? { minValue: 0, maxValue: 100 } : {})}
                        target={targetValue(metric)}
                        targetLabel={metric.target}
                        selectedIndex={selectedIdx}
                        onSelectIndex={(idx) =>
                          setSelectedRunByMetric((prev) => ({ ...prev, [metric.id]: idx }))
                        }
                      />
                      <p className="tabular-nums text-[12px] text-[var(--muted)]">
                        {metric.delta === "no data yet" && metric.series.length > 0
                          ? `${metric.series.length} ${metric.series.length === 1 ? "run" : "runs"}`
                          : metric.delta}{" "}
                        · High {format(Math.max(...metric.series))} · Low{" "}
                        {format(Math.min(...metric.series))}
                      </p>
                    </>
                  ) : (
                    <p className="tabular-nums text-[12px] text-[var(--muted)]">{metric.delta}</p>
                  )}

                  {evaluation ? (
                    <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-t border-[var(--border)] pt-2.5 text-[12px] sm:grid-cols-[110px_minmax(0,1fr)]">
                      <dt className="text-[var(--muted)]">Measured</dt>
                      <dd className="tabular-nums text-[var(--ink)]">
                        {metric.current} · target {metric.target} (
                        {formatMetricStatus(metric.status)})
                      </dd>
                      {coverageLabel ? (
                        <>
                          <dt className="text-[var(--muted)]">Coverage</dt>
                          <dd className="tabular-nums text-[var(--ink-secondary)]">
                            {coverageLabel}
                          </dd>
                        </>
                      ) : null}
                      {freshnessLabel ? (
                        <>
                          <dt className="text-[var(--muted)]">Freshness</dt>
                          <dd className="text-[var(--ink-secondary)]">{freshnessLabel}</dd>
                        </>
                      ) : null}
                      {evaluation.evidence ? (
                        <>
                          <dt className="text-[var(--muted)]">Evidence</dt>
                          <dd className="break-words text-[var(--ink-secondary)]">
                            {evaluation.evidence}
                          </dd>
                        </>
                      ) : null}
                      <dt className="text-[var(--muted)]">Owner</dt>
                      <dd className="text-[var(--ink-secondary)]">{ownerLabel}</dd>
                      {evaluation.blocker ? (
                        <>
                          <dt className="text-[var(--muted)]">Blocker</dt>
                          <dd className="text-[var(--danger)]">{evaluation.blocker}</dd>
                        </>
                      ) : null}
                      <dt className="text-[var(--muted)]">Next action</dt>
                      <dd className="text-[var(--ink)]">{nextActionLabel}</dd>
                    </dl>
                  ) : null}

                  {notes.length > 0 ? (
                    <div className="border-t border-[var(--border)] pt-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1">
                          {labels.map((lbl, idx) => (
                            <button
                              key={`${metric.id}-run-${idx}`}
                              type="button"
                              onClick={() =>
                                setSelectedRunByMetric((prev) => ({ ...prev, [metric.id]: idx }))
                              }
                              className={`tabular-nums rounded-[6px] px-2 py-0.5 text-[11.5px] transition-colors duration-150 ${
                                idx === selectedIdx
                                  ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                                  : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                              }`}
                            >
                              {lbl}
                            </button>
                          ))}
                        </div>
                        {selectedSessionId && onInspectSession ? (
                          <button
                            type="button"
                            onClick={() => onInspectSession(selectedSessionId)}
                            className="text-[12px] font-medium text-[var(--ink)] hover:underline"
                          >
                            Inspect full trace →
                          </button>
                        ) : null}
                      </div>
                      {selectedNote ? (
                        <div className="mt-2 space-y-1 text-[13px] leading-[1.55]">
                          <div className="tabular-nums font-medium text-[var(--ink)]">
                            {labels[selectedIdx] ?? `Run ${selectedIdx + 1}`}
                            {selectedValue !== undefined ? ` (${format(selectedValue)})` : ""}
                          </div>
                          <ExpandableText
                            key={`${metric.id}-${selectedIdx}`}
                            text={selectedNote}
                            maxLines={4}
                            className="text-[var(--ink-secondary)]"
                          />
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
        {rows.length === 0 ? (
          <li className="py-3 text-[13px] text-[var(--muted)]">No KPIs yet.</li>
        ) : null}
      </ul>
    </section>
  );
}

function TargetField({
  value,
  label,
  onSave,
}: {
  readonly value: string;
  readonly label: string;
  readonly onSave: (target: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  if (!editing) {
    return (
      <button
        type="button"
        onClick={() => {
          setDraft(value);
          setEditing(true);
        }}
        title="Change target"
        className="tabular-nums min-w-[96px] shrink-0 rounded-[6px] px-1.5 py-1 text-right text-[12px] whitespace-nowrap text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
      >
        target {value}
      </button>
    );
  }
  return (
    <form
      className="w-[110px] shrink-0"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(draft);
        setEditing(false);
      }}
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: opened explicitly to edit this value
        autoFocus
        aria-label={`Target for ${label}`}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setEditing(false);
          }
        }}
        className="tabular-nums h-7 w-full rounded-[6px] border border-[var(--border-strong)] px-1.5 text-right text-[12px] outline-none"
      />
    </form>
  );
}
