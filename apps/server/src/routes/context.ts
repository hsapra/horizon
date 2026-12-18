import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { GlobalEventBus } from "@horizon/bus";
import type { Crew, HorizonWorkbenchState } from "@horizon/core";
import type { ConnectedMcpServer, HorizonProxyServer } from "@horizon/proxy";
import type { RuntimeStore } from "@horizon/runtime";
import type { SandboxProviderRegistry } from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";
import type { PendingToolWrite } from "../crew-runner.js";
import type { CrewDaemon } from "../daemon.js";
import type { HostDoctorReport } from "../doctor.js";
import type { ConnectorEventPoller } from "../event-poller.js";
import type { GmailEventPoller } from "../gmail-poller.js";
import type { OrgModelConfig } from "../llm-adapter.js";
import type { OAuthManager } from "../oauth.js";
import type { OrgConnectorId, PersistedOrgMeta } from "../persistence.js";
import type { SandboxManager } from "../sandbox-manager.js";
import {
  type AuthenticatedSession,
  type SessionRole,
  type SessionStore,
  teamSlug,
} from "../sessions.js";
import type { EncryptedHostVault } from "../vault.js";
import type { WikiLibrarian } from "../wiki-librarian.js";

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
  readonly autoStartDaemon: boolean;
  readonly bus: GlobalEventBus;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly wikiLibrarian: WikiLibrarian;
  readonly proxy: HorizonProxyServer;
  readonly daemon: CrewDaemon;
  readonly eventPoller: ConnectorEventPoller;
  readonly oauthManager: OAuthManager;
  readonly gmailPoller: GmailEventPoller;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxRegistry: SandboxProviderRegistry;
  readonly sandboxManager: SandboxManager;
  readonly activeRunsByCrew: Map<string, Set<string>>;
  readonly pendingWrites: Map<string, PendingToolWrite>;
  readonly sessionStore: SessionStore;
  readonly validSessionTokens: Set<string>;
  readonly usedInvites: Set<string>;
  resolveCaller(req: IncomingMessage, queryToken?: string | null): AuthenticatedSession | null;
  readonly readGitHubCliToken: () => Promise<string | null>;
  getDoctor(refresh?: boolean): Promise<HostDoctorReport>;
  invalidateDoctor(): void;
  getState(): HorizonWorkbenchState;
  setState(next: HorizonWorkbenchState): void;
  getOrgMeta(): PersistedOrgMeta;
  setOrgMeta(next: PersistedOrgMeta): void;
  getMcpServers(userId?: string): readonly ConnectedMcpServer[];
  setMcpServers(userId: string, next: readonly ConnectedMcpServer[]): void;
  getOrgModel(): OrgModelConfig;
  setOrgModel(next: OrgModelConfig): void;
  getConnectorAccounts(): Partial<Record<OrgConnectorId, string>>;
  setConnectorAccount(connector: OrgConnectorId, account: string | undefined): void;
  getTeamConnectorAccounts(teamIdOrSlug: string): Partial<Record<OrgConnectorId, string>>;
  setTeamConnectorAccount(
    teamIdOrSlug: string,
    connector: OrgConnectorId,
    account: string | undefined,
  ): void;
  getPersonalConnectorAccounts(userId: string): Partial<Record<OrgConnectorId, string>>;
  setPersonalConnectorAccount(
    userId: string,
    connector: OrgConnectorId,
    account: string | undefined,
  ): void;
  getSandboxPoolConfig(poolId: string, providerId?: string): Record<string, string>;
  setSandboxPoolConfig(poolId: string, config: Record<string, string>): void;
  getControlPlaneUrl(): string;
  getPublicUrl(): string;
  setPublicUrl(url: string): void;
  getRequireSignedWebhooks(): boolean;
  setRequireSignedWebhooks(next: boolean): void;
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

export async function readRawBody(req: IncomingMessage): Promise<string> {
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

export function isBearerAuthorized(
  req: IncomingMessage,
  validTokens: ReadonlySet<string>,
  queryToken?: string | null,
): boolean {
  const auth = req.headers.authorization;
  const rawToken = auth?.startsWith("Bearer ")
    ? auth.slice("Bearer ".length).trim()
    : (queryToken?.trim() ?? "");
  if (!rawToken) {
    return false;
  }
  const candidate = Buffer.from(rawToken);
  for (const valid of validTokens) {
    const expected = Buffer.from(valid);
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return true;
    }
  }
  return false;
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

export type CrewMutationKind = "steer" | "pause" | "archive" | "assign_owner";

export function isCrewOwner(crew: Crew, userId: string): boolean {
  const ownerId = crew.ownerId?.trim();
  return Boolean(ownerId && ownerId === userId);
}

/**
 * Checks whether an authenticated caller can steer or mutate a crew:
 * - Crew owner (`crew.ownerId === caller.userId`): allowed for any mutation.
 * - Unowned crew (`!crew.ownerId`): org admin only, and only to assign an owner, pause, or archive.
 * - Non-owner admin on an owned crew: emergency stop only (`pause` or `archive`).
 * - Everyone else: denied.
 */
export function canMutateCrew(
  crew: Crew,
  caller: Pick<AuthenticatedSession, "userId" | "role">,
  kind: CrewMutationKind = "steer",
): boolean {
  const ownerId = crew.ownerId?.trim();
  if (!ownerId) {
    return (
      caller.role === "admin" && (kind === "assign_owner" || kind === "pause" || kind === "archive")
    );
  }
  if (ownerId === caller.userId) {
    return true;
  }
  return caller.role === "admin" && (kind === "pause" || kind === "archive");
}

/**
 * Shared server-side crew ownership enforcement for all steering and mutating crew routes.
 * Returns 401 when unauthenticated, 404 when the crew does not exist, and 403 `not_crew_owner`
 * when the caller does not own the crew (except admin emergency pause/archive or unowned assignment).
 */
export function requireCrewOwner(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  crewId: string,
  kind: CrewMutationKind = "steer",
): { readonly caller: AuthenticatedSession; readonly crew: Crew } | null {
  const caller = ctx.resolveCaller(req);
  if (!caller) {
    sendJson(res, 401, { error: "unauthorized" });
    return null;
  }
  const crew = ctx.getState().crews.find((c) => c.id === crewId);
  if (!crew) {
    sendJson(res, 404, { error: "crew_not_found" });
    return null;
  }
  if (!canMutateCrew(crew, caller, kind)) {
    sendJson(res, 403, {
      error: "not_crew_owner",
      crewId: crew.id,
      ...(crew.ownerId ? { ownerId: crew.ownerId } : {}),
    });
    return null;
  }
  return { caller, crew };
}

/**
 * Enforces strict server-side Team ACL on a route.
 * Only members belonging to `teamId` (case/slug-normalized) or org admins are allowed.
 */
export function requireTeamAccess(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  teamId: string,
): AuthenticatedSession | null {
  const cleanTeam = teamId.trim();
  const targetSlug = teamSlug(cleanTeam);
  if (!targetSlug) {
    sendJson(res, 400, { error: "team_required" });
    return null;
  }
  const session = ctx.resolveCaller(req);
  if (!session) {
    sendJson(res, 401, { error: "unauthorized" });
    return null;
  }
  const allowed = session.role === "admin" || session.teams.some((t) => teamSlug(t) === targetSlug);
  if (!allowed) {
    sendJson(res, 403, { error: "team_access_denied", teamId: cleanTeam });
    return null;
  }
  return session;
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
