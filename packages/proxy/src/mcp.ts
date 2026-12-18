import { randomBytes } from "node:crypto";
import type { ToolEffect } from "@horizon/core";

export type ConnectionScope = "service" | "personal";
export type McpServerKind = "mcp" | "executor";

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
  readonly enabled: boolean;
  readonly inputSchema?: string;
}

export interface ConnectedMcpServer {
  readonly id: string;
  readonly name: string;
  readonly kind: McpServerKind;
  readonly scope: ConnectionScope;
  readonly ownerUserId?: string;
  readonly logoId: McpPreset["logoId"];
  readonly url: string;
  readonly hasToken?: boolean;
  readonly status: "connected" | "error";
  readonly tools: readonly DiscoveredMcpTool[];
}

export const EXECUTOR_META_TOOLS = new Set([
  "execute",
  "resume",
  "call",
  "skills",
  "search",
  "describe",
]);

/** 1-click official MCP presets (zero per-vendor REST glue, Streamable HTTP MCP). */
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

export function parseConnectionScope(
  raw: unknown,
  defaultScope: ConnectionScope,
): ConnectionScope | null {
  if (raw === undefined || raw === null || raw === "") {
    return defaultScope;
  }
  if (raw === "service" || raw === "personal") {
    return raw;
  }
  return null;
}

interface JsonRpcResponse {
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: number; readonly message?: string };
}

function parseMcpResponseBody(rawText: string, contentType: string): JsonRpcResponse {
  if (contentType.includes("text/event-stream")) {
    const messages: JsonRpcResponse[] = [];
    for (const line of rawText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice("data:".length).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const parsed: unknown = JSON.parse(data);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          messages.push(parsed as JsonRpcResponse);
        }
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
    }
    return messages.find((m) => m.result !== undefined || m.error !== undefined) ?? {};
  }
  return (rawText.trim() ? JSON.parse(rawText) : {}) as JsonRpcResponse;
}

async function sendMcpJsonRpc(
  url: string,
  payload: Record<string, unknown>,
  token: string | undefined,
  fetchImpl: typeof fetch,
  sessionId?: string,
): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly sessionId?: string;
  readonly body: JsonRpcResponse;
}> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (token?.trim()) {
    headers.authorization = `Bearer ${token.trim()}`;
  }
  if (sessionId) {
    headers["mcp-session-id"] = sessionId;
    headers["mcp-protocol-version"] = "2025-06-18";
  }
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8_000),
  });
  const nextSession = res.headers.get("mcp-session-id") ?? undefined;
  const contentType = res.headers.get("content-type") ?? "";
  const rawText = await res.text();
  let body: JsonRpcResponse = {};
  if (rawText.trim()) {
    try {
      body = parseMcpResponseBody(rawText, contentType);
    } catch {
      body = {};
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    ...(nextSession ? { sessionId: nextSession } : {}),
    body,
  };
}

async function initializeMcpSession(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const initRes = await sendMcpJsonRpc(
    url,
    {
      jsonrpc: "2.0",
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "horizon", version: "1.0.0" },
      },
    },
    token,
    fetchImpl,
  );
  if (!initRes.ok || !initRes.sessionId) {
    return undefined;
  }
  await sendMcpJsonRpc(
    url,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    token,
    fetchImpl,
    initRes.sessionId,
  ).catch(() => undefined);
  return initRes.sessionId;
}

async function mcpRpcCall(
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
  let response = await sendMcpJsonRpc(
    url,
    { jsonrpc: "2.0", id: 1, method, params },
    token,
    fetchImpl,
  );
  const needsInit =
    response.status === 400 ||
    response.status === 404 ||
    Boolean(response.body.error?.message && /session|initializ/i.test(response.body.error.message));
  if (needsInit) {
    const sessionId = await initializeMcpSession(url, token, fetchImpl).catch(() => undefined);
    if (sessionId) {
      response = await sendMcpJsonRpc(
        url,
        { jsonrpc: "2.0", id: 1, method, params },
        token,
        fetchImpl,
        sessionId,
      );
    }
  }
  if (!response.ok) {
    throw new Error(`MCP server returned HTTP ${response.status}`);
  }
  if (response.body.error) {
    throw new Error(`MCP error: ${response.body.error.message ?? "unknown"}`);
  }
  return response.body.result ?? {};
}

function formatInputSchema(raw: unknown): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return "{}";
  }
  const serialized = JSON.stringify(raw);
  return serialized.length <= 2000 ? serialized : "{}";
}

function readEffectFromMetadataRecord(rec: Record<string, unknown>): "read" | "write" | "unknown" {
  const ann =
    rec.annotations && typeof rec.annotations === "object" && !Array.isArray(rec.annotations)
      ? (rec.annotations as Record<string, unknown>)
      : undefined;
  if (rec.readOnly === false || ann?.readOnlyHint === false || ann?.destructiveHint === true) {
    return "write";
  }
  if (rec.readOnly === true) {
    return "read";
  }
  return "unknown";
}

export function parseOrgMcpUrl(
  urlStr: string,
): { readonly origin: string; readonly orgSlug: string } | null {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const match = /^\/org\/([^/]+)\/mcp\/?$/.exec(parsed.pathname);
    if (!match?.[1]) {
      return null;
    }
    return { origin: parsed.origin, orgSlug: decodeURIComponent(match[1]) };
  } catch {
    return null;
  }
}

export function normalizeExecutorToolPath(
  rawPath: string,
): { readonly appSlug: string; readonly toolName: string; readonly canonical: string } | null {
  const trimmed = rawPath.trim();
  if (!trimmed || EXECUTOR_META_TOOLS.has(trimmed)) {
    return null;
  }
  const withoutPrefix = trimmed.startsWith("tools.") ? trimmed.slice("tools.".length) : trimmed;
  const dotIdx = withoutPrefix.indexOf(".");
  if (dotIdx <= 0 || dotIdx >= withoutPrefix.length - 1) {
    return null;
  }
  const appSlug = withoutPrefix.slice(0, dotIdx).trim();
  const toolName = withoutPrefix.slice(dotIdx + 1).trim();
  if (!appSlug || !toolName || EXECUTOR_META_TOOLS.has(appSlug)) {
    return null;
  }
  return {
    appSlug,
    toolName,
    canonical: `tools.${appSlug}.${toolName}`,
  };
}

/**
 * Discovers tools from a Streamable HTTP MCP server via `tools/list`.
 * Nothing is enabled by default; only tools explicitly annotated `readOnlyHint: true`
 * are marked read-only.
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
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      name?: unknown;
      description?: unknown;
      inputSchema?: unknown;
      annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    };
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    const isRead =
      rec.annotations?.readOnlyHint === true && rec.annotations?.destructiveHint !== true;
    discovered.push({
      name: rec.name.trim(),
      description: typeof rec.description === "string" ? rec.description : "",
      effect: isRead ? "read" : "write",
      enabled: false,
      ...(rec.inputSchema ? { inputSchema: formatInputSchema(rec.inputSchema) } : {}),
    });
  }
  return discovered;
}

/**
 * Verifies an Executor MCP endpoint and discovers all app tools through Executor's
 * structured REST catalog (`/api/organizations/:org/apps` -> `/apps/:app/tools`).
 * Never exposes `execute`, `resume`, or raw `call`; all tools start disabled.
 */
export async function discoverExecutorTools(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly DiscoveredMcpTool[]> {
  const orgUrl = parseOrgMcpUrl(url);
  if (!orgUrl) {
    throw new Error("Executor URL must end with /org/<slug>/mcp.");
  }
  await mcpRpcCall(url, "tools/list", {}, token, fetchImpl);
  const authHeaders: Record<string, string> = token?.trim()
    ? { authorization: `Bearer ${token.trim()}` }
    : {};
  const appsRes = await fetchImpl(
    `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps`,
    { headers: authHeaders, signal: AbortSignal.timeout(8_000) },
  );
  if (!appsRes.ok) {
    throw new Error(`Executor apps endpoint returned HTTP ${appsRes.status}`);
  }
  const appsJson: unknown = await appsRes.json();
  if (!Array.isArray(appsJson)) {
    throw new Error("Executor apps endpoint returned an unexpected payload");
  }
  const discovered: DiscoveredMcpTool[] = [];
  const seen = new Set<string>();
  for (const appItem of appsJson) {
    if (!appItem || typeof appItem !== "object") continue;
    const appRec = appItem as { id?: unknown; slug?: unknown };
    if (typeof appRec.id !== "string" || typeof appRec.slug !== "string") continue;
    const appId = appRec.id.trim();
    const appSlug = appRec.slug.trim();
    if (!appId || !appSlug) continue;

    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const toolsRes = await fetchImpl(
        `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps/${encodeURIComponent(appId)}/tools${qs}`,
        { headers: authHeaders, signal: AbortSignal.timeout(8_000) },
      );
      if (toolsRes.status === 404 || toolsRes.status === 409) {
        break;
      }
      if (!toolsRes.ok) {
        throw new Error(`Executor tools endpoint returned HTTP ${toolsRes.status}`);
      }
      const pageJson: unknown = await toolsRes.json();
      if (!pageJson || typeof pageJson !== "object") break;
      const pageRec = pageJson as { items?: unknown; next?: unknown };
      const items = Array.isArray(pageRec.items) ? pageRec.items : [];
      for (const toolItem of items) {
        if (!toolItem || typeof toolItem !== "object" || Array.isArray(toolItem)) continue;
        const rec = toolItem as Record<string, unknown>;
        if (typeof rec.name !== "string" || !rec.name.trim()) continue;
        const norm = normalizeExecutorToolPath(`tools.${appSlug}.${rec.name.trim()}`);
        if (!norm || seen.has(norm.canonical)) continue;
        seen.add(norm.canonical);
        const effect = readEffectFromMetadataRecord(rec) === "read" ? "read" : "write";
        discovered.push({
          name: norm.canonical,
          description: typeof rec.description === "string" ? rec.description : "",
          effect,
          enabled: false,
          inputSchema: formatInputSchema(rec.inputSchema),
        });
      }
      cursor = typeof pageRec.next === "string" && pageRec.next ? pageRec.next : undefined;
      if (!cursor) break;
    }
  }
  return discovered;
}

export interface ExecutorToolMetadata {
  readonly effect: "read" | "write" | "unknown";
  readonly description: string;
  readonly inputSchema: string;
}

/**
 * Resolves a single Executor tool's metadata from Executor's structured REST endpoint
 * (`/api/organizations/:org/apps` -> `/api/organizations/:org/apps/:app/tools/:tool`).
 * Returns `null` if the app or tool does not exist or cannot be verified.
 */
export async function lookupExecutorToolMetadata(params: {
  readonly url: string;
  readonly token?: string;
  readonly path: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<ExecutorToolMetadata | null> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const normalized = normalizeExecutorToolPath(params.path);
  const orgUrl = parseOrgMcpUrl(params.url);
  if (!orgUrl || !normalized) {
    return null;
  }
  const authHeaders: Record<string, string> = params.token?.trim()
    ? { authorization: `Bearer ${params.token.trim()}` }
    : {};
  try {
    const appsRes = await fetchImpl(
      `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps`,
      { headers: authHeaders, signal: AbortSignal.timeout(5_000) },
    );
    if (!appsRes.ok) return null;
    const appsJson: unknown = await appsRes.json();
    if (!Array.isArray(appsJson)) return null;
    const matchedApp = appsJson.find((item): item is { id?: string; slug?: string } => {
      if (!item || typeof item !== "object") return false;
      const rec = item as { id?: unknown; slug?: unknown };
      return rec.slug === normalized.appSlug;
    });
    const appId = typeof matchedApp?.id === "string" ? matchedApp.id : undefined;
    if (!appId) return null;
    const toolRes = await fetchImpl(
      `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps/${encodeURIComponent(appId)}/tools/${encodeURIComponent(normalized.toolName)}`,
      { headers: authHeaders, signal: AbortSignal.timeout(5_000) },
    );
    if (!toolRes.ok) return null;
    const toolJson: unknown = await toolRes.json();
    if (!toolJson || typeof toolJson !== "object" || Array.isArray(toolJson)) return null;
    const rec = toolJson as Record<string, unknown>;
    return {
      effect: readEffectFromMetadataRecord(rec),
      description: typeof rec.description === "string" ? rec.description : "",
      inputSchema: formatInputSchema(rec.inputSchema),
    };
  } catch {
    return null;
  }
}

export async function invokeExecutorReadTool(params: {
  readonly url: string;
  readonly token?: string;
  readonly path: string;
  readonly input: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
}): Promise<Record<string, unknown>> {
  const normalized = normalizeExecutorToolPath(params.path);
  if (!normalized) {
    throw new Error("Invalid Executor tool path.");
  }
  return mcpRpcCall(
    params.url,
    "tools/call",
    {
      name: "call",
      arguments: {
        calls: {
          path: normalized.canonical,
          input: params.input,
        },
      },
    },
    params.token,
    params.fetchImpl ?? fetch,
  );
}
