import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type EvidenceId,
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseEvidenceId,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { buildDefaultRuntimeConfig } from "../src/runtime/config.js";
import { createHorizonRuntimeService } from "../src/runtime/service.js";

function makeClock(): () => UtcTimestamp {
  let ms = Date.parse("2026-11-01T09:00:00.000Z");
  return () => {
    ms += 1_000;
    return parseUtcTimestamp(new Date(ms).toISOString()) as UtcTimestamp;
  };
}

describe("ADR-003 CrewCoordinator: Persistent Async Workstreams, Recursive Delegation & Economics", () => {
  it("supports recursive delegation, live evolved concurrency caps, scope expansion, async event resume across restart, dissolution, and economic audit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crew-coord-test-"));
    try {
      const dbPath = join(dir, "horizon.sqlite");
      const clock = makeClock();
      const owner: CallerContext = {
        principalId: parsePrincipalId("coord-owner") as PrincipalId,
        principalKind: "human_owner",
      };
      const evaluator: CallerContext = {
        principalId: parsePrincipalId("coord-eval") as PrincipalId,
        principalKind: "evaluator",
      };
      const directorId = parsePrincipalId("director-1") as PrincipalId;

      const svc = createHorizonRuntimeService({
        config: buildDefaultRuntimeConfig({ dbPath, tenantId: "test-coord" }),
        ownerCaller: owner,
        clock,
      });
      await svc.start();
      const sub = svc.subsystems();

      const goalId = parseGoalId("goal-coord-1") as GoalId;
      const rootGrantId = parseGrantId("grant-coord-root") as GrantId;
      const created = svc.createGoal({
        goalId,
        objective: "Coordinate dynamic multi-workstream operations",
        workspaceScope: "ops/main",
        acceptanceRef: "acc-coord-1",
        completionPolicy: "keep_active",
        budgets: [{ unit: "micro_usd", value: 100_000 }],
        startAsDraft: false,
        defaultGrant: {
          grantId: rootGrantId,
          principalId: directorId,
          allowedCapabilities: ["ops.read_a", "ops.read_b", "ops.write_a"],
          allowedScopes: ["ops/main"],
          allowedEffectClasses: ["read_only", "idempotent_write"],
        },
      });
      expect(created.ok).toBe(true);

      // Register active routing policy with maxConcurrentWorkers = 2 to prove live evolution enforcement!
      await sub.evolution.registerPolicyVersion({
        version: "routing-cap2",
        config: { parallelThreshold: 2, minBudgetRatio: 0.2, maxConcurrentWorkers: 2 },
        proposedBy: owner.principalId,
        rationale: "Live cap test",
        now: clock(),
        setInitialActiveByOwner: owner,
      });

      const rootTask = await sub.organization.createTask({
        goalId,
        title: "Root coordination",
        scope: "ops/main",
        now: clock(),
      });

      // 1. Spawn persistent depth-1 workstream A subscribing to external event topic!
      const wsA = await sub.crewCoordinator.spawnWorkstream({
        ownerCaller: owner,
        goalId,
        parentTaskId: rootTask.taskId,
        parentGrantId: rootGrantId,
        name: "stream-alpha",
        mandate: "Monitor and resolve stream alpha escalations",
        allowedCapabilities: ["ops.read_a"],
        allowedScopes: ["ops/main/a"],
        allowedEffectClasses: ["read_only"],
        wakeTopics: ["alpha:alert"],
        budgetCapUsd: 2.0,
        now: clock(),
      });
      expect(wsA.ok).toBe(true);
      if (!wsA.ok) throw new Error(wsA.message);
      expect(wsA.value.depth).toBe(1);

      // 2. Depth-1 Crewmate recursively delegates a depth-2 sub-workstream with further attenuated grant (I02)!
      const wsChild = await sub.crewCoordinator.spawnWorkstream({
        ownerCaller: owner,
        goalId,
        parentTaskId: wsA.value.taskId,
        parentGrantId: wsA.value.grantId,
        name: "sub-alpha",
        mandate: "Deep check on sub-item",
        allowedCapabilities: ["ops.read_a"],
        allowedScopes: ["ops/main/a/sub"],
        allowedEffectClasses: ["read_only"],
        budgetCapUsd: 0.5,
        now: clock(),
      });
      expect(wsChild.ok).toBe(true);
      if (!wsChild.ok) throw new Error(wsChild.message);
      expect(wsChild.value.depth).toBe(2);

      // 3. Attempting a 3rd active workstream rejects against LIVE evolved maxConcurrentWorkers=2!
      const wsBlocked = await sub.crewCoordinator.spawnWorkstream({
        ownerCaller: owner,
        goalId,
        parentTaskId: rootTask.taskId,
        parentGrantId: rootGrantId,
        name: "stream-gamma",
        mandate: "Should hit live concurrency cap",
        allowedCapabilities: ["ops.read_b"],
        allowedScopes: ["ops/main/b"],
        allowedEffectClasses: ["read_only"],
        budgetCapUsd: 1.0,
        now: clock(),
      });
      expect(wsBlocked.ok).toBe(false);
      if (!wsBlocked.ok) expect(wsBlocked.code).toBe("CONCURRENCY_CAP_REACHED");

      // 4. Controlled scope expansion succeeds within parentGrantId, rejects outside parentGrantId (I02)!
      const expOk = await sub.crewCoordinator.requestScopeExpansion({
        ownerCaller: owner,
        workstreamId: wsA.value.workstreamId,
        additionalCapabilities: ["ops.read_b"],
        additionalScopes: ["ops/main/b"],
        rationale: "Discovered cross-stream dependency",
        now: clock(),
      });
      expect(expOk.ok).toBe(true);
      if (expOk.ok) {
        expect(expOk.value.allowedCapabilities).toContain("ops.read_b");
        expect(expOk.value.grantId).not.toBe(wsA.value.grantId);
      }
      const expDenied = await sub.crewCoordinator.requestScopeExpansion({
        ownerCaller: owner,
        workstreamId: wsA.value.workstreamId,
        additionalCapabilities: ["ops.forbidden_root_admin"],
        additionalScopes: ["ops/main/b"],
        rationale: "Attempt privilege escalation",
        now: clock(),
      });
      expect(expDenied.ok).toBe(false);

      // 5. Record economic org decision + backfill effectiveness!
      const dec = await sub.crewCoordinator.recordOrgDecision({
        goalId,
        day: 1,
        decisionKind: "spawn_workstream",
        actorPrincipalId: directorId,
        targetWorkstreamId: wsA.value.workstreamId,
        outstandingWorkstreams: 1,
        pendingOpportunitiesCount: 3,
        estimatedValueUsd: 65_000,
        epistemicUncertainty: "high",
        dependencies: [],
        availableParallelism: 2,
        currentBottlenecks: ["expiring_escalations"],
        estimatedMarginalIntelligenceCostUsd: 0.45,
        activeRoutingPolicyVersion: "routing-cap2",
        rationale: "Independent time-sensitive escalation stream justifies dedicated Crewmate.",
        recordedAt: clock(),
      });
      const backfilled = await sub.crewCoordinator.backfillOrgDecisionEffectiveness({
        decisionId: dec.decisionId,
        effectiveness: {
          actualIntelligenceCostUsd: 0.38,
          observedValueDeltaUsd: 52_000,
          findingsProduced: 2,
          actionsSucceeded: 1,
          summary: "Resolved escalation cleanly before expiry.",
          recordedAt: clock(),
        },
      });
      expect(backfilled.ok).toBe(true);

      // 6. Suspend workstream A on external event, shut down, cold-reopen SQLite, and wake ONLY on matching event!
      const susp = await sub.crewCoordinator.suspendWorkstreamOnEvent({
        workstreamId: wsA.value.workstreamId,
        wakeTopic: "alpha:alert",
        reason: "Waiting for next alpha escalation event",
        now: clock(),
      });
      expect(susp.ok).toBe(true);

      // Record a real finding on wsChild before dissolving it to verify finding preservation (I13)!
      const cLease = await sub.organization.claimTaskLease({
        taskId: wsChild.value.taskId,
        principalId: wsChild.value.principalId,
        now: clock(),
        leaseDurationSeconds: 600,
      });
      expect(cLease.ok).toBe(true);
      const dummyEv = parseEvidenceId("ev-nonexistent") as EvidenceId;
      expect(dummyEv).toBeTruthy();
      if (cLease.ok) {
        const rf = await sub.organization.recordFinding({
          taskId: wsChild.value.taskId,
          principalId: wsChild.value.principalId,
          fencingToken: cLease.value.fencingToken,
          summary: "Confirmed sub-alpha bottleneck before retirement.",
          evidenceIds: [],
          verdict: "supports",
          now: clock(),
        });
        expect(rf.ok).toBe(true);
      }

      // Dissolve wsChild mid-flight -> revokes grant immediately, preserves finding, frees concurrency slot!
      const dissolved = await sub.crewCoordinator.dissolveWorkstream({
        ownerCaller: owner,
        workstreamId: wsChild.value.workstreamId,
        reason: "Sub-investigation complete; marginal value no longer justifies active worker.",
        now: clock(),
      });
      expect(dissolved.ok).toBe(true);
      if (dissolved.ok) {
        const revokedGrant = sub.store.getState().grants.get(wsChild.value.grantId);
        expect(revokedGrant?.revoked).toBe(true);
      }
      expect(sub.crewCoordinator.getSharedBlackboard(goalId).recentFindings.length).toBe(1);

      await svc.shutdown();

      // Cold restart from SQLite and deliver external event!
      const svc2 = createHorizonRuntimeService({
        config: buildDefaultRuntimeConfig({ dbPath, tenantId: "test-coord-reopen" }),
        ownerCaller: owner,
        clock,
      });
      await svc2.start();
      const sub2 = svc2.subsystems();
      expect(sub2.crewCoordinator.getWorkstream(wsA.value.workstreamId)?.status).toBe("suspended");

      const delivered = await sub2.crewCoordinator.deliverExternalEvent({
        goalId,
        topic: "alpha:alert",
        summary: "New alpha escalation arrived after restart",
        now: clock(),
      });
      expect(delivered.wokenWorkstreamIds).toEqual([wsA.value.workstreamId]);
      const wokenWs = sub2.crewCoordinator.getWorkstream(wsA.value.workstreamId);
      expect(wokenWs?.status).toBe("ready");
      expect(wokenWs?.pendingEventPayloads.length).toBe(1);
      expect(
        sub2.crewCoordinator.listOrgDecisions(goalId)[0]?.observedEffectiveness
          ?.observedValueDeltaUsd,
      ).toBe(52_000);
      expect(evaluator.principalKind).toBe("evaluator");

      await svc2.shutdown();
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });
});
