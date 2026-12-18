/**
 * Real child-process crash worker used by `tests/sqlite-crash-recovery.test.ts`.
 *
 * Terminates itself with real `SIGKILL` (`process.kill(process.pid, "SIGKILL")`) or
 * aborts inside a SQLite transaction at four exact operational boundaries:
 *   1. `after_intent`          — Intent + binding + trace persisted, BEFORE dispatch.
 *   2. `before_effect`         — `StartInvocationDispatch` committed, BEFORE external mutation.
 *   3. `after_effect`          — External ledger mutated on disk, BEFORE `RecordInvocationResult`.
 *   4. `during_settlement_tx`  — External ledger mutated on disk, settlement fails mid-SQLite tx.
 */
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../../src/core/ids.js";
import type { CallerContext } from "../../src/core/types.js";
import { createTrustedDispatcher } from "../../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../../src/runtime/registry.js";
import { openSqliteOperationalStore } from "../../src/runtime/sqlite-store.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../../src/runtime/synthetic-env.js";
import type { CapabilityDefinition } from "../../src/runtime/types.js";

type CrashScenario = "after_intent" | "before_effect" | "after_effect" | "during_settlement_tx";

const scenario = process.argv[2] as CrashScenario | undefined;
const dbPath = process.argv[3];
const ledgerPath = process.argv[4];
const operationId = process.argv[5] ?? "op-crash-1";

if (!scenario || !dbPath || !ledgerPath) {
  process.stderr.write(
    "Usage: crash-worker.ts <after_intent|before_effect|after_effect|during_settlement_tx> <dbPath> <ledgerPath> [operationId]\n",
  );
  process.exit(2);
}

let ms = Date.parse("2026-06-02T00:00:00.000Z");
const clock = (): UtcTimestamp => {
  const ts = parseUtcTimestamp(new Date(ms).toISOString());
  if (!ts) throw new Error("Invalid clock");
  ms += 1_000;
  return ts;
};

const goalId = parseGoalId("goal-crash-1") as GoalId;
const grantId = parseGrantId("grant-crash-1") as GrantId;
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

const store = openSqliteOperationalStore({ dbPath, nowIso: clock });
const env = createSyntheticExternalEnvironment({ ledgerFilePath: ledgerPath });
const registry = createCapabilityRegistry();

// Setup goal & grant if not already created.
if (!store.getState().goals.has(goalId)) {
  const gRes = store.applyCommand({
    kind: "CreateGoal",
    caller: owner,
    now: clock(),
    goalId,
    objective: "Crash recovery test goal",
    workspaceScope: "accounts/acct-crash",
    acceptanceRef: "acc-crash",
    completionPolicy: "close_on_accept",
    budgets: [{ unit: "micro_usd", value: 1_000 }],
    startAsDraft: false,
  });
  if (!gRes.ok) throw new Error(gRes.error.message);

  const grRes = store.applyCommand({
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
    allowedScopes: ["accounts/acct-crash"],
    allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
  });
  if (!grRes.ok) throw new Error(grRes.error.message);
}

// Register synthetic capabilities; for `before_effect` / `after_effect` wrap the
// non_idempotent_charge adapter so SIGKILL fires at the exact boundary.
if (scenario === "before_effect" || scenario === "after_effect") {
  const crashCap: CapabilityDefinition<{ readonly account: string; readonly amount: number }> = {
    id: "synthetic.non_idempotent_charge",
    version: "1.0.0",
    effectClass: "non_idempotent_write",
    retryPolicy: { mode: "never" },
    validateInput: (raw) => {
      const obj = raw as { account?: unknown; amount?: unknown };
      if (typeof obj?.account !== "string" || typeof obj?.amount !== "number") {
        return { ok: false, message: "invalid input" };
      }
      return { ok: true, value: { account: obj.account, amount: obj.amount } };
    },
    validateOutput: (raw) => ({ ok: true, value: raw }),
    resolveResourceScope: (input) => ({ ok: true, value: `accounts/${input.account}` }),
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 250 }] }),
    implementation: {
      execute: async (input, ctx) => {
        if (scenario === "before_effect") {
          // StartInvocationDispatch is already committed to SQLite; kill BEFORE external mutation!
          process.kill(process.pid, "SIGKILL");
        }
        const obs = env.applyNonIdempotentCharge({
          operationId: ctx.operationId,
          idempotencyKey: ctx.idempotencyKey,
          account: input.account,
          amount: input.amount,
          defaultCostMicroUsd: 200,
          now: ctx.now,
        });
        if (scenario === "after_effect") {
          // External ledger is now durably mutated on disk; kill BEFORE RecordInvocationResult!
          process.kill(process.pid, "SIGKILL");
        }
        return obs;
      },
      reconcile: async (ctx) =>
        env.observeForReconciliation({
          operationId: ctx.operationId,
          idempotencyKey: ctx.idempotencyKey,
          now: ctx.now,
        }),
    },
  };
  const r = registry.register(crashCap);
  if (!r.ok) throw new Error(r.error.message);
} else {
  registerSyntheticCapabilities(registry, env);
}

const gateway = createCapabilityGateway({ store, registry, clock });
const dispatcher = createTrustedDispatcher({
  store,
  registry,
  gateway,
  executorCaller: executor,
  clock,
});

async function main(): Promise<void> {
  const sub = await gateway.submitInvocation(
    { goalId, caller: agent, grantId },
    {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-crash", amount: 75 },
      operationId,
    },
  );
  if (!sub.ok) throw new Error(`submit failed: ${sub.error.code} ${sub.error.message}`);

  if (scenario === "after_intent") {
    // Intent + binding + trace are durably committed in SQLite; terminate hard BEFORE dispatch.
    process.kill(process.pid, "SIGKILL");
  }

  if (scenario === "during_settlement_tx") {
    // 1. Linearize dispatch in SQLite.
    await store.runSerialized(() => {
      const start = store.applyCommand({
        kind: "StartInvocationDispatch",
        caller: executor,
        now: clock(),
        invocationId: sub.value.invocationId,
      });
      if (!start.ok) throw new Error(start.error.message);
    });
    // 2. Commit external effect to independent disk ledger outside transaction.
    const obs = env.applyNonIdempotentCharge({
      operationId,
      idempotencyKey: `${goalId}:${operationId}`,
      account: "acct-crash",
      amount: 75,
      defaultCostMicroUsd: 200,
      now: clock(),
    });
    if (obs.kind !== "confirmed") throw new Error("Expected confirmed external effect");
    // 3. Begin settlement transaction, apply RecordInvocationResult, then abort before COMMIT.
    try {
      await store.runSerialized(() => {
        const settled = store.applyCommand({
          kind: "RecordInvocationResult",
          caller: executor,
          now: clock(),
          invocationId: sub.value.invocationId,
          outcome: "confirmed",
          actualCost: { unit: "micro_usd", value: 200 },
          receiptHash: obs.receipt.contentHash,
        });
        if (!settled.ok) throw new Error(settled.error.message);
        throw new Error("SIMULATED_SETTLEMENT_TX_FAILURE");
      });
    } catch {
      // Now hard-crash immediately after transaction rollback.
      process.kill(process.pid, "SIGKILL");
    }
  }

  await dispatcher.dispatchInvocation(sub.value.invocationId);
}

main().catch((err) => {
  process.stderr.write(`${String(err)}\n`);
  process.exit(1);
});
