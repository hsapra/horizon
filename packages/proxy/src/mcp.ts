import { randomBytes } from "node:crypto";
import type { ToolEffect } from "@horizon/core";
import type { RpcToolDefinition } from "./types.js";

export type McpToolPermission = "ask_inbox" | "allow" | "disabled";

export interface McpPreset {
  readonly id: string;
  readonly name: string;
  readonly logoId: "linear" | "notion" | "stripe" | "sentry" | "hubspot" | "mcp";
  readonly description: string;
  readonly defaultUrl: string;
  readonly authPlaceholder: string;
}

export interface DiscoveredMcpTool {
  readonly name: string;
  readonly description: string;
  readonly effect: ToolEffect;
  readonly permission: McpToolPermission;
}

export interface ConnectedMcpServer {
  readonly id: string;
  readonly name: string;
  readonly logoId: McpPreset["logoId"];
  readonly url: string;
  readonly secretId?: string;
  readonly status: "connected" | "error";
  readonly tools: readonly DiscoveredMcpTool[];
}

/** 1-click official MCP presets (zero per-vendor REST glue — all speak Streamable HTTP MCP). */
export const MCP_PRESETS: readonly McpPreset[] = [
  {
    id: "linear",
    name: "Linear",
    logoId: "linear",
    description: "Issues, projects, cycles, and team triage.",
    defaultUrl: "https://mcp.linear.app/mcp",
    authPlaceholder: "lin_api_...",
  },
  {
    id: "notion",
    name: "Notion",
    logoId: "notion",
    description: "Docs, wikis, specs, and team databases.",
    defaultUrl: "https://mcp.notion.com/mcp",
    authPlaceholder: "ntn_...",
  },
  {
    id: "stripe",
    name: "Stripe",
    logoId: "stripe",
    description: "Invoices, subscriptions, and customer billing.",
    defaultUrl: "https://mcp.stripe.com",
    authPlaceholder: "rk_live_...",
  },
  {
    id: "sentry",
    name: "Sentry",
    logoId: "sentry",
    description: "Production exceptions, stack traces, and releases.",
    defaultUrl: "https://mcp.sentry.dev/mcp",
    authPlaceholder: "sntrys_...",
  },
  {
    id: "hubspot",
    name: "HubSpot",
    logoId: "hubspot",
    description: "CRM accounts, contacts, and deal stages.",
    defaultUrl: "https://mcp.hubspot.com/mcp",
    authPlaceholder: "pat-na1-...",
  },
];

/**
 * First-class host Secret Vault (`sec_...` references) so pool and MCP configs
 * never store raw credentials in workspace files, replay traces, or sandboxes.
 */
export interface HostSecretVault {
  put(label: string, value: string): string;
  get(secretId: string): string | undefined;
  listIds(): readonly string[];
}

export function createHostSecretVault(): HostSecretVault {
  const secrets = new Map<string, string>();
  return {
    put(label, value) {
      const slug =
        label
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "_")
          .slice(0, 16) || "key";
      const id = `sec_${slug}_${randomBytes(6).toString("hex")}`;
      secrets.set(id, value);
      return id;
    },
    get: (id) => secrets.get(id),
    listIds: () => [...secrets.keys()],
  };
}

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

async function mcpRpcCall(
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token?.trim()) {
    headers.authorization = `Bearer ${token.trim()}`;
  }
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    throw new Error(`MCP server returned HTTP ${res.status}`);
  }
  const body = (await res.json()) as JsonRpcResponse;
  if (body.error) {
    throw new Error(`MCP error: ${body.error.message ?? "unknown"}`);
  }
  return body.result ?? {};
}

const READ_PREFIX = /^(get|list|search|find|read|fetch|query|describe|lookup|show|check)[_-]?/i;

function inferToolEffect(name: string, readOnlyHint?: boolean): ToolEffect {
  if (typeof readOnlyHint === "boolean") {
    return readOnlyHint ? "read" : "write";
  }
  return READ_PREFIX.test(name) ? "read" : "write";
}

/**
 * Discovers tools from any Streamable HTTP MCP server via `tools/list`.
 * Security default: every write tool starts as `ask_inbox` (`always_ask`) until
 * an Org Admin explicitly promotes it to `allow` or disables it.
 */
export async function discoverMcpTools(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly DiscoveredMcpTool[]> {
  const result = await mcpRpcCall(url, "tools/list", {}, token, fetchImpl);
  const rawTools = Array.isArray(result.tools) ? result.tools : [];
  const discovered: DiscoveredMcpTool[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const rec = item as {
      name?: unknown;
      description?: unknown;
      annotations?: { readOnlyHint?: boolean };
    };
    if (typeof rec.name !== "string" || !rec.name.trim()) {
      continue;
    }
    const effect = inferToolEffect(rec.name, rec.annotations?.readOnlyHint);
    discovered.push({
      name: rec.name.trim(),
      description: typeof rec.description === "string" ? rec.description : "",
      effect,
      permission: effect === "write" ? "ask_inbox" : "allow",
    });
  }
  return discovered;
}

/**
 * Bridges discovered MCP server tools directly into `@horizon/proxy` so every
 * MCP call inherits capability JWTs, host-vault auth, `TraceEvent` recording,
 * permission gating, and ADR 0004 counterfactual replay automatically.
 */
export function createMcpProxyTools(
  server: ConnectedMcpServer,
  fetchImpl: typeof fetch = fetch,
): readonly RpcToolDefinition[] {
  const serverSlug = server.id.replace(/[^a-zA-Z0-9_-]/g, "");
  return server.tools
    .filter((t) => t.permission !== "disabled")
    .map((tool) => ({
      name: `mcp.${serverSlug}.${tool.name}`,
      connector: server.secretId ?? `mcp:${serverSlug}`,
      scope: "service",
      effect: tool.effect,
      ...(tool.description ? { description: tool.description } : {}),
      async handler({ injectedSecret, args }) {
        if (tool.permission === "ask_inbox") {
          return {
            status: "paused_for_inbox",
            reason: `MCP tool "${tool.name}" requires human Inbox approval before executing.`,
          };
        }
        return mcpRpcCall(
          server.url,
          "tools/call",
          { name: tool.name, arguments: args },
          injectedSecret === "mcp_public" ? undefined : injectedSecret,
          fetchImpl,
        );
      },
    }));
}
