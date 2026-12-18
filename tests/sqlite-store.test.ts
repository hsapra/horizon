import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
import { budgetKey, deriveGoalHealth, listUnresolvedObligations } from "../src/kernel/state.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { recoverOutstandingWork } from "../src/runtime/recovery.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { SQLITE_MIGRATIONS } from "../src/runtime/sqlite-migrations.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../src/runtime/synthetic-env.js";
import type { TrustedExecutionContext } from "../src/runtime/types.js";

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

function makeClock(startIso = "2026-06-01T12:00:00.000Z"): () => UtcTimestamp {
  let ms = Date.parse(startIso);
  return () => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid clock timestamp");
    ms += 1_000;
    return ts;
  };
}

function ids(): {
  goalId: GoalId;
  grantId: GrantId;
  owner: CallerContext;
  agent: CallerContext;
  executor: CallerContext;
  agentCtx: TrustedExecutionContext;
} {
  const goalId = parseGoalId("goal-sqlite-1") as GoalId;
  const grantId = parseGrantId("grant-sqlite-1") as GrantId;
  const ownerId = parsePrincipalId("owner-1") as PrincipalId;
  const agentId = parsePrincipalId("agent-1") as PrincipalId;
  const executorId = parsePrincipalId("exec-1") as PrincipalId;
  const owner: CallerContext = { principalId: ownerId, principalKind: "human_owner" };
  const agent: CallerContext = { principalId: agentId, principalKind: "agent_worker" };
  const executor: CallerContext = { principalId: executorId, principalKind: "executor" };
  return {
    goalId,
    grantId,
    owner,
    agent,
    executor,
    agentCtx: { goalId, caller: agent, grantId },
  };
}

describe("Session 6: SQLite operational store conformance, migrations, rollback & backup", () => {
  it("applies versioned migrations idempotently and preserves state, operation dedup, traces, and counters across reopen", async () => {
    const dir = makeTempDir("horizon-s6-conformance-");
    const dbPath = join(dir, "horizon.sqlite");
    const ledgerPath = join(dir, "external-ledger.json");
    const clock = makeClock();
    const { goalId, grantId, owner, agent, executor, agentCtx } = ids();

    // Process 1: initialize goal, grant, submit + dispatch an idempotent write and a timeout-after-effect write.
    const store1 = openSqliteOperationalStore({ dbPath, nowIso: clock });
    expect(store1.getAppliedMigrations()).toEqual(SQLITE_MIGRATIONS.map((m) => m.version));

    const env1 = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
    const reg1 = createCapabilityRegistry();
    registerSyntheticCapabilities(reg1, env1);
    const gw1 = createCapabilityGateway({ store: store1, registry: reg1, clock });
    const disp1 = createTrustedDispatcher({
      store: store1,
      registry: reg1,
      gateway: gw1,
      executorCaller: executor,
      clock,
    });

    expect(
      store1.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now: clock(),
        goalId,
        objective: "Verify durable SQLite operational store",
        workspaceScope: "accounts/acct-1",
        acceptanceRef: "acc-sqlite-1",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 1_000 }],
        startAsDraft: false,
      }).ok,
    ).toBe(true);

    expect(
      store1.applyCommand({
        kind: "IssueGrant",
        caller: owner,
        now: clock(),
        grantId,
        goalId,
        principalId: agent.principalId,
        allowedCapabilities: [
          "synthetic.idempotent_write",
          "synthetic.non_idempotent_charge",
          "synthetic.read_status",
        ],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
      }).ok,
    ).toBe(true);

    const sub1 = await gw1.submitInvocation(agentCtx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 50 },
      operationId: "op-persist-1",
    });
    expect(sub1.ok).toBe(true);
    if (!sub1.ok) throw new Error(sub1.error.message);

    const d1 = await disp1.dispatchInvocation(sub1.value.invocationId);
    expect(d1.ok && d1.value.outcome === "confirmed").toBe(true);

    // Timeout-after-effect charge leaves unknown + held_unknown before restart.
    env1.setExecutionFault("op-persist-timeout", {
      kind: "timeout_after_effect",
      actualCostMicroUsd: 180,
    });
    const sub2 = await gw1.submitInvocation(agentCtx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 25 },
      operationId: "op-persist-timeout",
    });
    expect(sub2.ok).toBe(true);
    if (!sub2.ok) throw new Error(sub2.error.message);

    const d2 = await disp1.dispatchInvocation(sub2.value.invocationId);
    expect(d2.ok && d2.value.outcome === "unknown").toBe(true);

    // Trigger a denied request to verify denied audit records persist too.
    const deniedRes = await gw1.submitInvocation(agentCtx, {
      capability: { id: "synthetic.idempotent_write", version: "9.9.9" },
      input: { account: "acct-1", amount: 1 },
      operationId: "op-denied-1",
    });
    expect(deniedRes.ok).toBe(false);

    const eventCountBeforeClose = store1.getEvents().length;
    store1.close();

    // Process 2: reopen SQLite store; migrations are idempotent, all records reload faithfully.
    const store2 = openSqliteOperationalStore({ dbPath, nowIso: clock });
    expect(store2.getAppliedMigrations()).toEqual(SQLITE_MIGRATIONS.map((m) => m.version));
    expect(store2.getEvents().length).toBe(eventCountBeforeClose);
    expect(store2.getState().goals.get(goalId)?.lifecycleState).toBe("active");
    expect(store2.listDeniedRequests(goalId).length).toBe(1);

    const env2 = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
    const reg2 = createCapabilityRegistry();
    registerSyntheticCapabilities(reg2, env2);
    const gw2 = createCapabilityGateway({ store: store2, registry: reg2, clock });
    const disp2 = createTrustedDispatcher({
      store: store2,
      registry: reg2,
      gateway: gw2,
      executorCaller: executor,
      clock,
    });

    // Re-submitting identical operationId deduplicates across process restart without double-reserving!
    const dup = await gw2.submitInvocation(agentCtx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 50 },
      operationId: "op-persist-1",
    });
    expect(dup.ok).toBe(true);
    if (dup.ok) {
      expect(dup.value.deduplicated).toBe(true);
      expect(dup.value.invocationId).toBe(sub1.value.invocationId);
    }

    // Re-submitting conflicting payload on same operationId rejects after restart!
    const conflict = await gw2.submitInvocation(agentCtx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 999 },
      operationId: "op-persist-1",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("OPERATION_CONFLICT");

    // New operation gets a fresh monotonic invocationId (no collision with inv-gw-1/inv-gw-2).
    const sub3 = await gw2.submitInvocation(agentCtx, {
      capability: { id: "synthetic.read_status", version: "1.0.0" },
      input: { account: "acct-1" },
      operationId: "op-persist-read-3",
    });
    expect(sub3.ok).toBe(true);
    if (sub3.ok) {
      expect(sub3.value.invocationId).not.toBe(sub1.value.invocationId);
      expect(sub3.value.invocationId).not.toBe(sub2.value.invocationId);
    }

    // Reconcile the pre-restart unknown charge after reopen.
    const rec = await disp2.reconcileInvocation(sub2.value.invocationId);
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.value.resolved).toBe(true);
      expect(rec.value.status).toBe("executed");
    }

    const obligations = listUnresolvedObligations(store2.getState(), goalId);
    expect(obligations.unresolvedInvocationIds).toEqual([]);
    expect(obligations.heldUnknownReservations).toEqual([]);
    expect(env2.getLedger().length).toBe(2);

    const ledgerEntry = store2.getState().budgetLedger.get(budgetKey(goalId, "micro_usd"));
    expect(ledgerEntry?.settled).toBe(25 + 180);
    expect(ledgerEntry?.heldUnknown).toBe(0);
    store2.close();
  });

  it("rolls back SQLite transaction atomically when an error occurs inside runSerialized", async () => {
    const dir = makeTempDir("horizon-s6-rollback-");
    const dbPath = join(dir, "rollback.sqlite");
    const clock = makeClock();
    const { goalId, grantId, owner, agent } = ids();

    const store = openSqliteOperationalStore({ dbPath, nowIso: clock });
    expect(
      store.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now: clock(),
        goalId,
        objective: "Test atomic rollback",
        workspaceScope: "accounts/acct-1",
        acceptanceRef: "acc-rb",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "micro_usd", value: 500 }],
        startAsDraft: false,
      }).ok,
    ).toBe(true);

    const eventsBefore = store.getEvents().length;

    await expect(
      store.runSerialized(() => {
        const res = store.applyCommand({
          kind: "IssueGrant",
          caller: owner,
          now: clock(),
          grantId,
          goalId,
          principalId: agent.principalId,
          allowedCapabilities: [
            "synthetic.idempotent_write",
            "synthetic.non_idempotent_charge",
            "synthetic.read_status",
          ],
          allowedScopes: ["accounts/acct-1"],
          allowedEffectClasses: ["read_only"],
        });
        expect(res.ok).toBe(true);
        throw new Error("INJECTED_TX_FAILURE_BEFORE_COMMIT");
      }),
    ).rejects.toThrow("INJECTED_TX_FAILURE_BEFORE_COMMIT");

    // Both in-memory view AND persisted SQLite database rolled back cleanly.
    expect(store.getState().grants.has(grantId)).toBe(false);
    expect(store.getEvents().length).toBe(eventsBefore);
    store.close();

    const reopened = openSqliteOperationalStore({ dbPath, nowIso: clock });
    expect(reopened.getState().grants.has(grantId)).toBe(false);
    expect(reopened.getEvents().length).toBe(eventsBefore);
    reopened.close();
  });

  it("supports live WAL backup (VACUUM INTO) and full restore with zero state or obligation loss", async () => {
    const dir = makeTempDir("horizon-s6-backup-");
    const dbPath = join(dir, "live.sqlite");
    const backupPath = join(dir, "backup", "snapshot.sqlite");
    const ledgerPath = join(dir, "ledger.json");
    const clock = makeClock();
    const { goalId, grantId, owner, agent, executor, agentCtx } = ids();

    const store = openSqliteOperationalStore({ dbPath, nowIso: clock });
    const env = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
    const reg = createCapabilityRegistry();
    registerSyntheticCapabilities(reg, env);
    const gw = createCapabilityGateway({ store, registry: reg, clock });
    const disp = createTrustedDispatcher({
      store,
      registry: reg,
      gateway: gw,
      executorCaller: executor,
      clock,
    });

    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock(),
      goalId,
      objective: "Backup and restore smoke test",
      workspaceScope: "accounts/acct-1",
      acceptanceRef: "acc-backup",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 400 }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: [
        "synthetic.idempotent_write",
        "synthetic.non_idempotent_charge",
        "synthetic.read_status",
      ],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
    });

    // Inject a cost overrun so policy_violations and derived health are exercised in backup/restore.
    env.setExecutionFault("op-overrun", { kind: "cost_overrun", actualCostMicroUsd: 550 });
    const sub = await gw.submitInvocation(agentCtx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 10 },
      operationId: "op-overrun",
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) throw new Error(sub.error.message);
    await disp.dispatchInvocation(sub.value.invocationId);

    const expectedEvents = store.getEvents();
    const expectedHealth = deriveGoalHealth(store.getState(), goalId);
    expect(expectedHealth.status).toBe("guard_breached");

    await store.backupTo(backupPath);
    store.close();

    // Delete original DB and WAL/SHM files completely.
    rmSync(dbPath, { force: true });
    rmSync(`${dbPath}-wal`, { force: true });
    rmSync(`${dbPath}-shm`, { force: true });
    expect(existsSync(dbPath)).toBe(false);

    // Restore from backup and verify complete fidelity.
    const restored = openSqliteOperationalStore({ dbPath: backupPath, nowIso: clock });
    expect(restored.getAppliedMigrations()).toEqual(SQLITE_MIGRATIONS.map((m) => m.version));
    expect(restored.getEvents()).toEqual(expectedEvents);
    expect(deriveGoalHealth(restored.getState(), goalId).status).toBe("guard_breached");
    expect(restored.getInvocationTrace(sub.value.invocationId)?.effectObservation?.kind).toBe(
      "confirmed",
    );
    const recReport = await recoverOutstandingWork({
      store: restored,
      executorCaller: executor,
      clock,
    });
    expect(recReport.recoveredUnknownIds).toEqual([]);
    restored.close();
  });

  it("enforces dispatch-time grant revocation for a queued intent persisted before restart", async () => {
    const dir = makeTempDir("horizon-s6-revoke-restart-");
    const dbPath = join(dir, "revoke.sqlite");
    const ledgerPath = join(dir, "ledger.json");
    const clock = makeClock();
    const { goalId, grantId, owner, agent, executor, agentCtx } = ids();

    const store1 = openSqliteOperationalStore({ dbPath, nowIso: clock });
    const env1 = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
    const reg1 = createCapabilityRegistry();
    registerSyntheticCapabilities(reg1, env1);
    const gw1 = createCapabilityGateway({ store: store1, registry: reg1, clock });

    store1.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock(),
      goalId,
      objective: "Revocation across restart",
      workspaceScope: "accounts/acct-1",
      acceptanceRef: "acc-rev",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 500 }],
      startAsDraft: false,
    });
    store1.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: ["synthetic.non_idempotent_charge"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["non_idempotent_write"],
    });

    const sub = await gw1.submitInvocation(agentCtx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 10 },
      operationId: "op-rev-before-dispatch",
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) throw new Error(sub.error.message);
    store1.close();

    // Restart: owner revokes grant before dispatcher runs queued intent.
    const store2 = openSqliteOperationalStore({ dbPath, nowIso: clock });
    const env2 = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
    const reg2 = createCapabilityRegistry();
    registerSyntheticCapabilities(reg2, env2);
    const gw2 = createCapabilityGateway({ store: store2, registry: reg2, clock });
    const disp2 = createTrustedDispatcher({
      store: store2,
      registry: reg2,
      gateway: gw2,
      executorCaller: executor,
      clock,
    });

    expect(
      store2.applyCommand({
        kind: "RevokeGrant",
        caller: owner,
        now: clock(),
        grantId,
      }).ok,
    ).toBe(true);

    const dispatchRes = await disp2.dispatchInvocation(sub.value.invocationId);
    expect(dispatchRes.ok).toBe(false);
    if (!dispatchRes.ok) expect(dispatchRes.error.code).toBe("GRANT_INVALID");
    expect(env2.getLedger().length).toBe(0);
    store2.close();
  });
});
