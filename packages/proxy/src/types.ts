import type { ToolEffect, ToolTransport, TraceEvent } from "@horizon/core";

export type ProxyAuthMode = "service-only" | "user-scoped";

export interface CapabilityClaims {
  readonly runId: string;
  readonly crewId: string;
  readonly responsibilityId: string;
  readonly goalId: string;
  readonly authMode: ProxyAuthMode;
  readonly userId?: string;
  readonly allowedTools: readonly string[];
  readonly budgetCapUsd: number;
  readonly iat: number; // Unix seconds
  readonly exp: number; // Unix seconds
}

export type RunCapabilityInput = Omit<CapabilityClaims, "iat" | "exp"> & {
  /** Optional per-run TTL override in seconds (bounded to 15s..3600s); defaults to server accessTtlSeconds. */
  readonly ttlSeconds?: number;
};

export interface IssuedRunTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: number;
}

export interface CredentialVault {
  getServiceSecret(connector: string): string | undefined;
  getPersonalSecret(userId: string, connector: string): string | undefined;
}

export interface RpcToolContext {
  readonly claims: CapabilityClaims;
  readonly injectedSecret: string;
  readonly args: Record<string, unknown>;
}

/** The adapter knows this operation did not take effect. Transport failures are ambiguous. */
export class ConnectorWriteRejected extends Error {}

/** Use only for a single write request, never after a multi-step operation has started. */
export function connectorWriteError(operation: string, status: number): Error {
  const message = `${operation} failed (HTTP ${status})`;
  return [400, 401, 403, 404, 422, 429].includes(status)
    ? new ConnectorWriteRejected(message)
    : new Error(message);
}

export interface RpcToolDefinition {
  readonly name: string;
  readonly connector: string;
  readonly scope: "service" | "personal";
  readonly effect: ToolEffect;
  readonly description?: string;
  readonly inputSchema?: string;
  readonly handler: (ctx: RpcToolContext) => Promise<unknown>;
}

export interface LlmChatRequest {
  readonly model: string;
  readonly messages: readonly { readonly role: string; readonly content: string }[];
  readonly estimatedMaxCostUsd: number;
}

export interface LlmChatResponse {
  readonly content: string;
  readonly actualCostUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly toolError?: string;
}

export interface LlmTelemetryEvent {
  readonly timestamp: number;
  readonly runId: string;
  readonly crewId: string;
  readonly responsibilityId: string;
  readonly goalId: string;
  readonly model: string;
  readonly costUsd: number;
  readonly latencyMs: number;
  readonly status: "ok" | "budget_exceeded" | "upstream_error";
  readonly toolError?: string;
}

export interface BlobUploadPolicy {
  readonly maxBytes: number;
  readonly allowedMimeTypes: readonly string[];
}

export interface StoredBlob {
  readonly blobId: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface HorizonProxyServerOptions {
  readonly accessTtlSeconds?: number;
  /** Wall-clock seconds for capability JWT expiry (MUST stay on real time even during multi-day replays). */
  readonly nowSeconds?: () => number;
  /** Clock for TraceEvent & telemetry timestamps (injectable simulated clock during replay). */
  readonly nowMs?: () => number;
  readonly credentials: CredentialVault;
  readonly tools: readonly RpcToolDefinition[];
  /** Optional dynamic tool resolver for crew/MCP-scoped runtime registries (falls back to static `tools`). */
  readonly resolveTool?: (
    toolName: string,
    claims: CapabilityClaims,
  ) => RpcToolDefinition | undefined;
  /** Optional crew-scoped tool listing for `GET /v1/rpc/tools` (strictly intersected with `claims.allowedTools`). */
  readonly listTools?: (claims: CapabilityClaims) => readonly RpcToolDefinition[];
  /** Optional crew/claim-aware secret resolver (e.g. team-scoped credentials); falls back to `credentials.getServiceSecret`. */
  readonly resolveServiceSecret?: (
    connector: string,
    claims: CapabilityClaims,
  ) => string | undefined;
  /** Optional fail-closed Action Firewall hook evaluated before invoking an RPC tool. */
  readonly authorizeToolCall?: (req: {
    readonly tool: RpcToolDefinition;
    readonly claims: CapabilityClaims;
    readonly args: Record<string, unknown>;
  }) => Promise<
    | { readonly allowed: true }
    | {
        readonly allowed: false;
        readonly status?: number;
        readonly code: string;
        readonly message: string;
      }
  >;
  readonly llmHandler: (
    request: LlmChatRequest,
    claims: CapabilityClaims,
  ) => Promise<LlmChatResponse>;
  readonly onTelemetry?: (event: LlmTelemetryEvent) => void;
  /** Production/replay unified recording hook emitting canonical TraceEvents for every tool call. */
  readonly onTraceEvent?: (event: TraceEvent, claims: CapabilityClaims) => void;
  /** When set, `/v1/rpc/call` routes through this replay transport (zero real APIs, zero secrets). */
  readonly replayTransport?: ToolTransport;
  readonly blobPolicy?: BlobUploadPolicy;
}
