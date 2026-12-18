import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { analyzeKernelSource, runKernelCheck } from "../scripts/check-kernel.js";
import {
  parseAdvisoryId,
  parseDeliverableId,
  parseEvaluationId,
  parseEvidenceId,
  parseGoalId,
  parseGrantId,
  parseInvocationId,
  parseOperationId,
  parsePrincipalId,
  parseReservationId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext, PrincipalKind } from "../src/core/types.js";
import {
  budgetKey,
  createEmptyKernelState,
  deriveGoalHealth,
  deriveGoalWorkAvailability,
  listUnresolvedObligations,
} from "../src/kernel/state.js";
import { transition } from "../src/kernel/transition.js";
import type { KernelCommand, KernelState } from "../src/kernel/types.js";

function must<T>(value: T | null, label: string): T {
  if (value === null) {
    throw new Error(`Invalid test fixture value for ${label}`);
  }
  return value;
}

function caller(id: string, kind: PrincipalKind): CallerContext {
  return { principalId: must(parsePrincipalId(id), id), principalKind: kind };
}

const OWNER = caller("human-hritik", "human_owner");
const SCHEDULER = caller("sys-scheduler", "scheduler");
const WORKER = caller("agent-b1", "agent_worker");
const WORKER_2 = caller("agent-b2", "agent_worker");
const EXECUTOR = caller("sys-executor", "executor");
const EVALUATOR = caller("grader-repoprobe", "evaluator");

const T0 = must(parseUtcTimestamp("2026-12-18T01:00:00Z"), "T0");
const T0_HALF = must(parseUtcTimestamp("2026-12-18T01:00:00.500Z"), "T0_HALF");
const T1 = must(parseUtcTimestamp("2026-12-18T01:01:00Z"), "T1");
const T2 = must(parseUtcTimestamp("2026-12-18T01:02:00Z"), "T2");
const T3 = must(parseUtcTimestamp("2026-12-18T01:03:00Z"), "T3");
const T4 = must(parseUtcTimestamp("2026-12-18T01:04:00Z"), "T4");
const T5 = must(parseUtcTimestamp("2026-12-18T01:05:00Z"), "T5");
const T6 = must(parseUtcTimestamp("2026-12-18T01:06:00Z"), "T6");
const T_EXP = must(parseUtcTimestamp("2026-12-18T02:00:00Z"), "T_EXP");
const T_LATE = must(parseUtcTimestamp("2026-12-18T03:00:00Z"), "T_LATE");

function applyOk(state: KernelState, cmd: KernelCommand) {
  const res = transition(state, cmd);
  if (!res.ok) {
    throw new Error(
      `Expected accepted command ${cmd.kind}, got ${res.error.code}: ${res.error.message}`,
    );
  }
  return res.value;
}

function setupActiveGoal(options?: {
  readonly startAsDraft?: boolean;
  readonly completionPolicy?: "close_on_accept" | "keep_active";
}): KernelState {
  const goalId = must(parseGoalId("goal-seed-1"), "goalId");
  const grantId = must(parseGrantId("grant-root"), "grantId");

  let s = createEmptyKernelState();
  s = applyOk(s, {
    kind: "CreateGoal",
    caller: OWNER,
    now: T0,
    goalId,
    objective: "Investigate cache-retry-stale failure",
    workspaceScope: "repo-probe/cache-retry-stale",
    acceptanceRef: "repo-probe-grader/0.1.0",
    completionPolicy: options?.completionPolicy ?? "close_on_accept",
    budgets: [
      { unit: "micro_usd", value: 100 },
      { unit: "tool_calls", value: 5 },
    ],
    startAsDraft: options?.startAsDraft ?? false,
  }).nextState;

  s = applyOk(s, {
    kind: "IssueGrant",
    caller: OWNER,
    now: T0,
    grantId,
    goalId,
    principalId: WORKER.principalId,
    allowedCapabilities: ["read_file", "run_tests", "write_patch"],
    allowedScopes: ["src", "tests"],
    allowedEffectClasses: ["read_only", "non_idempotent_write"],
    expiresAt: T_EXP,
  }).nextState;

  return s;
}

describe("Pure deterministic kernel (Session 4)", () => {
  it("executes the RepoProbe happy lifecycle from active goal to independent closed/achieved", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grantId");
    const invId = must(parseInvocationId("inv-1"), "invId");
    const resId = must(parseReservationId("res-1"), "resId");
    const opId = must(parseOperationId("op-run-tests-1"), "opId");
    const evId = must(parseEvidenceId("ev-1"), "evId");
    const delivId = must(parseDeliverableId("deliv-1"), "delivId");
    const evalId = must(parseEvaluationId("eval-1"), "evalId");

    let s = setupActiveGoal();

    const queued = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: invId,
      reservationId: resId,
      operationId: opId,
      goalId,
      grantId,
      capabilityName: "run_tests",
      capabilityVersion: "0.1.0",
      resourceScope: "tests/retry-client.test.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 40 },
    });
    expect(queued.intents).toHaveLength(1);
    expect(queued.nextState.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 40,
      settled: 0,
      heldUnknown: 0,
      overrun: 0,
    });
    s = queued.nextState;

    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T3,
      invocationId: invId,
    }).nextState;

    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T4,
      invocationId: invId,
      outcome: "confirmed",
      actualCost: { unit: "micro_usd", value: 25 },
      receiptHash: "sha256-receipt-1",
      evidence: {
        evidenceId: evId,
        sourceKind: "test_run",
        contentHash: "sha256-test-out",
        observedAt: T4,
      },
    }).nextState;

    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 25,
      heldUnknown: 0,
      overrun: 0,
    });

    // Worker publishes deliverable: goal stays active, never closes as achieved (I06).
    s = applyOk(s, {
      kind: "PublishDeliverable",
      caller: WORKER,
      now: T5,
      deliverableId: delivId,
      goalId,
      artifactHash: "sha256-report",
      evidenceIds: [evId],
    }).nextState;
    expect(s.goals.get(goalId)?.lifecycleState).toBe("active");
    expect(s.goals.get(goalId)?.outcome).toBeUndefined();

    // Independent evaluator records fresh accepted evaluation -> closes under contract's close_on_accept policy.
    const evaluated = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T6,
      evaluationId: evalId,
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evId],
      score: 100,
      maxScore: 100,
      summary: "Verified minimal fix on visible and hidden tests.",
      observedAt: T6,
    });
    expect(evaluated.nextState.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(evaluated.nextState.goals.get(goalId)?.outcome).toBe("achieved");
    const derived = deriveGoalHealth(evaluated.nextState, goalId);
    expect(derived.status).toBe("on_track");
    expect(derived.source).toBe("independent_evaluation");
  });

  it("blocks competing reservations, duplicate operationId, wrong scope, stale version, and worker self-certification", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grantId");
    let s = setupActiveGoal();

    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: must(parseInvocationId("inv-a"), "inv-a"),
      reservationId: must(parseReservationId("res-a"), "res-a"),
      operationId: must(parseOperationId("op-a"), "op-a"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src/retry-client.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 60 },
    }).nextState;

    const overCap = transition(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: must(parseInvocationId("inv-b"), "inv-b"),
      reservationId: must(parseReservationId("res-b"), "res-b"),
      operationId: must(parseOperationId("op-b"), "op-b"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src/cache.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 60 },
    });
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) expect(overCap.error.code).toBe("BUDGET_EXCEEDED");

    const dupOp = transition(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: must(parseInvocationId("inv-dup"), "inv-dup"),
      reservationId: must(parseReservationId("res-dup"), "res-dup"),
      operationId: must(parseOperationId("op-a"), "op-a"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src/retry-client.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 10 },
    });
    expect(dupOp.ok).toBe(false);
    if (!dupOp.ok) expect(dupOp.error.code).toBe("DUPLICATE_OPERATION_ID");

    const badScope = transition(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: must(parseInvocationId("inv-scope"), "inv-scope"),
      reservationId: must(parseReservationId("res-scope"), "res-scope"),
      operationId: must(parseOperationId("op-scope"), "op-scope"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src-evil/secret.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 10 },
    });
    expect(badScope.ok).toBe(false);
    if (!badScope.ok) expect(badScope.error.code).toBe("SCOPE_DENIED");

    const staleVersion = transition(s, {
      kind: "TransitionGoal",
      caller: SCHEDULER,
      now: T2,
      goalId,
      expectedVersion: 99,
      toState: "paused",
    });
    expect(staleVersion.ok).toBe(false);
    if (!staleVersion.ok) expect(staleVersion.error.code).toBe("STALE_VERSION");

    const selfCertify = transition(s, {
      kind: "RecordEvaluation",
      caller: WORKER,
      now: T2,
      evaluationId: must(parseEvaluationId("eval-forged"), "eval-forged"),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [],
      summary: "I fixed it!",
      observedAt: T2,
    });
    expect(selfCertify.ok).toBe(false);
    if (!selfCertify.ok) expect(selfCertify.error.code).toBe("UNAUTHORIZED_PRINCIPAL");

    const workerClose = transition(s, {
      kind: "CloseGoal",
      caller: WORKER,
      now: T2,
      goalId,
      expectedVersion: 1,
      outcome: "partially_achieved",
      reason: "Worker trying to close goal",
    });
    expect(workerClose.ok).toBe(false);
    if (!workerClose.ok) expect(workerClose.error.code).toBe("UNAUTHORIZED_PRINCIPAL");
  });

  it("enforces child grant attenuation and cascading revocation (I02)", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const rootGrantId = must(parseGrantId("grant-root"), "grant-root");
    const childGrantId = must(parseGrantId("grant-child"), "grant-child");
    let s = setupActiveGoal();

    const capEscalation = transition(s, {
      kind: "IssueGrant",
      caller: WORKER,
      now: T1,
      grantId: childGrantId,
      goalId,
      principalId: WORKER_2.principalId,
      parentGrantId: rootGrantId,
      allowedCapabilities: ["read_file", "delete_repo"],
      allowedScopes: ["src"],
      allowedEffectClasses: ["read_only"],
      expiresAt: T_EXP,
    });
    expect(capEscalation.ok).toBe(false);
    if (!capEscalation.ok) expect(capEscalation.error.code).toBe("GRANT_ESCALATION");

    const expiryEscalation = transition(s, {
      kind: "IssueGrant",
      caller: WORKER,
      now: T1,
      grantId: childGrantId,
      goalId,
      principalId: WORKER_2.principalId,
      parentGrantId: rootGrantId,
      allowedCapabilities: ["read_file"],
      allowedScopes: ["src"],
      allowedEffectClasses: ["read_only"],
      expiresAt: T_LATE,
    });
    expect(expiryEscalation.ok).toBe(false);
    if (!expiryEscalation.ok) expect(expiryEscalation.error.code).toBe("GRANT_ESCALATION");

    s = applyOk(s, {
      kind: "IssueGrant",
      caller: WORKER,
      now: T1,
      grantId: childGrantId,
      goalId,
      principalId: WORKER_2.principalId,
      parentGrantId: rootGrantId,
      allowedCapabilities: ["read_file"],
      allowedScopes: ["src/retry-client.ts"],
      allowedEffectClasses: ["read_only"],
      expiresAt: T_EXP,
    }).nextState;

    const revoked = applyOk(s, {
      kind: "RevokeGrant",
      caller: OWNER,
      now: T2,
      grantId: rootGrantId,
    });
    expect(revoked.nextState.grants.get(rootGrantId)?.revoked).toBe(true);
    expect(revoked.nextState.grants.get(childGrantId)?.revoked).toBe(true);

    const postRevoke = transition(revoked.nextState, {
      kind: "RequestInvocation",
      caller: WORKER_2,
      now: T3,
      invocationId: must(parseInvocationId("inv-child"), "inv-child"),
      reservationId: must(parseReservationId("res-child"), "res-child"),
      operationId: must(parseOperationId("op-child"), "op-child"),
      goalId,
      grantId: childGrantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src/retry-client.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 10 },
    });
    expect(postRevoke.ok).toBe(false);
    if (!postRevoke.ok) expect(postRevoke.error.code).toBe("GRANT_INVALID");
  });

  it("holds reservations on unknown outcomes and drains cancelling goals to closed(cancelled) on reconciliation (I05, I12)", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const inv1 = must(parseInvocationId("inv-1"), "inv-1");
    const inv2 = must(parseInvocationId("inv-2"), "inv-2");
    let s = setupActiveGoal();

    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: inv1,
      reservationId: must(parseReservationId("res-1"), "res-1"),
      operationId: must(parseOperationId("op-1"), "op-1"),
      goalId,
      grantId,
      capabilityName: "write_patch",
      capabilityVersion: "0.1.0",
      resourceScope: "src/retry-client.ts",
      effectClass: "non_idempotent_write",
      estimatedCost: { unit: "micro_usd", value: 60 },
    }).nextState;

    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: inv2,
      reservationId: must(parseReservationId("res-2"), "res-2"),
      operationId: must(parseOperationId("op-2"), "op-2"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src/cache.ts",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 30 },
    }).nextState;

    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T3,
      invocationId: inv1,
    }).nextState;

    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T4,
      invocationId: inv1,
      outcome: "unknown",
      errorCode: "PROVIDER_TIMEOUT",
    }).nextState;

    const blindRetry = transition(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T4,
      invocationId: inv1,
    });
    expect(blindRetry.ok).toBe(false);
    if (!blindRetry.ok) expect(blindRetry.error.code).toBe("INVALID_TRANSITION");

    s = applyOk(s, {
      kind: "CancelGoal",
      caller: OWNER,
      now: T5,
      goalId,
      expectedVersion: 1,
      reason: "User aborted investigation",
    }).nextState;

    expect(s.goals.get(goalId)?.lifecycleState).toBe("cancelling");
    expect(s.invocations.get(inv2)?.state).toBe("cancelled");
    expect(s.grants.get(grantId)?.revoked).toBe(true);
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 0,
      heldUnknown: 60,
      overrun: 0,
    });

    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T6,
      invocationId: inv1,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 55 },
      receiptHash: "sha256-reconciled",
    }).nextState;

    expect(s.invocations.get(inv1)?.state).toBe("reconciled");
    expect(s.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(s.goals.get(goalId)?.outcome).toBe("cancelled");
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 55,
      heldUnknown: 0,
      overrun: 0,
    });
  });

  it("truthfully settles actual budget overruns on both confirmed results and unknown reconciliation, emitting deterministic violations and blocking further expenditure (Option A)", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const inv1 = must(parseInvocationId("inv-over-1"), "inv-over-1");
    const inv2 = must(parseInvocationId("inv-over-2"), "inv-over-2");
    let s = setupActiveGoal({ completionPolicy: "keep_active" });

    // Queue inv1 (40) and inv2 (40) — both strictly within cap (100).
    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: inv1,
      reservationId: must(parseReservationId("res-over-1"), "res-over-1"),
      operationId: must(parseOperationId("op-over-1"), "op-over-1"),
      goalId,
      grantId,
      capabilityName: "run_tests",
      capabilityVersion: "0.1.0",
      resourceScope: "tests",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 40 },
    }).nextState;
    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: inv2,
      reservationId: must(parseReservationId("res-over-2"), "res-over-2"),
      operationId: must(parseOperationId("op-over-2"), "op-over-2"),
      goalId,
      grantId,
      capabilityName: "write_patch",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "non_idempotent_write",
      estimatedCost: { unit: "micro_usd", value: 40 },
    }).nextState;

    // Dispatch both; inv1 confirms with actual external cost 90 (total 90 + 40 reserved = 130 > 100!).
    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T2,
      invocationId: inv1,
    }).nextState;
    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T2,
      invocationId: inv2,
    }).nextState;

    const overrun1 = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T3,
      invocationId: inv1,
      outcome: "confirmed",
      actualCost: { unit: "micro_usd", value: 90 },
      receiptHash: "sha256-over-1",
    });
    s = overrun1.nextState;

    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 40,
      settled: 90,
      heldUnknown: 0,
      overrun: 30,
    });
    expect(
      overrun1.events.some((e) => e.kind === "BudgetOverrunDetected" && e.overrunBy === 30),
    ).toBe(true);
    expect(
      overrun1.events.some(
        (e) => e.kind === "PolicyViolationRecorded" && e.violationKind === "budget_overrun",
      ),
    ).toBe(true);
    expect(deriveGoalHealth(s, goalId).status).toBe("guard_breached");
    expect(deriveGoalHealth(s, goalId).source).toBe("deterministic_policy");

    // Subsequent cost-incurring authorizations are blocked (both on micro_usd and on tool_calls).
    const blockedSpend = transition(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T3,
      invocationId: must(parseInvocationId("inv-blocked"), "inv-blocked"),
      reservationId: must(parseReservationId("res-blocked"), "res-blocked"),
      operationId: must(parseOperationId("op-blocked"), "op-blocked"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "read_only",
      estimatedCost: { unit: "tool_calls", value: 1 },
    });
    expect(blockedSpend.ok).toBe(false);
    if (!blockedSpend.ok) expect(blockedSpend.error.code).toBe("BUDGET_EXCEEDED");

    // inv2 enters unknown, then reconciles with actual external cost 60 (total settled = 150, overrun = 50) without requiring budget top-up!
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T4,
      invocationId: inv2,
      outcome: "unknown",
    }).nextState;
    const overrun2 = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T5,
      invocationId: inv2,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 60 },
      receiptHash: "sha256-over-2",
    });
    s = overrun2.nextState;

    expect(s.invocations.get(inv2)?.state).toBe("reconciled");
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 150,
      heldUnknown: 0,
      overrun: 50,
    });
    expect(
      overrun2.events.some((e) => e.kind === "BudgetOverrunDetected" && e.overrunBy === 50),
    ).toBe(true);
    expect(deriveGoalWorkAvailability(s, goalId, T5)).toBe("blocked");
    expect(listUnresolvedObligations(s, goalId).unresolvedPolicyViolations).toHaveLength(2);
  });

  it("distinguishes effect outcome from cost settlement: explicit zero releases, omitted actualCost preserves held_unknown until explicitly settled", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const invFailPaid = must(parseInvocationId("inv-fail-paid"), "inv-fail-paid");
    const invFailExplicitZero = must(parseInvocationId("inv-fail-zero"), "inv-fail-zero");
    const invFailOmitted = must(parseInvocationId("inv-fail-omitted"), "inv-fail-omitted");
    const invUnkOmitted = must(parseInvocationId("inv-unk-omitted"), "inv-unk-omitted");
    let s = setupActiveGoal();

    for (const [invId, resId, opId] of [
      [invFailPaid, "res-fp", "op-fp"],
      [invFailExplicitZero, "res-fz", "op-fz"],
      [invFailOmitted, "res-fo", "op-fo"],
      [invUnkOmitted, "res-uo", "op-uo"],
    ] as const) {
      s = applyOk(s, {
        kind: "RequestInvocation",
        caller: WORKER,
        now: T1,
        invocationId: invId,
        reservationId: must(parseReservationId(resId), resId),
        operationId: must(parseOperationId(opId), opId),
        goalId,
        grantId,
        capabilityName: "run_tests",
        capabilityVersion: "0.1.0",
        resourceScope: "tests",
        effectClass: "read_only",
        estimatedCost: { unit: "micro_usd", value: 25 },
      }).nextState;
      s = applyOk(s, {
        kind: "StartInvocationDispatch",
        caller: EXECUTOR,
        now: T2,
        invocationId: invId,
      }).nextState;
    }

    // 1. failed_known WITH positive cost settles truthfully.
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T3,
      invocationId: invFailPaid,
      outcome: "failed_known",
      actualCost: { unit: "micro_usd", value: 15 },
      errorCode: "UPSTREAM_500",
    }).nextState;
    expect(s.reservations.get(must(parseReservationId("res-fp"), "res-fp"))?.state).toBe("settled");

    // 2. failed_known WITH EXPLICIT zero cost releases reservation to 0.
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T3,
      invocationId: invFailExplicitZero,
      outcome: "failed_known",
      actualCost: { unit: "micro_usd", value: 0 },
      errorCode: "LOCAL_VALIDATION_ERR",
    }).nextState;
    expect(s.reservations.get(must(parseReservationId("res-fz"), "res-fz"))?.state).toBe(
      "released",
    );

    // 3. failed_known WITH OMITTED actualCost does NOT assume 0 — preserves held_unknown!
    const failOmitted = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T3,
      invocationId: invFailOmitted,
      outcome: "failed_known",
      errorCode: "PROVIDER_DISCONNECTED",
    });
    s = failOmitted.nextState;
    expect(s.invocations.get(invFailOmitted)?.state).toBe("failed_known");
    expect(s.reservations.get(must(parseReservationId("res-fo"), "res-fo"))?.state).toBe(
      "held_unknown",
    );
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))?.heldUnknown).toBe(25);
    const evFailOmitted = failOmitted.events[0];
    if (evFailOmitted?.kind === "InvocationResultRecorded") {
      expect(evFailOmitted.settledCost).toBeUndefined();
    }

    // Attempting to reconcile remaining held_unknown accounting WITHOUT actualCost is rejected.
    const missingCost = transition(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T4,
      invocationId: invFailOmitted,
      resolution: "not_executed",
    });
    expect(missingCost.ok).toBe(false);
    if (!missingCost.ok) expect(missingCost.error.code).toBe("INVALID_INPUT");

    // Explicitly settling invFailOmitted with positive attempt fee clears held_unknown while keeping state failed_known.
    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T4,
      invocationId: invFailOmitted,
      resolution: "not_executed",
      actualCost: { unit: "micro_usd", value: 12 },
    }).nextState;
    expect(s.invocations.get(invFailOmitted)?.state).toBe("failed_known");
    expect(s.reservations.get(must(parseReservationId("res-fo"), "res-fo"))?.state).toBe("settled");

    // 4. unknown -> reconciled("not_executed") WITH OMITTED actualCost STILL preserves held_unknown!
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T3,
      invocationId: invUnkOmitted,
      outcome: "unknown",
    }).nextState;
    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T4,
      invocationId: invUnkOmitted,
      resolution: "not_executed",
    }).nextState;
    expect(s.invocations.get(invUnkOmitted)?.state).toBe("reconciled");
    expect(s.reservations.get(must(parseReservationId("res-uo"), "res-uo"))?.state).toBe(
      "held_unknown",
    );
    expect(listUnresolvedObligations(s, goalId).heldUnknownReservations).toHaveLength(1);

    // Establishing explicit zero cost settles the remaining held_unknown reservation cleanly.
    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T5,
      invocationId: invUnkOmitted,
      resolution: "not_executed",
      actualCost: { unit: "micro_usd", value: 0 },
    }).nextState;
    expect(s.reservations.get(must(parseReservationId("res-uo"), "res-uo"))?.state).toBe(
      "released",
    );
    expect(listUnresolvedObligations(s, goalId).heldUnknownReservations).toHaveLength(0);

    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 27,
      heldUnknown: 0,
      overrun: 0,
    });
  });

  it("achieved closure with outstanding effects/held_unknown preserves visible obligations and surfaces post-close overruns without overclaiming certainty", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const invDone = must(parseInvocationId("inv-done"), "inv-done");
    const invUnk = must(parseInvocationId("inv-ach-unk"), "inv-ach-unk");
    const invUnsettled = must(parseInvocationId("inv-ach-unsettled"), "inv-ach-unsettled");
    const invDisp = must(parseInvocationId("inv-ach-disp"), "inv-ach-disp");
    const evDone = must(parseEvidenceId("ev-ach-done"), "ev-ach-done");
    let s = setupActiveGoal({ completionPolicy: "close_on_accept" });

    for (const [invId, resId, opId, cost] of [
      [invDone, "res-done", "op-done", 20],
      [invUnk, "res-au", "op-au", 40],
      [invUnsettled, "res-as", "op-as", 30],
      [invDisp, "res-ad", "op-ad", 10],
    ] as const) {
      s = applyOk(s, {
        kind: "RequestInvocation",
        caller: WORKER,
        now: T1,
        invocationId: invId,
        reservationId: must(parseReservationId(resId), resId),
        operationId: must(parseOperationId(opId), opId),
        goalId,
        grantId,
        capabilityName: "write_patch",
        capabilityVersion: "0.1.0",
        resourceScope: "src",
        effectClass: "non_idempotent_write",
        estimatedCost: { unit: "micro_usd", value: cost },
      }).nextState;
      s = applyOk(s, {
        kind: "StartInvocationDispatch",
        caller: EXECUTOR,
        now: T1,
        invocationId: invId,
      }).nextState;
    }

    // invDone confirms with explicit cost + evidence; invUnk -> unknown; invUnsettled confirms WITHOUT cost -> held_unknown; invDisp remains dispatching.
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T2,
      invocationId: invDone,
      outcome: "confirmed",
      actualCost: { unit: "micro_usd", value: 20 },
      evidence: {
        evidenceId: evDone,
        sourceKind: "test_run",
        contentHash: "sha256-pass",
        observedAt: T2,
      },
    }).nextState;
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T2,
      invocationId: invUnk,
      outcome: "unknown",
    }).nextState;
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T2,
      invocationId: invUnsettled,
      outcome: "confirmed",
    }).nextState;

    // Fresh accepted evaluation closes goal as achieved while explicitly preserving all unresolved obligations!
    const achieved = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T3,
      evaluationId: must(parseEvaluationId("eval-ach"), "eval-ach"),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evDone],
      summary: "Criteria met on visible and hidden checks.",
      observedAt: T3,
    });
    s = achieved.nextState;

    expect(s.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(s.goals.get(goalId)?.outcome).toBe("achieved");
    const closedEv = achieved.events.find((e) => e.kind === "GoalClosed");
    expect(closedEv?.kind).toBe("GoalClosed");
    if (closedEv?.kind === "GoalClosed") {
      expect(closedEv.unresolvedInvocationIds).toEqual([invUnk, invDisp]);
      expect(closedEv.heldUnknownReservationIds).toEqual([
        must(parseReservationId("res-au"), "res-au"),
        must(parseReservationId("res-as"), "res-as"),
      ]);
    }
    const obligations = listUnresolvedObligations(s, goalId);
    expect(obligations.unresolvedInvocationIds).toEqual([invUnk, invDisp]);
    expect(obligations.heldUnknownReservations.map((r) => r.reservationId)).toEqual([
      must(parseReservationId("res-au"), "res-au"),
      must(parseReservationId("res-as"), "res-as"),
    ]);

    // Confirmed invocation with held_unknown cannot be reconciled as not_executed.
    const badRes = transition(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T4,
      invocationId: invUnsettled,
      resolution: "not_executed",
      actualCost: { unit: "micro_usd", value: 0 },
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error.code).toBe("INVALID_INPUT");

    // Settling outstanding obligations post-close: invUnsettled settles at 25, invDisp settles at 10,
    // and invUnk reveals actual external cost 70 -> total 125 > cap 100 surfaces post-close budget_overrun!
    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T4,
      invocationId: invUnsettled,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 25 },
    }).nextState;
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T4,
      invocationId: invDisp,
      outcome: "confirmed",
      actualCost: { unit: "micro_usd", value: 10 },
    }).nextState;
    const postCloseOverrun = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T5,
      invocationId: invUnk,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 70 },
    });
    s = postCloseOverrun.nextState;

    expect(postCloseOverrun.events.some((e) => e.kind === "BudgetOverrunDetected")).toBe(true);
    expect(s.goals.get(goalId)?.outcome).toBe("achieved");
    expect(deriveGoalHealth(s, goalId).status).toBe("guard_breached");
    expect(listUnresolvedObligations(s, goalId).unresolvedInvocationIds).toEqual([]);
    expect(listUnresolvedObligations(s, goalId).heldUnknownReservations).toEqual([]);
    expect(listUnresolvedObligations(s, goalId).unresolvedPolicyViolations).toHaveLength(1);
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))?.overrun).toBe(25);
  });

  it("enforces direct transition() validation guards (future observedAt including fractional seconds, invalid scores, spoofed authority, enum bypasses)", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const invId = must(parseInvocationId("inv-guard"), "inv-guard");
    let s = setupActiveGoal();

    // 1. Spoofed authority field rejected directly inside transition()
    const spoofed = transition(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T1,
      evaluationId: must(parseEvaluationId("eval-spoof"), "eval-spoof"),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [],
      summary: "Spoofed field attempt",
      observedAt: T1,
      asEvaluator: true,
    } as unknown as KernelCommand);
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.error.code).toBe("SPOOFED_AUTHORITY_FIELD");

    // 2. Future observedAt (including fractional second .500Z > Z!) rejected on RecordEvaluation
    const futureEvalFrac = transition(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T0,
      evaluationId: must(parseEvaluationId("eval-future-frac"), "eval-future-frac"),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [],
      summary: "Fractional future timestamp",
      observedAt: T0_HALF,
    });
    expect(futureEvalFrac.ok).toBe(false);
    if (!futureEvalFrac.ok) expect(futureEvalFrac.error.code).toBe("INVALID_TIMESTAMP");

    // 3. Invalid score / maxScore rejected directly in transition()
    for (const [score, maxScore] of [
      [Number.NaN, 100],
      [105, 100],
      [-1, 100],
      [50, 0],
      [50, undefined],
    ] as const) {
      const badScore = transition(s, {
        kind: "RecordEvaluation",
        caller: EVALUATOR,
        now: T1,
        evaluationId: must(parseEvaluationId("eval-bad-score"), "eval-bad-score"),
        goalId,
        contractVersion: 1,
        verdict: "accepted",
        freshness: "fresh",
        guardBreached: false,
        evidenceIds: [],
        summary: "Invalid score test",
        observedAt: T1,
        ...(score !== undefined ? { score } : {}),
        ...(maxScore !== undefined ? { maxScore } : {}),
      });
      expect(badScore.ok).toBe(false);
      if (!badScore.ok) expect(badScore.error.code).toBe("INVALID_AMOUNT");
    }

    // 4. Future observedAt on RecordInvocationResult evidence rejected
    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T0,
      invocationId: invId,
      reservationId: must(parseReservationId("res-guard"), "res-guard"),
      operationId: must(parseOperationId("op-guard"), "op-guard"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 10 },
    }).nextState;
    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T0,
      invocationId: invId,
    }).nextState;

    const futureEv = transition(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T0,
      invocationId: invId,
      outcome: "confirmed",
      evidence: {
        evidenceId: must(parseEvidenceId("ev-future"), "ev-future"),
        sourceKind: "tool_receipt",
        contentHash: "sha256-future",
        observedAt: T0_HALF,
      },
    });
    expect(futureEv.ok).toBe(false);
    if (!futureEv.ok) expect(futureEv.error.code).toBe("INVALID_TIMESTAMP");

    // 5. Direct-call enum bypasses on TransitionGoal / CloseGoal / ReconcileUnknownInvocation rejected
    const badToggle = transition(s, {
      kind: "TransitionGoal",
      caller: OWNER,
      now: T1,
      goalId,
      expectedVersion: 1,
      toState: "closed" as unknown as "active",
    });
    expect(badToggle.ok).toBe(false);
    if (!badToggle.ok) expect(badToggle.error.code).toBe("INVALID_INPUT");

    const badClose = transition(s, {
      kind: "CloseGoal",
      caller: OWNER,
      now: T1,
      goalId,
      expectedVersion: 1,
      outcome: "achieved" as unknown as "failed",
      reason: "Trying to bypass independent evaluation",
    });
    expect(badClose.ok).toBe(false);
    if (!badClose.ok) expect(badClose.error.code).toBe("INVALID_INPUT");
  });

  it("enforces the complete 13-command post-close matrix while distinguishing terminal outcome from unresolved obligations and supporting idempotent RevokeGrant", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const invDisp = must(parseInvocationId("inv-disp"), "inv-disp");
    const invUnk = must(parseInvocationId("inv-unk"), "inv-unk");
    const invQueued = must(parseInvocationId("inv-q"), "inv-q");
    let s = setupActiveGoal();

    for (const [invId, resId, opId] of [
      [invDisp, "res-d", "op-d"],
      [invUnk, "res-u", "op-u"],
      [invQueued, "res-q", "op-q"],
    ] as const) {
      s = applyOk(s, {
        kind: "RequestInvocation",
        caller: WORKER,
        now: T1,
        invocationId: invId,
        reservationId: must(parseReservationId(resId), resId),
        operationId: must(parseOperationId(opId), opId),
        goalId,
        grantId,
        capabilityName: "write_patch",
        capabilityVersion: "0.1.0",
        resourceScope: "src",
        effectClass: "non_idempotent_write",
        estimatedCost: { unit: "micro_usd", value: 25 },
      }).nextState;
    }

    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T2,
      invocationId: invDisp,
    }).nextState;
    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T2,
      invocationId: invUnk,
    }).nextState;
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T2,
      invocationId: invUnk,
      outcome: "unknown",
    }).nextState;

    // Close goal while invDisp is dispatching and invUnk is unknown; invQueued is cancelled.
    s = applyOk(s, {
      kind: "CloseGoal",
      caller: EVALUATOR,
      now: T3,
      goalId,
      expectedVersion: 1,
      outcome: "partially_achieved",
      reason: "Partial deliverable accepted at deadline.",
    }).nextState;

    expect(s.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(s.goals.get(goalId)?.outcome).toBe("partially_achieved");
    expect(s.invocations.get(invQueued)?.state).toBe("cancelled");
    const beforeObligations = listUnresolvedObligations(s, goalId);
    expect(beforeObligations.unresolvedInvocationIds).toEqual([invDisp, invUnk]);
    expect(beforeObligations.heldUnknownReservations).toHaveLength(1);

    // 10 commands MUST reject on closed goal:
    const rejectedCommands: readonly [KernelCommand, string][] = [
      [
        {
          kind: "CreateGoal",
          caller: OWNER,
          now: T4,
          goalId,
          objective: "Dup",
          workspaceScope: "src",
          acceptanceRef: "grader/1",
          completionPolicy: "close_on_accept",
          budgets: [{ unit: "micro_usd", value: 50 }],
          startAsDraft: false,
        },
        "ALREADY_EXISTS",
      ],
      [
        {
          kind: "IssueGrant",
          caller: OWNER,
          now: T4,
          grantId: must(parseGrantId("grant-post"), "grant-post"),
          goalId,
          principalId: WORKER.principalId,
          allowedCapabilities: ["read_file"],
          allowedScopes: ["src"],
          allowedEffectClasses: ["read_only"],
        },
        "GOAL_NOT_EXECUTABLE",
      ],
      [
        {
          kind: "TransitionGoal",
          caller: OWNER,
          now: T4,
          goalId,
          expectedVersion: 2,
          toState: "active",
        },
        "INVALID_TRANSITION",
      ],
      [
        {
          kind: "RequestInvocation",
          caller: WORKER,
          now: T4,
          invocationId: must(parseInvocationId("inv-post"), "inv-post"),
          reservationId: must(parseReservationId("res-post"), "res-post"),
          operationId: must(parseOperationId("op-post"), "op-post"),
          goalId,
          grantId,
          capabilityName: "read_file",
          capabilityVersion: "0.1.0",
          resourceScope: "src",
          effectClass: "read_only",
          estimatedCost: { unit: "micro_usd", value: 5 },
        },
        "GOAL_NOT_EXECUTABLE",
      ],
      [
        {
          kind: "StartInvocationDispatch",
          caller: EXECUTOR,
          now: T4,
          invocationId: invQueued,
        },
        "INVALID_TRANSITION",
      ],
      [
        {
          kind: "PublishDeliverable",
          caller: WORKER,
          now: T4,
          deliverableId: must(parseDeliverableId("deliv-post"), "deliv-post"),
          goalId,
          artifactHash: "sha256-late",
          evidenceIds: [],
        },
        "GOAL_NOT_EXECUTABLE",
      ],
      [
        {
          kind: "ReportAdvisory",
          caller: WORKER,
          now: T4,
          advisoryId: must(parseAdvisoryId("adv-post"), "adv-post"),
          goalId,
          severity: "at_risk",
          summary: "Late concern",
          evidenceIds: [],
        },
        "INVALID_TRANSITION",
      ],
      [
        {
          kind: "RecordEvaluation",
          caller: EVALUATOR,
          now: T4,
          evaluationId: must(parseEvaluationId("eval-post"), "eval-post"),
          goalId,
          contractVersion: 1,
          verdict: "accepted",
          freshness: "fresh",
          guardBreached: false,
          evidenceIds: [],
          summary: "Late eval",
          observedAt: T4,
        },
        "INVALID_TRANSITION",
      ],
      [
        {
          kind: "CloseGoal",
          caller: OWNER,
          now: T4,
          goalId,
          expectedVersion: 2,
          outcome: "failed",
          reason: "Re-closing",
        },
        "INVALID_TRANSITION",
      ],
      [
        {
          kind: "CancelGoal",
          caller: OWNER,
          now: T4,
          goalId,
          expectedVersion: 2,
          reason: "Cancelling closed goal",
        },
        "INVALID_TRANSITION",
      ],
    ];
    for (const [cmd, expectedCode] of rejectedCommands) {
      const res = transition(s, cmd);
      expect(res.ok, `Expected ${cmd.kind} to be rejected post-close`).toBe(false);
      if (!res.ok) expect(res.error.code, cmd.kind).toBe(expectedCode);
    }

    // 3 permitted post-close commands:
    // (1) Idempotent administrative RevokeGrant (returns grantIds: []; unauthorized caller still rejected)
    const unauthRevoke = transition(s, {
      kind: "RevokeGrant",
      caller: WORKER_2,
      now: T4,
      grantId,
    });
    expect(unauthRevoke.ok).toBe(false);
    if (!unauthRevoke.ok) expect(unauthRevoke.error.code).toBe("UNAUTHORIZED_PRINCIPAL");

    const idempotentRevoke = applyOk(s, {
      kind: "RevokeGrant",
      caller: OWNER,
      now: T4,
      grantId,
    });
    expect(idempotentRevoke.events).toEqual([
      { kind: "GrantRevoked", grantIds: [], goalId, at: T4 },
    ]);
    s = idempotentRevoke.nextState;

    // (2) RecordInvocationResult settles already-dispatching obligation
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T4,
      invocationId: invDisp,
      outcome: "confirmed",
      actualCost: { unit: "micro_usd", value: 20 },
    }).nextState;

    // (3) ReconcileUnknownInvocation settles already-unknown obligation
    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T5,
      invocationId: invUnk,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 18 },
    }).nextState;

    const afterObligations = listUnresolvedObligations(s, goalId);
    expect(afterObligations.unresolvedInvocationIds).toEqual([]);
    expect(afterObligations.heldUnknownReservations).toEqual([]);
    expect(s.goals.get(goalId)?.outcome).toBe("partially_achieved");
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))?.settled).toBe(38);
  });

  it("drains draft -> cancelling -> closed and paused -> cancelling -> closed cleanly", () => {
    const goalId = must(parseGoalId("goal-seed-1"), "goalId");
    const grantId = must(parseGrantId("grant-root"), "grant-root");
    const invDraft = must(parseInvocationId("inv-draft"), "inv-draft");

    // Path 1: draft -> cancelling -> closed
    let sDraft = setupActiveGoal({ startAsDraft: true });
    sDraft = applyOk(sDraft, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: invDraft,
      reservationId: must(parseReservationId("res-draft"), "res-draft"),
      operationId: must(parseOperationId("op-draft"), "op-draft"),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 10 },
    }).nextState;
    sDraft = applyOk(sDraft, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T1,
      invocationId: invDraft,
    }).nextState;
    sDraft = applyOk(sDraft, {
      kind: "CancelGoal",
      caller: OWNER,
      now: T2,
      goalId,
      expectedVersion: 1,
      reason: "Cancel draft while read_only probe in flight",
    }).nextState;
    expect(sDraft.goals.get(goalId)?.lifecycleState).toBe("cancelling");

    // Confirmed without actualCost preserves held_unknown -> cancelling does NOT prematurely close!
    sDraft = applyOk(sDraft, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T3,
      invocationId: invDraft,
      outcome: "confirmed",
    }).nextState;
    expect(sDraft.goals.get(goalId)?.lifecycleState).toBe("cancelling");

    // Settling explicit cost clears held_unknown and drains cancelling -> closed (cancelled).
    sDraft = applyOk(sDraft, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T4,
      invocationId: invDraft,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 10 },
    }).nextState;
    expect(sDraft.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(sDraft.goals.get(goalId)?.outcome).toBe("cancelled");

    // Path 2: paused -> cancelling -> closed
    const invPaused = must(parseInvocationId("inv-paused"), "inv-paused");
    let sPaused = setupActiveGoal();
    sPaused = applyOk(sPaused, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: invPaused,
      reservationId: must(parseReservationId("res-paused"), "res-paused"),
      operationId: must(parseOperationId("op-paused"), "op-paused"),
      goalId,
      grantId,
      capabilityName: "write_patch",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "non_idempotent_write",
      estimatedCost: { unit: "micro_usd", value: 20 },
    }).nextState;
    sPaused = applyOk(sPaused, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T1,
      invocationId: invPaused,
    }).nextState;
    sPaused = applyOk(sPaused, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T2,
      invocationId: invPaused,
      outcome: "unknown",
    }).nextState;
    sPaused = applyOk(sPaused, {
      kind: "TransitionGoal",
      caller: OWNER,
      now: T3,
      goalId,
      expectedVersion: 1,
      toState: "paused",
    }).nextState;
    sPaused = applyOk(sPaused, {
      kind: "CancelGoal",
      caller: OWNER,
      now: T4,
      goalId,
      expectedVersion: 2,
      reason: "Cancel paused goal with unknown effect",
    }).nextState;
    expect(sPaused.goals.get(goalId)?.lifecycleState).toBe("cancelling");

    sPaused = applyOk(sPaused, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T5,
      invocationId: invPaused,
      resolution: "not_executed",
      actualCost: { unit: "micro_usd", value: 0 },
    }).nextState;
    expect(sPaused.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(sPaused.goals.get(goalId)?.outcome).toBe("cancelled");
  });

  it("detects AST purity, dependency direction, and runtime-logic classification accurately", () => {
    const pureTypes = analyzeKernelSource(
      "src/kernel/types.ts",
      'export const STATES = ["a", "b"] as const;\nexport type State = (typeof STATES)[number];\n',
    );
    expect(pureTypes.hasRuntimeLogic).toBe(false);
    expect(pureTypes.violations).toEqual([]);

    const hiddenHelper = analyzeKernelSource(
      "src/kernel/types.ts",
      "export type X = string;\nexport function sneaky(a: string) { return a; }\n",
    );
    expect(hiddenHelper.hasRuntimeLogic).toBe(true);

    const deterministicDate = analyzeKernelSource(
      "src/core/ids.ts",
      "export function parse(ms: number) { return new Date(ms).toISOString(); }\n",
    );
    expect(deterministicDate.hasRuntimeLogic).toBe(true);
    expect(deterministicDate.violations).toEqual([]);

    const badPurity = analyzeKernelSource(
      "src/core/bad.ts",
      [
        'import { readFileSync } from "node:fs";',
        'import { transition } from "../kernel/transition.js";',
        "export function evil() {",
        "  const a = new Date();",
        "  const b = Date.now();",
        "  const c = Math.random();",
        "  const d = performance.now();",
        "  const e = crypto.randomUUID();",
        "  const f = process.env.SECRET;",
        "  const g = globalThis;",
        "  setTimeout(() => {}, 1);",
        "  return [readFileSync, transition, a, b, c, d, e, f, g];",
        "}",
      ].join("\n"),
    );
    expect(badPurity.violations.length).toBeGreaterThanOrEqual(9);
  });

  it("passes the automated kernel size budget and pure-dependency boundary check", () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const report = runKernelCheck(repoRoot);
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.totalNonblankLines).toBeGreaterThan(0);
    expect(report.totalNonblankLines).toBeLessThanOrEqual(report.ceiling);
  });
});
