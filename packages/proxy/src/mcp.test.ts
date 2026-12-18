import { describe, expect, it } from "vitest";
import {
  MCP_PRESETS,
  createHostSecretVault,
  discoverExecutorTools,
  discoverMcpTools,
  invokeExecutorReadTool,
  lookupExecutorToolMetadata,
} from "./mcp.js";

describe("Streamable HTTP MCP & Executor discovery", () => {
  it("discovers MCP tools with nothing enabled by default and classifies readOnlyHint", async () => {
    const fakeFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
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
    expect(tools[0]).toMatchObject({ name: "list_issues", effect: "read", enabled: false });
    expect(tools[1]).toMatchObject({ name: "create_issue", effect: "write", enabled: false });
  });

  it("discovers, verifies, and invokes Executor read-only tools through structured REST metadata", async () => {
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/org/acme/mcp")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          method: string;
          params?: { name?: string; arguments?: Record<string, unknown> };
        };
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 0, result: { protocolVersion: "2025-06-18" } }),
            { status: 200, headers: { "mcp-session-id": "sess_1" } },
          );
        }
        if (body.method === "notifications/initialized") {
          return new Response("", { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: { tools: [{ name: "call" }, { name: "execute" }, { name: "resume" }] },
          });
        }
        if (body.method === "tools/call") {
          return Response.json({
            jsonrpc: "2.0",
            id: 1,
            result: {
              structuredContent: {
                status: "completed",
                execution: {
                  ok: true,
                  value: {
                    path: "tools.tickets.tickets.list",
                    ok: true,
                    value: { echoed: body.params?.arguments },
                  },
                  toolCalls: [{ name: "tools.tickets.tickets.list", outcome: "success" }],
                },
              },
            },
          });
        }
      }
      if (url.endsWith("/api/organizations/acme/apps")) {
        return Response.json([{ id: "app_1", slug: "tickets" }]);
      }
      if (url.endsWith("/api/organizations/acme/apps/app_1/tools")) {
        return Response.json({
          items: [
            {
              name: "tickets.list",
              description: "List tickets",
              readOnly: true,
              inputSchema: { type: "object", properties: { status: { type: "string" } } },
            },
            {
              name: "tickets.create",
              description: "Create a ticket",
              readOnly: false,
            },
          ],
        });
      }
      if (url.endsWith("/api/organizations/acme/apps/app_1/tools/tickets.list")) {
        return Response.json({
          name: "tickets.list",
          description: "List tickets",
          readOnly: true,
          annotations: { readOnlyHint: true },
        });
      }
      if (url.endsWith("/api/organizations/acme/apps/app_1/tools/tickets.create")) {
        return Response.json({
          name: "tickets.create",
          description: "Create a ticket",
          readOnly: false,
          annotations: { readOnlyHint: false },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const tools = await discoverExecutorTools(
      "https://exec.example/org/acme/mcp",
      "pat_secret",
      fakeFetch,
    );
    expect(tools.map((t) => ({ name: t.name, effect: t.effect, enabled: t.enabled }))).toEqual([
      { name: "tools.tickets.tickets.list", effect: "read", enabled: false },
      { name: "tools.tickets.tickets.create", effect: "write", enabled: false },
    ]);

    const readMeta = await lookupExecutorToolMetadata({
      url: "https://exec.example/org/acme/mcp",
      token: "pat_secret",
      path: "tools.tickets.tickets.list",
      fetchImpl: fakeFetch,
    });
    expect(readMeta?.effect).toBe("read");

    const writeMeta = await lookupExecutorToolMetadata({
      url: "https://exec.example/org/acme/mcp",
      token: "pat_secret",
      path: "tools.tickets.tickets.create",
      fetchImpl: fakeFetch,
    });
    expect(writeMeta?.effect).toBe("write");

    const res = await invokeExecutorReadTool({
      url: "https://exec.example/org/acme/mcp",
      token: "pat_secret",
      path: "tools.tickets.tickets.list",
      input: { status: "open" },
      fetchImpl: fakeFetch,
    });
    expect(res).toEqual({
      echoed: {
        calls: { path: "tools.tickets.tickets.list", input: { status: "open" } },
      },
    });
  });
});
