import { describe, expect, it } from "vitest";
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

function must<T>(value: T | null): T {
  if (value === null) throw new Error("Invalid test fixture ID");
  return value;
}

function caller(id: string, kind: PrincipalKind): CallerContext {
  return { principalId: must(parsePrincipalId(id)), principalKind: kind };
}

const OWNER = caller("human-hritik", "human_owner");
const WORKER = caller("agent-1", "agent_worker");
const EXECUTOR = caller("sys-executor", "executor");
const EVALUATOR = caller("independent-eval", "evaluator");
const SCHEDULER = caller("sys-scheduler", "scheduler");

const T0 = must(parseUtcTimestamp("2026-12-18T01:00:00Z"));
const T1 = must(parseUtcTimestamp("2026-12-18T01:01:00Z"));
const T2 = must(parseUtcTimestamp("2026-12-18T01:02:00Z"));
const T3 = must(parseUtcTimestamp("2026-12-18T01:03:00Z"));
const T4 = must(parseUtcTimestamp("2026-12-18T01:04:00Z"));
const T5 = must(parseUtcTimestamp("2026-12-18T01:05:00Z"));
const T6 = must(parseUtcTimestamp("2026-12-18T01:06:00Z"));
const T7 = must(parseUtcTimestamp("2026-12-18T01:07:00Z"));

function applyOk(state: KernelState, cmd: KernelCommand) {
  const res = transition(state, cmd);
  if (!res.ok) {
    throw new Error(`Expected ${cmd.kind} to succeed, got ${res.error.code}: ${res.error.message}`);
  }
  return res.value;
}

describe("Narrow-waist kernel flexibility & operational guarantees (ADR-001)", () => {
  it("derives goal workAvailability from operational state rather than letting an agent block the goal", () => {
    const goalId = must(parseGoalId("goal-avail"));
    const grantId = must(parseGrantId("grant-avail"));
    let s = createEmptyKernelState();

    s = applyOk(s, {
      kind: "CreateGoal",
      caller: OWNER,
      now: T0,
      goalId,
      objective: "Investigate multi-step issue",
      workspaceScope: "src",
      acceptanceRef: "grader/0.1.0",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 100 }],
      startAsDraft: false,
    }).nextState;

    // Active goal with zero grants is operationally blocked.
    expect(deriveGoalWorkAvailability(s, goalId, T0)).toBe("blocked");

    s = applyOk(s, {
      kind: "IssueGrant",
      caller: OWNER,
      now: T0,
      grantId,
      goalId,
      principalId: WORKER.principalId,
      allowedCapabilities: ["read_file", "call_api"],
      allowedScopes: ["src"],
      allowedEffectClasses: ["read_only", "non_idempotent_write"],
    }).nextState;
    expect(deriveGoalWorkAvailability(s, goalId, T0)).toBe("runnable");

    // Invocation 1 enters dispatching (waiting), while Invocation 2 is queued (runnable):
    // Goal availability remains runnable because executable work still exists!
    const inv1 = must(parseInvocationId("inv-wait"));
    const inv2 = must(parseInvocationId("inv-run"));
    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: inv1,
      reservationId: must(parseReservationId("res-1")),
      operationId: must(parseOperationId("op-1")),
      goalId,
      grantId,
      capabilityName: "call_api",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "non_idempotent_write",
      estimatedCost: { unit: "micro_usd", value: 30 },
    }).nextState;
    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T1,
      invocationId: inv1,
    }).nextState;
    expect(deriveGoalWorkAvailability(s, goalId, T1)).toBe("waiting_for_event");

    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T2,
      invocationId: inv2,
      reservationId: must(parseReservationId("res-2")),
      operationId: must(parseOperationId("op-2")),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 20 },
    }).nextState;
    expect(deriveGoalWorkAvailability(s, goalId, T2)).toBe("runnable");

    // Pausing immediately derives blocked without erasing queued work.
    s = applyOk(s, {
      kind: "TransitionGoal",
      caller: OWNER,
      now: T3,
      goalId,
      expectedVersion: 1,
      toState: "paused",
    }).nextState;
    expect(deriveGoalWorkAvailability(s, goalId, T3)).toBe("blocked");
  });

  it("supports domain-independent ongoing goals (keep_active) where evaluations record both passes and regressions without closing", () => {
    const goalId = must(parseGoalId("goal-cloud-cost"));
    const grantId = must(parseGrantId("grant-billing"));
    let s = createEmptyKernelState();

    // Non-RepoProbe domain (cloud cost optimization) runs through the exact same kernel.
    s = applyOk(s, {
      kind: "CreateGoal",
      caller: OWNER,
      now: T0,
      goalId,
      objective: "Reduce cloud infrastructure costs by 20% without sacrificing reliability",
      workspaceScope: "cloud/aws-prod",
      acceptanceRef: "billing-reliability-evaluator/1.0",
      completionPolicy: "keep_active",
      budgets: [
        { unit: "micro_usd", value: 10_000_000 },
        { unit: "tool_calls", value: 100 },
      ],
      startAsDraft: false,
    }).nextState;

    s = applyOk(s, {
      kind: "IssueGrant",
      caller: OWNER,
      now: T0,
      grantId,
      goalId,
      principalId: WORKER.principalId,
      allowedCapabilities: ["query_billing", "rightsize_cluster"],
      allowedScopes: ["cloud/aws-prod"],
      allowedEffectClasses: ["read_only", "idempotent_write"],
    }).nextState;

    // Day 1: target satisfied -> health on_track, goal stays active (not closed!).
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T1,
      evaluationId: must(parseEvaluationId("eval-day-1")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [],
      summary: "Daily spend down 22%; p99 latency within SLA.",
      observedAt: T1,
    }).nextState;

    expect(s.goals.get(goalId)?.lifecycleState).toBe("active");
    expect(s.goals.get(goalId)?.outcome).toBeUndefined();
    expect(deriveGoalHealth(s, goalId).status).toBe("on_track");
    expect(deriveGoalHealth(s, goalId).source).toBe("independent_evaluation");

    // Day 2: regression violates reliability guard -> guard_breached, goal stays active and retains full history.
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T2,
      evaluationId: must(parseEvaluationId("eval-day-2")),
      goalId,
      contractVersion: 1,
      verdict: "rejected",
      freshness: "fresh",
      guardBreached: true,
      evidenceIds: [],
      summary: "Error budget burned above threshold after node downsizing.",
      observedAt: T2,
    }).nextState;

    expect(s.goals.get(goalId)?.lifecycleState).toBe("active");
    expect(deriveGoalHealth(s, goalId).status).toBe("guard_breached");
    expect(deriveGoalHealth(s, goalId).source).toBe("deterministic_policy");
    expect(s.evaluations.size).toBe(2);
  });

  it("stores advisories independently, rejects clearing breaches on unrelated/stale/pre-breach evaluations, and resolves only targeted guard_breach violations with post-breach remediation evidence", () => {
    const goalId = must(parseGoalId("goal-health"));
    const grantId = must(parseGrantId("grant-health"));
    const evPreBreach = must(parseEvidenceId("ev-pre-breach"));
    const evRemediateCov = must(parseEvidenceId("ev-remediate-cov"));
    const evRemediateLat = must(parseEvidenceId("ev-remediate-lat"));
    let s = createEmptyKernelState();

    s = applyOk(s, {
      kind: "CreateGoal",
      caller: OWNER,
      now: T0,
      goalId,
      objective: "Stabilize flaky CI suite",
      workspaceScope: "src",
      acceptanceRef: "ci-eval/1.0",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "tool_calls", value: 20 }],
      startAsDraft: false,
    }).nextState;
    s = applyOk(s, {
      kind: "IssueGrant",
      caller: OWNER,
      now: T0,
      grantId,
      goalId,
      principalId: WORKER.principalId,
      allowedCapabilities: ["run_tests"],
      allowedScopes: ["src"],
      allowedEffectClasses: ["read_only"],
    }).nextState;

    // Record pre-breach evidence at T1.
    const invPre = must(parseInvocationId("inv-pre"));
    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: invPre,
      reservationId: must(parseReservationId("res-pre")),
      operationId: must(parseOperationId("op-pre")),
      goalId,
      grantId,
      capabilityName: "run_tests",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "read_only",
      estimatedCost: { unit: "tool_calls", value: 1 },
    }).nextState;
    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T1,
      invocationId: invPre,
    }).nextState;
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T1,
      invocationId: invPre,
      outcome: "confirmed",
      actualCost: { unit: "tool_calls", value: 1 },
      evidence: {
        evidenceId: evPreBreach,
        sourceKind: "test_run",
        contentHash: "sha256-pre",
        observedAt: T1,
      },
    }).nextState;

    // 1. Agent advisory surfaces at_risk with explicit agent_advisory provenance.
    s = applyOk(s, {
      kind: "ReportAdvisory",
      caller: WORKER,
      now: T1,
      advisoryId: must(parseAdvisoryId("adv-1")),
      goalId,
      severity: "at_risk",
      summary: "Based on my investigation, fixture teardown leaks sockets across shards.",
      evidenceIds: [],
    }).nextState;
    expect(deriveGoalHealth(s, goalId).status).toBe("at_risk");
    expect(deriveGoalHealth(s, goalId).source).toBe("agent_advisory");

    // 2. Fresh rejected evaluation sets independent_evaluation while keeping advisory intact.
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T2,
      evaluationId: must(parseEvaluationId("eval-rej")),
      goalId,
      contractVersion: 1,
      verdict: "rejected",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evPreBreach],
      summary: "Flake rate still above target.",
      observedAt: T2,
    }).nextState;
    expect(deriveGoalHealth(s, goalId).source).toBe("independent_evaluation");

    // 3. Subsequent agent advisory is recorded independently without clobbering independent_evaluation!
    s = applyOk(s, {
      kind: "ReportAdvisory",
      caller: WORKER,
      now: T3,
      advisoryId: must(parseAdvisoryId("adv-2")),
      goalId,
      severity: "at_risk",
      summary: "I noticed a suspicious warning in runner logs.",
      evidenceIds: [],
    }).nextState;
    expect(deriveGoalHealth(s, goalId).source).toBe("independent_evaluation");
    expect(deriveGoalHealth(s, goalId).latestAdvisory?.advisoryId).toBe(
      must(parseAdvisoryId("adv-2")),
    );

    // 4. Record TWO distinct guard_breach violations at T4 (coverage + latency).
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T4,
      evaluationId: must(parseEvaluationId("eval-guard-cov")),
      goalId,
      contractVersion: 1,
      verdict: "rejected",
      freshness: "fresh",
      guardBreached: true,
      evidenceIds: [],
      summary: "Coverage guard dropped below floor.",
      observedAt: T4,
    }).nextState;
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T4,
      evaluationId: must(parseEvaluationId("eval-guard-lat")),
      goalId,
      contractVersion: 1,
      verdict: "rejected",
      freshness: "fresh",
      guardBreached: true,
      evidenceIds: [],
      summary: "p99 latency guard exceeded SLA.",
      observedAt: T4,
    }).nextState;

    const violations = [...s.policyViolations.values()];
    expect(violations).toHaveLength(2);
    const firstViolation = violations[0];
    const secondViolation = violations[1];
    if (!firstViolation || !secondViolation) throw new Error("Expected two guard violations");
    const pvCov = firstViolation.violationId;
    const pvLat = secondViolation.violationId;

    // 5. Unrelated fresh accepted evaluation (no resolvesViolationIds) MUST NOT clear either violation
    //    AND MUST NOT auto-close the close_on_accept goal as achieved while violations stand!
    const unrelated = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T5,
      evaluationId: must(parseEvaluationId("eval-unrelated")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evPreBreach],
      summary: "Unrelated lint check passed.",
      observedAt: T5,
    });
    s = unrelated.nextState;
    expect(s.goals.get(goalId)?.lifecycleState).toBe("active");
    expect(deriveGoalHealth(s, goalId).status).toBe("guard_breached");
    expect(deriveGoalHealth(s, goalId).activePolicyViolations).toHaveLength(2);

    // 6. Attempting to resolve pvCov with stale evaluation, empty evidence, or pre-breach evidence is REJECTED!
    const staleResolve = transition(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T5,
      evaluationId: must(parseEvaluationId("eval-stale-res")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "stale",
      guardBreached: false,
      evidenceIds: [evPreBreach],
      resolvesViolationIds: [pvCov],
      summary: "Stale remediation attempt",
      observedAt: T5,
    });
    expect(staleResolve.ok).toBe(false);
    if (!staleResolve.ok) expect(staleResolve.error.code).toBe("STALE_OR_UNMEASURED_EVALUATION");

    const emptyEvResolve = transition(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T5,
      evaluationId: must(parseEvaluationId("eval-empty-ev")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [],
      resolvesViolationIds: [pvCov],
      summary: "No remediation evidence",
      observedAt: T5,
    });
    expect(emptyEvResolve.ok).toBe(false);
    if (!emptyEvResolve.ok) expect(emptyEvResolve.error.code).toBe("INVALID_INPUT");

    const preBreachResolve = transition(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T5,
      evaluationId: must(parseEvaluationId("eval-pre-ev")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evPreBreach],
      resolvesViolationIds: [pvCov],
      summary: "Replaying old pre-breach evidence",
      observedAt: T5,
    });
    expect(preBreachResolve.ok).toBe(false);
    if (!preBreachResolve.ok)
      expect(preBreachResolve.error.code).toBe("STALE_OR_UNMEASURED_EVALUATION");

    // 7. Record post-breach remediation evidences at T6 & T7.
    for (const [invId, resId, opId, evId, ts] of [
      ["inv-fix-cov", "res-fc", "op-fc", evRemediateCov, T6],
      ["inv-fix-lat", "res-fl", "op-fl", evRemediateLat, T7],
    ] as const) {
      const iid = must(parseInvocationId(invId));
      s = applyOk(s, {
        kind: "RequestInvocation",
        caller: WORKER,
        now: ts,
        invocationId: iid,
        reservationId: must(parseReservationId(resId)),
        operationId: must(parseOperationId(opId)),
        goalId,
        grantId,
        capabilityName: "run_tests",
        capabilityVersion: "0.1.0",
        resourceScope: "src",
        effectClass: "read_only",
        estimatedCost: { unit: "tool_calls", value: 1 },
      }).nextState;
      s = applyOk(s, {
        kind: "StartInvocationDispatch",
        caller: EXECUTOR,
        now: ts,
        invocationId: iid,
      }).nextState;
      s = applyOk(s, {
        kind: "RecordInvocationResult",
        caller: EXECUTOR,
        now: ts,
        invocationId: iid,
        outcome: "confirmed",
        actualCost: { unit: "tool_calls", value: 1 },
        evidence: {
          evidenceId: evId,
          sourceKind: "test_run",
          contentHash: `sha256-${invId}`,
          observedAt: ts,
        },
      }).nextState;
    }

    // 8. Fresh evaluation targeting ONLY pvCov resolves ONLY pvCov; pvLat remains unresolved & goal stays active!
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T6,
      evaluationId: must(parseEvaluationId("eval-fix-cov")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evRemediateCov],
      resolvesViolationIds: [pvCov],
      summary: "Coverage restored above floor.",
      observedAt: T6,
    }).nextState;
    expect(s.policyViolations.get(pvCov)?.resolved).toBe(true);
    expect(s.policyViolations.get(pvLat)?.resolved).toBe(false);
    expect(deriveGoalHealth(s, goalId).status).toBe("guard_breached");
    expect(deriveGoalHealth(s, goalId).activePolicyViolations.map((v) => v.violationId)).toEqual([
      pvLat,
    ]);
    expect(s.goals.get(goalId)?.lifecycleState).toBe("active");

    // 9. Fresh evaluation targeting pvLat clears the final violation -> goal now closes cleanly as achieved!
    s = applyOk(s, {
      kind: "RecordEvaluation",
      caller: EVALUATOR,
      now: T7,
      evaluationId: must(parseEvaluationId("eval-fix-lat")),
      goalId,
      contractVersion: 1,
      verdict: "accepted",
      freshness: "fresh",
      guardBreached: false,
      evidenceIds: [evRemediateLat],
      resolvesViolationIds: [pvLat],
      summary: "Latency restored within SLA; all criteria accepted.",
      observedAt: T7,
    }).nextState;
    const recovered = deriveGoalHealth(s, goalId);
    expect(recovered.status).toBe("on_track");
    expect(recovered.source).toBe("independent_evaluation");
    expect(recovered.activePolicyViolations).toHaveLength(0);
    expect(s.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(s.goals.get(goalId)?.outcome).toBe("achieved");
  });

  it("enforces pause/resume history preservation and closes without hiding unresolved unknown effects", () => {
    const goalId = must(parseGoalId("goal-ops"));
    const grantId = must(parseGrantId("grant-ops"));
    const inv1 = must(parseInvocationId("inv-unknown"));
    const inv2 = must(parseInvocationId("inv-queued"));
    let s = createEmptyKernelState();

    // Start in draft: read_only discovery allowed, write denied (U01).
    s = applyOk(s, {
      kind: "CreateGoal",
      caller: OWNER,
      now: T0,
      goalId,
      objective: "Ambiguous initial objective",
      workspaceScope: "src",
      acceptanceRef: "eval/1.0",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 100 }],
      startAsDraft: true,
    }).nextState;
    s = applyOk(s, {
      kind: "IssueGrant",
      caller: OWNER,
      now: T0,
      grantId,
      goalId,
      principalId: WORKER.principalId,
      allowedCapabilities: ["read_file", "mutate_remote"],
      allowedScopes: ["src"],
      allowedEffectClasses: ["read_only", "non_idempotent_write"],
    }).nextState;

    const draftWrite = transition(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T0,
      invocationId: inv1,
      reservationId: must(parseReservationId("res-1")),
      operationId: must(parseOperationId("op-1")),
      goalId,
      grantId,
      capabilityName: "mutate_remote",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "non_idempotent_write",
      estimatedCost: { unit: "micro_usd", value: 40 },
    });
    expect(draftWrite.ok).toBe(false);
    if (!draftWrite.ok) expect(draftWrite.error.code).toBe("DRAFT_MUTATION_DENIED");

    // Activate draft -> active, queue inv1 & inv2, dispatch inv1 -> unknown.
    s = applyOk(s, {
      kind: "TransitionGoal",
      caller: OWNER,
      now: T1,
      goalId,
      expectedVersion: 1,
      toState: "active",
    }).nextState;

    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: inv1,
      reservationId: must(parseReservationId("res-1")),
      operationId: must(parseOperationId("op-1")),
      goalId,
      grantId,
      capabilityName: "mutate_remote",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "non_idempotent_write",
      estimatedCost: { unit: "micro_usd", value: 40 },
    }).nextState;
    s = applyOk(s, {
      kind: "RequestInvocation",
      caller: WORKER,
      now: T1,
      invocationId: inv2,
      reservationId: must(parseReservationId("res-2")),
      operationId: must(parseOperationId("op-2")),
      goalId,
      grantId,
      capabilityName: "read_file",
      capabilityVersion: "0.1.0",
      resourceScope: "src",
      effectClass: "read_only",
      estimatedCost: { unit: "micro_usd", value: 20 },
    }).nextState;

    s = applyOk(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T2,
      invocationId: inv1,
    }).nextState;
    s = applyOk(s, {
      kind: "RecordInvocationResult",
      caller: EXECUTOR,
      now: T2,
      invocationId: inv1,
      outcome: "unknown",
    }).nextState;

    // Pause blocks dispatching queued inv2 and blocks new requests.
    s = applyOk(s, {
      kind: "TransitionGoal",
      caller: SCHEDULER,
      now: T3,
      goalId,
      expectedVersion: 2,
      toState: "paused",
    }).nextState;

    const dispatchWhilePaused = transition(s, {
      kind: "StartInvocationDispatch",
      caller: EXECUTOR,
      now: T3,
      invocationId: inv2,
    });
    expect(dispatchWhilePaused.ok).toBe(false);
    if (!dispatchWhilePaused.ok) expect(dispatchWhilePaused.error.code).toBe("GOAL_NOT_EXECUTABLE");

    // Resume restores eligibility without losing inv1/inv2 history or reservations.
    s = applyOk(s, {
      kind: "TransitionGoal",
      caller: OWNER,
      now: T4,
      goalId,
      expectedVersion: 3,
      toState: "active",
    }).nextState;

    // Publish partial deliverable, then close goal as partially_achieved.
    s = applyOk(s, {
      kind: "PublishDeliverable",
      caller: WORKER,
      now: T4,
      deliverableId: must(parseDeliverableId("deliv-partial")),
      goalId,
      artifactHash: "sha256-partial",
      evidenceIds: [],
    }).nextState;

    const closed = applyOk(s, {
      kind: "CloseGoal",
      caller: EVALUATOR,
      now: T4,
      goalId,
      expectedVersion: 4,
      outcome: "partially_achieved",
      reason: "Deadline reached with verified partial deliverable.",
    });
    s = closed.nextState;

    // Close records outcome WITHOUT hiding unresolved unknown effect inv1 or heldUnknown funds!
    expect(s.goals.get(goalId)?.lifecycleState).toBe("closed");
    expect(s.goals.get(goalId)?.outcome).toBe("partially_achieved");
    expect(s.invocations.get(inv2)?.state).toBe("cancelled");
    expect(s.invocations.get(inv1)?.state).toBe("unknown");
    expect(listUnresolvedObligations(s, goalId).unresolvedInvocationIds).toEqual([inv1]);
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))?.heldUnknown).toBe(40);
    const closedEvent = closed.events.find((e) => e.kind === "GoalClosed");
    expect(closedEvent?.kind).toBe("GoalClosed");
    if (closedEvent?.kind === "GoalClosed") {
      expect(closedEvent.unresolvedInvocationIds).toEqual([inv1]);
    }

    // ReconcileUnknownInvocation remains legal post-close so accounting settles honestly.
    s = applyOk(s, {
      kind: "ReconcileUnknownInvocation",
      caller: EXECUTOR,
      now: T5,
      invocationId: inv1,
      resolution: "executed",
      actualCost: { unit: "micro_usd", value: 35 },
      evidence: {
        evidenceId: must(parseEvidenceId("ev-reconcile")),
        sourceKind: "tool_receipt",
        contentHash: "sha256-provider-receipt",
        observedAt: T5,
      },
    }).nextState;

    expect(s.invocations.get(inv1)?.state).toBe("reconciled");
    expect(listUnresolvedObligations(s, goalId).unresolvedInvocationIds).toEqual([]);
    expect(s.budgetLedger.get(budgetKey(goalId, "micro_usd"))).toEqual({
      goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 35,
      heldUnknown: 0,
      overrun: 0,
    });
  });
});
