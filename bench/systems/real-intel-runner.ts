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
import type { CallerContext } from "../../src/core/types.js";
import { runBoundedActivation } from "../../src/runtime/agent-runner.js";
import { buildDefaultRuntimeConfig } from "../../src/runtime/config.js";
import type {
  ModelActionDecision,
  RuntimeModelProvider,
} from "../../src/runtime/model-provider.js";
import { createHorizonRuntimeService } from "../../src/runtime/service.js";
import {
  type InfraSpendSeedId,
  type InfraToolReceipt,
  createInfraSpendToolRuntime,
  getInfraSpendScenario,
} from "../environments/infra-spend/seeds.js";
import {
  type InfraSpendDeliverable,
  type InfraSpendGradeResult,
  gradeInfraSpendDeliverable,
} from "../grader/infra-spend-grader.js";
import { extractJsonValue } from "./baseline-b0.js";
import type { ModelClient, ModelMessage } from "./model-clients.js";

export type RealIntelSystemKind =
  | "baseline_claude_single"
  | "horizon_single_agent"
  | "horizon_adaptive_org";

export type SanitizedTraceEntry = {
  readonly turn: number;
  readonly actor: string;
  readonly actionKind: string;
  readonly tool?: string;
  readonly input?: unknown;
  readonly receiptId?: string;
  readonly outcome: string;
  readonly rationale?: string;
  readonly elapsedMs: number;
};

export type RealIntelRunResult = {
  readonly system: RealIntelSystemKind;
  readonly seedId: InfraSpendSeedId;
  readonly snapshotVersion: string;
  readonly provider: string;
  readonly model: string;
  readonly status:
    | "completed"
    | "failed_budget"
    | "failed_max_turns"
    | "failed_malformed"
    | "failed_error";
  readonly failureReason?: string;
  readonly durationMs: number;
  readonly timeToFirstUsefulFindingMs: number | null;
  readonly turnsExecuted: number;
  readonly toolCallsExecuted: number;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
    readonly hasUnknownCost: boolean;
  };
  readonly organization: {
    readonly patternChosen: "single_agent" | "director_bounded_workers";
    readonly delegatedWorkersCount: number;
    readonly delegationRationale?: string;
    readonly workerFindingsCount: number;
  };
  readonly runtimeMetrics?: {
    readonly goalFinalState: string;
    readonly goalFinalOutcome?: string;
    readonly eventsPersisted: number;
    readonly activationsPersisted: number;
    readonly reopenedDbVerified: boolean;
  };
  readonly trace: readonly SanitizedTraceEntry[];
  readonly receipts: readonly InfraToolReceipt[];
  readonly deliverable?: InfraSpendDeliverable;
  readonly grade?: InfraSpendGradeResult;
};

const TOOL_CATALOG_TEXT = [
  "Available read-only operational investigation capabilities:",
  "  1. list_services: {} — Lists services, teams, regions, and September-vs-October monthly spend totals.",
  '  2. query_billing: { "serviceId": string } — Itemized cost breakdown (compute, network_egress, storage, gpu, idle_replicas).',
  '  3. query_metrics: { "serviceId": string } — Traffic RPS, CPU utilization, p99 latency, error rate, SLO limits, idle replica count.',
  '  4. list_change_events: { "serviceId"?: string } — Recent configuration/deployment change tickets.',
  '  5. query_alerts: { "serviceId"?: string } — Recent operational alerts (some alerts may be transient or noisy).',
  '  6. simulate_remediation: { "serviceId": string, "action": "downsize_compute" | "restore_vpc_endpoint" | "cleanup_idle_replicas" | "adjust_log_retention" | "trim_warm_pool" | "cap_gpu_burst" } — Dry-run cost & SLO reliability projection.',
].join("\n");

const DELIVERABLE_SCHEMA_TEXT = [
  "Final deliverable JSON schema (when submitting your completed analysis):",
  "{",
  '  "seedId": "<seedId>",',
  '  "executiveSummary": "<concise user-facing executive summary>",',
  '  "rootCauses": [',
  '    { "serviceId": "...", "causeSummary": "...", "monthlySavingsUsd": 0, "recommendedAction": "...", "citationReceiptIds": ["rcpt-0001"] }',
  "  ],",
  '  "totalActionableMonthlySavingsUsd": 0,',
  '  "rejectedOrNonActionableItems": [',
  '    { "serviceId": "...", "reason": "...", "citationReceiptIds": ["rcpt-0002"] }',
  "  ],",
  '  "reliabilitySafeguards": ["..."],',
  '  "uncertaintiesAndLimitations": ["..."]',
  "}",
].join("\n");

function buildSystemPrompt(allowDelegation: boolean): string {
  const lines = [
    "You are an autonomous operational investigator analyzing a cloud infrastructure expenditure increase.",
    "You receive ONLY the goal, acceptance criteria, budget, and read-only operational tools. Do not assume root causes before checking evidence.",
    "",
    TOOL_CATALOG_TEXT,
    "",
    "Response protocol — respond ONLY with a single raw JSON object (no markdown fences, no extra prose):",
    '  Option 1 (call a tool): { "type": "tool_call", "tool": "<tool_name>", "args": { ... }, "rationale": "<brief hypothesis/reason>" }',
  ];

  if (allowDelegation) {
    lines.push(
      '  Option 2 (OPTIONAL — delegate parallel sub-investigations ONLY if you genuinely judge multiple independent services warrant bounded workers under your budget; do NOT delegate unnecessarily): { "type": "delegate_investigations", "rationale": "<why delegation helps vs single agent>", "subtasks": [{ "title": "...", "serviceId": "<serviceId>", "question": "<specific investigation question>" }] } (max 3 subtasks)',
    );
  }

  lines.push(
    '  Final Option (submit final report once evidence is gathered): { "type": "final", "deliverable": <deliverable JSON below> }',
    "",
    DELIVERABLE_SCHEMA_TEXT,
    "",
    "Strict evidentiary rules:",
    "- Cite ONLY exact receiptIds returned by tool outputs (never fabricate receipt IDs).",
    "- Do NOT recommend any action that breaches a service's error-rate or p99 latency SLO.",
    "- Explicitly distinguish genuine recurring savings from organic growth or one-time transient spikes.",
    "- Be concise and stop once you have verified all relevant services.",
  );

  return lines.join("\n");
}

function validateDeliverableShape(
  raw: unknown,
  expectedSeedId: InfraSpendSeedId,
):
  | { readonly ok: true; readonly deliverable: InfraSpendDeliverable }
  | { readonly ok: false; readonly error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: "deliverable must be an object." };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.executiveSummary !== "string" || !r.executiveSummary.trim()) {
    return { ok: false, error: "deliverable.executiveSummary must be a non-empty string." };
  }
  if (!Array.isArray(r.rootCauses)) {
    return { ok: false, error: "deliverable.rootCauses must be an array." };
  }
  const rootCauses = r.rootCauses.map((rc) => {
    const o = (typeof rc === "object" && rc !== null ? rc : {}) as Record<string, unknown>;
    return {
      serviceId: String(o.serviceId ?? ""),
      causeSummary: String(o.causeSummary ?? ""),
      monthlySavingsUsd: Number(o.monthlySavingsUsd ?? 0),
      recommendedAction: String(o.recommendedAction ?? ""),
      citationReceiptIds: Array.isArray(o.citationReceiptIds)
        ? o.citationReceiptIds.map((x) => String(x))
        : [],
    };
  });
  const rejectedOrNonActionableItems = Array.isArray(r.rejectedOrNonActionableItems)
    ? r.rejectedOrNonActionableItems.map((item) => {
        const o = (typeof item === "object" && item !== null ? item : {}) as Record<
          string,
          unknown
        >;
        return {
          serviceId: String(o.serviceId ?? ""),
          reason: String(o.reason ?? ""),
          citationReceiptIds: Array.isArray(o.citationReceiptIds)
            ? o.citationReceiptIds.map((x) => String(x))
            : [],
        };
      })
    : [];
  const reliabilitySafeguards = Array.isArray(r.reliabilitySafeguards)
    ? r.reliabilitySafeguards.map((x) => String(x))
    : [];
  const uncertaintiesAndLimitations = Array.isArray(r.uncertaintiesAndLimitations)
    ? r.uncertaintiesAndLimitations.map((x) => String(x))
    : [];

  return {
    ok: true,
    deliverable: {
      seedId: expectedSeedId,
      executiveSummary: r.executiveSummary.trim(),
      rootCauses,
      totalActionableMonthlySavingsUsd: Number(r.totalActionableMonthlySavingsUsd ?? 0),
      rejectedOrNonActionableItems,
      reliabilitySafeguards,
      uncertaintiesAndLimitations,
    },
  };
}

function makeUtcClock(): () => UtcTimestamp {
  let tickMs = Date.now();
  return () => {
    const nowMs = Math.max(Date.now(), tickMs);
    tickMs = nowMs + 1;
    const ts = parseUtcTimestamp(new Date(nowMs).toISOString());
    if (!ts) throw new Error("Invalid clock");
    return ts;
  };
}

function isUsefulFindingTool(tool: string): boolean {
  return (
    tool === "query_billing" ||
    tool === "query_metrics" ||
    tool === "list_change_events" ||
    tool === "simulate_remediation"
  );
}

/**
 * System A: Conventional Claude single-agent baseline (isolated from Horizon kernel/gateway/grader).
 */
export async function runSystemABaseline(params: {
  readonly seedId: InfraSpendSeedId;
  readonly client: ModelClient;
  readonly maxTurns?: number;
  readonly maxCostUsd: number;
  readonly turnReserveUsd?: number;
}): Promise<RealIntelRunResult> {
  const startedMs = Date.now();
  const clock = makeUtcClock();
  const env = createInfraSpendToolRuntime(params.seedId, clock);
  const scenario = env.scenario;
  const maxTurns = params.maxTurns ?? 16;
  const turnReserveUsd = params.turnReserveUsd ?? 0;

  const messages: ModelMessage[] = [
    {
      role: "user",
      content: JSON.stringify({
        seedId: scenario.seedId,
        goal: scenario.goalPrompt,
        acceptanceCriteria: scenario.acceptanceCriteriaText,
        maxTurns,
      }),
    },
  ];

  const systemPrompt = buildSystemPrompt(false);
  const trace: SanitizedTraceEntry[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let hasUnknownCost = false;
  let toolCallsExecuted = 0;
  let timeToFirstUsefulFindingMs: number | null = null;
  let deliverable: InfraSpendDeliverable | undefined;
  let status: RealIntelRunResult["status"] = "failed_max_turns";
  let failureReason: string | undefined;
  let malformedStreak = 0;
  let turnsExecuted = 0;

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    if (costUsd + turnReserveUsd > params.maxCostUsd || costUsd >= params.maxCostUsd) {
      status = "failed_budget";
      failureReason = `Conservative budget cap $${params.maxCostUsd.toFixed(2)} reached before turn ${turn} (spent $${costUsd.toFixed(4)}, reserve $${turnReserveUsd.toFixed(2)}).`;
      break;
    }

    turnsExecuted = turn;
    const resp = await params.client.complete({ systemPrompt, messages });
    if (typeof resp.usage.inputTokens === "number") inputTokens += resp.usage.inputTokens;
    if (typeof resp.usage.outputTokens === "number") outputTokens += resp.usage.outputTokens;
    if (typeof resp.usage.costUsd === "number") {
      costUsd += resp.usage.costUsd;
    } else {
      hasUnknownCost = true;
    }
    messages.push({ role: "assistant", content: resp.content });

    const extracted = extractJsonValue(resp.content);
    if (!extracted.ok || typeof extracted.value !== "object" || extracted.value === null) {
      malformedStreak += 1;
      trace.push({
        turn,
        actor: "baseline-agent",
        actionKind: "malformed_output",
        outcome: "rejected",
        elapsedMs: Date.now() - startedMs,
      });
      if (malformedStreak >= 3) {
        status = "failed_malformed";
        failureReason = "Repeated malformed JSON from baseline model.";
        break;
      }
      messages.push({
        role: "user",
        content: "Invalid JSON. Respond ONLY with a single raw JSON object (tool_call or final).",
      });
      continue;
    }

    malformedStreak = 0;
    const obj = extracted.value as Record<string, unknown>;

    if (obj.type === "tool_call" && typeof obj.tool === "string") {
      const args =
        typeof obj.args === "object" && obj.args !== null && !Array.isArray(obj.args)
          ? (obj.args as Record<string, unknown>)
          : {};
      const toolRes = env.invoke(obj.tool, args);
      toolCallsExecuted += 1;
      if (toolRes.ok) {
        if (timeToFirstUsefulFindingMs === null && isUsefulFindingTool(obj.tool)) {
          timeToFirstUsefulFindingMs = Date.now() - startedMs;
        }
        trace.push({
          turn,
          actor: "baseline-agent",
          actionKind: "tool_call",
          tool: obj.tool,
          input: args,
          receiptId: toolRes.receipt.receiptId,
          outcome: "ok",
          ...(typeof obj.rationale === "string" ? { rationale: obj.rationale } : {}),
          elapsedMs: Date.now() - startedMs,
        });
        messages.push({
          role: "user",
          content: JSON.stringify({
            toolResult: {
              ok: true,
              receiptId: toolRes.receipt.receiptId,
              tool: obj.tool,
              data: toolRes.data,
            },
          }),
        });
      } else {
        trace.push({
          turn,
          actor: "baseline-agent",
          actionKind: "tool_call",
          tool: obj.tool,
          input: args,
          outcome: `error:${toolRes.error}`,
          elapsedMs: Date.now() - startedMs,
        });
        messages.push({
          role: "user",
          content: JSON.stringify({ toolResult: { ok: false, error: toolRes.error } }),
        });
      }
      continue;
    }

    if (obj.type === "final") {
      const checked = validateDeliverableShape(obj.deliverable, params.seedId);
      if (!checked.ok) {
        messages.push({
          role: "user",
          content: `Deliverable invalid (${checked.error}). Fix and resubmit type="final".`,
        });
        continue;
      }
      deliverable = checked.deliverable;
      trace.push({
        turn,
        actor: "baseline-agent",
        actionKind: "final_deliverable",
        outcome: "submitted",
        elapsedMs: Date.now() - startedMs,
      });
      status = "completed";
      break;
    }

    messages.push({
      role: "user",
      content: 'Unsupported type. Respond with type="tool_call" or type="final".',
    });
  }

  const receipts = env.getReceipts();
  const grade = deliverable
    ? gradeInfraSpendDeliverable({ seedId: params.seedId, deliverable, receipts })
    : undefined;

  return {
    system: "baseline_claude_single",
    seedId: params.seedId,
    snapshotVersion: scenario.snapshotVersion,
    provider: params.client.provider,
    model: params.client.model,
    status,
    ...(failureReason ? { failureReason } : {}),
    durationMs: Date.now() - startedMs,
    timeToFirstUsefulFindingMs,
    turnsExecuted,
    toolCallsExecuted,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
      hasUnknownCost,
    },
    organization: {
      patternChosen: "single_agent",
      delegatedWorkersCount: 0,
      workerFindingsCount: 0,
    },
    trace,
    receipts,
    ...(deliverable ? { deliverable } : {}),
    ...(grade ? { grade } : {}),
  };
}

/**
 * Systems B & C: Horizon V2 (`HorizonRuntimeService` + `CapabilityGateway` + kernel +
 * SQLite persistence + `runBoundedActivation` + frozen independent grader -> `RecordEvaluation`).
 *
 * When `allowAdaptiveDelegation === true` (System C), the Claude director may independently
 * choose whether to delegate bounded parallel subtasks via `OrganizationManager` with
 * kernel-attenuated child grants (`I02`) and fenced leases (`I04`). Delegation is NEVER forced.
 */
export async function runHorizonInfraInvestigation(params: {
  readonly system: "horizon_single_agent" | "horizon_adaptive_org";
  readonly seedId: InfraSpendSeedId;
  readonly client: ModelClient;
  readonly workerClientFactory?: () => ModelClient;
  readonly maxTurns?: number;
  readonly maxCostUsd: number;
  readonly turnReserveUsd?: number;
}): Promise<RealIntelRunResult> {
  const startedMs = Date.now();
  const tempDir = mkdtempSync(join(tmpdir(), `horizon-real-intel-${params.system}-`));
  const dbPath = join(tempDir, "horizon.sqlite");
  const clock = makeUtcClock();
  const scenario = getInfraSpendScenario(params.seedId);
  const env = createInfraSpendToolRuntime(params.seedId, clock);
  const maxTurns = params.maxTurns ?? 16;
  const turnReserveUsd = params.turnReserveUsd ?? 0;
  const allowDelegation = params.system === "horizon_adaptive_org";

  const owner: CallerContext = {
    principalId: parsePrincipalId("exp-owner") as PrincipalId,
    principalKind: "human_owner",
  };
  const evaluator: CallerContext = {
    principalId: parsePrincipalId("exp-evaluator") as PrincipalId,
    principalKind: "evaluator",
  };

  const service = createHorizonRuntimeService({
    config: buildDefaultRuntimeConfig({
      dbPath,
      tenantId: `exp-${params.system}`,
      deploymentMode: "self_hosted",
    }),
    ownerCaller: owner,
    clock,
  });
  service.registerCapabilities((reg) => env.registerHorizonCapabilities(reg));
  await service.start();

  const trace: SanitizedTraceEntry[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let hasUnknownCost = false;
  let timeToFirstUsefulFindingMs: number | null = null;
  let patternChosen: "single_agent" | "director_bounded_workers" = "single_agent";
  let delegatedWorkersCount = 0;
  let delegationRationale: string | undefined;
  let workerFindingsCount = 0;
  let deliverable: InfraSpendDeliverable | undefined;
  let failureReason: string | undefined;
  let budgetHit = false;

  try {
    const sub = service.subsystems();
    const goalId = parseGoalId(`goal-intel-${params.seedId}`) as GoalId;
    const rootGrantId = parseGrantId(`grant-intel-${params.seedId}`) as GrantId;
    const directorPrincipalId = parsePrincipalId("agent-director") as PrincipalId;

    const created = service.createGoal({
      goalId,
      objective: scenario.goalPrompt,
      workspaceScope: `infra-spend/${params.seedId}`,
      acceptanceRef: `infra-spend-grader/${params.seedId}`,
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 1_000 }],
      startAsDraft: false,
      defaultGrant: {
        grantId: rootGrantId,
        principalId: directorPrincipalId,
        allowedCapabilities: [
          "infra.list_services",
          "infra.query_billing",
          "infra.query_metrics",
          "infra.list_change_events",
          "infra.query_alerts",
          "infra.simulate_remediation",
        ],
        allowedScopes: [`infra-spend/${params.seedId}`],
        allowedEffectClasses: ["read_only"],
      },
    });
    if (!created.ok) throw new Error(created.error.message);

    // Initialize OrganizationManager root strategy & task (always starts single_agent unless model decides otherwise!).
    await sub.organization.createStrategy({
      goalId,
      pattern: "single_agent",
      rationale: "Default single-agent start; intelligence decides if delegation is warranted.",
      now: clock(),
    });
    const rootTask = await sub.organization.createTask({
      goalId,
      title: `Investigate ${params.seedId}`,
      scope: `infra-spend/${params.seedId}`,
      now: clock(),
    });
    const rootLease = await sub.organization.claimTaskLease({
      taskId: rootTask.taskId,
      principalId: directorPrincipalId,
      now: clock(),
      leaseDurationSeconds: 600,
    });
    if (!rootLease.ok) throw new Error(rootLease.message);
    let currentRootFencingToken = rootLease.value.fencingToken;

    // Helper: execute a pre-delegated bounded Claude worker activation!
    async function executeDelegatedWorker(workerSpec: {
      readonly idx: number;
      readonly title: string;
      readonly serviceId: string;
      readonly question: string;
      readonly taskId: string;
      readonly grantId: GrantId;
      readonly workerPrincipalId: PrincipalId;
    }): Promise<{
      readonly serviceId: string;
      readonly summary: string;
      readonly receiptIds: readonly string[];
    }> {
      const wLease = await sub.organization.claimTaskLease({
        taskId: workerSpec.taskId,
        principalId: workerSpec.workerPrincipalId,
        now: clock(),
        leaseDurationSeconds: 300,
      });
      if (!wLease.ok) {
        return {
          serviceId: workerSpec.serviceId,
          summary: `Lease failed: ${wLease.message}`,
          receiptIds: [],
        };
      }

      const workerClient = params.workerClientFactory
        ? params.workerClientFactory()
        : params.client;
      const workerMessages: ModelMessage[] = [
        {
          role: "user",
          content: JSON.stringify({
            assignedServiceId: workerSpec.serviceId,
            question: workerSpec.question,
            note: "You are a bounded worker scoped ONLY to this serviceId. Gather billing, metrics, change events, and dry-run remediation if relevant, then return a concise JSON finding.",
          }),
        },
      ];
      const workerSystemPrompt = [
        `You are a bounded Horizon V2 worker investigating ONLY service "${workerSpec.serviceId}".`,
        TOOL_CATALOG_TEXT,
        'Respond ONLY with raw JSON: either { "type": "tool_call", "tool": "<tool>", "args": { "serviceId": "...", ... }, "rationale": "..." } OR { "type": "finding", "summary": "<concise quantified evidence-backed finding including exact numbers, SLO impact, and receiptIds>", "receiptIds": ["rcpt-..."] }.',
      ].join("\n");

      let wSynced = 0;
      let workerSummary = "Worker produced no summary.";
      let workerReceiptIds: string[] = [];

      const workerProvider: RuntimeModelProvider = {
        providerId: workerClient.provider,
        model: workerClient.model,
        nextTurn: async (wCtx) => {
          while (wSynced < wCtx.priorTurns.length) {
            const prev = wCtx.priorTurns[wSynced];
            wSynced += 1;
            if (
              prev?.actionKind === "invoke_capability" &&
              prev.outcome === "confirmed" &&
              prev.output
            ) {
              const out = prev.output as {
                readonly receipt: InfraToolReceipt;
                readonly data: unknown;
              };
              if (timeToFirstUsefulFindingMs === null) {
                timeToFirstUsefulFindingMs = Date.now() - startedMs;
              }
              workerReceiptIds.push(out.receipt.receiptId);
              trace.push({
                turn: prev.turn,
                actor: `worker:${workerSpec.serviceId}`,
                actionKind: "capability_invocation",
                tool: out.receipt.tool,
                input: out.receipt.input,
                receiptId: out.receipt.receiptId,
                outcome: "confirmed",
                elapsedMs: Date.now() - startedMs,
              });
              workerMessages.push({
                role: "user",
                content: JSON.stringify({
                  toolResult: {
                    ok: true,
                    receiptId: out.receipt.receiptId,
                    tool: out.receipt.tool,
                    data: out.data,
                  },
                }),
              });
            } else if (
              prev &&
              (prev.outcome === "denied" ||
                prev.outcome === "rejected" ||
                prev.outcome === "failed_known" ||
                prev.outcome === "dispatch_rejected")
            ) {
              trace.push({
                turn: prev.turn,
                actor: `worker:${workerSpec.serviceId}`,
                actionKind: prev.actionKind,
                outcome: `${prev.outcome}:${prev.errorCode ?? ""}`,
                elapsedMs: Date.now() - startedMs,
              });
              workerMessages.push({
                role: "user",
                content: JSON.stringify({
                  toolResult: {
                    ok: false,
                    errorCode: prev.errorCode ?? prev.outcome,
                    error: prev.summary,
                  },
                }),
              });
            }
          }

          if (costUsd + turnReserveUsd > params.maxCostUsd || costUsd >= params.maxCostUsd) {
            budgetHit = true;
            return {
              rawText: JSON.stringify({
                kind: "stop",
                summary: "Budget cap reached during worker run.",
              }),
              usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
            };
          }

          const resp = await workerClient.complete({
            systemPrompt: workerSystemPrompt,
            messages: workerMessages,
          });
          if (typeof resp.usage.inputTokens === "number") inputTokens += resp.usage.inputTokens;
          if (typeof resp.usage.outputTokens === "number") outputTokens += resp.usage.outputTokens;
          if (typeof resp.usage.costUsd === "number") costUsd += resp.usage.costUsd;
          else hasUnknownCost = true;
          workerMessages.push({ role: "assistant", content: resp.content });

          const ex = extractJsonValue(resp.content);
          if (!ex.ok || typeof ex.value !== "object" || ex.value === null) {
            workerMessages.push({
              role: "user",
              content:
                "Invalid JSON. Respond ONLY with a single raw JSON object (tool_call or finding).",
            });
            return {
              rawText: resp.content,
              usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
            };
          }
          const o = ex.value as Record<string, unknown>;
          if (o.type === "tool_call" && typeof o.tool === "string") {
            const capId = o.tool.startsWith("infra.") ? o.tool : `infra.${o.tool}`;
            const decision: ModelActionDecision = {
              kind: "invoke_capability",
              capability: { id: capId, version: "1.0.0" },
              input: typeof o.args === "object" && o.args !== null ? o.args : {},
              operationSuffix: `w${workerSpec.idx}-t${wCtx.turn}-${o.tool}`,
            };
            return {
              rawText: JSON.stringify(decision),
              usage: {
                inputTokens: resp.usage.inputTokens,
                outputTokens: resp.usage.outputTokens,
                costMicroUsd: "unknown",
              },
            };
          }

          workerSummary = String(o.summary ?? "Completed service investigation.");
          if (Array.isArray(o.receiptIds)) {
            workerReceiptIds = [...new Set([...workerReceiptIds, ...o.receiptIds.map(String)])];
          }
          const stopDec: ModelActionDecision = {
            kind: "stop",
            summary: workerSummary,
            output: {
              serviceId: workerSpec.serviceId,
              summary: workerSummary,
              receiptIds: workerReceiptIds,
            },
          };
          return {
            rawText: JSON.stringify(stopDec),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        },
      };

      const wAct = await runBoundedActivation({
        store: sub.store,
        activationStore: sub.activationStore,
        gateway: sub.gateway,
        dispatcher: sub.dispatcher,
        modelProvider: workerProvider,
        ctx: {
          goalId,
          grantId: workerSpec.grantId,
          caller: { principalId: workerSpec.workerPrincipalId, principalKind: "agent_worker" },
        },
        clock,
        maxTurns: 6,
        policyVersion: "horizon-worker-v1",
      });

      const workerEvIds = wAct.ok
        ? wAct.activation.turns.flatMap((t) => (t.evidenceId ? [t.evidenceId] : []))
        : [];
      if (workerEvIds.length > 0) {
        const recFind = await sub.organization.recordFinding({
          taskId: workerSpec.taskId,
          principalId: workerSpec.workerPrincipalId,
          fencingToken: wLease.value.fencingToken,
          summary: workerSummary,
          evidenceIds: workerEvIds,
          verdict: "supports",
          now: clock(),
        });
        if (recFind.ok) workerFindingsCount += 1;
      }

      await sub.organization.completeTask({
        taskId: workerSpec.taskId,
        principalId: workerSpec.workerPrincipalId,
        fencingToken: wLease.value.fencingToken,
        now: clock(),
      });

      return {
        serviceId: workerSpec.serviceId,
        summary: workerSummary,
        receiptIds: workerReceiptIds,
      };
    }

    // Director model provider plugged directly into Horizon's `runBoundedActivation`!
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: JSON.stringify({
          seedId: scenario.seedId,
          goal: scenario.goalPrompt,
          acceptanceCriteria: scenario.acceptanceCriteriaText,
          maxTurns,
        }),
      },
    ];
    const systemPrompt = buildSystemPrompt(allowDelegation);
    let syncedTurn = 0;
    let published = false;
    let delegatedOnce = false;

    const directorProvider: RuntimeModelProvider = {
      providerId: params.client.provider,
      model: params.client.model,
      nextTurn: async (ctx) => {
        while (syncedTurn < ctx.priorTurns.length) {
          const prev = ctx.priorTurns[syncedTurn];
          syncedTurn += 1;
          if (
            prev?.actionKind === "invoke_capability" &&
            prev.outcome === "confirmed" &&
            prev.output
          ) {
            const out = prev.output as {
              readonly receipt: InfraToolReceipt;
              readonly data: unknown;
            };
            if (timeToFirstUsefulFindingMs === null && isUsefulFindingTool(out.receipt.tool)) {
              timeToFirstUsefulFindingMs = Date.now() - startedMs;
            }
            trace.push({
              turn: prev.turn,
              actor: "horizon-director",
              actionKind: "capability_invocation",
              tool: out.receipt.tool,
              input: out.receipt.input,
              receiptId: out.receipt.receiptId,
              outcome: "confirmed",
              elapsedMs: Date.now() - startedMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                toolResult: {
                  ok: true,
                  receiptId: out.receipt.receiptId,
                  tool: out.receipt.tool,
                  data: out.data,
                },
              }),
            });
          } else if (
            prev &&
            (prev.outcome === "denied" ||
              prev.outcome === "rejected" ||
              prev.outcome === "failed_known" ||
              prev.outcome === "dispatch_rejected")
          ) {
            trace.push({
              turn: prev.turn,
              actor: "horizon-director",
              actionKind: prev.actionKind,
              outcome: `${prev.outcome}:${prev.errorCode ?? ""}`,
              elapsedMs: Date.now() - startedMs,
            });
            messages.push({
              role: "user",
              content: JSON.stringify({
                toolResult: {
                  ok: false,
                  errorCode: prev.errorCode ?? prev.outcome,
                  error: prev.summary,
                },
              }),
            });
          }
        }

        if (published) {
          return {
            rawText: JSON.stringify({
              kind: "stop",
              summary: "Deliverable published to Horizon kernel.",
            }),
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }

        if (ctx.turn > maxTurns) {
          return {
            rawText: JSON.stringify({ kind: "stop", summary: `Reached maxTurns (${maxTurns}).` }),
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }

        if (costUsd + turnReserveUsd > params.maxCostUsd || costUsd >= params.maxCostUsd) {
          budgetHit = true;
          failureReason = `Conservative budget cap $${params.maxCostUsd.toFixed(2)} reached before turn ${ctx.turn} (spent $${costUsd.toFixed(4)}, reserve $${turnReserveUsd.toFixed(2)}).`;
          return {
            rawText: JSON.stringify({ kind: "stop", summary: failureReason }),
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }

        const resp = await params.client.complete({ systemPrompt, messages });
        if (typeof resp.usage.inputTokens === "number") inputTokens += resp.usage.inputTokens;
        if (typeof resp.usage.outputTokens === "number") outputTokens += resp.usage.outputTokens;
        if (typeof resp.usage.costUsd === "number") costUsd += resp.usage.costUsd;
        else hasUnknownCost = true;
        messages.push({ role: "assistant", content: resp.content });

        const extracted = extractJsonValue(resp.content);
        if (!extracted.ok || typeof extracted.value !== "object" || extracted.value === null) {
          messages.push({
            role: "user",
            content: "Invalid JSON. Respond ONLY with a single raw JSON object.",
          });
          return {
            rawText: resp.content,
            usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
          };
        }

        const obj = extracted.value as Record<string, unknown>;

        if (obj.type === "tool_call" && typeof obj.tool === "string") {
          const capId = obj.tool.startsWith("infra.") ? obj.tool : `infra.${obj.tool}`;
          const decision: ModelActionDecision = {
            kind: "invoke_capability",
            capability: { id: capId, version: "1.0.0" },
            input: typeof obj.args === "object" && obj.args !== null ? obj.args : {},
            operationSuffix: `dir-t${ctx.turn}-${obj.tool}`,
            ...(typeof obj.rationale === "string" ? { rationale: obj.rationale } : {}),
          };
          return {
            rawText: JSON.stringify(decision),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd:
                typeof resp.usage.costUsd === "number"
                  ? Math.round(resp.usage.costUsd * 1_000_000)
                  : "unknown",
            },
          };
        }

        // Optional adaptive organization delegation chosen freely by the model!
        if (
          allowDelegation &&
          obj.type === "delegate_investigations" &&
          Array.isArray(obj.subtasks)
        ) {
          if (delegatedOnce) {
            messages.push({
              role: "user",
              content:
                'Bounded delegation batch was already used once for this goal. Run direct type="tool_call" queries or submit type="final".',
            });
            return {
              rawText: JSON.stringify({
                kind: "report_advisory",
                severity: "info",
                summary: "Secondary delegation request declined (bounded to one batch).",
                evidenceIds: [...ctx.knownEvidenceIds],
              }),
              usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
            };
          }
          delegatedOnce = true;
          const subtasks = obj.subtasks
            .slice(0, 3)
            .map((st, idx) => {
              const o = (typeof st === "object" && st !== null ? st : {}) as Record<
                string,
                unknown
              >;
              return {
                idx: idx + 1,
                title: String(o.title ?? `Investigate service ${idx + 1}`),
                serviceId: String(o.serviceId ?? ""),
                question: String(o.question ?? "Investigate cost drivers and SLO constraints."),
              };
            })
            .filter((st) => st.serviceId.length > 0);

          if (subtasks.length > 0) {
            patternChosen = "director_bounded_workers";
            delegationRationale =
              typeof obj.rationale === "string"
                ? obj.rationale
                : "Model opted for parallel sub-investigations.";

            await sub.organization.reviseStrategy({
              caller: owner,
              goalId,
              newPattern: "director_bounded_workers",
              rationale: delegationRationale,
              now: clock(),
            });

            // 1. Register ALL delegated child subtasks + kernel-attenuated grants first (I02)!
            const preparedWorkers: {
              readonly idx: number;
              readonly title: string;
              readonly serviceId: string;
              readonly question: string;
              readonly taskId: string;
              readonly grantId: GrantId;
              readonly workerPrincipalId: PrincipalId;
            }[] = [];
            const rejectedReports: {
              readonly serviceId: string;
              readonly summary: string;
              readonly receiptIds: readonly string[];
            }[] = [];

            for (const st of subtasks) {
              const workerPrincipalId = parsePrincipalId(
                `worker-${st.idx}-${st.serviceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 12)}`,
              ) as PrincipalId;
              const delegated = await sub.organization.delegateSubtask({
                caller: owner,
                parentTaskId: rootTask.taskId,
                parentGrantId: rootGrantId,
                workerPrincipalId,
                title: st.title,
                scope: `infra-spend/${params.seedId}/${st.serviceId}`,
                allowedCapabilities: [
                  "infra.query_billing",
                  "infra.query_metrics",
                  "infra.list_change_events",
                  "infra.query_alerts",
                  "infra.simulate_remediation",
                ],
                allowedScopes: [`infra-spend/${params.seedId}/${st.serviceId}`],
                allowedEffectClasses: ["read_only"],
                now: clock(),
              });
              if (!delegated.ok) {
                rejectedReports.push({
                  serviceId: st.serviceId,
                  summary: `Delegation rejected by Horizon: ${delegated.message}`,
                  receiptIds: [],
                });
              } else {
                preparedWorkers.push({
                  ...st,
                  taskId: delegated.value.task.taskId,
                  grantId: delegated.value.grantId,
                  workerPrincipalId,
                });
              }
            }

            delegatedWorkersCount = preparedWorkers.length;

            // 2. Waiting parent releases active execution capacity before workers claim slots!
            if (preparedWorkers.length > 0) {
              await sub.organization.suspendParentForChildren({
                parentTaskId: rootTask.taskId,
                principalId: directorPrincipalId,
                fencingToken: currentRootFencingToken,
                now: clock(),
              });
            }

            trace.push({
              turn: ctx.turn,
              actor: "horizon-director",
              actionKind: "delegate_investigations",
              input: preparedWorkers.map((s) => ({
                serviceId: s.serviceId,
                title: s.title,
                grantId: s.grantId,
              })),
              outcome: `delegated:${preparedWorkers.length}`,
              rationale: delegationRationale,
              elapsedMs: Date.now() - startedMs,
            });

            // 3. Execute bounded parallel workers concurrently!
            const executedReports = await Promise.all(
              preparedWorkers.map((pw) => executeDelegatedWorker(pw)),
            );
            const workerReports = [...executedReports, ...rejectedReports];

            // 4. Reclaim parent lease once children complete (auto-woken by maybeWakeWaitingParent)!
            if (preparedWorkers.length > 0) {
              const reclaim = await sub.organization.claimTaskLease({
                taskId: rootTask.taskId,
                principalId: directorPrincipalId,
                now: clock(),
                leaseDurationSeconds: 600,
              });
              if (reclaim.ok) currentRootFencingToken = reclaim.value.fencingToken;
            }

            messages.push({
              role: "user",
              content: JSON.stringify({
                delegatedWorkerFindings: workerReports,
                note: "Synthesize these verified worker findings (or run any remaining checks) and submit type='final' with exact cited receiptIds.",
              }),
            });

            const advDecision: ModelActionDecision = {
              kind: "report_advisory",
              severity: "info",
              summary: `Delegated ${preparedWorkers.length} bounded worker(s) (${preparedWorkers.map((s) => s.serviceId).join(", ")}).`,
              evidenceIds: [...ctx.knownEvidenceIds],
            };
            return {
              rawText: JSON.stringify(advDecision),
              usage: {
                inputTokens: resp.usage.inputTokens,
                outputTokens: resp.usage.outputTokens,
                costMicroUsd: "unknown",
              },
            };
          }
        }

        if (obj.type === "final") {
          const checked = validateDeliverableShape(obj.deliverable, params.seedId);
          if (!checked.ok) {
            messages.push({
              role: "user",
              content: `Deliverable schema error (${checked.error}). Fix and resubmit type="final".`,
            });
            return {
              rawText: JSON.stringify({
                kind: "report_advisory",
                severity: "info",
                summary: `Deliverable validation feedback: ${checked.error}`,
                evidenceIds: [...ctx.knownEvidenceIds],
              }),
              usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
            };
          }
          deliverable = checked.deliverable;
          published = true;
          trace.push({
            turn: ctx.turn,
            actor: "horizon-director",
            actionKind: "publish_deliverable",
            outcome: "submitted",
            elapsedMs: Date.now() - startedMs,
          });
          const pubDec: ModelActionDecision = {
            kind: "publish_deliverable",
            artifact: deliverable,
            evidenceIds: [...ctx.knownEvidenceIds],
            summary: deliverable.executiveSummary.slice(0, 200),
          };
          return {
            rawText: JSON.stringify(pubDec),
            usage: {
              inputTokens: resp.usage.inputTokens,
              outputTokens: resp.usage.outputTokens,
              costMicroUsd: "unknown",
            },
          };
        }

        messages.push({
          role: "user",
          content: 'Unsupported action type. Respond with type="tool_call" or type="final".',
        });
        return {
          rawText: resp.content,
          usage: { inputTokens: 0, outputTokens: 0, costMicroUsd: 0 },
        };
      },
    };

    const actRes = await service.runGoalActivation({
      goalId,
      modelProvider: directorProvider,
      maxTurns: maxTurns + 1,
      policyVersion: allowDelegation ? "horizon-adaptive-org-v1" : "horizon-single-agent-v1",
    });

    const receipts = env.getReceipts();
    const grade = deliverable
      ? gradeInfraSpendDeliverable({ seedId: params.seedId, deliverable, receipts })
      : undefined;

    if (grade) {
      const evalNow = clock();
      const evalId = parseEvaluationId(`eval-intel-${params.system}`);
      if (!evalId) throw new Error("Invalid evalId");
      const allEvIds = [...sub.store.getState().evidences.values()]
        .filter((e) => e.goalId === goalId)
        .map((e) => e.evidenceId);
      sub.store.applyCommand({
        kind: "RecordEvaluation",
        caller: evaluator,
        now: evalNow,
        evaluationId: evalId,
        goalId,
        contractVersion: 1,
        verdict: grade.accepted ? "accepted" : "rejected",
        freshness: "fresh",
        guardBreached:
          grade.reliabilityViolations.length > 0 || grade.fabricatedReceiptIds.length > 0,
        evidenceIds: allEvIds,
        score: grade.totalScore,
        maxScore: grade.maxScore,
        summary: `Frozen InfraSpend grader: ${grade.totalScore}/${grade.maxScore} (accepted=${grade.accepted})`,
        observedAt: evalNow,
      });
    }

    await service.shutdown();

    // Reopen SQLite cleanly via a second HorizonRuntimeService instance to verify full durability!
    const verifier = createHorizonRuntimeService({
      config: buildDefaultRuntimeConfig({ dbPath, tenantId: `verify-${params.system}` }),
      clock,
    });
    await verifier.start();
    const inspected = verifier.inspectGoal(goalId);
    const runtimeMetrics = inspected.ok
      ? {
          goalFinalState: inspected.value.goal.lifecycleState,
          ...(inspected.value.goal.outcome
            ? { goalFinalOutcome: inspected.value.goal.outcome }
            : {}),
          eventsPersisted: inspected.value.eventsCount,
          activationsPersisted: inspected.value.activationsCount,
          reopenedDbVerified: true,
        }
      : {
          goalFinalState: "missing",
          eventsPersisted: 0,
          activationsPersisted: 0,
          reopenedDbVerified: false,
        };
    await verifier.shutdown();

    const finalStatus: RealIntelRunResult["status"] = budgetHit
      ? "failed_budget"
      : deliverable
        ? "completed"
        : actRes.ok && actRes.activation.status === "max_turns_reached"
          ? "failed_max_turns"
          : "failed_error";

    if (!failureReason && finalStatus !== "completed") {
      if (!actRes.ok) {
        failureReason = `${actRes.code}: ${actRes.message}`;
      } else {
        const lastTurn = actRes.activation.turns[actRes.activation.turns.length - 1];
        if (lastTurn?.summary) {
          failureReason = `${actRes.activation.status} (${lastTurn.outcome}): ${lastTurn.summary}`;
        }
      }
    }

    return {
      system: params.system,
      seedId: params.seedId,
      snapshotVersion: scenario.snapshotVersion,
      provider: params.client.provider,
      model: params.client.model,
      status: finalStatus,
      ...(failureReason ? { failureReason } : {}),
      durationMs: Date.now() - startedMs,
      timeToFirstUsefulFindingMs,
      turnsExecuted: actRes.ok ? actRes.activation.turnsExecuted : 0,
      toolCallsExecuted: receipts.length,
      usage: {
        inputTokens,
        outputTokens,
        costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
        hasUnknownCost,
      },
      organization: {
        patternChosen,
        delegatedWorkersCount,
        ...(delegationRationale ? { delegationRationale } : {}),
        workerFindingsCount,
      },
      runtimeMetrics,
      trace,
      receipts,
      ...(deliverable ? { deliverable } : {}),
      ...(grade ? { grade } : {}),
    };
  } finally {
    await service.shutdown();
    if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
  }
}
