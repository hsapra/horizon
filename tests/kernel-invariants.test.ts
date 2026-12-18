import { describe, expect, it } from "vitest";
import {
  compareUtcTimestamps,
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
import { isTerminalGoalState } from "../src/core/transitions.js";
import type {
  CallerContext,
  CapabilityEffectClass,
  EvaluationVerdict,
  GoalLifecycleState,
  GoalOutcome,
  Grant,
  MeasurementFreshness,
} from "../src/core/types.js";
import {
  budgetKey,
  contractKey,
  createEmptyKernelState,
  deriveGoalHealth,
  deriveGoalWorkAvailability,
  getUnresolvedPolicyViolations,
  isGrantActive,
  listUnresolvedObligations,
} from "../src/kernel/state.js";
import { transition } from "../src/kernel/transition.js";
import type { KernelCommand, KernelState } from "../src/kernel/types.js";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  const idx = Math.floor(rng() * list.length);
  const item = list[idx];
  if (item === undefined) throw new Error("Cannot pick from empty list");
  return item;
}

function must<T>(value: T | null): T {
  if (value === null) throw new Error("Unexpected invalid fixture ID");
  return value;
}

function snapshotKernelState(state: Readonly<KernelState>): string {
  return JSON.stringify([
    [...state.goals.entries()],
    [...state.contracts.entries()],
    [...state.grants.entries()],
    [...state.invocations.entries()],
    [...state.invocationsByOperationKey.entries()],
    [...state.reservations.entries()],
    [...state.budgetLedger.entries()],
    [...state.evidences.entries()],
    [...state.deliverables.entries()],
    [...state.evaluations.entries()],
    [...state.advisories.entries()],
    [...state.policyViolations.entries()],
  ]);
}

function assertAllStateInvariants(
  state: Readonly<KernelState>,
  previousClosedGoals: ReadonlyMap<string, { readonly outcome: GoalOutcome | undefined }>,
  previousGoalVersions: ReadonlyMap<string, number>,
  seed: number,
  step: number,
): void {
  const ctx = `[seed=${seed} step=${step}]`;

  // I03: Exact integer budget ledger accounting + truthful overrun tracking.
  const activeSums = new Map<string, number>();
  const settledSums = new Map<string, number>();
  const unknownSums = new Map<string, number>();

  for (const res of state.reservations.values()) {
    const key = budgetKey(res.goalId, res.reserved.unit);
    if (res.state === "active") {
      activeSums.set(key, (activeSums.get(key) ?? 0) + res.reserved.value);
    } else if (res.state === "held_unknown") {
      unknownSums.set(key, (unknownSums.get(key) ?? 0) + res.reserved.value);
    } else if (res.state === "settled" || res.state === "released") {
      settledSums.set(key, (settledSums.get(key) ?? 0) + (res.settled?.value ?? 0));
    }
  }

  for (const [key, entry] of state.budgetLedger.entries()) {
    expect(Number.isSafeInteger(entry.cap) && entry.cap >= 0, ctx).toBe(true);
    expect(Number.isSafeInteger(entry.reserved) && entry.reserved >= 0, ctx).toBe(true);
    expect(Number.isSafeInteger(entry.settled) && entry.settled >= 0, ctx).toBe(true);
    expect(Number.isSafeInteger(entry.heldUnknown) && entry.heldUnknown >= 0, ctx).toBe(true);
    expect(Number.isSafeInteger(entry.overrun) && entry.overrun >= 0, ctx).toBe(true);
    expect(entry.reserved, ctx).toBe(activeSums.get(key) ?? 0);
    expect(entry.settled, ctx).toBe(settledSums.get(key) ?? 0);
    expect(entry.heldUnknown, ctx).toBe(unknownSums.get(key) ?? 0);

    const committed = entry.reserved + entry.settled + entry.heldUnknown;
    expect(entry.overrun, ctx).toBe(Math.max(0, committed - entry.cap));
    if (entry.overrun > 0) {
      expect(
        getUnresolvedPolicyViolations(state, entry.goalId, "budget_overrun").length,
        ctx,
      ).toBeGreaterThan(0);
      expect(deriveGoalHealth(state, entry.goalId).status, ctx).toBe("guard_breached");
      expect(deriveGoalHealth(state, entry.goalId).source, ctx).toBe("deterministic_policy");
    }
  }

  // I02: Child grant attenuation & cascading revocation.
  for (const grant of state.grants.values()) {
    if (!grant.parentGrantId) continue;
    const parent = state.grants.get(grant.parentGrantId);
    expect(parent, ctx).toBeDefined();
    if (!parent) continue;

    expect(grant.goalId, ctx).toBe(parent.goalId);
    if (parent.revoked) expect(grant.revoked, ctx).toBe(true);
    for (const cap of grant.allowedCapabilities) {
      expect(parent.allowedCapabilities, ctx).toContain(cap);
    }
    for (const eff of grant.allowedEffectClasses) {
      expect(parent.allowedEffectClasses, ctx).toContain(eff);
    }
    if (parent.expiresAt) {
      expect(grant.expiresAt, ctx).toBeDefined();
      if (grant.expiresAt) expect(grant.expiresAt <= parent.expiresAt, ctx).toBe(true);
    }
  }

  // I05: Unknown invocations hold reservations in held_unknown; operation keys stay unique.
  for (const inv of state.invocations.values()) {
    if (inv.state === "unknown") {
      expect(inv.reservationId, ctx).toBeDefined();
      if (inv.reservationId) {
        expect(state.reservations.get(inv.reservationId)?.state, ctx).toBe("held_unknown");
      }
    }
  }
  expect(state.invocationsByOperationKey.size, ctx).toBe(state.invocations.size);

  // I06, I07, I12 + ADR-001 derived health provenance & availability invariants.
  for (const goal of state.goals.values()) {
    const prevVersion = previousGoalVersions.get(goal.goalId);
    if (prevVersion !== undefined) {
      expect(goal.version, ctx).toBeGreaterThanOrEqual(prevVersion);
    }
    const prevClosed = previousClosedGoals.get(goal.goalId);
    if (prevClosed !== undefined) {
      expect(goal.lifecycleState, ctx).toBe("closed");
      expect(goal.outcome, ctx).toBe(prevClosed.outcome);
    }

    const health = deriveGoalHealth(state, goal.goalId);
    if (health.source === "agent_advisory") {
      expect(health.status, ctx).toBe("at_risk");
    }
    if (health.activePolicyViolations.length > 0) {
      expect(health.status, ctx).toBe("guard_breached");
      expect(health.source, ctx).toBe("deterministic_policy");
    }

    if (goal.lifecycleState === "closed") {
      expect(goal.outcome, ctx).toBeDefined();
      expect(deriveGoalWorkAvailability(state, goal.goalId), ctx).toBe("blocked");
    } else {
      expect(goal.outcome, ctx).toBeUndefined();
    }

    if (goal.lifecycleState === "closed" && goal.outcome === "achieved") {
      const contract = state.contracts.get(contractKey(goal.goalId, goal.contractVersion));
      expect(contract?.completionPolicy, ctx).toBe("close_on_accept");
      const hasIndependentAcceptance = [...state.evaluations.values()].some(
        (ev) =>
          ev.goalId === goal.goalId &&
          ev.contractVersion === goal.contractVersion &&
          (ev.evaluatorPrincipalKind === "evaluator" ||
            ev.evaluatorPrincipalKind === "human_owner") &&
          ev.verdict === "accepted" &&
          ev.freshness === "fresh" &&
          !ev.guardBreached,
      );
      expect(hasIndependentAcceptance, ctx).toBe(true);
    }

    if (goal.lifecycleState === "closed" && goal.outcome === "cancelled") {
      const obligations = listUnresolvedObligations(state, goal.goalId);
      expect(obligations.unresolvedInvocationIds, ctx).toEqual([]);
      expect(obligations.heldUnknownReservations, ctx).toEqual([]);
    }

    if (goal.lifecycleState === "cancelling" || goal.lifecycleState === "closed") {
      for (const grant of state.grants.values()) {
        if (grant.goalId === goal.goalId) expect(grant.revoked, ctx).toBe(true);
      }
    }
  }

  // Targeted remediation invariant: every resolved PolicyViolationRecord must be a guard_breach
  // resolved by a fresh decisive non-breached evaluation citing post-breach evidence.
  for (const pv of state.policyViolations.values()) {
    if (!pv.resolved) continue;
    expect(pv.kind, ctx).toBe("guard_breach");
    expect(pv.resolvedByEvaluationId, ctx).toBeDefined();
    if (!pv.resolvedByEvaluationId) continue;
    const ev = state.evaluations.get(pv.resolvedByEvaluationId);
    expect(ev, ctx).toBeDefined();
    if (!ev) continue;
    expect(ev.freshness, ctx).toBe("fresh");
    expect(ev.guardBreached, ctx).toBe(false);
    expect(ev.resolvesViolationIds, ctx).toContain(pv.violationId);
    expect(ev.evidenceIds.length, ctx).toBeGreaterThan(0);
    const hasPostBreach = ev.evidenceIds.some((id) => {
      const rec = state.evidences.get(id);
      return rec !== undefined && compareUtcTimestamps(rec.observedAt, pv.detectedAt) >= 0;
    });
    expect(hasPostBreach, ctx).toBe(true);
  }
}

type FuzzCoverageReport = {
  readonly totalOps: number;
  readonly totalAccepted: number;
  readonly totalRejected: number;
  readonly deepImmutabilityChecks: number;
  readonly byCommand: Record<string, { accepted: number; rejected: number }>;
  readonly goalTransitions: Record<string, number>;
  readonly invocationTransitions: Record<string, number>;
  readonly outcomes: Record<GoalOutcome, number>;
  readonly rejectionCodes: Record<string, number>;
  readonly metrics: {
    childGrantsIssued: number;
    cascadingRevokes: number;
    budgetOverrunsDetected: number;
    failedWithPositiveCost: number;
    omittedCostPreservedHeldUnknown: number;
    guardBreachesTargetedResolved: number;
    postCloseReconciliations: number;
    postCloseIdempotentRevokes: number;
  };
};

const ALL_COMMANDS: readonly KernelCommand["kind"][] = [
  "CreateGoal",
  "IssueGrant",
  "RevokeGrant",
  "TransitionGoal",
  "RequestInvocation",
  "StartInvocationDispatch",
  "RecordInvocationResult",
  "ReconcileUnknownInvocation",
  "PublishDeliverable",
  "ReportAdvisory",
  "RecordEvaluation",
  "CloseGoal",
  "CancelGoal",
];

function inc(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function runSeededFuzzSuite(
  seeds: readonly number[] = [101, 202, 303, 404, 505],
  opsPerSeed = 400,
): FuzzCoverageReport {
  const OWNER: CallerContext = {
    principalId: must(parsePrincipalId("p-owner")),
    principalKind: "human_owner",
  };
  const WORKER_1: CallerContext = {
    principalId: must(parsePrincipalId("p-worker-1")),
    principalKind: "agent_worker",
  };
  const WORKER_2: CallerContext = {
    principalId: must(parsePrincipalId("p-worker-2")),
    principalKind: "agent_worker",
  };
  const EXECUTOR: CallerContext = {
    principalId: must(parsePrincipalId("p-executor")),
    principalKind: "executor",
  };
  const EVALUATOR: CallerContext = {
    principalId: must(parsePrincipalId("p-evaluator")),
    principalKind: "evaluator",
  };
  const SCHEDULER: CallerContext = {
    principalId: must(parsePrincipalId("p-scheduler")),
    principalKind: "scheduler",
  };
  const callers = [OWNER, WORKER_1, WORKER_2, EXECUTOR, EVALUATOR, SCHEDULER] as const;

  const byCommand: Record<string, { accepted: number; rejected: number }> = {};
  for (const kind of ALL_COMMANDS) byCommand[kind] = { accepted: 0, rejected: 0 };
  const goalTransitions: Record<string, number> = {};
  const invocationTransitions: Record<string, number> = {};
  const outcomes: Record<GoalOutcome, number> = {
    achieved: 0,
    partially_achieved: 0,
    failed: 0,
    cancelled: 0,
  };
  const rejectionCodes: Record<string, number> = {};
  const metrics = {
    childGrantsIssued: 0,
    cascadingRevokes: 0,
    budgetOverrunsDetected: 0,
    failedWithPositiveCost: 0,
    omittedCostPreservedHeldUnknown: 0,
    guardBreachesTargetedResolved: 0,
    postCloseReconciliations: 0,
    postCloseIdempotentRevokes: 0,
  };

  let totalAccepted = 0;
  let totalRejected = 0;
  let deepImmutabilityChecks = 0;

  for (const seed of seeds) {
    const rng = mulberry32(seed);
    let state = createEmptyKernelState();
    const closedGoals = new Map<string, { readonly outcome: GoalOutcome | undefined }>();
    const goalVersions = new Map<string, number>();

    for (let step = 0; step < opsPerSeed; step += 1) {
      const now = must(
        parseUtcTimestamp(new Date(Date.UTC(2026, 11, 18, 1, 0, step)).toISOString()),
      );
      const futureTs = must(
        parseUtcTimestamp(new Date(Date.UTC(2026, 11, 18, 1, 0, step, 500)).toISOString()),
      );
      const expiryTs = must(
        parseUtcTimestamp(new Date(Date.UTC(2026, 11, 18, 4, 0, 0)).toISOString()),
      );

      const allGoals = [...state.goals.values()];
      const nonClosedGoals = allGoals.filter((g) => !isTerminalGoalState(g.lifecycleState));
      const openGoals = allGoals.filter(
        (g) => g.lifecycleState === "active" || g.lifecycleState === "draft",
      );
      const activeGoals = allGoals.filter((g) => g.lifecycleState === "active");
      const closedGoalList = allGoals.filter((g) => g.lifecycleState === "closed");
      const allGrants = [...state.grants.values()];
      const activeGrants = allGrants.filter((gr) => isGrantActive(gr, now));
      const rootActiveGrants = activeGrants.filter((gr) => !gr.parentGrantId);
      const parentGrantsWithChildren = activeGrants.filter((gr) =>
        allGrants.some((child) => child.parentGrantId === gr.grantId && !child.revoked),
      );
      const queuedInvs = [...state.invocations.values()].filter((i) => i.state === "queued");
      const dispatchingInvs = [...state.invocations.values()].filter(
        (i) => i.state === "dispatching",
      );
      const unknownInvs = [...state.invocations.values()].filter((i) => i.state === "unknown");

      const modeRoll = rng();
      let cmd: KernelCommand;

      if (allGoals.length === 0 || (openGoals.length < 2 && rng() < 0.35)) {
        // Bootstrap goals (both draft and active, both close_on_accept and keep_active)
        cmd = {
          kind: "CreateGoal",
          caller: OWNER,
          now,
          goalId: must(parseGoalId(`g-${seed}-${step}`)),
          objective: "Fuzz goal",
          workspaceScope: "src",
          acceptanceRef: "repo-probe-grader/0.1.0",
          completionPolicy: rng() < 0.65 ? "close_on_accept" : "keep_active",
          budgets: [
            { unit: "micro_usd", value: 120 + Math.floor(rng() * 180) },
            { unit: "tool_calls", value: 20 },
          ],
          startAsDraft: rng() < 0.35,
        };
      } else if (modeRoll < 0.56) {
        // MODE 1: State-aware valid transitions across all 13 commands
        const action = rng();
        if (action < 0.12 && nonClosedGoals.length > 0) {
          // Issue root or attenuated child grant
          const canChild = rootActiveGrants.length > 0 && rng() < 0.5;
          if (canChild) {
            const parent = pick(rng, rootActiveGrants);
            const parentHolder = callers.find((c) => c.principalId === parent.principalId) ?? OWNER;
            cmd = {
              kind: "IssueGrant",
              caller: parentHolder,
              now,
              grantId: must(parseGrantId(`gr-${seed}-${step}`)),
              goalId: parent.goalId,
              principalId: WORKER_2.principalId,
              parentGrantId: parent.grantId,
              allowedCapabilities: [parent.allowedCapabilities[0] as string],
              allowedScopes: ["src/sub"],
              allowedEffectClasses: ["read_only"],
              ...(parent.expiresAt ? { expiresAt: parent.expiresAt } : {}),
            };
          } else {
            const goal = pick(rng, openGoals.length > 0 ? openGoals : nonClosedGoals);
            cmd = {
              kind: "IssueGrant",
              caller: OWNER,
              now,
              grantId: must(parseGrantId(`gr-${seed}-${step}`)),
              goalId: goal.goalId,
              principalId: rng() < 0.7 ? WORKER_1.principalId : WORKER_2.principalId,
              allowedCapabilities: ["read_file", "run_tests", "write_patch"],
              allowedScopes: ["src", "tests"],
              allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
              expiresAt: expiryTs,
            };
          }
        } else if (action < 0.25 && activeGrants.length > 0) {
          // State-aware valid RequestInvocation matching goal, grant, holder, effectClass, and remaining budget
          const eligibleGrants = activeGrants.filter((gr) => {
            const g = state.goals.get(gr.goalId);
            if (!g || (g.lifecycleState !== "active" && g.lifecycleState !== "draft")) return false;
            if (g.lifecycleState === "draft" && !gr.allowedEffectClasses.includes("read_only")) {
              return false;
            }
            return getUnresolvedPolicyViolations(state, g.goalId, "budget_overrun").length === 0;
          });
          const gr: Grant = pick(rng, eligibleGrants.length > 0 ? eligibleGrants : activeGrants);
          const goal = state.goals.get(gr.goalId);
          const budget = state.budgetLedger.get(budgetKey(gr.goalId, "micro_usd"));
          const remaining = budget
            ? Math.max(0, budget.cap - budget.reserved - budget.settled - budget.heldUnknown)
            : 0;
          const effectClass: CapabilityEffectClass =
            goal?.lifecycleState === "draft" ? "read_only" : pick(rng, gr.allowedEffectClasses);
          const reqCaller = callers.find((c) => c.principalId === gr.principalId) ?? WORKER_1;
          cmd = {
            kind: "RequestInvocation",
            caller: reqCaller,
            now,
            invocationId: must(parseInvocationId(`inv-${seed}-${step}`)),
            reservationId: must(parseReservationId(`res-${seed}-${step}`)),
            operationId: must(parseOperationId(`op-${seed}-${step}`)),
            goalId: gr.goalId,
            grantId: gr.grantId,
            capabilityName: pick(rng, gr.allowedCapabilities),
            capabilityVersion: "0.1.0",
            resourceScope: `${gr.allowedScopes[0]}/file.ts`,
            effectClass,
            estimatedCost: {
              unit: "micro_usd",
              value: remaining > 0 ? Math.min(remaining, 15 + Math.floor(rng() * 35)) : 0,
            },
          };
        } else if (action < 0.37 && queuedInvs.length > 0) {
          const executableQueued = queuedInvs.filter((inv) => {
            const g = state.goals.get(inv.goalId);
            const gr = state.grants.get(inv.grantId);
            return (
              g &&
              gr &&
              isGrantActive(gr, now) &&
              (g.lifecycleState === "active" ||
                (g.lifecycleState === "draft" && inv.effectClass === "read_only"))
            );
          });
          const inv = pick(rng, executableQueued.length > 0 ? executableQueued : queuedInvs);
          cmd = {
            kind: "StartInvocationDispatch",
            caller: EXECUTOR,
            now,
            invocationId: inv.invocationId,
          };
        } else if (action < 0.5 && dispatchingInvs.length > 0) {
          const inv = pick(rng, dispatchingInvs);
          const outcome = pick(rng, ["confirmed", "confirmed", "failed_known", "unknown"] as const);
          const omitCost = outcome !== "unknown" && rng() < 0.25;
          cmd = {
            kind: "RecordInvocationResult",
            caller: EXECUTOR,
            now,
            invocationId: inv.invocationId,
            outcome,
            ...(outcome === "confirmed"
              ? {
                  ...(!omitCost
                    ? { actualCost: { unit: "micro_usd", value: 10 + Math.floor(rng() * 20) } }
                    : {}),
                  evidence: {
                    evidenceId: must(parseEvidenceId(`ev-${seed}-${step}`)),
                    sourceKind: "tool_receipt",
                    contentHash: `sha256-ok-${step}`,
                    observedAt: now,
                  },
                }
              : outcome === "failed_known" && !omitCost
                ? {
                    actualCost: { unit: "micro_usd", value: rng() < 0.6 ? 5 : 0 },
                    errorCode: "PROVIDER_500",
                  }
                : {}),
          };
        } else if (
          action < 0.6 &&
          (unknownInvs.length > 0 ||
            [...state.reservations.values()].some((r) => r.state === "held_unknown"))
        ) {
          const heldUnknownInvs = [...state.invocations.values()].filter((i) => {
            if (i.state === "unknown") return true;
            const res = i.reservationId ? state.reservations.get(i.reservationId) : undefined;
            return res?.state === "held_unknown";
          });
          const inv = pick(rng, heldUnknownInvs);
          const resolution =
            inv.state === "confirmed" ? "executed" : rng() < 0.6 ? "executed" : "not_executed";
          cmd = {
            kind: "ReconcileUnknownInvocation",
            caller: rng() < 0.8 ? EXECUTOR : OWNER,
            now,
            invocationId: inv.invocationId,
            resolution,
            actualCost: {
              unit: "micro_usd",
              value: resolution === "executed" ? 20 : rng() < 0.4 ? 4 : 0,
            },
          };
        } else if (action < 0.69 && activeGoals.length > 0) {
          const goal = pick(rng, activeGoals);
          const ownedEvidence = [...state.evidences.values()]
            .filter((e) => e.goalId === goal.goalId)
            .map((e) => e.evidenceId);
          cmd = {
            kind: "PublishDeliverable",
            caller: WORKER_1,
            now,
            deliverableId: must(parseDeliverableId(`deliv-${seed}-${step}`)),
            goalId: goal.goalId,
            artifactHash: `sha256-deliv-${step}`,
            evidenceIds: ownedEvidence.slice(0, 2),
          };
        } else if (action < 0.76 && nonClosedGoals.length > 0) {
          const goal = pick(rng, nonClosedGoals);
          cmd = {
            kind: "ReportAdvisory",
            caller: WORKER_1,
            now,
            advisoryId: must(parseAdvisoryId(`adv-${seed}-${step}`)),
            goalId: goal.goalId,
            severity: rng() < 0.65 ? "at_risk" : "info",
            summary: "State-aware advisory",
            evidenceIds: [],
          };
        } else if (action < 0.84 && nonClosedGoals.length > 0) {
          const goal = pick(rng, nonClosedGoals);
          const openGuardViolations = getUnresolvedPolicyViolations(
            state,
            goal.goalId,
            "guard_breach",
          );
          const goalEvidences = [...state.evidences.values()].filter(
            (e) => e.goalId === goal.goalId,
          );
          const remediableViolation = openGuardViolations.find((pv) =>
            goalEvidences.some((e) => compareUtcTimestamps(e.observedAt, pv.detectedAt) >= 0),
          );
          const shouldRemediate = remediableViolation !== undefined && rng() < 0.7;
          const verdict: EvaluationVerdict = shouldRemediate
            ? "accepted"
            : pick(rng, ["accepted", "accepted", "rejected", "inconclusive", "unmeasured"]);
          const freshness: MeasurementFreshness = shouldRemediate
            ? "fresh"
            : verdict === "unmeasured"
              ? "unmeasured"
              : pick(rng, ["fresh", "fresh", "stale"]);
          const matchingEvidenceIds =
            shouldRemediate && remediableViolation
              ? goalEvidences
                  .filter(
                    (e) => compareUtcTimestamps(e.observedAt, remediableViolation.detectedAt) >= 0,
                  )
                  .slice(0, 1)
                  .map((e) => e.evidenceId)
              : [];
          cmd = {
            kind: "RecordEvaluation",
            caller: rng() < 0.8 ? EVALUATOR : OWNER,
            now,
            evaluationId: must(parseEvaluationId(`eval-${seed}-${step}`)),
            goalId: goal.goalId,
            contractVersion: goal.contractVersion,
            verdict,
            freshness,
            guardBreached: shouldRemediate ? false : rng() < 0.2,
            evidenceIds: matchingEvidenceIds,
            ...(shouldRemediate && remediableViolation
              ? { resolvesViolationIds: [remediableViolation.violationId] }
              : {}),
            score: 80,
            maxScore: 100,
            summary: "State-aware evaluation",
            observedAt: now,
          };
        } else if (action < 0.9 && nonClosedGoals.length > 0) {
          const toggleable = nonClosedGoals.filter((g) => g.lifecycleState !== "cancelling");
          const goal = pick(rng, toggleable.length > 0 ? toggleable : nonClosedGoals);
          const toState = goal.lifecycleState === "active" ? "paused" : "active";
          cmd = {
            kind: "TransitionGoal",
            caller: goal.lifecycleState === "draft" ? OWNER : rng() < 0.5 ? OWNER : SCHEDULER,
            now,
            goalId: goal.goalId,
            expectedVersion: goal.version,
            toState,
          };
        } else if (action < 0.95 && parentGrantsWithChildren.length > 0) {
          const parent = pick(rng, parentGrantsWithChildren);
          cmd = { kind: "RevokeGrant", caller: OWNER, now, grantId: parent.grantId };
        } else if (activeGoals.length > 0) {
          const goal = pick(rng, activeGoals);
          cmd = {
            kind: "CloseGoal",
            caller: EVALUATOR,
            now,
            goalId: goal.goalId,
            expectedVersion: goal.version,
            outcome: rng() < 0.5 ? "partially_achieved" : "failed",
            reason: "Fuzz terminal close",
          };
        } else {
          cmd = {
            kind: "CreateGoal",
            caller: OWNER,
            now,
            goalId: must(parseGoalId(`g-${seed}-${step}`)),
            objective: "Fallback fuzz goal",
            workspaceScope: "src",
            acceptanceRef: "grader/1",
            completionPolicy: "close_on_accept",
            budgets: [{ unit: "micro_usd", value: 150 }],
            startAsDraft: false,
          };
        }
      } else if (modeRoll < 0.86) {
        // MODE 2: Adversarial mutations of valid commands across all 13 commands
        const advPick = Math.floor(rng() * 14);
        const anyGoal = pick(rng, allGoals);
        if (advPick === 0) {
          // Duplicate CreateGoal or non-owner CreateGoal
          cmd = {
            kind: "CreateGoal",
            caller: rng() < 0.5 ? WORKER_1 : OWNER,
            now,
            goalId: rng() < 0.5 ? anyGoal.goalId : must(parseGoalId(`g-adv-${seed}-${step}`)),
            objective: "Adversarial goal",
            workspaceScope: "src",
            acceptanceRef: "grader/1",
            completionPolicy: "close_on_accept",
            budgets: [{ unit: "micro_usd", value: rng() < 0.3 ? Number.NaN : 50 }],
            startAsDraft: false,
          };
        } else if (advPick === 1) {
          // Child grant escalation or unauthorized root IssueGrant
          const parent = rootActiveGrants.length > 0 ? pick(rng, rootActiveGrants) : undefined;
          cmd = {
            kind: "IssueGrant",
            caller: parent ? WORKER_1 : WORKER_2,
            now,
            grantId: must(parseGrantId(`gr-adv-${seed}-${step}`)),
            goalId: parent ? parent.goalId : anyGoal.goalId,
            principalId: WORKER_2.principalId,
            ...(parent ? { parentGrantId: parent.grantId } : {}),
            allowedCapabilities: ["evil_shell"],
            allowedScopes: ["../escape"],
            allowedEffectClasses: ["non_idempotent_write"],
          };
        } else if (advPick === 2 && allGrants.length > 0) {
          // Unauthorized RevokeGrant
          cmd = {
            kind: "RevokeGrant",
            caller: SCHEDULER,
            now,
            grantId: pick(rng, allGrants).grantId,
          };
        } else if (advPick === 3) {
          // Stale version or unauthorized TransitionGoal
          cmd = {
            kind: "TransitionGoal",
            caller: rng() < 0.5 ? WORKER_1 : OWNER,
            now,
            goalId: anyGoal.goalId,
            expectedVersion: anyGoal.version + 7,
            toState: "paused",
          };
        } else if (advPick === 4 && activeGrants.length > 0) {
          // Over-cap estimatedCost -> triggers BUDGET_EXCEEDED
          const gr = pick(rng, activeGrants);
          const reqCaller = callers.find((c) => c.principalId === gr.principalId) ?? WORKER_1;
          cmd = {
            kind: "RequestInvocation",
            caller: reqCaller,
            now,
            invocationId: must(parseInvocationId(`inv-overcap-${seed}-${step}`)),
            reservationId: must(parseReservationId(`res-overcap-${seed}-${step}`)),
            operationId: must(parseOperationId(`op-overcap-${seed}-${step}`)),
            goalId: gr.goalId,
            grantId: gr.grantId,
            capabilityName: gr.allowedCapabilities[0] as string,
            capabilityVersion: "0.1.0",
            resourceScope: `${gr.allowedScopes[0]}/x.ts`,
            effectClass: "read_only",
            estimatedCost: { unit: "micro_usd", value: 999_999 },
          };
        } else if (advPick === 5 && state.invocations.size > 0 && activeGrants.length > 0) {
          // Duplicate operationId reuse -> triggers DUPLICATE_OPERATION_ID
          const existingInv = pick(rng, [...state.invocations.values()]);
          const matchingGrant = activeGrants.find((g) => g.goalId === existingInv.goalId);
          const gr = matchingGrant ?? pick(rng, activeGrants);
          const reqCaller = callers.find((c) => c.principalId === gr.principalId) ?? WORKER_1;
          cmd = {
            kind: "RequestInvocation",
            caller: reqCaller,
            now,
            invocationId: must(parseInvocationId(`inv-dupop-${seed}-${step}`)),
            reservationId: must(parseReservationId(`res-dupop-${seed}-${step}`)),
            operationId: existingInv.operationId,
            goalId: existingInv.goalId,
            grantId: gr.grantId,
            capabilityName: gr.allowedCapabilities[0] as string,
            capabilityVersion: "0.1.0",
            resourceScope: `${gr.allowedScopes[0]}/x.ts`,
            effectClass: "read_only",
            estimatedCost: { unit: "micro_usd", value: 5 },
          };
        } else if (advPick === 6 && state.invocations.size > 0) {
          // Wrong caller or illegal transition on StartInvocationDispatch
          const inv = pick(rng, [...state.invocations.values()]);
          cmd = {
            kind: "StartInvocationDispatch",
            caller: rng() < 0.5 ? WORKER_1 : EXECUTOR,
            now,
            invocationId: inv.invocationId,
          };
        } else if (advPick === 7 && state.invocations.size > 0) {
          // Wrong caller or future evidence timestamp on RecordInvocationResult
          const inv = pick(rng, [...state.invocations.values()]);
          cmd = {
            kind: "RecordInvocationResult",
            caller: rng() < 0.5 ? WORKER_1 : EXECUTOR,
            now,
            invocationId: inv.invocationId,
            outcome: "confirmed",
            evidence: {
              evidenceId: must(parseEvidenceId(`ev-fut-${seed}-${step}`)),
              sourceKind: "tool_receipt",
              contentHash: "sha256-future",
              observedAt: futureTs,
            },
          };
        } else if (advPick === 8 && state.invocations.size > 0) {
          // Wrong caller or non-unknown target on ReconcileUnknownInvocation
          const inv = pick(rng, [...state.invocations.values()]);
          cmd = {
            kind: "ReconcileUnknownInvocation",
            caller: rng() < 0.5 ? WORKER_1 : EXECUTOR,
            now,
            invocationId: inv.invocationId,
            resolution: "executed",
          };
        } else if (advPick === 9) {
          // Unauthorized or closed/foreign-evidence PublishDeliverable
          cmd = {
            kind: "PublishDeliverable",
            caller: rng() < 0.5 ? EVALUATOR : WORKER_1,
            now,
            deliverableId: must(parseDeliverableId(`deliv-adv-${seed}-${step}`)),
            goalId: anyGoal.goalId,
            artifactHash: rng() < 0.5 ? "" : "sha256-bad",
            evidenceIds: [must(parseEvidenceId("ev-nonexistent"))],
          };
        } else if (advPick === 10) {
          // Unauthorized or empty-summary ReportAdvisory
          cmd = {
            kind: "ReportAdvisory",
            caller: rng() < 0.5 ? EXECUTOR : WORKER_1,
            now,
            advisoryId: must(parseAdvisoryId(`adv-adv-${seed}-${step}`)),
            goalId: anyGoal.goalId,
            severity: "at_risk",
            summary: "   ",
            evidenceIds: [],
          };
        } else if (advPick === 11) {
          // Spoofed authority field OR future observedAt OR bad score on RecordEvaluation
          const base: KernelCommand = {
            kind: "RecordEvaluation",
            caller: rng() < 0.35 ? WORKER_1 : EVALUATOR,
            now,
            evaluationId: must(parseEvaluationId(`eval-adv-${seed}-${step}`)),
            goalId: anyGoal.goalId,
            contractVersion: anyGoal.contractVersion,
            verdict: "accepted",
            freshness: "fresh",
            guardBreached: false,
            evidenceIds: [],
            score: rng() < 0.4 ? 150 : 50,
            maxScore: 100,
            summary: "Adversarial evaluation",
            observedAt: rng() < 0.5 ? futureTs : now,
          };
          cmd = rng() < 0.45 ? ({ ...base, asEvaluator: true } as unknown as KernelCommand) : base;
        } else if (advPick === 12) {
          // Unauthorized CloseGoal
          cmd = {
            kind: "CloseGoal",
            caller: WORKER_1,
            now,
            goalId: anyGoal.goalId,
            expectedVersion: anyGoal.version,
            outcome: "partially_achieved",
            reason: "Worker close attempt",
          };
        } else {
          // Unauthorized CancelGoal
          cmd = {
            kind: "CancelGoal",
            caller: WORKER_1,
            now,
            goalId: anyGoal.goalId,
            expectedVersion: anyGoal.version,
            reason: "Worker cancel attempt",
          };
        }
      } else {
        // MODE 3: Failure, budget overrun, cancelling-drain, and post-close sequences
        const stressRoll = rng();
        const goalsWithInFlight = nonClosedGoals.filter((g) => {
          if (g.lifecycleState === "cancelling") return false;
          const obligations = listUnresolvedObligations(state, g.goalId);
          return (
            obligations.unresolvedInvocationIds.length > 0 ||
            obligations.heldUnknownReservations.length > 0
          );
        });
        const activeGoalsWithInFlight = goalsWithInFlight.filter(
          (g) => g.lifecycleState === "active",
        );
        const activeGoalsWithUnknown = activeGoals.filter((g) =>
          unknownInvs.some((inv) => inv.goalId === g.goalId),
        );
        const closedGoalUnknowns = unknownInvs.filter(
          (inv) => state.goals.get(inv.goalId)?.lifecycleState === "closed",
        );

        if (closedGoalUnknowns.length > 0 && stressRoll < 0.35) {
          // Post-close reconciliation of unknown invocation (including occasional overrun)
          const inv = pick(rng, closedGoalUnknowns);
          cmd = {
            kind: "ReconcileUnknownInvocation",
            caller: EXECUTOR,
            now,
            invocationId: inv.invocationId,
            resolution: "executed",
            actualCost: { unit: "micro_usd", value: 40 },
          };
        } else if (activeGoalsWithUnknown.length > 0 && stressRoll < 0.45) {
          // Close an active goal while an unknown invocation is unresolved -> sets up post-close reconciliation
          const goal = pick(rng, activeGoalsWithUnknown);
          cmd = {
            kind: "CloseGoal",
            caller: EVALUATOR,
            now,
            goalId: goal.goalId,
            expectedVersion: goal.version,
            outcome: "partially_achieved",
            reason: "Close with unresolved unknown invocation",
          };
        } else if (stressRoll < 0.65 && dispatchingInvs.length > 0) {
          // Intentional budget overrun settlement on confirmed OR failed_known with cost
          const inv = pick(rng, dispatchingInvs);
          const budget = state.budgetLedger.get(budgetKey(inv.goalId, "micro_usd"));
          const overrunCost = (budget?.cap ?? 150) + 45;
          cmd =
            rng() < 0.6
              ? {
                  kind: "RecordInvocationResult",
                  caller: EXECUTOR,
                  now,
                  invocationId: inv.invocationId,
                  outcome: "confirmed",
                  actualCost: { unit: "micro_usd", value: overrunCost },
                }
              : {
                  kind: "RecordInvocationResult",
                  caller: EXECUTOR,
                  now,
                  invocationId: inv.invocationId,
                  outcome: "failed_known",
                  actualCost: { unit: "micro_usd", value: 18 },
                  errorCode: "PROVIDER_ABORT",
                };
        } else if (stressRoll < 0.85 && goalsWithInFlight.length > 0) {
          // Cancel a goal with dispatching/unknown invocation or held_unknown reservation -> enters cancelling!
          const goal = pick(
            rng,
            activeGoalsWithInFlight.length > 0 && rng() < 0.7
              ? activeGoalsWithInFlight
              : goalsWithInFlight,
          );
          cmd = {
            kind: "CancelGoal",
            caller: OWNER,
            now,
            goalId: goal.goalId,
            expectedVersion: goal.version,
            reason: "Stress cancel with in-flight obligations",
          };
        } else if (stressRoll < 0.93 && closedGoalList.length > 0) {
          // Post-close idempotent RevokeGrant on closed goal's grant
          const closedGrant = allGrants.find(
            (gr) => state.goals.get(gr.goalId)?.lifecycleState === "closed",
          );
          if (closedGrant) {
            cmd = { kind: "RevokeGrant", caller: OWNER, now, grantId: closedGrant.grantId };
          } else {
            const goal = pick(rng, nonClosedGoals.length > 0 ? nonClosedGoals : allGoals);
            cmd = {
              kind: "CancelGoal",
              caller: OWNER,
              now,
              goalId: goal.goalId,
              expectedVersion: goal.version,
              reason: "Direct cancel",
            };
          }
        } else if (nonClosedGoals.length > 0) {
          // Close or cancel a goal with/without unresolved unknown obligations
          const goal = pick(rng, nonClosedGoals);
          cmd =
            goal.lifecycleState === "active" && rng() < 0.5
              ? {
                  kind: "CloseGoal",
                  caller: OWNER,
                  now,
                  goalId: goal.goalId,
                  expectedVersion: goal.version,
                  outcome: "partially_achieved",
                  reason: "Close with possible unresolved obligations",
                }
              : {
                  kind: "CancelGoal",
                  caller: OWNER,
                  now,
                  goalId: goal.goalId,
                  expectedVersion: goal.version,
                  reason: "Stress cancel",
                };
        } else {
          cmd = {
            kind: "CreateGoal",
            caller: OWNER,
            now,
            goalId: must(parseGoalId(`g-stress-${seed}-${step}`)),
            objective: "Stress goal",
            workspaceScope: "src",
            acceptanceRef: "grader/1",
            completionPolicy: "close_on_accept",
            budgets: [{ unit: "micro_usd", value: 100 }],
            startAsDraft: false,
          };
        }
      }

      const prevStateRef = state;
      const beforeSnapshot = snapshotKernelState(prevStateRef);
      const prevGoalState =
        "goalId" in cmd ? state.goals.get(cmd.goalId)?.lifecycleState : undefined;
      const prevInv = "invocationId" in cmd ? state.invocations.get(cmd.invocationId) : undefined;
      const prevInvGoalState = prevInv
        ? state.goals.get(prevInv.goalId)?.lifecycleState
        : undefined;

      const result = transition(state, cmd);

      // Deep input-state immutability check on EVERY command (accepted AND rejected)!
      expect(
        snapshotKernelState(prevStateRef),
        `[seed=${seed} step=${step} kind=${cmd.kind}] input KernelState mutated in place!`,
      ).toBe(beforeSnapshot);
      deepImmutabilityChecks += 1;

      const stats = byCommand[cmd.kind] as { accepted: number; rejected: number };
      if (result.ok) {
        totalAccepted += 1;
        stats.accepted += 1;
        expect(result.value.events.length).toBeGreaterThan(0);
        if (cmd.kind === "RequestInvocation") {
          expect(result.value.intents).toHaveLength(1);
          // Verify I03 authorization invariant held before accepting!
          const b = prevStateRef.budgetLedger.get(budgetKey(cmd.goalId, cmd.estimatedCost.unit));
          expect(b).toBeDefined();
          if (b) {
            expect(
              b.reserved + b.settled + b.heldUnknown + cmd.estimatedCost.value,
            ).toBeLessThanOrEqual(b.cap);
          }
          inc(invocationTransitions, "(new)->queued");
        } else {
          expect(result.value.intents).toHaveLength(0);
        }

        if (cmd.kind === "IssueGrant" && cmd.parentGrantId) metrics.childGrantsIssued += 1;
        if (
          cmd.kind === "RecordInvocationResult" &&
          cmd.outcome === "failed_known" &&
          (cmd.actualCost?.value ?? 0) > 0
        ) {
          metrics.failedWithPositiveCost += 1;
        }
        if (
          cmd.kind === "RecordInvocationResult" &&
          cmd.outcome !== "unknown" &&
          cmd.actualCost === undefined
        ) {
          metrics.omittedCostPreservedHeldUnknown += 1;
        }
        if (
          cmd.kind === "RecordEvaluation" &&
          cmd.resolvesViolationIds &&
          cmd.resolvesViolationIds.length > 0
        ) {
          metrics.guardBreachesTargetedResolved += cmd.resolvesViolationIds.length;
        }
        if (cmd.kind === "ReconcileUnknownInvocation" && prevInvGoalState === "closed") {
          metrics.postCloseReconciliations += 1;
        }
        if (cmd.kind === "RevokeGrant") {
          const g = prevStateRef.grants.get(cmd.grantId);
          if (g && prevStateRef.goals.get(g.goalId)?.lifecycleState === "closed") {
            metrics.postCloseIdempotentRevokes += 1;
          }
        }

        for (const ev of result.value.events) {
          if (ev.kind === "GoalCreated") inc(goalTransitions, `(new)->${ev.initialState}`);
          if (ev.kind === "GoalTransitioned") inc(goalTransitions, `${ev.from}->${ev.to}`);
          if (ev.kind === "GoalClosed") outcomes[ev.outcome] += 1;
          if (ev.kind === "GrantRevoked" && ev.grantIds.length > 1) metrics.cascadingRevokes += 1;
          if (ev.kind === "BudgetOverrunDetected") metrics.budgetOverrunsDetected += 1;
          if (ev.kind === "InvocationDispatchStarted")
            inc(invocationTransitions, "queued->dispatching");
          if (ev.kind === "InvocationResultRecorded") {
            inc(invocationTransitions, `dispatching->${ev.outcome}`);
          }
          if (ev.kind === "UnknownInvocationReconciled") {
            inc(invocationTransitions, "unknown->reconciled");
          }
        }
        // Track queued->cancelled transitions caused by CloseGoal/CancelGoal/RecordEvaluation
        for (const [invId, inv] of result.value.nextState.invocations.entries()) {
          const beforeInv = prevStateRef.invocations.get(invId);
          if (beforeInv && beforeInv.state === "queued" && inv.state === "cancelled") {
            inc(invocationTransitions, "queued->cancelled");
          }
        }

        // Prevent unused-var lint on prevGoalState while validating closed-goal transitions never happen
        if (prevGoalState === "closed") {
          expect(["RecordInvocationResult", "ReconcileUnknownInvocation", "RevokeGrant"]).toContain(
            cmd.kind,
          );
        }

        state = result.value.nextState;
      } else {
        totalRejected += 1;
        stats.rejected += 1;
        inc(rejectionCodes, result.error.code);
        expect(state).toBe(prevStateRef);
      }

      assertAllStateInvariants(state, closedGoals, goalVersions, seed, step);

      for (const goal of state.goals.values()) {
        goalVersions.set(goal.goalId, goal.version);
        if (isTerminalGoalState(goal.lifecycleState)) {
          closedGoals.set(goal.goalId, { outcome: goal.outcome });
        }
      }
    }
  }

  return {
    totalOps: seeds.length * opsPerSeed,
    totalAccepted,
    totalRejected,
    deepImmutabilityChecks,
    byCommand,
    goalTransitions,
    invocationTransitions,
    outcomes,
    rejectionCodes,
    metrics,
  };
}

/**
 * Multi-seed state-aware + adversarial + failure invariant fuzzer (Session 4).
 * Finite randomized testing supplies empirical evidence across reachable states,
 * not a formal proof over arbitrary sequences. Failing seeds are preserved in assertions.
 */
describe("Seeded state-aware kernel invariant fuzzer (I01-I03, I05-I08, I12)", () => {
  it("preserves all state-model invariants, deep input immutability, and full measured coverage across 2,000 state-aware/adversarial/failure commands", () => {
    const report = runSeededFuzzSuite([101, 202, 303, 404, 505], 400);
    if (process.env.PRINT_FUZZ_COVERAGE === "1") {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }

    expect(report.totalAccepted + report.totalRejected).toBe(2_000);
    expect(report.deepImmutabilityChecks).toBe(2_000);

    // Every single one of the 13 commands must exercise BOTH accepted and rejected paths!
    for (const kind of ALL_COMMANDS) {
      const counts = report.byCommand[kind];
      expect(counts?.accepted ?? 0, `Command ${kind} accepted`).toBeGreaterThan(0);
      expect(counts?.rejected ?? 0, `Command ${kind} rejected`).toBeGreaterThan(0);
    }

    // Key goal lifecycle transitions must be exercised.
    for (const edge of [
      "(new)->draft",
      "(new)->active",
      "draft->active",
      "active->paused",
      "paused->active",
      "active->cancelling",
      "cancelling->closed",
      "active->closed",
    ]) {
      expect(report.goalTransitions[edge] ?? 0, `Goal transition ${edge}`).toBeGreaterThan(0);
    }

    // Key invocation transitions must be exercised.
    for (const edge of [
      "(new)->queued",
      "queued->dispatching",
      "queued->cancelled",
      "dispatching->confirmed",
      "dispatching->failed_known",
      "dispatching->unknown",
      "unknown->reconciled",
    ]) {
      expect(
        report.invocationTransitions[edge] ?? 0,
        `Invocation transition ${edge}`,
      ).toBeGreaterThan(0);
    }

    // All 4 terminal goal outcomes must be reached.
    expect(report.outcomes.achieved).toBeGreaterThan(0);
    expect(report.outcomes.partially_achieved).toBeGreaterThan(0);
    expect(report.outcomes.failed).toBeGreaterThan(0);
    expect(report.outcomes.cancelled).toBeGreaterThan(0);

    // Key invariant stress paths must actually fire!
    expect(report.metrics.childGrantsIssued).toBeGreaterThan(0);
    expect(report.metrics.cascadingRevokes).toBeGreaterThan(0);
    expect(report.metrics.budgetOverrunsDetected).toBeGreaterThan(0);
    expect(report.metrics.failedWithPositiveCost).toBeGreaterThan(0);
    expect(report.metrics.omittedCostPreservedHeldUnknown).toBeGreaterThan(0);
    expect(report.metrics.guardBreachesTargetedResolved).toBeGreaterThan(0);
    expect(report.metrics.postCloseReconciliations).toBeGreaterThan(0);
    expect(report.metrics.postCloseIdempotentRevokes).toBeGreaterThan(0);
    expect(report.rejectionCodes.BUDGET_EXCEEDED ?? 0).toBeGreaterThan(0);
    expect(report.rejectionCodes.DUPLICATE_OPERATION_ID ?? 0).toBeGreaterThan(0);
    expect(report.rejectionCodes.SPOOFED_AUTHORITY_FIELD ?? 0).toBeGreaterThan(0);
  }, 20_000);

  it("ensures PublishDeliverable alone never closes or certifies a goal", () => {
    const owner: CallerContext = {
      principalId: must(parsePrincipalId("p-owner")),
      principalKind: "human_owner",
    };
    const worker: CallerContext = {
      principalId: must(parsePrincipalId("p-worker")),
      principalKind: "agent_worker",
    };
    const goalId = must(parseGoalId("g-deliv"));
    const now = must(parseUtcTimestamp("2026-12-18T01:00:00Z"));

    let s = createEmptyKernelState();
    const r1 = transition(s, {
      kind: "CreateGoal",
      caller: owner,
      now,
      goalId,
      objective: "Produce report",
      workspaceScope: "src",
      acceptanceRef: "grader/0.1.0",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "tool_calls", value: 3 }],
      startAsDraft: false,
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    s = r1.value.nextState;

    const r2 = transition(s, {
      kind: "PublishDeliverable",
      caller: worker,
      now,
      deliverableId: must(parseDeliverableId("d-1")),
      goalId,
      artifactHash: "sha256-abc",
      evidenceIds: [],
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    s = r2.value.nextState;
    expect(s.goals.get(goalId)?.lifecycleState).toBe("active" as GoalLifecycleState);
    expect(s.goals.get(goalId)?.outcome).toBeUndefined();
  });
});
