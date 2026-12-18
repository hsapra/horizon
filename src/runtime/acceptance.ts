import type { DatabaseSync } from "node:sqlite";
import type { EvidenceId, GoalId, PrincipalId, UtcTimestamp } from "../core/ids.js";
import type {
  CallerContext,
  EvaluationVerdict,
  EvidenceRecord,
  MeasurementFreshness,
  Result,
} from "../core/types.js";

export type MetricDirection = "higher_is_better" | "lower_is_better";

export type QuantitativeCriterion = {
  readonly kind: "quantitative";
  readonly criterionId: string;
  readonly metricName: string;
  readonly direction: MetricDirection;
  readonly baseline?: number;
  readonly target: number;
  readonly maxAgeSeconds: number;
  readonly minSampleCount?: number;
  /** Companion guardrail metric that must NOT breach its bound (prevents metric gaming). */
  readonly guardrailMetric?: {
    readonly metricName: string;
    readonly direction: MetricDirection;
    readonly threshold: number;
  };
  /** Optional relative tolerance when multiple independent sources report the same metric. */
  readonly contradictionTolerance?: number;
};

export type QualitativeCriterion = {
  readonly kind: "qualitative";
  readonly criterionId: string;
  readonly requirement: string;
  readonly requiredSourceKinds: readonly EvidenceRecord["sourceKind"][];
  readonly maxAgeSeconds: number;
};

export type AcceptanceCriterion = QuantitativeCriterion | QualitativeCriterion;

export type AcceptanceContractSpec = {
  readonly acceptanceRef: string;
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly criteria: readonly AcceptanceCriterion[];
  /** Optional bounded stopping threshold for repeated infeasible/rejected evaluations. */
  readonly maxConsecutiveRejections?: number;
  readonly approvedBy: PrincipalId;
  readonly approvedAt: UtcTimestamp;
};

export type IndependentObservation = {
  readonly observationId: string;
  readonly criterionId?: string;
  readonly metricName?: string;
  readonly value?: number;
  readonly passed?: boolean;
  readonly sampleCount?: number;
  readonly integrityOk?: boolean;
  readonly sourceId: string;
  readonly sourceKind: EvidenceRecord["sourceKind"];
  readonly evidenceId: EvidenceId;
  readonly observedAt: UtcTimestamp;
  readonly notes?: string;
};

export type CriterionEvaluationDetail = {
  readonly criterionId: string;
  readonly status:
    | "passed"
    | "failed"
    | "stale"
    | "unmeasured"
    | "contradictory"
    | "guard_breached";
  readonly summary: string;
};

export type IndependentEvaluationReport = {
  readonly verdict: EvaluationVerdict;
  readonly freshness: MeasurementFreshness;
  readonly guardBreached: boolean;
  readonly score: number;
  readonly maxScore: number;
  readonly evidenceIds: readonly EvidenceId[];
  readonly observedAt: UtcTimestamp;
  readonly summary: string;
  readonly details: readonly CriterionEvaluationDetail[];
};

export type AcceptanceContractStore = {
  readonly approveContract: (
    caller: CallerContext,
    spec: AcceptanceContractSpec,
  ) => Result<AcceptanceContractSpec>;
  readonly getContract: (acceptanceRef: string) => AcceptanceContractSpec | undefined;
  readonly listContractsForGoal: (goalId: GoalId) => readonly AcceptanceContractSpec[];
};

function satisfiesDirection(value: number, direction: MetricDirection, target: number): boolean {
  return direction === "higher_is_better" ? value >= target : value <= target;
}

function ageSeconds(now: UtcTimestamp, observedAt: UtcTimestamp): number {
  return (Date.parse(now) - Date.parse(observedAt)) / 1_000;
}

/**
 * Pure deterministic independent evaluator for approved qualitative and quantitative
 * acceptance contracts. Handles higher-is-better, lower-is-better, baselines, observation
 * freshness windows, missing data (`unmeasured`), contradictory multi-source readings,
 * and anti-gaming / integrity guardrails.
 */
export function evaluateAcceptanceContract(params: {
  readonly spec: AcceptanceContractSpec;
  readonly observations: readonly IndependentObservation[];
  readonly knownEvidences: ReadonlyMap<EvidenceId, EvidenceRecord>;
  readonly now: UtcTimestamp;
}): IndependentEvaluationReport {
  const { spec, observations, knownEvidences, now } = params;
  const details: CriterionEvaluationDetail[] = [];
  const usedEvidenceIds = new Set<EvidenceId>();
  let latestObservedAt: UtcTimestamp = now;
  let hasAnyValidTimestamp = false;
  let passedCount = 0;
  let hasUnmeasured = false;
  let hasStale = false;
  let hasContradiction = false;
  let hasFailure = false;
  let guardBreached = false;

  for (const obs of observations) {
    // Reject fabricated/unknown evidence or future timestamps as guardrail breaches.
    const evRecord = knownEvidences.get(obs.evidenceId);
    if (!evRecord || evRecord.goalId !== spec.goalId) {
      guardBreached = true;
      details.push({
        criterionId: obs.criterionId ?? obs.metricName ?? "evidence_integrity",
        status: "guard_breached",
        summary: `Observation "${obs.observationId}" cited unknown or cross-goal evidence "${obs.evidenceId}".`,
      });
      continue;
    }
    if (Date.parse(obs.observedAt) > Date.parse(now)) {
      guardBreached = true;
      details.push({
        criterionId: obs.criterionId ?? obs.metricName ?? "timestamp_integrity",
        status: "guard_breached",
        summary: `Observation "${obs.observationId}" has future observedAt "${obs.observedAt}".`,
      });
      continue;
    }
    if (obs.integrityOk === false) {
      guardBreached = true;
      details.push({
        criterionId: obs.criterionId ?? obs.metricName ?? "integrity_guard",
        status: "guard_breached",
        summary: `Observation "${obs.observationId}" failed anti-gaming integrity check.`,
      });
    }
    usedEvidenceIds.add(obs.evidenceId);
    if (!hasAnyValidTimestamp || Date.parse(obs.observedAt) > Date.parse(latestObservedAt)) {
      latestObservedAt = obs.observedAt;
      hasAnyValidTimestamp = true;
    }
  }

  for (const criterion of spec.criteria) {
    if (criterion.kind === "quantitative") {
      const matching = observations.filter(
        (o) =>
          (o.metricName === criterion.metricName || o.criterionId === criterion.criterionId) &&
          typeof o.value === "number" &&
          Number.isFinite(o.value) &&
          knownEvidences.get(o.evidenceId)?.goalId === spec.goalId,
      );

      if (matching.length === 0) {
        hasUnmeasured = true;
        details.push({
          criterionId: criterion.criterionId,
          status: "unmeasured",
          summary: `No independent measurement recorded for metric "${criterion.metricName}".`,
        });
        continue;
      }

      // Check companion guardrail metric (prevents metric gaming such as lowering latency by dropping traffic).
      if (criterion.guardrailMetric) {
        const gm = criterion.guardrailMetric;
        const guardObs = observations.filter(
          (o) =>
            o.metricName === gm.metricName &&
            typeof o.value === "number" &&
            Number.isFinite(o.value) &&
            knownEvidences.get(o.evidenceId)?.goalId === spec.goalId,
        );
        const breachedGuard = guardObs.find(
          (o) => !satisfiesDirection(o.value as number, gm.direction, gm.threshold),
        );
        if (breachedGuard) {
          guardBreached = true;
          details.push({
            criterionId: criterion.criterionId,
            status: "guard_breached",
            summary: `Companion guardrail "${gm.metricName}" breached (${breachedGuard.value} violates ${gm.direction} ${gm.threshold}).`,
          });
          continue;
        }
      }

      // Freshness check: keep only observations within maxAgeSeconds.
      const fresh = matching.filter((o) => {
        const age = ageSeconds(now, o.observedAt);
        return age >= 0 && age <= criterion.maxAgeSeconds;
      });
      if (fresh.length === 0) {
        hasStale = true;
        details.push({
          criterionId: criterion.criterionId,
          status: "stale",
          summary: `All measurements for "${criterion.metricName}" exceed maxAgeSeconds=${criterion.maxAgeSeconds}.`,
        });
        continue;
      }

      // Minimum sample size anti-gaming guard.
      if (criterion.minSampleCount !== undefined) {
        const minSamples = criterion.minSampleCount;
        const insufficient = fresh.find(
          (o) => o.sampleCount === undefined || o.sampleCount < minSamples,
        );
        if (insufficient) {
          guardBreached = true;
          details.push({
            criterionId: criterion.criterionId,
            status: "guard_breached",
            summary: `Measurement "${insufficient.observationId}" has insufficient sampleCount (required >= ${criterion.minSampleCount}).`,
          });
          continue;
        }
      }

      // Contradiction check across independent sources within the fresh window.
      const passFlags = fresh.map((o) =>
        satisfiesDirection(o.value as number, criterion.direction, criterion.target),
      );
      const anyPass = passFlags.some(Boolean);
      const anyFail = passFlags.some((f) => !f);
      const values = fresh.map((o) => o.value as number);
      const spread = Math.max(...values) - Math.min(...values);
      const tolExceeded =
        criterion.contradictionTolerance !== undefined &&
        fresh.length > 1 &&
        spread > criterion.contradictionTolerance;

      if ((anyPass && anyFail) || tolExceeded) {
        hasContradiction = true;
        details.push({
          criterionId: criterion.criterionId,
          status: "contradictory",
          summary: `Independent observations for "${criterion.metricName}" contradict each other (${values.join(", ")} vs target ${criterion.direction} ${criterion.target}).`,
        });
        continue;
      }

      if (anyPass && !anyFail) {
        passedCount += 1;
        details.push({
          criterionId: criterion.criterionId,
          status: "passed",
          summary: `Metric "${criterion.metricName}"=${values[values.length - 1]} satisfies ${criterion.direction} target ${criterion.target}${criterion.baseline !== undefined ? ` (baseline=${criterion.baseline})` : ""}.`,
        });
      } else {
        hasFailure = true;
        details.push({
          criterionId: criterion.criterionId,
          status: "failed",
          summary: `Metric "${criterion.metricName}"=${values[values.length - 1]} failed ${criterion.direction} target ${criterion.target}.`,
        });
      }
      continue;
    }

    // Qualitative criterion.
    const matching = observations.filter(
      (o) =>
        o.criterionId === criterion.criterionId &&
        typeof o.passed === "boolean" &&
        criterion.requiredSourceKinds.includes(o.sourceKind) &&
        knownEvidences.get(o.evidenceId)?.goalId === spec.goalId,
    );
    if (matching.length === 0) {
      hasUnmeasured = true;
      details.push({
        criterionId: criterion.criterionId,
        status: "unmeasured",
        summary: `No qualifying independent observation for "${criterion.criterionId}".`,
      });
      continue;
    }
    const fresh = matching.filter((o) => {
      const age = ageSeconds(now, o.observedAt);
      return age >= 0 && age <= criterion.maxAgeSeconds;
    });
    if (fresh.length === 0) {
      hasStale = true;
      details.push({
        criterionId: criterion.criterionId,
        status: "stale",
        summary: `Qualitative evidence for "${criterion.criterionId}" is stale.`,
      });
      continue;
    }
    const anyPass = fresh.some((o) => o.passed === true);
    const anyFail = fresh.some((o) => o.passed === false);
    if (anyPass && anyFail) {
      hasContradiction = true;
      details.push({
        criterionId: criterion.criterionId,
        status: "contradictory",
        summary: `Contradictory qualitative observations for "${criterion.criterionId}".`,
      });
    } else if (anyPass) {
      passedCount += 1;
      details.push({
        criterionId: criterion.criterionId,
        status: "passed",
        summary: `Qualitative criterion "${criterion.criterionId}" verified.`,
      });
    } else {
      hasFailure = true;
      details.push({
        criterionId: criterion.criterionId,
        status: "failed",
        summary: `Qualitative criterion "${criterion.criterionId}" rejected.`,
      });
    }
  }

  const maxScore = Math.max(1, spec.criteria.length);
  let freshness: MeasurementFreshness = "fresh";
  if (hasUnmeasured && usedEvidenceIds.size === 0) {
    freshness = "unmeasured";
  } else if (hasUnmeasured || hasStale) {
    freshness = hasUnmeasured && !hasStale ? "unmeasured" : "stale";
  }

  let verdict: EvaluationVerdict;
  if (guardBreached || hasFailure) {
    verdict = "rejected";
  } else if (hasContradiction) {
    verdict = "inconclusive";
  } else if (hasUnmeasured) {
    verdict = "unmeasured";
  } else if (hasStale) {
    verdict = "inconclusive";
  } else if (passedCount === spec.criteria.length && spec.criteria.length > 0) {
    verdict = "accepted";
  } else {
    verdict = "inconclusive";
  }

  const summary = details.map((d) => `[${d.criterionId}:${d.status}] ${d.summary}`).join(" | ");
  return {
    verdict,
    freshness,
    guardBreached,
    score: passedCount,
    maxScore,
    evidenceIds: [...usedEvidenceIds],
    observedAt: hasAnyValidTimestamp ? latestObservedAt : now,
    summary: summary || "No criteria evaluated.",
    details,
  };
}

export function createSqliteAcceptanceContractStore(db: DatabaseSync): AcceptanceContractStore {
  const upsert = db.prepare(`
    INSERT INTO acceptance_contracts (
      acceptance_ref, goal_id, contract_version, spec_json, approved_by, approved_at
    ) VALUES (?, ?, ?, ?, ?, ?)
  `);

  function approveContract(
    caller: CallerContext,
    spec: AcceptanceContractSpec,
  ): Result<AcceptanceContractSpec> {
    // I06: Executing agents cannot define or mutate approved acceptance contracts!
    if (caller.principalKind !== "human_owner" && caller.principalKind !== "evaluator") {
      return {
        ok: false,
        error: {
          code: "UNAUTHORIZED_PRINCIPAL",
          message: `Principal kind "${caller.principalKind}" cannot approve acceptance contracts.`,
        },
      };
    }
    if (spec.criteria.length === 0) {
      return {
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: "Acceptance contract must define at least one criterion.",
        },
      };
    }
    const existing = getContract(spec.acceptanceRef);
    if (existing) {
      return {
        ok: false,
        error: {
          code: "ALREADY_EXISTS",
          message: `Approved acceptance contract "${spec.acceptanceRef}" is immutable and already exists.`,
        },
      };
    }
    upsert.run(
      spec.acceptanceRef,
      spec.goalId,
      spec.contractVersion,
      JSON.stringify(spec),
      caller.principalId,
      spec.approvedAt,
    );
    return { ok: true, value: spec };
  }

  function getContract(acceptanceRef: string): AcceptanceContractSpec | undefined {
    const row = db
      .prepare("SELECT spec_json FROM acceptance_contracts WHERE acceptance_ref = ?")
      .get(acceptanceRef) as { readonly spec_json: string } | undefined;
    return row ? (JSON.parse(row.spec_json) as AcceptanceContractSpec) : undefined;
  }

  function listContractsForGoal(goalId: GoalId): readonly AcceptanceContractSpec[] {
    const rows = db
      .prepare(
        "SELECT spec_json FROM acceptance_contracts WHERE goal_id = ? ORDER BY contract_version ASC",
      )
      .all(goalId) as { readonly spec_json: string }[];
    return rows.map((r) => JSON.parse(r.spec_json) as AcceptanceContractSpec);
  }

  return { approveContract, getContract, listContractsForGoal };
}
