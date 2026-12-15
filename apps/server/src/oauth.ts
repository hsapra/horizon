import { createHash, randomBytes } from "node:crypto";
import {
  type OAuthTokenBundle,
  type OrgConnectorId,
  parseOAuthTokenBundle,
  resolveOAuthAccessToken,
} from "@horizon/proxy";
import type { EncryptedHostVault } from "./vault.js";

const PENDING_STATE_TTL_MS = 10 * 60 * 1_000;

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

export interface OAuthProviderStatus {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly logoId: string;
  readonly services: readonly (OAuthServiceOption & { readonly connected: boolean })[];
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

interface PendingOAuthFlow {
  readonly providerId: string;
  readonly connectorIds: readonly OrgConnectorId[];
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly scope: "service" | "personal";
  readonly userId?: string;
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
  readonly scope?: "service" | "personal";
  readonly userId?: string;
  readonly account?: string;
  readonly error?: string;
}

export interface OAuthManager {
  listProviders(scope?: "service" | "personal", userId?: string): readonly OAuthProviderStatus[];
  getProvider(providerId: string): OAuthProviderSpec | undefined;
  saveClientCredentials(providerId: string, clientId: string, clientSecret: string): void;
  startAuthorization(
    providerId: string,
    opts?: {
      readonly services?: readonly OrgConnectorId[];
      readonly scope?: "service" | "personal";
      readonly userId?: string;
    },
  ): {
    readonly authorizeUrl: string;
    readonly redirectUri: string;
    readonly state: string;
    readonly services: readonly OrgConnectorId[];
  };
  handleCallback(
    providerId: string,
    params: { readonly code?: string; readonly state?: string; readonly error?: string },
  ): Promise<OAuthCallbackResult>;
  getValidAccessToken(
    connectorId: OrgConnectorId,
    scope?: "service" | "personal",
    userId?: string,
  ): Promise<string | null>;
  disconnect(
    providerId: string,
    scope?: "service" | "personal",
    userId?: string,
  ): readonly OrgConnectorId[];
}

const DEFAULT_OAUTH_PROVIDERS: readonly OAuthProviderSpec[] = [
  {
    id: "google",
    displayName: "Google Workspace",
    description:
      "One Google OAuth 2.0 connection for Gmail, Google Calendar, and Google Drive & Docs.",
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
      prompt: "consent",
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
      "In Google Cloud, select Application type → Web application, paste both allowlist URLs below verbatim, and add your own email under Audience → Test users if the app is in Testing mode.",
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
  scope: "service" | "personal" = "service",
  userId?: string,
): string {
  if (scope === "personal" && userId?.trim()) {
    return `personal:${userId.trim()}:${connectorId}`;
  }
  return connectorId;
}

/**
 * Reusable BYOK OAuth 2.0 manager (PKCE S256 + CSRF state + encrypted host-vault storage +
 * transparent refresh-token rotation) supporting multi-service suites like Google Workspace
 * (Gmail + Calendar + Drive) and any future OAuth provider.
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

    listProviders(scope, userId) {
      const resolvedScope = scope ?? "service";
      return [...providers.values()].map((spec) => {
        const { origin, redirectUri } = buildUrls(spec.id);
        const { clientId, clientSecret } = resolveClientCreds(spec);
        let account: string | undefined;
        let hasRefreshToken = false;
        const connectedConnectors: OrgConnectorId[] = [];
        const serviceStatuses = spec.services.map((svc) => {
          const rawStored = options.secretVault.getNamed(
            vaultTokenKey(svc.connectorId, resolvedScope, userId),
          );
          const bundle = rawStored ? parseOAuthTokenBundle(rawStored) : null;
          if (rawStored) {
            connectedConnectors.push(svc.connectorId);
            if (!account && bundle?.account) {
              account = bundle.account;
            }
            if (bundle?.refreshToken) {
              hasRefreshToken = true;
            }
          }
          return { ...svc, connected: Boolean(rawStored) };
        });
        return {
          id: spec.id,
          displayName: spec.displayName,
          description: spec.description,
          logoId: spec.logoId,
          services: serviceStatuses,
          redirectUri,
          javascriptOrigin: origin,
          consoleLinks: spec.consoleLinks,
          setupNote: spec.setupNote,
          clientConfigured: Boolean(clientId && clientSecret),
          ...(clientId ? { clientIdPreview: maskClientId(clientId) } : {}),
          connected: connectedConnectors.length > 0,
          connectedConnectors,
          ...(account ? { account } : {}),
          hasRefreshToken,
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
      pendingFlows.set(state, {
        providerId: spec.id,
        connectorIds,
        codeVerifier,
        redirectUri,
        scope: opts?.scope ?? "service",
        ...(opts?.userId ? { userId: opts.userId } : {}),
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

      const account = await spec
        .resolveAccount(tokenData.access_token, fetchImpl)
        .catch(() => undefined);
      const expiresAtMs = nowMs() + Math.max(60, Number(tokenData.expires_in ?? 3600)) * 1000;

      for (const connectorId of pending.connectorIds) {
        const key = vaultTokenKey(connectorId, pending.scope, pending.userId);
        const existingRaw = options.secretVault.getNamed(key);
        const existingBundle = existingRaw ? parseOAuthTokenBundle(existingRaw) : null;
        const refreshToken = tokenData.refresh_token?.trim() || existingBundle?.refreshToken;
        const bundle: OAuthTokenBundle = {
          accessToken: tokenData.access_token,
          ...(refreshToken ? { refreshToken } : {}),
          expiresAtMs,
          clientId,
          clientSecret,
          tokenUrl: spec.tokenUrl,
          ...(account ? { account } : {}),
        };
        options.secretVault.setNamed(key, JSON.stringify(bundle));
      }

      return {
        ok: true,
        providerId: spec.id,
        connectorIds: pending.connectorIds,
        scope: pending.scope,
        ...(pending.userId ? { userId: pending.userId } : {}),
        ...(account ? { account } : {}),
      };
    },

    async getValidAccessToken(connectorId, scope, userId): Promise<string | null> {
      const key = vaultTokenKey(connectorId, scope ?? "service", userId);
      const raw = options.secretVault.getNamed(key);
      if (!raw) {
        return null;
      }
      return resolveOAuthAccessToken(raw, fetchImpl, (updated) => {
        options.secretVault.setNamed(key, JSON.stringify(updated));
      });
    },

    disconnect(providerId, scope, userId): readonly OrgConnectorId[] {
      const spec = providers.get(providerId);
      if (!spec) {
        return [];
      }
      const resolvedScope = scope ?? "service";
      const removed: OrgConnectorId[] = [];
      for (const svc of spec.services) {
        const key = vaultTokenKey(svc.connectorId, resolvedScope, userId);
        if (options.secretVault.deleteNamed(key)) {
          removed.push(svc.connectorId);
        }
      }
      return removed;
    },
  };
}
