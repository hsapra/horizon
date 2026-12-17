import { describe, expect, it } from "vitest";
import { buildClaudeCliArgs, invokeOrgModel } from "./llm-adapter.js";

describe("Claude CLI provider boundary", () => {
  const sampleSchema = {
    type: "object",
    required: ["type"],
    properties: {
      type: { type: "string", enum: ["tool_call", "final"] },
      status: { type: "string" },
    },
  } as const;

  it("builds isolated argv with --strict-mcp-config and without --mcp-config", () => {
    const args = buildClaudeCliArgs({
      system: "Return strict JSON.",
      model: "sonnet",
      effort: "high",
      jsonSchema: sampleSchema,
    });

    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");

    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe("");

    const settingSourcesIdx = args.indexOf("--setting-sources");
    expect(settingSourcesIdx).toBeGreaterThan(-1);
    expect(args[settingSourcesIdx + 1]).toBe("");

    const schemaIdx = args.indexOf("--json-schema");
    expect(schemaIdx).toBeGreaterThan(-1);
    expect(args[schemaIdx + 1]).toBe(JSON.stringify(sampleSchema));

    const effortIdx = args.indexOf("--effort");
    expect(effortIdx).toBeGreaterThan(-1);
    expect(args[effortIdx + 1]).toBe("high");
  });

  it("passes isolated argv and preserves structured_output for host-managed Claude CLI turns", async () => {
    let capturedBin = "";
    let capturedArgs: readonly string[] = [];
    let capturedStdin = "";

    const res = await invokeOrgModel(
      {
        provider: "anthropic",
        mode: "cli",
        model: "sonnet",
        monthlyCapUsd: 100,
      },
      {
        model: "default",
        estimatedMaxCostUsd: 0.02,
        messages: [
          { role: "system", content: "You are a Horizon lead agent." },
          { role: "user", content: "Inspect repository status." },
        ],
      },
      {
        allowLiveCli: true,
        jsonSchema: sampleSchema,
        runCliImpl: async (bin, args, stdinText) => {
          capturedBin = bin;
          capturedArgs = args;
          capturedStdin = stdinText;
          return JSON.stringify({
            structured_output: { type: "final", status: "progressed" },
            total_cost_usd: 0.004,
            usage: { input_tokens: 120, output_tokens: 24 },
          });
        },
      },
    );

    expect(capturedBin).toContain("claude");
    expect(capturedArgs).toContain("--strict-mcp-config");
    expect(capturedArgs).not.toContain("--mcp-config");
    expect(capturedArgs).toContain("--json-schema");
    expect(capturedArgs[capturedArgs.indexOf("--tools") + 1]).toBe("");
    expect(capturedArgs[capturedArgs.indexOf("--setting-sources") + 1]).toBe("");
    expect(capturedStdin).toBe("[USER]\nInspect repository status.");

    expect(JSON.parse(res.content)).toEqual({ type: "final", status: "progressed" });
    expect(res.actualCostUsd).toBe(0.004);
    expect(res.inputTokens).toBe(120);
    expect(res.outputTokens).toBe(24);
  });

  it("keeps non-CLI api_key mode and offline replay path independent of the CLI runner", async () => {
    let cliCalls = 0;
    const spyRunCli = async () => {
      cliCalls += 1;
      return "{}";
    };

    const req = {
      model: "default",
      estimatedMaxCostUsd: 0.01,
      messages: [
        { role: "system" as const, content: "Return JSON." },
        { role: "user" as const, content: "Ping." },
      ],
    };

    const apiRes = await invokeOrgModel(
      {
        provider: "anthropic",
        mode: "api_key",
        model: "claude-haiku-4-5",
        monthlyCapUsd: 100,
      },
      req,
      {
        apiKey: "sk-ant-test-key",
        runCliImpl: spyRunCli,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              content: [{ type: "text", text: '{"type":"final","status":"progressed"}' }],
              usage: { input_tokens: 10, output_tokens: 5 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      },
    );

    expect(JSON.parse(apiRes.content)).toEqual({ type: "final", status: "progressed" });
    expect(cliCalls).toBe(0);

    const offlineRes = await invokeOrgModel(
      {
        provider: "anthropic",
        mode: "cli",
        model: "sonnet",
        monthlyCapUsd: 100,
      },
      req,
      {
        allowLiveCli: false,
        runCliImpl: spyRunCli,
      },
    );

    expect(JSON.parse(offlineRes.content)).toMatchObject({ type: "final", status: "progressed" });
    expect(cliCalls).toBe(0);
  });
});
