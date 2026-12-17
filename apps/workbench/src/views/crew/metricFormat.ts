import type { MetricNextAction, MetricStatus } from "@horizon/core";

export function formatMetricStatus(status: MetricStatus | undefined): string {
  switch (status) {
    case "exceeding":
      return "Exceeding";
    case "on_track":
      return "On track";
    case "watch":
      return "Watch";
    case "missed":
      return "Missed target";
    case "stale":
      return "Stale";
    case "breached":
      return "Guardrail breached";
    default:
      return "Unknown";
  }
}

export function formatMetricNextAction(action: MetricNextAction | undefined): string {
  switch (action) {
    case "sustain_check":
      return "Schedule sustain check";
    case "change_intervention":
      return "Change intervention";
    case "pause_risky_action":
      return "Pause risky action";
    case "collect_evidence":
      return "Collect verified evidence";
    default:
      return "Collect verified evidence";
  }
}

export function metricStatusTone(status: MetricStatus | undefined): string {
  if (status === "breached" || status === "missed") {
    return "text-[var(--danger)] font-medium";
  }
  if (status === "on_track" || status === "exceeding") {
    return "text-[var(--ink-secondary)] font-medium";
  }
  return "text-[var(--muted)]";
}

export function formatCoverage(
  coverage?: number,
  sampleSize?: number,
  populationSize?: number,
): string | null {
  if (coverage === undefined && sampleSize === undefined) {
    return null;
  }
  const pct =
    coverage !== undefined && Number.isFinite(coverage)
      ? `${Math.round(coverage * 100)}% coverage`
      : null;
  const counts =
    sampleSize !== undefined && populationSize !== undefined
      ? `(${sampleSize}/${populationSize})`
      : sampleSize !== undefined
        ? `(n=${sampleSize})`
        : null;
  return [pct, counts].filter(Boolean).join(" ");
}
