import { describe, expect, it } from "vitest";
import { parsePrincipalId } from "../src/core/ids.js";
import {
  GOAL_TRANSITIONS,
  INVOCATION_TRANSITIONS,
  assertGoalTransition,
  assertInvocationTransition,
  authorizeCaller,
  canGoalAchieveFromEvaluation,
  canTransitionGoal,
  canTransitionInvocation,
  deriveHealthFromEvaluation,
  isOperationAllowedInGoalState,
  isTerminalGoalState,
  isTerminalInvocationState,
} from "../src/core/transitions.js";
import {
  CAPABILITY_EFFECT_CLASSES,
  type CallerContext,
  EVALUATION_VERDICTS,
  GOAL_LIFECYCLE_STATES,
  INVOCATION_STATES,
  type InvocationState,
  MEASUREMENT_FRESHNESS_STATES,
  PRINCIPAL_KINDS,
  type PrincipalKind,
} from "../src/core/types.js";

function makeCaller(kind: PrincipalKind): CallerContext {
  const id = parsePrincipalId(`principal-${kind}`);
  if (!id) {
    throw new Error("Unexpected invalid test principal ID");
  }
  return { principalId: id, principalKind: kind };
}

describe("Core closed transition matrices (narrow-waist operational model)", () => {
  it("exhaustively validates all 25 (from, to) GoalLifecycleState pairs (I07, ADR-001)", () => {
    const expectedAllowed = new Set<string>();
    for (const from of GOAL_LIFECYCLE_STATES) {
      for (const to of GOAL_TRANSITIONS[from]) {
        expectedAllowed.add(`${from}->${to}`);
      }
    }

    let checkedPairs = 0;
    for (const from of GOAL_LIFECYCLE_STATES) {
      for (const to of GOAL_LIFECYCLE_STATES) {
        checkedPairs += 1;
        const shouldAllow = expectedAllowed.has(`${from}->${to}`);
        expect(canTransitionGoal(from, to)).toBe(shouldAllow);

        const result = assertGoalTransition(from, to);
        if (shouldAllow) {
          expect(result).toEqual({ ok: true, value: to });
        } else {
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe("INVALID_TRANSITION");
          }
        }
      }
    }

    expect(GOAL_LIFECYCLE_STATES).toEqual(["draft", "active", "paused", "cancelling", "closed"]);
    expect(checkedPairs).toBe(25);

    // Closed is strictly terminal; cancelling can only drain to closed.
    expect(isTerminalGoalState("closed")).toBe(true);
    for (const target of GOAL_LIFECYCLE_STATES) {
      expect(canTransitionGoal("closed", target)).toBe(false);
    }
    expect(GOAL_TRANSITIONS.cancelling).toEqual(["closed"]);
  });

  it("exhaustively validates all 100 (from, to) InvocationState pairs and blocks unknown retry (I05, I07)", () => {
    const expectedAllowed = new Set<string>();
    for (const from of INVOCATION_STATES) {
      for (const to of INVOCATION_TRANSITIONS[from]) {
        expectedAllowed.add(`${from}->${to}`);
      }
    }

    let checkedPairs = 0;
    for (const from of INVOCATION_STATES) {
      for (const to of INVOCATION_STATES) {
        checkedPairs += 1;
        const shouldAllow = expectedAllowed.has(`${from}->${to}`);
        expect(canTransitionInvocation(from, to)).toBe(shouldAllow);

        const result = assertInvocationTransition(from, to);
        if (shouldAllow) {
          expect(result).toEqual({ ok: true, value: to });
        } else {
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe("INVALID_TRANSITION");
          }
        }
      }
    }

    expect(checkedPairs).toBe(100);
    expect(INVOCATION_TRANSITIONS.unknown).toEqual(["reconciled"]);
    expect(canTransitionInvocation("unknown", "dispatching")).toBe(false);
    expect(canTransitionInvocation("proposed", "dispatching")).toBe(false);

    const terminals: readonly InvocationState[] = [
      "denied",
      "cancelled",
      "confirmed",
      "failed_known",
      "reconciled",
    ];
    for (const terminal of terminals) {
      expect(isTerminalInvocationState(terminal)).toBe(true);
    }
  });

  it("enforces read-only draft discovery and denies execution on paused/cancelling/closed goals (U01, I01)", () => {
    for (const goalState of GOAL_LIFECYCLE_STATES) {
      for (const effectClass of CAPABILITY_EFFECT_CLASSES) {
        const result = isOperationAllowedInGoalState(goalState, effectClass);
        if (goalState === "active") {
          expect(result).toEqual({ ok: true, value: true });
        } else if (goalState === "draft" && effectClass === "read_only") {
          expect(result).toEqual({ ok: true, value: true });
        } else if (goalState === "draft") {
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe("DRAFT_MUTATION_DENIED");
          }
        } else {
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe("GOAL_NOT_EXECUTABLE");
          }
        }
      }
    }
  });

  it("exhaustively enforces the evaluation achievement gate across all 120 combinations (I06, U02, U10)", () => {
    let checked = 0;
    let passedCount = 0;

    for (const kind of PRINCIPAL_KINDS) {
      const caller = makeCaller(kind);
      for (const verdict of EVALUATION_VERDICTS) {
        for (const freshness of MEASUREMENT_FRESHNESS_STATES) {
          for (const guardBreached of [false, true] as const) {
            checked += 1;
            const res = canGoalAchieveFromEvaluation(caller, {
              verdict,
              freshness,
              guardBreached,
            });

            const shouldPass =
              (kind === "evaluator" || kind === "human_owner") &&
              verdict === "accepted" &&
              freshness === "fresh" &&
              !guardBreached;

            expect(res.ok).toBe(shouldPass);
            if (shouldPass) {
              passedCount += 1;
            } else if (!res.ok) {
              if (kind !== "evaluator" && kind !== "human_owner") {
                expect(res.error.code).toBe("UNAUTHORIZED_PRINCIPAL");
              } else if (guardBreached) {
                expect(res.error.code).toBe("GUARD_BREACHED");
              } else if (freshness !== "fresh") {
                expect(res.error.code).toBe("STALE_OR_UNMEASURED_EVALUATION");
              } else {
                expect(res.error.code).toBe("EVALUATION_NOT_ACCEPTED");
              }
            }
          }
        }
      }
    }

    expect(checked).toBe(120);
    expect(passedCount).toBe(2);
  });

  it("maps unmeasured, stale, rejected, and guard-breached evaluations to honest health statuses", () => {
    expect(
      deriveHealthFromEvaluation({
        verdict: "accepted",
        freshness: "fresh",
        guardBreached: true,
      }),
    ).toBe("guard_breached");
    expect(
      deriveHealthFromEvaluation({
        verdict: "unmeasured",
        freshness: "unmeasured",
        guardBreached: false,
      }),
    ).toBe("unknown");
    expect(
      deriveHealthFromEvaluation({
        verdict: "accepted",
        freshness: "stale",
        guardBreached: false,
      }),
    ).toBe("at_risk");
    expect(
      deriveHealthFromEvaluation({
        verdict: "rejected",
        freshness: "fresh",
        guardBreached: false,
      }),
    ).toBe("at_risk");
    expect(
      deriveHealthFromEvaluation({
        verdict: "accepted",
        freshness: "fresh",
        guardBreached: false,
      }),
    ).toBe("on_track");
  });

  it("enforces trusted caller authorization strictly by PrincipalKind (I01)", () => {
    const worker = makeCaller("agent_worker");
    const owner = makeCaller("human_owner");

    const denied = authorizeCaller(worker, ["human_owner"], "contract approval");
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.error.code).toBe("UNAUTHORIZED_PRINCIPAL");
    }

    const allowed = authorizeCaller(owner, ["human_owner"], "contract approval");
    expect(allowed).toEqual({ ok: true, value: owner });
  });
});
