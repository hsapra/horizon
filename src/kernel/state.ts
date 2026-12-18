import type { ResourceUnit } from "../core/amounts.js";
import {
  type GoalId,
  type InvocationId,
  type OperationId,
  type UtcTimestamp,
  compareUtcTimestamps,
} from "../core/ids.js";
import { deriveHealthFromEvaluation } from "../core/transitions.js";
import type {
  AgentAdvisoryRecord,
  DerivedGoalHealth,
  EvaluationRecord,
  Grant,
  PolicyViolationKind,
  PolicyViolationRecord,
  ReservationRecord,
  UnresolvedObligations,
  WorkAvailability,
} from "../core/types.js";
import type { KernelState } from "./types.js";

export function contractKey(goalId: GoalId, contractVersion: number): string {
  return `${goalId}@v${contractVersion}`;
}

export function budgetKey(goalId: GoalId, unit: ResourceUnit): string {
  return `${goalId}:${unit}`;
}

export function operationKey(goalId: GoalId, operationId: OperationId): string {
  return `${goalId}:${operationId}`;
}

export function createEmptyKernelState(): KernelState {
  return {
    goals: new Map(),
    contracts: new Map(),
    grants: new Map(),
    invocations: new Map(),
    invocationsByOperationKey: new Map(),
    reservations: new Map(),
    budgetLedger: new Map(),
    evidences: new Map(),
    deliverables: new Map(),
    evaluations: new Map(),
    advisories: new Map(),
    policyViolations: new Map(),
  };
}

export function isGrantActive(grant: Grant, now?: UtcTimestamp): boolean {
  if (grant.revoked) return false;
  if (now !== undefined && grant.expiresAt !== undefined) {
    return compareUtcTimestamps(now, grant.expiresAt) < 0;
  }
  return true;
}

export function getUnresolvedPolicyViolations(
  state: Readonly<KernelState>,
  goalId: GoalId,
  kind?: PolicyViolationKind,
): readonly PolicyViolationRecord[] {
  const result: PolicyViolationRecord[] = [];
  for (const v of state.policyViolations.values()) {
    if (v.goalId === goalId && !v.resolved && (kind === undefined || v.kind === kind)) {
      result.push(v);
    }
  }
  return result;
}

/**
 * Pure projection separating a goal's accepted/terminal outcome from its
 * outstanding operational and accounting obligations.
 */
export function listUnresolvedObligations(
  state: Readonly<KernelState>,
  goalId: GoalId,
): UnresolvedObligations {
  const unresolvedInvocationIds: InvocationId[] = [];
  for (const inv of state.invocations.values()) {
    if (inv.goalId === goalId && (inv.state === "dispatching" || inv.state === "unknown")) {
      unresolvedInvocationIds.push(inv.invocationId);
    }
  }

  const heldUnknownReservations: ReservationRecord[] = [];
  for (const res of state.reservations.values()) {
    if (res.goalId === goalId && res.state === "held_unknown") {
      heldUnknownReservations.push(res);
    }
  }

  return {
    unresolvedInvocationIds,
    heldUnknownReservations,
    unresolvedPolicyViolations: getUnresolvedPolicyViolations(state, goalId),
  };
}

/**
 * Pure projection deriving goal-level WorkAvailability from operational truth
 * (never freely writable by an individual agent). See ADR-001.
 */
export function deriveGoalWorkAvailability(
  state: Readonly<KernelState>,
  goalId: GoalId,
  now?: UtcTimestamp,
): WorkAvailability {
  const goal = state.goals.get(goalId);
  if (!goal || (goal.lifecycleState !== "draft" && goal.lifecycleState !== "active")) {
    return "blocked";
  }

  let hasEligibleGrant = false;
  for (const grant of state.grants.values()) {
    if (grant.goalId !== goalId || !isGrantActive(grant, now)) continue;
    if (goal.lifecycleState === "draft" && !grant.allowedEffectClasses.includes("read_only")) {
      continue;
    }
    hasEligibleGrant = true;
    break;
  }

  let queuedCount = 0;
  let waitingCount = 0;
  for (const inv of state.invocations.values()) {
    if (inv.goalId !== goalId) continue;
    if (inv.state === "queued") queuedCount += 1;
    if (inv.state === "dispatching" || inv.state === "unknown") waitingCount += 1;
  }

  if (queuedCount > 0 && hasEligibleGrant) return "runnable";
  if (waitingCount > 0) return "waiting_for_event";
  if (
    !hasEligibleGrant ||
    getUnresolvedPolicyViolations(state, goalId, "budget_overrun").length > 0
  ) {
    return "blocked";
  }

  for (const entry of state.budgetLedger.values()) {
    if (
      entry.goalId === goalId &&
      entry.cap > 0 &&
      entry.reserved + entry.settled + entry.heldUnknown >= entry.cap
    ) {
      return "blocked";
    }
  }
  return "runnable";
}

/**
 * Pure projection deriving user-facing goal health from three independently
 * stored signal collections without overwriting underlying provenance:
 *   1. Unresolved deterministic policy violations (`guard_breached`)
 *   2. Latest independent evaluation (`on_track` | `at_risk`)
 *   3. Latest `at_risk` agent advisory (`at_risk`) when no decisive evaluation exists
 *   4. Otherwise `unknown` (`none`)
 */
export function deriveGoalHealth(state: Readonly<KernelState>, goalId: GoalId): DerivedGoalHealth {
  const activePolicyViolations = getUnresolvedPolicyViolations(state, goalId);

  let latestEvaluation: EvaluationRecord | undefined;
  for (const ev of state.evaluations.values()) {
    if (ev.goalId === goalId) latestEvaluation = ev;
  }

  let latestAdvisory: AgentAdvisoryRecord | undefined;
  let latestAtRiskAdvisory: AgentAdvisoryRecord | undefined;
  for (const adv of state.advisories.values()) {
    if (adv.goalId === goalId) {
      latestAdvisory = adv;
      if (adv.severity === "at_risk") latestAtRiskAdvisory = adv;
    }
  }

  const shared = {
    activePolicyViolations,
    ...(latestEvaluation ? { latestEvaluation } : {}),
    ...(latestAdvisory ? { latestAdvisory } : {}),
  };

  const latestViolation = activePolicyViolations[activePolicyViolations.length - 1];
  if (latestViolation) {
    return {
      status: "guard_breached",
      source: "deterministic_policy",
      reason: latestViolation.summary,
      ...shared,
    };
  }

  if (latestEvaluation) {
    const evalHealth = deriveHealthFromEvaluation(latestEvaluation);
    if (evalHealth === "on_track" || evalHealth === "at_risk") {
      return {
        status: evalHealth,
        source: "independent_evaluation",
        reason: latestEvaluation.summary,
        ...shared,
      };
    }
  }

  if (latestAtRiskAdvisory) {
    return {
      status: "at_risk",
      source: "agent_advisory",
      reason: latestAtRiskAdvisory.summary,
      ...shared,
    };
  }

  return { status: "unknown", source: "none", ...shared };
}
