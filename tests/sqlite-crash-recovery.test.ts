import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
import { budgetKey, listUnresolvedObligations } from "../src/kernel/state.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { recoverOutstandingWork } from "../src/runtime/recovery.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../src/runtime/synthetic-env.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TSX_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const CRASH_WORKER = join(REPO_ROOT, "tests", "helpers", "crash-worker.ts");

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

function makeClock(startIso = "2026-06-02T01:00:00.000Z"): () => UtcTimestamp {
  let ms = Date.parse(startIso);
  return () => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid clock timestamp");
    ms += 1_000;
    return ts;
  };
}

function runCrashWorker(
  scenario: "after_intent" | "before_effect" | "after_effect" | "during_settlement_tx",
  dbPath: string,
  ledgerPath: string,
  operationId: string,
): {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
} {
  const result = spawnSync(TSX_BIN, [CRASH_WORKER, scenario, dbPath, ledgerPath, operationId], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_OPTIONS: "--experimental-sqlite --no-warnings=ExperimentalWarning",
    },
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    status: result.status,
    signal: result.signal,
    stderr: result.stderr ?? "",
  };
}

function openRecoveredHarness(dbPath: string, ledgerPath: string) {
  const clock = makeClock();
  const store = openSqliteOperationalStore({ dbPath, nowIso: clock });
  const env = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
  const registry = createCapabilityRegistry();
  registerSyntheticCapabilities(registry, env);
  const gateway = createCapabilityGateway({ store, registry, clock });
  const executor: CallerContext = {
    principalId: parsePrincipalId("exec-1") as PrincipalId,
    principalKind: "executor",
  };
  const owner: CallerContext = {
    principalId: parsePrincipalId("owner-1") as PrincipalId,
    principalKind: "human_owner",
  };
  const agent: CallerContext = {
    principalId: parsePrincipalId("agent-1") as PrincipalId,
    principalKind: "agent_worker",
  };
  const goalId = parseGoalId("goal-crash-1") as GoalId;
  const grantId = parseGrantId("grant-crash-1") as GrantId;
  const dispatcher = createTrustedDispatcher({
    store,
    registry,
    gateway,
    executorCaller: executor,
    clock,
  });
  return {
    clock,
    store,
    env,
    registry,
    gateway,
    dispatcher,
    executor,
    owner,
    agent,
    goalId,
    grantId,
  };
}

describe("Session 6: Real SIGKILL process-termination crash recovery", () => {
  it("Boundary 1 (after intent persistence, before dispatch): recovers queued intent, deduplicates repeat request, executes exactly once", async () => {
    const dir = makeTempDir("horizon-s6-b1-");
    const dbPath = join(dir, "horizon.sqlite");
    const ledgerPath = join(dir, "external-ledger.json");

    const proc = runCrashWorker("after_intent", dbPath, ledgerPath, "op-b1");
    expect(proc.stderr).toBe("");
    expect(proc.signal === "SIGKILL" || proc.status === 137).toBe(true);

    const h = openRecoveredHarness(dbPath, ledgerPath);
    try {
      expect(h.env.getLedger().length).toBe(0);

      const report = await recoverOutstandingWork({
        store: h.store,
        executorCaller: h.executor,
        clock: h.clock,
      });
      expect(report.recoveredUnknownIds).toEqual([]);
      expect(report.stillQueuedIds.length).toBe(1);
      const invId = report.stillQueuedIds[0];
      if (!invId) throw new Error("Expected queued invocation");

      // Repeating same operationId after restart returns existing invocation with zero double-reserve.
      const dup = await h.gateway.submitInvocation(
        { goalId: h.goalId, caller: h.agent, grantId: h.grantId },
        {
          capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
          input: { account: "acct-crash", amount: 75 },
          operationId: "op-b1",
        },
      );
      expect(dup.ok).toBe(true);
      if (dup.ok) {
        expect(dup.value.deduplicated).toBe(true);
        expect(dup.value.invocationId).toBe(invId);
      }

      // Dispatch executes the external effect exactly once.
      const dispatched = await h.dispatcher.dispatchInvocation(invId);
      expect(dispatched.ok && dispatched.value.outcome === "confirmed").toBe(true);
      expect(h.env.getLedger().length).toBe(1);

      const budget = h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"));
      expect(budget?.settled).toBe(35);
      expect(budget?.reserved).toBe(0);
    } finally {
      h.store.close();
    }
  }, 20_000);

  it("Boundary 2 (after StartInvocationDispatch, before external effect): recovers conservatively as unknown/held_unknown (not runnable), reconciles to not_executed", async () => {
    const dir = makeTempDir("horizon-s6-b2-");
    const dbPath = join(dir, "horizon.sqlite");
    const ledgerPath = join(dir, "external-ledger.json");

    const proc = runCrashWorker("before_effect", dbPath, ledgerPath, "op-b2");
    expect(proc.stderr).toBe("");
    expect(proc.signal === "SIGKILL" || proc.status === 137).toBe(true);

    const h = openRecoveredHarness(dbPath, ledgerPath);
    try {
      // External ledger proves mutation never ran before SIGKILL.
      expect(h.env.getLedger().length).toBe(0);

      // Before recovery, invocation is stuck in `dispatching`.
      const preInv = [...h.store.getState().invocations.values()][0];
      expect(preInv?.state).toBe("dispatching");

      const report = await recoverOutstandingWork({
        store: h.store,
        executorCaller: h.executor,
        clock: h.clock,
      });
      expect(report.recoveredUnknownIds.length).toBe(1);
      expect(report.heldUnknownReservationIds.length).toBe(1);
      const invId = report.recoveredUnknownIds[0];
      if (!invId) throw new Error("Expected recovered unknown invocation");

      // Critically: recovered unknown invocation is NOT runnable and holds its financial reservation.
      const redispatch = await h.dispatcher.dispatchInvocation(invId);
      expect(redispatch.ok).toBe(false);
      expect(h.env.getLedger().length).toBe(0);

      const budgetBeforeReconcile = h.store
        .getState()
        .budgetLedger.get(budgetKey(h.goalId, "micro_usd"));
      expect(budgetBeforeReconcile?.heldUnknown).toBe(250);

      // Authoritative reconciliation probes independent ledger -> proves not_executed -> releases funds!
      const reconciled = await h.dispatcher.reconcileInvocation(invId);
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        expect(reconciled.value.resolved).toBe(true);
        expect(reconciled.value.status).toBe("not_executed");
      }
      expect(h.env.getLedger().length).toBe(0);

      const budgetAfter = h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"));
      expect(budgetAfter?.heldUnknown).toBe(0);
      expect(budgetAfter?.settled).toBe(0);
    } finally {
      h.store.close();
    }
  }, 20_000);

  it("Boundary 3 (after external effect committed, before receipt recording): recovers as unknown, reconciles to executed with ZERO duplicate external mutations", async () => {
    const dir = makeTempDir("horizon-s6-b3-");
    const dbPath = join(dir, "horizon.sqlite");
    const ledgerPath = join(dir, "external-ledger.json");

    const proc = runCrashWorker("after_effect", dbPath, ledgerPath, "op-b3");
    expect(proc.stderr).toBe("");
    expect(proc.signal === "SIGKILL" || proc.status === 137).toBe(true);

    const h = openRecoveredHarness(dbPath, ledgerPath);
    try {
      // External disk ledger ALREADY contains 1 committed charge even though Horizon crashed!
      expect(h.env.getLedger().length).toBe(1);
      expect(h.env.getLedger()[0]?.amount).toBe(75);

      const report = await recoverOutstandingWork({
        store: h.store,
        executorCaller: h.executor,
        clock: h.clock,
      });
      expect(report.recoveredUnknownIds.length).toBe(1);
      const invId = report.recoveredUnknownIds[0];
      if (!invId) throw new Error("Expected recovered unknown invocation");

      // Must NOT auto-replay or allow re-dispatch!
      const retryDispatch = await h.dispatcher.dispatchInvocation(invId);
      expect(retryDispatch.ok).toBe(false);
      expect(h.env.getLedger().length).toBe(1);

      // Unresolved obligation is visible before reconciliation.
      const beforeObligations = listUnresolvedObligations(h.store.getState(), h.goalId);
      expect(beforeObligations.unresolvedInvocationIds).toEqual([invId]);
      expect(beforeObligations.heldUnknownReservations.length).toBe(1);

      // Reconcile observes committed external ledger entry and settles actual cost truthfully.
      const reconciled = await h.dispatcher.reconcileInvocation(invId);
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        expect(reconciled.value.resolved).toBe(true);
        expect(reconciled.value.status).toBe("executed");
      }

      // Independent external ledger STILL has exact count = 1 (zero duplicate consequential effects!).
      expect(h.env.getLedger().length).toBe(1);
      const budget = h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"));
      expect(budget?.settled).toBe(200);
      expect(budget?.heldUnknown).toBe(0);
      expect(
        listUnresolvedObligations(h.store.getState(), h.goalId).unresolvedInvocationIds,
      ).toEqual([]);
    } finally {
      h.store.close();
    }
  }, 20_000);

  it("Boundary 4 (during settlement transaction failure): rolls back partial settlement, recovers conservatively, reconciles with zero duplicate effects", async () => {
    const dir = makeTempDir("horizon-s6-b4-");
    const dbPath = join(dir, "horizon.sqlite");
    const ledgerPath = join(dir, "external-ledger.json");

    const proc = runCrashWorker("during_settlement_tx", dbPath, ledgerPath, "op-b4");
    expect(proc.stderr).toBe("");
    expect(proc.signal === "SIGKILL" || proc.status === 137).toBe(true);

    const h = openRecoveredHarness(dbPath, ledgerPath);
    try {
      expect(h.env.getLedger().length).toBe(1);

      // Because settlement transaction rolled back before crash, invocation is cleanly `dispatching`.
      const preInv = [...h.store.getState().invocations.values()][0];
      expect(preInv?.state).toBe("dispatching");

      const report = await recoverOutstandingWork({
        store: h.store,
        executorCaller: h.executor,
        clock: h.clock,
      });
      expect(report.recoveredUnknownIds.length).toBe(1);
      const invId = report.recoveredUnknownIds[0];
      if (!invId) throw new Error("Expected recovered unknown invocation");

      const reconciled = await h.dispatcher.reconcileInvocation(invId);
      expect(reconciled.ok).toBe(true);
      if (reconciled.ok) {
        expect(reconciled.value.resolved).toBe(true);
        expect(reconciled.value.status).toBe("executed");
      }

      expect(h.env.getLedger().length).toBe(1);
      const budget = h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"));
      expect(budget?.settled).toBe(200);
      expect(budget?.heldUnknown).toBe(0);
    } finally {
      h.store.close();
    }
  }, 20_000);
});
