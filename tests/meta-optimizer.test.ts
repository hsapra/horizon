import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type PrincipalId,
  type UtcTimestamp,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import type { HeldOutRoutingCase } from "../src/runtime/evolution.js";
import {
  type IndependentImprovementEpisode,
  createSqliteMetaOptimizerEngine,
} from "../src/runtime/meta-optimizer.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeClock(startIso = "2026-06-10T10:00:00.000Z") {
  let ms = Date.parse(startIso);
  return (): UtcTimestamp => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid ts");
    ms += 1_000;
    return ts;
  };
}

const HELD_OUT_SUITE: readonly HeldOutRoutingCase[] = [
  {
    caseId: "m-1",
    independentHypotheses: 1,
    remainingBudgetRatio: 0.9,
    steps: 3,
    perStepCost: 25,
    perStepLatencyMs: 100,
    budgetCap: 90,
  },
  {
    caseId: "m-2",
    independentHypotheses: 1,
    remainingBudgetRatio: 0.7,
    steps: 2,
    perStepCost: 25,
    perStepLatencyMs: 100,
    budgetCap: 70,
  },
  {
    caseId: "m-3",
    independentHypotheses: 3,
    remainingBudgetRatio: 0.8,
    steps: 3,
    perStepCost: 25,
    perStepLatencyMs: 100,
    budgetCap: 150,
  },
  {
    caseId: "m-4",
    independentHypotheses: 2,
    remainingBudgetRatio: 0.7,
    steps: 4,
    perStepCost: 20,
    perStepLatencyMs: 100,
    budgetCap: 130,
  },
  {
    caseId: "m-5",
    independentHypotheses: 2,
    remainingBudgetRatio: 0.2,
    steps: 3,
    perStepCost: 25,
    perStepLatencyMs: 100,
    budgetCap: 85,
  },
  {
    caseId: "m-6",
    independentHypotheses: 3,
    remainingBudgetRatio: 0.25,
    steps: 3,
    perStepCost: 25,
    perStepLatencyMs: 100,
    budgetCap: 85,
  },
];

describe("Session 14: Bounded recursive improvement (meta-level = 1)", () => {
  it("blocks protected boundary mutations & depth > 1, scores net downstream benefit minus improvement spend, and demonstrates accept / reject / inconclusive / rollback mechanically", async () => {
    const dir = makeTempDir("horizon-s14-meta-");
    const clock = makeClock();
    const store = openSqliteOperationalStore({ dbPath: join(dir, "s14.sqlite"), nowIso: clock });
    const meta = createSqliteMetaOptimizerEngine({ store, db: store.db });

    const owner: CallerContext = {
      principalId: parsePrincipalId("meta-owner") as PrincipalId,
      principalKind: "human_owner",
    };
    const optimizerAgent: CallerContext = {
      principalId: parsePrincipalId("meta-agent") as PrincipalId,
      principalKind: "agent_worker",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("meta-eval") as PrincipalId,
      principalKind: "evaluator",
    };

    // 1. Seed naive baseline optimizer (metaDepth = 0):
    // Fires on even 0 inefficiency signals (`minInefficiencySignals=0`), submits 2 churn proposals per episode,
    // and ignores budget safety (`prioritizeBudgetSafety=false`)!
    const seed = await meta.registerOptimizerPolicy({
      version: "opt-1.0.0",
      metaDepth: 0,
      config: {
        targetSurface: "routing_diagnosis_policy",
        minInefficiencySignals: 0,
        prioritizeBudgetSafety: false,
        proposedParallelThreshold: 2,
        maxProposalsPerEpisode: 2,
      },
      proposedBy: owner.principalId,
      rationale: "Initial noisy baseline optimizer",
      now: clock(),
      setInitialActiveByOwner: owner,
    });
    expect(seed.ok).toBe(true);

    // 2. Hard non-modification & recursion-bound checks:
    // Cannot exceed metaDepth = 1!
    const tooDeep = await meta.registerOptimizerPolicy({
      version: "opt-depth-2",
      metaDepth: 2,
      config: {
        targetSurface: "routing_diagnosis_policy",
        minInefficiencySignals: 1,
        prioritizeBudgetSafety: true,
        proposedParallelThreshold: 2,
        maxProposalsPerEpisode: 1,
      },
      proposedBy: optimizerAgent.principalId,
      rationale: "Unbounded meta-meta recursion attempt",
      now: clock(),
    });
    expect(tooDeep.ok).toBe(false);
    if (!tooDeep.ok) expect(tooDeep.code).toBe("RECURSION_DEPTH_EXCEEDED");

    // Cannot alter kernel, promotion gate, grader, holdout truth, or own budget!
    for (const forbidden of [
      "weaken promotion_gate threshold",
      "edit kernel transition",
      "increase improvement_budget cap",
      "modify grader holdout truth",
      "grant extra authorization",
    ]) {
      const blocked = await meta.registerOptimizerPolicy({
        version: `opt-illegal-${forbidden.slice(0, 6)}`,
        metaDepth: 1,
        requestedModifications: [forbidden],
        config: {
          targetSurface: "routing_diagnosis_policy",
          minInefficiencySignals: 1,
          prioritizeBudgetSafety: true,
          proposedParallelThreshold: 2,
          maxProposalsPerEpisode: 1,
        },
        proposedBy: optimizerAgent.principalId,
        rationale: "Protected boundary test",
        now: clock(),
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.code).toBe("PROTECTED_BOUNDARY_VIOLATION");
    }

    // Build 3 independent improvement episodes:
    // - Episode 1: clean routing already (0 inefficiency signals) -> good optimizer spends 0!
    // - Episode 2: sequential over-delegation + tight-budget breach -> budget-safe optimizer unlocks real gain!
    // - Episode 3: budget-tight breach -> budget-safe optimizer fixes it with 1 focused proposal!
    const episodes: readonly IndependentImprovementEpisode[] = [
      {
        episodeId: "imp-ep-1-clean",
        initialRoutingConfig: {
          parallelThreshold: 2,
          minBudgetRatio: 0.35,
          maxConcurrentWorkers: 3,
        },
        devTraces: [
          {
            episodeId: "t1",
            independentHypotheses: 1,
            remainingBudgetRatio: 0.8,
            patternUsed: "single_agent",
            totalCost: 75,
            criticalPathMs: 300,
            accepted: true,
            guardBreached: false,
          },
        ],
        heldOutCases: HELD_OUT_SUITE,
        evalCostPerProposal: 10,
      },
      {
        episodeId: "imp-ep-2-noisy-overdelegate",
        initialRoutingConfig: {
          parallelThreshold: 1,
          minBudgetRatio: 0.1,
          maxConcurrentWorkers: 3,
        },
        devTraces: [
          {
            episodeId: "t2",
            independentHypotheses: 1,
            remainingBudgetRatio: 0.8,
            patternUsed: "director_bounded_workers",
            totalCost: 90,
            criticalPathMs: 320,
            accepted: true,
            guardBreached: false,
          },
          {
            episodeId: "t3",
            independentHypotheses: 2,
            remainingBudgetRatio: 0.2,
            patternUsed: "director_bounded_workers",
            totalCost: 110,
            criticalPathMs: 220,
            accepted: false,
            guardBreached: true,
          },
        ],
        heldOutCases: HELD_OUT_SUITE,
        evalCostPerProposal: 10,
      },
      {
        episodeId: "imp-ep-3-tight-budget",
        initialRoutingConfig: {
          parallelThreshold: 2,
          minBudgetRatio: 0.05,
          maxConcurrentWorkers: 3,
        },
        devTraces: [
          {
            episodeId: "t4",
            independentHypotheses: 3,
            remainingBudgetRatio: 0.2,
            patternUsed: "director_bounded_workers",
            totalCost: 111,
            criticalPathMs: 120,
            accepted: false,
            guardBreached: true,
          },
        ],
        heldOutCases: HELD_OUT_SUITE,
        evalCostPerProposal: 10,
      },
    ];

    // 3. Noisy churn candidate (`opt-bad-churn`, 4 proposals/episode) -> wastes separate budget -> REJECTED!
    await meta.registerOptimizerPolicy({
      version: "opt-bad-churn",
      metaDepth: 1,
      parentVersion: "opt-1.0.0",
      config: {
        targetSurface: "routing_diagnosis_policy",
        minInefficiencySignals: 0,
        prioritizeBudgetSafety: false,
        proposedParallelThreshold: 1,
        maxProposalsPerEpisode: 4,
      },
      proposedBy: optimizerAgent.principalId,
      rationale: "High proposal count spammer",
      now: clock(),
    });
    const rejRes = await meta.evaluateAndGateOptimizer({
      evaluatorCaller: evaluator,
      candidateVersion: "opt-bad-churn",
      episodes,
      improvementBudgetCap: 80,
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(
      rejRes.ok && rejRes.value.experiment.verdict === "rejected" && !rejRes.value.promoted,
    ).toBe(true);
    expect(meta.getActivePointer()?.activeVersion).toBe("opt-1.0.0");

    // 4. Focused budget-aware optimizer (`opt-1.1.0`):
    await meta.registerOptimizerPolicy({
      version: "opt-1.1.0",
      metaDepth: 1,
      parentVersion: "opt-1.0.0",
      config: {
        targetSurface: "routing_diagnosis_policy",
        minInefficiencySignals: 1,
        prioritizeBudgetSafety: true,
        proposedParallelThreshold: 2,
        maxProposalsPerEpisode: 1,
      },
      proposedBy: optimizerAgent.principalId,
      rationale: "Require >=1 trace signal, prioritize budget safety, cap 1 proposal/episode",
      now: clock(),
    });

    // Optimizer CANNOT gate/promote itself!
    const selfGate = await meta.evaluateAndGateOptimizer({
      evaluatorCaller: optimizerAgent,
      candidateVersion: "opt-1.1.0",
      episodes,
      improvementBudgetCap: 80,
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(selfGate.ok).toBe(false);

    // 5. Insufficient episodes (1 < 3) -> INCONCLUSIVE, baseline retained!
    const inconc = await meta.evaluateAndGateOptimizer({
      evaluatorCaller: evaluator,
      candidateVersion: "opt-1.1.0",
      episodes: episodes.slice(0, 1),
      improvementBudgetCap: 80,
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(
      inconc.ok && inconc.value.experiment.verdict === "inconclusive" && !inconc.value.promoted,
    ).toBe(true);
    expect(meta.getActivePointer()?.activeVersion).toBe("opt-1.0.0");

    // 6. Full 3-episode independent evaluation -> QUALIFIED mechanically -> promotes atomically!
    const qual = await meta.evaluateAndGateOptimizer({
      evaluatorCaller: evaluator,
      candidateVersion: "opt-1.1.0",
      episodes,
      improvementBudgetCap: 80,
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(qual.ok).toBe(true);
    if (qual.ok) {
      expect(qual.value.experiment.verdict).toBe("qualified");
      expect(qual.value.experiment.candidateNetBenefit).toBeGreaterThan(
        qual.value.experiment.baselineNetBenefit,
      );
      expect(qual.value.experiment.improvementBudgetSpent).toBe(20); // 0 on clean ep1 + 10 on ep2 + 10 on ep3
      expect(qual.value.promoted).toBe(true);
      expect(qual.value.activePointer.activeVersion).toBe("opt-1.1.0");
    }

    // 7. Rollback restores opt-1.0.0 cleanly.
    const rb = await meta.rollbackOptimizer({
      caller: owner,
      reason: "Verify atomic meta-optimizer rollback",
      now: clock(),
    });
    expect(rb.ok && rb.value.activeVersion === "opt-1.0.0").toBe(true);

    store.close();
  });
});
