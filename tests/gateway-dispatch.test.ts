import { describe, expect, it } from "vitest";
import { parseGoalId, parseGrantId, parsePrincipalId, parseUtcTimestamp } from "../src/core/ids.js";
import type { CallerContext, PrincipalKind } from "../src/core/types.js";
import { budgetKey } from "../src/kernel/state.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { createInMemoryKernelStore } from "../src/runtime/store.js";
import type {
  CapabilityDefinition,
  EffectObservation,
  TrustedExecutionContext,
} from "../src/runtime/types.js";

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
const T0 = must(parseUtcTimestamp("2026-12-18T02:00:00Z"), "T0");
const T1 = must(parseUtcTimestamp("2026-12-18T02:01:00Z"), "T1");
const T2 = must(parseUtcTimestamp("2026-12-18T02:02:00Z"), "T2");

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function setupDispatchHarness(
  executeFn: (input: { readonly target: string }, callCount: number) => Promise<EffectObservation>,
) {
  let adapterCalls = 0;
  const registry = createCapabilityRegistry();

  const capV1: CapabilityDefinition<{ readonly target: string }, { readonly status: "ok" }> = {
    id: "ext.action",
    version: "1.0.0",
    effectClass: "non_idempotent_write",
    retryPolicy: { mode: "never" },
    validateInput: (raw) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { target?: unknown }).target !== "string"
      ) {
        return { ok: false, message: "target string required." };
      }
      return { ok: true, value: { target: (raw as { target: string }).target.trim() } };
    },
    validateOutput: (raw) => {
      if (
        typeof raw === "object" &&
        raw !== null &&
        (raw as { status?: unknown }).status === "ok"
      ) {
        return { ok: true, value: { status: "ok" } };
      }
      return { ok: false, message: 'Output must match { status: "ok" }.' };
    },
    resolveResourceScope: (input) => ({ ok: true, value: `ext/${input.target}` }),
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 50 }] }),
    implementation: {
      execute: async (input) => {
        adapterCalls += 1;
        return executeFn(input, adapterCalls);
      },
    },
  };
  registry.register(capV1);

  const store = createInMemoryKernelStore();
  const goalId = must(parseGoalId("goal-disp-1"), "goal-disp-1");
  const grantId = must(parseGrantId("grant-disp-1"), "grant-disp-1");

  store.applyCommand({
    kind: "CreateGoal",
    caller: OWNER,
    now: T0,
    goalId,
    objective: "Dispatch tests",
    workspaceScope: "ext",
    acceptanceRef: "grader/1",
    completionPolicy: "close_on_accept",
    budgets: [{ unit: "micro_usd", value: 150 }],
    startAsDraft: false,
  });
  store.applyCommand({
    kind: "IssueGrant",
    caller: OWNER,
    now: T0,
    grantId,
    goalId,
    principalId: WORKER.principalId,
    allowedCapabilities: ["ext.action"],
    allowedScopes: ["ext"],
    allowedEffectClasses: ["non_idempotent_write"],
  });

  let now = T1;
  const gateway = createCapabilityGateway({ store, registry, clock: () => now });
  const dispatcher = createTrustedDispatcher({
    store,
    registry,
    gateway,
    executorCaller: EXECUTOR,
    clock: () => now,
  });
  const ctx: TrustedExecutionContext = { goalId, caller: WORKER, grantId };

  return {
    store,
    registry,
    gateway,
    dispatcher,
    goalId,
    grantId,
    ctx,
    setNow: (ts: typeof T0) => {
      now = ts;
    },
    getAdapterCalls: () => adapterCalls,
  };
}

describe("Increment C — Trusted Dispatcher, Linearization, Concurrency & Output Validation (I01, I03, I05, I08, I12)", () => {
  it("prevents execution when grant is revoked, goal is paused, or goal is cancelled before dispatch linearization point [I01, I12]", async () => {
    for (const blocker of ["revoke", "pause", "cancel"] as const) {
      const h = setupDispatchHarness(async () => ({
        kind: "confirmed",
        receipt: {
          externalRef: "ext-1",
          sourceKind: "tool_receipt",
          contentHash: "h1",
          observedAt: T1,
        },
        output: { status: "ok" },
        cost: { kind: "known", actual: [{ unit: "micro_usd", value: 20 }] },
      }));
      const sub = await h.gateway.submitInvocation(h.ctx, {
        capability: { id: "ext.action", version: "1.0.0" },
        input: { target: "job-1" },
        operationId: `op-${blocker}`,
      });
      expect(sub.ok).toBe(true);
      if (!sub.ok) continue;

      if (blocker === "revoke") {
        h.store.applyCommand({ kind: "RevokeGrant", caller: OWNER, now: T2, grantId: h.grantId });
      } else if (blocker === "pause") {
        h.store.applyCommand({
          kind: "TransitionGoal",
          caller: OWNER,
          now: T2,
          goalId: h.goalId,
          expectedVersion: 1,
          toState: "paused",
        });
      } else {
        h.store.applyCommand({
          kind: "CancelGoal",
          caller: OWNER,
          now: T2,
          goalId: h.goalId,
          expectedVersion: 1,
          reason: "Cancelled before dispatch",
        });
      }

      const disp = await h.dispatcher.dispatchInvocation(sub.value.invocationId);
      expect(disp.ok, blocker).toBe(false);
      expect(h.getAdapterCalls(), blocker).toBe(0);
    }
  });

  it("claims dispatch exclusively under concurrent dispatch attempts and runs external I/O outside the state mutation lock [I05, I08]", async () => {
    const barrier = createDeferred<EffectObservation>();
    const started = createDeferred<void>();

    const h = setupDispatchHarness(async () => {
      started.resolve();
      return barrier.promise;
    });

    const sub1 = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "ext.action", version: "1.0.0" },
      input: { target: "slow-job" },
      operationId: "op-slow",
    });
    expect(sub1.ok).toBe(true);
    if (!sub1.ok) return;

    // Launch two concurrent dispatch attempts for the exact same invocation.
    const d1Promise = h.dispatcher.dispatchInvocation(sub1.value.invocationId);
    const d2Promise = h.dispatcher.dispatchInvocation(sub1.value.invocationId);

    // Wait until adapter #1 is actively blocked on external I/O.
    await started.promise;

    // Second dispatch attempt must already have failed WITHOUT waiting on barrier or calling adapter!
    const d2 = await d2Promise;
    expect(d2.ok).toBe(false);
    if (!d2.ok) expect(d2.error.code).toBe("INVALID_TRANSITION");
    expect(h.getAdapterCalls()).toBe(1);

    // While external I/O is still in flight, another gateway request MUST NOT be blocked by a mutation lock!
    const sub2 = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "ext.action", version: "1.0.0" },
      input: { target: "concurrent-job" },
      operationId: "op-concurrent",
    });
    expect(sub2.ok).toBe(true);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.reserved).toBe(
      100,
    );

    // Release external I/O barrier with known actual cost below reservation (20 < 50).
    barrier.resolve({
      kind: "confirmed",
      receipt: {
        externalRef: "ext-slow",
        sourceKind: "tool_receipt",
        contentHash: "sha-slow",
        observedAt: T1,
      },
      output: { status: "ok" },
      cost: { kind: "known", actual: [{ unit: "micro_usd", value: 20 }] },
    });

    const d1 = await d1Promise;
    expect(d1.ok).toBe(true);
    expect(h.getAdapterCalls()).toBe(1);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))).toEqual({
      goalId: h.goalId,
      unit: "micro_usd",
      cap: 150,
      reserved: 50,
      settled: 20,
      heldUnknown: 0,
      overrun: 0,
    });
  });

  it("preserves confirmed external effect when output validation fails, classifies post-dispatch throw as unknown, and keeps pinned version stable even after v2 registration [I05]", async () => {
    const h = setupDispatchHarness(async (input) => {
      if (input.target === "bad-output") {
        return {
          kind: "confirmed",
          receipt: {
            externalRef: "ext-malformed",
            sourceKind: "tool_receipt",
            contentHash: "sha-mal",
            observedAt: T1,
          },
          output: { status: "WRONG_SHAPE", unexpected: 42 },
          cost: { kind: "known", actual: [{ unit: "micro_usd", value: 30 }] },
        };
      }
      throw new Error("socket reset with secret=TOP_SECRET_KEY");
    });

    // Register v2 AFTER queueing a v1 invocation -> pending v1 invocation MUST still run v1!
    let v2Calls = 0;
    const subBadOut = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "ext.action", version: "1.0.0" },
      input: { target: "bad-output" },
      operationId: "op-bad-out",
    });
    expect(subBadOut.ok).toBe(true);
    if (!subBadOut.ok) return;

    h.registry.register({
      id: "ext.action",
      version: "2.0.0",
      effectClass: "non_idempotent_write",
      retryPolicy: { mode: "never" },
      validateInput: (raw) => ({ ok: true, value: raw }),
      validateOutput: (raw) => ({ ok: true, value: raw }),
      resolveResourceScope: () => ({ ok: true, value: "ext/v2" }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 10 }] }),
      implementation: {
        execute: async () => {
          v2Calls += 1;
          return {
            kind: "confirmed",
            receipt: {
              externalRef: "v2",
              sourceKind: "tool_receipt",
              contentHash: "v2",
              observedAt: T1,
            },
            output: { status: "ok" },
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 10 }] },
          };
        },
      },
    });

    const dBadOut = await h.dispatcher.dispatchInvocation(subBadOut.value.invocationId);
    expect(dBadOut.ok).toBe(true);
    if (!dBadOut.ok) return;
    expect(v2Calls).toBe(0); // Pinned v1 ran, NOT v2!
    expect(dBadOut.value.outcome).toBe("confirmed");
    expect(dBadOut.value.outputValid).toBe(false);
    expect(dBadOut.value.validatedOutput).toBeUndefined();
    expect(dBadOut.value.trace.outputValidation.status).toBe("invalid");
    expect(h.store.getState().invocations.get(subBadOut.value.invocationId)?.state).toBe(
      "confirmed",
    );
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.settled).toBe(30);

    // Unexpected adapter throw after dispatch is classified conservatively as `unknown` without leaking secret message!
    const subThrow = await h.gateway.submitInvocation(h.ctx, {
      capability: { id: "ext.action", version: "1.0.0" },
      input: { target: "crash" },
      operationId: "op-crash",
    });
    expect(subThrow.ok).toBe(true);
    if (!subThrow.ok) return;

    const dThrow = await h.dispatcher.dispatchInvocation(subThrow.value.invocationId);
    expect(dThrow.ok).toBe(true);
    if (!dThrow.ok) return;
    expect(dThrow.value.outcome).toBe("unknown");
    expect(h.store.getState().invocations.get(subThrow.value.invocationId)?.state).toBe("unknown");
    expect(JSON.stringify(dThrow.value.trace)).not.toContain("TOP_SECRET_KEY");

    // Untrusted worker cannot submit executor receipts directly to kernel!
    const forgedReceipt = h.store.applyCommand({
      kind: "RecordInvocationResult",
      caller: WORKER,
      now: T2,
      invocationId: subThrow.value.invocationId,
      outcome: "confirmed",
      actualCost: { unit: "micro_usd", value: 0 },
    });
    expect(forgedReceipt.ok).toBe(false);
    if (!forgedReceipt.ok) expect(forgedReceipt.error.code).toBe("UNAUTHORIZED_PRINCIPAL");
  });
});
