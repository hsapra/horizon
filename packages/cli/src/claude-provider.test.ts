import type { LlmChatRequest } from "@horizon/proxy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callLocalClaudeCli } from "./claude-provider.js";

type ExecCallback = (error: Error | null, result?: { stdout: string; stderr: string }) => void;
type ExecInvocation = [string, string[], { timeout: number; maxBuffer: number }, ExecCallback];

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock("node:child_process", () => ({
  execFile: (...invocation: ExecInvocation) => execFileMock(...invocation),
}));

function respondWith(payload: unknown): void {
  execFileMock.mockImplementation((...[, , , callback]: ExecInvocation) => {
    callback(null, {
      stdout: typeof payload === "string" ? payload : JSON.stringify(payload),
      stderr: "",
    });
  });
}

function lastInvocation(): {
  file: string;
  args: string[];
  options: { timeout: number; maxBuffer: number };
} {
  const call = execFileMock.mock.calls.at(-1) as ExecInvocation | undefined;
  if (!call) {
    throw new Error("execFile was not called");
  }
  return { file: call[0], args: call[1], options: call[2] };
}

const baseRequest: LlmChatRequest = {
  model: "default",
  estimatedMaxCostUsd: 0.5,
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "hello" },
  ],
};

describe("callLocalClaudeCli", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("runs the claude CLI in tool-less JSON completion mode with a role-labelled prompt", async () => {
    respondWith({
      result: "  hi there \n",
      total_cost_usd: 0.042,
      usage: { input_tokens: 12, output_tokens: 3 },
    });

    const response = await callLocalClaudeCli(baseRequest);

    const { file, args, options } = lastInvocation();
    expect(file).toBe("claude");
    expect(args.slice(0, 2)).toEqual(["-p", "[SYSTEM]\nbe brief\n\n[USER]\nhello"]);
    expect(args).toContain("--no-session-persistence");
    expect(args[args.indexOf("--output-format") + 1]).toBe("json");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--setting-sources") + 1]).toBe("");
    expect(options).toEqual({ timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
    expect(response).toEqual({
      content: "hi there",
      actualCostUsd: 0.042,
      inputTokens: 12,
      outputTokens: 3,
    });
  });

  it("omits --model for the default model and passes explicit models through", async () => {
    respondWith({ result: "ok" });

    await callLocalClaudeCli(baseRequest);
    expect(lastInvocation().args).not.toContain("--model");

    await callLocalClaudeCli({ ...baseRequest, model: "sonnet" });
    const { args } = lastInvocation();
    expect(args[args.indexOf("--model") + 1]).toBe("sonnet");
  });

  it("falls back to a nominal cost, zero tokens and empty content when the CLI omits them", async () => {
    respondWith({});

    await expect(callLocalClaudeCli(baseRequest)).resolves.toEqual({
      content: "",
      actualCostUsd: 0.01,
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("rejects when the CLI prints non-JSON output", async () => {
    respondWith("not json");

    await expect(callLocalClaudeCli(baseRequest)).rejects.toThrow(SyntaxError);
  });

  it("propagates CLI execution failures", async () => {
    execFileMock.mockImplementation((...[, , , callback]: ExecInvocation) => {
      callback(new Error("spawn claude ENOENT"));
    });

    await expect(callLocalClaudeCli(baseRequest)).rejects.toThrow("spawn claude ENOENT");
  });
});
