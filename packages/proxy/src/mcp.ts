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

export interface ExecutorToolMetadata {
  readonly canonical: string;
  readonly effect: "read" | "write" | "unknown";
  readonly description: string;
  readonly inputSchema: string;
}

const EXECUTOR_META_TOOLS = new Set(["execute", "resume", "call", "skills", "search", "describe"]);
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const SAFE_TOOL_RE = /^[a-zA-Z0-9_.-]{1,128}$/;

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

interface JsonRpcResponse {
  readonly result?: unknown;
  readonly error?: { readonly code?: number; readonly message?: string };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);

const authHeader = (token: string | undefined): Record<string, string> =>
  token?.trim() ? { authorization: `Bearer ${token.trim()}` } : {};

function isSafeToolName(name: string): boolean {
  return (
    SAFE_TOOL_RE.test(name) &&
    !name.split(".").some((seg) => seg === "" || seg === "." || seg === "..")
  );
}

function parseMcpBody(rawText: string, contentType: string): JsonRpcResponse | null {
  if (!rawText.trim()) return null;
  if (!contentType.includes("text/event-stream")) {
    const parsed: unknown = JSON.parse(rawText);
    return isRecord(parsed) ? (parsed as JsonRpcResponse) : null;
  }
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    const data = trimmed.startsWith("data:") ? trimmed.slice(5).trim() : "";
    if (!data || data === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(data);
      if (isRecord(parsed) && (parsed.result !== undefined || parsed.error !== undefined)) {
        return parsed as JsonRpcResponse;
      }
    } catch {}
  }
  return null;
}

async function sendMcpJsonRpc(
  url: string,
  payload: Record<string, unknown>,
  token: string | undefined,
  fetchImpl: typeof fetch,
  sessionId?: string,
  expectBody = true,
) {
  const res = await fetchImpl(url, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...authHeader(token),
      ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-06-18" } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8_000),
  });
  const rawText = await res.text();
  const contentType = res.headers.get("content-type") ?? "";
  let body: JsonRpcResponse | null = null;
  if (expectBody && res.ok) {
    if (res.status === 202 || res.status === 204) {
      throw new Error("MCP server returned an empty response.");
    }
    try {
      body = parseMcpBody(rawText, contentType);
    } catch {
      throw new Error("MCP server returned invalid JSON.");
    }
    if (!body) {
      throw new Error("MCP server returned an invalid response.");
    }
  } else {
    try {
      body = parseMcpBody(rawText, contentType);
    } catch {}
  }
  return {
    ok: res.ok,
    status: res.status,
    sessionId: res.headers.get("mcp-session-id") ?? undefined,
    body: body ?? {},
  };
}

async function mcpRpcCall(
  url: string,
  method: string,
  params: Record<string, unknown>,
  token: string | undefined,
  fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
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
    undefined,
    false,
  );
  const sessionId = initRes.ok ? initRes.sessionId : undefined;
  if (sessionId) {
    await sendMcpJsonRpc(
      url,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      token,
      fetchImpl,
      sessionId,
      false,
    );
  }
  const res = await sendMcpJsonRpc(
    url,
    { jsonrpc: "2.0", id: 1, method, params },
    token,
    fetchImpl,
    sessionId,
    true,
  );
  if (!res.ok) throw new Error(`MCP server returned HTTP ${res.status}`);
  if (res.body.error) throw new Error(`MCP error: ${res.body.error.message ?? "unknown"}`);
  if (!isRecord(res.body.result)) throw new Error("MCP server returned an invalid result.");
  return res.body.result;
}

function formatInputSchema(raw: unknown): string {
  if (!isRecord(raw)) return "{}";
  const serialized = JSON.stringify(raw);
  return serialized.length <= 2000 ? serialized : "{}";
}

function readEffectFromMetadataRecord(rec: Record<string, unknown>): "read" | "write" | "unknown" {
  const ann = isRecord(rec.annotations) ? rec.annotations : undefined;
  if (rec.readOnly === false || ann?.readOnlyHint === false || ann?.destructiveHint === true) {
    return "write";
  }
  return rec.readOnly === true ? "read" : "unknown";
}

export function parseOrgMcpUrl(
  urlStr: string,
): { readonly origin: string; readonly orgSlug: string } | null {
  try {
    const parsed = new URL(urlStr);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return null;
    }
    const match = /^\/org\/([^/]+)\/mcp\/?$/.exec(parsed.pathname);
    if (!match?.[1]) return null;
    const orgSlug = decodeURIComponent(match[1]);
    return SAFE_ID_RE.test(orgSlug) ? { origin: parsed.origin, orgSlug } : null;
  } catch {
    return null;
  }
}

export function normalizeExecutorToolPath(
  rawPath: string,
): { readonly appSlug: string; readonly toolName: string; readonly canonical: string } | null {
  const trimmed = rawPath.trim();
  if (!trimmed || EXECUTOR_META_TOOLS.has(trimmed)) return null;
  const body = trimmed.startsWith("tools.") ? trimmed.slice(6) : trimmed;
  const dot = body.indexOf(".");
  if (dot <= 0 || dot >= body.length - 1) return null;
  const appSlug = body.slice(0, dot).trim();
  const toolName = body.slice(dot + 1).trim();
  if (!SAFE_ID_RE.test(appSlug) || !isSafeToolName(toolName) || EXECUTOR_META_TOOLS.has(appSlug)) {
    return null;
  }
  return { appSlug, toolName, canonical: `tools.${appSlug}.${toolName}` };
}

function parseExecutorToolRecord(appSlug: string, raw: unknown): ExecutorToolMetadata | null {
  if (!isRecord(raw) || typeof raw.name !== "string" || !raw.name.trim()) return null;
  const norm = normalizeExecutorToolPath(`tools.${appSlug}.${raw.name.trim()}`);
  if (!norm) return null;
  return {
    canonical: norm.canonical,
    effect: readEffectFromMetadataRecord(raw),
    description: typeof raw.description === "string" ? raw.description : "",
    inputSchema: formatInputSchema(raw.inputSchema),
  };
}

async function fetchExecutorApps(
  orgUrl: { readonly origin: string; readonly orgSlug: string },
  token: string | undefined,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<readonly { readonly id: string; readonly slug: string }[]> {
  const res = await fetchImpl(
    `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps`,
    { headers: authHeader(token), redirect: "error", signal: AbortSignal.timeout(timeoutMs) },
  );
  if (!res.ok) throw new Error(`Executor apps endpoint returned HTTP ${res.status}`);
  const json: unknown = await res.json();
  if (!Array.isArray(json))
    throw new Error("Executor apps endpoint returned an unexpected payload");
  const apps: { id: string; slug: string }[] = [];
  for (const item of json) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.slug !== "string") continue;
    const id = item.id.trim();
    const slug = item.slug.trim();
    if (SAFE_ID_RE.test(id) && SAFE_ID_RE.test(slug)) apps.push({ id, slug });
  }
  return apps;
}

export async function discoverMcpTools(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly DiscoveredMcpTool[]> {
  const result = await mcpRpcCall(url, "tools/list", {}, token, fetchImpl);
  const discovered: DiscoveredMcpTool[] = [];
  for (const item of Array.isArray(result.tools) ? result.tools : []) {
    if (!isRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
    const ann = isRecord(item.annotations) ? item.annotations : undefined;
    discovered.push({
      name: item.name.trim(),
      description: typeof item.description === "string" ? item.description : "",
      effect: ann?.readOnlyHint === true && ann?.destructiveHint !== true ? "read" : "write",
      enabled: false,
      ...(item.inputSchema ? { inputSchema: formatInputSchema(item.inputSchema) } : {}),
    });
  }
  return discovered;
}

export async function discoverExecutorTools(
  url: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly DiscoveredMcpTool[]> {
  const orgUrl = parseOrgMcpUrl(url);
  if (!orgUrl) throw new Error("Executor URL must end with /org/<slug>/mcp.");
  await mcpRpcCall(url, "tools/list", {}, token, fetchImpl);
  const apps = await fetchExecutorApps(orgUrl, token, fetchImpl, 8_000);
  const headers = authHeader(token);
  const discovered: DiscoveredMcpTool[] = [];
  const seen = new Set<string>();
  const base = `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps`;
  for (const app of apps) {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
      const res = await fetchImpl(`${base}/${encodeURIComponent(app.id)}/tools${qs}`, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (res.status === 404 || res.status === 409) break;
      if (!res.ok) throw new Error(`Executor tools endpoint returned HTTP ${res.status}`);
      const pageJson: unknown = await res.json();
      if (!isRecord(pageJson)) break;
      for (const raw of Array.isArray(pageJson.items) ? pageJson.items : []) {
        const parsed = parseExecutorToolRecord(app.slug, raw);
        if (!parsed || seen.has(parsed.canonical)) continue;
        seen.add(parsed.canonical);
        discovered.push({
          name: parsed.canonical,
          description: parsed.description,
          effect: parsed.effect === "read" ? "read" : "write",
          enabled: false,
          inputSchema: parsed.inputSchema,
        });
      }
      cursor = typeof pageJson.next === "string" && pageJson.next ? pageJson.next : undefined;
      if (!cursor || seenCursors.has(cursor)) break;
      seenCursors.add(cursor);
    }
  }
  return discovered;
}

export async function lookupExecutorToolMetadata(params: {
  readonly url: string;
  readonly token?: string;
  readonly path: string;
  readonly fetchImpl?: typeof fetch;
}): Promise<ExecutorToolMetadata | null> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const norm = normalizeExecutorToolPath(params.path);
  const orgUrl = parseOrgMcpUrl(params.url);
  if (!orgUrl || !norm) return null;
  try {
    const app = (await fetchExecutorApps(orgUrl, params.token, fetchImpl, 5_000)).find(
      (a) => a.slug === norm.appSlug,
    );
    if (!app) return null;
    const res = await fetchImpl(
      `${orgUrl.origin}/api/organizations/${encodeURIComponent(orgUrl.orgSlug)}/apps/${encodeURIComponent(app.id)}/tools/${encodeURIComponent(norm.toolName)}`,
      { headers: authHeader(params.token), redirect: "error", signal: AbortSignal.timeout(5_000) },
    );
    if (!res.ok) return null;
    const parsed = parseExecutorToolRecord(app.slug, await res.json());
    return parsed && parsed.canonical === norm.canonical ? parsed : null;
  } catch {
    return null;
  }
}

function unwrapExecutorCallResult(result: Record<string, unknown>): unknown {
  if (result.isError === true) throw new Error("Executor MCP tool returned an error.");
  let payload = isRecord(result.structuredContent) ? result.structuredContent : undefined;
  if (!payload && Array.isArray(result.content) && isRecord(result.content[0])) {
    const text = result.content[0].text;
    if (typeof text === "string" && text.trim().startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(text);
        if (isRecord(parsed)) payload = parsed;
      } catch {}
    }
  }
  if (!payload || !isRecord(payload.execution)) {
    throw new Error("Executor returned an unexpected tool response.");
  }
  if (typeof payload.status === "string" && payload.status !== "completed") {
    throw new Error(`Executor call did not complete (${payload.status}).`);
  }
  const exec = payload.execution;
  if (exec.ok !== true) throw new Error("Executor execution failed.");
  if (
    Array.isArray(exec.toolCalls) &&
    exec.toolCalls.some((c) => isRecord(c) && c.outcome !== "success")
  ) {
    throw new Error("Executor tool call reported failure.");
  }
  const val = exec.value;
  if (Array.isArray(val)) {
    if (val.some((item) => !isRecord(item) || item.ok !== true || item.error !== undefined)) {
      throw new Error("Executor tool call returned an error.");
    }
    return val.map((item) => (isRecord(item) ? item.value : item));
  }
  if (isRecord(val)) {
    if (val.ok !== true || val.error !== undefined) {
      throw new Error("Executor tool call returned an error.");
    }
    return val.value ?? {};
  }
  throw new Error("Executor returned an unexpected tool value.");
}

export async function invokeExecutorReadTool(params: {
  readonly url: string;
  readonly token?: string;
  readonly path: string;
  readonly input: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
}): Promise<unknown> {
  const norm = normalizeExecutorToolPath(params.path);
  if (!norm) throw new Error("Invalid Executor tool path.");
  const result = await mcpRpcCall(
    params.url,
    "tools/call",
    { name: "call", arguments: { calls: { path: norm.canonical, input: params.input } } },
    params.token,
    params.fetchImpl ?? fetch,
  );
  return unwrapExecutorCallResult(result);
}
