import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeDirectoryHash,
  getSeedDefinition,
  materializeSeed,
} from "../environments/repo-probe/seeds.js";
import { createRepoProbeTools } from "../environments/repo-probe/tools.js";
import {
  type InvestigationReport,
  REPO_PROBE_SCHEMA_VERSION,
  REPO_PROBE_TOOL_NAMES,
  type RepoProbeSeedId,
  type RepoProbeToolName,
  type ToolReceipt,
  isRepoProbeToolName,
  validateInvestigationReport,
} from "../environments/repo-probe/types.js";
import {
  GRADER_VERSION,
  type GradeResult,
  gradeRepoProbeSubmission,
} from "../grader/repo-probe-grader.js";
import {
  type ModelClient,
  type ModelMessage,
  ModelProviderError,
  type ModelProviderKind,
} from "./model-clients.js";

export const BASELINE_B0_VERSION = "baseline-b0/0.1.0";
export const BENCH_MANIFEST_VERSION = "bench-manifest/0.1.0";

const MAX_TOOL_RESULT_CHARS = 5_000;
const MAX_MALFORMED_RETRIES = 2;

export type BaselineRunStatus =
  | "completed"
  | "failed_budget"
  | "failed_max_turns"
  | "failed_malformed_output"
  | "failed_provider"
  | "failed_timeout";

export type AggregatedUsage = {
  readonly inputTokens: number | "unknown";
  readonly outputTokens: number | "unknown";
  readonly costUsd: number | "unknown";
  readonly knownCostUsd: number;
  readonly hasUnknownCost: boolean;
};

export type BenchmarkRunManifest = {
  readonly manifestVersion: string;
  readonly system: "baseline-b0";
  readonly systemVersion: string;
  readonly git: {
    readonly sha: string;
    readonly dirty: boolean | "unknown";
  };
  readonly dependencyLockHash: string;
  readonly provider: ModelProviderKind;
  readonly model: string;
  readonly toolSchemaVersion: string;
  readonly graderVersion: string;
  readonly seedId: RepoProbeSeedId;
  readonly limits: {
    readonly maxTurns: number;
    readonly maxCostUsd: number;
    readonly timeoutMs: number;
  };
  readonly timing: {
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly durationMs: number;
  };
  readonly status: BaselineRunStatus;
  readonly failureReason?: string;
  readonly turnsExecuted: number;
  readonly usage: AggregatedUsage;
  readonly workspace: {
    readonly baselineHash: string;
    readonly postRunHash: string;
  };
  readonly receipts: readonly ToolReceipt[];
  readonly report?: InvestigationReport;
  readonly reportHash?: string;
  readonly grade?: GradeResult;
};

export type RunBaselineOptions = {
  readonly seedId: RepoProbeSeedId;
  readonly client: ModelClient;
  readonly maxTurns?: number;
  readonly maxCostUsd?: number;
  readonly timeoutMs?: number;
  readonly outputPath?: string;
  readonly clock?: () => Date;
  readonly tsxBinPath?: string;
};

type ParsedTurn =
  | {
      readonly type: "tool_call";
      readonly tool: RepoProbeToolName;
      readonly args: Readonly<Record<string, unknown>>;
      readonly reason?: string;
    }
  | {
      readonly type: "final";
      readonly report: InvestigationReport;
    };

export const BASELINE_B0_TURN_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  required: ["type"],
  properties: {
    type: { type: "string", enum: ["tool_call", "final"] },
    tool: { type: "string", enum: [...REPO_PROBE_TOOL_NAMES] },
    args: { type: "object" },
    reason: { type: "string" },
    report: { type: "object" },
  },
};

const SYSTEM_PROMPT = [
  "You are an engineering investigator running on a disposable read-only copy of a small TypeScript repository.",
  "You have ONLY these allowlisted tools:",
  '  1. list_files: { "dir"?: string }',
  '  2. read_file: { "path": string, "startLine"?: number, "endLine"?: number }',
  '  3. search_text: { "query": string, "pathPrefix"?: string }',
  "  4. read_logs: {}",
  '  5. run_tests: { "file"?: string }',
  "",
  "Rules:",
  "- Respond with strictly valid JSON matching ONE of two shapes (no surrounding prose):",
  '  Shape A: { "type": "tool_call", "tool": "<tool_name>", "args": { ... }, "reason": "<brief reason>" }',
  '  Shape B: { "type": "final", "report": { "seedId": "<seedId>", "rootCauseSummary": "...", "reproductionCommand": "...", "reproductionReceiptId": "<receiptId from run_tests>", "citations": [{ "path": "src/...", "startLine": 1, "endLine": 10, "receiptId": "<receiptId from read_file or search_text>", "claim": "..." }], "proposedPatch": { "edits": [{ "path": "src/...", "search": "<exact unique code snippet>", "replace": "<replacement code snippet>" }] }, "recommendation": "...", "confidence": "low"|"medium"|"high", "unresolvedAlternatives": ["..."], "limitations": ["..."] } }',
  "- Reproduce the failure with run_tests and read the causal source file(s) before submitting your final report.",
  "- Cite ONLY real receiptIds returned in toolResult messages and exact line numbers observed in read_file.",
  "- Propose minimal fixes ONLY under src/ — NEVER edit or delete test files.",
  "- Explicitly note limitations or unresolved alternatives honestly.",
].join("\n");

export function extractJsonValue(rawText: string):
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly error: string;
    } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "Empty model output." };
  }

  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    // Allow a single fenced JSON block if the provider wrapped JSON in markdown fences.
  }

  const fenceMatch = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i);
  if (fenceMatch?.[1]) {
    try {
      return { ok: true, value: JSON.parse(fenceMatch[1].trim()) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Invalid JSON inside fenced block: ${msg}` };
    }
  }

  return { ok: false, error: "Model output is not valid JSON." };
}

export function parseBaselineTurn(
  rawText: string,
  expectedSeedId: RepoProbeSeedId,
):
  | { readonly ok: true; readonly turn: ParsedTurn }
  | { readonly ok: false; readonly error: string } {
  const extracted = extractJsonValue(rawText);
  if (!extracted.ok) {
    return extracted;
  }

  const value = extracted.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "Turn payload must be a JSON object." };
  }

  const record = value as Record<string, unknown>;
  if (record.type === "tool_call") {
    if (!isRepoProbeToolName(record.tool)) {
      return {
        ok: false,
        error: `tool_call.tool must be one of: ${REPO_PROBE_TOOL_NAMES.join(", ")}.`,
      };
    }
    const args = record.args === undefined ? {} : record.args;
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return { ok: false, error: "tool_call.args must be a JSON object." };
    }
    return {
      ok: true,
      turn: {
        type: "tool_call",
        tool: record.tool,
        args: args as Readonly<Record<string, unknown>>,
        ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
      },
    };
  }

  if (record.type === "final") {
    const validated = validateInvestigationReport(record.report);
    if (!validated.ok) {
      return { ok: false, error: `Invalid final report: ${validated.errors.join(" ")}` };
    }
    if (validated.value.seedId !== expectedSeedId) {
      return {
        ok: false,
        error: `Report seedId "${validated.value.seedId}" does not match target "${expectedSeedId}".`,
      };
    }
    return { ok: true, turn: { type: "final", report: validated.value } };
  }

  return { ok: false, error: 'Turn.type must be "tool_call" or "final".' };
}

function getRepoRoot(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return resolve(currentDir, "../..");
}

function collectGitMetadata(repoRoot: string): {
  readonly sha: string;
  readonly dirty: boolean | "unknown";
} {
  try {
    const sha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const porcelain = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { sha: sha || "unknown", dirty: porcelain.trim().length > 0 };
  } catch {
    return { sha: "unknown", dirty: "unknown" };
  }
}

function computeLockfileHash(repoRoot: string): string {
  const lockPath = resolve(repoRoot, "package-lock.json");
  if (!existsSync(lockPath)) {
    return "missing";
  }
  return createHash("sha256").update(readFileSync(lockPath)).digest("hex");
}

function boundToolPayload(payload: Readonly<Record<string, unknown>>): string {
  const json = JSON.stringify(payload);
  if (json.length <= MAX_TOOL_RESULT_CHARS) {
    return json;
  }
  return JSON.stringify({
    truncated: true,
    originalChars: json.length,
    preview: json.slice(0, MAX_TOOL_RESULT_CHARS),
  });
}

export async function runBaselineB0(options: RunBaselineOptions): Promise<BenchmarkRunManifest> {
  const clock = options.clock ?? (() => new Date());
  const maxTurns = options.maxTurns ?? 12;
  const maxCostUsd = options.maxCostUsd ?? 5;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const startedAtDate = clock();
  const startedMs = startedAtDate.getTime();
  const seed = getSeedDefinition(options.seedId);
  const workspace = materializeSeed(options.seedId);
  const repoRoot = getRepoRoot();

  const tools = createRepoProbeTools({
    workspaceDir: workspace.workspaceDir,
    clock,
    ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
  });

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

  let inputTokensTotal = 0;
  let hasUnknownInputTokens = false;
  let outputTokensTotal = 0;
  let hasUnknownOutputTokens = false;
  let knownCostUsd = 0;
  let hasUnknownCost = false;

  let status: BaselineRunStatus = "failed_max_turns";
  let failureReason: string | undefined;
  let turnsExecuted = 0;
  let malformedStreak = 0;
  let finalReport: InvestigationReport | undefined;

  let postRunHash = workspace.baselineHash;

  try {
    while (turnsExecuted < maxTurns) {
      const elapsedMs = clock().getTime() - startedMs;
      if (elapsedMs >= timeoutMs) {
        status = "failed_timeout";
        failureReason = `Run exceeded timeout limit (${timeoutMs}ms).`;
        break;
      }

      if (knownCostUsd >= maxCostUsd) {
        status = "failed_budget";
        failureReason = `Known spend ($${knownCostUsd.toFixed(4)}) reached cap ($${maxCostUsd.toFixed(2)}).`;
        break;
      }

      turnsExecuted += 1;
      const remainingTimeoutMs = Math.max(1_000, timeoutMs - elapsedMs);

      let responseContent: string;
      try {
        const turnResponse = await options.client.complete({
          systemPrompt: SYSTEM_PROMPT,
          messages,
          jsonSchema: BASELINE_B0_TURN_JSON_SCHEMA,
          timeoutMs: remainingTimeoutMs,
        });
        responseContent = turnResponse.content;

        if (turnResponse.usage.inputTokens === "unknown") {
          hasUnknownInputTokens = true;
        } else {
          inputTokensTotal += turnResponse.usage.inputTokens;
        }
        if (turnResponse.usage.outputTokens === "unknown") {
          hasUnknownOutputTokens = true;
        } else {
          outputTokensTotal += turnResponse.usage.outputTokens;
        }
        if (turnResponse.usage.costUsd === "unknown") {
          hasUnknownCost = true;
        } else {
          knownCostUsd = Number((knownCostUsd + turnResponse.usage.costUsd).toFixed(6));
        }
      } catch (err) {
        const isTimeout = err instanceof ModelProviderError && err.code === "PROVIDER_TIMEOUT";
        status = isTimeout ? "failed_timeout" : "failed_provider";
        failureReason = err instanceof Error ? err.message : String(err);
        break;
      }

      messages.push({ role: "assistant", content: responseContent });

      const parsed = parseBaselineTurn(responseContent, options.seedId);
      if (!parsed.ok) {
        malformedStreak += 1;
        if (malformedStreak > MAX_MALFORMED_RETRIES) {
          status = "failed_malformed_output";
          failureReason = `Model failed schema validation ${malformedStreak} consecutive times: ${parsed.error}`;
          break;
        }
        messages.push({
          role: "user",
          content: JSON.stringify({
            schemaError: parsed.error,
            instruction:
              'Return strictly valid JSON with type "tool_call" or "final" matching the required fields.',
          }),
        });
        continue;
      }

      malformedStreak = 0;

      if (parsed.turn.type === "final") {
        finalReport = parsed.turn.report;
        status = "completed";
        break;
      }

      const outcome = await tools.invoke(parsed.turn.tool, parsed.turn.args);
      messages.push({
        role: "user",
        content: boundToolPayload({
          toolResult: {
            receiptId: outcome.receipt.receiptId,
            tool: outcome.receipt.tool,
            ok: outcome.ok,
            ...(outcome.receipt.exitCode !== undefined
              ? { exitCode: outcome.receipt.exitCode }
              : {}),
            ...(outcome.ok
              ? { data: outcome.data }
              : { errorCode: outcome.errorCode, error: outcome.error }),
          },
        }),
      });
    }

    if (status === "failed_max_turns" && !failureReason) {
      failureReason = `Reached maxTurns limit (${maxTurns}) without submitting a final report.`;
    }

    postRunHash = computeDirectoryHash(workspace.workspaceDir);
  } finally {
    workspace.cleanup();
  }

  const receipts = tools.getReceipts();
  let grade: GradeResult | undefined;
  let reportHash: string | undefined;

  if (finalReport) {
    reportHash = createHash("sha256").update(JSON.stringify(finalReport), "utf8").digest("hex");
    grade = await gradeRepoProbeSubmission({
      seedId: options.seedId,
      report: finalReport,
      receipts,
      baselineHash: workspace.baselineHash,
      postRunWorkspaceHash: postRunHash,
      ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
    });
  }

  const finishedAtDate = clock();
  const manifest: BenchmarkRunManifest = {
    manifestVersion: BENCH_MANIFEST_VERSION,
    system: "baseline-b0",
    systemVersion: BASELINE_B0_VERSION,
    git: collectGitMetadata(repoRoot),
    dependencyLockHash: computeLockfileHash(repoRoot),
    provider: options.client.provider,
    model: options.client.model,
    toolSchemaVersion: REPO_PROBE_SCHEMA_VERSION,
    graderVersion: GRADER_VERSION,
    seedId: options.seedId,
    limits: { maxTurns, maxCostUsd, timeoutMs },
    timing: {
      startedAt: startedAtDate.toISOString(),
      finishedAt: finishedAtDate.toISOString(),
      durationMs: Math.max(0, finishedAtDate.getTime() - startedMs),
    },
    status,
    ...(failureReason ? { failureReason } : {}),
    turnsExecuted,
    usage: {
      inputTokens: hasUnknownInputTokens ? "unknown" : inputTokensTotal,
      outputTokens: hasUnknownOutputTokens ? "unknown" : outputTokensTotal,
      costUsd: hasUnknownCost ? "unknown" : knownCostUsd,
      knownCostUsd,
      hasUnknownCost,
    },
    workspace: {
      baselineHash: workspace.baselineHash,
      postRunHash,
    },
    receipts,
    ...(finalReport ? { report: finalReport } : {}),
    ...(reportHash ? { reportHash } : {}),
    ...(grade ? { grade } : {}),
  };

  if (options.outputPath) {
    const outFull = resolve(options.outputPath);
    mkdirSync(dirname(outFull), { recursive: true });
    writeFileSync(outFull, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  }

  return manifest;
}
