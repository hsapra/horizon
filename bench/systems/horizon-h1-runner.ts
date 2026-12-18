import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseEvaluationId,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../../src/core/ids.js";
import type { CallerContext, GoalLifecycleState, GoalOutcome } from "../../src/core/types.js";
import { budgetKey, listUnresolvedObligations } from "../../src/kernel/state.js";
import { createSqliteActivationStore } from "../../src/runtime/activation-store.js";
import { runBoundedActivation } from "../../src/runtime/agent-runner.js";
import { createTrustedDispatcher } from "../../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../../src/runtime/gateway.js";
import type {
  ModelActionDecision,
  RuntimeModelProvider,
} from "../../src/runtime/model-provider.js";
import { recoverOutstandingWork } from "../../src/runtime/recovery.js";
import { createCapabilityRegistry } from "../../src/runtime/registry.js";
import {
  REPO_PROBE_CAPABILITY_IDS,
  REPO_PROBE_CAPABILITY_VERSION,
  type RepoProbeCapabilityOutput,
  registerRepoProbeCapabilities,
} from "../../src/runtime/repo-probe-capabilities.js";
import { openSqliteOperationalStore } from "../../src/runtime/sqlite-store.js";
import {
  computeDirectoryHash,
  getSeedDefinition,
  materializeSeed,
} from "../environments/repo-probe/seeds.js";
import type {
  InvestigationReport,
  RepoProbeSeedId,
  ToolReceipt,
} from "../environments/repo-probe/types.js";
import { type GradeResult, gradeRepoProbeSubmission } from "../grader/repo-probe-grader.js";
import { BASELINE_B0_TURN_JSON_SCHEMA, parseBaselineTurn } from "./baseline-b0.js";
import type { ModelClient, ModelMessage } from "./model-clients.js";

const SYSTEM_PROMPT = [
  "You are an engineering investigator running inside Horizon V2 (H1 persistent single-agent runtime).",
  "Respond with strictly valid JSON matching tool_call or final report schema.",
].join("\n");

export type HorizonH1BenchmarkReport = {
  readonly seedId: RepoProbeSeedId;
  readonly provider: string;
  readonly model: string;
  readonly status: string;
  readonly turnsExecuted: number;
  readonly durationMs: number;
  readonly grade?: GradeResult;
  readonly receipts: readonly ToolReceipt[];
  readonly metrics: {
    readonly goalId: GoalId;
    readonly goalFinalState: GoalLifecycleState;
    readonly goalFinalOutcome?: GoalOutcome;
    readonly toolCallsSettled: number;
    readonly toolCallsCap: number;
    readonly activationsPersisted: number;
    readonly eventsPersisted: number;
    readonly unresolvedObligations: number;
    readonly reopenedDbVerified: boolean;
  };
};

/**
 * Adapts a RepoProbe `ModelClient` (same interface used by Baseline B0) to Horizon's
 * `RuntimeModelProvider` so B0 and H1 run identical model calls, seeds, tools, and budgets.
 */
function adaptModelClientToRuntimeProvider(
  seedId: RepoProbeSeedId,
  client: ModelClient,
): RuntimeModelProvider {
  const seed = getSeedDefinition(seedId);
  const messages: ModelMessage[] = [
    {
      role: "user",
      content: JSON.stringify({
        seedId,
        objective: seed.objective,
        availableTools: ["list_files", "read_file", "search_text", "read_logs", "run_tests"],
      }),
    },
  ];
  let publishedReport = false;
  let syncedTurnCount = 0;

  return {
    providerId: client.provider,
    model: client.model,
    nextTurn: async (ctx) => {
      // Sync newly completed gateway invocation outputs back into the model conversation.
      while (syncedTurnCount < ctx.priorTurns.length) {
        const prev = ctx.priorTurns[syncedTurnCount];
        syncedTurnCount += 1;
        if (
          prev?.actionKind === "invoke_capability" &&
          prev.outcome === "confirmed" &&
          prev.output
        ) {
          const out = prev.output as RepoProbeCapabilityOutput;
          messages.push({
            role: "user",
            content: JSON.stringify({
              toolResult: {
                receiptId: out.receipt.receiptId,
                tool: out.receipt.tool,
                ok: true,
                ...(out.receipt.exitCode !== undefined ? { exitCode: out.receipt.exitCode } : {}),
                data: out.data,
              },
            }),
          });
        }
      }

      if (publishedReport) {
        const stopDecision: ModelActionDecision = {
          kind: "stop",
          summary: "Submitted RepoProbe deliverable for independent grading.",
        };
        return {
          rawText: JSON.stringify(stopDecision),
          usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
        };
      }

      const rawResp = await client.complete({
        systemPrompt: SYSTEM_PROMPT,
        messages,
        jsonSchema: BASELINE_B0_TURN_JSON_SCHEMA,
      });
      messages.push({ role: "assistant", content: rawResp.content });

      const parsed = parseBaselineTurn(rawResp.content, seedId);
      if (!parsed.ok) {
        return {
          rawText: rawResp.content,
          usage: {
            inputTokens: rawResp.usage.inputTokens,
            outputTokens: rawResp.usage.outputTokens,
            costMicroUsd: "unknown",
          },
        };
      }

      if (parsed.turn.type === "tool_call") {
        const capId = REPO_PROBE_CAPABILITY_IDS[parsed.turn.tool];
        const decision: ModelActionDecision = {
          kind: "invoke_capability",
          capability: { id: capId, version: REPO_PROBE_CAPABILITY_VERSION },
          input: parsed.turn.args,
          operationSuffix: `t${ctx.turn}-${parsed.turn.tool}`,
        };
        return {
          rawText: JSON.stringify(decision),
          usage: {
            inputTokens: rawResp.usage.inputTokens,
            outputTokens: rawResp.usage.outputTokens,
            costMicroUsd:
              typeof rawResp.usage.costUsd === "number"
                ? Math.round(rawResp.usage.costUsd * 1_000_000)
                : "unknown",
          },
        };
      }

      publishedReport = true;
      const decision: ModelActionDecision = {
        kind: "publish_deliverable",
        artifact: parsed.turn.report,
        evidenceIds: [...ctx.knownEvidenceIds],
        summary: `Published RepoProbe investigation report for ${seedId}.`,
      };
      return {
        rawText: JSON.stringify(decision),
        usage: {
          inputTokens: rawResp.usage.inputTokens,
          outputTokens: rawResp.usage.outputTokens,
          costMicroUsd:
            typeof rawResp.usage.costUsd === "number"
              ? Math.round(rawResp.usage.costUsd * 1_000_000)
              : "unknown",
        },
      };
    },
  };
}

/**
 * Runs Horizon H1 (persistent SQLite operational store + capability gateway + bounded
 * single-agent activation + independent hidden RepoProbe grader) on a RepoProbe seed.
 */
export async function runHorizonH1RepoProbe(options: {
  readonly seedId: RepoProbeSeedId;
  readonly client: ModelClient;
  readonly maxTurns?: number;
  readonly tsxBinPath?: string;
}): Promise<HorizonH1BenchmarkReport> {
  const startedMs = Date.now();
  const tempDir = mkdtempSync(join(tmpdir(), `horizon-h1-${options.seedId}-`));
  const dbPath = join(tempDir, "horizon-h1.sqlite");
  const workspace = materializeSeed(options.seedId);

  let tickMs = Date.now();
  const clock = (): UtcTimestamp => {
    const nowMs = Math.max(Date.now(), tickMs);
    tickMs = nowMs + 1;
    const ts = parseUtcTimestamp(new Date(nowMs).toISOString());
    if (!ts) throw new Error("Invalid clock");
    return ts;
  };

  const goalId = parseGoalId(`goal-h1-${options.seedId}`) as GoalId;
  const grantId = parseGrantId(`grant-h1-${options.seedId}`) as GrantId;
  const owner: CallerContext = {
    principalId: parsePrincipalId("h1-owner") as PrincipalId,
    principalKind: "human_owner",
  };
  const agent: CallerContext = {
    principalId: parsePrincipalId("h1-agent") as PrincipalId,
    principalKind: "agent_worker",
  };
  const executor: CallerContext = {
    principalId: parsePrincipalId("h1-executor") as PrincipalId,
    principalKind: "executor",
  };
  const evaluator: CallerContext = {
    principalId: parsePrincipalId("h1-grader") as PrincipalId,
    principalKind: "evaluator",
  };

  const maxTurns = options.maxTurns ?? 14;
  const toolCallsCap = maxTurns;

  let grade: GradeResult | undefined;
  let receipts: readonly ToolReceipt[] = [];
  let status = "failed";
  let turnsExecuted = 0;

  try {
    const store = openSqliteOperationalStore({ dbPath, nowIso: clock });
    const activationStore = createSqliteActivationStore(store.db);
    const registry = createCapabilityRegistry();
    const repoProbeHandle = registerRepoProbeCapabilities(registry, {
      workspaceDir: workspace.workspaceDir,
      seedId: options.seedId,
      expectedBaselineHash: workspace.baselineHash,
      trustedFixtureVerified: true,
      ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
    });

    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock(),
      goalId,
      objective: `Investigate and fix RepoProbe seed ${options.seedId}`,
      workspaceScope: `repo-probe/${options.seedId}`,
      acceptanceRef: `repo-probe/${options.seedId}@v0`,
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "tool_calls", value: toolCallsCap }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: Object.values(REPO_PROBE_CAPABILITY_IDS),
      allowedScopes: [`repo-probe/${options.seedId}`],
      allowedEffectClasses: ["read_only", "idempotent_write"],
    });

    const gateway = createCapabilityGateway({ store, registry, clock });
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock,
    });

    await recoverOutstandingWork({ store, executorCaller: executor, clock });

    const modelProvider = adaptModelClientToRuntimeProvider(options.seedId, options.client);
    const actRes = await runBoundedActivation({
      store,
      activationStore,
      gateway,
      dispatcher,
      modelProvider,
      ctx: { goalId, grantId, caller: agent },
      clock,
      maxTurns,
      policyVersion: "horizon-h1-single-agent-v1",
    });

    const postRunHash = computeDirectoryHash(workspace.workspaceDir);
    receipts = repoProbeHandle.getReceipts();

    if (actRes.ok) {
      status = actRes.activation.status;
      turnsExecuted = actRes.activation.turnsExecuted;
      const report = actRes.activation.finalOutput as InvestigationReport | undefined;
      if (report && typeof report === "object" && "seedId" in report) {
        grade = await gradeRepoProbeSubmission({
          seedId: options.seedId,
          report,
          receipts,
          baselineHash: workspace.baselineHash,
          postRunWorkspaceHash: postRunHash,
          ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
        });

        const evalNow = clock();
        const evalId = parseEvaluationId(`eval-h1-${options.seedId}`);
        if (!evalId) throw new Error("Invalid evaluation ID");
        const evidenceIds = [...store.getState().evidences.keys()];
        store.applyCommand({
          kind: "RecordEvaluation",
          caller: evaluator,
          now: evalNow,
          evaluationId: evalId,
          goalId,
          contractVersion: 1,
          verdict: grade.accepted ? "accepted" : "rejected",
          freshness: "fresh",
          guardBreached: grade.disqualified,
          evidenceIds,
          score: grade.totalScore,
          maxScore: grade.maxScore,
          summary: `H1 RepoProbe independent grade ${grade.totalScore}/${grade.maxScore}`,
          observedAt: evalNow,
        });
      }
    }

    store.close();

    // Reopen SQLite independently to prove durable persistence of all outcomes, activations & events.
    const reopened = openSqliteOperationalStore({ dbPath, nowIso: clock });
    const reopenedActStore = createSqliteActivationStore(reopened.db);
    const finalGoal = reopened.getState().goals.get(goalId);
    const toolBudget = reopened.getState().budgetLedger.get(budgetKey(goalId, "tool_calls"));
    const obligations = listUnresolvedObligations(reopened.getState(), goalId);
    const activationsPersisted = reopenedActStore.listActivations(goalId).length;
    const eventsPersisted = reopened.getEvents().filter((e) => e.goalId === goalId).length;
    reopened.close();

    return {
      seedId: options.seedId,
      provider: options.client.provider,
      model: options.client.model,
      status,
      turnsExecuted,
      durationMs: Math.max(0, Date.now() - startedMs),
      ...(grade ? { grade } : {}),
      receipts,
      metrics: {
        goalId,
        goalFinalState: finalGoal?.lifecycleState ?? "active",
        ...(finalGoal?.outcome ? { goalFinalOutcome: finalGoal.outcome } : {}),
        toolCallsSettled: toolBudget?.settled ?? 0,
        toolCallsCap,
        activationsPersisted,
        eventsPersisted,
        unresolvedObligations:
          obligations.unresolvedInvocationIds.length +
          obligations.heldUnknownReservations.length +
          obligations.unresolvedPolicyViolations.length,
        reopenedDbVerified: Boolean(finalGoal && activationsPersisted >= 1 && eventsPersisted >= 1),
      },
    };
  } finally {
    workspace.cleanup();
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
