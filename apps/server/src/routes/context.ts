import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { GlobalEventBus } from "@horizon/bus";
import type { HorizonWorkbenchState, OrgMember } from "@horizon/core";
import type { ConnectedMcpServer, ConnectionScope } from "@horizon/proxy";
import type { SandboxProviderRegistry } from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";
import type { HostDoctorReport } from "../doctor.js";
import type { OrgModelConfig } from "../llm-adapter.js";
import type { OAuthManager } from "../oauth.js";
import type { OrgConnectorId, PersistedOrgMeta } from "../persistence.js";
import type { AuthenticatedSession, SessionRole, SessionStore } from "../sessions.js";
import type { EncryptedHostVault } from "../vault.js";

const MAX_BODY_BYTES = 1 * 1024 * 1024; // 1 MiB cap

export interface InvitePayload {
  readonly id: string;
  readonly role: "admin" | "builder" | "member";
  readonly team: string;
  readonly expMs: number;
  readonly memberId?: string;
  readonly name?: string;
}

export interface RouteContext {
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly fetchImpl: typeof fetch;
  readonly skipCliProbes: boolean;
  readonly allowLiveCli: boolean;
  readonly bus: GlobalEventBus;
  readonly wiki: OrgWiki;
  readonly oauthManager: OAuthManager;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxRegistry: SandboxProviderRegistry;
  readonly sessionStore: SessionStore;
  readonly usedInvites: Set<string>;
  resolveCaller(req: IncomingMessage, queryToken?: string | null): AuthenticatedSession | null;
  readonly readGitHubCliToken: () => Promise<string | null>;
  getDoctor(refresh?: boolean): Promise<HostDoctorReport>;
  invalidateDoctor(): void;
  getSetupAdmin(): OrgMember | undefined;
  getState(): HorizonWorkbenchState;
  setState(next: HorizonWorkbenchState): void;
  getOrgMeta(): PersistedOrgMeta;
  setOrgMeta(next: PersistedOrgMeta): void;
  getMcpServers(scope: ConnectionScope, userId?: string): readonly ConnectedMcpServer[];
  setMcpServers(scope: ConnectionScope, next: readonly ConnectedMcpServer[], userId?: string): void;
  getOrgModel(): OrgModelConfig;
  setOrgModel(next: OrgModelConfig): void;
  getConnectorAccounts(): Partial<Record<OrgConnectorId, string>>;
  setConnectorAccount(connector: OrgConnectorId, account: string | undefined): void;
  getPersonalConnectorAccounts(userId: string): Partial<Record<OrgConnectorId, string>>;
  setPersonalConnectorAccount(
    userId: string,
    connector: OrgConnectorId,
    account: string | undefined,
  ): void;
  getSandboxPoolConfig(poolId: string, providerId?: string): Record<string, string>;
  setSandboxPoolConfig(poolId: string, config: Record<string, string>): void;
  getControlPlaneUrl(): string;
  setPublicUrl(url: string): void;
  persist(): void;
  signInvite(payload: InvitePayload): string;
  verifyInvite(token: string): InvitePayload | null;
}

export class PayloadTooLargeError extends Error {
  constructor() {
    super("Request payload exceeds 1 MiB limit");
  }
}

export class InvalidJsonError extends Error {
  constructor() {
    super("Request body is not valid JSON");
  }
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req)).trim();
  if (!raw) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new InvalidJsonError();
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  return parsed as Record<string, unknown>;
}

export function toStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
}

export function createInviteSigner(secret: Buffer) {
  return {
    sign(payload: InvitePayload): string {
      const b64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
      const sig = createHmac("sha256", secret).update(b64).digest("base64url");
      return `${b64}.${sig}`;
    },
    verify(token: string): InvitePayload | null {
      const [b64, sig] = token.split(".");
      if (!b64 || !sig) {
        return null;
      }
      const expected = createHmac("sha256", secret).update(b64).digest("base64url");
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return null;
      }
      try {
        return JSON.parse(Buffer.from(b64, "base64url").toString("utf8")) as InvitePayload;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Enforces server-side RBAC on a route.
 * Requires a valid Bearer session AND matching role (`401`/`403`).
 */
export function requireRole(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  allowedRoles: readonly SessionRole[],
): AuthenticatedSession | null {
  const session = ctx.resolveCaller(req);
  if (!session) {
    sendJson(res, 401, { error: "unauthorized" });
    return null;
  }
  if (!allowedRoles.includes(session.role)) {
    sendJson(res, 403, { error: "forbidden", requiredRoles: allowedRoles });
    return null;
  }
  return session;
}

export function parseConnectionScope(
  raw: unknown,
  defaultScope: ConnectionScope,
): ConnectionScope | null {
  if (raw === undefined || raw === null || raw === "") return defaultScope;
  return raw === "service" || raw === "personal" ? raw : null;
}

export function resolveScopedCaller(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  rawScope: unknown,
  defaultScope: ConnectionScope,
  requireAdminForService = true,
): { readonly scope: ConnectionScope; readonly userId: string } | null {
  const scope = parseConnectionScope(rawScope, defaultScope);
  if (!scope) {
    sendJson(res, 400, { error: "invalid_scope" });
    return null;
  }
  const caller = requireRole(
    ctx,
    req,
    res,
    scope === "service" && requireAdminForService ? ["admin"] : ["admin", "builder", "member"],
  );
  return caller ? { scope, userId: caller.userId } : null;
}

export function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins?: readonly string[],
): void {
  const origin = req.headers.origin;
  if (allowedOrigins && allowedOrigins.length > 0) {
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "Origin");
    }
  } else if (origin && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    res.setHeader("access-control-allow-origin", origin);
    res.setHeader("vary", "Origin");
  } else if (!origin) {
    res.setHeader("access-control-allow-origin", "*");
  }
  res.setHeader(
    "access-control-allow-headers",
    "authorization,content-type,x-horizon-user,x-horizon-teams",
  );
  res.setHeader("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}
