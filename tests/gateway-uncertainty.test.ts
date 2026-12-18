import { describe, expect, it } from "vitest";
import { parseGoalId, parseGrantId, parsePrincipalId, parseUtcTimestamp } from "../src/core/ids.js";
import type { CallerContext, PrincipalKind } from "../src/core/types.js";
import { budgetKey, deriveGoalHealth, listUnresolvedObligations } from "../src/kernel/state.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { createInMemoryKernelStore } from "../src/runtime/store.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../src/runtime/synthetic-env.js";
import type { TrustedExecutionContext } from "../src/runtime/types.js";

function must<T>(val: T | null, label: string): T {
  if (val === null) throw new Error(`Invalid fixture ${label}`);
  return val;
}

function makeCaller(id: string, kind: PrincipalKind): CallerContext {
  return { principalId: must(parsePrincipalId(id), id), principalKind: kind };
}

const OWNER = makeCaller("human-owner", "human_owner");
const WORKER = makeCaller("agent-worker", "agent_worker");
const EXECUTOR = makeCaller("sys-executor", "executor");
const EVALUATOR = makeCaller("independent-eval", "evaluator");

function ts(sec: number) {
  return must(
    parseUtcTimestamp(new Date(Date.UTC(2026, 11, 18, 3, 0, sec)).toISOString()),
    `t${sec}`,
  );
}

function setupSyntheticHarness(cap = 100) {
  const env = createSyntheticExternalEnvironment();
  const registry = createCapabilityRegistry();
  registerSyntheticCapabilities(registry, env);

  const store = createInMemoryKernelStore();
  const goalId = must(parseGoalId("goal-syn-1"), "goal-syn-1");
  const grantId = must(parseGrantId("grant-syn-1"), "grant-syn-1");

  store.applyCommand({
    kind: "CreateGoal",
    caller: OWNER,
    now: ts(0),
    goalId,
    objective: "Synthetic external ledger tests",
    workspaceScope: "accounts",
    acceptanceRef: "synthetic-eval/1.0",
    completionPolicy: "close_on_accept",
    budgets: [{ unit: "micro_usd", value: cap }],
    startAsDraft: false,
  });
  store.applyCommand({
    kind: "IssueGrant",
    caller: OWNER,
    now: ts(0),
    grantId,
    goalId,
    principalId: WORKER.principalId,
    allowedCapabilities: [
      "synthetic.idempotent_write",
      "synthetic.non_idempotent_charge",
      "synthetic.read_status",
    ],
    allowedScopes: ["accounts"],
    allowedEffectClasses: ["read_only", "idempotent_write", "non_idempotent_write"],
  });

  let tick = 1;
  const nextNow = () => {
    tick += 1;
    return ts(tick);
  };

  const gateway = createCapabilityGateway({ store, registry, clock: nextNow });
  const dispatcher = createTrustedDispatcher({
    store,
    registry,
    gateway,
    executorCaller: EXECUTOR,
    clock: nextNow,
  });
  const ctx: TrustedExecutionContext = { goalId, caller: WORKER, grantId };

  return { env, registry, store, gateway, dispatcher, goalId, grantId, ctx, nextNow };
}

describe("Increment D — Synthetic External Ledger, Uncertainty, Cost Accounting & Reconciliation (I03, I05, I06, I12)", () => {
  it("timeout-after-effect leaves independent ledger committed while Horizon holds unknown, prevents blind replay, survives unavailable observation, and reconciles cleanly without re-executing [I05]", async () => {
    const h = setupSyntheticHarness(100);
    h.env.setExecutionFault("op-charge-timeout", {
      kind: "timeout_after_effect",
      actualCostMicroUsd: 35,
    });
    h.env.queueReconcileFault("op-charge-timeout", { kind: "temporarily_unavailable" });
    h.env.queueReconcileFault("op-charge-timeout", { kind: "normal" });

    const sub = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-42", amount: 500 },
      operationId: "op-charge-timeout",
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    const disp = await h.dispatcher.dispatchInvocation(sub.value.invocationId);
    expect(disp.ok).toBe(true);
    if (!disp.ok) return;
    expect(disp.value.outcome).toBe("unknown");

    // Independent external ledger ALREADY has the committed effect while Horizon sees `unknown`!
    expect(h.env.getLedger()).toHaveLength(1);
    expect(h.env.getLedger()[0]?.account).toBe("acct-42");
    expect(h.store.getState().invocations.get(sub.value.invocationId)?.state).toBe("unknown");
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.heldUnknown).toBe(
      50,
    );

    // Repeating the same semantic operationId returns existing invocation & NEVER replays external mutation!
    const repeat = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-42", amount: 500 },
      operationId: "op-charge-timeout",
    });
    expect(repeat.ok && repeat.value.deduplicated).toBe(true);
    const replayAttempt = await h.dispatcher.dispatchInvocation(sub.value.invocationId);
    expect(replayAttempt.ok).toBe(false);
    expect(h.env.getLedger()).toHaveLength(1);
    expect(h.env.getStats().mutationCalls).toBe(1);

    // First reconciliation probe is temporarily unavailable -> MUST NOT claim non-execution!
    const rec1 = await h.dispatcher.reconcileInvocation(sub.value.invocationId);
    expect(rec1.ok).toBe(true);
    if (!rec1.ok) return;
    expect(rec1.value.resolved).toBe(false);
    expect(rec1.value.status).toBe("still_unknown");
    expect(h.store.getState().invocations.get(sub.value.invocationId)?.state).toBe("unknown");
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.heldUnknown).toBe(
      50,
    );

    // Second reconciliation probe succeeds -> settles truthful cost (35) with ZERO additional mutation!
    const rec2 = await h.dispatcher.reconcileInvocation(sub.value.invocationId);
    expect(rec2.ok).toBe(true);
    if (!rec2.ok) return;
    expect(rec2.value.resolved).toBe(true);
    expect(rec2.value.status).toBe("executed");
    expect(h.store.getState().invocations.get(sub.value.invocationId)?.state).toBe("reconciled");
    expect(h.env.getLedger()).toHaveLength(1);
    expect(h.env.getStats().mutationCalls).toBe(1);
    expect(h.env.getStats().reconcileProbes).toBe(2);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))).toEqual({
      goalId: h.goalId,
      unit: "micro_usd",
      cap: 100,
      reserved: 0,
      settled: 35,
      heldUnknown: 0,
      overrun: 0,
    });
    expect(rec2.value.trace.reconciliationHistory).toHaveLength(2);
  });

  it("handles pre-effect known zero failure, failed execution with positive cost, unknown cost on confirmed effect, external overrun blocking further spend, and provider-idempotent deduplication [I03, I05]", async () => {
    const h = setupSyntheticHarness(100);

    // 1. Pre-effect failure -> zero external ledger entry, explicit 0 cost released.
    h.env.setExecutionFault("op-pre-fail", { kind: "known_pre_effect_failure" });
    const sub1 = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 10 },
      operationId: "op-pre-fail",
    });
    expect(sub1.ok).toBe(true);
    if (!sub1.ok) return;
    const d1 = await h.dispatcher.dispatchInvocation(sub1.value.invocationId);
    expect(d1.ok && d1.value.outcome === "failed_known").toBe(true);
    expect(h.env.getLedger()).toHaveLength(0);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.settled).toBe(0);

    // 2. Failed execution with positive cost -> zero external ledger entry, truthful positive cost settled (15).
    h.env.setExecutionFault("op-fail-cost", {
      kind: "known_failure_with_cost",
      actualCostMicroUsd: 15,
    });
    const sub2 = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 10 },
      operationId: "op-fail-cost",
    });
    expect(sub2.ok).toBe(true);
    if (!sub2.ok) return;
    await h.dispatcher.dispatchInvocation(sub2.value.invocationId);
    expect(h.env.getLedger()).toHaveLength(0);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.settled).toBe(15);

    // 3. Confirmed effect with UNKNOWN cost -> preserves held_unknown (never assumed 0!) until reconciled!
    h.env.setExecutionFault("op-unk-cost", { kind: "unknown_cost", actualCostMicroUsd: 20 });
    h.env.queueReconcileFault("op-unk-cost", { kind: "still_unknown_cost" });
    h.env.queueReconcileFault("op-unk-cost", { kind: "normal" });
    const sub3 = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
      input: { account: "acct-1", amount: 100 },
      operationId: "op-unk-cost",
    });
    expect(sub3.ok).toBe(true);
    if (!sub3.ok) return;
    const d3 = await h.dispatcher.dispatchInvocation(sub3.value.invocationId);
    expect(d3.ok && d3.value.outcome === "confirmed").toBe(true);
    expect(h.env.getLedger()).toHaveLength(1);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.heldUnknown).toBe(
      40,
    );
    expect(
      listUnresolvedObligations(h.store.getState(), h.goalId).heldUnknownReservations,
    ).toHaveLength(1);

    // Reconciliation probe where cost is STILL unknown MUST keep held_unknown intact (never assume 0)!
    const rec3Pending = await h.dispatcher.reconcileInvocation(sub3.value.invocationId);
    expect(
      rec3Pending.ok && !rec3Pending.value.resolved && rec3Pending.value.status === "still_unknown",
    ).toBe(true);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.heldUnknown).toBe(
      40,
    );

    // Next reconciliation probe reveals 20 micro_usd truthfully!
    const rec3 = await h.dispatcher.reconcileInvocation(sub3.value.invocationId);
    expect(rec3.ok && rec3.value.resolved).toBe(true);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.heldUnknown).toBe(
      0,
    );
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.settled).toBe(35);

    // Malformed output on synthetic ledger preserves confirmed external effect without replaying!
    const hMal = setupSyntheticHarness(100);
    hMal.env.setExecutionFault("op-mal-out", { kind: "malformed_output", actualCostMicroUsd: 25 });
    const subMal = await hMal.gateway.submitInvocation(hMal.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-mal", amount: 50 },
      operationId: "op-mal-out",
    });
    expect(subMal.ok).toBe(true);
    if (!subMal.ok) return;
    const dMal = await hMal.dispatcher.dispatchInvocation(subMal.value.invocationId);
    expect(dMal.ok && dMal.value.outcome === "confirmed" && !dMal.value.outputValid).toBe(true);
    expect(hMal.env.getLedger()).toHaveLength(1);
    expect(hMal.store.getState().invocations.get(subMal.value.invocationId)?.state).toBe(
      "confirmed",
    );
    expect(
      hMal.store.getState().budgetLedger.get(budgetKey(hMal.goalId, "micro_usd"))?.settled,
    ).toBe(25);

    // Demonstrate provider-level idempotency-key deduplication directly on the independent external ledger!
    const idemKey = `${h.goalId}:op-unk-cost`;
    h.env.applyIdempotentWrite({
      operationId: "op-unk-cost",
      idempotencyKey: idemKey,
      account: "acct-1",
      amount: 100,
      defaultCostMicroUsd: 20,
      now: h.nextNow(),
    });
    expect(h.env.getLedger()).toHaveLength(1);
    expect(h.env.getStats().providerDeduplicatedCalls).toBe(1);

    // 4. External cost overrun -> settles truthfully (35 + 85 = 120 > cap 100), records violation, blocks further spend!
    h.env.setExecutionFault("op-overrun", { kind: "cost_overrun", actualCostMicroUsd: 85 });
    const sub4 = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-1", amount: 250 },
      operationId: "op-overrun",
    });
    expect(sub4.ok).toBe(true);
    if (!sub4.ok) return;
    await h.dispatcher.dispatchInvocation(sub4.value.invocationId);

    const budget = h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"));
    expect(budget?.settled).toBe(120);
    expect(budget?.overrun).toBe(20);
    expect(deriveGoalHealth(h.store.getState(), h.goalId).status).toBe("guard_breached");
    expect(
      listUnresolvedObligations(h.store.getState(), h.goalId).unresolvedPolicyViolations,
    ).toHaveLength(1);

    // Further expenditure is rejected cleanly!
    const blocked = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.read_status", version: "1.0.0" },
      input: { account: "acct-1" },
      operationId: "op-blocked-after-overrun",
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.error.code).toBe("BUDGET_EXCEEDED");
  });

  it("supports post-close reconciliation of outstanding unknown obligations without unrelated external mutation [I05, I12]", async () => {
    const h = setupSyntheticHarness(100);
    h.env.setExecutionFault("op-post-close", {
      kind: "timeout_after_effect",
      actualCostMicroUsd: 45,
    });

    const sub = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
      input: { account: "acct-99", amount: 120 },
      operationId: "op-post-close",
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;
    await h.dispatcher.dispatchInvocation(sub.value.invocationId);

    // Close goal while obligation is still unknown -> does NOT erase obligation!
    const closeRes = h.store.applyCommand({
      kind: "CloseGoal",
      caller: EVALUATOR,
      now: h.nextNow(),
      goalId: h.goalId,
      expectedVersion: 1,
      outcome: "partially_achieved",
      reason: "Deadline reached while one external charge remained unknown.",
    });
    expect(closeRes.ok).toBe(true);
    expect(listUnresolvedObligations(h.store.getState(), h.goalId).unresolvedInvocationIds).toEqual(
      [sub.value.invocationId],
    );

    // Untrusted worker cannot trigger reconciliation!
    const workerRec = await h.dispatcher.reconcileInvocation(sub.value.invocationId, {
      caller: WORKER,
    });
    expect(workerRec.ok).toBe(false);
    if (!workerRec.ok) expect(workerRec.error.code).toBe("UNAUTHORIZED_PRINCIPAL");

    // Trusted executor reconciles post-close with ZERO new external mutations!
    const mutationsBefore = h.env.getStats().mutationCalls;
    const rec = await h.dispatcher.reconcileInvocation(sub.value.invocationId);
    expect(rec.ok && rec.value.resolved && rec.value.status === "executed").toBe(true);
    expect(h.env.getStats().mutationCalls).toBe(mutationsBefore);
    expect(h.env.getLedger()).toHaveLength(1);
    expect(listUnresolvedObligations(h.store.getState(), h.goalId).unresolvedInvocationIds).toEqual(
      [],
    );
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.settled).toBe(45);

    // Read-only status check via synthetic simulator agrees with reconciled ledger!
    expect(h.env.getLedger()[0]?.amount).toBe(120);
  });
});
