import { describe, expect, it } from "vitest";
import {
  MICRO_USD_PER_USD,
  addAmounts,
  createResourceAmount,
  formatMicroUsd,
  subtractAmounts,
} from "../src/core/amounts.js";
import { parseGoalId, parseUtcTimestamp } from "../src/core/ids.js";
import {
  RESERVED_AUTHORITY_FIELDS,
  validateAdvisoryInput,
  validateCreateGoalInput,
  validateEvaluationInput,
  validateInvocationRequestInput,
} from "../src/core/validators.js";

describe("Core resource amounts and boundary validators", () => {
  it("accepts valid safe integer amounts and rejects NaN, negatives, floats, overflow, and bad units (I03)", () => {
    const okMicro = createResourceAmount("micro_usd", 6_769);
    expect(okMicro).toEqual({ ok: true, value: { unit: "micro_usd", value: 6_769 } });
    expect(formatMicroUsd(6_769)).toBe("$0.006769");
    expect(formatMicroUsd(5 * MICRO_USD_PER_USD)).toBe("$5.000000");

    const invalidValues: readonly unknown[] = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      -0.01,
      0.5,
      1.25,
      Number.MAX_SAFE_INTEGER + 1,
      "100",
      null,
      undefined,
    ];
    for (const bad of invalidValues) {
      const res = createResourceAmount("micro_usd", bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe("INVALID_AMOUNT");
      }
    }

    const badUnit = createResourceAmount("usd_dollars", 10);
    expect(badUnit.ok).toBe(false);
    if (!badUnit.ok) {
      expect(badUnit.error.code).toBe("INVALID_UNIT");
    }

    const overflow = addAmounts(
      { unit: "micro_usd", value: Number.MAX_SAFE_INTEGER },
      { unit: "micro_usd", value: 1 },
    );
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) expect(overflow.error.code).toBe("AMOUNT_OVERFLOW");

    const mismatch = addAmounts({ unit: "micro_usd", value: 10 }, { unit: "tokens", value: 10 });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("UNIT_MISMATCH");

    const exceeded = subtractAmounts(
      { unit: "tool_calls", value: 3 },
      { unit: "tool_calls", value: 4 },
    );
    expect(exceeded.ok).toBe(false);
    if (!exceeded.ok) expect(exceeded.error.code).toBe("BUDGET_EXCEEDED");
  });

  it("validates IDs and UTC timestamps strictly", () => {
    expect(parseGoalId("goal-repo-probe-01")).toBe("goal-repo-probe-01");
    expect(parseGoalId("")).toBeNull();
    expect(parseGoalId("../escape")).toBeNull();
    expect(parseGoalId("has spaces")).toBeNull();

    expect(parseUtcTimestamp("2026-12-18T05:45:02.123Z")).toBe("2026-12-18T05:45:02.123Z");
    expect(parseUtcTimestamp("2026-12-18T05:45:02Z")).toBe("2026-12-18T05:45:02Z");
    expect(parseUtcTimestamp("2026-12-18 05:45:02")).toBeNull();
    expect(parseUtcTimestamp("2026-02-30T00:00:00Z")).toBeNull();
    expect(parseUtcTimestamp("not-a-timestamp")).toBeNull();
  });

  it("rejects any untrusted payload attempting to spoof evaluator or owner authority (I01, I06)", () => {
    const validGoal = {
      goalId: "goal-1",
      objective: "Investigate cache-retry-stale failure",
      workspaceScope: "repo-probe/cache-retry-stale",
      acceptanceRef: "repo-probe-grader/0.1.0",
      completionPolicy: "close_on_accept",
      budgets: [
        { unit: "micro_usd", value: 5_000_000 },
        { unit: "tool_calls", value: 12 },
      ],
      startAsDraft: false,
      deadlineAt: "2026-12-18T06:00:00Z",
    };
    expect(validateCreateGoalInput(validGoal).ok).toBe(true);

    const validInvocation = {
      goalId: "goal-1",
      grantId: "grant-1",
      operationId: "op-run-tests-1",
      capabilityName: "run_tests",
      capabilityVersion: "0.1.0",
      effectClass: "read_only",
      estimatedCost: { unit: "tool_calls", value: 1 },
    };
    expect(validateInvocationRequestInput(validInvocation).ok).toBe(true);

    const validEvaluation = {
      evaluationId: "eval-1",
      goalId: "goal-1",
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: ["ev-1"],
      summary: "Verified minimal fix on visible and hidden tests.",
      observedAt: "2026-12-18T05:50:00Z",
      score: 100,
      maxScore: 100,
    };
    expect(validateEvaluationInput(validEvaluation).ok).toBe(true);

    const validAdvisory = {
      advisoryId: "adv-1",
      goalId: "goal-1",
      severity: "at_risk",
      summary: "Budget burn suggests goal may need extra turns.",
      evidenceIds: ["ev-1"],
    };
    expect(validateAdvisoryInput(validAdvisory).ok).toBe(true);

    for (const field of RESERVED_AUTHORITY_FIELDS) {
      const spoofedGoal = validateCreateGoalInput({ ...validGoal, [field]: "human_owner" });
      expect(spoofedGoal.ok).toBe(false);
      if (!spoofedGoal.ok) expect(spoofedGoal.error.code).toBe("SPOOFED_AUTHORITY_FIELD");

      const spoofedInv = validateInvocationRequestInput({ ...validInvocation, [field]: true });
      expect(spoofedInv.ok).toBe(false);
      if (!spoofedInv.ok) expect(spoofedInv.error.code).toBe("SPOOFED_AUTHORITY_FIELD");

      const spoofedEval = validateEvaluationInput({ ...validEvaluation, [field]: "evaluator" });
      expect(spoofedEval.ok).toBe(false);
      if (!spoofedEval.ok) expect(spoofedEval.error.code).toBe("SPOOFED_AUTHORITY_FIELD");

      const spoofedAdv = validateAdvisoryInput({ ...validAdvisory, [field]: "human_owner" });
      expect(spoofedAdv.ok).toBe(false);
      if (!spoofedAdv.ok) expect(spoofedAdv.error.code).toBe("SPOOFED_AUTHORITY_FIELD");
    }
  });

  it("rejects duplicate budget units, invalid completion policies, invalid advisory severities, and bad scores", () => {
    const dupBudgets = validateCreateGoalInput({
      goalId: "goal-dup",
      objective: "Investigate test failure",
      workspaceScope: "repo-probe/seed-1",
      acceptanceRef: "repo-probe-grader/0.1.0",
      budgets: [
        { unit: "micro_usd", value: 1_000_000 },
        { unit: "micro_usd", value: 2_000_000 },
      ],
    });
    expect(dupBudgets.ok).toBe(false);

    const badPolicy = validateCreateGoalInput({
      goalId: "goal-policy",
      objective: "Bad policy",
      workspaceScope: "repo-probe/seed-1",
      acceptanceRef: "repo-probe-grader/0.1.0",
      completionPolicy: "auto_magic",
      budgets: [{ unit: "tool_calls", value: 5 }],
    });
    expect(badPolicy.ok).toBe(false);

    // Agent advisories cannot claim `on_track` or `achieved`.
    const badAdvisorySeverity = validateAdvisoryInput({
      advisoryId: "adv-bad",
      goalId: "goal-1",
      severity: "on_track",
      summary: "KPI improved 25%!",
      evidenceIds: [],
    });
    expect(badAdvisorySeverity.ok).toBe(false);

    const badScore = validateEvaluationInput({
      evaluationId: "eval-bad",
      goalId: "goal-1",
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: ["ev-1"],
      summary: "Impossible score",
      observedAt: "2026-12-18T05:50:00Z",
      score: 120,
      maxScore: 100,
    });
    expect(badScore.ok).toBe(false);
    if (!badScore.ok) expect(badScore.error.code).toBe("INVALID_AMOUNT");
  });
});
