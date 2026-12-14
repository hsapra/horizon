import { request as httpRequest } from "node:http";
import type { LlmChatRequest, LlmChatResponse, StoredBlob } from "./types.js";

export type ProxyTransport = { readonly baseUrl: string } | { readonly unixSocket: string };

export interface ProxyClientOptions {
  readonly transport: ProxyTransport;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly onRefreshCalled?: () => void;
}

export class ProxyClientError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ProxyClientError";
    this.status = status;
    this.code = code;
  }
}

/**
 * Thin sandbox-side client supporting Unix domain sockets & local HTTP.
 * Coalesces concurrent 401 token expirations into a single in-flight refresh call.
 */
export class HorizonProxyClient {
  private readonly transport: ProxyTransport;
  private accessToken: string;
  private readonly refreshToken: string;
  private readonly onRefreshCalled?: () => void;
  private inflightRefresh: Promise<string> | null = null;

  constructor(options: ProxyClientOptions) {
    this.transport = options.transport;
    this.accessToken = options.accessToken;
    this.refreshToken = options.refreshToken;
    if (options.onRefreshCalled) {
      this.onRefreshCalled = options.onRefreshCalled;
    }
  }

  get currentAccessToken(): string {
    return this.accessToken;
  }

  async callTool<T = unknown>(
    tool: string,
    args: Record<string, unknown> = {},
  ): Promise<{ readonly ok: true; readonly taintedPersonal: boolean; readonly result: T }> {
    return this.authedJsonRequest("/v1/rpc/call", { tool, args });
  }

  async chat(
    req: LlmChatRequest,
  ): Promise<LlmChatResponse & { readonly budgetRemainingUsd: number }> {
    return this.authedJsonRequest("/v1/llm/chat", req);
  }

  async uploadBlob(mimeType: string, data: Buffer): Promise<StoredBlob> {
    return this.authedRawRequest<StoredBlob>("/v1/blobs", mimeType, data);
  }

  private async authedJsonRequest<T>(path: string, payload: unknown): Promise<T> {
    const body = Buffer.from(JSON.stringify(payload), "utf8");
    return this.authedRawRequest<T>(path, "application/json", body);
  }

  private async authedRawRequest<T>(path: string, contentType: string, body: Buffer): Promise<T> {
    const tokenUsed = this.accessToken;
    const first = await this.sendRaw(path, contentType, body, tokenUsed);

    if (first.status !== 401) {
      return parseOrThrow<T>(first);
    }

    // Single-flight refresh: concurrent 401s share ONE refresh request.
    const freshToken = await this.refreshSingleFlight(tokenUsed);
    const retry = await this.sendRaw(path, contentType, body, freshToken);
    return parseOrThrow<T>(retry);
  }

  private async refreshSingleFlight(failedToken: string): Promise<string> {
    // If another request already refreshed the token while we were awaiting, reuse it immediately.
    if (this.accessToken !== failedToken) {
      return this.accessToken;
    }
    if (!this.inflightRefresh) {
      this.inflightRefresh = this.performRefresh().finally(() => {
        this.inflightRefresh = null;
      });
    }
    return this.inflightRefresh;
  }

  private async performRefresh(): Promise<string> {
    this.onRefreshCalled?.();
    const body = Buffer.from(JSON.stringify({ refreshToken: this.refreshToken }), "utf8");
    const response = await this.sendRaw("/v1/runtime/refresh-token", "application/json", body);
    const parsed = parseOrThrow<{ readonly accessToken: string }>(response);
    this.accessToken = parsed.accessToken;
    return parsed.accessToken;
  }

  private sendRaw(
    path: string,
    contentType: string,
    body: Buffer,
    bearerToken?: string,
  ): Promise<{ readonly status: number; readonly body: string }> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        "content-type": contentType,
        "content-length": body.length,
      };
      if (bearerToken) {
        headers.authorization = `Bearer ${bearerToken}`;
      }

      const reqOptions =
        "unixSocket" in this.transport
          ? {
              socketPath: this.transport.unixSocket,
              path,
              method: "POST",
              headers,
            }
          : (() => {
              const url = new URL(path, this.transport.baseUrl);
              return {
                hostname: url.hostname,
                port: url.port ? Number(url.port) : 80,
                path: url.pathname + url.search,
                method: "POST",
                headers,
              };
            })();

      const req = httpRequest(reqOptions, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 500,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      });

      req.on("error", reject);
      req.end(body);
    });
  }
}

function parseOrThrow<T>(res: { readonly status: number; readonly body: string }): T {
  let parsed: unknown;
  try {
    parsed = res.body ? JSON.parse(res.body) : {};
  } catch {
    parsed = { error: "invalid_response", message: res.body };
  }
  if (res.status >= 200 && res.status < 300) {
    return parsed as T;
  }
  const errObj = parsed as { readonly error?: string; readonly message?: string };
  throw new ProxyClientError(
    res.status,
    errObj.error ?? "proxy_error",
    errObj.message ?? `Proxy returned HTTP ${res.status}`,
  );
}
