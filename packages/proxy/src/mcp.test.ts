import type { TraceEvent } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { HorizonProxyClient } from "./client.js";
import {
  MCP_PRESETS,
  createHostSecretVault,
  createMcpProxyTools,
  discoverMcpTools,
} from "./mcp.js";
import { createHorizonProxyServer } from "./server.js";

describe("Streamable HTTP MCP Bridge, presets & HostSecretVault", () => {
  it("discovers tools, defaults writes to ask_inbox, executes allowed reads, and records TraceEvents", async () => {
    const fakeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.method === "tools/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [
                {
                  name: "list_issues",
                  description: "List Linear issues",
                  annotations: { readOnlyHint: true },
                },
                {
                  name: "create_issue",
                  description: "Create a Linear issue",
                  annotations: { readOnlyHint: false },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (body.method === "tools/call") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: `ok:${body.params?.name}` }] },
          }),
          { status: 200 },
        );
      }
      return new Response("bad", { status: 400 });
    };

    expect(MCP_PRESETS.map((p) => p.id)).toEqual([
      "linear",
      "notion",
      "stripe",
      "sentry",
      "hubspot",
    ]);

    const vault = createHostSecretVault();
    const secretId = vault.put("linear", "lin_api_secret_123");
    expect(secretId.startsWith("sec_linear_")).toBe(true);

    const tools = await discoverMcpTools(
      "https://mcp.linear.app/mcp",
      vault.get(secretId),
      fakeFetch,
    );
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({ name: "list_issues", effect: "read", permission: "allow" });
    expect(tools[1]).toMatchObject({
      name: "create_issue",
      effect: "write",
      permission: "ask_inbox",
    });

    const recorded: TraceEvent[] = [];
    const proxyTools = createMcpProxyTools(
      {
        id: "linear",
        name: "Linear",
        logoId: "linear",
        url: "https://mcp.linear.app/mcp",
        secretId,
        status: "connected",
        tools,
      },
      fakeFetch,
    );

    const server = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (id) => vault.get(id),
        getPersonalSecret: () => undefined,
      },
      tools: proxyTools,
      onTraceEvent: (evt) => recorded.push(evt),
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    const baseUrl = await server.listen({ port: 0 });
    try {
      const tokens = server.issueRunTokens({
        runId: "run_mcp_1",
        crewId: "crew/eng",
        responsibilityId: "resp-1",
        goalId: "goal-1",
        authMode: "service-only",
        allowedTools: ["mcp.linear.list_issues", "mcp.linear.create_issue"],
        budgetCapUsd: 1,
      });
      const client = new HorizonProxyClient({
        transport: { baseUrl },
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      });

      const readRes = await client.callTool<{ content: { text: string }[] }>(
        "mcp.linear.list_issues",
        { team: "ENG" },
      );
      expect(readRes.result.content[0]?.text).toBe("ok:list_issues");

      // Write tool defaults to ask_inbox -> pauses cleanly without calling upstream!
      const writeRes = await client.callTool<{ status: string }>("mcp.linear.create_issue", {
        title: "P1 bug",
      });
      expect(writeRes.result.status).toBe("paused_for_inbox");
      expect(recorded).toHaveLength(2);
      expect(recorded[0]).toMatchObject({ tool: "mcp.linear.list_issues", effect: "read" });
      expect(recorded[1]).toMatchObject({ tool: "mcp.linear.create_issue", effect: "write" });
    } finally {
      await server.close();
    }
  });
});
