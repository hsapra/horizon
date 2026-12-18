import type {
  CallerContext,
  CapabilityEffectClass,
  EvaluationVerdict,
  GoalHealth,
  GoalLifecycleState,
  InvocationState,
  MeasurementFreshness,
  PrincipalKind,
  Result,
} from "./types.js";

export const GOAL_TRANSITIONS: Readonly<Record<GoalLifecycleState, readonly GoalLifecycleState[]>> =
  {
    draft: ["clarifying", "awaiting_approval", "ready", "cancelled"],
    clarifying: ["awaiting_approval", "ready", "cancelled"],
    awaiting_approval: ["ready", "clarifying", "cancelled"],
    ready: ["running", "paused", "cancelling", "cancelled"],
    running: ["waiting", "paused", "succeeded", "failed", "cancelling"],
    waiting: ["running", "paused", "cancelling", "failed"],
    paused: ["running", "cancelling", "cancelled"],
    cancelling: ["cancelled"],
    succeeded: [],
    failed: [],
    cancelled: [],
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
    return {
      ok: false,
      error: {
        code: "INVALID_TRANSITION",
        message: `Illegal goal lifecycle transition: ${from} -> ${to}.`,
      },
    };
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
    return {
      ok: false,
      error: {
        code: "INVALID_TRANSITION",
        message: `Illegal invocation transition: ${from} -> ${to}.`,
      },
    };
  }
  return { ok: true, value: to };
}

export function authorizeCaller(
  caller: CallerContext,
  allowedKinds: readonly PrincipalKind[],
  operationLabel: string,
): Result<CallerContext> {
  if (!allowedKinds.includes(caller.principalKind)) {
    return {
      ok: false,
      error: {
        code: "UNAUTHORIZED_PRINCIPAL",
        message: `Principal kind "${caller.principalKind}" is not authorized for ${operationLabel}. Allowed: ${allowedKinds.join(", ")}.`,
      },
    };
  }
  return { ok: true, value: caller };
}

export function isOperationAllowedInGoalState(
  goalState: GoalLifecycleState,
  effectClass: CapabilityEffectClass,
): Result<true> {
  if (goalState === "clarifying") {
    if (effectClass !== "read_only") {
      return {
        ok: false,
        error: {
          code: "CLARIFYING_MUTATION_DENIED",
          message: `Goal is in clarifying mode (read-only discovery); "${effectClass}" capability is denied.`,
        },
      };
    }
    return { ok: true, value: true };
  }

  if (goalState === "running") {
    return { ok: true, value: true };
  }

  return {
    ok: false,
    error: {
      code: "GOAL_NOT_EXECUTABLE",
      message: `Cannot authorize capability invocation while goal lifecycleState is "${goalState}".`,
    },
  };
}

export type EvaluationSuccessCheckInput = {
  readonly verdict: EvaluationVerdict;
  readonly freshness: MeasurementFreshness;
  readonly guardBreached: boolean;
};

export function canGoalSucceedFromEvaluation(
  caller: CallerContext,
  evaluation: EvaluationSuccessCheckInput,
): Result<true> {
  const auth = authorizeCaller(caller, ["evaluator", "human_owner"], "goal success certification");
  if (!auth.ok) {
    return auth;
  }

  if (evaluation.guardBreached) {
    return {
      ok: false,
      error: {
        code: "GUARD_BREACHED",
        message: "Cannot mark goal succeeded when an independent guard constraint was breached.",
      },
    };
  }

  if (evaluation.freshness !== "fresh") {
    return {
      ok: false,
      error: {
        code: "STALE_OR_UNMEASURED_EVALUATION",
        message: `Cannot mark goal succeeded with measurement freshness "${evaluation.freshness}".`,
      },
    };
  }

  if (evaluation.verdict !== "accepted") {
    return {
      ok: false,
      error: {
        code: "EVALUATION_NOT_ACCEPTED",
        message: `Cannot mark goal succeeded with evaluation verdict "${evaluation.verdict}".`,
      },
    };
  }

  return { ok: true, value: true };
}

/**
 * Maps an independent evaluation outcome onto a GoalHealth diagnosis without
 * conflating health with lifecycle state.
 */
export function deriveHealthFromEvaluation(evaluation: EvaluationSuccessCheckInput): GoalHealth {
  if (evaluation.guardBreached) {
    return "guard_breached";
  }
  if (evaluation.freshness === "unmeasured" || evaluation.verdict === "unmeasured") {
    return "unknown";
  }
  if (evaluation.freshness === "stale" || evaluation.verdict === "rejected") {
    return "at_risk";
  }
  if (evaluation.verdict === "accepted") {
    return "on_track";
  }
  return "unknown";
}
