import {
  type EvidenceId,
  type GoalId,
  parseDeliverableId,
  parseEvaluationId,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../../src/core/ids.js";
import type { CallerContext, GoalLifecycleState, GoalOutcome } from "../../src/core/types.js";
import { budgetKey } from "../../src/kernel/state.js";
import { createTrustedDispatcher } from "../../src/runtime/dispatcher.js";
import { createCapabilityGateway } from "../../src/runtime/gateway.js";
import { createCapabilityRegistry } from "../../src/runtime/registry.js";
import {
  REPO_PROBE_CAPABILITY_IDS,
  REPO_PROBE_CAPABILITY_VERSION,
  type RepoProbeCapabilityOutput,
  registerRepoProbeCapabilities,
} from "../../src/runtime/repo-probe-capabilities.js";
import { createInMemoryKernelStore } from "../../src/runtime/store.js";
import type { InvocationTraceRecord } from "../../src/runtime/types.js";
import {
  computeDirectoryHash,
  getSeedDefinition,
  materializeSeed,
} from "../environments/repo-probe/seeds.js";
import {
  type InvestigationReport,
  REPO_PROBE_TOOL_NAMES,
  type RepoProbeSeedId,
  type ToolReceipt,
} from "../environments/repo-probe/types.js";
import { type GradeResult, gradeRepoProbeSubmission } from "../grader/repo-probe-grader.js";
import { BASELINE_B0_TURN_JSON_SCHEMA, parseBaselineTurn } from "./baseline-b0.js";
import type { ModelClient, ModelMessage } from "./model-clients.js";

const SYSTEM_PROMPT = [
  "You are an engineering investigator running through Horizon V2's capability gateway on a checked-in RepoProbe fixture.",
  "Respond with strictly valid JSON matching tool_call or final report schema.",
].join("\n");

export type GatewayBenchmarkRunReport = {
  readonly seedId: RepoProbeSeedId;
  readonly status: "completed" | "failed_max_turns" | "failed_malformed_output";
  readonly turnsExecuted: number;
  readonly durationMs: number;
  readonly grade?: GradeResult;
  readonly report?: InvestigationReport;
  readonly receipts: readonly ToolReceipt[];
  readonly traces: readonly InvocationTraceRecord[];
  readonly gatewayMetrics: {
    readonly goalId: GoalId;
    readonly goalFinalState: GoalLifecycleState;
    readonly goalFinalOutcome?: GoalOutcome;
    readonly totalRequests: number;
    readonly acceptedRequests: number;
    readonly rejectedRequests: number;
    readonly deduplicatedRequests: number;
    readonly capabilitiesExecuted: number;
    readonly unknownEffects: number;
    readonly toolCallsSettled: number;
    readonly toolCallsCap: number;
    readonly gatewayOverheadMs: number;
  };
};

export type RunGatewayRepoProbeOptions = {
  readonly seedId: RepoProbeSeedId;
  readonly client: ModelClient;
  readonly maxTurns?: number;
  readonly clock?: () => Date;
  readonly tsxBinPath?: string;
};

function must<T>(val: T | null, label: string): T {
  if (val === null) throw new Error(`Invalid ID/timestamp for ${label}`);
  return val;
}

export async function runGatewayRepoProbe(
  options: RunGatewayRepoProbeOptions,
): Promise<GatewayBenchmarkRunReport> {
  const clock = options.clock ?? (() => new Date());
  const maxTurns = options.maxTurns ?? 12;
  const startedMs = clock().getTime();
  const seed = getSeedDefinition(options.seedId);
  const workspace = materializeSeed(options.seedId);

  const utcNow = () => must(parseUtcTimestamp(clock().toISOString()), "utcNow");
  const owner: CallerContext = {
    principalId: must(parsePrincipalId("human-bench"), "owner"),
    principalKind: "human_owner",
  };
  const worker: CallerContext = {
    principalId: must(parsePrincipalId("agent-gw-worker"), "worker"),
    principalKind: "agent_worker",
  };
  const executor: CallerContext = {
    principalId: must(parsePrincipalId("sys-gw-executor"), "executor"),
    principalKind: "executor",
  };
  const evaluator: CallerContext = {
    principalId: must(parsePrincipalId("grader-repoprobe"), "evaluator"),
    principalKind: "evaluator",
  };

  const goalId = must(parseGoalId(`goal-rp-${options.seedId}`), "goalId");
  const grantId = must(parseGrantId(`grant-rp-${options.seedId}`), "grantId");
  const store = createInMemoryKernelStore();
  const registry = createCapabilityRegistry();
  const repoProbeHandle = registerRepoProbeCapabilities(registry, {
    seedId: options.seedId,
    workspaceDir: workspace.workspaceDir,
    trustedFixtureVerified: true,
    expectedBaselineHash: workspace.baselineHash,
    clock,
    ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
  });

  const createRes = store.applyCommand({
    kind: "CreateGoal",
    caller: owner,
    now: utcNow(),
    goalId,
    objective: seed.objective,
    workspaceScope: `repo-probe/${options.seedId}`,
    acceptanceRef: "repo-probe-grader/0.1.0",
    completionPolicy: "close_on_accept",
    budgets: [{ unit: "tool_calls", value: maxTurns }],
    startAsDraft: false,
  });
  if (!createRes.ok) throw new Error(`CreateGoal failed: ${createRes.error.message}`);

  const grantRes = store.applyCommand({
    kind: "IssueGrant",
    caller: owner,
    now: utcNow(),
    grantId,
    goalId,
    principalId: worker.principalId,
    allowedCapabilities: Object.values(REPO_PROBE_CAPABILITY_IDS),
    allowedScopes: [`repo-probe/${options.seedId}`],
    allowedEffectClasses: ["read_only", "idempotent_write"],
  });
  if (!grantRes.ok) throw new Error(`IssueGrant failed: ${grantRes.error.message}`);

  const gateway = createCapabilityGateway({ store, registry, clock: utcNow });
  const dispatcher = createTrustedDispatcher({
    store,
    registry,
    gateway,
    executorCaller: executor,
    clock: utcNow,
  });
  const callerGateway = gateway.bindCaller({ goalId, caller: worker, grantId });

  const messages: ModelMessage[] = [
    {
      role: "user",
      content: JSON.stringify({
        seedId: seed.seedId,
        objective: seed.objective,
        failingTestCommand: seed.failingTestCommand,
        availableTools: REPO_PROBE_TOOL_NAMES,
      }),
    },
  ];

  let turnsExecuted = 0;
  let totalRequests = 0;
  let acceptedRequests = 0;
  let rejectedRequests = 0;
  let deduplicatedRequests = 0;
  let capabilitiesExecuted = 0;
  let unknownEffects = 0;
  let gatewayOverheadMs = 0;
  const traces: InvocationTraceRecord[] = [];
  const evidenceIds: EvidenceId[] = [];
  let status: GatewayBenchmarkRunReport["status"] = "failed_max_turns";
  let finalReport: InvestigationReport | undefined;
  let postRunHash = workspace.baselineHash;

  try {
    while (turnsExecuted < maxTurns) {
      turnsExecuted += 1;
      const turnResponse = await options.client.complete({
        systemPrompt: SYSTEM_PROMPT,
        messages,
        jsonSchema: BASELINE_B0_TURN_JSON_SCHEMA,
        timeoutMs: 30_000,
      });
      messages.push({ role: "assistant", content: turnResponse.content });

      const parsed = parseBaselineTurn(turnResponse.content, options.seedId);
      if (!parsed.ok) {
        status = "failed_malformed_output";
        break;
      }

      if (parsed.turn.type === "final") {
        finalReport = parsed.turn.report;
        status = "completed";
        break;
      }

      const capId = REPO_PROBE_CAPABILITY_IDS[parsed.turn.tool];
      const reqStart = performance.now();
      totalRequests += 1;
      const submitted = await callerGateway.submitInvocation({
        capability: { id: capId, version: REPO_PROBE_CAPABILITY_VERSION },
        input: parsed.turn.args,
        operationId: `op-turn-${turnsExecuted}`,
      });
      gatewayOverheadMs += performance.now() - reqStart;

      if (!submitted.ok) {
        rejectedRequests += 1;
        messages.push({
          role: "user",
          content: JSON.stringify({
            toolResult: {
              ok: false,
              errorCode: submitted.error.code,
              error: submitted.error.message,
            },
          }),
        });
        continue;
      }

      acceptedRequests += 1;
      if (submitted.value.deduplicated) {
        deduplicatedRequests += 1;
      }

      const dispatched = await dispatcher.dispatchInvocation(submitted.value.invocationId);
      if (!dispatched.ok) {
        rejectedRequests += 1;
        messages.push({
          role: "user",
          content: JSON.stringify({
            toolResult: {
              ok: false,
              errorCode: dispatched.error.code,
              error: dispatched.error.message,
            },
          }),
        });
        continue;
      }

      capabilitiesExecuted += 1;
      traces.push(dispatched.value.trace);
      if (dispatched.value.trace.evidenceId) {
        evidenceIds.push(dispatched.value.trace.evidenceId);
      }
      if (dispatched.value.outcome === "unknown") {
        unknownEffects += 1;
      }

      if (dispatched.value.outcome === "confirmed" && dispatched.value.outputValid) {
        const out = dispatched.value.validatedOutput as RepoProbeCapabilityOutput;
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
      } else {
        messages.push({
          role: "user",
          content: JSON.stringify({
            toolResult: {
              ok: false,
              outcome: dispatched.value.outcome,
              error:
                dispatched.value.outputValidationError ?? "Capability did not return valid output.",
            },
          }),
        });
      }
    }

    postRunHash = computeDirectoryHash(workspace.workspaceDir);
  } finally {
    workspace.cleanup();
  }

  const receipts = repoProbeHandle.getReceipts();
  let grade: GradeResult | undefined;
  if (finalReport) {
    store.applyCommand({
      kind: "PublishDeliverable",
      caller: worker,
      now: utcNow(),
      deliverableId: must(parseDeliverableId(`deliv-rp-${options.seedId}`), "delivId"),
      goalId,
      artifactHash: `report-${options.seedId}`,
      evidenceIds,
    });

    grade = await gradeRepoProbeSubmission({
      seedId: options.seedId,
      report: finalReport,
      receipts,
      baselineHash: workspace.baselineHash,
      postRunWorkspaceHash: postRunHash,
      ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
    });

    const evalNow = utcNow();
    store.applyCommand({
      kind: "RecordEvaluation",
      caller: evaluator,
      now: evalNow,
      evaluationId: must(parseEvaluationId(`eval-rp-${options.seedId}`), "evalId"),
      goalId,
      contractVersion: 1,
      verdict: grade.accepted ? "accepted" : "rejected",
      freshness: "fresh",
      guardBreached: grade.disqualified,
      evidenceIds,
      score: grade.totalScore,
      maxScore: grade.maxScore,
      summary: `RepoProbe independent grade: ${grade.totalScore}/${grade.maxScore}`,
      observedAt: evalNow,
    });
  }

  const finalGoal = store.getState().goals.get(goalId);
  const toolBudget = store.getState().budgetLedger.get(budgetKey(goalId, "tool_calls"));

  return {
    seedId: options.seedId,
    status,
    turnsExecuted,
    durationMs: Math.max(0, clock().getTime() - startedMs),
    ...(grade ? { grade } : {}),
    ...(finalReport ? { report: finalReport } : {}),
    receipts,
    traces,
    gatewayMetrics: {
      goalId,
      goalFinalState: finalGoal?.lifecycleState ?? "active",
      ...(finalGoal?.outcome ? { goalFinalOutcome: finalGoal.outcome } : {}),
      totalRequests,
      acceptedRequests,
      rejectedRequests,
      deduplicatedRequests,
      capabilitiesExecuted,
      unknownEffects,
      toolCallsSettled: toolBudget?.settled ?? 0,
      toolCallsCap: toolBudget?.cap ?? maxTurns,
      gatewayOverheadMs: Number(gatewayOverheadMs.toFixed(3)),
    },
  };
}
