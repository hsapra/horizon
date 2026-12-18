import { describe, expect, it } from "vitest";
import { parseGoalId, parseGrantId, parsePrincipalId, parseUtcTimestamp } from "../src/core/ids.js";
import type { CallerContext, PrincipalKind } from "../src/core/types.js";
import { budgetKey } from "../src/kernel/state.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { createInMemoryKernelStore } from "../src/runtime/store.js";
import type { CapabilityDefinition, TrustedExecutionContext } from "../src/runtime/types.js";

function must<T>(val: T | null, label: string): T {
  if (val === null) throw new Error(`Invalid fixture ${label}`);
  return val;
}

function makeCaller(id: string, kind: PrincipalKind): CallerContext {
  return { principalId: must(parsePrincipalId(id), id), principalKind: kind };
}

const OWNER = makeCaller("human-owner", "human_owner");
const WORKER_1 = makeCaller("agent-1", "agent_worker");
const WORKER_2 = makeCaller("agent-2", "agent_worker");
const T0 = must(parseUtcTimestamp("2026-12-18T02:00:00Z"), "T0");
const T1 = must(parseUtcTimestamp("2026-12-18T02:01:00Z"), "T1");
const T_EXP = must(parseUtcTimestamp("2026-12-18T03:00:00Z"), "T_EXP");
const T_AFTER_EXP = must(parseUtcTimestamp("2026-12-18T03:05:00Z"), "T_AFTER_EXP");

function setupGatewayHarness(options?: {
  readonly startAsDraft?: boolean;
  readonly cap?: number;
  readonly now?: () => typeof T0;
}) {
  let adapterCalls = 0;
  const registry = createCapabilityRegistry();

  const readCap: CapabilityDefinition<{ readonly path: string }, { readonly content: string }> = {
    id: "workspace.read",
    version: "1.0.0",
    effectClass: "read_only",
    retryPolicy: { mode: "provider_idempotent", providerGuarantee: "pure read" },
    validateInput: (raw) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { path?: unknown }).path !== "string"
      ) {
        return { ok: false, message: "path must be a string." };
      }
      const p = (raw as { path: string }).path.trim();
      if (!p) return { ok: false, message: "path must be non-empty." };
      return { ok: true, value: { path: p } };
    },
    validateOutput: (raw) => ({ ok: true, value: raw as { readonly content: string } }),
    resolveResourceScope: (input) => {
      if (input.path.includes("..") || input.path.startsWith("/")) {
        return { ok: false, message: `Path escape rejected: ${input.path}` };
      }
      return { ok: true, value: input.path };
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 40 }] }),
    implementation: {
      execute: async () => {
        adapterCalls += 1;
        return {
          kind: "failed_known",
          errorCode: "SHOULD_NOT_RUN",
          message: "gateway never invokes adapter directly",
          cost: { kind: "known", actual: [{ unit: "micro_usd", value: 0 }] },
        };
      },
    },
  };

  const writeCap: CapabilityDefinition<
    { readonly path: string; readonly body: string },
    { readonly ok: true }
  > = {
    id: "workspace.write",
    version: "1.0.0",
    effectClass: "non_idempotent_write",
    retryPolicy: { mode: "never" },
    validateInput: (raw) => {
      if (typeof raw !== "object" || raw === null)
        return { ok: false, message: "input object required." };
      const r = raw as Record<string, unknown>;
      if (typeof r.path !== "string" || typeof r.body !== "string") {
        return { ok: false, message: "path and body strings required." };
      }
      return { ok: true, value: { path: r.path.trim(), body: r.body } };
    },
    validateOutput: () => ({ ok: true, value: { ok: true } }),
    resolveResourceScope: (input) => ({ ok: true, value: input.path }),
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 60 }] }),
    implementation: {
      execute: async () => {
        adapterCalls += 1;
        return {
          kind: "failed_known",
          errorCode: "SHOULD_NOT_RUN",
          message: "gateway never invokes adapter directly",
          cost: { kind: "known", actual: [{ unit: "micro_usd", value: 0 }] },
        };
      },
    },
  };

  const noCostCap: CapabilityDefinition<Record<string, unknown>, Record<string, unknown>> = {
    id: "unsafe.unbounded",
    version: "1.0.0",
    effectClass: "read_only",
    retryPolicy: { mode: "never" },
    validateInput: () => ({ ok: true, value: {} }),
    validateOutput: () => ({ ok: true, value: {} }),
    resolveResourceScope: () => ({ ok: true, value: "src" }),
    upperBoundCost: () => ({ ok: true, value: [] }),
    implementation: {
      execute: async () => {
        adapterCalls += 1;
        return { kind: "unknown", reason: "never", cost: { kind: "unknown" } };
      },
    },
  };

  registry.register(readCap);
  registry.register(writeCap);
  registry.register(noCostCap);

  const store = createInMemoryKernelStore();
  const goalId = must(parseGoalId("goal-gw-1"), "goal-gw-1");
  const goal2Id = must(parseGoalId("goal-gw-2"), "goal-gw-2");
  const grant1 = must(parseGrantId("grant-w1"), "grant-w1");
  const grant2 = must(parseGrantId("grant-w2"), "grant-w2");
  const grantGoal2 = must(parseGrantId("grant-g2"), "grant-g2");

  const r1 = store.applyCommand({
    kind: "CreateGoal",
    caller: OWNER,
    now: T0,
    goalId,
    objective: "Gateway authority tests",
    workspaceScope: "src",
    acceptanceRef: "grader/1",
    completionPolicy: "close_on_accept",
    budgets: [{ unit: "micro_usd", value: options?.cap ?? 100 }],
    startAsDraft: options?.startAsDraft ?? false,
  });
  if (!r1.ok) throw new Error(r1.error.message);

  const r2 = store.applyCommand({
    kind: "CreateGoal",
    caller: OWNER,
    now: T0,
    goalId: goal2Id,
    objective: "Second isolated goal",
    workspaceScope: "src",
    acceptanceRef: "grader/1",
    completionPolicy: "close_on_accept",
    budgets: [{ unit: "micro_usd", value: 100 }],
    startAsDraft: false,
  });
  if (!r2.ok) throw new Error(r2.error.message);

  store.applyCommand({
    kind: "IssueGrant",
    caller: OWNER,
    now: T0,
    grantId: grant1,
    goalId,
    principalId: WORKER_1.principalId,
    allowedCapabilities: ["workspace.read", "workspace.write", "unsafe.unbounded"],
    allowedScopes: ["src"],
    allowedEffectClasses: ["read_only", "non_idempotent_write"],
    expiresAt: T_EXP,
  });
  store.applyCommand({
    kind: "IssueGrant",
    caller: OWNER,
    now: T0,
    grantId: grant2,
    goalId,
    principalId: WORKER_2.principalId,
    allowedCapabilities: ["workspace.read"],
    allowedScopes: ["src"],
    allowedEffectClasses: ["read_only"],
    expiresAt: T_EXP,
  });
  store.applyCommand({
    kind: "IssueGrant",
    caller: OWNER,
    now: T0,
    grantId: grantGoal2,
    goalId: goal2Id,
    principalId: WORKER_1.principalId,
    allowedCapabilities: ["workspace.read"],
    allowedScopes: ["src"],
    allowedEffectClasses: ["read_only"],
  });

  let currentNow = T1;
  const gateway = createCapabilityGateway({
    store,
    registry,
    clock: () => (options?.now ? options.now() : currentNow),
  });

  const ctx1: TrustedExecutionContext = { goalId, caller: WORKER_1, grantId: grant1 };
  const ctx2: TrustedExecutionContext = { goalId, caller: WORKER_2, grantId: grant2 };
  const ctxGoal2: TrustedExecutionContext = {
    goalId: goal2Id,
    caller: WORKER_1,
    grantId: grantGoal2,
  };

  return {
    store,
    registry,
    gateway,
    goalId,
    goal2Id,
    grant1,
    ctx1,
    ctx2,
    ctxGoal2,
    setNow: (ts: typeof T0) => {
      currentNow = ts;
    },
    getAdapterCalls: () => adapterCalls,
  };
}

describe("Increment B — Trusted Gateway Authority, Validation, Deduplication & Concurrency (I01, I02, I03, I05, I07, I08)", () => {
  it("rejects unregistered capability, version mismatch, malformed input, spoofed protected fields, scope escape, missing cost bound, draft mutation, expired/revoked grant, and never calls adapter [I01, I02, I07]", async () => {
    const h = setupGatewayHarness();
    const caller1 = h.gateway.bindCaller(h.ctx1);
    const caller2 = h.gateway.bindCaller(h.ctx2);

    // Unregistered capability
    const unreg = await caller1.submitInvocation({
      capability: { id: "unknown.cap", version: "1.0.0" },
      input: {},
      operationId: "op-unreg",
    });
    expect(unreg.ok).toBe(false);
    if (!unreg.ok) expect(unreg.error.code).toBe("CAPABILITY_NOT_FOUND");

    // Version mismatch
    const badVer = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "2.0.0" },
      input: { path: "src/a.ts" },
      operationId: "op-badver",
    });
    expect(badVer.ok).toBe(false);
    if (!badVer.ok) expect(badVer.error.code).toBe("CAPABILITY_VERSION_MISMATCH");

    // Malformed input
    const badInput = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: 123 },
      operationId: "op-badin",
    });
    expect(badInput.ok).toBe(false);
    if (!badInput.ok) expect(badInput.error.code).toBe("INVALID_INPUT");

    // Spoofed protected fields on envelope AND inside input
    for (const spoof of [
      {
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/a.ts" },
        operationId: "op-spoof-1",
        effectClass: "read_only",
      },
      {
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/a.ts" },
        operationId: "op-spoof-2",
        principalKind: "human_owner",
      },
      {
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/a.ts" },
        operationId: "op-spoof-3",
        estimatedCost: { unit: "micro_usd", value: 0 },
      },
      {
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/a.ts", asEvaluator: true },
        operationId: "op-spoof-4",
      },
    ]) {
      const r = await caller1.submitInvocation(spoof);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("SPOOFED_AUTHORITY_FIELD");
    }

    // Unauthorized capability (WORKER_2 only granted workspace.read)
    const unauthCap = await caller2.submitInvocation({
      capability: { id: "workspace.write", version: "1.0.0" },
      input: { path: "src/a.ts", body: "hi" },
      operationId: "op-unauth-cap",
    });
    expect(unauthCap.ok).toBe(false);
    if (!unauthCap.ok) expect(unauthCap.error.code).toBe("CAPABILITY_DENIED");

    // Resource scope escape (both traversal and outside grant prefix)
    const traversal = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "../secret.env" },
      operationId: "op-trav",
    });
    expect(traversal.ok).toBe(false);
    if (!traversal.ok) expect(traversal.error.code).toBe("SCOPE_DENIED");

    const outsideGrant = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "bench/grader/hidden.ts" },
      operationId: "op-outside",
    });
    expect(outsideGrant.ok).toBe(false);
    if (!outsideGrant.ok) expect(outsideGrant.error.code).toBe("SCOPE_DENIED");

    // Missing upper-bound cost rejects under hard-budget policy
    const noBound = await caller1.submitInvocation({
      capability: { id: "unsafe.unbounded", version: "1.0.0" },
      input: {},
      operationId: "op-nobound",
    });
    expect(noBound.ok).toBe(false);
    if (!noBound.ok) expect(noBound.error.code).toBe("COST_BOUND_MISSING");

    // Expired grant rejected
    h.setNow(T_AFTER_EXP);
    const expired = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/a.ts" },
      operationId: "op-exp",
    });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.error.code).toBe("GRANT_INVALID");

    // Revoked grant rejected
    h.setNow(T1);
    h.store.applyCommand({ kind: "RevokeGrant", caller: OWNER, now: T1, grantId: h.grant1 });
    const revoked = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/a.ts" },
      operationId: "op-rev",
    });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(revoked.error.code).toBe("GRANT_INVALID");

    // Draft goal denies non-read_only write
    const draftH = setupGatewayHarness({ startAsDraft: true });
    const draftWrite = await draftH.gateway.submitInvocation(draftH.ctx1, {
      capability: { id: "workspace.write", version: "1.0.0" },
      input: { path: "src/a.ts", body: "x" },
      operationId: "op-draft-write",
    });
    expect(draftWrite.ok).toBe(false);
    if (!draftWrite.ok) expect(draftWrite.error.code).toBe("DRAFT_MUTATION_DENIED");

    // Denied requests never invoked adapters and did not mutate reservations!
    expect(h.getAdapterCalls()).toBe(0);
    expect(draftH.getAdapterCalls()).toBe(0);
    expect(h.store.getState().invocations.size).toBe(0);
    expect(caller1.getDeniedRequests().length).toBeGreaterThanOrEqual(9);
  });

  it("enforces semantic operation deduplication, conflict detection, distinct operationIds, cross-principal/cross-goal trace isolation, and concurrent budget serialization [I03, I05, I08]", async () => {
    const h = setupGatewayHarness({ cap: 100 });
    const caller1 = h.gateway.bindCaller(h.ctx1);
    const caller2 = h.gateway.bindCaller(h.ctx2);
    const callerGoal2 = h.gateway.bindCaller(h.ctxGoal2);

    // First request creates one reservation (40) and one accepted intent.
    const first = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/retry.ts" },
      operationId: "op-read-retry",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.value.deduplicated).toBe(false);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.reserved).toBe(
      40,
    );

    // Equivalent repeated request with same operationId returns existing invocation & reserves NO additional funds!
    const repeat = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/retry.ts" },
      operationId: "op-read-retry",
    });
    expect(repeat.ok).toBe(true);
    if (!repeat.ok) return;
    expect(repeat.value.deduplicated).toBe(true);
    expect(repeat.value.invocationId).toBe(first.value.invocationId);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.reserved).toBe(
      40,
    );
    expect(h.store.getState().invocations.size).toBe(1);

    // Conflicting reuse of same operationId with different input/scope rejects with OPERATION_CONFLICT.
    const conflict = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/other.ts" },
      operationId: "op-read-retry",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error.code).toBe("OPERATION_CONFLICT");

    // Another principal possessing the same operationId cannot retrieve or hijack caller1's invocation!
    const hijack = await caller2.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/retry.ts" },
      operationId: "op-read-retry",
    });
    expect(hijack.ok).toBe(false);
    if (!hijack.ok) expect(hijack.error.code).toBe("UNAUTHORIZED_PRINCIPAL");

    // Cross-principal and cross-goal trace retrieval both reject!
    const crossPrincipalTrace = caller2.getInvocationTrace(first.value.invocationId);
    expect(crossPrincipalTrace.ok).toBe(false);
    if (!crossPrincipalTrace.ok)
      expect(crossPrincipalTrace.error.code).toBe("UNAUTHORIZED_PRINCIPAL");

    const crossGoalTrace = callerGoal2.getInvocationTrace(first.value.invocationId);
    expect(crossGoalTrace.ok).toBe(false);
    if (!crossGoalTrace.ok) expect(crossGoalTrace.error.code).toBe("UNAUTHORIZED_PRINCIPAL");

    // Distinct operationId with identical input is authorized as separate legitimate work (40 + 40 = 80 <= 100).
    const distinct = await caller1.submitInvocation({
      capability: { id: "workspace.read", version: "1.0.0" },
      input: { path: "src/retry.ts" },
      operationId: "op-read-retry-2",
    });
    expect(distinct.ok).toBe(true);
    if (!distinct.ok) return;
    expect(distinct.value.invocationId).not.toBe(first.value.invocationId);
    expect(h.store.getState().budgetLedger.get(budgetKey(h.goalId, "micro_usd"))?.reserved).toBe(
      80,
    );

    // Concurrent competing requests against remaining budget (20 left vs three 40-cost requests) cannot over-reserve!
    const hConc = setupGatewayHarness({ cap: 100 });
    const c1 = hConc.gateway.bindCaller(hConc.ctx1);
    const results = await Promise.all([
      c1.submitInvocation({
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/1.ts" },
        operationId: "op-c1",
      }),
      c1.submitInvocation({
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/2.ts" },
        operationId: "op-c2",
      }),
      c1.submitInvocation({
        capability: { id: "workspace.read", version: "1.0.0" },
        input: { path: "src/3.ts" },
        operationId: "op-c3",
      }),
    ]);
    const accepted = results.filter((r) => r.ok);
    const rejected = results.filter((r) => !r.ok);
    expect(accepted).toHaveLength(2);
    expect(rejected).toHaveLength(1);
    if (rejected[0] && !rejected[0].ok) {
      expect(rejected[0].error.code).toBe("BUDGET_EXCEEDED");
    }
    expect(
      hConc.store.getState().budgetLedger.get(budgetKey(hConc.goalId, "micro_usd"))?.reserved,
    ).toBe(80);
  });
});
