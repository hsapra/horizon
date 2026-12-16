import { createHash, randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { TraceEvent } from "@horizon/core";
import { BudgetExceededError, BudgetLedger } from "./budget.js";
import { type TokenAuthority, TokenVerificationError, createTokenAuthority } from "./tokens.js";
import type {
  CapabilityClaims,
  HorizonProxyServerOptions,
  IssuedRunTokens,
  LlmChatRequest,
  RpcToolDefinition,
  RunCapabilityInput,
  StoredBlob,
} from "./types.js";

const DEFAULT_MAX_JSON_BYTES = 1 * 1024 * 1024; // 1 MiB
const DEFAULT_BLOB_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
const DEFAULT_BLOB_MIMES = [
  "application/pdf",
  "text/csv",
  "text/plain",
  "application/json",
  "image/png",
  "image/jpeg",
] as const;

export type ListenTarget =
  | { readonly unixSocket: string }
  | { readonly port: number; readonly host?: string };

export interface HorizonProxyServer {
  readonly tokens: TokenAuthority;
  readonly budget: BudgetLedger;
  issueRunTokens(spec: RunCapabilityInput): IssuedRunTokens;
  revokeRun(runId: string): void;
  getBlob(blobId: string): { readonly meta: StoredBlob; readonly data: Buffer } | undefined;
  listen(target: ListenTarget): Promise<string>;
  close(): Promise<void>;
}

export function createHorizonProxyServer(options: HorizonProxyServerOptions): HorizonProxyServer {
  const tokens = createTokenAuthority({
    ...(options.accessTtlSeconds !== undefined
      ? { accessTtlSeconds: options.accessTtlSeconds }
      : {}),
    ...(options.nowSeconds !== undefined ? { nowSeconds: options.nowSeconds } : {}),
  });
  const nowMs = options.nowMs ?? (() => Date.now());
  let traceSeq = 0;
  const nextTraceSeq = () => {
    traceSeq += 1;
    return traceSeq;
  };
  const budget = new BudgetLedger();
  const toolMap = new Map<string, RpcToolDefinition>(options.tools.map((t) => [t.name, t]));
  const blobs = new Map<string, { readonly meta: StoredBlob; readonly data: Buffer }>();
  const blobPolicy = options.blobPolicy ?? {
    maxBytes: DEFAULT_BLOB_MAX_BYTES,
    allowedMimeTypes: DEFAULT_BLOB_MIMES,
  };

  let activeUnixSocket: string | null = null;
  let server: Server | null = null;

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0] ?? "/";

    try {
      if (method === "POST" && path === "/v1/runtime/refresh-token") {
        const body = await readJsonBody(req, DEFAULT_MAX_JSON_BYTES);
        const refreshToken = typeof body.refreshToken === "string" ? body.refreshToken : "";
        const refreshed = tokens.refreshAccessToken(refreshToken);
        sendJson(res, 200, refreshed);
        return;
      }

      const claims = authenticateBearer(req, tokens);

      if (method === "GET" && path === "/v1/rpc/tools") {
        const available = options.listTools ? options.listTools(claims) : [...toolMap.values()];
        const allowedSet = new Set(claims.allowedTools);
        const tools = available
          .filter((t) => allowedSet.has(t.name))
          .map((t) => ({
            name: t.name,
            connector: t.connector,
            effect: t.effect,
            ...(t.description ? { description: t.description } : {}),
            ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
          }));
        sendJson(res, 200, { ok: true, tools });
        return;
      }

      if (method === "POST" && path === "/v1/rpc/call") {
        await handleRpcCall(req, res, claims, toolMap, options, nowMs, nextTraceSeq);
        return;
      }

      if (method === "POST" && path === "/v1/llm/chat") {
        await handleLlmChat(req, res, claims, budget, options, nowMs);
        return;
      }

      if (method === "POST" && path === "/v1/blobs") {
        await handleBlobUpload(req, res, blobs, blobPolicy);
        return;
      }

      sendJson(res, 404, { error: "not_found", message: `Unknown proxy route ${method} ${path}` });
    } catch (err) {
      if (err instanceof TokenVerificationError) {
        const status = err.code === "revoked" ? 403 : 401;
        sendJson(res, status, { error: err.code, message: err.message });
        return;
      }
      if (err instanceof BudgetExceededError) {
        sendJson(res, 402, {
          error: "budget_exceeded",
          message: err.message,
          capUsd: err.capUsd,
          spentUsd: err.spentUsd,
        });
        return;
      }
      if (err instanceof ProxyHttpError) {
        sendJson(res, err.status, { error: err.code, message: err.message });
        return;
      }
      sendJson(res, 500, {
        error: "internal_error",
        message: err instanceof Error ? err.message : "Unexpected proxy failure",
      });
    }
  }

  return {
    tokens,
    budget,
    issueRunTokens: (spec) => tokens.issueRunTokens(spec),
    revokeRun: (runId) => tokens.revokeRun(runId),
    getBlob: (blobId) => blobs.get(blobId),
    async listen(target) {
      server = createServer((req, res) => {
        void handleRequest(req, res);
      });
      if ("unixSocket" in target) {
        activeUnixSocket = target.unixSocket;
        rmSync(target.unixSocket, { force: true });
        await new Promise<void>((resolve, reject) => {
          server?.once("error", reject);
          server?.listen(target.unixSocket, () => resolve());
        });
        // Restrict the socket to the owning user; auth tokens are defense in depth.
        chmodSync(target.unixSocket, 0o600);
        return target.unixSocket;
      }
      const host = target.host ?? "127.0.0.1";
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(target.port, host, () => resolve());
      });
      const addr = server.address() as AddressInfo;
      return `http://${host}:${addr.port}`;
    },
    async close() {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server?.close((err) => (err ? reject(err) : resolve()));
        });
        server = null;
      }
      if (activeUnixSocket) {
        rmSync(activeUnixSocket, { force: true });
        activeUnixSocket = null;
      }
    },
  };
}

class ProxyHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function authenticateBearer(req: IncomingMessage, tokens: TokenAuthority): CapabilityClaims {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    throw new TokenVerificationError("malformed", "Missing Bearer capability token");
  }
  return tokens.verifyAccessToken(header.slice("Bearer ".length).trim());
}

async function handleRpcCall(
  req: IncomingMessage,
  res: ServerResponse,
  claims: CapabilityClaims,
  toolMap: Map<string, RpcToolDefinition>,
  options: HorizonProxyServerOptions,
  nowMs: () => number,
  nextTraceSeq: () => number,
): Promise<void> {
  const body = await readJsonBody(req, DEFAULT_MAX_JSON_BYTES);
  const toolName = typeof body.tool === "string" ? body.tool : "";
  const args =
    typeof body.args === "object" && body.args !== null && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>)
      : {};

  // Fail-closed: tool must exist AND be explicitly granted in signed JWT claims.
  if (!claims.allowedTools.includes(toolName)) {
    throw new ProxyHttpError(
      403,
      "tool_not_allowed",
      `Tool "${toolName}" is not granted in this run's capability token`,
    );
  }

  const tool = options.resolveTool?.(toolName, claims) ?? toolMap.get(toolName);
  if (!tool) {
    throw new ProxyHttpError(403, "unknown_tool", `Fail-closed: unknown tool "${toolName}"`);
  }

  // Enforce dual authMode: background service-only runs can NEVER reach personal connectors.
  if (tool.scope === "personal" && (claims.authMode !== "user-scoped" || !claims.userId)) {
    throw new ProxyHttpError(
      403,
      "personal_connector_forbidden",
      `Personal connector "${tool.connector}" is unreachable in service-only mode`,
    );
  }

  if (options.authorizeToolCall) {
    const authz = await options.authorizeToolCall({ tool, claims, args });
    if (!authz.allowed) {
      throw new ProxyHttpError(authz.status ?? 403, authz.code, authz.message);
    }
  }

  // Replay mode: bypass credential vault and live handler completely (ADR 0004).
  if (options.replayTransport) {
    const mockAnswer = await options.replayTransport.invoke({
      tool: toolName,
      effect: tool.effect,
      scope: tool.scope,
      args,
    });
    const traceEvent: TraceEvent = {
      seq: nextTraceSeq(),
      atMs: nowMs(),
      kind: "tool_call",
      tool: toolName,
      effect: tool.effect,
      scope: tool.scope,
      args,
      result: mockAnswer.value,
      provenance: mockAnswer.provenance,
      resolutionTier: mockAnswer.resolutionTier,
    };
    options.onTraceEvent?.(traceEvent, claims);
    sendJson(res, 200, {
      ok: true,
      scope: tool.scope,
      effect: tool.effect,
      taintedPersonal: tool.scope === "personal",
      resolutionTier: mockAnswer.resolutionTier,
      provenance: mockAnswer.provenance,
      result: mockAnswer.value,
    });
    return;
  }

  const injectedSecret =
    tool.scope === "personal"
      ? options.credentials.getPersonalSecret(claims.userId ?? "", tool.connector)
      : (options.resolveServiceSecret?.(tool.connector, claims) ??
        options.credentials.getServiceSecret(tool.connector));

  // Fail-closed if host vault cannot resolve a credential.
  if (!injectedSecret) {
    throw new ProxyHttpError(
      403,
      "missing_credential",
      `Fail-closed: credential unavailable for connector "${tool.connector}"`,
    );
  }

  const result = await tool.handler({ claims, injectedSecret, args });
  const traceEvent: TraceEvent = {
    seq: nextTraceSeq(),
    atMs: nowMs(),
    kind: "tool_call",
    tool: toolName,
    effect: tool.effect,
    scope: tool.scope,
    args,
    result,
    provenance: [{ path: "/", kind: "recorded" }],
  };
  options.onTraceEvent?.(traceEvent, claims);
  sendJson(res, 200, {
    ok: true,
    scope: tool.scope,
    effect: tool.effect,
    taintedPersonal: tool.scope === "personal",
    result,
  });
}

async function handleLlmChat(
  req: IncomingMessage,
  res: ServerResponse,
  claims: CapabilityClaims,
  budget: BudgetLedger,
  options: HorizonProxyServerOptions,
  nowMs: () => number,
): Promise<void> {
  const body = await readJsonBody(req, DEFAULT_MAX_JSON_BYTES);
  const model = typeof body.model === "string" ? body.model : "";
  const estimatedMaxCostUsd =
    typeof body.estimatedMaxCostUsd === "number" ? body.estimatedMaxCostUsd : Number.NaN;
  const messages = Array.isArray(body.messages)
    ? (body.messages as LlmChatRequest["messages"])
    : [];

  if (!model || !Number.isFinite(estimatedMaxCostUsd) || estimatedMaxCostUsd < 0) {
    throw new ProxyHttpError(
      400,
      "invalid_request",
      "model and non-negative estimatedMaxCostUsd required",
    );
  }

  const startedAt = nowMs();
  const emitTelemetry = (
    status: "ok" | "budget_exceeded" | "upstream_error",
    costUsd: number,
    toolError?: string,
  ) => {
    options.onTelemetry?.({
      timestamp: nowMs(),
      runId: claims.runId,
      crewId: claims.crewId,
      responsibilityId: claims.responsibilityId,
      goalId: claims.goalId,
      model,
      costUsd,
      latencyMs: Math.max(0, nowMs() - startedAt),
      status,
      ...(toolError !== undefined ? { toolError } : {}),
    });
  };

  let reservationId: string;
  try {
    reservationId = budget.reserve(claims.runId, claims.budgetCapUsd, estimatedMaxCostUsd);
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      emitTelemetry("budget_exceeded", 0);
    }
    throw err;
  }

  try {
    const response = await options.llmHandler({ model, messages, estimatedMaxCostUsd }, claims);
    budget.settle(reservationId, response.actualCostUsd);
    emitTelemetry("ok", response.actualCostUsd, response.toolError);
    sendJson(res, 200, {
      ...response,
      budgetRemainingUsd: Math.max(0, claims.budgetCapUsd - budget.snapshot(claims.runId).spentUsd),
    });
  } catch (err) {
    budget.release(reservationId);
    emitTelemetry("upstream_error", 0);
    throw err;
  }
}

async function handleBlobUpload(
  req: IncomingMessage,
  res: ServerResponse,
  blobs: Map<string, { readonly meta: StoredBlob; readonly data: Buffer }>,
  policy: { readonly maxBytes: number; readonly allowedMimeTypes: readonly string[] },
): Promise<void> {
  const rawContentType = (req.headers["content-type"] ?? "").split(";")[0]?.trim() ?? "";
  if (!policy.allowedMimeTypes.includes(rawContentType)) {
    throw new ProxyHttpError(
      415,
      "unsupported_media_type",
      `MIME type "${rawContentType}" is not allowed for blob upload`,
    );
  }

  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > policy.maxBytes) {
      throw new ProxyHttpError(
        413,
        "blob_too_large",
        `Blob upload exceeded maxBytes cap (${policy.maxBytes} bytes)`,
      );
    }
    hash.update(buf);
    chunks.push(buf);
  }

  const data = Buffer.concat(chunks);
  const meta: StoredBlob = {
    blobId: `blob_${randomUUID()}`,
    mimeType: rawContentType,
    sizeBytes: totalBytes,
    sha256: hash.digest("hex"),
  };
  blobs.set(meta.blobId, { meta, data });
  sendJson(res, 201, meta);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new ProxyHttpError(413, "payload_too_large", "JSON body exceeded max size");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProxyHttpError(400, "invalid_json", "Request body must be valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProxyHttpError(400, "invalid_json", "Request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}
