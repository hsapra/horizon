import { describe, expect, it } from "vitest";
import { createInitialWorkbenchState } from "./fixtures.js";
import {
  type HarnessPatch,
  type ReplayVerdict,
  evaluatePromotionGate,
  livePromotionPolicy,
  recordReplayVerdict,
} from "./replay.js";

const SKILL_PATCH: HarnessPatch = {
  id: "meta-2",
  targetKind: "skill",
  targetPath: "skills/account-intervention-planner.md",
  summary: "Do not offer discount before a budget objection",
  version: "v1.9.1",
};

function makeVerdict(overrides: Partial<ReplayVerdict> = {}): ReplayVerdict {
  return {
    proposalId: "meta-2",
    configVersion: "v1.9.1",
    runsPerCase: 3,
    cases: [
      {
        caseId: "target_premature_discount",
        role: "target",
        runsTotal: 3,
        runsPassed: 3,
        controlRunsTotal: 3,
        controlRunsPassed: 0,
        inferredFieldRatio: 0.1,
        counterMetricMax: 0.01,
        sampleSessionIds: ["rep_t_0", "rep_t_1", "rep_t_2"],
      },
      {
        caseId: "guard_sso_nudge",
        role: "guard",
        runsTotal: 3,
        runsPassed: 2,
        controlRunsTotal: 3,
        controlRunsPassed: 2, // Same noise hit control -> not a regression!
        inferredFieldRatio: 0.15,
        counterMetricMax: 0.01,
        sampleSessionIds: ["rep_g_0", "rep_g_1", "rep_g_2"],
      },
    ],
    targetPassRate: 1,
    guardPassRate: 2 / 3,
    controlGuardPassRate: 2 / 3,
    avgPrimaryScore: 0.9,
    controlAvgPrimaryScore: 0.55,
    avgCostUsd: 0.04,
    controlAvgCostUsd: 0.04,
    maxCounterMetric: 0.01,
    inferredFieldRatio: 0.12,
    holdout: {
      sessionsTested: 12,
      fieldAccuracy: 0.91,
      eventTimingAccuracy: 0.88,
      measuredAtMs: 1_750_000_000_000,
    },
    ...overrides,
  };
}

describe("@horizon/core control-arm promotion gate & verdict transition", () => {
  it("requires a paired improvement and a separate guard before a write expansion can ask for approval", () => {
    const expansion = { ...SKILL_PATCH, expandsWritePermissions: true };
    const verdict = makeVerdict();
    const [target, guard] = verdict.cases;
    if (!target || !guard) throw new Error("Missing paired cases");
    const gate = (cases: ReplayVerdict["cases"]) =>
      evaluatePromotionGate(expansion, { ...verdict, cases }, livePromotionPolicy).outcome;
    expect(gate([target, guard])).toBe("route_to_inbox");
    expect(gate([target])).toBe("revise");
    expect(gate([target, { ...guard, caseId: target.caseId }])).toBe("revise");
    expect(gate([target, { ...guard, controlRunsPassed: 0, runsPassed: 0 }])).toBe("revise");
    expect(gate([target, { ...guard, counterMetricMax: 0.6 }])).toBe("revise");
    const { holdout, ...unvalidated } = verdict;
    expect(holdout).toBeDefined();
    for (const invalid of [unvalidated, { ...verdict, runsPerCase: 5 }]) {
      expect(evaluatePromotionGate(expansion, invalid, livePromotionPolicy).outcome).toBe("revise");
    }
    expect(gate([{ ...target, controlRunsTotal: 0 }, guard])).toBe("revise");
    expect(gate([{ ...target, runsPassed: 0 }, guard])).toBe("revise");
    expect(gate([target, { ...guard, runsPassed: 1 }])).toBe("revise");
  });

  it("promotes when target is fixed and guard noise hits control and candidate equally", () => {
    const decision = evaluatePromotionGate(
      SKILL_PATCH,
      makeVerdict(),
      { maxAllowedCounterMetric: 0.05, minHoldoutAccuracy: 0.8 },
      1_750_000_000_000,
    );
    expect(decision.outcome).toBe("promote");
  });

  it("rejects (revise) when a guard case holds on control but regresses on candidate", () => {
    const base = makeVerdict();
    const regressed = makeVerdict({
      cases: [
        base.cases[0] as NonNullable<(typeof base.cases)[0]>,
        {
          ...(base.cases[1] as NonNullable<(typeof base.cases)[1]>),
          runsPassed: 1,
          controlRunsPassed: 3, // Control passed 3/3, candidate dropped to 1/3 -> real regression!
        },
      ],
      guardPassRate: 1 / 3,
      controlGuardPassRate: 1,
    });
    const decision = evaluatePromotionGate(SKILL_PATCH, regressed, {
      maxAllowedCounterMetric: 0.05,
    });
    expect(decision.outcome).toBe("revise");
    expect(decision.reason).toContain("Guard regression");
  });

  it("routes only policy/budget/connector patches to Inbox and holds low-holdout scripts silently as revise", () => {
    const policyDecision = evaluatePromotionGate(
      { ...SKILL_PATCH, targetKind: "hard_policy" },
      makeVerdict(),
      { maxAllowedCounterMetric: 0.05 },
      1_750_000_000_000,
    );
    expect(policyDecision.outcome).toBe("route_to_inbox");

    const lowHoldout = evaluatePromotionGate(
      SKILL_PATCH,
      makeVerdict({
        holdout: {
          sessionsTested: 10,
          fieldAccuracy: 0.55,
          eventTimingAccuracy: 0.6,
          measuredAtMs: 1_750_000_000_000,
        },
      }),
      { maxAllowedCounterMetric: 0.05, minHoldoutAccuracy: 0.8 },
      1_750_000_000_000,
    );
    expect(lowHoldout.outcome).toBe("revise");

    const next = recordReplayVerdict(createInitialWorkbenchState(), policyDecision);
    const updated = next.metaProposals.find((p) => p.id === "meta-2");
    expect(updated?.replayVerdict?.runsPerCase).toBe(3);
    expect(next.busEvents[0]?.topic).toBe("meta.gate.evaluated");
    expect(next.inbox[0]?.proposalId).toBe("meta-2");
  });

  it("promotes cassette-grounded patches (inferredFieldRatio === 0) even when LLM holdout accuracy on shell stdout is low", () => {
    const decision = evaluatePromotionGate(
      { ...SKILL_PATCH, targetKind: "agent", targetPath: "agents/lead.md" },
      makeVerdict({
        inferredFieldRatio: 0,
        holdout: {
          sessionsTested: 10,
          fieldAccuracy: 0.1,
          eventTimingAccuracy: 1,
          measuredAtMs: 1_750_000_000_000,
        },
      }),
      { maxAllowedCounterMetric: 0.05, minHoldoutAccuracy: 0.7 },
      1_750_000_000_000,
    );
    expect(decision.outcome).toBe("promote");
  });
});
