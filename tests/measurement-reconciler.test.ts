import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type EvidenceId,
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import {
  type AcceptanceContractSpec,
  createSqliteAcceptanceContractStore,
} from "../src/runtime/acceptance.js";
import { createSqliteActivationStore } from "../src/runtime/activation-store.js";
import { runBoundedActivation } from "../src/runtime/agent-runner.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createScriptedRuntimeModelProvider } from "../src/runtime/model-provider.js";
import {
  clarifyDraftGoal,
  recordMeasurementAndReconcile,
  runTimerReconciliationTick,
} from "../src/runtime/reconciler.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../src/runtime/synthetic-env.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeClock(startIso = "2026-06-04T09:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: () => {
      const ts = parseUtcTimestamp(new Date(ms).toISOString());
      if (!ts) throw new Error("Invalid ts");
      ms += 1_000;
      return ts;
    },
    advanceSec: (sec: number) => {
      ms += sec * 1_000;
    },
  };
}

function setupHarness(dir: string) {
  const clock = makeClock();
  const store = openSqliteOperationalStore({ dbPath: join(dir, "s8.sqlite"), nowIso: clock.now });
  const activationStore = createSqliteActivationStore(store.db);
  const acceptanceStore = createSqliteAcceptanceContractStore(store.db);
  const env = createSyntheticExternalEnvironment();
  const registry = createCapabilityRegistry();
  registerSyntheticCapabilities(registry, env);
  const gateway = createCapabilityGateway({ store, registry, clock: clock.now });
  const owner: CallerContext = {
    principalId: parsePrincipalId("owner-1") as PrincipalId,
    principalKind: "human_owner",
  };
  const agent: CallerContext = {
    principalId: parsePrincipalId("agent-1") as PrincipalId,
    principalKind: "agent_worker",
  };
  const executor: CallerContext = {
    principalId: parsePrincipalId("exec-1") as PrincipalId,
    principalKind: "executor",
  };
  const evaluator: CallerContext = {
    principalId: parsePrincipalId("eval-1") as PrincipalId,
    principalKind: "evaluator",
  };
  const dispatcher = createTrustedDispatcher({
    store,
    registry,
    gateway,
    executorCaller: executor,
    clock: clock.now,
  });
  return {
    clock,
    store,
    activationStore,
    acceptanceStore,
    env,
    registry,
    gateway,
    dispatcher,
    owner,
    agent,
    executor,
    evaluator,
  };
}

async function generateVerifiedEvidence(
  h: ReturnType<typeof setupHarness>,
  goalId: GoalId,
  grantId: GrantId,
  opId: string,
): Promise<{ readonly evidenceId: EvidenceId; readonly observedAt: UtcTimestamp }> {
  const sub = await h.gateway.submitInvocation(
    { goalId, grantId, caller: h.agent },
    {
      capability: { id: "synthetic.read_status", version: "1.0.0" },
      input: { account: "acct-1" },
      operationId: opId,
    },
  );
  if (!sub.ok) throw new Error(sub.error.message);
  const disp = await h.dispatcher.dispatchInvocation(sub.value.invocationId);
  if (!disp.ok || !disp.value.trace.evidenceId) {
    throw new Error("Expected confirmed evidence");
  }
  const ev = h.store.getState().evidences.get(disp.value.trace.evidenceId);
  if (!ev) throw new Error("Missing evidence record");
  return { evidenceId: ev.evidenceId, observedAt: ev.observedAt };
}

describe("Session 8: Independent measurement contracts, anti-gaming & goal reconciliation", () => {
  it("handles lower-is-better, higher-is-better, stale, contradictory, and metric-gaming observations accurately", async () => {
    const dir = makeTempDir("horizon-s8-metrics-");
    const h = setupHarness(dir);
    try {
      const goalId = parseGoalId("goal-s8-perf") as GoalId;
      const grantId = parseGrantId("grant-s8-perf") as GrantId;

      h.store.applyCommand({
        kind: "CreateGoal",
        caller: h.owner,
        now: h.clock.now(),
        goalId,
        objective:
          "Reduce p99 latency <= 120ms and raise cache hit rate >= 0.90 without raising errors",
        workspaceScope: "accounts/acct-1",
        acceptanceRef: "acc-perf-v1",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 1_000 }],
        startAsDraft: false,
      });
      h.store.applyCommand({
        kind: "IssueGrant",
        caller: h.owner,
        now: h.clock.now(),
        grantId,
        goalId,
        principalId: h.agent.principalId,
        allowedCapabilities: ["synthetic.read_status"],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only"],
      });

      const spec: AcceptanceContractSpec = {
        acceptanceRef: "acc-perf-v1",
        goalId,
        contractVersion: 1,
        criteria: [
          {
            kind: "quantitative",
            criterionId: "p99_latency",
            metricName: "p99_ms",
            direction: "lower_is_better",
            baseline: 260,
            target: 120,
            maxAgeSeconds: 60,
            minSampleCount: 100,
            guardrailMetric: {
              metricName: "error_rate",
              direction: "lower_is_better",
              threshold: 0.01,
            },
          },
          {
            kind: "quantitative",
            criterionId: "cache_hit_rate",
            metricName: "hit_rate",
            direction: "higher_is_better",
            baseline: 0.72,
            target: 0.9,
            maxAgeSeconds: 60,
          },
          {
            kind: "qualitative",
            criterionId: "independent_audit",
            requirement: "Independent reviewer confirms no dropped responses",
            requiredSourceKinds: ["observation", "grader_check"],
            maxAgeSeconds: 60,
          },
        ],
        approvedBy: h.owner.principalId,
        approvedAt: h.clock.now(),
      };

      // Executing agent CANNOT approve acceptance contract or record evaluation (I06)!
      expect(h.acceptanceStore.approveContract(h.agent, spec).ok).toBe(false);
      expect(h.acceptanceStore.approveContract(h.owner, spec).ok).toBe(true);
      // Approved contract is immutable!
      expect(h.acceptanceStore.approveContract(h.owner, spec).ok).toBe(false);

      const ev1 = await generateVerifiedEvidence(h, goalId, grantId, "op-ev-1");

      // Agent cannot call reconciler evaluation!
      const agentEval = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.agent,
        goalId,
        observations: [],
        now: h.clock.now(),
      });
      expect(agentEval.ok).toBe(false);

      // 1. Missing observations -> unmeasured (goal stays active).
      const unmeasured = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId,
        observations: [],
        now: h.clock.now(),
      });
      expect(unmeasured.ok && unmeasured.value.report.verdict === "unmeasured").toBe(true);
      expect(h.store.getState().goals.get(goalId)?.lifecycleState).toBe("active");

      // 2. Contradictory independent sources -> inconclusive (never cherry-picks favorable reading!).
      const contra = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId,
        observations: [
          {
            observationId: "o-lat-a",
            metricName: "p99_ms",
            value: 95,
            sampleCount: 500,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-lat-b",
            metricName: "p99_ms",
            value: 185,
            sampleCount: 500,
            sourceId: "probe-west",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-hit-1",
            metricName: "hit_rate",
            value: 0.94,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-qual-1",
            criterionId: "independent_audit",
            passed: true,
            sourceId: "auditor-1",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
        ],
        now: h.clock.now(),
      });
      expect(contra.ok).toBe(true);
      if (contra.ok) {
        expect(contra.value.report.verdict).toBe("inconclusive");
        expect(contra.value.goalState).toBe("active");
      }

      // 3. Metric gaming: p99=55ms looks great, BUT error_rate=0.15 breaches guardrail <= 0.01!
      const gamed = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId,
        observations: [
          {
            observationId: "o-lat-game",
            metricName: "p99_ms",
            value: 55,
            sampleCount: 500,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-err-game",
            metricName: "error_rate",
            value: 0.15,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-hit-game",
            metricName: "hit_rate",
            value: 0.96,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-qual-game",
            criterionId: "independent_audit",
            passed: true,
            sourceId: "auditor-1",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
        ],
        now: h.clock.now(),
      });
      expect(gamed.ok).toBe(true);
      if (gamed.ok) {
        expect(gamed.value.report.guardBreached).toBe(true);
        expect(gamed.value.report.verdict).toBe("rejected");
        expect(gamed.value.health.status).toBe("guard_breached");
      }
      const breachIds = [...h.store.getState().policyViolations.values()]
        .filter((v) => !v.resolved)
        .map((v) => v.violationId);
      expect(breachIds.length).toBe(1);

      // 4. Stale evidence (> 60s old) CANNOT accept or clear the breach!
      h.clock.advanceSec(120);
      const stale = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId,
        observations: [
          {
            observationId: "o-stale-lat",
            metricName: "p99_ms",
            value: 100,
            sampleCount: 300,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-stale-hit",
            metricName: "hit_rate",
            value: 0.93,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
          {
            observationId: "o-stale-qual",
            criterionId: "independent_audit",
            passed: true,
            sourceId: "auditor-1",
            sourceKind: "observation",
            evidenceId: ev1.evidenceId,
            observedAt: ev1.observedAt,
          },
        ],
        now: h.clock.now(),
      });
      expect(stale.ok).toBe(true);
      if (stale.ok) {
        expect(stale.value.report.freshness).toBe("stale");
        expect(stale.value.goalState).toBe("active");
        expect(stale.value.health.status).toBe("guard_breached");
      }

      // 5. Fresh post-breach verified observations satisfy all criteria & resolve breach -> closes finite goal!
      const ev2 = await generateVerifiedEvidence(h, goalId, grantId, "op-ev-2");
      const accepted = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId,
        resolvesViolationIds: breachIds,
        observations: [
          {
            observationId: "o-fresh-lat",
            metricName: "p99_ms",
            value: 108,
            sampleCount: 500,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev2.evidenceId,
            observedAt: ev2.observedAt,
          },
          {
            observationId: "o-fresh-err",
            metricName: "error_rate",
            value: 0.002,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev2.evidenceId,
            observedAt: ev2.observedAt,
          },
          {
            observationId: "o-fresh-hit",
            metricName: "hit_rate",
            value: 0.95,
            sourceId: "probe-east",
            sourceKind: "observation",
            evidenceId: ev2.evidenceId,
            observedAt: ev2.observedAt,
          },
          {
            observationId: "o-fresh-qual",
            criterionId: "independent_audit",
            passed: true,
            sourceId: "auditor-1",
            sourceKind: "observation",
            evidenceId: ev2.evidenceId,
            observedAt: ev2.observedAt,
          },
        ],
        now: h.clock.now(),
      });
      expect(accepted.ok).toBe(true);
      if (accepted.ok) {
        expect(accepted.value.report.verdict).toBe("accepted");
        expect(accepted.value.goalState).toBe("closed");
        expect(accepted.value.stoppingAction).toBe("achieved_closed");
      }
      expect(h.store.getState().goals.get(goalId)?.outcome).toBe("achieved");
    } finally {
      h.store.close();
    }
  });

  it("keeps maintenance goals active across pass/degrade fluctuations, wakes suspended work on observation, and enforces bounded stopping on infeasible goals", async () => {
    const dir = makeTempDir("horizon-s8-maint-");
    const h = setupHarness(dir);
    try {
      // A. Maintenance goal (`keep_active`) with observation wake condition.
      const maintId = parseGoalId("goal-s8-maint") as GoalId;
      const maintGrant = parseGrantId("grant-s8-maint") as GrantId;
      h.store.applyCommand({
        kind: "CreateGoal",
        caller: h.owner,
        now: h.clock.now(),
        goalId: maintId,
        objective: "Keep daily cloud spend <= 500 USD continuously",
        workspaceScope: "accounts/acct-1",
        acceptanceRef: "acc-maint-v1",
        completionPolicy: "keep_active",
        budgets: [{ unit: "micro_usd", value: 1_000 }],
        startAsDraft: false,
      });
      h.store.applyCommand({
        kind: "IssueGrant",
        caller: h.owner,
        now: h.clock.now(),
        grantId: maintGrant,
        goalId: maintId,
        principalId: h.agent.principalId,
        allowedCapabilities: ["synthetic.read_status"],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only"],
      });
      h.acceptanceStore.approveContract(h.owner, {
        acceptanceRef: "acc-maint-v1",
        goalId: maintId,
        contractVersion: 1,
        criteria: [
          {
            kind: "quantitative",
            criterionId: "daily_spend",
            metricName: "daily_spend_usd",
            direction: "lower_is_better",
            target: 500,
            maxAgeSeconds: 120,
          },
        ],
        approvedBy: h.owner.principalId,
        approvedAt: h.clock.now(),
      });

      // Agent suspends waiting for an observation event.
      const suspendModel = createScriptedRuntimeModelProvider(() => ({
        kind: "suspend",
        wakeKind: "observation",
        eventTopic: "evaluation.recorded",
        reason: "Wake whenever a new cost evaluation arrives",
      }));
      const susp = await runBoundedActivation({
        store: h.store,
        activationStore: h.activationStore,
        gateway: h.gateway,
        dispatcher: h.dispatcher,
        modelProvider: suspendModel,
        ctx: { goalId: maintId, grantId: maintGrant, caller: h.agent },
        clock: h.clock.now,
      });
      expect(susp.ok && susp.activation.status === "suspended").toBe(true);

      // Day 1: Meets target -> stays ACTIVE (`on_track`), does NOT close!
      const evPass = await generateVerifiedEvidence(h, maintId, maintGrant, "op-maint-1");
      const day1 = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId: maintId,
        observations: [
          {
            observationId: "obs-day1",
            metricName: "daily_spend_usd",
            value: 420,
            sourceId: "billing",
            sourceKind: "observation",
            evidenceId: evPass.evidenceId,
            observedAt: evPass.observedAt,
          },
        ],
        now: h.clock.now(),
      });
      expect(day1.ok).toBe(true);
      if (day1.ok) {
        expect(day1.value.goalState).toBe("active");
        expect(day1.value.health.status).toBe("on_track");
        expect(day1.value.triggeredWakes.length).toBe(1);
      }

      // Day 2: Spend spikes above target -> still ACTIVE, health flips to `at_risk`, escalates!
      const evSpike = await generateVerifiedEvidence(h, maintId, maintGrant, "op-maint-2");
      const day2 = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId: maintId,
        observations: [
          {
            observationId: "obs-day2",
            metricName: "daily_spend_usd",
            value: 680,
            sourceId: "billing",
            sourceKind: "observation",
            evidenceId: evSpike.evidenceId,
            observedAt: evSpike.observedAt,
          },
        ],
        now: h.clock.now(),
      });
      expect(day2.ok).toBe(true);
      if (day2.ok) {
        expect(day2.value.goalState).toBe("active");
        expect(day2.value.health.status).toBe("at_risk");
        expect(day2.value.stoppingAction).toBe("escalate_at_risk");
      }

      // B. Infeasible objective hits bounded stopping condition (`maxConsecutiveRejections = 2`).
      const infeasId = parseGoalId("goal-s8-infeasible") as GoalId;
      const infeasGrant = parseGrantId("grant-s8-infeasible") as GrantId;
      h.store.applyCommand({
        kind: "CreateGoal",
        caller: h.owner,
        now: h.clock.now(),
        goalId: infeasId,
        objective: "Achieve physically impossible 0.0001ms RTT across ocean",
        workspaceScope: "accounts/acct-1",
        acceptanceRef: "acc-infeasible-v1",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 500 }],
        startAsDraft: false,
      });
      h.store.applyCommand({
        kind: "IssueGrant",
        caller: h.owner,
        now: h.clock.now(),
        grantId: infeasGrant,
        goalId: infeasId,
        principalId: h.agent.principalId,
        allowedCapabilities: ["synthetic.read_status"],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only"],
      });
      h.acceptanceStore.approveContract(h.owner, {
        acceptanceRef: "acc-infeasible-v1",
        goalId: infeasId,
        contractVersion: 1,
        maxConsecutiveRejections: 2,
        criteria: [
          {
            kind: "quantitative",
            criterionId: "rtt",
            metricName: "rtt_ms",
            direction: "lower_is_better",
            target: 0.0001,
            maxAgeSeconds: 120,
          },
        ],
        approvedBy: h.owner.principalId,
        approvedAt: h.clock.now(),
      });
      const evInf = await generateVerifiedEvidence(h, infeasId, infeasGrant, "op-inf-1");
      const r1 = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId: infeasId,
        observations: [
          {
            observationId: "obs-inf-1",
            metricName: "rtt_ms",
            value: 80,
            sourceId: "net",
            sourceKind: "observation",
            evidenceId: evInf.evidenceId,
            observedAt: evInf.observedAt,
          },
        ],
        now: h.clock.now(),
        closeOnInfeasibleOwner: h.owner,
      });
      expect(r1.ok && r1.value.goalState === "active").toBe(true);

      const r2 = await recordMeasurementAndReconcile({
        store: h.store,
        activationStore: h.activationStore,
        acceptanceStore: h.acceptanceStore,
        evaluatorCaller: h.evaluator,
        goalId: infeasId,
        observations: [
          {
            observationId: "obs-inf-2",
            metricName: "rtt_ms",
            value: 79,
            sourceId: "net",
            sourceKind: "observation",
            evidenceId: evInf.evidenceId,
            observedAt: evInf.observedAt,
          },
        ],
        now: h.clock.now(),
        closeOnInfeasibleOwner: h.owner,
      });
      expect(r2.ok).toBe(true);
      if (r2.ok) {
        expect(r2.value.stoppingAction).toBe("stop_infeasible");
        expect(r2.value.goalState).toBe("closed");
      }
      expect(h.store.getState().goals.get(infeasId)?.outcome).toBe("failed");

      // C. Timer reconciliation tick identifies at-risk and runnable active goals without domain hardcoding.
      const tick = runTimerReconciliationTick({
        store: h.store,
        activationStore: h.activationStore,
        now: h.clock.now(),
      });
      expect(tick.atRiskGoalIds).toContain(maintId);
      expect(tick.runnableGoalIds).toContain(maintId);
    } finally {
      h.store.close();
    }
  });

  it("enforces strictly read-only clarification on draft goals and transitions draft -> active only on owner approval", async () => {
    const dir = makeTempDir("horizon-s8-draft-");
    const h = setupHarness(dir);
    try {
      const draftId = parseGoalId("goal-s8-draft") as GoalId;
      const draftGrant = parseGrantId("grant-s8-draft") as GrantId;
      h.store.applyCommand({
        kind: "CreateGoal",
        caller: h.owner,
        now: h.clock.now(),
        goalId: draftId,
        objective: "Clarify ambiguous billing anomaly scope",
        workspaceScope: "accounts/acct-1",
        acceptanceRef: "acc-draft-v1",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 300 }],
        startAsDraft: true,
      });
      h.store.applyCommand({
        kind: "IssueGrant",
        caller: h.owner,
        now: h.clock.now(),
        grantId: draftGrant,
        goalId: draftId,
        principalId: h.agent.principalId,
        allowedCapabilities: ["synthetic.read_status", "synthetic.non_idempotent_charge"],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only", "non_idempotent_write"],
      });

      const clarifyModel = createScriptedRuntimeModelProvider((ctx) => {
        if (ctx.turn === 1) {
          // Attempt mutation in draft -> kernel/gateway MUST reject with DRAFT_MUTATION_DENIED!
          return {
            kind: "invoke_capability",
            capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
            input: { account: "acct-1", amount: 50 },
            operationSuffix: "illegal-draft-write",
          };
        }
        if (ctx.turn === 2) {
          return {
            kind: "invoke_capability",
            capability: { id: "synthetic.read_status", version: "1.0.0" },
            input: { account: "acct-1" },
            operationSuffix: "safe-draft-read",
          };
        }
        return { kind: "stop", summary: "Clarified account baseline safely via read-only probe." };
      });

      const clarified = await clarifyDraftGoal({
        store: h.store,
        activationStore: h.activationStore,
        gateway: h.gateway,
        dispatcher: h.dispatcher,
        modelProvider: clarifyModel,
        agentCtx: { goalId: draftId, grantId: draftGrant, caller: h.agent },
        clock: h.clock.now,
        promoteOnCompletionByOwner: h.owner,
      });

      expect(clarified.activation.ok).toBe(true);
      if (clarified.activation.ok) {
        expect(clarified.activation.activation.turns[0]?.outcome).toBe("denied");
        expect(clarified.activation.activation.turns[0]?.errorCode).toBe("DRAFT_MUTATION_DENIED");
        expect(clarified.activation.activation.turns[1]?.outcome).toBe("confirmed");
      }
      expect(h.env.getLedger().length).toBe(0);
      expect(clarified.promotedToActive).toBe(true);
      expect(h.store.getState().goals.get(draftId)?.lifecycleState).toBe("active");
    } finally {
      h.store.close();
    }
  });
});
