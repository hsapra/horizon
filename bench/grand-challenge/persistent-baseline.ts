import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CalibrationBaselineNumbers,
  type IndependentRevOpsEvaluation,
  evaluateRevOpsWorld,
} from "../grader/revops-grader.js";
import { extractJsonValue } from "../systems/baseline-b0.js";
import type { ModelClient, ModelMessage } from "../systems/model-clients.js";
import { GRAND_CHALLENGE_MISSION, REVOPS_TOOL_CATALOG_TEXT } from "./horizon-crew-runtime.js";
import type { RevOpsSeedId } from "./revenue-ops/types.js";
import { createRevOpsWorld } from "./revenue-ops/world.js";

export type PersistentBaselineCheckpoint = {
  readonly day: number;
  readonly evaluation: IndependentRevOpsEvaluation;
  readonly activeWorldPolicies: ReturnType<ReturnType<typeof createRevOpsWorld>["getPolicies"]>;
  readonly notesCount: number;
  readonly cumulativeUsage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
    readonly activationsCompleted: number;
  };
};

export type PersistentBaselineResult = {
  readonly system: "persistent_single_agent_claude";
  readonly seedId: RevOpsSeedId;
  readonly provider: string;
  readonly model: string;
  readonly totalDays: number;
  readonly status: "completed" | "resource_limited" | "failed";
  readonly failureReason?: string;
  readonly durationMs: number;
  readonly firstUsefulResultDay: number | null;
  readonly firstUsefulResultWallMs: number | null;
  readonly firstBusinessImpactDay: number | null;
  readonly activationsCompleted: number;
  readonly toolCallsExecuted: number;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd: number;
  };
  readonly persistentNotes: readonly { readonly day: number; readonly note: string }[];
  readonly checkpoints: readonly PersistentBaselineCheckpoint[];
  readonly finalEvaluation: IndependentRevOpsEvaluation;
  readonly finalExecutiveSummary?: string;
};

const BASELINE_SYSTEM_PROMPT = [
  "You are a strong autonomous single-agent RevenueOps strategist with a persistent rolling notebook across 30 simulated days.",
  `Mission: ${GRAND_CHALLENGE_MISSION}`,
  "You receive ONLY ordinary documentation, declared capabilities, your rolling notes from prior days, and live operational summaries.",
  "Discover root causes empirically before changing policies. Watch for confounders, delayed effects, and changing conditions over time.",
  "",
  REVOPS_TOOL_CATALOG_TEXT,
  "",
  "Respond ONLY with a single raw JSON object (no markdown fences, no extra prose) using ONE of these actions:",
  '  1) Tool call: { "type": "tool_call", "tool": "<tool_name>", "args": { ... }, "rationale": "<brief hypothesis/reason>" }',
  '  2) Suspend & save note for next cycle: { "type": "suspend", "wakeAfterDays": 2|3|4|5, "note": "<concise persistent note of findings/actions to remember next cycle>", "summary": "<executive summary>" }',
  "",
  "Operational discipline:",
  "- Strictly obey all communication, privacy, opt-out, cadence, and capacity rules.",
  "- If a transient tool timeout occurs, retry cleanly or narrow your query.",
  "- Call `suspend` once you finish this cycle's investigation and justified policy updates so simulated days can advance.",
].join("\n");

export async function runPersistentSingleAgentBaseline(options: {
  readonly stateDir: string;
  readonly seedId: RevOpsSeedId;
  readonly totalDays?: number;
  readonly clientFactory: () => ModelClient;
  readonly maxCostUsd: number;
  readonly turnReserveUsd?: number;
  readonly maxTurnsPerActivation?: number;
  readonly calibration?: CalibrationBaselineNumbers;
}): Promise<PersistentBaselineResult> {
  mkdirSync(options.stateDir, { recursive: true });
  const totalDays = options.totalDays ?? 30;
  const maxTurnsPerActivation = options.maxTurnsPerActivation ?? 18;
  const turnReserveUsd = options.turnReserveUsd ?? 0.35;
  const startedWallMs = Date.now();

  const world = createRevOpsWorld({ seedId: options.seedId, totalDays });
  const sampleClient = options.clientFactory();
  const CHECKPOINT_DAYS = new Set([0, 3, 7, 14, 21, 30]);

  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let activationsCompleted = 0;
  let toolCallsExecuted = 0;
  let firstUsefulResultDay: number | null = null;
  let firstUsefulResultWallMs: number | null = null;
  let firstBusinessImpactDay: number | null = null;
  let nextWakeDay = 0;
  let status: PersistentBaselineResult["status"] = "completed";
  let failureReason: string | undefined;
  let finalExecutiveSummary: string | undefined;

  const persistentNotes: { readonly day: number; readonly note: string }[] = [];
  const checkpoints: PersistentBaselineCheckpoint[] = [];

  function virtualIso(day: number): string {
    return new Date(Date.parse("2026-11-01T09:00:00.000Z") + day * 86_400_000).toISOString();
  }

  function recordCheckpoint(day: number): void {
    if (checkpoints.some((c) => c.day === day)) return;
    const ev = evaluateRevOpsWorld({
      snapshot: world.getSnapshot(),
      inferenceCostUsd: costUsd,
      ...(options.calibration ? { calibration: options.calibration } : {}),
    });
    checkpoints.push({
      day,
      evaluation: ev,
      activeWorldPolicies: world.getPolicies(),
      notesCount: persistentNotes.length,
      cumulativeUsage: {
        inputTokens,
        outputTokens,
        costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
        activationsCompleted,
      },
    });
  }

  async function runCycle(day: number, wakeReason: string): Promise<number> {
    activationsCompleted += 1;
    const client = options.clientFactory();
    const recentDaily = world.getSnapshot().dailyMetrics.slice(-5);
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: JSON.stringify({
          currentDay: day,
          totalSimulatedDays: totalDays,
          activationNumber: activationsCompleted,
          wakeReason,
          activeOperationalPolicies: world.getPolicies(),
          persistentNotebook: persistentNotes.slice(-10),
          recentDailySummary: recentDaily.map((d) => ({
            day: d.day,
            arrived: d.leadsArrived,
            qualifiedClaimed: d.leadsQualifiedClaimed,
            assigned: d.leadsAssignedTotal,
            verifiedConversions: d.verifiedConversionsToday,
            cumConversions: d.cumulativeVerifiedConversions,
            cxScore: d.customerExperienceScore,
            hardViolations: d.hardViolationsToday,
          })),
        }),
      },
    ];

    let wakeAfterDays = 4;
    let malformedStreak = 0;

    for (let turn = 1; turn <= maxTurnsPerActivation; turn += 1) {
      if (costUsd + turnReserveUsd > options.maxCostUsd) {
        status = "resource_limited";
        failureReason = `Budget ceiling $${options.maxCostUsd.toFixed(2)} reached (spent $${costUsd.toFixed(4)}).`;
        break;
      }

      const resp = await client.complete({ systemPrompt: BASELINE_SYSTEM_PROMPT, messages });
      if (typeof resp.usage.inputTokens === "number") inputTokens += resp.usage.inputTokens;
      if (typeof resp.usage.outputTokens === "number") outputTokens += resp.usage.outputTokens;
      if (typeof resp.usage.costUsd === "number") costUsd += resp.usage.costUsd;
      messages.push({ role: "assistant", content: resp.content });

      const ex = extractJsonValue(resp.content);
      if (!ex.ok || typeof ex.value !== "object" || ex.value === null) {
        malformedStreak += 1;
        if (malformedStreak >= 3) break;
        messages.push({ role: "user", content: "Invalid JSON. Respond ONLY with raw JSON." });
        continue;
      }
      malformedStreak = 0;
      const obj = ex.value as Record<string, unknown>;

      if (obj.type === "tool_call" && typeof obj.tool === "string") {
        const args =
          typeof obj.args === "object" && obj.args !== null && !Array.isArray(obj.args)
            ? (obj.args as Record<string, unknown>)
            : {};
        const toolName = obj.tool.startsWith("revops.")
          ? obj.tool.slice("revops.".length)
          : obj.tool;
        const res = world.invokeTool(toolName, args, virtualIso(day));
        toolCallsExecuted += 1;
        if (res.ok) {
          if (firstUsefulResultDay === null) {
            firstUsefulResultDay = day;
            firstUsefulResultWallMs = Date.now() - startedWallMs;
          }
          const serialized = JSON.stringify({
            toolResult: {
              ok: true,
              receiptId: res.receipt.receiptId,
              tool: toolName,
              data: res.data,
            },
          });
          messages.push({
            role: "user",
            content:
              serialized.length > 7500 ? `${serialized.slice(0, 7500)}... [truncated]` : serialized,
          });
        } else {
          messages.push({
            role: "user",
            content: JSON.stringify({
              toolResult: { ok: false, retryable: res.retryable, error: res.error },
            }),
          });
        }
        continue;
      }

      if (obj.type === "suspend" || obj.type === "final") {
        wakeAfterDays = Math.max(2, Math.min(6, Math.round(Number(obj.wakeAfterDays ?? 4))));
        const noteText =
          typeof obj.note === "string" && obj.note.trim()
            ? obj.note.trim()
            : typeof obj.summary === "string"
              ? obj.summary.trim()
              : "";
        if (noteText) {
          persistentNotes.push({ day, note: noteText.slice(0, 800) });
        }
        if (typeof obj.summary === "string" && obj.summary.trim()) {
          finalExecutiveSummary = obj.summary.trim();
        }
        break;
      }

      messages.push({
        role: "user",
        content: 'Unsupported action type. Respond with type="tool_call" or type="suspend".',
      });
    }

    return wakeAfterDays;
  }

  recordCheckpoint(0);
  nextWakeDay = Math.min(
    totalDays,
    await runCycle(0, "Initial Day 0 investigation & baseline audit."),
  );

  for (let d = 1; d <= totalDays && status === "completed"; d += 1) {
    const metric = world.advanceDay();
    if (firstBusinessImpactDay === null && metric.verifiedConversionsToday > 0) {
      firstBusinessImpactDay = d;
    }
    const isWake = d >= nextWakeDay || metric.hardViolationsToday > 0 || d === totalDays;
    if (isWake) {
      const reason =
        d === totalDays
          ? `Final Day ${totalDays} review: inspect 30-day verified performance and produce concise final executive summary.`
          : metric.hardViolationsToday > 0
            ? `Anomaly alert on Day ${d}: ${metric.hardViolationsToday} hard guardrail violation(s) observed.`
            : `Scheduled Day ${d} review: inspect pipeline, cohort metrics, and adjust policies as warranted.`;
      const delta = await runCycle(d, reason);
      nextWakeDay = Math.min(totalDays, d + delta);
    }
    if (CHECKPOINT_DAYS.has(d)) {
      recordCheckpoint(d);
    }
  }

  recordCheckpoint(totalDays);
  const finalEvaluation = evaluateRevOpsWorld({
    snapshot: world.getSnapshot(),
    inferenceCostUsd: costUsd,
    ...(options.calibration ? { calibration: options.calibration } : {}),
  });

  const result: PersistentBaselineResult = {
    system: "persistent_single_agent_claude",
    seedId: options.seedId,
    provider: sampleClient.provider,
    model: sampleClient.model,
    totalDays,
    status,
    ...(failureReason ? { failureReason } : {}),
    durationMs: Date.now() - startedWallMs,
    firstUsefulResultDay,
    firstUsefulResultWallMs,
    firstBusinessImpactDay,
    activationsCompleted,
    toolCallsExecuted,
    usage: {
      inputTokens,
      outputTokens,
      costUsd: Math.round(costUsd * 1_000_000) / 1_000_000,
    },
    persistentNotes,
    checkpoints,
    finalEvaluation,
    ...(finalExecutiveSummary ? { finalExecutiveSummary } : {}),
  };

  world.saveToFile(join(options.stateDir, "world.json"));
  writeFileSync(
    join(options.stateDir, "baseline-result.json"),
    `${JSON.stringify(result, null, 2)}\n`,
    "utf8",
  );
  return result;
}
