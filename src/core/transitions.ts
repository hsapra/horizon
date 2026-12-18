import type {
  CallerContext,
  CapabilityEffectClass,
  EvaluationVerdict,
  GoalHealth,
  GoalLifecycleState,
  InvocationState,
  MeasurementFreshness,
  PrincipalKind,
  Rejection,
  Result,
} from "./types.js";

function fail(code: Rejection["code"], message: string): Result<never> {
  return { ok: false, error: { code, message } };
}

export const GOAL_TRANSITIONS: Readonly<Record<GoalLifecycleState, readonly GoalLifecycleState[]>> =
  {
    draft: ["active", "cancelling", "closed"],
    active: ["paused", "cancelling", "closed"],
    paused: ["active", "cancelling", "closed"],
    cancelling: ["closed"],
    closed: [],
  };

export const INVOCATION_TRANSITIONS: Readonly<Record<InvocationState, readonly InvocationState[]>> =
  {
    proposed: ["authorized", "denied"],
    authorized: ["queued", "cancelled"],
    denied: [],
    queued: ["dispatching", "cancelled"],
    dispatching: ["confirmed", "failed_known", "unknown"],
    confirmed: [],
    failed_known: [],
    unknown: ["reconciled"],
    reconciled: [],
    cancelled: [],
  };

export function isTerminalGoalState(state: GoalLifecycleState): boolean {
  return GOAL_TRANSITIONS[state].length === 0;
}

export function isTerminalInvocationState(state: InvocationState): boolean {
  return INVOCATION_TRANSITIONS[state].length === 0;
}

export function canTransitionGoal(from: GoalLifecycleState, to: GoalLifecycleState): boolean {
  return GOAL_TRANSITIONS[from].includes(to);
}

export function assertGoalTransition(
  from: GoalLifecycleState,
  to: GoalLifecycleState,
): Result<GoalLifecycleState> {
  if (!canTransitionGoal(from, to)) {
    return fail("INVALID_TRANSITION", `Illegal goal lifecycle transition: ${from} -> ${to}.`);
  }
  return { ok: true, value: to };
}

export function canTransitionInvocation(from: InvocationState, to: InvocationState): boolean {
  return INVOCATION_TRANSITIONS[from].includes(to);
}

export function assertInvocationTransition(
  from: InvocationState,
  to: InvocationState,
): Result<InvocationState> {
  if (!canTransitionInvocation(from, to)) {
    return fail("INVALID_TRANSITION", `Illegal invocation transition: ${from} -> ${to}.`);
  }
  return { ok: true, value: to };
}

export function authorizeCaller(
  caller: CallerContext,
  allowedKinds: readonly PrincipalKind[],
  operationLabel: string,
): Result<CallerContext> {
  if (!allowedKinds.includes(caller.principalKind)) {
    return fail(
      "UNAUTHORIZED_PRINCIPAL",
      `Principal kind "${caller.principalKind}" is not authorized for ${operationLabel}. Allowed: ${allowedKinds.join(", ")}.`,
    );
  }
  return { ok: true, value: caller };
}

/**
 * Enforces operational capability legality:
 * - `draft` permits ONLY `read_only` discovery (U01) before contract approval.
 * - `active` permits all authorized effect classes.
 * - `paused`, `cancelling`, and `closed` deny all new capability starts.
 */
export function isOperationAllowedInGoalState(
  goalState: GoalLifecycleState,
  effectClass: CapabilityEffectClass,
): Result<true> {
  if (goalState === "draft") {
    if (effectClass !== "read_only") {
      return fail(
        "DRAFT_MUTATION_DENIED",
        `Goal is in draft mode (read-only discovery only); "${effectClass}" capability is denied.`,
      );
    }
    return { ok: true, value: true };
  }
  if (goalState === "active") {
    return { ok: true, value: true };
  }
  return fail(
    "GOAL_NOT_EXECUTABLE",
    `Cannot authorize capability invocation while goal lifecycleState is "${goalState}".`,
  );
}

export type EvaluationSuccessCheckInput = {
  readonly verdict: EvaluationVerdict;
  readonly freshness: MeasurementFreshness;
  readonly guardBreached: boolean;
};

export function canGoalAchieveFromEvaluation(
  caller: CallerContext,
  evaluation: EvaluationSuccessCheckInput,
): Result<true> {
  const auth = authorizeCaller(
    caller,
    ["evaluator", "human_owner"],
    "goal achievement certification",
  );
  if (!auth.ok) return auth;
  if (evaluation.guardBreached) {
    return fail(
      "GUARD_BREACHED",
      "Cannot close goal as achieved when an independent guard constraint was breached.",
    );
  }
  if (evaluation.freshness !== "fresh") {
    return fail(
      "STALE_OR_UNMEASURED_EVALUATION",
      `Cannot close goal as achieved with measurement freshness "${evaluation.freshness}".`,
    );
  }
  if (evaluation.verdict !== "accepted") {
    return fail(
      "EVALUATION_NOT_ACCEPTED",
      `Cannot close goal as achieved with evaluation verdict "${evaluation.verdict}".`,
    );
  }
  return { ok: true, value: true };
}

/**
 * Maps an independent evaluation outcome onto a GoalHealth diagnosis without
 * conflating health with operational lifecycle state.
 */
export function deriveHealthFromEvaluation(evaluation: EvaluationSuccessCheckInput): GoalHealth {
  if (evaluation.guardBreached) return "guard_breached";
  if (evaluation.freshness === "unmeasured" || evaluation.verdict === "unmeasured")
    return "unknown";
  if (evaluation.freshness === "stale" || evaluation.verdict === "rejected") return "at_risk";
  if (evaluation.verdict === "accepted") return "on_track";
  return "unknown";
}
