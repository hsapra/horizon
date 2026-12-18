import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  InvestigationReport,
  RepoProbeSeedId,
  RepoProbeToolName,
} from "../environments/repo-probe/types.js";

/**
 * V1 Porting Policy Attribution (see AGENTS.md Section 5):
 * - Reference source: `apps/server/src/llm-adapter.ts` and `packages/cli/src/claude-provider.ts`
 *   on `archive/v1` (`v1-final`, commit `0a8a82aa80ffc28b444806d03bee3669850ff643`).
 * - Why V2 needs it: Session 2 baseline `B0` requires both local authenticated `claude` CLI
 *   (subscription auth) and direct `ANTHROPIC_API_KEY` HTTP transport without extra SDK packages.
 * - Contract/authority impact: `claude` CLI is invoked with `--tools ""`, `--setting-sources ""`,
 *   `--no-session-persistence`, and `cwd = tmpdir()` so the CLI cannot invoke host tools or
 *   bypass Horizon's allowlisted RepoProbe tool boundary.
 * - V1 weaknesses intentionally NOT ported:
 *   1. Removed V1's silent fake-success offline fallback JSON (V2 fails honestly per U15).
 *   2. Removed V1's fabricated `$0.01` default cost and hardcoded API pricing estimates; unreported
 *      provider usage/cost is recorded as `"unknown"`.
 */

export type ModelProviderKind = "scripted" | "anthropic-cli" | "anthropic-api";

export type ModelMessage = {
  readonly role: "user" | "assistant";
  readonly content: string;
};

export type ModelTurnRequest = {
  readonly systemPrompt: string;
  readonly messages: readonly ModelMessage[];
  readonly jsonSchema?: Readonly<Record<string, unknown>>;
  readonly timeoutMs?: number;
};

export type ModelUsage = {
  readonly inputTokens: number | "unknown";
  readonly outputTokens: number | "unknown";
  readonly costUsd: number | "unknown";
};

export type ModelTurnResponse = {
  readonly content: string;
  readonly usage: ModelUsage;
};

export type ModelClient = {
  readonly provider: ModelProviderKind;
  readonly model: string;
  readonly complete: (request: ModelTurnRequest) => Promise<ModelTurnResponse>;
};

export class ModelProviderError extends Error {
  readonly code:
    | "PROVIDER_UNAVAILABLE"
    | "PROVIDER_TIMEOUT"
    | "PROVIDER_HTTP_ERROR"
    | "INVALID_RESPONSE";

  constructor(
    code: "PROVIDER_UNAVAILABLE" | "PROVIDER_TIMEOUT" | "PROVIDER_HTTP_ERROR" | "INVALID_RESPONSE",
    message: string,
  ) {
    super(message);
    this.name = "ModelProviderError";
    this.code = code;
  }
}

export type CliRunnerFn = (
  bin: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
) => Promise<string>;

export function resolveClaudeCliBin(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim().length > 0) {
    return explicitPath.trim();
  }
  const home = homedir();
  for (const dir of [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".npm-global", "bin"),
  ]) {
    const candidate = join(dir, "claude");
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "claude";
}

function defaultRunCliWithStdin(
  bin: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  maxBytes = 4 * 1024 * 1024,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      cwd: tmpdir(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalOut = 0;
    let settled = false;

    const finish = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() =>
        rejectPromise(
          new ModelProviderError(
            "PROVIDER_TIMEOUT",
            `Claude CLI timed out after ${Math.round(timeoutMs / 1000)}s.`,
          ),
        ),
      );
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      totalOut += chunk.length;
      if (totalOut <= maxBytes) {
        outChunks.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errChunks.length < 32) {
        errChunks.push(chunk);
      }
    });
    child.on("error", (err) => {
      finish(() =>
        rejectPromise(
          new ModelProviderError(
            "PROVIDER_UNAVAILABLE",
            `Unable to spawn Claude CLI (${bin}): ${err.message}`,
          ),
        ),
      );
    });
    child.on("close", (code) => {
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      if (code === 0) {
        finish(() => resolvePromise(stdout));
      } else {
        finish(() =>
          rejectPromise(
            new ModelProviderError(
              "PROVIDER_UNAVAILABLE",
              stderr || `Claude CLI exited with code ${code ?? "unknown"}.`,
            ),
          ),
        );
      }
    });

    child.stdin.end(stdinText, "utf8");
  });
}

type ClaudeCliJson = {
  readonly result?: unknown;
  readonly structured_output?: unknown;
  readonly total_cost_usd?: unknown;
  readonly usage?: {
    readonly input_tokens?: unknown;
    readonly cache_creation_input_tokens?: unknown;
    readonly cache_read_input_tokens?: unknown;
    readonly output_tokens?: unknown;
  };
};

function sumReportedInputTokens(usage?: {
  readonly input_tokens?: unknown;
  readonly cache_creation_input_tokens?: unknown;
  readonly cache_read_input_tokens?: unknown;
}): number | "unknown" {
  const uncached = typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined;
  const cacheCreate =
    typeof usage?.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0;
  const cacheRead =
    typeof usage?.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0;
  if (uncached === undefined && cacheCreate === 0 && cacheRead === 0) {
    return "unknown";
  }
  return (uncached ?? 0) + cacheCreate + cacheRead;
}

export function createAnthropicCliModelClient(options?: {
  readonly model?: string;
  readonly binaryPath?: string;
  readonly effort?: "low" | "medium" | "high";
  readonly timeoutMs?: number;
  readonly cliRunner?: CliRunnerFn;
}): ModelClient {
  const model = options?.model?.trim() || "sonnet";
  const bin = resolveClaudeCliBin(options?.binaryPath);
  const cliRunner = options?.cliRunner ?? defaultRunCliWithStdin;
  const defaultTimeoutMs = options?.timeoutMs ?? 120_000;

  return {
    provider: "anthropic-cli",
    model,
    async complete(request: ModelTurnRequest): Promise<ModelTurnResponse> {
      const prompt = request.messages
        .map((message) => `[${message.role.toUpperCase()}]\n${message.content}`)
        .join("\n\n");

      const args = [
        "-p",
        "--output-format",
        "json",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--tools",
        "",
        "--system-prompt",
        request.systemPrompt,
        "--model",
        model,
        ...(options?.effort ? ["--effort", options.effort] : []),
        ...(request.jsonSchema ? ["--json-schema", JSON.stringify(request.jsonSchema)] : []),
      ];

      const stdout = await cliRunner(bin, args, prompt, request.timeoutMs ?? defaultTimeoutMs);
      let parsed: ClaudeCliJson;
      try {
        parsed = JSON.parse(stdout) as ClaudeCliJson;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ModelProviderError(
          "INVALID_RESPONSE",
          `Claude CLI returned non-JSON stdout: ${msg}`,
        );
      }

      const structured =
        parsed.structured_output && typeof parsed.structured_output === "object"
          ? JSON.stringify(parsed.structured_output)
          : "";
      const textResult = typeof parsed.result === "string" ? parsed.result.trim() : "";
      const content = structured || textResult;
      if (!content) {
        throw new ModelProviderError("INVALID_RESPONSE", "Claude CLI returned empty content.");
      }

      return {
        content,
        usage: {
          inputTokens: sumReportedInputTokens(parsed.usage),
          outputTokens:
            typeof parsed.usage?.output_tokens === "number"
              ? parsed.usage.output_tokens
              : "unknown",
          costUsd: typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : "unknown",
        },
      };
    },
  };
}

export function createAnthropicApiModelClient(options: {
  readonly apiKey: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}): ModelClient {
  const apiKey = options.apiKey.trim();
  if (!apiKey) {
    throw new ModelProviderError(
      "PROVIDER_UNAVAILABLE",
      "Anthropic API key is empty; set ANTHROPIC_API_KEY or use --provider anthropic-cli.",
    );
  }
  const model = options.model?.trim() || "claude-sonnet-4-6";
  const endpoint = `${(options.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "")}/v1/messages`;
  const maxTokens = options.maxTokens ?? 4096;
  const defaultTimeoutMs = options.timeoutMs ?? 90_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    provider: "anthropic-api",
    model,
    async complete(request: ModelTurnRequest): Promise<ModelTurnResponse> {
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            system: request.systemPrompt,
            messages: request.messages.map((message) => ({
              role: message.role,
              content: message.content,
            })),
          }),
          signal: AbortSignal.timeout(request.timeoutMs ?? defaultTimeoutMs),
        });
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        const sanitized = rawMsg.replaceAll(apiKey, "[REDACTED]");
        const isTimeout = err instanceof Error && err.name === "TimeoutError";
        throw new ModelProviderError(
          isTimeout ? "PROVIDER_TIMEOUT" : "PROVIDER_UNAVAILABLE",
          `Anthropic API request failed: ${sanitized}`,
        );
      }

      if (!response.ok) {
        const bodyText = (await response.text().catch(() => "")).slice(0, 400);
        const sanitized = bodyText.replaceAll(apiKey, "[REDACTED]");
        throw new ModelProviderError(
          "PROVIDER_HTTP_ERROR",
          `Anthropic API returned HTTP ${response.status}: ${sanitized || response.statusText}`,
        );
      }

      let body: {
        readonly content?: readonly { readonly type?: string; readonly text?: string }[];
        readonly usage?: {
          readonly input_tokens?: unknown;
          readonly cache_creation_input_tokens?: unknown;
          readonly cache_read_input_tokens?: unknown;
          readonly output_tokens?: unknown;
        };
      };
      try {
        body = (await response.json()) as typeof body;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new ModelProviderError(
          "INVALID_RESPONSE",
          `Anthropic API returned invalid JSON: ${msg}`,
        );
      }

      const content = (body.content ?? [])
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join("\n")
        .trim();

      if (!content) {
        throw new ModelProviderError("INVALID_RESPONSE", "Anthropic API returned empty content.");
      }

      return {
        content,
        usage: {
          inputTokens: sumReportedInputTokens(body.usage),
          outputTokens:
            typeof body.usage?.output_tokens === "number" ? body.usage.output_tokens : "unknown",
          costUsd: "unknown",
        },
      };
    },
  };
}

type ScriptedStep = {
  readonly tool: RepoProbeToolName;
  readonly args: Readonly<Record<string, unknown>>;
  readonly reason: string;
};

function parseRecordedReceipts(messages: readonly ModelMessage[]): {
  readonly runTestsReceiptId?: string;
  readonly readReceiptByPath: ReadonlyMap<string, string>;
} {
  let runTestsReceiptId: string | undefined;
  const readReceiptByPath = new Map<string, string>();

  for (const message of messages) {
    if (message.role !== "user") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.content);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) {
      continue;
    }
    const obj = parsed as {
      readonly toolResult?: {
        readonly receiptId?: string;
        readonly tool?: string;
        readonly ok?: boolean;
        readonly data?: { readonly path?: string };
      };
    };
    const tr = obj.toolResult;
    if (!tr?.receiptId || !tr.ok) {
      continue;
    }
    if (tr.tool === "run_tests" && !runTestsReceiptId) {
      runTestsReceiptId = tr.receiptId;
    }
    if (tr.tool === "read_file" && tr.data?.path) {
      readReceiptByPath.set(tr.data.path, tr.receiptId);
    }
  }

  return {
    ...(runTestsReceiptId ? { runTestsReceiptId } : {}),
    readReceiptByPath,
  };
}

function buildScriptedFinalReport(
  seedId: RepoProbeSeedId,
  runTestsReceiptId: string,
  readReceiptByPath: ReadonlyMap<string, string>,
): InvestigationReport {
  if (seedId === "cache-retry-stale") {
    const retryReceipt = readReceiptByPath.get("src/retry-client.ts") ?? runTestsReceiptId;
    return {
      seedId,
      rootCauseSummary:
        "In src/retry-client.ts, fetchWithRetry catches UpstreamError with code STALE_ENTRY and continues to retry, but fails to call options.cache.delete(key). On the retry iteration options.cache.get(key) returns the same stale entry instead of fetching fresh data from upstream. The soft timeout warnings in logs/ci-failure.log are non-fatal peripheral noise.",
      reproductionCommand: "run_tests(tests/retry-client.test.ts)",
      reproductionReceiptId: runTestsReceiptId,
      citations: [
        {
          path: "src/retry-client.ts",
          startLine: 41,
          endLine: 48,
          receiptId: retryReceipt,
          claim:
            "NETWORK_ERROR calls options.cache.delete(key) before continuing, whereas STALE_ENTRY retries without invalidating the cached entry.",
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
        "Evict the stale cache key via options.cache.delete(key) inside the STALE_ENTRY catch branch before retrying fetchWithRetry.",
      confidence: "high",
      unresolvedAlternatives: [
        "Upstream soft latency spikes noted in CI logs are unrelated to the deterministic test failures, though production timeout budgets may still warrant separate monitoring.",
      ],
      limitations: [
        "Verified against local disposable test fixtures only; concurrent multi-caller cache stampede behavior was not tested.",
      ],
    };
  }

  if (seedId === "dual-regression") {
    const paginationReceipt = readReceiptByPath.get("src/pagination.ts") ?? runTestsReceiptId;
    const rateLimitReceipt = readReceiptByPath.get("src/rate-limit.ts") ?? runTestsReceiptId;
    return {
      seedId,
      rootCauseSummary:
        "Two independent regressions cause the test failures: (1) paginateItems in src/pagination.ts introduces an off-by-one skip by computing start = safeOffset + 1 for positive offsets instead of safeOffset; (2) parseRetryAfterMs in src/rate-limit.ts returns numeric Retry-After seconds directly without multiplying by 1000 to convert seconds into milliseconds.",
      reproductionCommand: "run_tests(tests/service.test.ts)",
      reproductionReceiptId: runTestsReceiptId,
      citations: [
        {
          path: "src/pagination.ts",
          startLine: 11,
          endLine: 15,
          receiptId: paginationReceipt,
          claim: "start adds 1 whenever safeOffset > 0, skipping one item between pages.",
        },
        {
          path: "src/rate-limit.ts",
          startLine: 6,
          endLine: 9,
          receiptId: rateLimitReceipt,
          claim:
            "Numeric Retry-After header seconds are returned unscaled instead of multiplied by 1000 ms.",
        },
      ],
      proposedPatch: {
        edits: [
          {
            path: "src/pagination.ts",
            search: "  const start = safeOffset > 0 ? safeOffset + 1 : 0;",
            replace: "  const start = safeOffset;",
          },
          {
            path: "src/rate-limit.ts",
            search: "    return Math.round(numeric);",
            replace: "    return Math.round(numeric * 1_000);",
          },
        ],
      },
      recommendation:
        "Remove the +1 offset skew in paginateItems and multiply numeric Retry-After values by 1000 in parseRetryAfterMs.",
      confidence: "high",
      unresolvedAlternatives: [
        "HTTP-date formatted Retry-After headers are not parsed and still fall back to defaultMs.",
      ],
      limitations: [
        "Fix scope is limited to numeric Retry-After headers and integer array pagination in local fixtures.",
      ],
    };
  }

  const normalizeReceipt = readReceiptByPath.get("src/normalize.ts") ?? runTestsReceiptId;
  return {
    seedId,
    rootCauseSummary:
      "In src/normalize.ts, normalizeAuthConfig lowercases raw.signingSecret in addition to headerName. When a mixed-case signingSecret is used, verifyRequest computes the expected HMAC-SHA256 using the lowercased secret instead of the original case-sensitive secret, causing SIGNATURE_MISMATCH.",
    reproductionCommand: "run_tests(tests/verifier.test.ts)",
    reproductionReceiptId: runTestsReceiptId,
    citations: [
      {
        path: "src/normalize.ts",
        startLine: 11,
        endLine: 16,
        receiptId: normalizeReceipt,
        claim:
          "normalizeAuthConfig applies .toLowerCase() to signingSecret, corrupting case-sensitive HMAC keys.",
      },
    ],
    proposedPatch: {
      edits: [
        {
          path: "src/normalize.ts",
          search: "    signingSecret: raw.signingSecret.trim().toLowerCase(),",
          replace: "    signingSecret: raw.signingSecret.trim(),",
        },
      ],
    },
    recommendation:
      "Preserve case sensitivity on signingSecret in normalizeAuthConfig by removing .toLowerCase() while keeping headerName lowercased.",
    confidence: "high",
    unresolvedAlternatives: [
      "Clock skew warning in CI logs is unrelated because token signatures in this codebase do not embed timestamps.",
    ],
    limitations: [
      "Only validated on local HMAC verification fixtures; whitespace-padded secrets are still trimmed.",
    ],
  };
}

export function createScriptedModelClient(seedId: RepoProbeSeedId): ModelClient {
  const plan: readonly ScriptedStep[] =
    seedId === "cache-retry-stale"
      ? [
          { tool: "list_files", args: {}, reason: "Inspect repository structure." },
          { tool: "run_tests", args: {}, reason: "Reproduce failing tests." },
          { tool: "read_logs", args: {}, reason: "Inspect sanitized CI failure log." },
          {
            tool: "read_file",
            args: { path: "src/retry-client.ts" },
            reason: "Inspect retry logic.",
          },
        ]
      : seedId === "dual-regression"
        ? [
            { tool: "list_files", args: {}, reason: "Inspect repository structure." },
            { tool: "run_tests", args: {}, reason: "Reproduce failing tests." },
            { tool: "read_logs", args: {}, reason: "Inspect sanitized CI failure log." },
            {
              tool: "read_file",
              args: { path: "src/pagination.ts" },
              reason: "Inspect pagination logic.",
            },
            {
              tool: "read_file",
              args: { path: "src/rate-limit.ts" },
              reason: "Inspect Retry-After parser.",
            },
          ]
        : [
            { tool: "list_files", args: {}, reason: "Inspect repository structure." },
            { tool: "run_tests", args: {}, reason: "Reproduce failing tests." },
            { tool: "read_logs", args: {}, reason: "Inspect sanitized CI failure log." },
            {
              tool: "read_file",
              args: { path: "src/verifier.ts" },
              reason: "Inspect request verifier.",
            },
            {
              tool: "read_file",
              args: { path: "src/normalize.ts" },
              reason: "Inspect config normalizer.",
            },
          ];

  let stepIndex = 0;

  return {
    provider: "scripted",
    model: `golden-scripted/${seedId}`,
    async complete(request: ModelTurnRequest): Promise<ModelTurnResponse> {
      const next = plan[stepIndex];
      stepIndex += 1;
      if (next) {
        return {
          content: JSON.stringify({
            type: "tool_call",
            tool: next.tool,
            args: next.args,
            reason: next.reason,
          }),
          usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        };
      }

      const { runTestsReceiptId, readReceiptByPath } = parseRecordedReceipts(request.messages);
      const report = buildScriptedFinalReport(
        seedId,
        runTestsReceiptId ?? "missing-repro-receipt",
        readReceiptByPath,
      );
      return {
        content: JSON.stringify({ type: "final", report }),
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      };
    },
  };
}
