import { type ResourceAmount, createResourceAmount, sumSafeUnits } from "../core/amounts.js";
import {
  type EvidenceId,
  type GoalId,
  type InvocationId,
  type PolicyViolationId,
  type ReservationId,
  type UtcTimestamp,
  compareUtcTimestamps,
  isValidId,
  isValidUtcTimestamp,
} from "../core/ids.js";
import {
  assertGoalTransition,
  assertInvocationTransition,
  authorizeCaller,
  canGoalAchieveFromEvaluation,
  isOperationAllowedInGoalState,
  isTerminalGoalState,
} from "../core/transitions.js";
import {
  type AgentAdvisoryRecord,
  CAPABILITY_EFFECT_CLASSES,
  type DeliverableRecord,
  type EvaluationRecord,
  type EvidenceRecord,
  type GoalContract,
  type GoalOutcome,
  type GoalRecord,
  type Grant,
  type InvocationRecord,
  type PolicyViolationKind,
  type PolicyViolationRecord,
  type Rejection,
  type ReservationRecord,
  type Result,
} from "../core/types.js";
import {
  validateAdvisoryInput,
  validateCreateGoalInput,
  validateEvaluationInput,
  validateInvocationRequestInput,
  validateNoSpoofedAuthorityFields,
} from "../core/validators.js";
import {
  budgetKey,
  contractKey,
  getUnresolvedPolicyViolations,
  isGrantActive,
  listUnresolvedObligations,
  operationKey,
} from "./state.js";
import type {
  BudgetEntry,
  EffectIntent,
  KernelCommand,
  KernelEvent,
  KernelState,
  KernelTransition,
} from "./types.js";

const EVIDENCE_SOURCE_KINDS: readonly EvidenceRecord["sourceKind"][] = [
  "tool_receipt",
  "test_run",
  "grader_check",
  "observation",
];

function fail(code: Rejection["code"], message: string): Result<never> {
  return { ok: false, error: { code, message } };
}

function ok(
  state: Readonly<KernelState>,
  patch: Partial<KernelState>,
  events: readonly KernelEvent[],
  intents: readonly EffectIntent[] = [],
): Result<KernelTransition> {
  return { ok: true, value: { nextState: { ...state, ...patch }, events, intents } };
}

function withEntry<K, V>(map: ReadonlyMap<K, V>, key: K, value: V): Map<K, V> {
  const copy = new Map(map);
  copy.set(key, value);
  return copy;
}

function recordPolicyViolation(
  violations: ReadonlyMap<PolicyViolationId, PolicyViolationRecord>,
  events: KernelEvent[],
  params: {
    readonly prefix: "overrun" | "guard";
    readonly goalId: GoalId;
    readonly kind: PolicyViolationKind;
    readonly sourceRefId: string;
    readonly summary: string;
    readonly now: UtcTimestamp;
  },
): {
  readonly violationId: PolicyViolationId;
  readonly nextViolations: ReadonlyMap<PolicyViolationId, PolicyViolationRecord>;
} {
  const violationId = `pv-${params.prefix}-${params.sourceRefId}`.slice(
    0,
    128,
  ) as PolicyViolationId;
  const nextViolations = violations.has(violationId)
    ? violations
    : withEntry(violations, violationId, {
        violationId,
        goalId: params.goalId,
        kind: params.kind,
        sourceRefId: params.sourceRefId,
        summary: params.summary,
        resolved: false,
        detectedAt: params.now,
      });
  events.push({
    kind: "PolicyViolationRecorded",
    violationId,
    goalId: params.goalId,
    violationKind: params.kind,
    sourceRefId: params.sourceRefId,
    at: params.now,
  });
  return { violationId, nextViolations };
}

function withComputedOverrun(entry: Omit<BudgetEntry, "overrun">): BudgetEntry {
  const committed = entry.reserved + entry.settled + entry.heldUnknown;
  return { ...entry, overrun: Math.max(0, committed - entry.cap) };
}

function isScopePermitted(requested: string, allowedScopes: readonly string[]): boolean {
  if (!requested || requested.includes("..")) return false;
  const cleanReq = requested.replace(/\/+$/, "");
  return allowedScopes.some((allowed) => {
    if (allowed === "*") return true;
    const cleanAllowed = allowed.replace(/\/+$/, "");
    return cleanReq === cleanAllowed || cleanReq.startsWith(`${cleanAllowed}/`);
  });
}

function verifyEvidenceOwnership(
  state: Readonly<KernelState>,
  goalId: GoalId,
  evidenceIds: readonly EvidenceId[],
): Result<true> {
  for (const evId of evidenceIds) {
    const ev = state.evidences.get(evId);
    if (!ev || ev.goalId !== goalId) {
      return fail("NOT_FOUND", `Evidence "${evId}" does not exist for goal "${goalId}".`);
    }
  }
  return { ok: true, value: true };
}

type OptionalEvidenceInput = {
  readonly evidenceId: EvidenceId;
  readonly sourceKind: EvidenceRecord["sourceKind"];
  readonly contentHash: string;
  readonly observedAt: UtcTimestamp;
};

function appendOptionalEvidence(
  state: Readonly<KernelState>,
  goalId: GoalId,
  invocationId: InvocationId,
  now: UtcTimestamp,
  evidence?: OptionalEvidenceInput,
): Result<ReadonlyMap<EvidenceId, EvidenceRecord>> {
  if (!evidence) return { ok: true, value: state.evidences };
  if (!isValidId(evidence.evidenceId)) return fail("INVALID_ID", "Invalid evidenceId.");
  if (!EVIDENCE_SOURCE_KINDS.includes(evidence.sourceKind)) {
    return fail("INVALID_INPUT", `Invalid evidence sourceKind "${String(evidence.sourceKind)}".`);
  }
  if (typeof evidence.contentHash !== "string" || !evidence.contentHash.trim()) {
    return fail("INVALID_INPUT", "Evidence contentHash must be non-empty.");
  }
  if (!isValidUtcTimestamp(evidence.observedAt)) {
    return fail("INVALID_TIMESTAMP", "Invalid evidence observedAt timestamp.");
  }
  if (compareUtcTimestamps(evidence.observedAt, now) > 0) {
    return fail("INVALID_TIMESTAMP", "Evidence observedAt cannot be in the future.");
  }
  if (state.evidences.has(evidence.evidenceId)) {
    return fail("ALREADY_EXISTS", `Evidence "${evidence.evidenceId}" already exists.`);
  }
  return {
    ok: true,
    value: withEntry(state.evidences, evidence.evidenceId, {
      evidenceId: evidence.evidenceId,
      goalId,
      invocationId,
      sourceKind: evidence.sourceKind,
      contentHash: evidence.contentHash.trim(),
      observedAt: evidence.observedAt,
      learnedAt: now,
    }),
  };
}

function revokeGoalGrantsAndCancelQueued(
  state: Readonly<KernelState>,
  goalId: GoalId,
  now: UtcTimestamp,
) {
  const nextGrants = new Map(state.grants);
  const revokedGrantIds: Grant["grantId"][] = [];
  for (const grant of state.grants.values()) {
    if (grant.goalId === goalId && !grant.revoked) {
      nextGrants.set(grant.grantId, { ...grant, revoked: true });
      revokedGrantIds.push(grant.grantId);
    }
  }

  const nextInvocations = new Map(state.invocations);
  const nextReservations = new Map(state.reservations);
  const nextBudgets = new Map(state.budgetLedger);
  const cancelledInvocationIds: InvocationId[] = [];

  for (const inv of state.invocations.values()) {
    if (inv.goalId === goalId && (inv.state === "queued" || inv.state === "authorized")) {
      nextInvocations.set(inv.invocationId, { ...inv, state: "cancelled", updatedAt: now });
      cancelledInvocationIds.push(inv.invocationId);
      const res = inv.reservationId ? nextReservations.get(inv.reservationId) : undefined;
      if (res && res.state === "active") {
        nextReservations.set(res.reservationId, { ...res, state: "released", updatedAt: now });
        const bKey = budgetKey(goalId, res.reserved.unit);
        const budget = nextBudgets.get(bKey);
        if (budget) {
          nextBudgets.set(
            bKey,
            withComputedOverrun({ ...budget, reserved: budget.reserved - res.reserved.value }),
          );
        }
      }
    }
  }

  const obligations = listUnresolvedObligations(
    { ...state, invocations: nextInvocations, reservations: nextReservations },
    goalId,
  );
  const unresolvedInvocationIds = obligations.unresolvedInvocationIds;
  const heldUnknownReservationIds = obligations.heldUnknownReservations.map((r) => r.reservationId);

  return {
    nextGrants,
    nextInvocations,
    nextReservations,
    nextBudgets,
    revokedGrantIds,
    cancelledInvocationIds,
    unresolvedInvocationIds,
    heldUnknownReservationIds,
  };
}

function closeGoalRecord(
  goals: ReadonlyMap<GoalId, GoalRecord>,
  goal: GoalRecord,
  outcome: GoalOutcome,
  unresolvedInvocationIds: readonly InvocationId[],
  heldUnknownReservationIds: readonly ReservationId[],
  now: UtcTimestamp,
  events: KernelEvent[],
  reason?: string,
): ReadonlyMap<GoalId, GoalRecord> {
  const closedGoal: GoalRecord = {
    ...goal,
    lifecycleState: "closed",
    outcome,
    ...(reason ? { outcomeReason: reason } : {}),
    version: goal.version + 1,
    updatedAt: now,
  };
  events.push(
    {
      kind: "GoalTransitioned",
      goalId: goal.goalId,
      from: goal.lifecycleState,
      to: "closed",
      version: closedGoal.version,
      ...(reason ? { reason } : {}),
      at: now,
    },
    {
      kind: "GoalClosed",
      goalId: goal.goalId,
      outcome,
      version: closedGoal.version,
      unresolvedInvocationIds,
      heldUnknownReservationIds,
      ...(reason ? { reason } : {}),
      at: now,
    },
  );
  return withEntry(goals, goal.goalId, closedGoal);
}

function maybeDrainCancellingGoal(
  state: Readonly<KernelState>,
  nextInvocations: ReadonlyMap<InvocationId, InvocationRecord>,
  nextReservations: ReadonlyMap<ReservationId, ReservationRecord>,
  goalId: GoalId,
  now: UtcTimestamp,
  reason: string,
  events: KernelEvent[],
): ReadonlyMap<GoalId, GoalRecord> {
  const goal = state.goals.get(goalId);
  if (!goal || goal.lifecycleState !== "cancelling") return state.goals;
  const obligations = listUnresolvedObligations(
    { ...state, invocations: nextInvocations, reservations: nextReservations },
    goalId,
  );
  if (
    obligations.unresolvedInvocationIds.length > 0 ||
    obligations.heldUnknownReservations.length > 0
  ) {
    return state.goals;
  }
  return closeGoalRecord(state.goals, goal, "cancelled", [], [], now, events, reason);
}

/**
 * Shared truthful settlement path for RecordInvocationResult and ReconcileUnknownInvocation.
 * Distinguishes effect outcome from cost settlement and truthfully records externally
 * incurred overruns as unresolved `budget_overrun` policy violations.
 */
function settleInvocationObligation(
  state: Readonly<KernelState>,
  params: {
    readonly inv: InvocationRecord;
    readonly reservation: ReservationRecord;
    readonly nextInvState: "confirmed" | "failed_known" | "unknown" | "reconciled";
    readonly expectedReservationState: "active" | "held_unknown";
    readonly fromBucket: "reserved" | "heldUnknown";
    readonly settleCost: ResourceAmount | "hold_unknown";
    readonly now: UtcTimestamp;
    readonly receiptHash?: string;
    readonly errorCode?: string;
    readonly evidence?: OptionalEvidenceInput;
    readonly primaryEvent: KernelEvent;
    readonly drainReason: string;
  },
): Result<KernelTransition> {
  const { inv, reservation, now } = params;
  if (reservation.state !== params.expectedReservationState) {
    return fail(
      "INVALID_TRANSITION",
      `Reservation for "${inv.invocationId}" is not ${params.expectedReservationState}.`,
    );
  }
  const bKey = budgetKey(inv.goalId, reservation.reserved.unit);
  const budget = state.budgetLedger.get(bKey);
  if (!budget) return fail("NOT_FOUND", `Budget entry missing for "${bKey}".`);

  const nextEvidences = appendOptionalEvidence(
    state,
    inv.goalId,
    inv.invocationId,
    now,
    params.evidence,
  );
  if (!nextEvidences.ok) return nextEvidences;

  let nextBudget: BudgetEntry;
  let nextReservation: ReservationRecord;
  let nextViolations = state.policyViolations;
  const events: KernelEvent[] = [params.primaryEvent];

  if (params.settleCost === "hold_unknown") {
    nextBudget =
      params.fromBucket === "reserved"
        ? withComputedOverrun({
            ...budget,
            reserved: budget.reserved - reservation.reserved.value,
            heldUnknown: budget.heldUnknown + reservation.reserved.value,
          })
        : budget;
    nextReservation = { ...reservation, state: "held_unknown", updatedAt: now };
  } else {
    const costCheck = createResourceAmount(params.settleCost.unit, params.settleCost.value);
    if (!costCheck.ok) return costCheck;
    if (costCheck.value.unit !== reservation.reserved.unit) {
      return fail(
        "UNIT_MISMATCH",
        `Settled cost unit "${costCheck.value.unit}" does not match reserved unit "${reservation.reserved.unit}".`,
      );
    }

    const nextReserved =
      params.fromBucket === "reserved"
        ? budget.reserved - reservation.reserved.value
        : budget.reserved;
    const nextHeld =
      params.fromBucket === "heldUnknown"
        ? budget.heldUnknown - reservation.reserved.value
        : budget.heldUnknown;
    const nextSettled = sumSafeUnits(budget.unit, [budget.settled, costCheck.value.value]);
    if (!nextSettled.ok) return nextSettled;
    const totalCommitted = sumSafeUnits(budget.unit, [nextReserved, nextHeld, nextSettled.value]);
    if (!totalCommitted.ok) return totalCommitted;

    nextBudget = withComputedOverrun({
      ...budget,
      reserved: nextReserved,
      settled: nextSettled.value,
      heldUnknown: nextHeld,
    });
    nextReservation = {
      ...reservation,
      settled: costCheck.value,
      state: costCheck.value.value === 0 ? "released" : "settled",
      updatedAt: now,
    };

    if (nextBudget.overrun > 0) {
      const summary = `Settled ${budget.unit} (${totalCommitted.value}) exceeded cap (${budget.cap}) by ${nextBudget.overrun}.`;
      const recorded = recordPolicyViolation(nextViolations, events, {
        prefix: "overrun",
        goalId: inv.goalId,
        kind: "budget_overrun",
        sourceRefId: inv.invocationId,
        summary,
        now,
      });
      nextViolations = recorded.nextViolations;
      events.splice(events.length - 1, 0, {
        kind: "BudgetOverrunDetected",
        violationId: recorded.violationId,
        goalId: inv.goalId,
        invocationId: inv.invocationId,
        unit: budget.unit,
        cap: budget.cap,
        totalCommitted: totalCommitted.value,
        overrunBy: nextBudget.overrun,
        at: now,
      });
    }
  }

  const nextInvocations = withEntry(state.invocations, inv.invocationId, {
    ...inv,
    state: params.nextInvState,
    ...(params.receiptHash ? { receiptHash: params.receiptHash } : {}),
    ...(params.errorCode ? { errorCode: params.errorCode } : {}),
    updatedAt: now,
  });
  const nextReservations = withEntry(
    state.reservations,
    reservation.reservationId,
    nextReservation,
  );
  const nextGoals = maybeDrainCancellingGoal(
    state,
    nextInvocations,
    nextReservations,
    inv.goalId,
    now,
    params.drainReason,
    events,
  );

  return ok(
    state,
    {
      goals: nextGoals,
      invocations: nextInvocations,
      reservations: nextReservations,
      budgetLedger: withEntry(state.budgetLedger, bKey, nextBudget),
      evidences: nextEvidences.value,
      policyViolations: nextViolations,
    },
    events,
  );
}

function handleCreateGoal(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "CreateGoal" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["human_owner"], "CreateGoal");
  if (!auth.ok) return auth;
  const validated = validateCreateGoalInput(cmd);
  if (!validated.ok) return validated;
  const v = validated.value;
  if (state.goals.has(v.goalId)) {
    return fail("ALREADY_EXISTS", `Goal "${v.goalId}" already exists.`);
  }

  const nextBudgets = new Map(state.budgetLedger);
  for (const budget of v.budgets) {
    nextBudgets.set(budgetKey(v.goalId, budget.unit), {
      goalId: v.goalId,
      unit: budget.unit,
      cap: budget.value,
      reserved: 0,
      settled: 0,
      heldUnknown: 0,
      overrun: 0,
    });
  }

  const initialState: "draft" | "active" = v.startAsDraft ? "draft" : "active";
  const contract: GoalContract = {
    goalId: v.goalId,
    contractVersion: 1,
    objective: v.objective,
    workspaceScope: v.workspaceScope,
    acceptanceRef: v.acceptanceRef,
    completionPolicy: v.completionPolicy,
    budgets: v.budgets,
    ...(v.deadlineAt ? { deadlineAt: v.deadlineAt } : {}),
    createdBy: cmd.caller.principalId,
    createdAt: cmd.now,
  };
  const goal: GoalRecord = {
    goalId: v.goalId,
    contractVersion: 1,
    lifecycleState: initialState,
    version: 1,
    createdAt: cmd.now,
    updatedAt: cmd.now,
  };

  return ok(
    state,
    {
      goals: withEntry(state.goals, v.goalId, goal),
      contracts: withEntry(state.contracts, contractKey(v.goalId, 1), contract),
      budgetLedger: nextBudgets,
    },
    [
      {
        kind: "GoalCreated",
        goalId: v.goalId,
        contractVersion: 1,
        initialState,
        completionPolicy: v.completionPolicy,
        at: cmd.now,
      },
    ],
  );
}

function handleIssueGrant(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "IssueGrant" }>,
): Result<KernelTransition> {
  if (!isValidId(cmd.grantId) || !isValidId(cmd.principalId)) {
    return fail("INVALID_ID", "Invalid grantId or principalId.");
  }
  const goal = state.goals.get(cmd.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${cmd.goalId}" does not exist.`);
  if (isTerminalGoalState(goal.lifecycleState) || goal.lifecycleState === "cancelling") {
    return fail("GOAL_NOT_EXECUTABLE", `Cannot issue grants for goal in "${goal.lifecycleState}".`);
  }
  if (state.grants.has(cmd.grantId)) {
    return fail("ALREADY_EXISTS", `Grant "${cmd.grantId}" already exists.`);
  }
  if (cmd.expiresAt !== undefined && !isValidUtcTimestamp(cmd.expiresAt)) {
    return fail("INVALID_TIMESTAMP", "Invalid grant expiresAt timestamp.");
  }
  if (
    cmd.allowedCapabilities.length === 0 ||
    cmd.allowedScopes.length === 0 ||
    cmd.allowedEffectClasses.length === 0
  ) {
    return fail("INVALID_INPUT", "Grant must specify non-empty capabilities, scopes, and effects.");
  }
  for (const eff of cmd.allowedEffectClasses) {
    if (!(CAPABILITY_EFFECT_CLASSES as readonly string[]).includes(eff)) {
      return fail("INVALID_INPUT", `Invalid effect class "${String(eff)}".`);
    }
  }

  if (!cmd.parentGrantId) {
    const auth = authorizeCaller(cmd.caller, ["human_owner"], "root IssueGrant");
    if (!auth.ok) return auth;
  } else {
    const parent = state.grants.get(cmd.parentGrantId);
    if (!parent || parent.goalId !== cmd.goalId) {
      return fail("GRANT_INVALID", `Parent grant "${cmd.parentGrantId}" not found for goal.`);
    }
    if (
      cmd.caller.principalKind !== "human_owner" &&
      parent.principalId !== cmd.caller.principalId
    ) {
      return fail("UNAUTHORIZED_PRINCIPAL", "Caller does not hold parent grant for delegation.");
    }
    if (!isGrantActive(parent, cmd.now)) {
      return fail("GRANT_INVALID", `Parent grant "${parent.grantId}" is revoked or expired.`);
    }
    const badCap = cmd.allowedCapabilities.find((c) => !parent.allowedCapabilities.includes(c));
    if (badCap) {
      return fail("GRANT_ESCALATION", `Child capability "${badCap}" exceeds parent grant.`);
    }
    const badScope = cmd.allowedScopes.find((s) => !isScopePermitted(s, parent.allowedScopes));
    if (badScope) {
      return fail("GRANT_ESCALATION", `Child scope "${badScope}" exceeds parent grant.`);
    }
    const badEff = cmd.allowedEffectClasses.find((e) => !parent.allowedEffectClasses.includes(e));
    if (badEff) {
      return fail("GRANT_ESCALATION", `Child effect class "${badEff}" exceeds parent grant.`);
    }
    if (
      parent.expiresAt !== undefined &&
      (cmd.expiresAt === undefined || compareUtcTimestamps(cmd.expiresAt, parent.expiresAt) > 0)
    ) {
      return fail("GRANT_ESCALATION", "Child grant expiry cannot exceed parent grant expiry.");
    }
  }

  const grant: Grant = {
    grantId: cmd.grantId,
    goalId: cmd.goalId,
    principalId: cmd.principalId,
    ...(cmd.parentGrantId ? { parentGrantId: cmd.parentGrantId } : {}),
    allowedCapabilities: [...cmd.allowedCapabilities],
    allowedScopes: [...cmd.allowedScopes],
    allowedEffectClasses: [...cmd.allowedEffectClasses],
    revoked: false,
    ...(cmd.expiresAt ? { expiresAt: cmd.expiresAt } : {}),
  };

  return ok(state, { grants: withEntry(state.grants, cmd.grantId, grant) }, [
    {
      kind: "GrantIssued",
      grantId: cmd.grantId,
      goalId: cmd.goalId,
      principalId: cmd.principalId,
      ...(cmd.parentGrantId ? { parentGrantId: cmd.parentGrantId } : {}),
      at: cmd.now,
    },
  ]);
}

function handleRevokeGrant(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "RevokeGrant" }>,
): Result<KernelTransition> {
  const root = state.grants.get(cmd.grantId);
  if (!root) return fail("NOT_FOUND", `Grant "${cmd.grantId}" does not exist.`);
  if (cmd.caller.principalKind !== "human_owner" && root.principalId !== cmd.caller.principalId) {
    return fail("UNAUTHORIZED_PRINCIPAL", "Only human_owner or grant holder may revoke grant.");
  }

  // Idempotent cascading revocation (including on closed goals where grants are already revoked).
  const toRevoke = new Set<string>([root.grantId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const c of state.grants.values()) {
      if (c.parentGrantId && toRevoke.has(c.parentGrantId) && !toRevoke.has(c.grantId)) {
        toRevoke.add(c.grantId);
        expanded = true;
      }
    }
  }

  const nextGrants = new Map(state.grants);
  const revokedIds: Grant["grantId"][] = [];
  for (const id of toRevoke) {
    const existing = state.grants.get(id as Grant["grantId"]);
    if (existing && !existing.revoked) {
      nextGrants.set(existing.grantId, { ...existing, revoked: true });
      revokedIds.push(existing.grantId);
    }
  }

  return ok(state, { grants: nextGrants }, [
    { kind: "GrantRevoked", grantIds: revokedIds, goalId: root.goalId, at: cmd.now },
  ]);
}

function handleTransitionGoal(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "TransitionGoal" }>,
): Result<KernelTransition> {
  if (cmd.toState !== "active" && cmd.toState !== "paused") {
    return fail(
      "INVALID_INPUT",
      `TransitionGoal only supports "active" or "paused"; got "${String(cmd.toState)}".`,
    );
  }
  const goal = state.goals.get(cmd.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${cmd.goalId}" does not exist.`);
  const allowedKinds =
    goal.lifecycleState === "draft"
      ? (["human_owner"] as const)
      : (["human_owner", "scheduler"] as const);
  const auth = authorizeCaller(
    cmd.caller,
    allowedKinds,
    `TransitionGoal(${goal.lifecycleState} -> ${cmd.toState})`,
  );
  if (!auth.ok) return auth;
  if (goal.version !== cmd.expectedVersion) {
    return fail(
      "STALE_VERSION",
      `Expected version ${cmd.expectedVersion}, actual ${goal.version}.`,
    );
  }
  const legal = assertGoalTransition(goal.lifecycleState, cmd.toState);
  if (!legal.ok) return legal;

  const updated: GoalRecord = {
    ...goal,
    lifecycleState: cmd.toState,
    version: goal.version + 1,
    updatedAt: cmd.now,
  };
  return ok(state, { goals: withEntry(state.goals, cmd.goalId, updated) }, [
    {
      kind: "GoalTransitioned",
      goalId: cmd.goalId,
      from: goal.lifecycleState,
      to: cmd.toState,
      version: updated.version,
      ...(cmd.reason ? { reason: cmd.reason } : {}),
      at: cmd.now,
    },
  ]);
}

function handleRequestInvocation(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "RequestInvocation" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["agent_worker", "human_owner"], "RequestInvocation");
  if (!auth.ok) return auth;
  if (!isValidId(cmd.invocationId) || !isValidId(cmd.reservationId)) {
    return fail("INVALID_ID", "Invalid invocationId or reservationId.");
  }
  const validated = validateInvocationRequestInput(cmd);
  if (!validated.ok) return validated;
  const v = validated.value;

  const goal = state.goals.get(v.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${v.goalId}" does not exist.`);
  if (state.invocations.has(cmd.invocationId)) {
    return fail("ALREADY_EXISTS", `Invocation "${cmd.invocationId}" already exists.`);
  }
  if (state.reservations.has(cmd.reservationId)) {
    return fail("ALREADY_EXISTS", `Reservation "${cmd.reservationId}" already exists.`);
  }
  const opKey = operationKey(v.goalId, v.operationId);
  if (state.invocationsByOperationKey.has(opKey)) {
    return fail("DUPLICATE_OPERATION_ID", `Logical operationId "${v.operationId}" already used.`);
  }

  const execAllowed = isOperationAllowedInGoalState(goal.lifecycleState, v.effectClass);
  if (!execAllowed.ok) return execAllowed;

  const grant = state.grants.get(v.grantId);
  if (
    !grant ||
    grant.goalId !== v.goalId ||
    grant.principalId !== cmd.caller.principalId ||
    !isGrantActive(grant, cmd.now)
  ) {
    return fail("GRANT_INVALID", `Grant "${v.grantId}" is missing, revoked, or expired.`);
  }
  if (!grant.allowedCapabilities.includes(v.capabilityName)) {
    return fail("CAPABILITY_DENIED", `Capability "${v.capabilityName}" is outside grant.`);
  }
  if (!isScopePermitted(cmd.resourceScope, grant.allowedScopes)) {
    return fail("SCOPE_DENIED", `Resource scope "${cmd.resourceScope}" is outside grant.`);
  }
  if (!grant.allowedEffectClasses.includes(v.effectClass)) {
    return fail("EFFECT_CLASS_DENIED", `Effect class "${v.effectClass}" is outside grant.`);
  }

  if (
    v.estimatedCost.value > 0 &&
    getUnresolvedPolicyViolations(state, v.goalId, "budget_overrun").length > 0
  ) {
    return fail(
      "BUDGET_EXCEEDED",
      `Goal "${v.goalId}" has an unresolved budget_overrun violation; additional expenditure denied.`,
    );
  }

  const bKey = budgetKey(v.goalId, v.estimatedCost.unit);
  const budget = state.budgetLedger.get(bKey);
  if (!budget) {
    return fail("BUDGET_EXCEEDED", `No budget configured for "${v.estimatedCost.unit}".`);
  }
  const projected = sumSafeUnits(budget.unit, [
    budget.reserved,
    budget.settled,
    budget.heldUnknown,
    v.estimatedCost.value,
  ]);
  if (!projected.ok) return projected;
  if (projected.value > budget.cap) {
    return fail(
      "BUDGET_EXCEEDED",
      `Projected ${budget.unit} (${projected.value}) exceeds cap (${budget.cap}).`,
    );
  }

  const invocation: InvocationRecord = {
    invocationId: cmd.invocationId,
    operationId: v.operationId,
    goalId: v.goalId,
    principalId: cmd.caller.principalId,
    grantId: v.grantId,
    capabilityName: v.capabilityName,
    capabilityVersion: v.capabilityVersion,
    effectClass: v.effectClass,
    state: "queued",
    reservationId: cmd.reservationId,
    createdAt: cmd.now,
    updatedAt: cmd.now,
  };
  const reservation: ReservationRecord = {
    reservationId: cmd.reservationId,
    goalId: v.goalId,
    invocationId: cmd.invocationId,
    reserved: v.estimatedCost,
    state: "active",
    createdAt: cmd.now,
    updatedAt: cmd.now,
  };
  const intent: EffectIntent = {
    intentId: cmd.invocationId,
    operationId: v.operationId,
    goalId: v.goalId,
    principalId: cmd.caller.principalId,
    grantId: v.grantId,
    reservationId: cmd.reservationId,
    capabilityName: v.capabilityName,
    capabilityVersion: v.capabilityVersion,
    resourceScope: cmd.resourceScope,
    effectClass: v.effectClass,
    reservedCost: v.estimatedCost,
    createdAt: cmd.now,
  };

  return ok(
    state,
    {
      invocations: withEntry(state.invocations, cmd.invocationId, invocation),
      invocationsByOperationKey: withEntry(
        state.invocationsByOperationKey,
        opKey,
        cmd.invocationId,
      ),
      reservations: withEntry(state.reservations, cmd.reservationId, reservation),
      budgetLedger: withEntry(
        state.budgetLedger,
        bKey,
        withComputedOverrun({ ...budget, reserved: budget.reserved + v.estimatedCost.value }),
      ),
    },
    [
      {
        kind: "InvocationQueued",
        invocationId: cmd.invocationId,
        operationId: v.operationId,
        goalId: v.goalId,
        reservationId: cmd.reservationId,
        capabilityName: v.capabilityName,
        at: cmd.now,
      },
    ],
    [intent],
  );
}

function handleStartInvocationDispatch(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "StartInvocationDispatch" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["executor"], "StartInvocationDispatch");
  if (!auth.ok) return auth;
  const inv = state.invocations.get(cmd.invocationId);
  if (!inv) return fail("NOT_FOUND", `Invocation "${cmd.invocationId}" does not exist.`);
  const legal = assertInvocationTransition(inv.state, "dispatching");
  if (!legal.ok) return legal;

  const goal = state.goals.get(inv.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${inv.goalId}" does not exist.`);
  const execAllowed = isOperationAllowedInGoalState(goal.lifecycleState, inv.effectClass);
  if (!execAllowed.ok) return execAllowed;

  const grant = state.grants.get(inv.grantId);
  if (!grant || !isGrantActive(grant, cmd.now)) {
    return fail("GRANT_INVALID", `Grant "${inv.grantId}" is no longer valid at dispatch time.`);
  }

  return ok(
    state,
    {
      invocations: withEntry(state.invocations, inv.invocationId, {
        ...inv,
        state: "dispatching",
        updatedAt: cmd.now,
      }),
    },
    [
      {
        kind: "InvocationDispatchStarted",
        invocationId: inv.invocationId,
        goalId: inv.goalId,
        at: cmd.now,
      },
    ],
  );
}

function handleRecordInvocationResult(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "RecordInvocationResult" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["executor"], "RecordInvocationResult");
  if (!auth.ok) return auth;
  const inv = state.invocations.get(cmd.invocationId);
  if (!inv) return fail("NOT_FOUND", `Invocation "${cmd.invocationId}" does not exist.`);
  const legal = assertInvocationTransition(inv.state, cmd.outcome);
  if (!legal.ok) return legal;
  const reservation = inv.reservationId ? state.reservations.get(inv.reservationId) : undefined;
  if (!reservation) return fail("NOT_FOUND", `Reservation missing for "${inv.invocationId}".`);

  // Omitted actualCost is NEVER assumed to be zero: executor must establish known
  // zero cost explicitly (`actualCost: { unit, value: 0 }`); otherwise keep `held_unknown`.
  const settleCost: ResourceAmount | "hold_unknown" =
    cmd.outcome === "unknown" || cmd.actualCost === undefined ? "hold_unknown" : cmd.actualCost;

  return settleInvocationObligation(state, {
    inv,
    reservation,
    nextInvState: cmd.outcome,
    expectedReservationState: "active",
    fromBucket: "reserved",
    settleCost,
    now: cmd.now,
    ...(cmd.receiptHash ? { receiptHash: cmd.receiptHash } : {}),
    ...(cmd.errorCode ? { errorCode: cmd.errorCode } : {}),
    ...(cmd.evidence ? { evidence: cmd.evidence } : {}),
    primaryEvent: {
      kind: "InvocationResultRecorded",
      invocationId: inv.invocationId,
      goalId: inv.goalId,
      outcome: cmd.outcome,
      ...(settleCost !== "hold_unknown" ? { settledCost: settleCost } : {}),
      ...(cmd.evidence ? { evidenceId: cmd.evidence.evidenceId } : {}),
      at: cmd.now,
    },
    drainReason: "All in-flight obligations resolved.",
  });
}

function handleReconcileUnknownInvocation(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "ReconcileUnknownInvocation" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(
    cmd.caller,
    ["executor", "human_owner"],
    "ReconcileUnknownInvocation",
  );
  if (!auth.ok) return auth;
  if (cmd.resolution !== "executed" && cmd.resolution !== "not_executed") {
    return fail("INVALID_INPUT", `Invalid reconciliation resolution "${String(cmd.resolution)}".`);
  }
  const inv = state.invocations.get(cmd.invocationId);
  if (!inv) return fail("NOT_FOUND", `Invocation "${cmd.invocationId}" does not exist.`);
  const reservation = inv.reservationId ? state.reservations.get(inv.reservationId) : undefined;
  if (!reservation) return fail("NOT_FOUND", `Reservation missing for "${inv.invocationId}".`);

  let nextInvState: "confirmed" | "failed_known" | "reconciled";
  if (inv.state === "unknown") {
    nextInvState = "reconciled";
  } else if (
    (inv.state === "confirmed" || inv.state === "failed_known" || inv.state === "reconciled") &&
    reservation.state === "held_unknown"
  ) {
    if (cmd.actualCost === undefined) {
      return fail(
        "INVALID_INPUT",
        "actualCost is required to settle a remaining held_unknown accounting obligation.",
      );
    }
    if (inv.state === "confirmed" && cmd.resolution === "not_executed") {
      return fail("INVALID_INPUT", "Cannot reconcile a confirmed invocation as not_executed.");
    }
    nextInvState = inv.state;
  } else {
    const legal = assertInvocationTransition(inv.state, "reconciled");
    if (!legal.ok) return legal;
    nextInvState = "reconciled";
  }

  // Omitted actualCost on unknown -> reconciled preserves `held_unknown` until explicitly settled.
  const settleCost: ResourceAmount | "hold_unknown" = cmd.actualCost ?? "hold_unknown";

  return settleInvocationObligation(state, {
    inv,
    reservation,
    nextInvState,
    expectedReservationState: "held_unknown",
    fromBucket: "heldUnknown",
    settleCost,
    now: cmd.now,
    ...(cmd.receiptHash ? { receiptHash: cmd.receiptHash } : {}),
    ...(cmd.evidence ? { evidence: cmd.evidence } : {}),
    primaryEvent: {
      kind: "UnknownInvocationReconciled",
      invocationId: inv.invocationId,
      goalId: inv.goalId,
      resolution: cmd.resolution,
      ...(settleCost !== "hold_unknown" ? { settledCost: settleCost } : {}),
      ...(cmd.evidence ? { evidenceId: cmd.evidence.evidenceId } : {}),
      at: cmd.now,
    },
    drainReason: "All unknown obligations reconciled.",
  });
}

function handlePublishDeliverable(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "PublishDeliverable" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["agent_worker", "human_owner"], "PublishDeliverable");
  if (!auth.ok) return auth;
  if (!isValidId(cmd.deliverableId)) return fail("INVALID_ID", "Invalid deliverableId.");
  const goal = state.goals.get(cmd.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${cmd.goalId}" does not exist.`);
  if (goal.lifecycleState !== "active") {
    return fail(
      "GOAL_NOT_EXECUTABLE",
      `Cannot publish deliverable while "${goal.lifecycleState}".`,
    );
  }
  if (state.deliverables.has(cmd.deliverableId)) {
    return fail("ALREADY_EXISTS", `Deliverable "${cmd.deliverableId}" already exists.`);
  }
  if (!cmd.artifactHash.trim()) return fail("INVALID_INPUT", "artifactHash must be non-empty.");
  const evOk = verifyEvidenceOwnership(state, cmd.goalId, cmd.evidenceIds);
  if (!evOk.ok) return evOk;

  const deliverable: DeliverableRecord = {
    deliverableId: cmd.deliverableId,
    goalId: cmd.goalId,
    submittedBy: cmd.caller.principalId,
    artifactHash: cmd.artifactHash.trim(),
    evidenceIds: [...cmd.evidenceIds],
    submittedAt: cmd.now,
  };
  return ok(
    state,
    { deliverables: withEntry(state.deliverables, cmd.deliverableId, deliverable) },
    [
      {
        kind: "DeliverablePublished",
        deliverableId: cmd.deliverableId,
        goalId: cmd.goalId,
        submittedBy: cmd.caller.principalId,
        at: cmd.now,
      },
    ],
  );
}

function handleReportAdvisory(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "ReportAdvisory" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(
    cmd.caller,
    ["agent_worker", "human_owner", "scheduler"],
    "ReportAdvisory",
  );
  if (!auth.ok) return auth;
  const validated = validateAdvisoryInput(cmd);
  if (!validated.ok) return validated;
  const v = validated.value;

  const goal = state.goals.get(v.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${v.goalId}" does not exist.`);
  if (isTerminalGoalState(goal.lifecycleState)) {
    return fail("INVALID_TRANSITION", `Cannot report advisory on closed goal "${v.goalId}".`);
  }
  if (state.advisories.has(v.advisoryId)) {
    return fail("ALREADY_EXISTS", `Advisory "${v.advisoryId}" already exists.`);
  }
  const evOk = verifyEvidenceOwnership(state, v.goalId, v.evidenceIds);
  if (!evOk.ok) return evOk;

  // Stored independently — never mutates GoalRecord or overwrites evaluations/policy violations.
  const advisory: AgentAdvisoryRecord = {
    ...v,
    evidenceIds: [...v.evidenceIds],
    reportedBy: cmd.caller.principalId,
    reportedAt: cmd.now,
  };

  return ok(state, { advisories: withEntry(state.advisories, v.advisoryId, advisory) }, [
    {
      kind: "AdvisoryReported",
      advisoryId: v.advisoryId,
      goalId: v.goalId,
      reportedBy: cmd.caller.principalId,
      severity: v.severity,
      at: cmd.now,
    },
  ]);
}

function handleRecordEvaluation(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "RecordEvaluation" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["evaluator", "human_owner"], "RecordEvaluation");
  if (!auth.ok) return auth;
  const validated = validateEvaluationInput(cmd);
  if (!validated.ok) return validated;
  const v = validated.value;

  if (compareUtcTimestamps(v.observedAt, cmd.now) > 0) {
    return fail("INVALID_TIMESTAMP", "Evaluation observedAt cannot be in the future.");
  }
  const goal = state.goals.get(v.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${v.goalId}" does not exist.`);
  if (isTerminalGoalState(goal.lifecycleState)) {
    return fail("INVALID_TRANSITION", `Cannot record evaluation on closed goal "${v.goalId}".`);
  }
  if (v.contractVersion !== goal.contractVersion) {
    return fail(
      "STALE_VERSION",
      `Evaluation contractVersion ${v.contractVersion} != goal v${goal.contractVersion}.`,
    );
  }
  const contract = state.contracts.get(contractKey(v.goalId, goal.contractVersion));
  if (!contract) return fail("NOT_FOUND", `Contract missing for "${v.goalId}".`);
  if (state.evaluations.has(v.evaluationId)) {
    return fail("ALREADY_EXISTS", `Evaluation "${v.evaluationId}" already exists.`);
  }
  const evOk = verifyEvidenceOwnership(state, v.goalId, v.evidenceIds);
  if (!evOk.ok) return evOk;

  const evaluation: EvaluationRecord = {
    ...v,
    evidenceIds: [...v.evidenceIds],
    ...(v.resolvesViolationIds ? { resolvesViolationIds: [...v.resolvesViolationIds] } : {}),
    evaluatorPrincipalId: cmd.caller.principalId,
    evaluatorPrincipalKind: cmd.caller.principalKind as "evaluator" | "human_owner",
    recordedAt: cmd.now,
  };

  let nextViolations = state.policyViolations;
  const events: KernelEvent[] = [];

  const targetResolutionIds = v.resolvesViolationIds ? [...new Set(v.resolvesViolationIds)] : [];
  if (targetResolutionIds.length > 0) {
    if (evaluation.guardBreached) {
      return fail(
        "GUARD_BREACHED",
        "A guard-breached evaluation cannot resolve policy violations.",
      );
    }
    if (evaluation.freshness !== "fresh") {
      return fail(
        "STALE_OR_UNMEASURED_EVALUATION",
        "Only a fresh evaluation may resolve guardrail violations.",
      );
    }
    if (evaluation.verdict !== "accepted" && evaluation.verdict !== "rejected") {
      return fail(
        "INVALID_INPUT",
        `Only a decisive evaluation (accepted or rejected) may resolve guardrail violations; got "${evaluation.verdict}".`,
      );
    }
    if (v.evidenceIds.length === 0) {
      return fail(
        "INVALID_INPUT",
        "Resolving specific guardrail violations requires non-empty remediation evidenceIds.",
      );
    }
    const updatedViolations = new Map(nextViolations);
    for (const violationId of targetResolutionIds) {
      const pv = state.policyViolations.get(violationId);
      if (!pv || pv.goalId !== v.goalId) {
        return fail(
          "NOT_FOUND",
          `Policy violation "${violationId}" not found for goal "${v.goalId}".`,
        );
      }
      if (pv.kind !== "guard_breach") {
        return fail(
          "INVALID_TRANSITION",
          `Policy violation "${violationId}" (${pv.kind}) cannot be cleared by evaluation.`,
        );
      }
      if (pv.resolved) {
        return fail("INVALID_TRANSITION", `Policy violation "${violationId}" is already resolved.`);
      }
      const hasPostBreachEvidence = v.evidenceIds.some((evId) => {
        const ev = state.evidences.get(evId);
        return ev !== undefined && compareUtcTimestamps(ev.observedAt, pv.detectedAt) >= 0;
      });
      if (!hasPostBreachEvidence) {
        return fail(
          "STALE_OR_UNMEASURED_EVALUATION",
          `Resolving "${violationId}" requires remediation evidence observed at or after violation detection (${pv.detectedAt}).`,
        );
      }
      updatedViolations.set(violationId, {
        ...pv,
        resolved: true,
        resolvedByEvaluationId: evaluation.evaluationId,
        resolvedAt: cmd.now,
      });
    }
    nextViolations = updatedViolations;
  }

  if (evaluation.guardBreached) {
    nextViolations = recordPolicyViolation(nextViolations, events, {
      prefix: "guard",
      goalId: v.goalId,
      kind: "guard_breach",
      sourceRefId: evaluation.evaluationId,
      summary: evaluation.summary,
      now: cmd.now,
    }).nextViolations;
  }

  const hasRemainingViolations =
    getUnresolvedPolicyViolations({ ...state, policyViolations: nextViolations }, v.goalId).length >
    0;

  const shouldClose =
    canGoalAchieveFromEvaluation(cmd.caller, evaluation).ok &&
    goal.lifecycleState === "active" &&
    contract.completionPolicy === "close_on_accept" &&
    !hasRemainingViolations;

  events.unshift({
    kind: "EvaluationRecorded",
    evaluationId: v.evaluationId,
    goalId: v.goalId,
    verdict: v.verdict,
    freshness: v.freshness,
    guardBreached: v.guardBreached,
    closedAsAchieved: shouldClose,
    at: cmd.now,
  });

  const cleaned = shouldClose
    ? revokeGoalGrantsAndCancelQueued(state, v.goalId, cmd.now)
    : undefined;
  const nextGoals =
    shouldClose && cleaned
      ? closeGoalRecord(
          state.goals,
          goal,
          "achieved",
          cleaned.unresolvedInvocationIds,
          cleaned.heldUnknownReservationIds,
          cmd.now,
          events,
          evaluation.summary,
        )
      : state.goals;

  return ok(
    state,
    {
      goals: nextGoals,
      ...(cleaned
        ? {
            grants: cleaned.nextGrants,
            invocations: cleaned.nextInvocations,
            reservations: cleaned.nextReservations,
            budgetLedger: cleaned.nextBudgets,
          }
        : {}),
      evaluations: withEntry(state.evaluations, v.evaluationId, evaluation),
      policyViolations: nextViolations,
    },
    events,
  );
}

function handleCloseGoal(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "CloseGoal" }>,
): Result<KernelTransition> {
  if (cmd.outcome !== "partially_achieved" && cmd.outcome !== "failed") {
    return fail(
      "INVALID_INPUT",
      `CloseGoal only supports "partially_achieved" or "failed"; got "${String(cmd.outcome)}".`,
    );
  }
  const allowedKinds =
    cmd.outcome === "failed"
      ? (["human_owner", "evaluator", "scheduler"] as const)
      : (["human_owner", "evaluator"] as const);
  const auth = authorizeCaller(cmd.caller, allowedKinds, `CloseGoal(${cmd.outcome})`);
  if (!auth.ok) return auth;
  const goal = state.goals.get(cmd.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${cmd.goalId}" does not exist.`);
  if (
    isTerminalGoalState(goal.lifecycleState) ||
    goal.lifecycleState === "draft" ||
    goal.lifecycleState === "cancelling"
  ) {
    return fail(
      "INVALID_TRANSITION",
      `Cannot CloseGoal(${cmd.outcome}) from "${goal.lifecycleState}".`,
    );
  }
  if (goal.version !== cmd.expectedVersion) {
    return fail(
      "STALE_VERSION",
      `Expected version ${cmd.expectedVersion}, actual ${goal.version}.`,
    );
  }
  if (!cmd.reason.trim()) return fail("INVALID_INPUT", "CloseGoal reason must be non-empty.");

  const cleaned = revokeGoalGrantsAndCancelQueued(state, cmd.goalId, cmd.now);
  const events: KernelEvent[] = [];
  const nextGoals = closeGoalRecord(
    state.goals,
    goal,
    cmd.outcome,
    cleaned.unresolvedInvocationIds,
    cleaned.heldUnknownReservationIds,
    cmd.now,
    events,
    cmd.reason.trim(),
  );
  return ok(
    state,
    {
      goals: nextGoals,
      grants: cleaned.nextGrants,
      invocations: cleaned.nextInvocations,
      reservations: cleaned.nextReservations,
      budgetLedger: cleaned.nextBudgets,
    },
    events,
  );
}

function handleCancelGoal(
  state: Readonly<KernelState>,
  cmd: Extract<KernelCommand, { readonly kind: "CancelGoal" }>,
): Result<KernelTransition> {
  const auth = authorizeCaller(cmd.caller, ["human_owner"], "CancelGoal");
  if (!auth.ok) return auth;
  const goal = state.goals.get(cmd.goalId);
  if (!goal) return fail("NOT_FOUND", `Goal "${cmd.goalId}" does not exist.`);
  if (isTerminalGoalState(goal.lifecycleState) || goal.lifecycleState === "cancelling") {
    return fail("INVALID_TRANSITION", `Goal "${cmd.goalId}" is already "${goal.lifecycleState}".`);
  }
  if (goal.version !== cmd.expectedVersion) {
    return fail(
      "STALE_VERSION",
      `Expected version ${cmd.expectedVersion}, actual ${goal.version}.`,
    );
  }

  const cleaned = revokeGoalGrantsAndCancelQueued(state, cmd.goalId, cmd.now);
  const targetState: "cancelling" | "closed" =
    cleaned.unresolvedInvocationIds.length > 0 || cleaned.heldUnknownReservationIds.length > 0
      ? "cancelling"
      : "closed";
  const legal = assertGoalTransition(goal.lifecycleState, targetState);
  if (!legal.ok) return legal;

  const trimmedReason = cmd.reason?.trim();
  const events: KernelEvent[] = [
    {
      kind: "GoalCancellationRequested",
      goalId: cmd.goalId,
      nextState: targetState,
      cancelledInvocationIds: cleaned.cancelledInvocationIds,
      revokedGrantIds: cleaned.revokedGrantIds,
      unresolvedInvocationIds: cleaned.unresolvedInvocationIds,
      heldUnknownReservationIds: cleaned.heldUnknownReservationIds,
      at: cmd.now,
    },
  ];

  let nextGoals: ReadonlyMap<GoalId, GoalRecord>;
  if (targetState === "closed") {
    nextGoals = closeGoalRecord(
      state.goals,
      goal,
      "cancelled",
      [],
      [],
      cmd.now,
      events,
      trimmedReason,
    );
  } else {
    const cancellingGoal: GoalRecord = {
      ...goal,
      lifecycleState: "cancelling",
      version: goal.version + 1,
      updatedAt: cmd.now,
    };
    events.push({
      kind: "GoalTransitioned",
      goalId: cmd.goalId,
      from: goal.lifecycleState,
      to: "cancelling",
      version: cancellingGoal.version,
      ...(trimmedReason ? { reason: trimmedReason } : {}),
      at: cmd.now,
    });
    nextGoals = withEntry(state.goals, cmd.goalId, cancellingGoal);
  }

  return ok(
    state,
    {
      goals: nextGoals,
      grants: cleaned.nextGrants,
      invocations: cleaned.nextInvocations,
      reservations: cleaned.nextReservations,
      budgetLedger: cleaned.nextBudgets,
    },
    events,
  );
}

export function transition(
  state: Readonly<KernelState>,
  command: KernelCommand,
): Result<KernelTransition> {
  const spoofCheck = validateNoSpoofedAuthorityFields(
    command as unknown as Readonly<Record<string, unknown>>,
  );
  if (!spoofCheck.ok) return spoofCheck;
  if (!isValidUtcTimestamp(command.now)) {
    return fail("INVALID_TIMESTAMP", `Command timestamp "${String(command.now)}" is invalid UTC.`);
  }
  switch (command.kind) {
    case "CreateGoal":
      return handleCreateGoal(state, command);
    case "IssueGrant":
      return handleIssueGrant(state, command);
    case "RevokeGrant":
      return handleRevokeGrant(state, command);
    case "TransitionGoal":
      return handleTransitionGoal(state, command);
    case "RequestInvocation":
      return handleRequestInvocation(state, command);
    case "StartInvocationDispatch":
      return handleStartInvocationDispatch(state, command);
    case "RecordInvocationResult":
      return handleRecordInvocationResult(state, command);
    case "ReconcileUnknownInvocation":
      return handleReconcileUnknownInvocation(state, command);
    case "PublishDeliverable":
      return handlePublishDeliverable(state, command);
    case "ReportAdvisory":
      return handleReportAdvisory(state, command);
    case "RecordEvaluation":
      return handleRecordEvaluation(state, command);
    case "CloseGoal":
      return handleCloseGoal(state, command);
    case "CancelGoal":
      return handleCancelGoal(state, command);
  }
}
