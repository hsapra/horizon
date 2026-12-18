import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { BusEvent } from "@horizon/bus";
import {
  type GoalAccessTarget,
  type HorizonWorkbenchState,
  type OrgMember,
  crewAccessLevel,
  memberTeams,
  teamSlug,
} from "@horizon/core";
import type { EncryptedHostVault } from "./vault.js";

const SESSIONS_VAULT_KEY = "control-plane:sessions";

export type SessionRole = "admin" | "builder" | "member";

export interface AuthenticatedSession {
  readonly userId: string;
  readonly name: string;
  readonly role: SessionRole;
  readonly teams: readonly string[];
  readonly createdAtMs: number;
}

export interface SessionStoreOptions {
  readonly secretVault: EncryptedHostVault;
  readonly adminToken: string;
  readonly getAdminSession: () => AuthenticatedSession | null;
  readonly getMember?: (userId: string) => OrgMember | undefined;
  readonly isOrgInitialized?: () => boolean;
  readonly nowMs?: () => number;
}

export function roleFromLabel(label: string): SessionRole {
  const lower = label.trim().toLowerCase();
  if (lower === "org admin" || lower === "admin") {
    return "admin";
  }
  if (lower === "crew builder" || lower === "builder" || lower === "vp revops (builder)") {
    return "builder";
  }
  return "member";
}

export interface SessionStore {
  issue(input: {
    readonly userId: string;
    readonly name: string;
    readonly role: SessionRole;
    readonly teams: readonly string[];
  }): string;
  resolveToken(rawToken: string | null | undefined): AuthenticatedSession | null;
  resolveRequest(req: IncomingMessage, queryToken?: string | null): AuthenticatedSession | null;
  updateUser(
    userId: string,
    patch: {
      readonly role?: SessionRole;
      readonly teams?: readonly string[];
      readonly name?: string;
    },
  ): number;
  revoke(rawToken: string): boolean;
  revokeUser(userId: string): number;
  count(): number;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

export function extractRequestToken(
  req: IncomingMessage,
  queryToken?: string | null,
): string | null {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ")) {
    const trimmed = auth.slice("Bearer ".length).trim();
    if (trimmed) {
      return trimmed;
    }
  }
  const qt = queryToken?.trim();
  return qt || null;
}

/**
 * Encrypted, restart-persistent session registry binding every Bearer token to a verified
 * user identity (`userId`, `role`, `teams`) so server routes never trust client-spoofed headers.
 */
export function createSessionStore(options: SessionStoreOptions): SessionStore {
  const nowMs = options.nowMs ?? (() => Date.now());
  const sessions = new Map<string, AuthenticatedSession>();

  const persistedRaw = options.secretVault.getNamed(SESSIONS_VAULT_KEY);
  if (persistedRaw) {
    try {
      const parsed = JSON.parse(persistedRaw) as Record<string, AuthenticatedSession>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [tok, sess] of Object.entries(parsed)) {
          if (
            tok &&
            sess &&
            typeof sess.userId === "string" &&
            typeof sess.name === "string" &&
            (sess.role === "admin" || sess.role === "builder" || sess.role === "member")
          ) {
            sessions.set(tok, {
              userId: sess.userId,
              name: sess.name,
              role: sess.role,
              teams: Array.isArray(sess.teams)
                ? sess.teams.filter((t) => typeof t === "string")
                : [],
              createdAtMs: typeof sess.createdAtMs === "number" ? sess.createdAtMs : nowMs(),
            });
          }
        }
      }
    } catch {
      // Ignore corrupt session payload; start fresh.
    }
  }

  function flush(): void {
    const obj: Record<string, AuthenticatedSession> = {};
    for (const [tok, sess] of sessions.entries()) {
      obj[tok] = sess;
    }
    options.secretVault.setNamed(SESSIONS_VAULT_KEY, JSON.stringify(obj));
  }

  function resolveToken(rawToken: string | null | undefined): AuthenticatedSession | null {
    const candidate = rawToken?.trim();
    if (!candidate) {
      return null;
    }
    if (constantTimeEquals(candidate, options.adminToken)) {
      return options.getAdminSession();
    }
    for (const [tok, sess] of sessions.entries()) {
      if (constantTimeEquals(candidate, tok)) {
        if (!options.getMember) {
          return sess;
        }
        const member = options.getMember(sess.userId);
        if (!member) {
          if (options.isOrgInitialized?.()) {
            return null;
          }
          return { ...sess, teams: [] };
        }
        return {
          ...sess,
          name: member.name,
          role: roleFromLabel(member.role),
          teams: memberTeams(member),
        };
      }
    }
    return null;
  }

  return {
    issue(input) {
      const token = `hrz_ses_${randomBytes(16).toString("hex")}`;
      sessions.set(token, {
        userId: input.userId,
        name: input.name,
        role: input.role,
        teams: [...input.teams],
        createdAtMs: nowMs(),
      });
      flush();
      return token;
    },

    resolveToken,

    resolveRequest(req, queryToken) {
      return resolveToken(extractRequestToken(req, queryToken));
    },

    updateUser(userId, patch) {
      let updated = 0;
      for (const [tok, sess] of sessions.entries()) {
        if (sess.userId !== userId) {
          continue;
        }
        sessions.set(tok, {
          ...sess,
          ...(patch.role ? { role: patch.role } : {}),
          ...(patch.teams ? { teams: [...patch.teams] } : {}),
          ...(patch.name ? { name: patch.name } : {}),
        });
        updated += 1;
      }
      if (updated > 0) {
        flush();
      }
      return updated;
    },

    revoke(rawToken) {
      const candidate = rawToken.trim();
      for (const tok of sessions.keys()) {
        if (constantTimeEquals(candidate, tok)) {
          sessions.delete(tok);
          flush();
          return true;
        }
      }
      return false;
    },

    revokeUser(userId) {
      let removed = 0;
      for (const [tok, sess] of sessions.entries()) {
        if (sess.userId === userId) {
          sessions.delete(tok);
          removed += 1;
        }
      }
      if (removed > 0) {
        flush();
      }
      return removed;
    },

    count: () => sessions.size,
  };
}

/**
 * Filters org state for a specific authenticated caller so personal threads and personal-scoped
 * items belonging to other teammates are never exposed in `GET /api/state`.
 */
export function filterStateForCaller(
  state: HorizonWorkbenchState,
  caller: AuthenticatedSession | null,
): HorizonWorkbenchState {
  const filteredThreads = state.threads.filter(
    (t) => t.scope !== "personal" || (caller !== null && t.ownerId === caller.userId),
  );
  if (filteredThreads.length === state.threads.length) {
    return state;
  }
  return { ...state, threads: filteredThreads };
}

/**
 * Enforces per-user, per-team, and per-goal isolation on live SSE Global Event Bus streams:
 * - personal events (`targetScope: "personal/<userId>"` or `payload.scope === "personal"`)
 *   are delivered strictly to their owning user's SSE connections.
 * - goal events (`targetScope: "goal/<goalId>"`)
 *   are delivered strictly to callers who currently have read access to that goal.
 * - team events (`targetScope: "team/<teamSlug>"` or `payload.scope === "team"`)
 *   are delivered strictly to members of that team and org admins.
 */
export function isBusEventVisibleToCaller(
  evt: BusEvent,
  caller: AuthenticatedSession | null,
  goalAccess?: (goalId: string) => GoalAccessTarget | null,
): boolean {
  if (!caller) {
    return false;
  }
  if (evt.targetScope.startsWith("goal/")) {
    const goalId = evt.targetScope.slice("goal/".length).trim();
    const target = goalId ? goalAccess?.(goalId) : null;
    if (!target) {
      return false;
    }
    return crewAccessLevel(target, caller) !== "none";
  }
  const payload =
    evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
      ? (evt.payload as Record<string, unknown>)
      : null;
  const personalOwnerFromScope = evt.targetScope.startsWith("personal/")
    ? evt.targetScope.slice("personal/".length).split("/")[0]?.trim()
    : undefined;
  const personalOwnerFromPayload =
    payload?.scope === "personal" && typeof payload.ownerUserId === "string"
      ? payload.ownerUserId.trim()
      : undefined;
  const ownerUserId = personalOwnerFromScope || personalOwnerFromPayload;
  if (ownerUserId) {
    return caller.userId === ownerUserId;
  }

  const teamFromScope = evt.targetScope.startsWith("team/")
    ? evt.targetScope.slice("team/".length).split("/")[0]?.trim()
    : undefined;
  const teamFromPayload =
    payload?.scope === "team"
      ? typeof payload.teamSlug === "string" && payload.teamSlug.trim()
        ? payload.teamSlug.trim()
        : typeof payload.teamId === "string" && payload.teamId.trim()
          ? payload.teamId.trim()
          : undefined
      : undefined;
  const rawTeamTarget = teamFromScope || teamFromPayload;
  if (rawTeamTarget) {
    if (caller.role === "admin") {
      return true;
    }
    const targetSlug = teamSlug(rawTeamTarget);
    return caller.teams.some((t) => teamSlug(t) === targetSlug);
  }

  return true;
}
