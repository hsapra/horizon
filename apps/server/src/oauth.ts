import { createHash, randomBytes } from "node:crypto";
import { teamSlug } from "@horizon/core";
import {
  type OAuthAccountEntry,
  type OAuthAccountPool,
  type OAuthTokenBundle,
  type OrgConnectorId,
  parseOAuthAccountPool,
  resolveOAuthAccessToken,
} from "@horizon/proxy";
import type { EncryptedHostVault } from "./vault.js";

const PENDING_STATE_TTL_MS = 10 * 60 * 1_000;
const PERSONAL_OWNERS_INDEX_KEY = "oauth:personal-owners";
const TEAM_OWNERS_INDEX_KEY = "oauth:team-owners";

export type OAuthScope = "service" | "team" | "personal";

export interface OAuthConsoleLink {
  readonly label: string;
  readonly url: string;
}

export interface OAuthServiceOption {
  readonly connectorId: OrgConnectorId;
  readonly label: string;
  readonly detail: string;
  readonly scopes: readonly string[];
  readonly enableApiUrl?: string;
}

export interface OAuthProviderSpec {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly logoId: string;
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly services: readonly OAuthServiceOption[];
  readonly baseScopes?: readonly string[];
  readonly extraAuthParams?: Readonly<Record<string, string>>;
  readonly envClientIdKey: string;
  readonly envClientSecretKey: string;
  readonly consoleLinks: readonly OAuthConsoleLink[];
  readonly setupNote: string;
  readonly resolveAccount: (
    accessToken: string,
    fetchImpl: typeof fetch,
  ) => Promise<string | undefined>;
}

export interface OAuthConnectedAccount {
  readonly id: string;
  readonly email: string;
  readonly label?: string;
  readonly scope: OAuthScope;
  readonly ownerUserId?: string;
  readonly teamId?: string;
  readonly services: readonly OrgConnectorId[];
  readonly isDefault: boolean;
  readonly hasRefreshToken: boolean;
}

export interface OAuthProviderStatus {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly logoId: string;
  readonly scope: OAuthScope;
  readonly ownerUserId?: string;
  readonly teamId?: string;
  readonly services: readonly (OAuthServiceOption & { readonly connected: boolean })[];
  readonly accounts: readonly OAuthConnectedAccount[];
  readonly redirectUri: string;
  readonly javascriptOrigin: string;
  readonly consoleLinks: readonly OAuthConsoleLink[];
  readonly setupNote: string;
  readonly clientConfigured: boolean;
  readonly clientIdPreview?: string;
  readonly connected: boolean;
  readonly connectedConnectors: readonly OrgConnectorId[];
  readonly account?: string;
  readonly hasRefreshToken: boolean;
}

export interface ConnectedConnectorAccountRef {
  readonly id: string;
  readonly email: string;
  readonly label?: string;
  readonly scope: OAuthScope;
  readonly ownerUserId?: string;
  readonly teamId?: string;
}

interface PendingOAuthFlow {
  readonly providerId: string;
  readonly connectorIds: readonly OrgConnectorId[];
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly scope: OAuthScope;
  readonly userId?: string;
  readonly initiatedBy?: string;
  readonly teamId?: string;
  readonly label?: string;
  readonly createdAtMs: number;
}

export interface OAuthManagerOptions {
  readonly secretVault: EncryptedHostVault;
  readonly getBaseUrl: () => string;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly extraProviders?: readonly OAuthProviderSpec[];
}

export interface OAuthCallbackResult {
  readonly ok: boolean;
  readonly providerId: string;
  readonly connectorIds?: readonly OrgConnectorId[];
  readonly scope?: OAuthScope;
  readonly userId?: string;
  readonly teamId?: string;
  readonly accountId?: string;
  readonly account?: string;
  readonly label?: string;
  readonly error?: string;
}

export interface OAuthManager {
  listProviders(
    scope?: OAuthScope,
    userId?: string,
    teamId?: string,
  ): readonly OAuthProviderStatus[];
  getProvider(providerId: string): OAuthProviderSpec | undefined;
  saveClientCredentials(providerId: string, clientId: string, clientSecret: string): void;
  startAuthorization(
    providerId: string,
    opts?: {
      readonly services?: readonly OrgConnectorId[];
      readonly scope?: OAuthScope;
      readonly userId?: string;
      readonly initiatedBy?: string;
      readonly teamId?: string;
      readonly label?: string;
    },
  ): {
    readonly authorizeUrl: string;
    readonly redirectUri: string;
    readonly state: string;
    readonly services: readonly OrgConnectorId[];
  };
  handleCallback(
    providerId: string,
    params: {
      readonly code?: string;
      readonly state?: string;
      readonly error?: string;
      readonly authorize?: (flow: {
        readonly scope: OAuthScope;
        readonly userId?: string;
        readonly initiatedBy?: string;
      }) => boolean;
    },
  ): Promise<OAuthCallbackResult>;
  getValidAccessToken(
    connectorId: OrgConnectorId,
    scope?: OAuthScope,
    userId?: string,
    requestedAccount?: string,
    teamId?: string,
  ): Promise<string | null>;
  listAllConnectedAccounts(connectorId: OrgConnectorId): readonly ConnectedConnectorAccountRef[];
  setDefaultAccount(
    providerId: string,
    accountId: string,
    scope?: OAuthScope,
    userId?: string,
    teamId?: string,
  ): boolean;
  updateAccountLabel(
    providerId: string,
    accountId: string,
    label: string,
    scope?: OAuthScope,
    userId?: string,
    teamId?: string,
  ): boolean;
  disconnect(
    providerId: string,
    scope?: OAuthScope,
    userId?: string,
    accountId?: string,
    teamId?: string,
  ): readonly OrgConnectorId[];
}

const DEFAULT_OAUTH_PROVIDERS: readonly OAuthProviderSpec[] = [
  {
    id: "google",
    displayName: "Google Workspace",
    description:
      "Connect one or many Google accounts (shared org inboxes or per-person personal accounts) for Gmail, Calendar, and Drive.",
    logoId: "google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    baseScopes: ["https://www.googleapis.com/auth/userinfo.email"],
    services: [
      {
        connectorId: "gmail",
        label: "Gmail",
        detail: "Search threads, read mail, draft & send replies, and stream inbox events",
        scopes: [
          "https://www.googleapis.com/auth/gmail.modify",
          "https://www.googleapis.com/auth/gmail.compose",
          "https://www.googleapis.com/auth/gmail.readonly",
        ],
        enableApiUrl: "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
      },
      {
        connectorId: "gcal",
        label: "Google Calendar",
        detail: "Check availability, read schedules, and create or update meetings",
        scopes: ["https://www.googleapis.com/auth/calendar"],
        enableApiUrl: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com",
      },
      {
        connectorId: "gdrive",
        label: "Google Drive & Docs",
        detail: "Search Drive, read Google Docs & Sheets, and draft new docs",
        scopes: [
          "https://www.googleapis.com/auth/drive.file",
          "https://www.googleapis.com/auth/drive.readonly",
        ],
        enableApiUrl: "https://console.cloud.google.com/apis/library/drive.googleapis.com",
      },
    ],
    extraAuthParams: {
      access_type: "offline",
      prompt: "select_account consent",
    },
    envClientIdKey: "HORIZON_GOOGLE_CLIENT_ID",
    envClientSecretKey: "HORIZON_GOOGLE_CLIENT_SECRET",
    consoleLinks: [
      {
        label: "Enable Gmail API",
        url: "https://console.cloud.google.com/apis/library/gmail.googleapis.com",
      },
      {
        label: "Enable Calendar API",
        url: "https://console.cloud.google.com/apis/library/calendar-json.googleapis.com",
      },
      {
        label: "Enable Drive API",
        url: "https://console.cloud.google.com/apis/library/drive.googleapis.com",
      },
      {
        label: "OAuth consent & Test users",
        url: "https://console.cloud.google.com/auth/audience",
      },
      {
        label: "Create Web OAuth Client",
        url: "https://console.cloud.google.com/auth/clients/create",
      },
    ],
    setupNote:
      "Configure Google Cloud once for the whole org. Select Application type → Web application, paste both allowlist URLs below, and add each teammate's email under Audience → Test users if the app is in Testing mode. Everyone can then add multiple work & personal Google accounts in one click.",
    async resolveAccount(accessToken, fetchImpl) {
      const userRes = await fetchImpl("https://www.googleapis.com/oauth2/v2/userinfo", {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      if (userRes?.ok) {
        const info = (await userRes.json()) as { email?: string };
        if (info.email?.trim()) {
          return info.email.trim();
        }
      }
      const gmailRes = await fetchImpl("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => null);
      if (gmailRes?.ok) {
        const data = (await gmailRes.json()) as { emailAddress?: string };
        if (data.emailAddress?.trim()) {
          return data.emailAddress.trim();
        }
      }
      return undefined;
    },
  },
];

function maskClientId(clientId: string): string {
  if (clientId.length <= 14) {
    return `${clientId.slice(0, 4)}…`;
  }
  return `${clientId.slice(0, 8)}…${clientId.slice(-6)}`;
}

function vaultTokenKey(
  connectorId: OrgConnectorId,
  scope: OAuthScope = "service",
  userId?: string,
  teamId?: string,
): string {
  if (scope === "personal" && userId?.trim()) {
    return `personal:${userId.trim()}:${connectorId}`;
  }
  if (scope === "team" && teamId?.trim()) {
    const slug = teamSlug(teamId);
    if (slug) {
      return `team:${slug}:${connectorId}`;
    }
  }
  return connectorId;
}

function normalizeAccountId(emailOrFallback: string): string {
  return emailOrFallback.trim().toLowerCase();
}

/**
 * Reusable BYOK OAuth 2.0 manager supporting multi-account pools across both:
 * - Org shared accounts (`scope: "service"`, e.g. support@, sales@)
 * - Per-person isolated personal accounts (`scope: "personal"` + `ownerUserId`, multiple accounts per person)
 */
export function createOAuthManager(options: OAuthManagerOptions): OAuthManager {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const providers = new Map<string, OAuthProviderSpec>();
  for (const spec of [...DEFAULT_OAUTH_PROVIDERS, ...(options.extraProviders ?? [])]) {
    providers.set(spec.id, spec);
  }
  const pendingFlows = new Map<string, PendingOAuthFlow>();

  for (const spec of providers.values()) {
    const envId = process.env[spec.envClientIdKey]?.trim();
    const envSecret = process.env[spec.envClientSecretKey]?.trim();
    if (envId && !options.secretVault.getNamed(`oauth:${spec.id}:client_id`)) {
      options.secretVault.setNamed(`oauth:${spec.id}:client_id`, envId);
    }
    if (envSecret && !options.secretVault.getNamed(`oauth:${spec.id}:client_secret`)) {
      options.secretVault.setNamed(`oauth:${spec.id}:client_secret`, envSecret);
    }
  }

  function readPersonalOwners(): string[] {
    const raw = options.secretVault.getNamed(PERSONAL_OWNERS_INDEX_KEY);
    if (!raw) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
    } catch {
      return [];
    }
  }

  function registerPersonalOwner(userId: string): void {
    const clean = userId.trim();
    if (!clean) {
      return;
    }
    const existing = readPersonalOwners();
    if (!existing.includes(clean)) {
      options.secretVault.setNamed(PERSONAL_OWNERS_INDEX_KEY, JSON.stringify([...existing, clean]));
    }
  }

  function readTeamOwners(): string[] {
    const raw = options.secretVault.getNamed(TEAM_OWNERS_INDEX_KEY);
    if (!raw) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : [];
    } catch {
      return [];
    }
  }

  function registerTeamOwner(teamId: string): void {
    const slug = teamSlug(teamId);
    if (!slug) {
      return;
    }
    const existing = readTeamOwners();
    if (!existing.includes(slug)) {
      options.secretVault.setNamed(TEAM_OWNERS_INDEX_KEY, JSON.stringify([...existing, slug]));
    }
  }

  function readPool(
    connectorId: OrgConnectorId,
    scope: OAuthScope,
    userId?: string,
    teamId?: string,
  ): OAuthAccountPool | null {
    const raw = options.secretVault.getNamed(vaultTokenKey(connectorId, scope, userId, teamId));
    return raw ? parseOAuthAccountPool(raw) : null;
  }

  function writePool(
    connectorId: OrgConnectorId,
    scope: OAuthScope,
    userId: string | undefined,
    teamId: string | undefined,
    pool: OAuthAccountPool | null,
  ): void {
    const key = vaultTokenKey(connectorId, scope, userId, teamId);
    if (!pool || pool.accounts.length === 0) {
      options.secretVault.deleteNamed(key);
      return;
    }
    options.secretVault.setNamed(key, JSON.stringify(pool));
  }

  function resolveClientCreds(spec: OAuthProviderSpec): {
    readonly clientId: string;
    readonly clientSecret: string;
  } {
    const clientId =
      options.secretVault.getNamed(`oauth:${spec.id}:client_id`)?.trim() ||
      process.env[spec.envClientIdKey]?.trim() ||
      "";
    const clientSecret =
      options.secretVault.getNamed(`oauth:${spec.id}:client_secret`)?.trim() ||
      process.env[spec.envClientSecretKey]?.trim() ||
      "";
    return { clientId, clientSecret };
  }

  function pruneExpiredStates(): void {
    const cutoff = nowMs() - PENDING_STATE_TTL_MS;
    for (const [key, flow] of pendingFlows.entries()) {
      if (flow.createdAtMs < cutoff) {
        pendingFlows.delete(key);
      }
    }
  }

  function buildUrls(providerId: string): {
    readonly origin: string;
    readonly redirectUri: string;
  } {
    const raw = options.getBaseUrl().trim().replace(/\/$/, "");
    let origin = raw || "http://127.0.0.1:4310";
    try {
      origin = new URL(origin).origin;
    } catch {
      origin = "http://127.0.0.1:4310";
    }
    return {
      origin,
      redirectUri: `${origin}/api/oauth/${encodeURIComponent(providerId)}/callback`,
    };
  }

  return {
    getProvider(providerId) {
      return providers.get(providerId);
    },

    listProviders(scope, userId, teamId) {
      const resolvedScope: OAuthScope =
        scope === "personal" ? "personal" : scope === "team" ? "team" : "service";
      return [...providers.values()].map((spec) => {
        const { origin, redirectUri } = buildUrls(spec.id);
        const { clientId, clientSecret } = resolveClientCreds(spec);
        const connectedConnectors: OrgConnectorId[] = [];
        const accountMap = new Map<
          string,
          {
            id: string;
            email: string;
            label?: string;
            scope: OAuthScope;
            ownerUserId?: string;
            teamId?: string;
            services: OrgConnectorId[];
            isDefault: boolean;
            hasRefreshToken: boolean;
          }
        >();

        const serviceStatuses = spec.services.map((svc) => {
          const pool = readPool(svc.connectorId, resolvedScope, userId, teamId);
          if (pool && pool.accounts.length > 0) {
            connectedConnectors.push(svc.connectorId);
            for (const acct of pool.accounts) {
              const existing = accountMap.get(acct.id);
              const isDef = acct.id === pool.defaultAccountId;
              if (existing) {
                if (!existing.services.includes(svc.connectorId)) {
                  existing.services.push(svc.connectorId);
                }
                existing.isDefault = existing.isDefault || isDef;
                existing.hasRefreshToken =
                  existing.hasRefreshToken || Boolean(acct.bundle.refreshToken);
                if (!existing.label && acct.label) {
                  existing.label = acct.label;
                }
              } else {
                accountMap.set(acct.id, {
                  id: acct.id,
                  email: acct.email,
                  ...(acct.label ? { label: acct.label } : {}),
                  scope: resolvedScope,
                  ...(resolvedScope === "personal" && userId ? { ownerUserId: userId } : {}),
                  ...(resolvedScope === "team" && teamId ? { teamId } : {}),
                  services: [svc.connectorId],
                  isDefault: isDef,
                  hasRefreshToken: Boolean(acct.bundle.refreshToken),
                });
              }
            }
          }
          return { ...svc, connected: Boolean(pool && pool.accounts.length > 0) };
        });

        const accounts: OAuthConnectedAccount[] = [...accountMap.values()].sort(
          (a, b) => Number(b.isDefault) - Number(a.isDefault) || a.email.localeCompare(b.email),
        );
        const defaultAcct = accounts.find((a) => a.isDefault) ?? accounts[0];

        return {
          id: spec.id,
          displayName: spec.displayName,
          description: spec.description,
          logoId: spec.logoId,
          scope: resolvedScope,
          ...(resolvedScope === "personal" && userId ? { ownerUserId: userId } : {}),
          ...(resolvedScope === "team" && teamId ? { teamId } : {}),
          services: serviceStatuses,
          accounts,
          redirectUri,
          javascriptOrigin: origin,
          consoleLinks: spec.consoleLinks,
          setupNote: spec.setupNote,
          clientConfigured: Boolean(clientId && clientSecret),
          ...(clientId ? { clientIdPreview: maskClientId(clientId) } : {}),
          connected: accounts.length > 0,
          connectedConnectors,
          ...(defaultAcct?.email ? { account: defaultAcct.email } : {}),
          hasRefreshToken: accounts.some((a) => a.hasRefreshToken),
        };
      });
    },

    saveClientCredentials(providerId, clientId, clientSecret) {
      const spec = providers.get(providerId);
      if (!spec) {
        throw new Error(`Unknown OAuth provider "${providerId}"`);
      }
      const cleanId = clientId.trim();
      const cleanSecret = clientSecret.trim();
      if (!cleanId) {
        throw new Error("OAuth Client ID is required");
      }
      options.secretVault.setNamed(`oauth:${spec.id}:client_id`, cleanId);
      if (cleanSecret) {
        options.secretVault.setNamed(`oauth:${spec.id}:client_secret`, cleanSecret);
      } else if (!options.secretVault.getNamed(`oauth:${spec.id}:client_secret`)) {
        throw new Error("OAuth Client Secret is required");
      }
    },

    startAuthorization(providerId, opts) {
      const spec = providers.get(providerId);
      if (!spec) {
        throw new Error(`Unknown OAuth provider "${providerId}"`);
      }
      const { clientId, clientSecret } = resolveClientCreds(spec);
      if (!clientId || !clientSecret) {
        throw new Error(`Save ${spec.displayName} Client ID and Client Secret first.`);
      }
      const scope: OAuthScope =
        opts?.scope === "personal" ? "personal" : opts?.scope === "team" ? "team" : "service";
      const userId = opts?.userId?.trim() || undefined;
      const teamId = opts?.teamId?.trim() || undefined;
      if (scope === "personal" && !userId) {
        throw new Error("Personal OAuth connections require a userId");
      }
      if (scope === "team" && (!teamId || !teamSlug(teamId))) {
        throw new Error("Team OAuth connections require a teamId");
      }
      const requested = opts?.services?.length
        ? spec.services.filter((s) => opts.services?.includes(s.connectorId))
        : spec.services;
      const activeServices = requested.length > 0 ? requested : spec.services;
      const scopeSet = new Set<string>(spec.baseScopes ?? []);
      for (const svc of activeServices) {
        for (const s of svc.scopes) {
          scopeSet.add(s);
        }
      }

      pruneExpiredStates();
      const { redirectUri } = buildUrls(spec.id);
      const state = randomBytes(24).toString("base64url");
      const codeVerifier = randomBytes(32).toString("base64url");
      const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
      const connectorIds = activeServices.map((s) => s.connectorId);
      const label = opts?.label?.trim().slice(0, 32) || undefined;
      const initiatedBy = opts?.initiatedBy?.trim() || undefined;
      pendingFlows.set(state, {
        providerId: spec.id,
        connectorIds,
        codeVerifier,
        redirectUri,
        scope,
        ...(userId ? { userId } : {}),
        ...(initiatedBy ? { initiatedBy } : {}),
        ...(teamId ? { teamId } : {}),
        ...(label ? { label } : {}),
        createdAtMs: nowMs(),
      });
      const qs = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: [...scopeSet].join(" "),
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        ...(spec.extraAuthParams ?? {}),
      });
      return {
        authorizeUrl: `${spec.authorizeUrl}?${qs.toString()}`,
        redirectUri,
        state,
        services: connectorIds,
      };
    },

    async handleCallback(providerId, params): Promise<OAuthCallbackResult> {
      const spec = providers.get(providerId);
      if (!spec) {
        return { ok: false, providerId, error: "Unknown OAuth provider" };
      }
      if (params.error) {
        return { ok: false, providerId, error: `Provider returned error: ${params.error}` };
      }
      const state = params.state?.trim() ?? "";
      const code = params.code?.trim() ?? "";
      if (!state || !code) {
        return { ok: false, providerId, error: "Missing authorization code or state" };
      }
      pruneExpiredStates();
      const pending = pendingFlows.get(state);
      pendingFlows.delete(state);
      if (!pending || pending.providerId !== spec.id) {
        return {
          ok: false,
          providerId,
          error: "Invalid or expired OAuth state — please try again",
        };
      }
      if (
        params.authorize &&
        !params.authorize({
          scope: pending.scope,
          ...(pending.userId ? { userId: pending.userId } : {}),
          ...(pending.initiatedBy ? { initiatedBy: pending.initiatedBy } : {}),
        })
      ) {
        return {
          ok: false,
          providerId,
          error: "Authorization is no longer valid for this account.",
        };
      }

      const { clientId, clientSecret } = resolveClientCreds(spec);
      if (!clientId || !clientSecret) {
        return { ok: false, providerId, error: "OAuth client credentials are not configured" };
      }

      const form = new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: pending.redirectUri,
        grant_type: "authorization_code",
        code_verifier: pending.codeVerifier,
      });
      const tokenRes = await fetchImpl(spec.tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!tokenRes.ok) {
        const detail = await tokenRes.text().catch(() => "");
        return {
          ok: false,
          providerId,
          error: `Token exchange failed (HTTP ${tokenRes.status})${detail ? `: ${detail.slice(0, 160)}` : ""}`,
        };
      }
      const tokenData = (await tokenRes.json()) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!tokenData.access_token) {
        return { ok: false, providerId, error: "OAuth provider returned no access_token" };
      }

      const email =
        (await spec.resolveAccount(tokenData.access_token, fetchImpl).catch(() => undefined)) ??
        `account-${randomBytes(3).toString("hex")}`;
      const accountId = normalizeAccountId(email);
      const expiresAtMs = nowMs() + Math.max(60, Number(tokenData.expires_in ?? 3600)) * 1000;

      if (pending.scope === "personal" && pending.userId) {
        registerPersonalOwner(pending.userId);
      }
      if (pending.scope === "team" && pending.teamId) {
        registerTeamOwner(pending.teamId);
      }

      for (const connectorId of pending.connectorIds) {
        const existingPool = readPool(connectorId, pending.scope, pending.userId, pending.teamId);
        const existingEntry = existingPool?.accounts.find((a) => a.id === accountId);
        const refreshToken = tokenData.refresh_token?.trim() || existingEntry?.bundle.refreshToken;
        const label = pending.label || existingEntry?.label;
        const bundle: OAuthTokenBundle = {
          accessToken: tokenData.access_token,
          ...(refreshToken ? { refreshToken } : {}),
          expiresAtMs,
          clientId,
          clientSecret,
          tokenUrl: spec.tokenUrl,
          account: email,
        };
        const entry: OAuthAccountEntry = {
          id: accountId,
          email,
          ...(label ? { label } : {}),
          scope: pending.scope,
          ...(pending.scope === "personal" && pending.userId
            ? { ownerUserId: pending.userId }
            : {}),
          ...(pending.scope === "team" && pending.teamId ? { teamId: pending.teamId } : {}),
          bundle,
        };
        const nextAccounts = existingPool
          ? existingEntry
            ? existingPool.accounts.map((a) => (a.id === accountId ? entry : a))
            : [...existingPool.accounts, entry]
          : [entry];
        const nextPool: OAuthAccountPool = {
          kind: "oauth_account_pool",
          defaultAccountId: existingPool?.defaultAccountId ?? accountId,
          accounts: nextAccounts,
        };
        writePool(connectorId, pending.scope, pending.userId, pending.teamId, nextPool);
      }

      return {
        ok: true,
        providerId: spec.id,
        connectorIds: pending.connectorIds,
        scope: pending.scope,
        ...(pending.userId ? { userId: pending.userId } : {}),
        ...(pending.teamId ? { teamId: pending.teamId } : {}),
        accountId,
        account: email,
        ...(pending.label ? { label: pending.label } : {}),
      };
    },

    async getValidAccessToken(
      connectorId,
      scope,
      userId,
      requestedAccount,
      teamId,
    ): Promise<string | null> {
      const resolvedScope: OAuthScope =
        scope === "personal" ? "personal" : scope === "team" ? "team" : "service";
      const key = vaultTokenKey(connectorId, resolvedScope, userId, teamId);
      const raw = options.secretVault.getNamed(key);
      if (!raw) {
        return null;
      }
      return resolveOAuthAccessToken(
        raw,
        fetchImpl,
        (serializedNext) => {
          options.secretVault.setNamed(key, serializedNext);
        },
        requestedAccount,
      );
    },

    listAllConnectedAccounts(connectorId): readonly ConnectedConnectorAccountRef[] {
      const refs: ConnectedConnectorAccountRef[] = [];
      const orgPool = readPool(connectorId, "service");
      for (const acct of orgPool?.accounts ?? []) {
        refs.push({
          id: acct.id,
          email: acct.email,
          ...(acct.label ? { label: acct.label } : {}),
          scope: "service",
        });
      }
      for (const slug of readTeamOwners()) {
        const teamPool = readPool(connectorId, "team", undefined, slug);
        for (const acct of teamPool?.accounts ?? []) {
          refs.push({
            id: acct.id,
            email: acct.email,
            ...(acct.label ? { label: acct.label } : {}),
            scope: "team",
            teamId: acct.teamId ?? slug,
          });
        }
      }
      for (const ownerUserId of readPersonalOwners()) {
        const personalPool = readPool(connectorId, "personal", ownerUserId);
        for (const acct of personalPool?.accounts ?? []) {
          refs.push({
            id: acct.id,
            email: acct.email,
            ...(acct.label ? { label: acct.label } : {}),
            scope: "personal",
            ownerUserId,
          });
        }
      }
      return refs;
    },

    setDefaultAccount(providerId, accountId, scope, userId, teamId): boolean {
      const spec = providers.get(providerId);
      if (!spec) {
        return false;
      }
      const resolvedScope: OAuthScope =
        scope === "personal" ? "personal" : scope === "team" ? "team" : "service";
      const norm = normalizeAccountId(accountId);
      let updated = false;
      for (const svc of spec.services) {
        const pool = readPool(svc.connectorId, resolvedScope, userId, teamId);
        if (pool?.accounts.some((a) => a.id === norm)) {
          writePool(svc.connectorId, resolvedScope, userId, teamId, {
            ...pool,
            defaultAccountId: norm,
          });
          updated = true;
        }
      }
      return updated;
    },

    updateAccountLabel(providerId, accountId, label, scope, userId, teamId): boolean {
      const spec = providers.get(providerId);
      if (!spec) {
        return false;
      }
      const resolvedScope: OAuthScope =
        scope === "personal" ? "personal" : scope === "team" ? "team" : "service";
      const norm = normalizeAccountId(accountId);
      const cleanLabel = label.trim().slice(0, 32);
      let updated = false;
      for (const svc of spec.services) {
        const pool = readPool(svc.connectorId, resolvedScope, userId, teamId);
        if (pool?.accounts.some((a) => a.id === norm)) {
          writePool(svc.connectorId, resolvedScope, userId, teamId, {
            ...pool,
            accounts: pool.accounts.map((a) => {
              if (a.id !== norm) {
                return a;
              }
              const next: OAuthAccountEntry = {
                id: a.id,
                email: a.email,
                scope: a.scope,
                ...(a.ownerUserId ? { ownerUserId: a.ownerUserId } : {}),
                ...(a.teamId ? { teamId: a.teamId } : {}),
                ...(cleanLabel ? { label: cleanLabel } : {}),
                bundle: a.bundle,
              };
              return next;
            }),
          });
          updated = true;
        }
      }
      return updated;
    },

    disconnect(providerId, scope, userId, accountId, teamId): readonly OrgConnectorId[] {
      const spec = providers.get(providerId);
      if (!spec) {
        return [];
      }
      const resolvedScope: OAuthScope =
        scope === "personal" ? "personal" : scope === "team" ? "team" : "service";
      const normTarget = accountId ? normalizeAccountId(accountId) : null;
      const removed: OrgConnectorId[] = [];
      for (const svc of spec.services) {
        if (!normTarget) {
          const key = vaultTokenKey(svc.connectorId, resolvedScope, userId, teamId);
          if (options.secretVault.deleteNamed(key)) {
            removed.push(svc.connectorId);
          }
          continue;
        }
        const pool = readPool(svc.connectorId, resolvedScope, userId, teamId);
        if (!pool || !pool.accounts.some((a) => a.id === normTarget)) {
          continue;
        }
        const remaining = pool.accounts.filter((a) => a.id !== normTarget);
        if (remaining.length === 0) {
          writePool(svc.connectorId, resolvedScope, userId, teamId, null);
          removed.push(svc.connectorId);
        } else {
          const nextDefault =
            pool.defaultAccountId === normTarget ? (remaining[0]?.id ?? "") : pool.defaultAccountId;
          writePool(svc.connectorId, resolvedScope, userId, teamId, {
            kind: "oauth_account_pool",
            defaultAccountId: nextDefault,
            accounts: remaining,
          });
          removed.push(svc.connectorId);
        }
      }
      return removed;
    },
  };
}
