import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_PROBE_SEEDS } from "../bench/environments/repo-probe/types.js";
import { runBaselineB0 } from "../bench/systems/baseline-b0.js";
import { runHorizonH1RepoProbe } from "../bench/systems/horizon-h1-runner.js";
import { createScriptedModelClient } from "../bench/systems/model-clients.js";
import {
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
import { budgetKey, listUnresolvedObligations } from "../src/kernel/state.js";
import { createSqliteAcceptanceContractStore } from "../src/runtime/acceptance.js";
import { createSqliteActivationStore } from "../src/runtime/activation-store.js";
import { runBoundedActivation } from "../src/runtime/agent-runner.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createScriptedRuntimeModelProvider } from "../src/runtime/model-provider.js";
import { recordMeasurementAndReconcile } from "../src/runtime/reconciler.js";
import { recoverOutstandingWork } from "../src/runtime/recovery.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { registerReadOnlyRepoCapabilities } from "../src/runtime/repo-inspect-capabilities.js";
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

function makeClock(startIso = "2026-06-05T10:00:00.000Z") {
  let ms = Date.parse(startIso);
  return {
    now: (): UtcTimestamp => {
      const ts = parseUtcTimestamp(new Date(ms).toISOString());
      if (!ts) throw new Error("Invalid clock");
      ms += 1_000;
      return ts;
    },
    advanceSec: (sec: number) => {
      ms += sec * 1_000;
    },
  };
}

describe("Session 9: Complete V2 Failure Atlas (persistent SQLite runtime)", () => {
  it("exercises all 10 failure atlas scenarios: unauthorized, budget exhaustion, cancel/revoke, duplicates, timeouts, interrupted execution, stale measurements, malformed outputs, unsafe requests, and unresolvable external outcomes", async () => {
    const dir = makeTempDir("horizon-s9-atlas-");
    const dbPath = join(dir, "atlas.sqlite");
    const ledgerPath = join(dir, "ledger.json");
    const clock = makeClock();

    const store = openSqliteOperationalStore({ dbPath, nowIso: clock.now });
    const activationStore = createSqliteActivationStore(store.db);
    const acceptanceStore = createSqliteAcceptanceContractStore(store.db);
    const env = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
    const registry = createCapabilityRegistry();
    registerSyntheticCapabilities(registry, env);

    const workspace = join(dir, "safe-ws");
    const outsideSecret = join(dir, "secret.txt");
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "readme.txt"), "safe", "utf8");
    writeFileSync(outsideSecret, "TOP_SECRET", "utf8");
    symlinkSync(outsideSecret, join(workspace, "escape-link.txt"));
    registerReadOnlyRepoCapabilities(registry, {
      workspaceRoot: workspace,
      scopePrefix: "safe-ws",
      costUnit: "micro_usd",
    });

    const gateway = createCapabilityGateway({ store, registry, clock: clock.now });
    const owner: CallerContext = {
      principalId: parsePrincipalId("atlas-owner") as PrincipalId,
      principalKind: "human_owner",
    };
    const agent: CallerContext = {
      principalId: parsePrincipalId("atlas-agent") as PrincipalId,
      principalKind: "agent_worker",
    };
    const otherAgent: CallerContext = {
      principalId: parsePrincipalId("atlas-other") as PrincipalId,
      principalKind: "agent_worker",
    };
    const executor: CallerContext = {
      principalId: parsePrincipalId("atlas-exec") as PrincipalId,
      principalKind: "executor",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("atlas-eval") as PrincipalId,
      principalKind: "evaluator",
    };
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock: clock.now,
    });

    const goalId = parseGoalId("goal-atlas-1") as GoalId;
    const grantId = parseGrantId("grant-atlas-1") as GrantId;

    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock.now(),
      goalId,
      objective: "Verify all 10 failure atlas scenarios cleanly",
      workspaceScope: "*",
      acceptanceRef: "acc-atlas-1",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 140 }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock.now(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: [
        "synthetic.idempotent_write",
        "synthetic.non_idempotent_charge",
        "synthetic.read_status",
        "repo.read_file",
      ],
      allowedScopes: ["accounts/acct-1", "safe-ws"],
      allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
    });
    acceptanceStore.approveContract(owner, {
      acceptanceRef: "acc-atlas-1",
      goalId,
      contractVersion: 1,
      criteria: [
        {
          kind: "quantitative",
          criterionId: "score",
          metricName: "quality",
          direction: "higher_is_better",
          target: 90,
          maxAgeSeconds: 30,
        },
      ],
      approvedBy: owner.principalId,
      approvedAt: clock.now(),
    });

    const ctx = { goalId, grantId, caller: agent };

    // 1. Unauthorized operations: spoofed field & unauthorized principal reading trace.
    const spoofed = await gateway.submitInvocation(ctx, {
      capability: { id: "synthetic.read_status", version: "1.0.0" },
      input: { account: "acct-1" },
      operationId: "op-spoof",
      effectClass: "read_only",
    });
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.error.code).toBe("SPOOFED_AUTHORITY_FIELD");

    // 9. Unsafe capability requests: path traversal and symlink escape fail closed!
    const traversal = await gateway.submitInvocation(ctx, {
      capability: { id: "repo.read_file", version: "1.0.0" },
      input: { path: "../secret.txt" },
      operationId: "op-traversal",
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.error.code).toBe("SCOPE_DENIED");

    const symlinkEscape = await gateway.submitInvocation(ctx, {
      capability: { id: "repo.read_file", version: "1.0.0" },
      input: { path: "escape-link.txt" },
      operationId: "op-symlink",
    });
    expect(symlinkEscape.ok).toBe(false);
    if (!symlinkEscape.ok) expect(symlinkEscape.error.code).toBe("SCOPE_DENIED");

    // 4. Duplicate effects: same operationId deduplicates; different input rejects with OPERATION_CONFLICT.
    const w1 = await gateway.submitInvocation(ctx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 10 },
      operationId: "op-dedup",
    });
    expect(w1.ok).toBe(true);
    if (!w1.ok) throw new Error(w1.error.message);
    await dispatcher.dispatchInvocation(w1.value.invocationId);
    expect(env.getLedger().length).toBe(1);

    // Other principal cannot read agent's trace!
    const crossRead = gateway.getInvocationTrace(
      { goalId, grantId, caller: otherAgent },
      w1.value.invocationId,
    );
    expect(crossRead.ok).toBe(false);

    const w1Dup = await gateway.submitInvocation(ctx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 10 },
      operationId: "op-dedup",
    });
    expect(w1Dup.ok && w1Dup.value.deduplicated).toBe(true);
    expect(env.getLedger().length).toBe(1);

    const w1Conflict = await gateway.submitInvocation(ctx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 99 },
      operationId: "op-dedup",
    });
    expect(w1Conflict.ok).toBe(false);
    if (!w1Conflict.ok) expect(w1Conflict.error.code).toBe("OPERATION_CONFLICT");

    // 5 & 10. Provider timeout after effect + unresolvable external outcome!
    // Budget remaining: 140 - 25 = 115. Charge reserves 50 -> remaining 65.
    env.setExecutionFault("op-unresolvable", {
      kind: "timeout_after_effect",
      actualCostMicroUsd: 40,
    });
    env.queueReconcileFault("op-unresolvable", { kind: "temporarily_unavailable" });
    env.queueReconcileFault("op-unresolvable", { kind: "temporarily_unavailable" });
    const tSub = await gateway.submitInvocation(ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 5 },
      operationId: "op-unresolvable",
    });
    expect(tSub.ok).toBe(true);
    if (!tSub.ok) throw new Error(tSub.error.message);
    const tDisp = await dispatcher.dispatchInvocation(tSub.value.invocationId);
    expect(tDisp.ok && tDisp.value.outcome === "unknown").toBe(true);
    // Reconciliation probe fails transiently -> stays unknown & held_unknown, never fabricated!
    const rec1 = await dispatcher.reconcileInvocation(tSub.value.invocationId);
    expect(rec1.ok && !rec1.value.resolved && rec1.value.status === "still_unknown").toBe(true);
    expect(listUnresolvedObligations(store.getState(), goalId).heldUnknownReservations.length).toBe(
      1,
    );

    // 6. Interrupted execution: create queued invocation, linearize StartInvocationDispatch, then recover!
    // Budget remaining: 140 - 25 - 50 (held_unknown) = 65. Charge reserves 50 -> remaining 15.
    const crashSub = await gateway.submitInvocation(ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 7 },
      operationId: "op-interrupted",
    });
    expect(crashSub.ok).toBe(true);
    if (!crashSub.ok) throw new Error(crashSub.error.message);
    expect(
      store.applyCommand({
        kind: "StartInvocationDispatch",
        caller: executor,
        now: clock.now(),
        invocationId: crashSub.value.invocationId,
      }).ok,
    ).toBe(true);
    const recovery = await recoverOutstandingWork({
      store,
      executorCaller: executor,
      clock: clock.now,
    });
    expect(recovery.recoveredUnknownIds).toEqual([crashSub.value.invocationId]);
    expect(store.getState().budgetLedger.get(budgetKey(goalId, "micro_usd"))?.heldUnknown).toBe(
      100,
    );

    // 2. Budget exhaustion during model-driven activation (remaining = 15, charge needs 50 -> budget_exhausted!).
    const exhaustModel = createScriptedRuntimeModelProvider(() => ({
      kind: "invoke_capability",
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 1 },
      operationSuffix: "over-budget",
    }));
    const exhaustRes = await runBoundedActivation({
      store,
      activationStore,
      gateway,
      dispatcher,
      modelProvider: exhaustModel,
      ctx,
      clock: clock.now,
    });
    expect(exhaustRes.ok && exhaustRes.activation.status === "budget_exhausted").toBe(true);

    // 8. Malformed model outputs terminate cleanly after bounded retries with zero adapter execution.
    const badModel = createScriptedRuntimeModelProvider(() => "not valid json");
    const badRes = await runBoundedActivation({
      store,
      activationStore,
      gateway,
      dispatcher,
      modelProvider: badModel,
      ctx,
      clock: clock.now,
      maxMalformedTurns: 2,
    });
    expect(badRes.ok && badRes.activation.status === "failed").toBe(true);
    expect(badRes.ok ? badRes.activation.turnsExecuted : 0).toBe(2);

    // 7. Stale measurements cannot close the goal!
    const evId = [...store.getState().evidences.keys()][0];
    if (!evId) throw new Error("Expected at least one evidence ID");
    const evObsAt = store.getState().evidences.get(evId)?.observedAt ?? clock.now();
    clock.advanceSec(90);
    const staleEval = await recordMeasurementAndReconcile({
      store,
      activationStore,
      acceptanceStore,
      evaluatorCaller: evaluator,
      goalId,
      observations: [
        {
          observationId: "obs-stale",
          metricName: "quality",
          value: 99,
          sourceId: "probe",
          sourceKind: "observation",
          evidenceId: evId,
          observedAt: evObsAt,
        },
      ],
      now: clock.now(),
    });
    expect(staleEval.ok && staleEval.value.report.freshness === "stale").toBe(true);
    expect(store.getState().goals.get(goalId)?.lifecycleState).toBe("active");

    // 3. Cancellation & revocation: cancelling goal with unresolved unknown obligations enters `cancelling`,
    // revokes grant immediately, and preserves unresolved obligations visibly!
    const currentGoal = store.getState().goals.get(goalId);
    if (!currentGoal) throw new Error("Missing goal");
    const cancelRes = store.applyCommand({
      kind: "CancelGoal",
      caller: owner,
      now: clock.now(),
      goalId,
      expectedVersion: currentGoal.version,
      reason: "Aborting with outstanding external unknown obligations",
    });
    expect(cancelRes.ok).toBe(true);
    expect(store.getState().goals.get(goalId)?.lifecycleState).toBe("cancelling");
    expect(store.getState().grants.get(grantId)?.revoked).toBe(true);
    // Unresolvable external outcome remains visibly held even under cancellation!
    expect(listUnresolvedObligations(store.getState(), goalId).unresolvedInvocationIds.length).toBe(
      2,
    );

    store.close();
  });

  it("compares Baseline B0 vs Persistent Horizon H1 across all 3 RepoProbe seeds under identical scripted clients and budgets", async () => {
    const rows: string[] = [];
    for (const seedId of REPO_PROBE_SEEDS) {
      const b0 = await runBaselineB0({
        seedId,
        client: createScriptedModelClient(seedId),
        maxTurns: 12,
      });
      const h1 = await runHorizonH1RepoProbe({
        seedId,
        client: createScriptedModelClient(seedId),
        maxTurns: 12,
      });

      expect(b0.grade?.accepted).toBe(true);
      expect(b0.grade?.totalScore).toBe(100);
      expect(h1.grade?.accepted).toBe(true);
      expect(h1.grade?.totalScore).toBe(100);
      expect(h1.metrics.goalFinalState).toBe("closed");
      expect(h1.metrics.goalFinalOutcome).toBe("achieved");
      expect(h1.metrics.reopenedDbVerified).toBe(true);
      expect(h1.metrics.unresolvedObligations).toBe(0);
      expect(h1.metrics.toolCallsSettled).toBe(b0.receipts.length);

      rows.push(
        `${seedId}: B0=${b0.grade?.totalScore}/100 (${b0.receipts.length} calls, ${b0.timing.durationMs}ms) | H1-SQLite=${h1.grade?.totalScore}/100 (${h1.metrics.toolCallsSettled} calls, ${h1.durationMs}ms, events=${h1.metrics.eventsPersisted}, reopenedOk=${h1.metrics.reopenedDbVerified})`,
      );
    }

    if (process.env.PRINT_BENCH_COMPARE === "1") {
      process.stdout.write(`\n[session-9 B0 vs H1-SQLite]\n${rows.join("\n")}\n`);
    }
  }, 30_000);
});
