import type { TraceEvent } from "./replay.js";

export interface RunScoreBreakdown {
  /** Valid final output & zero unhandled tool errors (0..0.20). */
  readonly executionHygiene: number;
  /** Backlog updates with verified prior-art audits, Code-Mode scripts, or grounded KPI readings (0..0.30). */
  readonly discoveryRigor: number;
  /** Coder edits, independent verify passes, browser/test checks, or external deliverables (0..0.35). */
  readonly deliveryVerification: number;
  /** Downstream human & production outcome feedback (-0.15..0.15). */
  readonly outcomeFeedback: number;
}

export type RunScoreLabel =
  | "verified-delivery"
  | "grounded-discovery"
  | "low-signal-research"
  | "execution-failed"
  | "progress";

export interface RunOutcomeAxes {
  /** Axis 1 — Execution succeeded (0..1): operations executed cleanly without errors or crashes. */
  readonly executionScore: number;
  /** Axis 2 — Delivery succeeded (0..1): live (`provenance: "recorded"`), independently verified delivery confirmed. Strictly 0 during replay/simulation. */
  readonly deliveryScore: number;
  /** Axis 3 — Objective succeeded (0..1 | null): measured downstream real-world impact; null until post-delivery outcomes are observed. */
  readonly objectiveScore: number | null;
  readonly liveDeliveryConfirmed: boolean;
  readonly independentVerificationPassed: boolean;
}

export interface RunScoreInput {
  readonly validFinal: boolean;
  readonly status: "progressed" | "needs_human_input" | "waiting" | "blocked";
  /** True during counterfactual replay/simulation — simulated outputs NEVER establish live delivery. */
  readonly isReplay?: boolean;
  readonly toolErrorCount: number;
  readonly totalToolCalls: number;
  readonly backlogUpdates: number;
  readonly priorArtAudits: number;
  readonly codeModeRuns: number;
  readonly groundedKpiReadings: number;
  readonly coderEdits: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly browserChecks: number;
  readonly externalDeliverables: number;
  readonly positiveFeedbackCount?: number;
  readonly negativeFeedbackCount?: number;
}

export interface RunScoreResult {
  readonly score: number;
  readonly label: RunScoreLabel;
  readonly breakdown: RunScoreBreakdown;
  readonly axes: RunOutcomeAxes;
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/**
 * Pure, runtime-agnostic multi-dimensional run scorer (zero I/O, zero domain hardcoding).
 * Rewards verifiable discovery rigor (prior-art backlog updates, Code-Mode scripts, grounded KPIs),
 * verified delivery (coder edits + independent verify passes + deliverables), and real human/prod
 * outcome feedback — while capping repetitive pure-research runs with zero tangible output at <= 0.48.
 */
export function computeRunOutcomeScore(input: RunScoreInput): RunScoreResult {
  // 1. Execution hygiene (0..0.20)
  let executionHygiene = 0;
  if (input.validFinal) {
    executionHygiene = input.status === "progressed" ? 0.2 : 0.14;
    if (input.toolErrorCount > 0) {
      executionHygiene = Math.max(0.04, executionHygiene - input.toolErrorCount * 0.08);
    }
  } else {
    executionHygiene = input.toolErrorCount === 0 ? 0.05 : 0;
  }

  // 2. Discovery rigor (0..0.30)
  let discoveryRigor = 0;
  if (input.backlogUpdates > 0) {
    discoveryRigor += Math.min(0.14, 0.1 + Math.min(2, input.backlogUpdates - 1) * 0.02);
  }
  if (input.priorArtAudits > 0) {
    discoveryRigor += 0.08;
  }
  if (input.codeModeRuns > 0) {
    discoveryRigor += Math.min(0.12, 0.1 + Math.min(1, input.codeModeRuns - 1) * 0.02);
  }
  if (input.groundedKpiReadings > 0) {
    discoveryRigor += 0.08;
  }
  discoveryRigor = clamp(discoveryRigor, 0, 0.3);

  // 3. Delivery & verification (0..0.35)
  let deliveryVerification = 0;
  if (input.coderEdits > 0) {
    deliveryVerification += 0.12;
  }
  if (input.verifyPassCount > 0) {
    deliveryVerification += 0.14;
  } else if (input.verifyFailCount > 0) {
    deliveryVerification += 0.02;
  }
  if (input.browserChecks > 0) {
    deliveryVerification += 0.05;
  }
  if (input.externalDeliverables > 0) {
    deliveryVerification += 0.1;
  }
  deliveryVerification = clamp(deliveryVerification, 0, 0.35);

  // 4. Real downstream outcome feedback (-0.15..0.15)
  const pos = Math.max(0, input.positiveFeedbackCount ?? 0);
  const neg = Math.max(0, input.negativeFeedbackCount ?? 0);
  const outcomeFeedback = clamp(pos * 0.06 - neg * 0.07, -0.15, 0.15);

  // Baseline completion credit when run achieved substantive discovery or delivery
  const hasSubstantiveWork =
    input.backlogUpdates > 0 ||
    input.codeModeRuns > 0 ||
    input.coderEdits > 0 ||
    input.externalDeliverables > 0 ||
    input.verifyPassCount > 0 ||
    input.groundedKpiReadings > 0;

  // When substantive work happened, scale hygiene+discovery+delivery so grounded discovery lands
  // ~0.60..0.78 and verified delivery lands >= 0.82 even before downstream feedback arrives.
  const isVerifiedDelivery =
    input.validFinal &&
    input.status === "progressed" &&
    !input.isReplay &&
    input.toolErrorCount === 0 &&
    input.verifyPassCount > 0 &&
    input.verifyFailCount === 0 &&
    input.externalDeliverables > 0;
  const substanceBaseline = !input.validFinal
    ? 0
    : isVerifiedDelivery
      ? 0.36
      : hasSubstantiveWork
        ? 0.24
        : 0;

  let total = clamp(
    executionHygiene + discoveryRigor + deliveryVerification + outcomeFeedback + substanceBaseline,
    0,
    1,
  );

  // Cap pure repetitive read-only research runs with 0 backlog updates, 0 Code-Mode scripts,
  // 0 code edits, 0 verified checks, 0 grounded KPIs, and 0 external deliverables at <= 0.48.
  const isLowSignalResearch =
    input.validFinal &&
    !hasSubstantiveWork &&
    input.status === "progressed" &&
    input.toolErrorCount === 0;

  if (!hasSubstantiveWork) {
    total = Math.min(total, 0.48);
  }

  const label: RunScoreLabel =
    !input.validFinal || (input.toolErrorCount > 0 && total < 0.45)
      ? "execution-failed"
      : isLowSignalResearch
        ? "low-signal-research"
        : isVerifiedDelivery
          ? "verified-delivery"
          : discoveryRigor >= 0.14
            ? "grounded-discovery"
            : "progress";

  // 5. Three-axis outcome decomposition: Execution vs. Live Delivery vs. Objective Impact.
  //    Simulated/replayed sessions NEVER establish live delivery (deliveryScore strictly 0).
  const executionScore = clamp(
    (input.validFinal ? (input.status === "progressed" ? 1 : 0.7) : 0.2) -
      input.toolErrorCount * 0.25,
    0,
    1,
  );
  const liveDeliveryConfirmed = !input.isReplay && input.externalDeliverables > 0;
  const independentVerificationPassed = !input.isReplay && input.verifyPassCount > 0;
  const deliveryScore = input.isReplay
    ? 0
    : clamp((liveDeliveryConfirmed ? 0.55 : 0) + (independentVerificationPassed ? 0.45 : 0), 0, 1);
  const totalFeedback = pos + neg;
  const objectiveScore = totalFeedback > 0 ? round3(clamp(pos / totalFeedback, 0, 1)) : null;

  return {
    score: round3(total),
    label,
    breakdown: {
      executionHygiene: round3(executionHygiene),
      discoveryRigor: round3(discoveryRigor),
      deliveryVerification: round3(deliveryVerification),
      outcomeFeedback: round3(outcomeFeedback),
    },
    axes: {
      executionScore: round3(executionScore),
      deliveryScore: round3(deliveryScore),
      objectiveScore,
      liveDeliveryConfirmed,
      independentVerificationPassed,
    },
  };
}

const INTERNAL_TOOL_PREFIXES = [
  "sandbox.",
  "crew.",
  "workspace.",
  "backlog.",
  "work.",
  "program.",
  "fleet.",
  "agent.",
  "wiki.",
] as const;

/** True when a write tool targets an external system rather than internal crew workspace state. */
export function isExternalWriteTool(tool: string): boolean {
  return !INTERNAL_TOOL_PREFIXES.some((prefix) => tool.startsWith(prefix));
}

/** A successful transport can still contain a rejected tool call or a failed process. */
export function toolResultFailed(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    Boolean(r.error) ||
    r.ok === false ||
    r.isError === true ||
    r.timedOut === true ||
    (typeof r.exitCode === "number" && r.exitCode !== 0)
  );
}

const unsentStatuses = new Set([
  "pending",
  "retryable",
  "dry_run_drafted",
  "paused_for_inbox",
  "queued_for_inbox",
  "uncertain_reconcile",
  "deduped_already_executed",
  "failed",
]);

/** The trace records attempts too. Count only a recorded connector acknowledgment.
 * The caller must also exclude replay sessions, which can reuse recorded data. */
export function isRecordedExternalWrite(evt: Extract<TraceEvent, { kind: "tool_call" }>): boolean {
  if (
    evt.effect !== "write" ||
    !isExternalWriteTool(evt.tool) ||
    !evt.provenance.some((p) => p.kind === "recorded") ||
    evt.resolutionTier ||
    !evt.result ||
    typeof evt.result !== "object" ||
    Array.isArray(evt.result) ||
    toolResultFailed(evt.result)
  )
    return false;
  const r = evt.result as Record<string, unknown>;
  if (r.deduped === true || (typeof r.status === "string" && unsentStatuses.has(r.status)))
    return false;
  // Connectors may return a resource reference instead of an explicit ok flag.
  return (
    r.ok === true ||
    r.status === "sent" ||
    [r.id, r.number, r.pullNumber, r.commentId, r.ts, r.url, r.messageId].some((v) =>
      typeof v === "string" ? Boolean(v.trim()) : typeof v === "number" && Number.isFinite(v),
    ) ||
    (evt.tool.startsWith("mcp.") &&
      (r.isError === false ||
        (Array.isArray(r.content) && r.content.length > 0) ||
        Boolean(r.structuredContent)))
  );
}

/**
 * Extracts deterministic scoring signals directly from a session's recorded `TraceEvent` log,
 * ensuring identical scoring across live crew runs and counterfactual replays.
 */
export function extractRunScoreSignalsFromEvents(params: {
  readonly events: readonly TraceEvent[];
  readonly validFinal: boolean;
  readonly status: RunScoreInput["status"];
  readonly isReplay?: boolean;
  readonly groundedKpiReadings: number;
  readonly authoredArtifactCount?: number;
  readonly positiveFeedbackCount?: number;
  readonly negativeFeedbackCount?: number;
}): RunScoreInput {
  let toolErrorCount = 0;
  let totalToolCalls = 0;
  let backlogUpdates = 0;
  let priorArtAudits = 0;
  let codeModeRuns = 0;
  let coderEdits = params.authoredArtifactCount ?? 0;
  let verifyPassCount = 0;
  let verifyFailCount = 0;
  let browserChecks = 0;
  let externalDeliverables = 0;

  const countedWorkers = new Set<string>();

  for (const evt of params.events) {
    if (evt.kind === "worker_status" && evt.status !== "running") {
      countedWorkers.add(evt.workerId);
      if (evt.mode === "verify") {
        // A verifier that ran zero inspection/verification tools cannot establish an independent pass.
        const ranTools = evt.status === "completed" && (evt.toolCalls ?? 0) > 0;
        if (evt.verdict === "pass" && ranTools) {
          verifyPassCount += 1;
        } else if (
          evt.verdict === "fail" ||
          evt.status === "failed" ||
          (evt.verdict === "pass" && !ranTools)
        ) {
          verifyFailCount += 1;
        }
      }
      continue;
    }

    if (evt.kind !== "tool_call") {
      continue;
    }
    totalToolCalls += 1;
    const errored = toolResultFailed(evt.result);
    if (errored) {
      toolErrorCount += 1;
      continue;
    }

    if (
      evt.tool === "backlog.upsert" ||
      evt.tool === "backlog.recordOutcome" ||
      evt.tool === "work.upsert" ||
      evt.tool === "work.recordOutcome" ||
      evt.tool === "work.recordAttempt" ||
      evt.tool === "work.recordDelivery"
    ) {
      const resRec =
        typeof evt.result === "object" && evt.result !== null
          ? (evt.result as Record<string, unknown>)
          : null;
      if (resRec?.ok !== false) {
        backlogUpdates += 1;
        if (
          typeof evt.args.existingPriorArt === "string" &&
          evt.args.existingPriorArt.trim().length > 0
        ) {
          priorArtAudits += 1;
        }
        // Recording an existing receipt must not count the same external write twice.
      }
    } else if (evt.tool === "sandbox.runCode") {
      const resRec =
        typeof evt.result === "object" && evt.result !== null
          ? (evt.result as Record<string, unknown>)
          : null;
      if (resRec === null || resRec.exitCode === 0 || resRec.exitCode === undefined) {
        codeModeRuns += 1;
      }
    } else if (evt.tool === "sandbox.fs") {
      if (evt.args.op === "write" || evt.args.op === "patch") {
        coderEdits += 1;
      }
    } else if (evt.tool === "workspace.writeFile" || evt.tool === "crew.writeScript") {
      coderEdits += 1;
    } else if (evt.tool === "sandbox.browser") {
      browserChecks += 1;
    } else if (!params.isReplay && isRecordedExternalWrite(evt)) {
      externalDeliverables += 1;
    } else if (
      (evt.tool === "fleet.delegate" || evt.tool === "fleet.await") &&
      typeof evt.result === "object" &&
      evt.result !== null
    ) {
      const rec = evt.result as { results?: unknown; completed?: unknown };
      const list = Array.isArray(rec.results)
        ? rec.results
        : Array.isArray(rec.completed)
          ? rec.completed
          : [];
      for (const item of list) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const w = item as Record<string, unknown>;
        if (typeof w.workerId === "string" && countedWorkers.has(w.workerId)) {
          continue;
        }
        if (w.mode === "verify") {
          const ranTools =
            typeof w.toolCalls === "number" &&
            w.toolCalls > 0 &&
            (!w.completionStatus || w.completionStatus === "completed");
          if (w.verdict === "pass" && ranTools) {
            verifyPassCount += 1;
          } else if (w.verdict === "fail" || (w.verdict === "pass" && !ranTools)) {
            verifyFailCount += 1;
          }
        }
      }
    }
  }

  return {
    validFinal: params.validFinal,
    status: params.status,
    ...(params.isReplay ? { isReplay: true } : {}),
    toolErrorCount,
    totalToolCalls,
    backlogUpdates,
    priorArtAudits,
    codeModeRuns,
    groundedKpiReadings: params.groundedKpiReadings,
    coderEdits,
    verifyPassCount,
    verifyFailCount,
    browserChecks,
    externalDeliverables,
    ...(params.positiveFeedbackCount !== undefined
      ? { positiveFeedbackCount: params.positiveFeedbackCount }
      : {}),
    ...(params.negativeFeedbackCount !== undefined
      ? { negativeFeedbackCount: params.negativeFeedbackCount }
      : {}),
  };
}
