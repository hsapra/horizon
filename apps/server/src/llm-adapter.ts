import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CrewModelTier } from "@horizon/core";
import type { LlmChatRequest, LlmChatResponse } from "@horizon/proxy";
import { openClaudeToolBridge } from "./claude-tool-bridge.js";
import { apiToolOptions, readApiToolCall } from "./native-api-tools.js";
import type { NativeTool } from "./native-tools.js";

const execFileAsync = promisify(execFile);
const claudePrint = ["-p", "--output-format", "json", "--no-session-persistence", "--tools", ""];

function runClaudeCli(
  bin: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  options: { turnEnv?: NodeJS.ProcessEnv; isolated?: { env: NodeJS.ProcessEnv; cwd: string } },
): Promise<ClaudeCliJson> {
  const { turnEnv, isolated } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      ...(turnEnv ? { env: { ...process.env, ...turnEnv } } : {}),
      ...isolated,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalOut = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      done(() => reject(new Error(`CLI timed out after ${Math.round(timeoutMs / 1000)}s`)));
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      totalOut += chunk.length;
      if (totalOut <= 2 * 1024 * 1024) {
        outChunks.push(chunk);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errChunks.length < 32) {
        errChunks.push(chunk);
      }
    });
    child.on("error", (err) => done(() => reject(err)));
    child.on("close", (code) => {
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8").trim();
      // A one-step MCP turn ends after tool_use, before the CLI can start its
      // own follow-up. Claude reports this boundary with exit 1 and usage.
      try {
        const parsed = JSON.parse(stdout) as ClaudeCliJson;
        // A failed print turn (including a budget overrun) can still carry a bill.
        if (isolated) {
          done(() => resolve(code === 0 ? parsed : { ...parsed, is_error: true }));
          return;
        }
        const turnLimit =
          turnEnv &&
          code === 1 &&
          parsed.subtype === "error_max_turns" &&
          parsed.stop_reason === "tool_use";
        if ((code === 0 && !parsed.is_error) || turnLimit) {
          done(() => resolve(parsed));
          return;
        }
      } catch {
        // Never include model output or the temporary bearer in diagnostics.
      }
      done(() =>
        reject(
          new Error(
            (!turnEnv && !isolated && stderr) ||
              `Claude CLI returned no usable result (exit ${code ?? "unknown"})`,
          ),
        ),
      );
    });
    child.stdin.on("error", (err) => done(() => reject(err)));
    child.stdin.end(stdinText, "utf8");
  });
}

function resolveCliBin(binary: string): string {
  const home = homedir();
  for (const dir of [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".npm-global", "bin"),
  ]) {
    const candidate = join(dir, binary);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return binary;
}

export class LiveModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveModelUnavailableError";
  }
}

export const REASONING_EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface ModelSelection {
  readonly provider: "anthropic" | "openai" | "gemini" | "ollama" | "openrouter";
  readonly mode: "cli" | "api_key" | "local";
  readonly model?: string;
  readonly reasoningEffort?: ReasoningEffort;
  readonly speedMode?: "standard" | "fast";
}

export interface OrgModelConfig extends ModelSelection {
  readonly monthlyCapUsd: number;
  readonly wikiModel?: ModelSelection;
}

export function resolveWikiModelConfig(config: OrgModelConfig): OrgModelConfig {
  if (!config.wikiModel) {
    return config;
  }
  return {
    ...config.wikiModel,
    monthlyCapUsd: config.monthlyCapUsd,
  };
}

export const DEFAULT_ORG_MODEL: OrgModelConfig = {
  provider: "anthropic",
  mode: "cli",
  model: "sonnet",
  monthlyCapUsd: 500,
};

export interface FleetModelRouting {
  readonly lead: string;
  readonly specialist: string;
  readonly fast: string;
}

/**
 * Maps a crew's chosen capability tier (`economy` | `balanced` | `frontier`) onto concrete
 * models for the org's connected provider so lead planning, specialist execution, and fast
 * checks automatically balance quality against budget.
 */
export function resolveFleetModels(
  config: OrgModelConfig,
  tier: CrewModelTier = "balanced",
): FleetModelRouting {
  if (config.provider === "anthropic") {
    const cli = config.mode === "cli";
    const opus = cli ? "opus" : "claude-opus-4-6";
    const sonnet = cli ? "sonnet" : "claude-sonnet-4-6";
    const haiku = cli ? "haiku" : "claude-haiku-4-5";
    if (tier === "frontier") {
      return { lead: opus, specialist: sonnet, fast: haiku };
    }
    if (tier === "economy") {
      return { lead: sonnet, specialist: haiku, fast: haiku };
    }
    return { lead: sonnet, specialist: sonnet, fast: haiku };
  }
  if (config.provider === "openai") {
    if (config.mode === "cli") {
      const selected = config.model?.trim();
      if (tier === "economy") {
        return {
          lead: selected || "gpt-6-luna",
          specialist: "gpt-6-luna",
          fast: "gpt-6-luna",
        };
      }
      return {
        lead: selected || "gpt-6.3-astra",
        specialist: selected || "gpt-6.2-sol",
        fast: "gpt-6-luna",
      };
    }
    if (tier === "frontier") {
      return { lead: "gpt-4.1", specialist: "gpt-4.1", fast: "gpt-4o-mini" };
    }
    if (tier === "economy") {
      return { lead: "gpt-4o", specialist: "gpt-4o-mini", fast: "gpt-4o-mini" };
    }
    return { lead: "gpt-4.1", specialist: "gpt-4o", fast: "gpt-4o-mini" };
  }
  if (config.provider === "gemini") {
    if (config.mode === "cli") {
      const selected = config.model?.trim();
      if (tier === "frontier") {
        return {
          lead: selected || "gemini-4-neon-high",
          specialist: "gemini-4-carbon-medium",
          fast: "gemini-4-hydrogen-low",
        };
      }
      if (tier === "economy") {
        return {
          lead: selected || "gemini-4-carbon-low",
          specialist: "gemini-4-hydrogen-low",
          fast: "gemini-4-hydrogen-low",
        };
      }
      return {
        lead: selected || "gemini-4-carbon-medium",
        specialist: selected || "gemini-4-carbon-medium",
        fast: "gemini-4-hydrogen-low",
      };
    }
    if (tier === "frontier") {
      return { lead: "gemini-2.5-pro", specialist: "gemini-2.5-pro", fast: "gemini-2.5-flash" };
    }
    if (tier === "economy") {
      return { lead: "gemini-2.5-flash", specialist: "gemini-2.5-flash", fast: "gemini-2.5-flash" };
    }
    return { lead: "gemini-2.5-pro", specialist: "gemini-2.5-flash", fast: "gemini-2.5-flash" };
  }
  if (config.provider === "openrouter") {
    if (tier === "frontier") {
      return {
        lead: "anthropic/claude-opus-4-6",
        specialist: "anthropic/claude-sonnet-4-6",
        fast: "anthropic/claude-haiku-4-5",
      };
    }
    if (tier === "economy") {
      return {
        lead: "anthropic/claude-sonnet-4-6",
        specialist: "anthropic/claude-haiku-4-5",
        fast: "anthropic/claude-haiku-4-5",
      };
    }
    return {
      lead: "anthropic/claude-sonnet-4-6",
      specialist: "anthropic/claude-sonnet-4-6",
      fast: "anthropic/claude-haiku-4-5",
    };
  }
  const base = config.model || "qwen2.5-coder:14b";
  return { lead: base, specialist: base, fast: base };
}

interface AgyCliJson {
  readonly response?: string;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
  };
}

interface ClaudeCliJson {
  readonly subtype?: string;
  readonly stop_reason?: string;
  readonly is_error?: boolean;
  readonly result?: string;
  readonly structured_output?: unknown;
  readonly total_cost_usd?: number;
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number };
}

const TOOL_BLOCKERS_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "array",
  items: {
    type: "object",
    required: ["tool"],
    properties: {
      tool: { type: "string" },
      receiptSeq: { type: "integer" },
    },
  },
};

/**
 * JSON Schema for Horizon Lead Orchestrator turns (`tool_call` or `final`).
 * Passed to providers supporting native schema enforcement (e.g. Claude CLI `--json-schema`).
 */
export const LEAD_STEP_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  required: ["type"],
  properties: {
    type: { type: "string", enum: ["tool_call", "final"] },
    tool: { type: "string" },
    args: { type: "object" },
    reason: { type: "string" },
    status: { type: "string", enum: ["progressed", "waiting", "needs_human_input", "blocked"] },
    action: { type: "string" },
    summary: { type: "string" },
    overallProgress: { type: "string" },
    nextMilestone: { type: "string" },
    planUpdate: { type: "string" },
    memoryUpdate: { type: "string" },
    nextCheckSeconds: { type: "number" },
    inboxQuestion: { type: "string" },
    kpiReadings: {
      type: "array",
      items: {
        type: "object",
        required: ["label", "value", "evidence"],
        properties: {
          label: { type: "string" },
          value: { type: "number" },
          evidence: { type: "string" },
          display: { type: "string" },
        },
      },
    },
    toolBlockers: TOOL_BLOCKERS_SCHEMA,
  },
};

/**
 * JSON Schema for Horizon delegated worker turns (`tool_call` or `final`).
 */
export const WORKER_STEP_JSON_SCHEMA: Readonly<Record<string, unknown>> = {
  type: "object",
  required: ["type"],
  properties: {
    type: { type: "string", enum: ["tool_call", "final"] },
    tool: { type: "string" },
    args: { type: "object" },
    reason: { type: "string" },
    summary: { type: "string" },
    output: { type: "string" },
    verdict: { type: "string", enum: ["pass", "fail"] },
    findings: { type: "array", items: { type: "string" } },
    toolBlockers: TOOL_BLOCKERS_SCHEMA,
  },
};

/**
 * Structurally bounds arbitrary JSON tool results without slicing mid-object.
 * Large arrays are capped with `{ items, totalCount, truncated: true }` and long strings trimmed cleanly.
 */
export function boundJsonValue(
  value: unknown,
  maxArrayItems = 30,
  maxStringChars = 1_200,
  depth = 0,
): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value.length <= maxStringChars
      ? value
      : `${value.slice(0, maxStringChars)}… (${value.length - maxStringChars} chars omitted)`;
  }
  if (depth >= 5) {
    return "[nested]";
  }
  if (Array.isArray(value)) {
    const items = value
      .slice(0, maxArrayItems)
      .map((item) => boundJsonValue(item, maxArrayItems, maxStringChars, depth + 1));
    return value.length > maxArrayItems
      ? { items, totalCount: value.length, truncated: true }
      : items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = boundJsonValue(v, maxArrayItems, maxStringChars, depth + 1);
    }
    return out;
  }
  return String(value);
}

function splitSystemMessages(messages: LlmChatRequest["messages"]): {
  readonly system: string;
  readonly turns: readonly { readonly role: string; readonly content: string }[];
} {
  const sysParts: string[] = [];
  const turns: { readonly role: string; readonly content: string }[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      sysParts.push(m.content);
    } else {
      turns.push(m);
    }
  }
  return {
    system:
      sysParts.join("\n\n").trim() ||
      "You are a Horizon crew agent. Output strictly valid JSON when requested.",
    turns,
  };
}

export function resolveWriterModel(config: OrgModelConfig): string | undefined {
  if (config.provider === "anthropic") {
    return config.mode === "cli" ? "opus" : "claude-opus-4-6";
  }
  if (config.provider === "openrouter") {
    return "anthropic/claude-opus-4-6";
  }
  if (config.provider === "openai") {
    return config.mode === "cli" ? config.model || "gpt-6.3-astra" : "gpt-4.1";
  }
  if (config.provider === "gemini") {
    return config.mode === "cli" ? config.model || "gemini-4-neon-high" : "gemini-2.5-pro";
  }
  return config.model;
}

// Keep the exact selection in the operation hash as well as the CLI arguments.
export function goalModelSelection(config: OrgModelConfig) {
  const reasoningEffort = config.speedMode === "fast" ? "low" : config.reasoningEffort;
  return { model: config.model?.trim() || "sonnet", reasoningEffort };
}

/** A single subscription turn. LiveModelUnavailableError means no inference was dispatched. */
export async function invokeGoalModel(
  config: OrgModelConfig,
  request: LlmChatRequest,
): Promise<LlmChatResponse> {
  const { model, reasoningEffort } = goalModelSelection(config);
  const cap = request.estimatedMaxCostUsd;
  if (
    config.provider !== "anthropic" ||
    config.mode !== "cli" ||
    (reasoningEffort !== undefined && !REASONING_EFFORTS.includes(reasoningEffort)) ||
    !/^[a-z0-9][a-z0-9.-]*(?:\[1m\])?$/i.test(model)
  ) {
    throw new LiveModelUnavailableError("Measured goals require a Claude CLI subscription.");
  }
  const { system, turns } = splitSystemMessages(request.messages);
  const prompt = turns.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`).join("\n\n");
  if (
    !Number.isFinite(cap) ||
    cap <= 0 ||
    !prompt ||
    Buffer.byteLength(prompt) + Buffer.byteLength(system) > 65_536
  ) {
    throw new LiveModelUnavailableError("Invalid goal model budget or prompt size.");
  }

  // Managed hooks survive both safe mode and disableAllHooks.
  const policyDir =
    process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code";
  if (
    !["darwin", "linux"].includes(process.platform) ||
    ["managed-settings.json", "managed-settings.d", "managed-mcp.json"].some((file) =>
      existsSync(join(policyDir, file)),
    ) ||
    [
      "/Library/Managed Preferences",
      join("/Library/Managed Preferences", process.env.USER ?? ""),
    ].some((dir) => existsSync(join(dir, "com.anthropic.claudecode.plist")))
  ) {
    throw new LiveModelUnavailableError("Measured goals require an unmanaged local Claude CLI.");
  }

  // --bare disables subscription auth. Allow only the home/keychain identity through.
  const bin = resolveCliBin("claude");
  const cwd = await mkdtemp(join(tmpdir(), "horizon-goal-"));
  const isolated = {
    cwd,
    env: {
      HOME: homedir(),
      USER: process.env.USER,
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "2048",
    },
  };
  const flags = [
    "--safe-mode",
    "--restricted",
    "--setting-sources",
    "",
    "--settings",
    '{"disableAllHooks":true}',
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--no-chrome",
    "--permission-mode",
    "dontAsk",
    "--permission-prompts",
    "none",
  ];
  try {
    const auth = await execFileAsync(bin, [...flags, "auth", "status", "--json"], {
      ...isolated,
      timeout: 10_000,
      maxBuffer: 65_536,
    })
      .then(({ stdout }) => JSON.parse(stdout))
      .catch(() => null);
    if (
      auth?.loggedIn !== true ||
      auth.authMethod !== "claude.ai" ||
      auth.apiProvider !== "firstParty" ||
      !["pro", "max"].includes(auth.subscriptionType)
    ) {
      throw new LiveModelUnavailableError("Sign in to Claude CLI with a Pro or Max subscription.");
    }
    const result = await runClaudeCli(
      bin,
      [
        ...flags,
        ...claudePrint,
        "--disallowedTools",
        "mcp__*",
        "--max-turns",
        "1",
        "--max-budget-usd",
        String(cap),
        "--model",
        model,
        ...(reasoningEffort ? ["--effort", reasoningEffort] : []),
        "--system-prompt",
        system,
      ],
      prompt,
      120_000,
      { isolated },
    ).catch(() => {
      throw new Error("Claude CLI did not provide a usable receipt.");
    });
    return goalTurnReceipt(result);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function goalTurnReceipt(result: ClaudeCliJson): LlmChatResponse {
  const { total_cost_usd: actualCostUsd, usage } = result;
  const inputTokens = usage?.input_tokens;
  const outputTokens = usage?.output_tokens;
  if (
    typeof actualCostUsd !== "number" ||
    !Number.isFinite(actualCostUsd) ||
    actualCostUsd < 0 ||
    typeof inputTokens !== "number" ||
    !Number.isSafeInteger(inputTokens) ||
    inputTokens < 0 ||
    typeof outputTokens !== "number" ||
    !Number.isSafeInteger(outputTokens) ||
    outputTokens < 0
  ) {
    throw new Error("Claude CLI returned incomplete usage.");
  }
  const content =
    !result.is_error &&
    result.subtype === "success" &&
    result.stop_reason !== "max_tokens" &&
    typeof result.result === "string"
      ? result.result.trim()
      : "";
  return {
    content,
    actualCostUsd,
    inputTokens,
    outputTokens,
    ...(!content ? { toolError: "Claude CLI did not complete the goal turn." } : {}),
  };
}

/**
 * Unified host-side model adapter used by `@horizon/proxy`, crew runs, and Meta-Loops.
 * Honors `role: "system"` uniformly across local CLI (`claude`), local Ollama,
 * and direct HTTP API keys (`anthropic`, `openai`, `openrouter`), with a deterministic
 * offline fallback for headless unit tests.
 */
export async function invokeOrgModel(
  config: OrgModelConfig,
  request: LlmChatRequest,
  options?: {
    readonly fetchImpl?: typeof fetch;
    readonly allowLiveCli?: boolean;
    readonly apiKey?: string;
    readonly modelOverride?: string;
    readonly expectJson?: boolean;
    readonly jsonSchema?: Readonly<Record<string, unknown>>;
    readonly nativeTools?: readonly NativeTool[];
  },
): Promise<LlmChatResponse> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const { system, turns } = splitSystemMessages(request.messages);
  const wantJson = Boolean(options?.expectJson || options?.jsonSchema);

  if (config.provider === "ollama" || config.mode === "local") {
    const model = options?.modelOverride || config.model || request.model || "qwen2.5-coder:14b";
    try {
      const res = await fetchImpl("http://127.0.0.1:11434/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages: request.messages,
          stream: false,
          ...(wantJson ? { format: "json" } : {}),
        }),
        signal: AbortSignal.timeout(45_000),
      });
      if (res.ok) {
        const body = (await res.json()) as { message?: { content?: string } };
        return {
          content: (body.message?.content ?? "").trim(),
          actualCostUsd: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
      }
    } catch {
      // Fall through cleanly.
    }
  }

  const tools = options?.nativeTools;
  if (config.mode === "api_key" && tools?.length && !options?.apiKey) {
    throw new LiveModelUnavailableError(`Missing API key for ${config.provider} tool turn`);
  }
  if (config.mode === "api_key" && options?.apiKey) {
    const toolOptions = apiToolOptions(config.provider, tools);
    const jsonMode = wantJson && !tools?.length;
    // Native turns must never reinterpret prose as a command. The runner
    // meters a malformed reply and applies its existing bounded parse retry.
    const action = (body: unknown): string | undefined => {
      if (!tools?.length) return undefined;
      try {
        return readApiToolCall(config.provider, body, tools) ?? "{}";
      } catch {
        return "{}";
      }
    };
    let httpStatus: number | undefined;
    try {
      if (config.provider === "anthropic") {
        const res = await fetchImpl("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": options.apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model: options?.modelOverride || config.model || "claude-haiku-4-5",
            max_tokens: 2048,
            system,
            ...toolOptions,
            messages: turns.map((m) => ({
              role: m.role === "assistant" ? "assistant" : "user",
              content: m.content,
            })),
          }),
          signal: AbortSignal.timeout(60_000),
        });
        httpStatus = res.status;
        if (res.ok) {
          const body = (await res.json()) as {
            content?: { type?: string; text?: string }[];
            usage?: { input_tokens?: number; output_tokens?: number };
          };
          const text =
            action(body) ??
            (body.content ?? [])
              .filter((b) => b.type === "text" && typeof b.text === "string")
              .map((b) => b.text)
              .join("\n");
          const inputTokens = body.usage?.input_tokens ?? 0;
          const outputTokens = body.usage?.output_tokens ?? 0;
          return {
            content: text.trim(),
            actualCostUsd: Number(((inputTokens * 1 + outputTokens * 5) / 1_000_000).toFixed(5)),
            inputTokens,
            outputTokens,
          };
        }
      } else if (config.provider === "gemini") {
        const model = options?.modelOverride || config.model || "gemini-2.5-flash";
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(options.apiKey)}`;
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: turns.map((m) => ({
              role: m.role === "assistant" ? "model" : "user",
              parts: [{ text: m.content }],
            })),
            ...toolOptions,
            ...(jsonMode ? { generationConfig: { responseMimeType: "application/json" } } : {}),
          }),
          signal: AbortSignal.timeout(60_000),
        });
        httpStatus = res.status;
        if (res.ok) {
          const body = (await res.json()) as {
            candidates?: { content?: { parts?: { text?: string }[] } }[];
            usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
          };
          const text =
            action(body) ??
            (body.candidates?.[0]?.content?.parts ?? [])
              .map((p) => p.text ?? "")
              .join("\n")
              .trim();
          const inputTokens = body.usageMetadata?.promptTokenCount ?? 0;
          const outputTokens = body.usageMetadata?.candidatesTokenCount ?? 0;
          return {
            content: text,
            actualCostUsd: Number(
              ((inputTokens * 0.3 + outputTokens * 2.5) / 1_000_000).toFixed(5),
            ),
            inputTokens,
            outputTokens,
          };
        }
      } else if (config.provider === "openai" || config.provider === "openrouter") {
        const endpoint =
          config.provider === "openrouter"
            ? "https://openrouter.ai/api/v1/chat/completions"
            : "https://api.openai.com/v1/chat/completions";
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
          },
          body: JSON.stringify({
            model:
              options?.modelOverride ||
              config.model ||
              (config.provider === "openrouter" ? "anthropic/claude-haiku-4-5" : "gpt-4o-mini"),
            messages: [{ role: "system", content: system }, ...turns],
            ...toolOptions,
            ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
          }),
          signal: AbortSignal.timeout(60_000),
        });
        httpStatus = res.status;
        if (res.ok) {
          const body = (await res.json()) as {
            choices?: { message?: { content?: string } }[];
            usage?: { prompt_tokens?: number; completion_tokens?: number };
          };
          const inputTokens = body.usage?.prompt_tokens ?? 0;
          const outputTokens = body.usage?.completion_tokens ?? 0;
          return {
            content: action(body) ?? (body.choices?.[0]?.message?.content ?? "").trim(),
            actualCostUsd: Number(((inputTokens * 1 + outputTokens * 4) / 1_000_000).toFixed(5)),
            inputTokens,
            outputTokens,
          };
        }
      }
    } catch {
      // Keep provider headers, credentials and response payloads out of errors.
    }
    if (tools?.length) {
      throw new LiveModelUnavailableError(
        `No usable ${config.provider} tool response${httpStatus ? ` (HTTP ${httpStatus})` : ""}`,
      );
    }
  }

  if (config.provider === "openai" && config.mode === "cli" && options?.allowLiveCli) {
    const prompt = `[SYSTEM]\n${system}\n\n${turns.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`).join("\n\n")}`;
    const model =
      options?.modelOverride ||
      config.model ||
      (request.model !== "default" ? request.model : undefined);
    const rawEffort = config.speedMode === "fast" ? "low" : config.reasoningEffort;
    const effort = rawEffort && REASONING_EFFORTS.includes(rawEffort) ? rawEffort : undefined;
    const args = [
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--sandbox",
      "read-only",
      "--json",
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
      "-",
    ];
    const timeoutMs =
      effort !== undefined && effort !== "low" && effort !== "medium" ? 300_000 : 120_000;
    try {
      const run = execFileAsync(resolveCliBin("codex"), args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
      });
      run.child.stdin?.end(prompt, "utf8");
      const { stdout } = await run;
      let content = "";
      let inputTokens = 0;
      let outputTokens = 0;
      for (const line of stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) {
          continue;
        }
        try {
          const evt = JSON.parse(trimmed) as {
            type?: string;
            item?: { type?: string; text?: string };
            usage?: { input_tokens?: number; output_tokens?: number };
          };
          if (
            evt.type === "item.completed" &&
            evt.item?.type === "agent_message" &&
            typeof evt.item.text === "string"
          ) {
            content = evt.item.text;
          } else if (evt.type === "turn.completed" && evt.usage) {
            inputTokens = evt.usage.input_tokens ?? inputTokens;
            outputTokens = evt.usage.output_tokens ?? outputTokens;
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
      if (content.trim()) {
        return {
          content: content.trim(),
          actualCostUsd: 0,
          inputTokens,
          outputTokens,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LiveModelUnavailableError(`Codex CLI call failed: ${msg}`);
    }
    throw new LiveModelUnavailableError("Codex CLI returned no usable agent message");
  }

  if (config.provider === "gemini" && config.mode === "cli" && options?.allowLiveCli) {
    const prompt = `[SYSTEM]\n${system}\n\n${turns.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`).join("\n\n")}`;
    const model =
      options?.modelOverride ||
      config.model ||
      (request.model !== "default" ? request.model : undefined);
    const effort = config.speedMode === "fast" ? "low" : config.reasoningEffort;
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--disable-slash-commands",
      ...(model ? ["--model", model] : []),
      ...(effort ? ["--effort", effort] : []),
    ];
    try {
      const { stdout } = await execFileAsync(resolveCliBin("agy"), args, {
        timeout: 90_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const jsonLine = stdout
        .trim()
        .split("\n")
        .reverse()
        .find((l) => l.trim().startsWith("{"));
      if (jsonLine) {
        const parsed = JSON.parse(jsonLine) as AgyCliJson;
        return {
          content: (parsed.response ?? "").trim(),
          actualCostUsd: 0,
          inputTokens: parsed.usage?.input_tokens ?? 0,
          outputTokens: parsed.usage?.output_tokens ?? 0,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LiveModelUnavailableError(`Antigravity CLI (agy) call failed: ${msg}`);
    }
    throw new LiveModelUnavailableError("Antigravity CLI (agy) returned no valid JSON output");
  }

  if (config.provider === "anthropic" && config.mode === "cli" && options?.allowLiveCli) {
    const prompt = turns.map((m) => `[${m.role.toUpperCase()}]\n${m.content}`).join("\n\n");
    const model =
      options?.modelOverride ||
      config.model ||
      (request.model !== "default" ? request.model : "haiku");
    const effort = config.speedMode === "fast" ? "low" : config.reasoningEffort;
    const args = [
      ...claudePrint,
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--system-prompt",
      system,
      model,
      ...(effort ? ["--effort", effort] : []),
      ...(!tools?.length && options?.jsonSchema
        ? ["--json-schema", JSON.stringify(options.jsonSchema)]
        : []),
    ];
    const timeoutMs =
      model.includes("opus") || (effort !== undefined && effort !== "low" && effort !== "medium")
        ? 300_000
        : 120_000;
    const bridge = tools?.length ? await openClaudeToolBridge(tools) : undefined;
    try {
      if (bridge) args.push(...bridge.args);
      const parsed = await runClaudeCli(resolveCliBin("claude"), args, prompt, timeoutMs, {
        turnEnv: bridge?.env,
      });
      const structured =
        parsed.structured_output && typeof parsed.structured_output === "object"
          ? JSON.stringify(parsed.structured_output)
          : "";
      return {
        content: bridge ? (bridge.action() ?? "{}") : structured || (parsed.result ?? "").trim(),
        actualCostUsd: typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : 0.01,
        inputTokens: parsed.usage?.input_tokens ?? 0,
        outputTokens: parsed.usage?.output_tokens ?? 0,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new LiveModelUnavailableError(`Claude CLI call failed: ${msg}`);
    } finally {
      bridge?.close();
    }
  }

  if (options?.allowLiveCli) {
    throw new LiveModelUnavailableError(
      `Configured provider "${config.provider}" (${config.mode}) failed to respond`,
    );
  }

  return {
    content: JSON.stringify({
      type: "final",
      status: "progressed",
      action: "advance_goal",
      summary: "Evaluated crew state and completed next planned step.",
      nextCheckSeconds: 120,
    }),
    actualCostUsd: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
}
