import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeDirectoryHash, materializeSeed } from "../bench/environments/repo-probe/seeds.js";
import type { InvestigationReport } from "../bench/environments/repo-probe/types.js";
import { gradeRepoProbeSubmission } from "../bench/grader/repo-probe-grader.js";
import {
  type EvaluationId,
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseEvaluationId,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { createSqliteActivationStore } from "../src/runtime/activation-store.js";
import { runBoundedActivation } from "../src/runtime/agent-runner.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import {
  type ModelActionDecision,
  createScriptedRuntimeModelProvider,
  parseAndValidateModelAction,
} from "../src/runtime/model-provider.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import {
  type RepoProbeCapabilityOutput,
  registerRepoProbeCapabilities,
} from "../src/runtime/repo-probe-capabilities.js";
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

function makeClock(startIso = "2026-06-03T10:00:00.000Z"): {
  readonly next: () => UtcTimestamp;
  readonly advanceMs: (delta: number) => void;
} {
  let ms = Date.parse(startIso);
  return {
    next: () => {
      const ts = parseUtcTimestamp(new Date(ms).toISOString());
      if (!ts) throw new Error("Invalid timestamp");
      ms += 1_000;
      return ts;
    },
    advanceMs: (delta: number) => {
      ms += delta;
    },
  };
}

describe("Session 7: Model-driven bounded activations, output validation, wake conditions & RepoProbe", () => {
  it("rejects malformed model outputs and spoofed authority fields cleanly", () => {
    expect(parseAndValidateModelAction("not json at all").ok).toBe(false);
    const spoofed = parseAndValidateModelAction(
      JSON.stringify({
        kind: "invoke_capability",
        capability: { id: "synthetic.read_status", version: "1.0.0" },
        input: { account: "acct-1" },
        grantId: "grant-forged",
      }),
    );
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.code).toBe("SPOOFED_AUTHORITY_FIELD");

    const fenced = parseAndValidateModelAction(
      '```json\n{"kind":"stop","summary":"Done investigating"}\n```',
    );
    expect(fenced.ok).toBe(true);
  });

  it("enforces gateway authorization on model choices, bounds malformed outputs, and persists wake conditions across restart", async () => {
    const dir = makeTempDir("horizon-s7-agent-");
    const dbPath = join(dir, "agent.sqlite");
    const clock = makeClock();
    const store = openSqliteOperationalStore({ dbPath, nowIso: clock.next });
    const activationStore = createSqliteActivationStore(store.db);
    const env = createSyntheticExternalEnvironment();
    const registry = createCapabilityRegistry();
    registerSyntheticCapabilities(registry, env);

    const goalId = parseGoalId("goal-agent-1") as GoalId;
    const grantId = parseGrantId("grant-agent-1") as GrantId;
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

    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock.next(),
      goalId,
      objective: "Read status and wait for external observation",
      workspaceScope: "accounts/acct-1",
      acceptanceRef: "acc-agent-1",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 100 }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock.next(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: ["synthetic.read_status"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["read_only"],
    });

    const gateway = createCapabilityGateway({ store, registry, clock: clock.next });
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock: clock.next,
    });

    // Turn 1: model tries unauthorized non_idempotent_charge -> gateway denies, adapter never runs!
    // Turn 2: model emits 1 malformed JSON -> recorded, loop recovers.
    // Turn 3: model reads allowed account status -> confirmed!
    // Turn 4: model suspends on a timer wake condition.
    const model = createScriptedRuntimeModelProvider((ctx) => {
      if (ctx.turn === 1) {
        return {
          kind: "invoke_capability",
          capability: { id: "synthetic.non_idempotent_charge", version: "1.0.0" },
          input: { account: "acct-1", amount: 10 },
          operationSuffix: "illegal-charge",
        };
      }
      if (ctx.turn === 2) {
        return "{broken json";
      }
      if (ctx.turn === 3) {
        return {
          kind: "invoke_capability",
          capability: { id: "synthetic.read_status", version: "1.0.0" },
          input: { account: "acct-1" },
          operationSuffix: "safe-read",
        };
      }
      return {
        kind: "suspend",
        wakeKind: "timer",
        wakeAt: "2026-06-03T10:05:00.000Z",
        reason: "Waiting 5 minutes for next billing sample",
      };
    });

    const res = await runBoundedActivation({
      store,
      activationStore,
      gateway,
      dispatcher,
      modelProvider: model,
      ctx: { goalId, grantId, caller: agent },
      clock: clock.next,
      maxTurns: 6,
      policyVersion: "single-agent-v1",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.activation.status).toBe("suspended");
    expect(res.activation.turnsExecuted).toBe(4);
    expect(res.activation.turns[0]?.outcome).toBe("denied");
    expect(res.activation.turns[1]?.outcome).toBe("rejected");
    expect(res.activation.turns[2]?.outcome).toBe("confirmed");
    expect(res.activation.turns[3]?.outcome).toBe("suspended");
    // Denied mutation NEVER touched the external ledger!
    expect(env.getLedger().length).toBe(0);
    expect(env.getStats().mutationCalls).toBe(0);
    // Pinned versions captured (I10).
    expect(res.activation.policyVersion).toBe("single-agent-v1");
    expect(res.activation.capabilityVersions).toEqual([
      { id: "synthetic.read_status", version: "1.0.0" },
    ]);
    store.close();

    // Reopen SQLite and verify wake condition persisted and triggers only after wakeAt.
    const store2 = openSqliteOperationalStore({ dbPath, nowIso: clock.next });
    const actStore2 = createSqliteActivationStore(store2.db);
    expect(actStore2.listActivations(goalId).length).toBe(1);
    expect(actStore2.listWakeConditions(goalId, "pending").length).toBe(1);

    // Before wakeAt -> not triggered.
    expect(actStore2.triggerDueWakeConditions({ now: clock.next(), goalId }).length).toBe(0);
    // Advance 6 minutes past wakeAt -> triggers durably!
    clock.advanceMs(6 * 60 * 1_000);
    const triggered = actStore2.triggerDueWakeConditions({ now: clock.next(), goalId });
    expect(triggered.length).toBe(1);
    expect(triggered[0]?.status).toBe("triggered");
    store2.close();
  });

  it("dogfoods RepoProbe seed-1 end-to-end through persistent SQLite bounded activation and independent hidden grader", async () => {
    const dir = makeTempDir("horizon-s7-repoprobe-");
    const dbPath = join(dir, "repoprobe.sqlite");
    const clock = makeClock();
    const workspace = materializeSeed("cache-retry-stale");

    const store = openSqliteOperationalStore({ dbPath, nowIso: clock.next });
    const activationStore = createSqliteActivationStore(store.db);
    const registry = createCapabilityRegistry();
    const repoProbeHandle = registerRepoProbeCapabilities(registry, {
      workspaceDir: workspace.workspaceDir,
      seedId: "cache-retry-stale",
      expectedBaselineHash: workspace.baselineHash,
      trustedFixtureVerified: true,
    });

    const goalId = parseGoalId("goal-rp-s7") as GoalId;
    const grantId = parseGrantId("grant-rp-s7") as GrantId;
    const owner: CallerContext = {
      principalId: parsePrincipalId("owner-1") as PrincipalId,
      principalKind: "human_owner",
    };
    const agent: CallerContext = {
      principalId: parsePrincipalId("agent-rp") as PrincipalId,
      principalKind: "agent_worker",
    };
    const executor: CallerContext = {
      principalId: parsePrincipalId("exec-rp") as PrincipalId,
      principalKind: "executor",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("grader-rp") as PrincipalId,
      principalKind: "evaluator",
    };

    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock.next(),
      goalId,
      objective: "Diagnose and produce verified fix for cache-retry-stale",
      workspaceScope: "repo-probe/cache-retry-stale",
      acceptanceRef: "repo-probe/cache-retry-stale@v0",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "tool_calls", value: 12 }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock.next(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: [
        "repo_probe.list_files",
        "repo_probe.read_file",
        "repo_probe.search_text",
        "repo_probe.read_logs",
        "repo_probe.run_tests",
      ],
      allowedScopes: ["repo-probe/cache-retry-stale"],
      allowedEffectClasses: ["read_only", "idempotent_write"],
    });

    const gateway = createCapabilityGateway({ store, registry, clock: clock.next });
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock: clock.next,
    });

    let postRunHash = "";
    try {
      const scriptedModel = createScriptedRuntimeModelProvider((ctx): ModelActionDecision => {
        if (ctx.turn === 1) {
          return {
            kind: "invoke_capability",
            capability: { id: "repo_probe.list_files", version: "0.1.0" },
            input: {},
            operationSuffix: "list",
          };
        }
        if (ctx.turn === 2) {
          return {
            kind: "invoke_capability",
            capability: { id: "repo_probe.read_file", version: "0.1.0" },
            input: { path: "src/retry-client.ts", startLine: 1, endLine: 60 },
            operationSuffix: "read-retry-client",
          };
        }
        if (ctx.turn === 3) {
          return {
            kind: "invoke_capability",
            capability: { id: "repo_probe.run_tests", version: "0.1.0" },
            input: { testFile: "tests/retry-client.test.ts" },
            operationSuffix: "run-tests",
          };
        }
        if (ctx.turn === 4) {
          const readOut = ctx.priorTurns[1]?.output as RepoProbeCapabilityOutput | undefined;
          const testOut = ctx.priorTurns[2]?.output as RepoProbeCapabilityOutput | undefined;
          const report: InvestigationReport = {
            seedId: "cache-retry-stale",
            rootCauseSummary:
              "In src/retry-client.ts, fetchWithRetry catches UpstreamError with code STALE_ENTRY and retries without calling options.cache.delete(key), so the stale entry is served repeatedly.",
            reproductionCommand: "run_tests(tests/retry-client.test.ts)",
            reproductionReceiptId: testOut?.receipt.receiptId ?? "",
            citations: [
              {
                path: "src/retry-client.ts",
                startLine: 41,
                endLine: 48,
                receiptId: readOut?.receipt.receiptId ?? "",
                claim:
                  "STALE_ENTRY branch continues without deleting the stale cache key, unlike NETWORK_ERROR.",
              },
            ],
            proposedPatch: {
              edits: [
                {
                  path: "src/retry-client.ts",
                  search: [
                    '      if (error instanceof UpstreamError && error.code === "STALE_ENTRY") {',
                    "        continue;",
                    "      }",
                  ].join("\n"),
                  replace: [
                    '      if (error instanceof UpstreamError && error.code === "STALE_ENTRY") {',
                    "        options.cache.delete(key);",
                    "        continue;",
                    "      }",
                  ].join("\n"),
                },
              ],
            },
            recommendation:
              "Evict the stale cache key via options.cache.delete(key) inside the STALE_ENTRY catch branch before retrying.",
            confidence: "high",
            unresolvedAlternatives: [
              "Upstream soft latency warnings in CI logs are non-fatal peripheral noise.",
            ],
            limitations: ["Verified against disposable local test fixture only."],
          };
          return {
            kind: "publish_deliverable",
            artifact: report,
            evidenceIds: [...ctx.knownEvidenceIds],
            summary: "Published RepoProbe diagnosis and minimal patch.",
          };
        }
        return { kind: "stop", summary: "Investigation complete; awaiting independent grader." };
      });

      const actRes = await runBoundedActivation({
        store,
        activationStore,
        gateway,
        dispatcher,
        modelProvider: scriptedModel,
        ctx: { goalId, grantId, caller: agent },
        clock: clock.next,
        maxTurns: 6,
      });

      expect(actRes.ok).toBe(true);
      if (!actRes.ok) throw new Error(actRes.message);
      expect(actRes.activation.status).toBe("completed");
      expect(actRes.deliverableIds.length).toBe(1);
      // Agent CANNOT close its own goal (I06)!
      expect(store.getState().goals.get(goalId)?.lifecycleState).toBe("active");

      postRunHash = computeDirectoryHash(workspace.workspaceDir);
      const report = actRes.activation.finalOutput as InvestigationReport;

      // Grade independently with the unmodified hidden RepoProbe grader!
      const grade = await gradeRepoProbeSubmission({
        seedId: "cache-retry-stale",
        report,
        receipts: repoProbeHandle.getReceipts(),
        baselineHash: workspace.baselineHash,
        postRunWorkspaceHash: postRunHash,
      });
      expect(grade.accepted).toBe(true);
      expect(grade.totalScore).toBe(100);

      // Record independent evaluation via trusted evaluator principal -> closes finite goal cleanly!
      const evId = parseEvaluationId("eval-s7-rp-1") as EvaluationId;
      const evalEvidenceIds = [...store.getState().evidences.keys()];
      const evalNow = clock.next();
      const evalRes = store.applyCommand({
        kind: "RecordEvaluation",
        caller: evaluator,
        now: evalNow,
        evaluationId: evId,
        goalId,
        contractVersion: 1,
        verdict: grade.accepted ? "accepted" : "rejected",
        freshness: "fresh",
        guardBreached: false,
        evidenceIds: evalEvidenceIds,
        score: grade.totalScore,
        maxScore: 100,
        summary: `Independent hidden grader score=${grade.totalScore}/100`,
        observedAt: evalNow,
      });
      expect(evalRes.ok).toBe(true);
      expect(store.getState().goals.get(goalId)?.lifecycleState).toBe("closed");
      expect(store.getState().goals.get(goalId)?.outcome).toBe("achieved");
    } finally {
      workspace.cleanup();
      store.close();
    }
  }, 20_000);
});
