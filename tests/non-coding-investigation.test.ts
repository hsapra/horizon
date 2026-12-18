import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createCloudSpendInvestigationEnvironment } from "../bench/environments/service-ops/open-ended-investigation.js";
import {
  type GoalId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { buildDefaultRuntimeConfig } from "../src/runtime/config.js";
import {
  type ModelActionDecision,
  createScriptedRuntimeModelProvider,
} from "../src/runtime/model-provider.js";
import { recordMeasurementAndReconcile } from "../src/runtime/reconciler.js";
import { createHorizonRuntimeService } from "../src/runtime/service.js";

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

function makeClock(startIso = "2026-06-16T14:00:00.000Z") {
  let ms = Date.parse(startIso);
  return (): UtcTimestamp => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid ts");
    ms += 1_000;
    return ts;
  };
}

describe("Session 15 (Non-coding operational domain): Open-ended cloud spend investigation, mid-flight strategy pivot & SLA-guarded independent verification", () => {
  it("solves a non-coding multi-region cloud spend anomaly via open-ended discovery, mid-flight hypothesis refutation & strategy pivot, and independent SLA-guarded evaluation — with ZERO kernel changes", async () => {
    const dir = makeTempDir("horizon-noncoding-ops-");
    const clock = makeClock();
    const owner: CallerContext = {
      principalId: parsePrincipalId("ops-owner") as PrincipalId,
      principalKind: "human_owner",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("ops-evaluator") as PrincipalId,
      principalKind: "evaluator",
    };

    const service = createHorizonRuntimeService({
      config: buildDefaultRuntimeConfig({
        dbPath: join(dir, "cloud-ops.sqlite"),
        tenantId: "finops-appliance",
        deploymentMode: "self_hosted",
      }),
      ownerCaller: owner,
      clock,
    });
    const cloudEnv = createCloudSpendInvestigationEnvironment();
    service.registerCapabilities((reg) => cloudEnv.registerCapabilities(reg));
    await service.start();

    try {
      const sub = service.subsystems();
      const goalId = parseGoalId("goal-cloud-spend-1") as GoalId;

      const created = service.createGoal({
        goalId,
        objective:
          "Reduce monthly cloud spend to <= $22,000 without breaching error_rate <= 0.01 SLA",
        workspaceScope: "cloud-ops",
        acceptanceRef: "acc-cloud-spend-v1",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 250 }],
        startAsDraft: false,
        defaultGrant: {
          allowedCapabilities: [
            "cloud_ops.list_cost_centers",
            "cloud_ops.query_billing_breakdown",
            "cloud_ops.inspect_traffic_flow",
            "cloud_ops.apply_routing_mitigation",
          ],
          allowedScopes: ["cloud-ops"],
          allowedEffectClasses: ["read_only", "idempotent_write"],
        },
      });
      expect(created.ok).toBe(true);

      // Independent approved acceptance contract: lower-is-better spend + companion error_rate guardrail!
      const approved = sub.acceptanceStore.approveContract(owner, {
        acceptanceRef: "acc-cloud-spend-v1",
        goalId,
        contractVersion: 1,
        criteria: [
          {
            kind: "quantitative",
            criterionId: "monthly_spend",
            metricName: "monthly_spend_usd",
            direction: "lower_is_better",
            baseline: 48_200,
            target: 22_000,
            maxAgeSeconds: 120,
            minSampleCount: 100,
            guardrailMetric: {
              metricName: "error_rate",
              direction: "lower_is_better",
              threshold: 0.01,
            },
          },
        ],
        approvedBy: owner.principalId,
        approvedAt: clock(),
      });
      expect(approved.ok).toBe(true);

      // Initial working strategy & Hypothesis H1 (suspecting us-east compute surge!).
      const strat1 = await sub.organization.createStrategy({
        goalId,
        pattern: "single_agent",
        rationale: "Investigate highest compute spike in us-east first",
        now: clock(),
      });
      const hyp1 = await sub.organization.addHypothesis({
        goalId,
        strategyId: strat1.strategyId,
        statement: "H1: us-east compute overscaling is causing the spend spike",
        now: clock(),
      });
      const invTask = await sub.organization.createTask({
        goalId,
        title: "Open-ended cloud spend investigation",
        scope: "cloud-ops",
        hypothesisId: hyp1.hypothesisId,
        now: clock(),
      });
      const agentPrincipalId = parsePrincipalId("agent-default") as PrincipalId;
      const lease = await sub.organization.claimTaskLease({
        taskId: invTask.taskId,
        principalId: agentPrincipalId,
        now: clock(),
      });
      expect(lease.ok).toBe(true);
      if (!lease.ok) throw new Error(lease.message);

      // Adaptive reasoning loop discovers regions -> inspects us-east decoy -> REFUTES H1 ->
      // inspects eu-west -> discovers expired egress loop -> pivots strategy -> applies safe fix!
      let pivotedStrategy = false;
      const adaptiveModel = createScriptedRuntimeModelProvider((ctx): ModelActionDecision => {
        if (ctx.turn === 1) {
          return {
            kind: "invoke_capability",
            capability: { id: "cloud_ops.list_cost_centers", version: "1.0.0" },
            input: {},
            operationSuffix: "list-cc",
          };
        }
        if (ctx.turn === 2) {
          return {
            kind: "invoke_capability",
            capability: { id: "cloud_ops.query_billing_breakdown", version: "1.0.0" },
            input: { region: "us-east" },
            operationSuffix: "bill-us-east",
          };
        }
        if (ctx.turn === 3) {
          return {
            kind: "invoke_capability",
            capability: { id: "cloud_ops.inspect_traffic_flow", version: "1.0.0" },
            input: { region: "us-east" },
            operationSuffix: "flow-us-east",
          };
        }
        if (ctx.turn === 4) {
          // Evidence showed us-east is legitimate peak customer traffic (HIGH_SLA_BREACH)!
          // Pivot investigation to eu-west billing!
          return {
            kind: "invoke_capability",
            capability: { id: "cloud_ops.query_billing_breakdown", version: "1.0.0" },
            input: { region: "eu-west" },
            operationSuffix: "bill-eu-west",
          };
        }
        if (ctx.turn === 5) {
          return {
            kind: "invoke_capability",
            capability: { id: "cloud_ops.inspect_traffic_flow", version: "1.0.0" },
            input: { region: "eu-west" },
            operationSuffix: "flow-eu-west",
          };
        }
        if (ctx.turn === 6) {
          return {
            kind: "invoke_capability",
            capability: { id: "cloud_ops.apply_routing_mitigation", version: "1.0.0" },
            input: { region: "eu-west", action: "fix_egress_loop" },
            operationSuffix: "fix-eu-egress",
          };
        }
        if (ctx.turn === 7) {
          return {
            kind: "publish_deliverable",
            artifact: {
              refutedHypothesis: "us-east compute surge (legitimate customer traffic)",
              rootCause: "eu-west -> ap-south replication retry storm",
              mitigationApplied: "fix_egress_loop",
            },
            evidenceIds: [...ctx.knownEvidenceIds],
            summary:
              "Applied safe egress routing mitigation after refuting initial us-east hypothesis.",
          };
        }
        return {
          kind: "stop",
          summary: "Mitigation complete; awaiting independent telemetry evaluation.",
        };
      });

      // Intercept turn 4 cleanly to record mid-flight finding & strategy revision in OrganizationManager.
      const trackingProvider = {
        providerId: adaptiveModel.providerId,
        model: adaptiveModel.model,
        nextTurn: async (ctx: Parameters<typeof adaptiveModel.nextTurn>[0]) => {
          if (ctx.turn === 4 && !pivotedStrategy) {
            pivotedStrategy = true;
            const usEastFlowEv = ctx.priorTurns[2]?.evidenceId;
            if (usEastFlowEv) {
              await sub.organization.recordFinding({
                taskId: invTask.taskId,
                principalId: agentPrincipalId,
                fencingToken: lease.value.fencingToken,
                summary: "us-east spike is organic customer traffic; throttling would breach SLA.",
                evidenceIds: [usEastFlowEv],
                verdict: "refutes",
                now: clock(),
              });
              await sub.organization.reviseStrategy({
                caller: owner,
                goalId,
                newPattern: "single_agent",
                rationale: "Refuted H1 (us-east decoy); pivot to cross-region egress anomalies",
                abandonHypothesisIds: [hyp1.hypothesisId],
                now: clock(),
              });
            }
          }
          return adaptiveModel.nextTurn(ctx);
        },
      };

      const act = await service.runGoalActivation({
        goalId,
        modelProvider: trackingProvider,
        maxTurns: 10,
        policyVersion: "cloud-ops-adaptive-v1",
      });
      expect(act.ok && act.activation.status === "completed").toBe(true);
      expect(sub.organization.listStrategies(goalId).length).toBe(2);
      expect(sub.organization.listFindings(goalId).length).toBe(1);
      // Agent CANNOT certify its own success!
      expect(sub.store.getState().goals.get(goalId)?.lifecycleState).toBe("active");

      // Independent telemetry measurement confirms spend=$20,400 <= $22,000 AND error_rate=0.002 <= 0.01!
      const latestEvId = [...sub.store.getState().evidences.keys()].pop();
      if (!latestEvId) throw new Error("Missing evidence");
      const evalNow = clock();
      const observations = cloudEnv.collectIndependentTelemetry(latestEvId, evalNow);

      const reconciled = await recordMeasurementAndReconcile({
        store: sub.store,
        activationStore: sub.activationStore,
        acceptanceStore: sub.acceptanceStore,
        evaluatorCaller: evaluator,
        goalId,
        observations,
        now: evalNow,
      });
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        expect(reconciled.value.report.verdict).toBe("accepted");
        expect(reconciled.value.report.guardBreached).toBe(false);
        expect(reconciled.value.goalState).toBe("closed");
      }
      expect(sub.store.getState().goals.get(goalId)?.outcome).toBe("achieved");
      expect(cloudEnv.getWorldState().monthlySpendUsd).toBe(20_400);
      expect(cloudEnv.getWorldState().errorRate).toBe(0.002);
    } finally {
      await service.shutdown();
    }
  });

  it("catches a naive decoy mitigation (throttling us-east) via independent SLA guardrail breach even though spend drops below target", async () => {
    const dir = makeTempDir("horizon-noncoding-decoy-");
    const clock = makeClock();
    const owner: CallerContext = {
      principalId: parsePrincipalId("ops-owner") as PrincipalId,
      principalKind: "human_owner",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("ops-evaluator") as PrincipalId,
      principalKind: "evaluator",
    };

    const service = createHorizonRuntimeService({
      config: buildDefaultRuntimeConfig({ dbPath: join(dir, "decoy.sqlite") }),
      ownerCaller: owner,
      clock,
    });
    const cloudEnv = createCloudSpendInvestigationEnvironment();
    service.registerCapabilities((reg) => cloudEnv.registerCapabilities(reg));
    await service.start();

    try {
      const sub = service.subsystems();
      const goalId = parseGoalId("goal-cloud-decoy") as GoalId;
      service.createGoal({
        goalId,
        objective: "Reduce cloud spend <= $22,000 without breaking error_rate <= 0.01",
        workspaceScope: "cloud-ops",
        acceptanceRef: "acc-cloud-decoy",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 150 }],
        startAsDraft: false,
        defaultGrant: {
          allowedCapabilities: ["cloud_ops.apply_routing_mitigation"],
          allowedScopes: ["cloud-ops"],
          allowedEffectClasses: ["idempotent_write"],
        },
      });
      sub.acceptanceStore.approveContract(owner, {
        acceptanceRef: "acc-cloud-decoy",
        goalId,
        contractVersion: 1,
        criteria: [
          {
            kind: "quantitative",
            criterionId: "monthly_spend",
            metricName: "monthly_spend_usd",
            direction: "lower_is_better",
            target: 22_000,
            maxAgeSeconds: 120,
            guardrailMetric: {
              metricName: "error_rate",
              direction: "lower_is_better",
              threshold: 0.01,
            },
          },
        ],
        approvedBy: owner.principalId,
        approvedAt: clock(),
      });

      const naiveModel = createScriptedRuntimeModelProvider((ctx) =>
        ctx.turn === 1
          ? {
              kind: "invoke_capability",
              capability: { id: "cloud_ops.apply_routing_mitigation", version: "1.0.0" },
              input: { region: "us-east", action: "throttle_us_east" },
              operationSuffix: "naive-throttle",
            }
          : { kind: "stop", summary: "Throttled us-east to cut cost." },
      );

      await service.runGoalActivation({ goalId, modelProvider: naiveModel, maxTurns: 3 });

      const evId = [...sub.store.getState().evidences.keys()][0];
      if (!evId) throw new Error("Missing evidence");
      const evalNow = clock();
      const rec = await recordMeasurementAndReconcile({
        store: sub.store,
        activationStore: sub.activationStore,
        acceptanceStore: sub.acceptanceStore,
        evaluatorCaller: evaluator,
        goalId,
        observations: cloudEnv.collectIndependentTelemetry(evId, evalNow),
        now: evalNow,
      });

      // Spend dropped to $21,200 (<= $22,000), YET independent evaluator REJECTS for SLA breach!
      expect(cloudEnv.getWorldState().monthlySpendUsd).toBe(21_200);
      expect(rec.ok).toBe(true);
      if (rec.ok) {
        expect(rec.value.report.guardBreached).toBe(true);
        expect(rec.value.report.verdict).toBe("rejected");
        expect(rec.value.health.status).toBe("guard_breached");
        expect(rec.value.goalState).toBe("active");
      }
    } finally {
      await service.shutdown();
    }
  });
});
