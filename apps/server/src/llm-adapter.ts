import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { LlmChatRequest, LlmChatResponse } from "@horizon/proxy";
import { reconcileGoalCharge } from "@horizon/runtime";
import { openClaudeToolBridge } from "./claude-tool-bridge.js";
import { resolveCliExecutable } from "./cli-executable.js";
import { apiToolOptions, readApiToolCall } from "./native-api-tools.js";
import type { NativeTool } from "./native-tools.js";

const execFileAsync = promisify(execFile);
const claudePrint = ["-p", "--output-format", "json", "--no-session-persistence", "--tools", ""];

function runClaudeCli(
  bin: string,
  args: readonly string[],
  stdinText: string,
  timeoutMs: number,
  options: {
    turnEnv?: NodeJS.ProcessEnv;
    isolated?: { env: NodeJS.ProcessEnv; cwd: string };
    signal?: AbortSignal;
  },
): Promise<ClaudeCliJson> {
  const { turnEnv, isolated, signal } = options;
  if (signal?.aborted) {
    return Promise.reject(new Error("CLI request aborted"));
  }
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
    const onAbort = () => {
      child.kill("SIGTERM");
      done(() => reject(new Error("CLI request aborted")));
    };
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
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

// npm launchers need Node even when the sanitized PATH has no node binary.
// Use the running host's Node without adding the install directory to PATH.
function isolatedClaude() {
  try {
    const bin = resolveCliExecutable("claude");
    const fd = openSync(bin, "r");
    try {
      const header = Buffer.alloc(32);
      readSync(fd, header);
      return /^#!\/usr\/bin\/env node\r?\n/.test(header.toString())
        ? { bin: process.execPath, prefix: [bin] }
        : { bin, prefix: [] };
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new LiveModelUnavailableError("Install Claude CLI on the host before starting a goal.");
  }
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
}

export const DEFAULT_ORG_MODEL: OrgModelConfig = {
  provider: "anthropic",
  mode: "cli",
  model: "sonnet",
  monthlyCapUsd: 500,
};

interface AgyCliJson {
  readonly response?: string;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
  };
}

interface ClaudeCliJson {
  readonly type?: string;
  readonly uuid?: string;
  readonly subtype?: string;
  readonly stop_reason?: string;
  readonly is_error?: boolean;
  readonly num_turns?: number;
  readonly duration_ms?: number;
  readonly duration_api_ms?: number;
  readonly result?: string;
  readonly structured_output?: unknown;
  readonly total_cost_usd?: number;
  readonly usage?: { readonly input_tokens?: number; readonly output_tokens?: number };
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
  const { bin, prefix } = isolatedClaude();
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
    ...prefix,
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

function goalTurnReceipt(result: ClaudeCliJson) {
  const { total_cost_usd: actualCostUsd, usage } = result;
  const inputTokens = usage?.input_tokens;
  const outputTokens = usage?.output_tokens;
  const count = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (
    typeof actualCostUsd !== "number" ||
    !Number.isFinite(actualCostUsd) ||
    actualCostUsd < 0 ||
    !count(inputTokens) ||
    !count(outputTokens)
  ) {
    throw new Error("Claude CLI returned incomplete usage.");
  }
  // One billed dispatch can contain several CLI turns. Keep only bounded
  // metadata in the host receipt, never the provider's error text.
  const countersValid = [result.num_turns, result.duration_ms, result.duration_api_ms].every(
    (n) => n === undefined || count(n),
  );
  const stopReason = [
    "end_turn",
    "stop_sequence",
    "max_tokens",
    "tool_use",
    "pause_turn",
    "refusal",
    "model_context_window_exceeded",
  ].find((reason) => reason === result.stop_reason);
  const cliSubtype = [
    "success",
    "error_max_turns",
    "error_max_budget_usd",
    "error_during_execution",
  ].find((subtype) => subtype === result.subtype);
  const content =
    countersValid &&
    (result.is_error === undefined || result.is_error === false) &&
    cliSubtype === "success" &&
    (result.stop_reason === undefined ||
      stopReason === "end_turn" ||
      stopReason === "stop_sequence") &&
    typeof result.result === "string"
      ? result.result.trim()
      : "";
  return {
    content,
    actualCostUsd,
    inputTokens,
    outputTokens,
    evidenceRef:
      result.type === "result" &&
      typeof result.uuid === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(result.uuid)
        ? `sha256:${createHash("sha256").update(result.uuid).digest("hex")}`
        : undefined,
    cliSubtype,
    stopReason,
    cliError: typeof result.is_error === "boolean" ? result.is_error : undefined,
    ...(countersValid && {
      cliTurns: result.num_turns,
      durationMs: result.duration_ms,
      apiDurationMs: result.duration_api_ms,
    }),
    ...(!content ? { toolError: "Claude CLI did not complete the goal turn." } : {}),
  };
}

// Offline only. The database operator must verify provenance and the request
// binding independently. A CLI result UUID deduplicates a bill, it does not sign it.
export function reconcileClaudeCharge(
  path: string,
  owner: string,
  id: string,
  key: string,
  inputHash: string,
  attestedJson: string,
) {
  let result:
    | ClaudeCliJson
    | Pick<
        ReturnType<typeof goalTurnReceipt>,
        "evidenceRef" | "actualCostUsd" | "inputTokens" | "outputTokens"
      >;
  try {
    result = JSON.parse(attestedJson);
  } catch {
    throw new Error("Invalid Claude result JSON.");
  }
  // A provider usage export can survive a lost CLI reply. Accept only the
  // normalized billing fields. The store validates amounts, binding and reuse.
  if (result && typeof result === "object" && "evidenceRef" in result) {
    const { actualCostUsd, inputTokens, outputTokens, evidenceRef, ...extra } = result;
    if (!evidenceRef || Object.keys(extra).length) throw new Error("Expected usage fields only.");
    return reconcileGoalCharge(
      path,
      owner,
      id,
      key,
      { actualCostUsd, inputTokens, outputTokens, content: "" },
      evidenceRef,
      inputHash,
    );
  }
  if (!result || typeof result !== "object" || !("type" in result) || result.type !== "result")
    throw new Error("Expected a Claude result envelope.");
  const { actualCostUsd, inputTokens, outputTokens, evidenceRef } = goalTurnReceipt(result);
  if (!evidenceRef) throw new Error("Missing or invalid Claude result UUID.");
  return reconcileGoalCharge(
    path,
    owner,
    id,
    key,
    { actualCostUsd, inputTokens, outputTokens, content: "" },
    evidenceRef,
    inputHash,
  );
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
    readonly signal?: AbortSignal;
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
      const run = execFileAsync(resolveCliExecutable("codex"), args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        ...(options?.signal ? { signal: options.signal } : {}),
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
      const { stdout } = await execFileAsync(resolveCliExecutable("agy"), args, {
        timeout: 90_000,
        maxBuffer: 2 * 1024 * 1024,
        ...(options?.signal ? { signal: options.signal } : {}),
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
      const parsed = await runClaudeCli(resolveCliExecutable("claude"), args, prompt, timeoutMs, {
        turnEnv: bridge?.env,
        ...(options?.signal ? { signal: options.signal } : {}),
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
