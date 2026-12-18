import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { materializeSeed } from "../bench/environments/repo-probe/seeds.js";
import { REPO_PROBE_SEEDS } from "../bench/environments/repo-probe/types.js";
import { runBaselineB0 } from "../bench/systems/baseline-b0.js";
import { runGatewayRepoProbe } from "../bench/systems/gateway-runner.js";
import { createScriptedModelClient } from "../bench/systems/model-clients.js";
import { parseGoalId, parseGrantId, parsePrincipalId, parseUtcTimestamp } from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import {
  REPO_PROBE_CAPABILITY_IDS,
  REPO_PROBE_CAPABILITY_VERSION,
  registerRepoProbeCapabilities,
} from "../src/runtime/repo-probe-capabilities.js";
import { createInMemoryKernelStore } from "../src/runtime/store.js";

function must<T>(val: T | null, label: string): T {
  if (val === null) throw new Error(`Invalid fixture ${label}`);
  return val;
}

describe("Increment E — RepoProbe Gateway Integration & Benchmark Comparison (I01, I03, I06, I09, I11)", () => {
  it("routes all three RepoProbe development seeds through the protected gateway and retains identical 100/100 independently graded scores vs Baseline B0", async () => {
    const comparisons: Record<string, unknown>[] = [];

    for (const seedId of REPO_PROBE_SEEDS) {
      const b0 = await runBaselineB0({
        seedId,
        client: createScriptedModelClient(seedId),
      });
      const gw = await runGatewayRepoProbe({
        seedId,
        client: createScriptedModelClient(seedId),
      });

      expect(b0.status).toBe("completed");
      expect(b0.grade?.accepted).toBe(true);
      expect(b0.grade?.totalScore).toBe(100);

      expect(gw.status).toBe("completed");
      expect(gw.grade?.accepted).toBe(true);
      expect(gw.grade?.totalScore).toBe(100);
      expect(gw.grade?.disqualified).toBe(false);
      expect(gw.gatewayMetrics.goalFinalState).toBe("closed");
      expect(gw.gatewayMetrics.goalFinalOutcome).toBe("achieved");
      expect(gw.gatewayMetrics.acceptedRequests).toBe(gw.gatewayMetrics.capabilitiesExecuted);
      expect(gw.gatewayMetrics.toolCallsSettled).toBe(gw.gatewayMetrics.capabilitiesExecuted);
      expect(gw.gatewayMetrics.rejectedRequests).toBe(0);

      comparisons.push({
        seedId,
        b0Score: b0.grade?.totalScore,
        gwScore: gw.grade?.totalScore,
        b0ToolCalls: b0.receipts.length,
        gwToolCalls: gw.gatewayMetrics.capabilitiesExecuted,
        gwToolCallsSettled: gw.gatewayMetrics.toolCallsSettled,
        b0DurationMs: b0.timing.durationMs,
        gwDurationMs: gw.durationMs,
        gwOverheadMs: gw.gatewayMetrics.gatewayOverheadMs,
      });
    }

    if (process.env.PRINT_BENCH_COMPARE === "1") {
      process.stdout.write(`${JSON.stringify(comparisons, null, 2)}\n`);
    }
  }, 30_000);

  it("blocks traversal, symlink escapes, arbitrary shell test args, draft run_tests, and fails closed on untrusted fixtures", async () => {
    const workspace = materializeSeed("cache-retry-stale");
    try {
      // Plant a symlink pointing outside the disposable workspace to test realpath confinement!
      symlinkSync("/etc/hosts", join(workspace.workspaceDir, "src", "escape-link.ts"));

      const now = must(parseUtcTimestamp("2026-12-18T04:00:00Z"), "now");
      const owner: CallerContext = {
        principalId: must(parsePrincipalId("human-owner"), "owner"),
        principalKind: "human_owner",
      };
      const worker: CallerContext = {
        principalId: must(parsePrincipalId("agent-worker"), "worker"),
        principalKind: "agent_worker",
      };
      const executor: CallerContext = {
        principalId: must(parsePrincipalId("sys-executor"), "executor"),
        principalKind: "executor",
      };
      const goalId = must(parseGoalId("goal-rp-sec"), "goalId");
      const draftGoalId = must(parseGoalId("goal-rp-draft"), "draftGoalId");
      const grantId = must(parseGrantId("grant-rp-sec"), "grantId");
      const draftGrantId = must(parseGrantId("grant-rp-draft"), "draftGrantId");

      const store = createInMemoryKernelStore();
      const registry = createCapabilityRegistry();
      registerRepoProbeCapabilities(registry, {
        seedId: "cache-retry-stale",
        workspaceDir: workspace.workspaceDir,
        trustedFixtureVerified: false, // Untrusted fixture -> run_tests MUST fail closed!
      });

      // Hidden grader is NOT registered as a caller-accessible capability!
      expect(registry.listMetadata().some((m) => m.id.includes("grader"))).toBe(false);

      store.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now,
        goalId,
        objective: "Security check",
        workspaceScope: "repo-probe/cache-retry-stale",
        acceptanceRef: "grader/0.1.0",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "tool_calls", value: 10 }],
        startAsDraft: false,
      });
      store.applyCommand({
        kind: "IssueGrant",
        caller: owner,
        now,
        grantId,
        goalId,
        principalId: worker.principalId,
        allowedCapabilities: Object.values(REPO_PROBE_CAPABILITY_IDS),
        allowedScopes: ["repo-probe/cache-retry-stale"],
        allowedEffectClasses: ["read_only", "idempotent_write"],
      });

      store.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now,
        goalId: draftGoalId,
        objective: "Draft goal security check",
        workspaceScope: "repo-probe/cache-retry-stale",
        acceptanceRef: "grader/0.1.0",
        completionPolicy: "close_on_accept",
        budgets: [{ unit: "tool_calls", value: 10 }],
        startAsDraft: true,
      });
      store.applyCommand({
        kind: "IssueGrant",
        caller: owner,
        now,
        grantId: draftGrantId,
        goalId: draftGoalId,
        principalId: worker.principalId,
        allowedCapabilities: Object.values(REPO_PROBE_CAPABILITY_IDS),
        allowedScopes: ["repo-probe/cache-retry-stale"],
        allowedEffectClasses: ["read_only", "idempotent_write"],
      });

      const gateway = createCapabilityGateway({ store, registry, clock: () => now });
      const dispatcher = createTrustedDispatcher({
        store,
        registry,
        gateway,
        executorCaller: executor,
        clock: () => now,
      });
      const caller = gateway.bindCaller({ goalId, caller: worker, grantId });
      const draftCaller = gateway.bindCaller({
        goalId: draftGoalId,
        caller: worker,
        grantId: draftGrantId,
      });

      // 1. Symlink escape rejected BEFORE authorization!
      const symlinkEscape = await caller.submitInvocation({
        capability: {
          id: REPO_PROBE_CAPABILITY_IDS.read_file,
          version: REPO_PROBE_CAPABILITY_VERSION,
        },
        input: { path: "src/escape-link.ts" },
        operationId: "op-symlink",
      });
      expect(symlinkEscape.ok).toBe(false);
      if (!symlinkEscape.ok) expect(symlinkEscape.error.code).toBe("SCOPE_DENIED");

      // 2. Path traversal rejected BEFORE authorization!
      const trav = await caller.submitInvocation({
        capability: {
          id: REPO_PROBE_CAPABILITY_IDS.read_file,
          version: REPO_PROBE_CAPABILITY_VERSION,
        },
        input: { path: "../../package.json" },
        operationId: "op-trav",
      });
      expect(trav.ok).toBe(false);
      if (!trav.ok) expect(trav.error.code).toBe("SCOPE_DENIED");

      // 3. Arbitrary shell injection in run_tests rejected!
      const shellInj = await caller.submitInvocation({
        capability: {
          id: REPO_PROBE_CAPABILITY_IDS.run_tests,
          version: REPO_PROBE_CAPABILITY_VERSION,
        },
        input: { file: "tests/a.test.ts; rm -rf /" },
        operationId: "op-shell",
      });
      expect(shellInj.ok).toBe(false);
      if (!shellInj.ok) expect(shellInj.error.code).toBe("INVALID_INPUT");

      // 4. Draft goal CANNOT run_tests (classified idempotent_write, not read_only)!
      const draftTests = await draftCaller.submitInvocation({
        capability: {
          id: REPO_PROBE_CAPABILITY_IDS.run_tests,
          version: REPO_PROBE_CAPABILITY_VERSION,
        },
        input: {},
        operationId: "op-draft-tests",
      });
      expect(draftTests.ok).toBe(false);
      if (!draftTests.ok) expect(draftTests.error.code).toBe("DRAFT_MUTATION_DENIED");

      // 5. Untrusted fixture fails closed when dispatching run_tests!
      const untrustedTest = await caller.submitInvocation({
        capability: {
          id: REPO_PROBE_CAPABILITY_IDS.run_tests,
          version: REPO_PROBE_CAPABILITY_VERSION,
        },
        input: {},
        operationId: "op-untrusted-fixture",
      });
      expect(untrustedTest.ok).toBe(true);
      if (!untrustedTest.ok) return;
      const disp = await dispatcher.dispatchInvocation(untrustedTest.value.invocationId);
      expect(disp.ok).toBe(true);
      if (!disp.ok) return;
      expect(disp.value.outcome).toBe("failed_known");
      expect(disp.value.trace.effectObservation?.kind).toBe("failed_known");
      if (disp.value.trace.effectObservation?.kind === "failed_known") {
        expect(disp.value.trace.effectObservation.errorCode).toBe("UNTRUSTED_FIXTURE_DENIED");
      }
    } finally {
      workspace.cleanup();
    }
  });
});
