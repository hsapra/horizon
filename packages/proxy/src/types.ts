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

export type RunCapabilityInput = Omit<CapabilityClaims, "iat" | "exp">;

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
