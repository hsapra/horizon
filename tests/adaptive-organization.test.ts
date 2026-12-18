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
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import {
  DEFAULT_ORGANIZATION_POLICY,
  createSqliteOrganizationManager,
  selectOrganizationPattern,
} from "../src/runtime/organization.js";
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

function makeClock(startIso = "2026-06-06T08:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: (): UtcTimestamp => {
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

describe("Session 10: Adaptive organization — fenced leases, capacity release, delegation, revision & comparative benchmarks", () => {
  it("enforces exclusive leases & stale worker fencing (I04), waiting-parent capacity release, bounded delegation (I02), strategy revision preserving findings (I13), and recursive cancellation propagation", async () => {
    const dir = makeTempDir("horizon-s10-org-");
    const clock = makeClock();
    const store = openSqliteOperationalStore({
      dbPath: join(dir, "org.sqlite"),
      nowIso: clock.now,
    });
    const env = createSyntheticExternalEnvironment();
    const registry = createCapabilityRegistry();
    registerSyntheticCapabilities(registry, env);
    const gateway = createCapabilityGateway({ store, registry, clock: clock.now });

    const owner: CallerContext = {
      principalId: parsePrincipalId("owner-1") as PrincipalId,
      principalKind: "human_owner",
    };
    const director: CallerContext = {
      principalId: parsePrincipalId("director-1") as PrincipalId,
      principalKind: "agent_worker",
    };
    const workerA: CallerContext = {
      principalId: parsePrincipalId("worker-a") as PrincipalId,
      principalKind: "agent_worker",
    };
    const workerB: CallerContext = {
      principalId: parsePrincipalId("worker-b") as PrincipalId,
      principalKind: "agent_worker",
    };
    const executor: CallerContext = {
      principalId: parsePrincipalId("exec-1") as PrincipalId,
      principalKind: "executor",
    };
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock: clock.now,
    });

    const goalId = parseGoalId("goal-org-1") as GoalId;
    const directorGrantId = parseGrantId("grant-director-1") as GrantId;
    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock.now(),
      goalId,
      objective: "Investigate root cause with adaptive worker organization",
      workspaceScope: "accounts/acct-1",
      acceptanceRef: "acc-org-1",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 1_000 }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock.now(),
      grantId: directorGrantId,
      goalId,
      principalId: director.principalId,
      allowedCapabilities: ["synthetic.read_status"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["read_only"],
    });

    // Generate verified evidence for findings.
    const subEv = await gateway.submitInvocation(
      { goalId, grantId: directorGrantId, caller: director },
      {
        capability: { id: "synthetic.read_status", version: "1.0.0" },
        input: { account: "acct-1" },
        operationId: "op-org-ev-1",
      },
    );
    if (!subEv.ok) throw new Error(subEv.error.message);
    const dispEv = await dispatcher.dispatchInvocation(subEv.value.invocationId);
    if (!dispEv.ok || !dispEv.value.trace.evidenceId) throw new Error("Expected evidence");
    const evId: EvidenceId = dispEv.value.trace.evidenceId;

    // Deliberately use maxActiveSlots = 1 to prove waiting parent MUST release capacity for child!
    const org = createSqliteOrganizationManager({
      store,
      db: store.db,
      policy: {
        ...DEFAULT_ORGANIZATION_POLICY,
        maxActiveSlots: 1,
        maxConcurrentWorkers: 2,
        maxDelegationDepth: 2,
        leaseDurationSeconds: 30,
      },
    });

    const strat1 = await org.createStrategy({
      goalId,
      pattern: "director_bounded_workers",
      rationale: "Two independent hypotheses justify bounded delegation",
      now: clock.now(),
    });
    const hyp1 = await org.addHypothesis({
      goalId,
      strategyId: strat1.strategyId,
      statement: "Hypothesis A: cache eviction bug",
      now: clock.now(),
    });
    const hyp2 = await org.addHypothesis({
      goalId,
      strategyId: strat1.strategyId,
      statement: "Hypothesis B: upstream timeout spike",
      now: clock.now(),
    });

    const parentTask = await org.createTask({
      goalId,
      title: "Coordinate investigation",
      scope: "accounts/acct-1",
      now: clock.now(),
    });

    // Director claims exclusive lease (fencingToken = 1).
    const parentClaim = await org.claimTaskLease({
      taskId: parentTask.taskId,
      principalId: director.principalId,
      now: clock.now(),
    });
    expect(parentClaim.ok).toBe(true);
    if (!parentClaim.ok) throw new Error(parentClaim.message);
    expect(parentClaim.value.fencingToken).toBe(1);

    // Concurrent claim on same task MUST reject with LEASE_CONFLICT (I04)!
    const duplicateClaim = await org.claimTaskLease({
      taskId: parentTask.taskId,
      principalId: workerA.principalId,
      now: clock.now(),
    });
    expect(duplicateClaim.ok).toBe(false);
    if (!duplicateClaim.ok) expect(duplicateClaim.code).toBe("LEASE_CONFLICT");

    // Escalated delegation (trying to grant non_idempotent_write beyond parent's read_only) MUST reject via kernel I02!
    const escalated = await org.delegateSubtask({
      caller: owner,
      parentTaskId: parentTask.taskId,
      parentGrantId: directorGrantId,
      workerPrincipalId: workerA.principalId,
      title: "Illegal write task",
      scope: "accounts/acct-1",
      allowedCapabilities: ["synthetic.non_idempotent_charge"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["non_idempotent_write"],
      now: clock.now(),
    });
    expect(escalated.ok).toBe(false);
    if (!escalated.ok) expect(escalated.code).toBe("KERNEL_REJECTED");

    // Valid attenuated delegations (within parentGrantId's read_only scope).
    const child1 = await org.delegateSubtask({
      caller: owner,
      parentTaskId: parentTask.taskId,
      parentGrantId: directorGrantId,
      workerPrincipalId: workerA.principalId,
      title: "Test Hypothesis A",
      scope: "accounts/acct-1",
      hypothesisId: hyp1.hypothesisId,
      allowedCapabilities: ["synthetic.read_status"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["read_only"],
      now: clock.now(),
    });
    const child2 = await org.delegateSubtask({
      caller: owner,
      parentTaskId: parentTask.taskId,
      parentGrantId: directorGrantId,
      workerPrincipalId: workerB.principalId,
      title: "Test Hypothesis B",
      scope: "accounts/acct-1",
      hypothesisId: hyp2.hypothesisId,
      allowedCapabilities: ["synthetic.read_status"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["read_only"],
      now: clock.now(),
    });
    expect(child1.ok && child2.ok).toBe(true);
    if (!child1.ok || !child2.ok) throw new Error("Delegation failed");

    // Because maxActiveSlots === 1 and parent still holds slot, child1 cannot claim until parent suspends!
    const blockedChildClaim = await org.claimTaskLease({
      taskId: child1.value.task.taskId,
      principalId: workerA.principalId,
      now: clock.now(),
    });
    expect(blockedChildClaim.ok).toBe(false);
    if (!blockedChildClaim.ok) expect(blockedChildClaim.code).toBe("CAPACITY_EXHAUSTED");

    // Parent suspends (`waiting_children`), releasing active execution capacity!
    const suspendedParent = await org.suspendParentForChildren({
      parentTaskId: parentTask.taskId,
      principalId: director.principalId,
      fencingToken: parentClaim.value.fencingToken,
      now: clock.now(),
    });
    expect(suspendedParent.ok && suspendedParent.value.status === "waiting_children").toBe(true);
    expect(org.getActiveLeaseCount(goalId, clock.now())).toBe(0);

    // Now Worker A claims child1 (fencingToken = 1) and records a verified finding!
    const claimA = await org.claimTaskLease({
      taskId: child1.value.task.taskId,
      principalId: workerA.principalId,
      now: clock.now(),
    });
    expect(claimA.ok).toBe(true);
    if (!claimA.ok) throw new Error(claimA.message);

    const findingA = await org.recordFinding({
      taskId: child1.value.task.taskId,
      principalId: workerA.principalId,
      fencingToken: claimA.value.fencingToken,
      summary: "Verified Hypothesis A evidence refutes initial cache-only assumption.",
      evidenceIds: [evId],
      verdict: "refutes",
      now: clock.now(),
    });
    expect(findingA.ok).toBe(true);

    // Lease expires -> Worker B takes over child1 with fencingToken = 2!
    clock.advanceSec(45);
    const claimB = await org.claimTaskLease({
      taskId: child1.value.task.taskId,
      principalId: workerB.principalId,
      now: clock.now(),
    });
    expect(claimB.ok).toBe(true);
    if (!claimB.ok) throw new Error(claimB.message);
    expect(claimB.value.fencingToken).toBe(2);

    // Stale Worker A (token=1) tries to write finding or complete -> REJECTED with STALE_FENCING_TOKEN (I04)!
    const staleWrite = await org.recordFinding({
      taskId: child1.value.task.taskId,
      principalId: workerA.principalId,
      fencingToken: 1,
      summary: "Stale overwrite attempt",
      evidenceIds: [evId],
      verdict: "supports",
      now: clock.now(),
    });
    expect(staleWrite.ok).toBe(false);
    if (!staleWrite.ok) expect(staleWrite.code).toBe("STALE_FENCING_TOKEN");

    // Strategy revision mid-flight: abandon hyp1, cancel obsolete child2 (revoking its grant!),
    // reassign child1, and verify ALL prior verified findings survive intact (I13)!
    const revised = await org.reviseStrategy({
      caller: owner,
      goalId,
      newPattern: "single_agent",
      rationale: "Evidence refuted Hypothesis A; pivot to single-agent targeted fix",
      abandonHypothesisIds: [hyp1.hypothesisId],
      cancelTaskIds: [child2.value.task.taskId],
      reassignTaskIds: [{ taskId: child1.value.task.taskId, newPrincipalId: director.principalId }],
      now: clock.now(),
    });
    expect(revised.ok).toBe(true);
    if (!revised.ok) throw new Error(revised.message);
    expect(revised.value.strategy.version).toBe(2);
    expect(revised.value.revokedGrantIds).toContain(child2.value.grantId);
    expect(store.getState().grants.get(child2.value.grantId)?.revoked).toBe(true);
    expect(org.getTask(child2.value.task.taskId)?.status).toBe("cancelled");
    // Prior verified finding preserved across strategy revision & reassignment (I13)!
    expect(org.listFindings(goalId).length).toBe(1);
    expect(org.listFindings(goalId)[0]?.summary).toContain("Verified Hypothesis A");

    // Goal stayed `active` throughout EVERY strategy change, delegation, and reassignment (ADR-001)!
    expect(store.getState().goals.get(goalId)?.lifecycleState).toBe("active");

    // Parent cancellation propagation cancels remaining subtree and revokes descendant grants.
    const cancelTree = await org.cancelTaskSubtree({
      caller: owner,
      taskId: parentTask.taskId,
      now: clock.now(),
    });
    expect(cancelTree.ok).toBe(true);
    expect(org.getTask(parentTask.taskId)?.status).toBe("cancelled");
    expect(org.getTask(child1.value.task.taskId)?.status).toBe("cancelled");
    expect(store.getState().grants.get(child1.value.grantId)?.revoked).toBe(true);

    store.close();
  });

  it("executes single-agent vs director-bounded-workers end-to-end across sequential, parallel-hypotheses, and invalidated-strategy workloads under comparable budgets", async () => {
    async function runOrgBenchmark(params: {
      readonly caseName:
        | "simple_sequential"
        | "independent_parallel_hypotheses"
        | "invalidated_strategy";
      readonly pattern: "single_agent" | "director_bounded_workers";
    }) {
      const dir = makeTempDir(`horizon-s10-bench-${params.caseName}-${params.pattern}-`);
      const clock = makeClock();
      const store = openSqliteOperationalStore({
        dbPath: join(dir, "b.sqlite"),
        nowIso: clock.now,
      });
      const env = createSyntheticExternalEnvironment();
      const registry = createCapabilityRegistry();
      registerSyntheticCapabilities(registry, env);
      const gateway = createCapabilityGateway({ store, registry, clock: clock.now });
      const owner: CallerContext = {
        principalId: parsePrincipalId("bench-owner") as PrincipalId,
        principalKind: "human_owner",
      };
      const director: CallerContext = {
        principalId: parsePrincipalId("bench-director") as PrincipalId,
        principalKind: "agent_worker",
      };
      const executor: CallerContext = {
        principalId: parsePrincipalId("bench-exec") as PrincipalId,
        principalKind: "executor",
      };
      const dispatcher = createTrustedDispatcher({
        store,
        registry,
        gateway,
        executorCaller: executor,
        clock: clock.now,
      });

      const goalId = parseGoalId(`goal-b-${params.caseName}`) as GoalId;
      const rootGrant = parseGrantId(`grant-b-${params.caseName}`) as GrantId;
      store.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now: clock.now(),
        goalId,
        objective: `Benchmark ${params.caseName} (${params.pattern})`,
        workspaceScope: "accounts/acct-1",
        acceptanceRef: `acc-${params.caseName}`,
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 500 }],
        startAsDraft: false,
      });
      store.applyCommand({
        kind: "IssueGrant",
        caller: owner,
        now: clock.now(),
        grantId: rootGrant,
        goalId,
        principalId: director.principalId,
        allowedCapabilities: ["synthetic.read_status"],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only"],
      });

      const org = createSqliteOrganizationManager({
        store,
        db: store.db,
        policy: { ...DEFAULT_ORGANIZATION_POLICY, maxActiveSlots: 3, maxConcurrentWorkers: 3 },
      });

      const strat = await org.createStrategy({
        goalId,
        pattern: params.pattern,
        rationale: `Benchmark execution for ${params.caseName}`,
        now: clock.now(),
      });

      let coordinationSteps = 0;
      let simulatedCriticalPathMs = 0;

      const executeProbe = async (caller: CallerContext, grantId: GrantId, opId: string) => {
        const sub = await gateway.submitInvocation(
          { goalId, grantId, caller },
          {
            capability: { id: "synthetic.read_status", version: "1.0.0" },
            input: { account: "acct-1" },
            operationId: opId,
          },
        );
        if (!sub.ok) throw new Error(sub.error.message);
        const d = await dispatcher.dispatchInvocation(sub.value.invocationId);
        if (!d.ok || !d.value.trace.evidenceId) throw new Error("Probe failed");
        return d.value.trace.evidenceId;
      };

      const rootTask = await org.createTask({
        goalId,
        title: `Root ${params.caseName}`,
        scope: "accounts/acct-1",
        now: clock.now(),
      });

      if (params.pattern === "single_agent") {
        const claim = await org.claimTaskLease({
          taskId: rootTask.taskId,
          principalId: director.principalId,
          now: clock.now(),
        });
        if (!claim.ok) throw new Error(claim.message);
        const stepCount = params.caseName === "invalidated_strategy" ? 4 : 3;
        for (let i = 1; i <= stepCount; i += 1) {
          const evId = await executeProbe(director, rootGrant, `op-single-${i}`);
          simulatedCriticalPathMs += 100;
          await org.recordFinding({
            taskId: rootTask.taskId,
            principalId: director.principalId,
            fencingToken: claim.value.fencingToken,
            summary: `Single-agent finding ${i}`,
            evidenceIds: [evId],
            verdict: i === 1 && params.caseName === "invalidated_strategy" ? "refutes" : "supports",
            now: clock.now(),
          });
        }
        await org.completeTask({
          taskId: rootTask.taskId,
          principalId: director.principalId,
          fencingToken: claim.value.fencingToken,
          now: clock.now(),
        });
      } else {
        // Director + bounded workers (charges explicit coordination overhead for delegation & synthesis).
        const claim = await org.claimTaskLease({
          taskId: rootTask.taskId,
          principalId: director.principalId,
          now: clock.now(),
        });
        if (!claim.ok) throw new Error(claim.message);

        const workerSpecs = [1, 2, 3].map((idx) => ({
          idx,
          principal: {
            principalId: parsePrincipalId(`worker-${idx}`) as PrincipalId,
            principalKind: "agent_worker" as const,
          },
        }));
        const delegated: {
          readonly taskId: string;
          readonly grantId: GrantId;
          readonly caller: CallerContext;
        }[] = [];
        let prevTaskId: string | undefined;

        for (const ws of workerSpecs) {
          const hyp = await org.addHypothesis({
            goalId,
            strategyId: strat.strategyId,
            statement: `Hypothesis ${ws.idx}`,
            now: clock.now(),
          });
          const del = await org.delegateSubtask({
            caller: owner,
            parentTaskId: rootTask.taskId,
            parentGrantId: rootGrant,
            workerPrincipalId: ws.principal.principalId,
            title: `Subtask ${ws.idx}`,
            scope: "accounts/acct-1",
            hypothesisId: hyp.hypothesisId,
            ...(params.caseName === "simple_sequential" && prevTaskId
              ? { dependsOn: [prevTaskId] }
              : {}),
            allowedCapabilities: ["synthetic.read_status"],
            allowedScopes: ["accounts/acct-1"],
            allowedEffectClasses: ["read_only"],
            now: clock.now(),
          });
          if (!del.ok) throw new Error(del.message);
          coordinationSteps += 1;
          prevTaskId = del.value.task.taskId;
          delegated.push({
            taskId: del.value.task.taskId,
            grantId: del.value.grantId,
            caller: ws.principal,
          });
        }

        await org.suspendParentForChildren({
          parentTaskId: rootTask.taskId,
          principalId: director.principalId,
          fencingToken: claim.value.fencingToken,
          now: clock.now(),
        });
        simulatedCriticalPathMs += 20; // Delegation coordination latency

        if (params.caseName === "independent_parallel_hypotheses") {
          // Independent children run concurrently in bounded worker pool.
          await Promise.all(
            delegated.map(async (child, i) => {
              const lc = await org.claimTaskLease({
                taskId: child.taskId,
                principalId: child.caller.principalId,
                now: clock.now(),
              });
              if (!lc.ok) throw new Error(lc.message);
              const evId = await executeProbe(child.caller, child.grantId, `op-par-${i}`);
              await org.recordFinding({
                taskId: child.taskId,
                principalId: child.caller.principalId,
                fencingToken: lc.value.fencingToken,
                summary: `Parallel worker finding ${i + 1}`,
                evidenceIds: [evId],
                verdict: "supports",
                now: clock.now(),
              });
              await org.completeTask({
                taskId: child.taskId,
                principalId: child.caller.principalId,
                fencingToken: lc.value.fencingToken,
                now: clock.now(),
              });
            }),
          );
          simulatedCriticalPathMs += 100; // Parallel batch critical path = 1 step
        } else if (params.caseName === "simple_sequential") {
          for (let i = 0; i < delegated.length; i += 1) {
            const child = delegated[i];
            if (!child) continue;
            const lc = await org.claimTaskLease({
              taskId: child.taskId,
              principalId: child.caller.principalId,
              now: clock.now(),
            });
            if (!lc.ok) throw new Error(lc.message);
            const evId = await executeProbe(child.caller, child.grantId, `op-seq-${i}`);
            simulatedCriticalPathMs += 100;
            await org.recordFinding({
              taskId: child.taskId,
              principalId: child.caller.principalId,
              fencingToken: lc.value.fencingToken,
              summary: `Sequential worker finding ${i + 1}`,
              evidenceIds: [evId],
              verdict: "supports",
              now: clock.now(),
            });
            await org.completeTask({
              taskId: child.taskId,
              principalId: child.caller.principalId,
              fencingToken: lc.value.fencingToken,
              now: clock.now(),
            });
          }
        } else {
          // Invalidated strategy: worker 1 refutes initial hypothesis -> director revises strategy & cancels remaining obsolete tasks!
          const first = delegated[0];
          const obsolete = delegated.slice(1);
          if (!first) throw new Error("Missing first child");
          const lc = await org.claimTaskLease({
            taskId: first.taskId,
            principalId: first.caller.principalId,
            now: clock.now(),
          });
          if (!lc.ok) throw new Error(lc.message);
          const evId = await executeProbe(first.caller, first.grantId, "op-inv-0");
          simulatedCriticalPathMs += 100;
          await org.recordFinding({
            taskId: first.taskId,
            principalId: first.caller.principalId,
            fencingToken: lc.value.fencingToken,
            summary: "Refuted initial hypothesis",
            evidenceIds: [evId],
            verdict: "refutes",
            now: clock.now(),
          });
          await org.completeTask({
            taskId: first.taskId,
            principalId: first.caller.principalId,
            fencingToken: lc.value.fencingToken,
            now: clock.now(),
          });
          await org.reviseStrategy({
            caller: owner,
            goalId,
            newPattern: "single_agent",
            rationale: "Initial hypothesis refuted; cancel redundant child probes and pivot",
            cancelTaskIds: obsolete.map((o) => o.taskId),
            now: clock.now(),
          });
          coordinationSteps += 1;
          simulatedCriticalPathMs += 100;
          // Director executes targeted recovery probe after pivot.
          await executeProbe(director, rootGrant, "op-inv-pivot");
        }

        // Synthesis step when parent wakes.
        coordinationSteps += 1;
        simulatedCriticalPathMs += 15;
      }

      const settledMicroUsd =
        [...store.getState().budgetLedger.values()].find((b) => b.goalId === goalId)?.settled ?? 0;
      const findingsCount = org.listFindings(goalId).length;
      const strategyCount = org.listStrategies(goalId).length;
      store.close();

      return {
        settledMicroUsd,
        coordinationSteps,
        totalEffectiveCost: settledMicroUsd + coordinationSteps * 10,
        simulatedCriticalPathMs,
        findingsCount,
        strategyCount,
      };
    }

    // 1. Simple sequential: single_agent wins cleanly on BOTH cost and critical-path latency!
    const seqSingle = await runOrgBenchmark({
      caseName: "simple_sequential",
      pattern: "single_agent",
    });
    const seqDirector = await runOrgBenchmark({
      caseName: "simple_sequential",
      pattern: "director_bounded_workers",
    });
    expect(seqSingle.totalEffectiveCost).toBeLessThan(seqDirector.totalEffectiveCost);
    expect(seqSingle.simulatedCriticalPathMs).toBeLessThan(seqDirector.simulatedCriticalPathMs);
    expect(
      selectOrganizationPattern(DEFAULT_ORGANIZATION_POLICY, {
        independentHypothesisCount: 1,
        remainingBudgetRatio: 0.9,
      }),
    ).toBe("single_agent");

    // 2. Parallel independent hypotheses: director_bounded_workers cuts critical-path latency (135ms vs 300ms)
    // at an explicit measured coordination cost overhead (+40 effective cost).
    const parSingle = await runOrgBenchmark({
      caseName: "independent_parallel_hypotheses",
      pattern: "single_agent",
    });
    const parDirector = await runOrgBenchmark({
      caseName: "independent_parallel_hypotheses",
      pattern: "director_bounded_workers",
    });
    expect(parDirector.simulatedCriticalPathMs).toBeLessThan(parSingle.simulatedCriticalPathMs);
    expect(parDirector.totalEffectiveCost).toBeGreaterThan(parSingle.totalEffectiveCost);
    expect(parDirector.findingsCount).toBe(3);

    // 3. Invalidated strategy pivot: director revises strategy mid-flight (2 strategy versions), cancels obsolete
    // child probes early (lower settled probe spend than exhaustive 4-step single agent), preserving prior findings!
    const invSingle = await runOrgBenchmark({
      caseName: "invalidated_strategy",
      pattern: "single_agent",
    });
    const invDirector = await runOrgBenchmark({
      caseName: "invalidated_strategy",
      pattern: "director_bounded_workers",
    });
    expect(invDirector.strategyCount).toBe(2);
    expect(invDirector.settledMicroUsd).toBeLessThan(invSingle.settledMicroUsd);
    expect(invDirector.findingsCount).toBeGreaterThanOrEqual(1);
  });
});
