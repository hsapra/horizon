import {
  type EvaluationId,
  type GoalId,
  type PolicyViolationId,
  type UtcTimestamp,
  compareUtcTimestamps,
  parseEvaluationId,
} from "../core/ids.js";
import type {
  CallerContext,
  DerivedGoalHealth,
  GoalLifecycleState,
  Result,
} from "../core/types.js";
import {
  contractKey,
  deriveGoalHealth,
  deriveGoalWorkAvailability,
  listUnresolvedObligations,
} from "../kernel/state.js";
import {
  type AcceptanceContractStore,
  type IndependentEvaluationReport,
  type IndependentObservation,
  evaluateAcceptanceContract,
} from "./acceptance.js";
import type { ActivationStore, WakeConditionRecord } from "./activation-store.js";
import { type BoundedActivationResult, runBoundedActivation } from "./agent-runner.js";
import type { TrustedDispatcher } from "./dispatcher.js";
import type { CapabilityGateway } from "./gateway.js";
import type { RuntimeModelProvider } from "./model-provider.js";
import type { OperationalStore } from "./store.js";
import type { TrustedExecutionContext } from "./types.js";

export type StoppingAction =
  | "continue"
  | "achieved_closed"
  | "escalate_at_risk"
  | "stop_infeasible";

export type ReconcileMeasurementResult = {
  readonly evaluationId: EvaluationId;
  readonly report: IndependentEvaluationReport;
  readonly goalState: GoalLifecycleState;
  readonly health: DerivedGoalHealth;
  readonly triggeredWakes: readonly WakeConditionRecord[];
  readonly stoppingAction: StoppingAction;
  readonly stoppingReason?: string;
};

/**
 * Evaluates independent observations against a goal's approved acceptance contract,
 * records the authoritative kernel `RecordEvaluation` command, triggers observation-driven
 * wake conditions for active goals, and evaluates bounded stopping / at-risk conditions.
 *
 * Domain-agnostic: never embeds domain-specific strategy into reconciliation.
 */
export async function recordMeasurementAndReconcile(params: {
  readonly store: OperationalStore;
  readonly activationStore: ActivationStore;
  readonly acceptanceStore: AcceptanceContractStore;
  readonly evaluatorCaller: CallerContext;
  readonly goalId: GoalId;
  readonly observations: readonly IndependentObservation[];
  readonly now: UtcTimestamp;
  readonly resolvesViolationIds?: readonly PolicyViolationId[];
  /** Optional owner caller enabling bounded auto-close as `failed` when stopping conditions trip. */
  readonly closeOnInfeasibleOwner?: CallerContext;
}): Promise<Result<ReconcileMeasurementResult>> {
  const {
    store,
    activationStore,
    acceptanceStore,
    evaluatorCaller,
    goalId,
    observations,
    now,
    resolvesViolationIds,
  } = params;

  if (
    evaluatorCaller.principalKind !== "evaluator" &&
    evaluatorCaller.principalKind !== "human_owner"
  ) {
    return {
      ok: false,
      error: {
        code: "UNAUTHORIZED_PRINCIPAL",
        message: `Principal kind "${evaluatorCaller.principalKind}" cannot record independent evaluations.`,
      },
    };
  }

  return store.runSerialized<Result<ReconcileMeasurementResult>>(() => {
    const state = store.getState();
    const goal = state.goals.get(goalId);
    if (!goal) {
      return { ok: false, error: { code: "NOT_FOUND", message: `Goal "${goalId}" not found.` } };
    }
    const contract = state.contracts.get(contractKey(goalId, goal.contractVersion));
    if (!contract) {
      return {
        ok: false,
        error: { code: "NOT_FOUND", message: `Goal contract missing for "${goalId}".` },
      };
    }
    const spec = acceptanceStore.getContract(contract.acceptanceRef);
    if (!spec) {
      return {
        ok: false,
        error: {
          code: "NOT_FOUND",
          message: `Approved acceptance contract "${contract.acceptanceRef}" not found.`,
        },
      };
    }

    const report = evaluateAcceptanceContract({
      spec,
      observations,
      knownEvidences: state.evidences,
      now,
    });

    const evalId = parseEvaluationId(`eval-rec-${store.nextSequence("reconciler_eval")}`);
    if (!evalId) {
      return {
        ok: false,
        error: { code: "INVALID_ID", message: "Failed to generate valid evaluationId." },
      };
    }

    const applied = store.applyCommand({
      kind: "RecordEvaluation",
      caller: evaluatorCaller,
      now,
      evaluationId: evalId,
      goalId,
      contractVersion: goal.contractVersion,
      verdict: report.verdict,
      freshness: report.freshness,
      guardBreached: report.guardBreached,
      evidenceIds: report.evidenceIds,
      ...(resolvesViolationIds ? { resolvesViolationIds } : {}),
      score: report.score,
      maxScore: report.maxScore,
      summary: report.summary,
      observedAt: report.observedAt,
    });
    if (!applied.ok) {
      return applied;
    }

    const afterState = store.getState();
    const updatedGoal = afterState.goals.get(goalId);
    const health = deriveGoalHealth(afterState, goalId);

    // Trigger observation-driven wake conditions when goal remains active.
    const triggeredWakes =
      updatedGoal?.lifecycleState === "active"
        ? activationStore.triggerDueWakeConditions({
            now,
            goalId,
            eventTopic: "evaluation.recorded",
          })
        : [];

    // Compute bounded stopping / at-risk status from approved contract & operational reality.
    let stoppingAction: StoppingAction = "continue";
    let stoppingReason: string | undefined;

    if (updatedGoal?.lifecycleState === "closed" && updatedGoal.outcome === "achieved") {
      stoppingAction = "achieved_closed";
      stoppingReason = "Finite goal achieved and closed under approved close_on_accept contract.";
    } else if (updatedGoal?.lifecycleState === "active") {
      // Count consecutive trailing rejected evaluations for this goal.
      const goalEvals = [...afterState.evaluations.values()].filter((e) => e.goalId === goalId);
      let consecutiveRejections = 0;
      for (let i = goalEvals.length - 1; i >= 0; i -= 1) {
        if (goalEvals[i]?.verdict === "rejected") {
          consecutiveRejections += 1;
        } else {
          break;
        }
      }
      const deadlinePassed =
        contract.deadlineAt !== undefined && compareUtcTimestamps(now, contract.deadlineAt) > 0;
      const maxRej = spec.maxConsecutiveRejections;
      const rejectionBoundHit = maxRej !== undefined && consecutiveRejections >= maxRej;

      if (deadlinePassed || rejectionBoundHit) {
        stoppingAction = "stop_infeasible";
        stoppingReason = deadlinePassed
          ? `Goal deadline ${contract.deadlineAt} passed without acceptance.`
          : `Reached bounded stopping limit (${consecutiveRejections}/${maxRej} consecutive rejected evaluations).`;

        if (params.closeOnInfeasibleOwner?.principalKind === "human_owner") {
          store.applyCommand({
            kind: "CloseGoal",
            caller: params.closeOnInfeasibleOwner,
            now,
            goalId,
            expectedVersion: updatedGoal.version,
            outcome: "failed",
            reason: stoppingReason,
          });
        }
      } else if (health.status === "at_risk" || health.status === "guard_breached") {
        stoppingAction = "escalate_at_risk";
        stoppingReason = health.reason ?? `Goal health is ${health.status}.`;
      }
    }

    const finalGoal = store.getState().goals.get(goalId);
    return {
      ok: true,
      value: {
        evaluationId: evalId,
        report,
        goalState: finalGoal?.lifecycleState ?? "active",
        health: deriveGoalHealth(store.getState(), goalId),
        triggeredWakes,
        stoppingAction,
        ...(stoppingReason ? { stoppingReason } : {}),
      },
    };
  });
}

export type TimerReconciliationSummary = {
  readonly triggeredWakes: readonly WakeConditionRecord[];
  readonly runnableGoalIds: readonly GoalId[];
  readonly expiredDeadlineGoalIds: readonly GoalId[];
  readonly atRiskGoalIds: readonly GoalId[];
};

/**
 * Timer-driven domain-agnostic reconciliation tick: triggers due wake conditions,
 * identifies runnable goals, flags expired deadlines and at-risk goals.
 */
export function runTimerReconciliationTick(params: {
  readonly store: OperationalStore;
  readonly activationStore: ActivationStore;
  readonly now: UtcTimestamp;
}): TimerReconciliationSummary {
  const { store, activationStore, now } = params;
  const triggeredWakes = activationStore.triggerDueWakeConditions({ now });
  const state = store.getState();

  const runnableGoalIds: GoalId[] = [];
  const expiredDeadlineGoalIds: GoalId[] = [];
  const atRiskGoalIds: GoalId[] = [];

  for (const goal of state.goals.values()) {
    if (goal.lifecycleState !== "active" && goal.lifecycleState !== "draft") continue;
    const contract = state.contracts.get(contractKey(goal.goalId, goal.contractVersion));
    if (contract?.deadlineAt && compareUtcTimestamps(now, contract.deadlineAt) > 0) {
      expiredDeadlineGoalIds.push(goal.goalId);
    }
    const health = deriveGoalHealth(state, goal.goalId);
    if (health.status === "at_risk" || health.status === "guard_breached") {
      atRiskGoalIds.push(goal.goalId);
    }
    const availability = deriveGoalWorkAvailability(state, goal.goalId, now);
    const obligations = listUnresolvedObligations(state, goal.goalId);
    if (availability === "runnable" && obligations.unresolvedPolicyViolations.length === 0) {
      runnableGoalIds.push(goal.goalId);
    }
  }

  return {
    triggeredWakes,
    runnableGoalIds,
    expiredDeadlineGoalIds,
    atRiskGoalIds,
  };
}

/**
 * Read-only clarification of an ambiguous `draft` goal.
 * Runs a bounded activation strictly under the kernel's `draft` read-only enforcement
 * (any mutating capability request is rejected by the kernel/gateway). Optionally promotes
 * the goal `draft -> active` ONLY when explicitly approved by an authorized `human_owner`.
 */
export async function clarifyDraftGoal(params: {
  readonly store: OperationalStore;
  readonly activationStore: ActivationStore;
  readonly gateway: CapabilityGateway;
  readonly dispatcher: TrustedDispatcher;
  readonly modelProvider: RuntimeModelProvider;
  readonly agentCtx: TrustedExecutionContext;
  readonly clock: () => UtcTimestamp;
  readonly maxTurns?: number;
  readonly promoteOnCompletionByOwner?: CallerContext;
}): Promise<{
  readonly activation: BoundedActivationResult;
  readonly promotedToActive: boolean;
}> {
  const goal = params.store.getState().goals.get(params.agentCtx.goalId);
  if (!goal || goal.lifecycleState !== "draft") {
    return {
      activation: {
        ok: false,
        code: "INVALID_TRANSITION",
        message: `Goal "${params.agentCtx.goalId}" must be in "draft" state for clarification.`,
      },
      promotedToActive: false,
    };
  }

  const activation = await runBoundedActivation({
    store: params.store,
    activationStore: params.activationStore,
    gateway: params.gateway,
    dispatcher: params.dispatcher,
    modelProvider: params.modelProvider,
    ctx: params.agentCtx,
    clock: params.clock,
    maxTurns: params.maxTurns ?? 4,
    policyVersion: "draft-clarification-v1",
  });

  let promotedToActive = false;
  if (
    activation.ok &&
    activation.activation.status === "completed" &&
    params.promoteOnCompletionByOwner?.principalKind === "human_owner"
  ) {
    const latestGoal = params.store.getState().goals.get(params.agentCtx.goalId);
    if (latestGoal && latestGoal.lifecycleState === "draft") {
      const res = params.store.applyCommand({
        kind: "TransitionGoal",
        caller: params.promoteOnCompletionByOwner,
        now: params.clock(),
        goalId: latestGoal.goalId,
        expectedVersion: latestGoal.version,
        toState: "active",
        reason: "Clarification complete; approved for active execution.",
      });
      promotedToActive = res.ok;
    }
  }

  return { activation, promotedToActive };
}
