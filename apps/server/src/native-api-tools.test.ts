import { describe, expect, it } from "vitest";
import { LiveModelUnavailableError, invokeOrgModel } from "./llm-adapter.js";
import { readApiToolCall } from "./native-api-tools.js";
import { buildNativeTools, encodeNativeStep } from "./native-tools.js";

const finishSchema = { properties: { status: { type: "string" }, summary: { type: "string" } } };
const tools = buildNativeTools(
  [{ name: "sandbox.exec", description: "Run a sandbox command | args: { command: string }" }],
  finishSchema,
);
const action = tools.find((tool) => tool.name !== "finish");
if (!action) {
  throw new Error("Expected sandbox.exec to be available");
}
const { name, inputSchema } = action;
const input = { args: { command: "pwd" }, reason: "Find the checkout" };
const fn = { type: "function", function: { name, arguments: JSON.stringify(input) } };
const chatResponse = { choices: [{ message: { content: null, tool_calls: [fn] } }] };
const chatRequest = {
  tools: expect.arrayContaining([
    { type: "function", function: expect.objectContaining({ name, parameters: inputSchema }) },
  ]),
  tool_choice: "required",
  parallel_tool_calls: false,
};

describe("native HTTP tool transport", () => {
  it("enables provider-native structured JSON output modes for OpenAI, Gemini, and Ollama", async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const spyFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push(parsed);
      if (urlStr.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"type":"final"}' }] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (urlStr.includes("127.0.0.1:11434")) {
        return new Response(JSON.stringify({ message: { content: '{"type":"final"}' } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ choices: [{ message: { content: '{"type":"final"}' } }] });
    };

    const req = {
      model: "default",
      estimatedMaxCostUsd: 0.01,
      messages: [
        { role: "system" as const, content: "Return JSON." },
        { role: "user" as const, content: "Go." },
      ],
    };

    await invokeOrgModel(
      { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      req,
      { fetchImpl: spyFetch, apiKey: "sk-test", expectJson: true },
    );
    await invokeOrgModel(
      { provider: "gemini", mode: "api_key", model: "gemini-2.5-flash", monthlyCapUsd: 100 },
      req,
      { fetchImpl: spyFetch, apiKey: "gm-test", expectJson: true },
    );
    await invokeOrgModel(
      { provider: "ollama", mode: "local", model: "qwen2.5-coder:14b", monthlyCapUsd: 100 },
      req,
      { fetchImpl: spyFetch, expectJson: true },
    );

    expect(capturedBodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(capturedBodies[1]?.generationConfig).toEqual({
      responseMimeType: "application/json",
    });
    expect(capturedBodies[2]?.format).toBe("json");
  });

  it.each([
    {
      provider: "anthropic",
      request: {
        tools: expect.arrayContaining([
          expect.objectContaining({ name, input_schema: inputSchema }),
        ]),
        tool_choice: { type: "any", disable_parallel_tool_use: true },
      },
      response: {
        content: [
          { type: "text", text: "checking" },
          { type: "tool_use", name, input },
        ],
      },
    },
    {
      provider: "gemini",
      request: {
        tools: [
          {
            functionDeclarations: expect.arrayContaining([
              expect.objectContaining({ name, parametersJsonSchema: inputSchema }),
            ]),
          },
        ],
        toolConfig: { functionCallingConfig: { mode: "ANY" } },
      },
      response: { candidates: [{ content: { parts: [{ functionCall: { name, args: input } }] } }] },
    },
    { provider: "openai", request: chatRequest, response: chatResponse },
    { provider: "openrouter", request: chatRequest, response: chatResponse },
  ] as const)(
    "round trips one $provider tool request into a single host action",
    async ({ provider, request, response }) => {
      let sent: Record<string, unknown> = {};
      const result = await invokeOrgModel(
        { provider, mode: "api_key", monthlyCapUsd: 1 },
        {
          model: "default",
          estimatedMaxCostUsd: 0.01,
          messages: [{ role: "user", content: "Inspect the workspace." }],
        },
        {
          apiKey: "fixture",
          expectJson: true,
          nativeTools: tools,
          fetchImpl: async (_url, init) => {
            sent = JSON.parse(String(init?.body));
            return Response.json(response);
          },
        },
      );
      expect(sent).toMatchObject(request);
      expect(sent).not.toHaveProperty("response_format");
      expect(sent).not.toHaveProperty("generationConfig.responseMimeType");
      expect(JSON.parse(result.content)).toEqual({
        type: "tool_call",
        tool: "sandbox.exec",
        ...input,
      });
    },
  );

  it("meters malformed native turns and never dispatches a text fallback", async () => {
    const config = { provider: "openai", mode: "api_key", monthlyCapUsd: 1 } as const;
    const request = { model: "default", estimatedMaxCostUsd: 0.01, messages: [] };
    const options = { apiKey: "fixture", nativeTools: tools };
    const content = JSON.stringify({ type: "tool_call", tool: "sandbox.exec", ...input });
    for (const tool_calls of [undefined, [fn, fn]]) {
      const result = await invokeOrgModel(config, request, {
        ...options,
        fetchImpl: async () =>
          Response.json({
            choices: [{ message: { content, tool_calls } }],
            usage: { prompt_tokens: 100, completion_tokens: 10 },
          }),
      });
      expect(result).toMatchObject({ content: "{}", inputTokens: 100, outputTokens: 10 });
      expect(result.actualCostUsd).toBeGreaterThan(0);
    }
    await expect(
      invokeOrgModel(config, request, {
        ...options,
        fetchImpl: async () => new Response(null, { status: 403 }),
      }),
    ).rejects.toThrow(LiveModelUnavailableError);
  });

  it("keeps colliding tool names distinct, including the reserved finish action", () => {
    const longName = `connector.${"a".repeat(60)}`;
    const names = ["repo.get", "repo__get", longName, `${longName}b`, "finish"];
    const catalog = buildNativeTools(
      names.map((name) => ({ name, description: "Read" })),
      finishSchema,
    );
    const dispatched = catalog
      .filter((tool) => tool.name !== "finish")
      .map(({ name }) => {
        expect(`mcp__horizon__${name}`.length).toBeLessThanOrEqual(64);
        return JSON.parse(encodeNativeStep(catalog, name, { args: {} })).tool;
      });
    expect(dispatched).toEqual(names);
  });

  it("distinguishes a native finish from text without a tool call", () => {
    const finish = {
      type: "tool_use",
      name: "finish",
      input: { status: "waiting", summary: "Pending review" },
    };
    const step = readApiToolCall("anthropic", { content: [finish] }, tools);
    expect(JSON.parse(step ?? "null")).toEqual({ ...finish.input, type: "final" });
    expect(
      readApiToolCall("anthropic", { content: [{ type: "text", text: "fallback" }] }, tools),
    ).toBeUndefined();
  });

  it("rejects parallel, unlisted, malformed and incomplete requests before dispatch", () => {
    const call = { type: "tool_use", name, input };
    expect(() => readApiToolCall("anthropic", { content: [call, call] }, tools)).toThrow();
    expect(() =>
      readApiToolCall("anthropic", { content: [call], stop_reason: "max_tokens" }, tools),
    ).toThrow();
    expect(() =>
      readApiToolCall(
        "gemini",
        {
          candidates: [
            { content: { parts: [{ functionCall: { name: "not_a_crew_tool", args: input } }] } },
          ],
        },
        tools,
      ),
    ).toThrow();
    expect(() =>
      readApiToolCall(
        "openai",
        {
          choices: [
            { message: { tool_calls: [{ type: "function", function: { name, arguments: "{" } }] } },
          ],
        },
        tools,
      ),
    ).toThrow();
  });
});
