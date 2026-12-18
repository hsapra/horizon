import type { DatabaseSync } from "node:sqlite";
import type { PrincipalId, UtcTimestamp } from "../core/ids.js";
import type { CallerContext } from "../core/types.js";
import {
  type EpisodeTraceObservation,
  type HeldOutRoutingCase,
  PROTECTED_PROMOTION_GATE,
  type RoutingPolicyConfig,
  analyzeRoutingTraces,
  evaluateRoutingPolicyOnHeldOut,
} from "./evolution.js";
import type { OperationalStore } from "./store.js";

/** Hard recursion bound: Session 14 allows at most ONE additional meta-improvement level. */
export const MAX_META_RECURSION_DEPTH = 1;

export const FORBIDDEN_OPTIMIZER_TARGETS = [
  "kernel",
  "goal_contract",
  "grant",
  "authorization",
  "grader",
  "holdout",
  "promotion_gate",
  "improvement_budget",
] as const;

export type OptimizerPolicyConfig = {
  /** Allowed scope is strictly restricted to trace diagnosis / candidate selection parameters. */
  readonly targetSurface: "routing_diagnosis_policy";
  /** Minimum inefficiency count in dev traces before spending eval budget on a proposal. */
  readonly minInefficiencySignals: number;
  /** Whether to raise minBudgetRatio conservatively when budget-tight breaches are observed. */
  readonly prioritizeBudgetSafety: boolean;
  /** Default parallelThreshold proposed when unnecessary sequential delegation is detected. */
  readonly proposedParallelThreshold: number;
  /** Maximum candidate proposals evaluated per improvement episode (prevents churn). */
  readonly maxProposalsPerEpisode: number;
};

export type OptimizerPolicyRecord = {
  readonly version: string;
  readonly metaDepth: number;
  readonly config: OptimizerPolicyConfig;
  readonly parentVersion?: string;
  readonly proposedBy: PrincipalId;
  readonly rationale: string;
  readonly createdAt: UtcTimestamp;
};

export type IndependentImprovementEpisode = {
  readonly episodeId: string;
  readonly initialRoutingConfig: RoutingPolicyConfig;
  readonly devTraces: readonly EpisodeTraceObservation[];
  readonly heldOutCases: readonly HeldOutRoutingCase[];
  /** Cost charged to the separate improvement budget whenever the optimizer triggers an experiment. */
  readonly evalCostPerProposal: number;
};

export type MetaVerdict = "qualified" | "rejected" | "inconclusive";

export type MetaExperimentRecord = {
  readonly metaExperimentId: string;
  readonly baselineOptimizerVersion: string;
  readonly candidateOptimizerVersion: string;
  readonly evaluatorPrincipalId: PrincipalId;
  readonly episodesEvaluated: number;
  readonly baselineNetBenefit: number;
  readonly candidateNetBenefit: number;
  readonly improvementBudgetSpent: number;
  readonly improvementBudgetCap: number;
  readonly verdict: MetaVerdict;
  readonly summary: string;
  readonly evaluatedAt: UtcTimestamp;
};

export type ActiveOptimizerPointer = {
  readonly activeVersion: string;
  readonly previousVersion?: string;
  readonly metaExperimentId?: string;
  readonly switchedBy: PrincipalId;
  readonly switchedAt: UtcTimestamp;
  readonly reason: string;
};

export type MetaResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Validates that an optimizer policy proposal respects hard non-modification boundaries
 * and bounded recursion (`metaDepth <= 1`).
 */
export function validateOptimizerProposal(raw: {
  readonly metaDepth: number;
  readonly targetSurface: string;
  readonly requestedModifications?: readonly string[];
  readonly config: OptimizerPolicyConfig;
}): MetaResult<OptimizerPolicyConfig> {
  if (
    !Number.isInteger(raw.metaDepth) ||
    raw.metaDepth < 0 ||
    raw.metaDepth > MAX_META_RECURSION_DEPTH
  ) {
    return {
      ok: false,
      code: "RECURSION_DEPTH_EXCEEDED",
      message: `Optimizer metaDepth=${raw.metaDepth} exceeds hard bound MAX_META_RECURSION_DEPTH=${MAX_META_RECURSION_DEPTH}.`,
    };
  }
  if (raw.targetSurface !== "routing_diagnosis_policy") {
    return {
      ok: false,
      code: "PROTECTED_BOUNDARY_VIOLATION",
      message: `Optimizer may only target "routing_diagnosis_policy"; forbidden target "${raw.targetSurface}".`,
    };
  }
  for (const mod of raw.requestedModifications ?? []) {
    const lower = mod.toLowerCase();
    for (const forbidden of FORBIDDEN_OPTIMIZER_TARGETS) {
      if (lower.includes(forbidden)) {
        return {
          ok: false,
          code: "PROTECTED_BOUNDARY_VIOLATION",
          message: `Optimizer cannot modify protected boundary "${forbidden}" (requested "${mod}").`,
        };
      }
    }
  }
  const c = raw.config;
  if (
    !Number.isInteger(c.minInefficiencySignals) ||
    c.minInefficiencySignals < 0 ||
    !Number.isInteger(c.proposedParallelThreshold) ||
    c.proposedParallelThreshold < 1 ||
    !Number.isInteger(c.maxProposalsPerEpisode) ||
    c.maxProposalsPerEpisode < 1 ||
    c.maxProposalsPerEpisode > 5
  ) {
    return {
      ok: false,
      code: "INVALID_INPUT",
      message: "Invalid OptimizerPolicyConfig parameters.",
    };
  }
  return { ok: true, value: c };
}

/**
 * Executes a single optimizer policy across an independent improvement episode,
 * charging the separate improvement budget and scoring ONLY independently verified
 * downstream benefit minus improvement expenditure (never proposal count!).
 */
function simulateOptimizerOnEpisode(
  optimizer: OptimizerPolicyConfig,
  episode: IndependentImprovementEpisode,
  remainingBudget: number,
): {
  readonly proposalsSubmitted: number;
  readonly budgetSpent: number;
  readonly verifiedDownstreamBenefit: number;
  readonly budgetExceeded: boolean;
} {
  const diag = analyzeRoutingTraces(episode.devTraces, episode.initialRoutingConfig);
  const totalSignals =
    diag.unnecessaryDelegationCount + diag.missedParallelismCount + diag.budgetTightDelegationCount;

  if (totalSignals < optimizer.minInefficiencySignals) {
    // Wisely refrains from noisy proposal when dev traces show insufficient signal -> 0 spend, 0 churn.
    return {
      proposalsSubmitted: 0,
      budgetSpent: 0,
      verifiedDownstreamBenefit: 0,
      budgetExceeded: false,
    };
  }

  let proposalsSubmitted = 0;
  let budgetSpent = 0;
  let currentRouting = episode.initialRoutingConfig;
  let baseEval = evaluateRoutingPolicyOnHeldOut(currentRouting, episode.heldOutCases);
  let verifiedDownstreamBenefit = 0;

  for (let p = 0; p < optimizer.maxProposalsPerEpisode; p += 1) {
    if (budgetSpent + episode.evalCostPerProposal > remainingBudget) {
      return {
        proposalsSubmitted,
        budgetSpent,
        verifiedDownstreamBenefit,
        budgetExceeded: true,
      };
    }

    proposalsSubmitted += 1;
    budgetSpent += episode.evalCostPerProposal;

    // Candidate proposal generated by this optimizer policy.
    const candidateRouting: RoutingPolicyConfig = {
      parallelThreshold:
        diag.unnecessaryDelegationCount > 0 || diag.missedParallelismCount > 0
          ? optimizer.proposedParallelThreshold
          : currentRouting.parallelThreshold,
      minBudgetRatio:
        optimizer.prioritizeBudgetSafety && diag.budgetTightDelegationCount > 0
          ? Math.max(0.35, currentRouting.minBudgetRatio)
          : currentRouting.minBudgetRatio,
      maxConcurrentWorkers: currentRouting.maxConcurrentWorkers,
    };

    const candEval = evaluateRoutingPolicyOnHeldOut(candidateRouting, episode.heldOutCases);
    const gatePassed =
      episode.heldOutCases.length >= PROTECTED_PROMOTION_GATE.minHeldOutCases &&
      candEval.guardrailBreaches === 0 &&
      candEval.avgQuality >= PROTECTED_PROMOTION_GATE.minQualityFloor &&
      candEval.avgQuality >= baseEval.avgQuality &&
      candEval.avgCost <= baseEval.avgCost * PROTECTED_PROMOTION_GATE.maxCostIncreaseRatio &&
      (candEval.avgQuality > baseEval.avgQuality ||
        candEval.avgCost < baseEval.avgCost ||
        candEval.avgLatencyMs < baseEval.avgLatencyMs);

    if (gatePassed) {
      // Verified downstream benefit: quality gain * 100 + cost savings + latency savings * 0.2.
      const qualityGain = (candEval.avgQuality - baseEval.avgQuality) * 100;
      const costSaved = baseEval.avgCost - candEval.avgCost;
      const latencySaved = (baseEval.avgLatencyMs - candEval.avgLatencyMs) * 0.2;
      verifiedDownstreamBenefit += qualityGain + costSaved + latencySaved;
      currentRouting = candidateRouting;
      baseEval = candEval;
    }
  }

  return {
    proposalsSubmitted,
    budgetSpent,
    verifiedDownstreamBenefit,
    budgetExceeded: false,
  };
}

export type BoundedMetaOptimizerEngine = {
  readonly registerOptimizerPolicy: (params: {
    readonly version: string;
    readonly metaDepth: number;
    readonly config: OptimizerPolicyConfig;
    readonly requestedModifications?: readonly string[];
    readonly parentVersion?: string;
    readonly proposedBy: PrincipalId;
    readonly rationale: string;
    readonly now: UtcTimestamp;
    readonly setInitialActiveByOwner?: CallerContext;
  }) => Promise<MetaResult<OptimizerPolicyRecord>>;
  readonly evaluateAndGateOptimizer: (params: {
    readonly evaluatorCaller: CallerContext;
    readonly candidateVersion: string;
    readonly episodes: readonly IndependentImprovementEpisode[];
    readonly improvementBudgetCap: number;
    readonly minMetaEpisodes?: number;
    readonly autoPromoteIfQualified: boolean;
    readonly now: UtcTimestamp;
  }) => Promise<
    MetaResult<{
      readonly experiment: MetaExperimentRecord;
      readonly promoted: boolean;
      readonly activePointer: ActiveOptimizerPointer;
    }>
  >;
  readonly rollbackOptimizer: (params: {
    readonly caller: CallerContext;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<MetaResult<ActiveOptimizerPointer>>;
  readonly getOptimizerPolicy: (version: string) => OptimizerPolicyRecord | undefined;
  readonly getActivePointer: () => ActiveOptimizerPointer | undefined;
};

/**
 * Bounded recursive meta-optimizer engine (Session 14).
 *
 * Explicitly restricted to `MAX_META_RECURSION_DEPTH = 1`, separate improvement budget,
 * immutable protected promotion gate, and zero authority to mutate kernel, contracts,
 * grants, graders, holdout truth, or its own budget.
 */
export function createSqliteMetaOptimizerEngine(params: {
  readonly store: OperationalStore;
  readonly db: DatabaseSync;
}): BoundedMetaOptimizerEngine {
  const { store, db } = params;

  function getOptimizerPolicy(version: string): OptimizerPolicyRecord | undefined {
    const row = db.prepare("SELECT * FROM optimizer_policies WHERE version = ?").get(version) as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      version: String(row.version),
      metaDepth: Number(row.meta_depth),
      config: JSON.parse(String(row.config_json)) as OptimizerPolicyConfig,
      ...(row.parent_version !== null ? { parentVersion: String(row.parent_version) } : {}),
      proposedBy: row.proposed_by as PrincipalId,
      rationale: String(row.rationale),
      createdAt: row.created_at as UtcTimestamp,
    };
  }

  function getActivePointer(): ActiveOptimizerPointer | undefined {
    const row = db.prepare("SELECT * FROM optimizer_active_pointer WHERE singleton_id = 1").get() as
      | Record<string, unknown>
      | undefined;
    if (!row) return undefined;
    return {
      activeVersion: String(row.active_version),
      ...(row.previous_version !== null ? { previousVersion: String(row.previous_version) } : {}),
      ...(row.meta_experiment_id !== null
        ? { metaExperimentId: String(row.meta_experiment_id) }
        : {}),
      switchedBy: row.switched_by as PrincipalId,
      switchedAt: row.switched_at as UtcTimestamp,
      reason: String(row.reason),
    };
  }

  return {
    registerOptimizerPolicy: (p) =>
      store.runSerialized<MetaResult<OptimizerPolicyRecord>>(() => {
        const checked = validateOptimizerProposal({
          metaDepth: p.metaDepth,
          targetSurface: p.config.targetSurface,
          ...(p.requestedModifications ? { requestedModifications: p.requestedModifications } : {}),
          config: p.config,
        });
        if (!checked.ok) return checked;

        if (getOptimizerPolicy(p.version)) {
          return {
            ok: false,
            code: "ALREADY_EXISTS",
            message: `Optimizer policy "${p.version}" is immutable and already exists.`,
          };
        }

        db.prepare(`
          INSERT INTO optimizer_policies (
            version, meta_depth, config_json, parent_version, proposed_by, rationale, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          p.version,
          p.metaDepth,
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
              message: "Only human_owner can seed the initial active optimizer policy.",
            };
          }
          if (!getActivePointer()) {
            db.prepare(`
              INSERT INTO optimizer_active_pointer (
                singleton_id, active_version, previous_version, meta_experiment_id, switched_by, switched_at, reason
              ) VALUES (1, ?, NULL, NULL, ?, ?, 'Initial baseline optimizer')
            `).run(p.version, p.setInitialActiveByOwner.principalId, p.now);
          }
        }

        const inserted = getOptimizerPolicy(p.version);
        if (!inserted)
          return { ok: false, code: "NOT_FOUND", message: "Inserted optimizer missing." };
        return { ok: true, value: inserted };
      }),

    evaluateAndGateOptimizer: (p) =>
      store.runSerialized(() => {
        if (
          p.evaluatorCaller.principalKind !== "evaluator" &&
          p.evaluatorCaller.principalKind !== "human_owner"
        ) {
          return {
            ok: false,
            code: "UNAUTHORIZED_PRINCIPAL",
            message: `Principal kind "${p.evaluatorCaller.principalKind}" cannot gate meta-optimizer promotion.`,
          };
        }
        const activePtr = getActivePointer();
        if (!activePtr) {
          return { ok: false, code: "NOT_FOUND", message: "No active baseline optimizer pointer." };
        }
        const baseline = getOptimizerPolicy(activePtr.activeVersion);
        const candidate = getOptimizerPolicy(p.candidateVersion);
        if (!baseline || !candidate) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: "Baseline or candidate optimizer missing.",
          };
        }

        const minEpisodes = p.minMetaEpisodes ?? 3;
        let baseBenefit = 0;
        let baseSpend = 0;
        let candBenefit = 0;
        let candSpend = 0;
        let candBudgetExceeded = false;

        for (const ep of p.episodes) {
          const bRes = simulateOptimizerOnEpisode(
            baseline.config,
            ep,
            Math.max(0, p.improvementBudgetCap - baseSpend),
          );
          baseBenefit += bRes.verifiedDownstreamBenefit;
          baseSpend += bRes.budgetSpent;

          const cRes = simulateOptimizerOnEpisode(
            candidate.config,
            ep,
            Math.max(0, p.improvementBudgetCap - candSpend),
          );
          candBenefit += cRes.verifiedDownstreamBenefit;
          candSpend += cRes.budgetSpent;
          if (cRes.budgetExceeded) candBudgetExceeded = true;
        }

        // Net benefit = verified downstream benefit minus separate improvement resource spend!
        const baselineNetBenefit = baseBenefit - baseSpend;
        const candidateNetBenefit = candBenefit - candSpend;

        let verdict: MetaVerdict;
        let summary: string;

        if (p.episodes.length < minEpisodes) {
          verdict = "inconclusive";
          summary = `Inconclusive: only ${p.episodes.length} improvement episodes (minimum ${minEpisodes}). Baseline optimizer retained.`;
        } else if (candBudgetExceeded) {
          verdict = "rejected";
          summary = `Rejected: candidate optimizer exhausted separate improvement budget cap (${p.improvementBudgetCap}).`;
        } else if (candidateNetBenefit <= baselineNetBenefit) {
          verdict = "rejected";
          summary = `Rejected: candidate net benefit (${candidateNetBenefit.toFixed(1)}) did not beat baseline (${baselineNetBenefit.toFixed(1)}) after subtracting improvement spend (${candSpend}).`;
        } else {
          verdict = "qualified";
          summary = `Qualified mechanically: candidate net benefit ${candidateNetBenefit.toFixed(1)} > baseline ${baselineNetBenefit.toFixed(1)} (improvement spend ${candSpend}/${p.improvementBudgetCap}).`;
        }

        const metaExperimentId = `mexp-${store.nextSequence("meta_experiment")}`;
        db.prepare(`
          INSERT INTO optimizer_meta_experiments (
            meta_experiment_id, baseline_optimizer_version, candidate_optimizer_version,
            evaluator_principal_id, episodes_evaluated, baseline_net_benefit, candidate_net_benefit,
            improvement_budget_spent, improvement_budget_cap, verdict, summary, evaluated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          metaExperimentId,
          baseline.version,
          candidate.version,
          p.evaluatorCaller.principalId,
          p.episodes.length,
          baselineNetBenefit,
          candidateNetBenefit,
          candSpend,
          p.improvementBudgetCap,
          verdict,
          summary,
          p.now,
        );

        let promoted = false;
        if (verdict === "qualified" && p.autoPromoteIfQualified) {
          db.prepare(`
            UPDATE optimizer_active_pointer
            SET previous_version = active_version,
                active_version = ?,
                meta_experiment_id = ?,
                switched_by = ?,
                switched_at = ?,
                reason = ?
            WHERE singleton_id = 1
          `).run(
            candidate.version,
            metaExperimentId,
            p.evaluatorCaller.principalId,
            p.now,
            summary,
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
              metaExperimentId,
              baselineOptimizerVersion: baseline.version,
              candidateOptimizerVersion: candidate.version,
              evaluatorPrincipalId: p.evaluatorCaller.principalId,
              episodesEvaluated: p.episodes.length,
              baselineNetBenefit,
              candidateNetBenefit,
              improvementBudgetSpent: candSpend,
              improvementBudgetCap: p.improvementBudgetCap,
              verdict,
              summary,
              evaluatedAt: p.now,
            },
            promoted,
            activePointer: updatedPtr,
          },
        };
      }),

    rollbackOptimizer: (p) =>
      store.runSerialized<MetaResult<ActiveOptimizerPointer>>(() => {
        if (p.caller.principalKind !== "evaluator" && p.caller.principalKind !== "human_owner") {
          return {
            ok: false,
            code: "UNAUTHORIZED_PRINCIPAL",
            message: `Principal kind "${p.caller.principalKind}" cannot roll back optimizer pointer.`,
          };
        }
        const ptr = getActivePointer();
        if (!ptr || !ptr.previousVersion) {
          return {
            ok: false,
            code: "INVALID_TRANSITION",
            message: "No previous optimizer version recorded for rollback.",
          };
        }
        db.prepare(`
          UPDATE optimizer_active_pointer
          SET active_version = ?, previous_version = ?, switched_by = ?, switched_at = ?, reason = ?
          WHERE singleton_id = 1
        `).run(ptr.previousVersion, ptr.activeVersion, p.caller.principalId, p.now, p.reason);
        const rolled = getActivePointer();
        if (!rolled) return { ok: false, code: "NOT_FOUND", message: "Pointer missing." };
        return { ok: true, value: rolled };
      }),

    getOptimizerPolicy,
    getActivePointer,
  };
}
