import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { LlmChatRequest, LlmChatResponse } from "@horizon/proxy";

const execFileAsync = promisify(execFile);

interface ClaudeJsonOutput {
  readonly result?: string;
  readonly total_cost_usd?: number;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
  };
}

/**
 * Builds isolated CLI argv for host-managed `claude` completion turns:
 * `--tools ""` disables built-in tools and `--strict-mcp-config` (with no `--mcp-config`)
 * blocks host/plugin MCP servers so execution stays inside Horizon's host boundary.
 */
export function buildLocalClaudeCliArgs(request: LlmChatRequest): string[] {
  const prompt = request.messages
    .map((m) => `[${m.role.toUpperCase()}]\n${m.content}`)
    .join("\n\n");

  const args = [
    "-p",
    prompt,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--setting-sources",
    "",
    "--tools",
    "",
    "--strict-mcp-config",
    "--system-prompt",
    "You are a concise, precise Horizon crew agent. Follow output format instructions strictly.",
  ];
  if (request.model && request.model !== "default") {
    args.push("--model", request.model);
  }
  return args;
}

/**
 * Isolated host-side adapter invoking the local authenticated `claude` CLI in pure
 * completion mode (`--tools ""` and `--strict-mcp-config` keep execution inside Horizon's boundary).
 */
export async function callLocalClaudeCli(request: LlmChatRequest): Promise<LlmChatResponse> {
  const args = buildLocalClaudeCliArgs(request);

  const { stdout } = await execFileAsync("claude", args, {
    timeout: 90_000,
    maxBuffer: 4 * 1024 * 1024,
  });

  const parsed = JSON.parse(stdout) as ClaudeJsonOutput;
  return {
    content: (parsed.result ?? "").trim(),
    actualCostUsd: typeof parsed.total_cost_usd === "number" ? parsed.total_cost_usd : 0.01,
    inputTokens: parsed.usage?.input_tokens ?? 0,
    outputTokens: parsed.usage?.output_tokens ?? 0,
  };
}
