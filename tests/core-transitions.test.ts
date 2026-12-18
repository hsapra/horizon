import { describe, expect, it } from "vitest";
import { parsePrincipalId } from "../src/core/ids.js";
import {
  GOAL_TRANSITIONS,
  INVOCATION_TRANSITIONS,
  assertGoalTransition,
  assertInvocationTransition,
  authorizeCaller,
  canGoalSucceedFromEvaluation,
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
  type GoalLifecycleState,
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

describe("Core closed transition matrices (Session 3)", () => {
  it("exhaustively validates all 121 (from, to) GoalLifecycleState transition pairs (I07)", () => {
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

    expect(checkedPairs).toBe(121);

    // Terminal goal states must have zero outgoing transitions.
    const terminals: readonly GoalLifecycleState[] = ["succeeded", "failed", "cancelled"];
    for (const terminal of terminals) {
      expect(isTerminalGoalState(terminal)).toBe(true);
      for (const target of GOAL_LIFECYCLE_STATES) {
        expect(canTransitionGoal(terminal, target)).toBe(false);
      }
    }

    // Cannot skip straight from draft or clarifying to succeeded.
    expect(canTransitionGoal("draft", "succeeded")).toBe(false);
    expect(canTransitionGoal("clarifying", "succeeded")).toBe(false);
    expect(canTransitionGoal("awaiting_approval", "succeeded")).toBe(false);
    expect(canTransitionGoal("ready", "succeeded")).toBe(false);
  });

  it("exhaustively validates all 100 (from, to) InvocationState transition pairs and blocks unknown retry (I05, I07)", () => {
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

    // Unknown outcomes can ONLY move to reconciled — never blindly retried.
    expect(INVOCATION_TRANSITIONS.unknown).toEqual(["reconciled"]);
    expect(canTransitionInvocation("unknown", "dispatching")).toBe(false);
    expect(canTransitionInvocation("unknown", "queued")).toBe(false);
    expect(canTransitionInvocation("unknown", "confirmed")).toBe(false);

    // Cannot bypass authorization straight to dispatching or confirmed.
    expect(canTransitionInvocation("proposed", "dispatching")).toBe(false);
    expect(canTransitionInvocation("proposed", "confirmed")).toBe(false);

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

  it("enforces read-only clarification profile and blocks non-executable goal states (U01, I01)", () => {
    for (const goalState of GOAL_LIFECYCLE_STATES) {
      for (const effectClass of CAPABILITY_EFFECT_CLASSES) {
        const result = isOperationAllowedInGoalState(goalState, effectClass);
        if (goalState === "running") {
          expect(result).toEqual({ ok: true, value: true });
        } else if (goalState === "clarifying" && effectClass === "read_only") {
          expect(result).toEqual({ ok: true, value: true });
        } else if (goalState === "clarifying") {
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.error.code).toBe("CLARIFYING_MUTATION_DENIED");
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

  it("exhaustively enforces the evaluation-to-success gate across all 120 combinations (I06, U02, U10)", () => {
    let checked = 0;
    let passedCount = 0;

    for (const kind of PRINCIPAL_KINDS) {
      const caller = makeCaller(kind);
      for (const verdict of EVALUATION_VERDICTS) {
        for (const freshness of MEASUREMENT_FRESHNESS_STATES) {
          for (const guardBreached of [false, true] as const) {
            checked += 1;
            const res = canGoalSucceedFromEvaluation(caller, {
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
    // Exactly 2 legal combinations: evaluator and human_owner with (accepted, fresh, !guardBreached)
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
