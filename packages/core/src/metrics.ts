import type { KpiReadingRecord } from "./replay.js";
import type {
  Crew,
  MetricDirection,
  MetricEvaluationSnapshot,
  ResponsibilityMetric,
} from "./types.js";

const TIME_UNIT_SECONDS: Readonly<Record<string, number>> = {
  s: 1,
  sec: 1,
  secs: 1,
  second: 1,
  seconds: 1,
  m: 60,
  min: 60,
  mins: 60,
  minute: 60,
  minutes: 60,
  h: 3_600,
  hr: 3_600,
  hrs: 3_600,
  hour: 3_600,
  hours: 3_600,
  d: 86_400,
  day: 86_400,
  days: 86_400,
};

const PERCENT_UNITS = new Set(["%", "percent", "pct", "percentage"]);

function canonicalUnit(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

/**
 * Pure unit conversion for time and percentage metrics.
 * Returns `null` when units are incompatible so metrics fail closed to `"unknown"`.
 */
export function normalizeMetricValue(
  value: number,
  fromUnit?: string,
  toUnit?: string,
): number | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  const from = canonicalUnit(fromUnit);
  const to = canonicalUnit(toUnit);
  if (!from || !to || from === to) {
    return value;
  }
  if (PERCENT_UNITS.has(from) && PERCENT_UNITS.has(to)) {
    return value;
  }
  const fromSec = TIME_UNIT_SECONDS[from];
  const toSec = TIME_UNIT_SECONDS[to];
  if (fromSec !== undefined && toSec !== undefined) {
    return (value * fromSec) / toSec;
  }
  return null;
}

export type ParsedMetricTarget =
  | {
      readonly ok: true;
      readonly direction: MetricDirection;
      readonly targetValue: number;
      readonly unit?: string;
    }
  | {
      readonly ok: false;
      readonly code: "ambiguous_target" | "conflicting_target";
      readonly reason: string;
    };

const STRICT_TARGET_RE = /^(<=|>=|<|>|≤|≥)\s*(\d+(?:\.\d+)?)(?:\s*([a-z%][a-z0-9/_-]{0,24}))?$/i;

const PLAIN_NUMBER_TARGET_RE = /^(\d+(?:\.\d+)?)(?:\s*([a-z%][a-z0-9/_-]{0,24}))?$/i;

function parseTargetExpression(raw: string): {
  readonly direction?: MetricDirection;
  readonly value: number;
  readonly unit?: string;
} | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const strict = STRICT_TARGET_RE.exec(trimmed);
  if (strict?.[1] && strict[2]) {
    const op = strict[1];
    const value = Number(strict[2]);
    if (!Number.isFinite(value)) {
      return null;
    }
    const direction: MetricDirection =
      op === "<" || op === "<=" || op === "≤" ? "lower_is_better" : "higher_is_better";
    return {
      direction,
      value,
      ...(strict[3] ? { unit: strict[3].toLowerCase() } : {}),
    };
  }
  const plain = PLAIN_NUMBER_TARGET_RE.exec(trimmed);
  if (plain?.[1]) {
    const value = Number(plain[1]);
    if (Number.isFinite(value)) {
      return {
        value,
        ...(plain[2] ? { unit: plain[2].toLowerCase() } : {}),
      };
    }
  }
  return null;
}

/**
 * Resolves an explicit numeric target from structured fields (preferred) or an unambiguous
 * legacy target expression. Detects conflicting targets and refuses to guess ambiguous prose.
 */
export function parseExplicitNumericTarget(metric: ResponsibilityMetric): ParsedMetricTarget {
  const parsedStr = parseTargetExpression(metric.target);

  if (metric.targetValue !== undefined && Number.isFinite(metric.targetValue)) {
    const direction: MetricDirection | undefined = metric.direction ?? parsedStr?.direction;
    if (!direction) {
      return {
        ok: false,
        code: "ambiguous_target",
        reason: `Metric "${metric.id}" has numeric targetValue without explicit direction ("lower_is_better" | "higher_is_better").`,
      };
    }
    const unit = metric.unit ?? parsedStr?.unit;
    // Detect conflicting target between structured targetValue/direction and target display string.
    if (parsedStr) {
      if (parsedStr.direction && parsedStr.direction !== direction) {
        return {
          ok: false,
          code: "conflicting_target",
          reason: `Metric "${metric.id}" has conflicting directions: structured=${direction} vs target="${metric.target}".`,
        };
      }
      const normalizedStrVal = normalizeMetricValue(parsedStr.value, parsedStr.unit ?? unit, unit);
      if (normalizedStrVal === null) {
        return {
          ok: false,
          code: "conflicting_target",
          reason: `Metric "${metric.id}" has incompatible units: structured unit="${unit ?? ""}" vs target="${metric.target}".`,
        };
      }
      if (Math.abs(normalizedStrVal - metric.targetValue) > 1e-4) {
        return {
          ok: false,
          code: "conflicting_target",
          reason: `Metric "${metric.id}" has conflicting numeric targets: structured=${metric.targetValue}${unit ? ` ${unit}` : ""} vs target="${metric.target}".`,
        };
      }
    }
    return {
      ok: true,
      direction,
      targetValue: metric.targetValue,
      ...(unit ? { unit } : {}),
    };
  }

  if (parsedStr && (parsedStr.direction || metric.direction)) {
    return {
      ok: true,
      direction: metric.direction ?? parsedStr.direction ?? "higher_is_better",
      targetValue: parsedStr.value,
      ...((metric.unit ?? parsedStr.unit) ? { unit: metric.unit ?? parsedStr.unit } : {}),
    };
  }

  return {
    ok: false,
    code: "ambiguous_target",
    reason: `Metric "${metric.id}" target "${metric.target}" is ambiguous; specify explicit numeric targetValue, unit, and direction.`,
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export interface MetricObservationContext {
  readonly reading: KpiReadingRecord;
  readonly owner?: string;
  readonly blocker?: string;
}

/**
 * Pure, deterministic metric attainment evaluator:
 * - Never treats missing, stale, partial-coverage, ambiguous, or conflicting readings as healthy.
 * - Computes baseline-relative progress for both lower-is-better and higher-is-better targets.
 * - Flags guardrail breaches as `"breached"` (`pause_risky_action`) even when the primary target is hit.
 * - Emits actionable next steps: `sustain_check` on hit, `change_intervention` on miss, `pause_risky_action` on breach.
 */
export function evaluateResponsibilityMetric(
  metric: ResponsibilityMetric,
  obs: MetricObservationContext | undefined,
  nowMs: number,
): MetricEvaluationSnapshot {
  const parsedTarget = parseExplicitNumericTarget(metric);
  if (!parsedTarget.ok) {
    return {
      progress: 0,
      status: "unknown",
      ...(obs?.owner ? { owner: obs.owner } : {}),
      blocker: parsedTarget.reason,
      nextAction: "collect_evidence",
      reason: parsedTarget.reason,
    };
  }

  const { direction, targetValue, unit } = parsedTarget;

  if (!obs) {
    return {
      targetValue,
      ...(unit ? { unit } : {}),
      ...(metric.baselineValue !== undefined ? { baselineValue: metric.baselineValue } : {}),
      progress: 0,
      status: "unknown",
      nextAction: "collect_evidence",
      reason: metric.source
        ? `No verified observation recorded from source "${metric.source}".`
        : "No grounded metric observation recorded yet.",
    };
  }

  const { reading } = obs;
  const normalizedMeasured = normalizeMetricValue(reading.value, reading.unit ?? unit, unit);
  if (normalizedMeasured === null) {
    return {
      targetValue,
      ...(unit ? { unit } : {}),
      progress: 0,
      status: "unknown",
      ...(obs.owner ? { owner: obs.owner } : {}),
      blocker: `Reading unit "${reading.unit ?? "unknown"}" is incompatible with target unit "${unit ?? "unknown"}".`,
      evidence: reading.evidence,
      nextAction: "collect_evidence",
      reason: `Incompatible units between reading (${reading.unit ?? "none"}) and target (${unit ?? "none"}).`,
    };
  }

  // Freshness check
  const measuredAtMs = reading.measuredAtMs;
  const isStale =
    metric.maxAgeMs !== undefined &&
    measuredAtMs !== undefined &&
    nowMs - measuredAtMs > metric.maxAgeMs;
  if (isStale) {
    return {
      measuredValue: normalizedMeasured,
      ...(unit ? { unit } : {}),
      targetValue,
      ...(metric.baselineValue !== undefined ? { baselineValue: metric.baselineValue } : {}),
      progress: 0,
      status: "stale",
      ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
      freshnessOk: false,
      ...(reading.sourceRevision ? { sourceRevision: reading.sourceRevision } : {}),
      evidence: reading.evidence,
      ...(obs.owner ? { owner: obs.owner } : {}),
      blocker: `Latest reading is stale (${Math.round((nowMs - (measuredAtMs ?? 0)) / 60_000)}m old; max ${Math.round((metric.maxAgeMs ?? 0) / 60_000)}m).`,
      nextAction: "collect_evidence",
      reason: "Metric reading exceeded freshness window (stale).",
    };
  }

  // Coverage check
  const coverage =
    reading.coverage !== undefined && Number.isFinite(reading.coverage)
      ? clamp(reading.coverage, 0, 1)
      : reading.sampleSize !== undefined &&
          reading.populationSize !== undefined &&
          reading.populationSize > 0
        ? clamp(reading.sampleSize / reading.populationSize, 0, 1)
        : undefined;
  if (
    metric.minCoverage !== undefined &&
    (coverage === undefined || coverage + 1e-9 < metric.minCoverage)
  ) {
    const pct = coverage !== undefined ? `${Math.round(coverage * 100)}%` : "unreported";
    const reqPct = `${Math.round(metric.minCoverage * 100)}%`;
    return {
      measuredValue: normalizedMeasured,
      ...(unit ? { unit } : {}),
      targetValue,
      ...(metric.baselineValue !== undefined ? { baselineValue: metric.baselineValue } : {}),
      progress: 0,
      status: "unknown",
      ...(coverage !== undefined ? { coverage: Number(coverage.toFixed(4)) } : {}),
      ...(reading.sampleSize !== undefined ? { sampleSize: reading.sampleSize } : {}),
      ...(reading.populationSize !== undefined ? { populationSize: reading.populationSize } : {}),
      ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
      freshnessOk: true,
      ...(reading.sourceRevision ? { sourceRevision: reading.sourceRevision } : {}),
      evidence: reading.evidence,
      ...(obs.owner ? { owner: obs.owner } : {}),
      blocker: `Insufficient coverage (${pct} < required ${reqPct}).`,
      nextAction: "collect_evidence",
      reason: `Insufficient evidence coverage (${pct} < ${reqPct}).`,
    };
  }

  // Numeric guardrail check — evaluated EVEN IF primary target is hit!
  for (const g of metric.guardrails ?? []) {
    const rawObserved =
      reading.guardrailReadings?.[g.id] ??
      (g.metricId ? reading.guardrailReadings?.[g.metricId] : undefined);
    if (rawObserved === undefined || !Number.isFinite(rawObserved)) {
      continue;
    }
    const breached =
      g.direction === "lower_is_better" ? rawObserved > g.threshold : rawObserved < g.threshold;
    if (breached) {
      return {
        measuredValue: normalizedMeasured,
        ...(unit ? { unit } : {}),
        targetValue,
        ...(metric.baselineValue !== undefined ? { baselineValue: metric.baselineValue } : {}),
        progress: 0,
        status: "breached",
        ...(coverage !== undefined ? { coverage: Number(coverage.toFixed(4)) } : {}),
        ...(reading.sampleSize !== undefined ? { sampleSize: reading.sampleSize } : {}),
        ...(reading.populationSize !== undefined ? { populationSize: reading.populationSize } : {}),
        ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
        freshnessOk: true,
        ...(reading.sourceRevision ? { sourceRevision: reading.sourceRevision } : {}),
        evidence: reading.evidence,
        ...(obs.owner ? { owner: obs.owner } : {}),
        blocker: `Guardrail "${g.label}" breached (${rawObserved}${g.unit ? ` ${g.unit}` : ""} vs threshold ${g.threshold}${g.unit ? ` ${g.unit}` : ""}).`,
        guardrailBreached: {
          guardrailId: g.id,
          label: g.label,
          observedValue: rawObserved,
          threshold: g.threshold,
          ...(g.unit ? { unit: g.unit } : {}),
        },
        nextAction: "pause_risky_action",
        reason: `Guardrail "${g.label}" breached despite primary measurement; pause risky action.`,
      };
    }
  }

  // Target attainment & baseline-relative progress
  const baseline = metric.baselineValue;
  const hit =
    direction === "lower_is_better"
      ? normalizedMeasured <= targetValue
      : normalizedMeasured >= targetValue;

  let progress: number;
  if (hit) {
    progress = 1;
  } else if (direction === "lower_is_better") {
    if (baseline !== undefined && baseline > targetValue) {
      progress = clamp((baseline - normalizedMeasured) / (baseline - targetValue), 0, 0.99);
    } else {
      progress = 0;
    }
  } else if (baseline !== undefined && targetValue > baseline) {
    progress = clamp((normalizedMeasured - baseline) / (targetValue - baseline), 0, 0.99);
  } else if (baseline === undefined && targetValue > 0) {
    progress = clamp(normalizedMeasured / targetValue, 0, 0.99);
  } else {
    progress = 0;
  }
  progress = Number(progress.toFixed(2));

  const status = hit
    ? direction === "lower_is_better"
      ? normalizedMeasured <= targetValue * 0.85
        ? "exceeding"
        : "on_track"
      : normalizedMeasured >= targetValue * 1.15
        ? "exceeding"
        : "on_track"
    : "missed";

  const nextAction = hit ? "sustain_check" : "change_intervention";
  const reason = hit
    ? `Measured ${normalizedMeasured}${unit ? ` ${unit}` : ""} meets target (${targetValue}${unit ? ` ${unit}` : ""}); schedule sustain check.`
    : `Measured ${normalizedMeasured}${unit ? ` ${unit}` : ""} missed target (${targetValue}${unit ? ` ${unit}` : ""}${baseline !== undefined ? `, baseline ${baseline}` : ""}); change intervention.`;

  return {
    measuredValue: normalizedMeasured,
    ...(unit ? { unit } : {}),
    targetValue,
    ...(baseline !== undefined ? { baselineValue: baseline } : {}),
    progress,
    status,
    ...(coverage !== undefined ? { coverage: Number(coverage.toFixed(4)) } : {}),
    ...(reading.sampleSize !== undefined ? { sampleSize: reading.sampleSize } : {}),
    ...(reading.populationSize !== undefined ? { populationSize: reading.populationSize } : {}),
    ...(measuredAtMs !== undefined ? { measuredAtMs } : {}),
    freshnessOk: true,
    ...(reading.sourceRevision ? { sourceRevision: reading.sourceRevision } : {}),
    evidence: reading.evidence,
    ...(obs.owner ? { owner: obs.owner } : {}),
    ...(obs.blocker ? { blocker: obs.blocker } : {}),
    nextAction,
    reason,
  };
}

/**
 * Selects the crew's authoritative primary metric strictly by `crew.goal.primaryMetricId`.
 * Never guesses from array ordering when an explicit `primaryMetricId` is set.
 */
export function selectPrimaryMetric(crew: Crew): ResponsibilityMetric | undefined {
  const allMetrics = crew.responsibilities.flatMap((r) => r.metrics);
  const explicitId = crew.goal?.primaryMetricId?.trim();
  if (explicitId) {
    return allMetrics.find((m) => m.id === explicitId);
  }
  // Legacy fallback ONLY when primaryMetricId was omitted: exact unique label match, else single metric.
  const kpiLabel = crew.goal?.kpiLabel?.trim().toLowerCase();
  if (kpiLabel) {
    const exact = allMetrics.filter((m) => m.label.trim().toLowerCase() === kpiLabel);
    if (exact.length === 1) {
      return exact[0];
    }
  }
  // Only unambiguous when there is exactly one metric; never guess primary target from array order.
  return allMetrics.length === 1 ? allMetrics[0] : undefined;
}

export interface LaunchValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

/**
 * Validates a crew launch definition before persistence/activation:
 * checks non-empty identity/objective, explicit primary metric association, non-conflicting
 * numeric metric definitions, budget sanity, and explicit launch approval when requested.
 */
export function validateCrewLaunchDefinition(
  crew: Crew,
  options?: {
    readonly requireLaunchApproval?: boolean;
    readonly launchApproved?: boolean;
    readonly pendingScenarioCount?: number;
  },
): LaunchValidationResult {
  const errors: string[] = [];
  if (!crew.id?.trim()) {
    errors.push("Crew id is required.");
  }
  if (!crew.name?.trim()) {
    errors.push("Crew name is required.");
  }
  if (!crew.goal?.headline?.trim() && !crew.summary?.trim()) {
    errors.push("Crew objective headline is required.");
  }
  if (
    crew.dailyBudgetUsd !== undefined &&
    (!Number.isFinite(crew.dailyBudgetUsd) || crew.dailyBudgetUsd < 0)
  ) {
    errors.push("Daily budget cap must be a non-negative number.");
  }

  const allMetrics = crew.responsibilities.flatMap((r) => r.metrics);
  const metricIds = new Set<string>();
  for (const r of crew.responsibilities) {
    for (const m of r.metrics) {
      if (!m.id?.trim()) {
        errors.push(`Metric "${m.label}" is missing an explicit metric ID.`);
      } else if (metricIds.has(m.id)) {
        errors.push(`Duplicate metric ID "${m.id}".`);
      } else {
        metricIds.add(m.id);
      }
      if (m.responsibilityId && m.responsibilityId !== r.id) {
        errors.push(
          `Metric "${m.id}" responsibilityId "${m.responsibilityId}" does not match parent "${r.id}".`,
        );
      }
      // If structured fields are supplied, reject conflicting definitions upfront.
      if (m.targetValue !== undefined || m.direction !== undefined) {
        const parsed = parseExplicitNumericTarget(m);
        if (!parsed.ok && parsed.code === "conflicting_target") {
          errors.push(parsed.reason);
        }
      }
    }
  }

  if (crew.goal?.primaryMetricId && !metricIds.has(crew.goal.primaryMetricId)) {
    errors.push(
      `Primary metric ID "${crew.goal.primaryMetricId}" does not exist in crew responsibilities.`,
    );
  }

  if (options?.requireLaunchApproval) {
    if (options.launchApproved !== true) {
      errors.push("Launch definition requires explicit approval before starting.");
    }
    if ((options.pendingScenarioCount ?? 0) > 0) {
      errors.push(
        `Approve or correct all ${options.pendingScenarioCount} pending launch check(s) before launching.`,
      );
    }
    if (allMetrics.length === 0) {
      errors.push("Define at least one observable KPI metric before launching.");
    } else {
      const primary = selectPrimaryMetric(crew);
      if (!primary) {
        errors.push("Specify an explicit primaryMetricId when defining multiple KPI metrics.");
      } else {
        const parsedPrimary = parseExplicitNumericTarget(primary);
        if (!parsedPrimary.ok) {
          errors.push(parsedPrimary.reason);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Recursively collects finite numbers and array lengths from read tool output JSON. */
export function extractObservedNumbers(
  value: unknown,
  depth = 0,
  out = new Set<number>(),
): Set<number> {
  if (depth > 6 || value === null || value === undefined) {
    return out;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    out.add(value);
    return out;
  }
  if (Array.isArray(value)) {
    out.add(value.length);
    for (const item of value.slice(0, 100)) {
      extractObservedNumbers(item, depth + 1, out);
    }
    return out;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      extractObservedNumbers(v, depth + 1, out);
    }
  }
  return out;
}
