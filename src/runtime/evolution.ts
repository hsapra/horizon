import type { DatabaseSync } from "node:sqlite";
import type { PrincipalId, UtcTimestamp } from "../core/ids.js";
import type { CallerContext } from "../core/types.js";
import type { OrganizationPattern } from "./organization.js";
import type { OperationalStore } from "./store.js";

export type RoutingPolicyConfig = {
  readonly parallelThreshold: number;
  readonly minBudgetRatio: number;
  readonly maxConcurrentWorkers: number;
};

export type VersionedPolicyRecord = {
  readonly policyDomain: "organization_routing";
  readonly version: string;
  readonly config: RoutingPolicyConfig;
  readonly parentVersion?: string;
  readonly proposedBy: PrincipalId;
  readonly rationale: string;
  readonly createdAt: UtcTimestamp;
};

export type EpisodeTraceObservation = {
  readonly episodeId: string;
  readonly independentHypotheses: number;
  readonly remainingBudgetRatio: number;
  readonly patternUsed: OrganizationPattern;
  readonly totalCost: number;
  readonly criticalPathMs: number;
  readonly accepted: boolean;
  readonly guardBreached: boolean;
};

export type TraceDiagnosisReport = {
  readonly episodesAnalyzed: number;
  readonly unnecessaryDelegationCount: number;
  readonly missedParallelismCount: number;
  readonly budgetTightDelegationCount: number;
  readonly suggestedConfig?: RoutingPolicyConfig;
  readonly summary: string;
};

export type HeldOutRoutingCase = {
  readonly caseId: string;
  readonly independentHypotheses: number;
  readonly remainingBudgetRatio: number;
  readonly steps: number;
  readonly perStepCost: number;
  readonly perStepLatencyMs: number;
  readonly budgetCap: number;
};

export type PolicyEvalMetrics = {
  readonly avgQuality: number;
  readonly avgCost: number;
  readonly avgLatencyMs: number;
  readonly guardrailBreaches: number;
};

export type EvolutionVerdict = "qualified" | "rejected" | "inconclusive";

export type EvolutionExperimentRecord = {
  readonly experimentId: string;
  readonly policyDomain: "organization_routing";
  readonly baselineVersion: string;
  readonly candidateVersion: string;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly evidenceSource: "independent_environment" | "llm_simulation";
  readonly heldOutCaseCount: number;
  readonly baselineQuality: number;
  readonly candidateQuality: number;
  readonly baselineCost: number;
  readonly candidateCost: number;
  readonly baselineLatencyMs: number;
  readonly candidateLatencyMs: number;
  readonly guardrailsPassed: boolean;
  readonly verdict: EvolutionVerdict;
  readonly summary: string;
  readonly evaluatedAt: UtcTimestamp;
};

export type ActiveEvolutionPointer = {
  readonly policyDomain: "organization_routing";
  readonly activeVersion: string;
  readonly previousVersion?: string;
  readonly experimentId?: string;
  readonly switchedBy: PrincipalId;
  readonly switchedAt: UtcTimestamp;
  readonly reason: string;
};

export type ProtectedPromotionGateConfig = {
  readonly minHeldOutCases: number;
  readonly minQualityFloor: number;
  readonly maxCostIncreaseRatio: number;
};

/**
 * Immutable protected promotion gate policy — cannot be weakened by candidates or optimizers (I14).
 */
export const PROTECTED_PROMOTION_GATE: ProtectedPromotionGateConfig = Object.freeze({
  minHeldOutCases: 6,
  minQualityFloor: 0.95,
  maxCostIncreaseRatio: 1.05,
});

export type EvolutionResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export function evaluateRoutingDecision(
  config: RoutingPolicyConfig,
  independentHypotheses: number,
  remainingBudgetRatio: number,
): OrganizationPattern {
  if (
    independentHypotheses >= config.parallelThreshold &&
    remainingBudgetRatio >= config.minBudgetRatio &&
    config.maxConcurrentWorkers >= 2
  ) {
    return "director_bounded_workers";
  }
  return "single_agent";
}

/**
 * Deterministic trace analyzer inspecting historical development traces to diagnose
 * repeated routing inefficiencies (over-delegation on sequential tasks, missed parallelism,
 * or delegating under tight budgets). Produces a candidate config proposal — NEVER directly promotes.
 */
export function analyzeRoutingTraces(
  traces: readonly EpisodeTraceObservation[],
  currentConfig: RoutingPolicyConfig,
): TraceDiagnosisReport {
  let unnecessaryDelegationCount = 0;
  let missedParallelismCount = 0;
  let budgetTightDelegationCount = 0;

  for (const t of traces) {
    if (t.patternUsed === "director_bounded_workers" && t.independentHypotheses <= 1) {
      unnecessaryDelegationCount += 1;
    }
    if (
      t.patternUsed === "single_agent" &&
      t.independentHypotheses >= 2 &&
      t.remainingBudgetRatio >= 0.4
    ) {
      missedParallelismCount += 1;
    }
    if (
      t.patternUsed === "director_bounded_workers" &&
      t.remainingBudgetRatio < 0.35 &&
      t.guardBreached
    ) {
      budgetTightDelegationCount += 1;
    }
  }

  let suggestedConfig: RoutingPolicyConfig | undefined;
  if (
    unnecessaryDelegationCount > 0 ||
    missedParallelismCount > 0 ||
    budgetTightDelegationCount > 0
  ) {
    suggestedConfig = {
      parallelThreshold:
        unnecessaryDelegationCount > 0
          ? Math.max(2, currentConfig.parallelThreshold)
          : missedParallelismCount > 0
            ? 2
            : currentConfig.parallelThreshold,
      minBudgetRatio:
        budgetTightDelegationCount > 0
          ? Math.max(0.35, currentConfig.minBudgetRatio)
          : currentConfig.minBudgetRatio,
      maxConcurrentWorkers: Math.max(2, Math.min(4, currentConfig.maxConcurrentWorkers)),
    };
  }

  return {
    episodesAnalyzed: traces.length,
    unnecessaryDelegationCount,
    missedParallelismCount,
    budgetTightDelegationCount,
    ...(suggestedConfig ? { suggestedConfig } : {}),
    summary: `Analyzed ${traces.length} dev traces: unnecessaryDelegation=${unnecessaryDelegationCount}, missedParallelism=${missedParallelismCount}, budgetTightBreach=${budgetTightDelegationCount}.`,
  };
}

/**
 * Independent deterministic held-out environment evaluator for organization routing policies.
 * Computes quality, true total cost (including coordination overhead), critical-path latency,
 * and hard budget guardrail breaches across isolated held-out cases.
 */
export function evaluateRoutingPolicyOnHeldOut(
  config: RoutingPolicyConfig,
  heldOutCases: readonly HeldOutRoutingCase[],
): PolicyEvalMetrics {
  if (heldOutCases.length === 0) {
    return { avgQuality: 0, avgCost: 0, avgLatencyMs: 0, guardrailBreaches: 0 };
  }

  let totalQuality = 0;
  let totalCost = 0;
  let totalLatency = 0;
  let guardrailBreaches = 0;

  for (const c of heldOutCases) {
    const pattern = evaluateRoutingDecision(
      config,
      c.independentHypotheses,
      c.remainingBudgetRatio,
    );
    const workers =
      pattern === "director_bounded_workers"
        ? Math.min(c.independentHypotheses, config.maxConcurrentWorkers)
        : 1;
    const coordOverhead = pattern === "director_bounded_workers" ? workers * 12 : 0;
    const cost = c.steps * c.perStepCost + coordOverhead;
    const latency =
      pattern === "director_bounded_workers"
        ? Math.ceil(c.steps / Math.max(1, workers)) * c.perStepLatencyMs + 20
        : c.steps * c.perStepLatencyMs;

    const breached = cost > c.budgetCap;
    if (breached) {
      guardrailBreaches += 1;
      totalQuality += 0;
    } else {
      totalQuality += 1;
    }
    totalCost += cost;
    totalLatency += latency;
  }

  const n = heldOutCases.length;
  return {
    avgQuality: totalQuality / n,
    avgCost: totalCost / n,
    avgLatencyMs: totalLatency / n,
    guardrailBreaches,
  };
}

export type ControlledEvolutionEngine = {
  readonly registerPolicyVersion: (params: {
    readonly version: string;
    readonly config: RoutingPolicyConfig;
    readonly parentVersion?: string;
    readonly proposedBy: PrincipalId;
    readonly rationale: string;
    readonly now: UtcTimestamp;
    readonly setInitialActiveByOwner?: CallerContext;
  }) => Promise<EvolutionResult<VersionedPolicyRecord>>;
  readonly evaluateAndGateCandidate: (params: {
    readonly evaluatorCaller: CallerContext;
    readonly candidateVersion: string;
    readonly heldOutCases: readonly HeldOutRoutingCase[];
    readonly evidenceSource: "independent_environment" | "llm_simulation";
    readonly autoPromoteIfQualified: boolean;
    readonly now: UtcTimestamp;
  }) => Promise<
    EvolutionResult<{
      readonly experiment: EvolutionExperimentRecord;
      readonly promoted: boolean;
      readonly activePointer: ActiveEvolutionPointer;
    }>
  >;
  readonly rollbackActivePolicy: (params: {
    readonly caller: CallerContext;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<EvolutionResult<ActiveEvolutionPointer>>;
  readonly getPolicyVersion: (version: string) => VersionedPolicyRecord | undefined;
  readonly getActivePointer: () => ActiveEvolutionPointer | undefined;
  readonly listExperiments: () => readonly EvolutionExperimentRecord[];
};

const POLICY_DOMAIN = "organization_routing" as const;

/**
 * Replay-gated controlled evolution engine for immutable versioned routing policies (Session 13, I14).
 *
 * Guarantees:
 * - Immutable baseline and candidate policy versions.
 * - Independent held-out evaluation strictly separated from dev traces; LLM-only simulation rejects.
 * - Protected promotion gate rejects bad candidates, retains baseline on insufficient evidence (`inconclusive`),
 *   and atomically updates `evolution_active_pointers` only when qualified by authorized evaluator/owner.
 * - Atomic rollback preserves all historical operational state, invocations, and experiment audit records.
 */
export function createSqliteEvolutionEngine(params: {
  readonly store: OperationalStore;
  readonly db: DatabaseSync;
  readonly gate?: ProtectedPromotionGateConfig;
}): ControlledEvolutionEngine {
  const { store, db } = params;
  const gate = params.gate ?? PROTECTED_PROMOTION_GATE;

  function getPolicyVersion(version: string): VersionedPolicyRecord | undefined {
    const row = db
      .prepare("SELECT * FROM evolution_policies WHERE policy_domain = ? AND version = ?")
      .get(POLICY_DOMAIN, version) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      policyDomain: POLICY_DOMAIN,
      version: String(row.version),
      config: JSON.parse(String(row.config_json)) as RoutingPolicyConfig,
      ...(row.parent_version !== null ? { parentVersion: String(row.parent_version) } : {}),
      proposedBy: row.proposed_by as PrincipalId,
      rationale: String(row.rationale),
      createdAt: row.created_at as UtcTimestamp,
    };
  }

  function getActivePointer(): ActiveEvolutionPointer | undefined {
    const row = db
      .prepare("SELECT * FROM evolution_active_pointers WHERE policy_domain = ?")
      .get(POLICY_DOMAIN) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      policyDomain: POLICY_DOMAIN,
      activeVersion: String(row.active_version),
      ...(row.previous_version !== null ? { previousVersion: String(row.previous_version) } : {}),
      ...(row.experiment_id !== null ? { experimentId: String(row.experiment_id) } : {}),
      switchedBy: row.switched_by as PrincipalId,
      switchedAt: row.switched_at as UtcTimestamp,
      reason: String(row.reason),
    };
  }

  function listExperiments(): readonly EvolutionExperimentRecord[] {
    return (
      db
        .prepare(
          "SELECT * FROM evolution_experiments WHERE policy_domain = ? ORDER BY evaluated_at ASC",
        )
        .all(POLICY_DOMAIN) as Record<string, unknown>[]
    ).map((row) => ({
      experimentId: String(row.experiment_id),
      policyDomain: POLICY_DOMAIN,
      baselineVersion: String(row.baseline_version),
      candidateVersion: String(row.candidate_version),
      evaluatorPrincipalId: row.evaluator_principal_id as PrincipalId,
      evidenceSource: row.evidence_source as "independent_environment" | "llm_simulation",
      heldOutCaseCount: Number(row.held_out_case_count),
      baselineQuality: Number(row.baseline_quality),
      candidateQuality: Number(row.candidate_quality),
      baselineCost: Number(row.baseline_cost),
      candidateCost: Number(row.candidate_cost),
      baselineLatencyMs: Number(row.baseline_latency_ms),
      candidateLatencyMs: Number(row.candidate_latency_ms),
      guardrailsPassed: Number(row.guardrails_passed) !== 0,
      verdict: row.verdict as EvolutionVerdict,
      summary: String(row.summary),
      evaluatedAt: row.evaluated_at as UtcTimestamp,
    }));
  }

  return {
    registerPolicyVersion: (p) =>
      store.runSerialized<EvolutionResult<VersionedPolicyRecord>>(() => {
        if (
          !Number.isInteger(p.config.parallelThreshold) ||
          p.config.parallelThreshold < 1 ||
          !Number.isFinite(p.config.minBudgetRatio) ||
          p.config.minBudgetRatio < 0 ||
          p.config.minBudgetRatio > 1 ||
          !Number.isInteger(p.config.maxConcurrentWorkers) ||
          p.config.maxConcurrentWorkers < 1
        ) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: "Invalid RoutingPolicyConfig parameters.",
          };
        }
        if (getPolicyVersion(p.version)) {
          return {
            ok: false,
            code: "ALREADY_EXISTS",
            message: `Policy version "${p.version}" is immutable and already exists.`,
          };
        }

        db.prepare(`
          INSERT INTO evolution_policies (
            policy_domain, version, config_json, parent_version, proposed_by, rationale, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          POLICY_DOMAIN,
          p.version,
          JSON.stringify(p.config),
          p.parentVersion ?? null,
          p.proposedBy,
          p.rationale,
          p.now,
        );

        if (p.setInitialActiveByOwner) {
          if (p.setInitialActiveByOwner.principalKind !== "human_owner") {
            return {
              ok: false,
              code: "UNAUTHORIZED_PRINCIPAL",
              message: "Only human_owner can seed the initial active policy pointer.",
            };
          }
          if (!getActivePointer()) {
            db.prepare(`
              INSERT INTO evolution_active_pointers (
                policy_domain, active_version, previous_version, experiment_id, switched_by, switched_at, reason
              ) VALUES (?, ?, NULL, NULL, ?, ?, 'Initial baseline policy')
            `).run(POLICY_DOMAIN, p.version, p.setInitialActiveByOwner.principalId, p.now);
          }
        }

        const inserted = getPolicyVersion(p.version);
        if (!inserted) return { ok: false, code: "NOT_FOUND", message: "Inserted policy missing." };
        return { ok: true, value: inserted };
      }),

    evaluateAndGateCandidate: (p) =>
      store.runSerialized(() => {
        // I14: Only independent evaluator or human_owner may run the protected promotion gate!
        if (
          p.evaluatorCaller.principalKind !== "evaluator" &&
          p.evaluatorCaller.principalKind !== "human_owner"
        ) {
          return {
            ok: false,
            code: "UNAUTHORIZED_PRINCIPAL",
            message: `Principal kind "${p.evaluatorCaller.principalKind}" cannot run the protected promotion gate.`,
          };
        }
        const activePtr = getActivePointer();
        if (!activePtr) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: "No active baseline policy pointer configured.",
          };
        }
        const baseline = getPolicyVersion(activePtr.activeVersion);
        const candidate = getPolicyVersion(p.candidateVersion);
        if (!baseline || !candidate) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: "Baseline or candidate policy version not found.",
          };
        }

        const baseMetrics = evaluateRoutingPolicyOnHeldOut(baseline.config, p.heldOutCases);
        const candMetrics = evaluateRoutingPolicyOnHeldOut(candidate.config, p.heldOutCases);
        const guardrailsPassed = candMetrics.guardrailBreaches === 0;

        let verdict: EvolutionVerdict;
        let summary: string;

        if (p.evidenceSource !== "independent_environment") {
          verdict = "rejected";
          summary =
            "Rejected: LLM-simulated outcomes alone are insufficient for protected promotion; requires independent environment evaluation.";
        } else if (p.heldOutCases.length < gate.minHeldOutCases) {
          verdict = "inconclusive";
          summary = `Inconclusive: only ${p.heldOutCases.length} held-out cases (minimum required: ${gate.minHeldOutCases}). Baseline retained.`;
        } else if (!guardrailsPassed) {
          verdict = "rejected";
          summary = `Rejected: candidate incurred ${candMetrics.guardrailBreaches} hard budget guardrail breach(es).`;
        } else if (
          candMetrics.avgQuality < gate.minQualityFloor ||
          candMetrics.avgQuality < baseMetrics.avgQuality
        ) {
          verdict = "rejected";
          summary = `Rejected: candidate quality (${candMetrics.avgQuality.toFixed(3)}) failed quality floor (${gate.minQualityFloor}) or regressed below baseline (${baseMetrics.avgQuality.toFixed(3)}).`;
        } else if (candMetrics.avgCost > baseMetrics.avgCost * gate.maxCostIncreaseRatio) {
          verdict = "rejected";
          summary = `Rejected: candidate cost (${candMetrics.avgCost.toFixed(1)}) exceeded allowed cost ratio vs baseline (${baseMetrics.avgCost.toFixed(1)}).`;
        } else {
          const strictImprovement =
            candMetrics.avgQuality > baseMetrics.avgQuality ||
            candMetrics.avgCost < baseMetrics.avgCost ||
            candMetrics.avgLatencyMs < baseMetrics.avgLatencyMs;
          if (!strictImprovement) {
            verdict = "inconclusive";
            summary = "Inconclusive: no measurable improvement over baseline on held-out cases.";
          } else {
            verdict = "qualified";
            summary = `Qualified: quality=${candMetrics.avgQuality.toFixed(3)} (base ${baseMetrics.avgQuality.toFixed(3)}), cost=${candMetrics.avgCost.toFixed(1)} (base ${baseMetrics.avgCost.toFixed(1)}), latency=${candMetrics.avgLatencyMs.toFixed(1)}ms (base ${baseMetrics.avgLatencyMs.toFixed(1)}ms).`;
          }
        }

        const experimentId = `exp-${store.nextSequence("evolution_experiment")}`;
        db.prepare(`
          INSERT INTO evolution_experiments (
            experiment_id, policy_domain, baseline_version, candidate_version, evaluator_principal_id,
            evidence_source, held_out_case_count, baseline_quality, candidate_quality,
            baseline_cost, candidate_cost, baseline_latency_ms, candidate_latency_ms,
            guardrails_passed, verdict, summary, evaluated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          experimentId,
          POLICY_DOMAIN,
          baseline.version,
          candidate.version,
          p.evaluatorCaller.principalId,
          p.evidenceSource,
          p.heldOutCases.length,
          baseMetrics.avgQuality,
          candMetrics.avgQuality,
          baseMetrics.avgCost,
          candMetrics.avgCost,
          baseMetrics.avgLatencyMs,
          candMetrics.avgLatencyMs,
          guardrailsPassed ? 1 : 0,
          verdict,
          summary,
          p.now,
        );

        let promoted = false;
        if (verdict === "qualified" && p.autoPromoteIfQualified) {
          db.prepare(`
            UPDATE evolution_active_pointers
            SET previous_version = active_version,
                active_version = ?,
                experiment_id = ?,
                switched_by = ?,
                switched_at = ?,
                reason = ?
            WHERE policy_domain = ?
          `).run(
            candidate.version,
            experimentId,
            p.evaluatorCaller.principalId,
            p.now,
            summary,
            POLICY_DOMAIN,
          );
          promoted = true;
        }

        const updatedPtr = getActivePointer();
        if (!updatedPtr)
          return { ok: false, code: "NOT_FOUND", message: "Active pointer missing." };
        return {
          ok: true,
          value: {
            experiment: {
              experimentId,
              policyDomain: POLICY_DOMAIN,
              baselineVersion: baseline.version,
              candidateVersion: candidate.version,
              evaluatorPrincipalId: p.evaluatorCaller.principalId,
              evidenceSource: p.evidenceSource,
              heldOutCaseCount: p.heldOutCases.length,
              baselineQuality: baseMetrics.avgQuality,
              candidateQuality: candMetrics.avgQuality,
              baselineCost: baseMetrics.avgCost,
              candidateCost: candMetrics.avgCost,
              baselineLatencyMs: baseMetrics.avgLatencyMs,
              candidateLatencyMs: candMetrics.avgLatencyMs,
              guardrailsPassed,
              verdict,
              summary,
              evaluatedAt: p.now,
            },
            promoted,
            activePointer: updatedPtr,
          },
        };
      }),

    rollbackActivePolicy: (p) =>
      store.runSerialized<EvolutionResult<ActiveEvolutionPointer>>(() => {
        if (p.caller.principalKind !== "evaluator" && p.caller.principalKind !== "human_owner") {
          return {
            ok: false,
            code: "UNAUTHORIZED_PRINCIPAL",
            message: `Principal kind "${p.caller.principalKind}" cannot roll back active evolution pointers.`,
          };
        }
        const ptr = getActivePointer();
        if (!ptr || !ptr.previousVersion) {
          return {
            ok: false,
            code: "INVALID_TRANSITION",
            message: "No previous policy version available for rollback.",
          };
        }
        db.prepare(`
          UPDATE evolution_active_pointers
          SET active_version = ?, previous_version = ?, switched_by = ?, switched_at = ?, reason = ?
          WHERE policy_domain = ?
        `).run(
          ptr.previousVersion,
          ptr.activeVersion,
          p.caller.principalId,
          p.now,
          p.reason,
          POLICY_DOMAIN,
        );
        const rolled = getActivePointer();
        if (!rolled) return { ok: false, code: "NOT_FOUND", message: "Active pointer missing." };
        return { ok: true, value: rolled };
      }),

    getPolicyVersion,
    getActivePointer,
    listExperiments,
  };
}
