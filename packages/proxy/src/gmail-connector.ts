import type { ConnectorOptions } from "./connectors.js";
import { type RpcToolDefinition, connectorWriteError } from "./types.js";

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface OAuthTokenBundle {
  readonly accessToken: string;
  readonly refreshToken?: string;
  readonly expiresAtMs?: number;
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly tokenUrl?: string;
  readonly account?: string;
}

export interface OAuthAccountEntry {
  readonly id: string;
  readonly email: string;
  readonly label?: string;
  readonly scope: "service" | "team" | "personal";
  readonly ownerUserId?: string;
  readonly teamId?: string;
  readonly bundle: OAuthTokenBundle;
}

export interface OAuthAccountPool {
  readonly kind: "oauth_account_pool";
  readonly defaultAccountId: string;
  readonly accounts: readonly OAuthAccountEntry[];
}

export function parseOAuthTokenBundle(raw: string): OAuthTokenBundle | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof parsed.accessToken !== "string" || !parsed.accessToken.trim()) {
      return null;
    }
    return {
      accessToken: parsed.accessToken.trim(),
      ...(typeof parsed.refreshToken === "string" && parsed.refreshToken.trim()
        ? { refreshToken: parsed.refreshToken.trim() }
        : {}),
      ...(typeof parsed.expiresAtMs === "number" && Number.isFinite(parsed.expiresAtMs)
        ? { expiresAtMs: parsed.expiresAtMs }
        : {}),
      ...(typeof parsed.clientId === "string" && parsed.clientId.trim()
        ? { clientId: parsed.clientId.trim() }
        : {}),
      ...(typeof parsed.clientSecret === "string" && parsed.clientSecret.trim()
        ? { clientSecret: parsed.clientSecret.trim() }
        : {}),
      ...(typeof parsed.tokenUrl === "string" && parsed.tokenUrl.trim()
        ? { tokenUrl: parsed.tokenUrl.trim() }
        : {}),
      ...(typeof parsed.account === "string" && parsed.account.trim()
        ? { account: parsed.account.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export function parseOAuthAccountPool(raw: string): OAuthAccountPool | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.kind === "oauth_account_pool" && Array.isArray(parsed.accounts)) {
      const accounts: OAuthAccountEntry[] = [];
      for (const item of parsed.accounts) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const rec = item as Record<string, unknown>;
        const bundleRaw =
          rec.bundle && typeof rec.bundle === "object" ? JSON.stringify(rec.bundle) : "";
        const bundle = parseOAuthTokenBundle(bundleRaw);
        const id = typeof rec.id === "string" ? rec.id.trim() : "";
        const email =
          typeof rec.email === "string" && rec.email.trim()
            ? rec.email.trim()
            : (bundle?.account ?? id);
        if (!id || !bundle) {
          continue;
        }
        accounts.push({
          id,
          email,
          ...(typeof rec.label === "string" && rec.label.trim() ? { label: rec.label.trim() } : {}),
          scope: rec.scope === "personal" ? "personal" : rec.scope === "team" ? "team" : "service",
          ...(typeof rec.ownerUserId === "string" && rec.ownerUserId.trim()
            ? { ownerUserId: rec.ownerUserId.trim() }
            : {}),
          ...(typeof rec.teamId === "string" && rec.teamId.trim()
            ? { teamId: rec.teamId.trim() }
            : {}),
          bundle,
        });
      }
      if (accounts.length === 0) {
        return null;
      }
      const defaultAccountId =
        typeof parsed.defaultAccountId === "string" &&
        accounts.some((a) => a.id === parsed.defaultAccountId)
          ? parsed.defaultAccountId
          : (accounts[0]?.id ?? "");
      return { kind: "oauth_account_pool", defaultAccountId, accounts };
    }
  } catch {
    return null;
  }
  // Upgrade legacy single OAuthTokenBundle seamlessly into a 1-account pool view.
  const single = parseOAuthTokenBundle(trimmed);
  if (single) {
    const email = single.account ?? "default";
    return {
      kind: "oauth_account_pool",
      defaultAccountId: email,
      accounts: [{ id: email, email, scope: "service", bundle: single }],
    };
  }
  return null;
}

export function listOAuthAccountsFromSecret(rawSecret: string): readonly {
  readonly id: string;
  readonly email: string;
  readonly label?: string;
  readonly isDefault: boolean;
}[] {
  const pool = parseOAuthAccountPool(rawSecret);
  if (!pool) {
    return [];
  }
  return pool.accounts.map((a) => ({
    id: a.id,
    email: a.email,
    ...(a.label ? { label: a.label } : {}),
    isDefault: a.id === pool.defaultAccountId,
  }));
}

function selectAccountEntry(pool: OAuthAccountPool, requestedAccount?: string): OAuthAccountEntry {
  const query = requestedAccount?.trim().toLowerCase();
  if (query) {
    const matched = pool.accounts.find(
      (a) =>
        a.id.toLowerCase() === query ||
        a.email.toLowerCase() === query ||
        a.label?.toLowerCase() === query,
    );
    if (!matched) {
      const available = pool.accounts
        .map((a) => (a.label ? `${a.email} (${a.label})` : a.email))
        .join(", ");
      throw new Error(
        `Unknown OAuth account "${requestedAccount}". Connected accounts: ${available || "none"}`,
      );
    }
    return matched;
  }
  return (
    pool.accounts.find((a) => a.id === pool.defaultAccountId) ??
    (pool.accounts[0] as OAuthAccountEntry)
  );
}

async function refreshBundleIfNeeded(
  bundle: OAuthTokenBundle,
  fetchFn: typeof fetch,
): Promise<{ readonly bundle: OAuthTokenBundle; readonly refreshed: boolean }> {
  const now = Date.now();
  const expired = bundle.expiresAtMs !== undefined && now >= bundle.expiresAtMs - 60_000;
  if (!expired || !bundle.refreshToken || !bundle.clientId || !bundle.clientSecret) {
    return { bundle, refreshed: false };
  }
  const tokenUrl = bundle.tokenUrl || GOOGLE_TOKEN_URL;
  const body = new URLSearchParams({
    client_id: bundle.clientId,
    client_secret: bundle.clientSecret,
    refresh_token: bundle.refreshToken,
    grant_type: "refresh_token",
  });
  const res = await fetchFn(tokenUrl, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`OAuth token refresh failed (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error("OAuth token refresh returned no access_token");
  }
  return {
    refreshed: true,
    bundle: {
      ...bundle,
      accessToken: data.access_token,
      expiresAtMs: now + Math.max(60, Number(data.expires_in ?? 3600)) * 1000,
    },
  };
}

/**
 * Resolves a live Bearer access token from a plain token string, single OAuthTokenBundle,
 * or multi-account OAuthAccountPool (matching `requestedAccount` by email, label, or ID),
 * transparently refreshing expired tokens via `refresh_token`.
 */
export async function resolveOAuthAccessToken(
  rawSecret: string,
  fetchFn: typeof fetch = fetch,
  onRefreshed?: (serializedNext: string) => void,
  requestedAccount?: string,
): Promise<string> {
  const pool = parseOAuthAccountPool(rawSecret);
  if (!pool) {
    return rawSecret.trim();
  }
  const entry = selectAccountEntry(pool, requestedAccount);
  const { bundle: nextBundle, refreshed } = await refreshBundleIfNeeded(entry.bundle, fetchFn);
  if (refreshed && onRefreshed) {
    const nextPool: OAuthAccountPool = {
      ...pool,
      accounts: pool.accounts.map((a) => (a.id === entry.id ? { ...a, bundle: nextBundle } : a)),
    };
    onRefreshed(JSON.stringify(nextPool));
  }
  return nextBundle.accessToken;
}

interface GmailHeader {
  readonly name?: string;
  readonly value?: string;
}

interface GmailMessagePart {
  readonly mimeType?: string;
  readonly body?: { readonly data?: string };
  readonly parts?: readonly GmailMessagePart[];
}

interface GmailApiMessage {
  readonly id: string;
  readonly threadId: string;
  readonly labelIds?: readonly string[];
  readonly snippet?: string;
  readonly internalDate?: string;
  readonly payload?: {
    readonly headers?: readonly GmailHeader[];
    readonly mimeType?: string;
    readonly body?: { readonly data?: string };
    readonly parts?: readonly GmailMessagePart[];
  };
}

function getHeader(headers: readonly GmailHeader[] | undefined, name: string): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name?.toLowerCase() === lower)?.value ?? "";
}

function decodeBase64Url(data?: string): string {
  if (!data) {
    return "";
  }
  try {
    return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  } catch {
    return "";
  }
}

function extractBodyText(payload?: GmailApiMessage["payload"]): string {
  if (!payload) {
    return "";
  }
  const findPart = (part: GmailMessagePart | undefined, targetMime: string): string | undefined => {
    if (!part) {
      return undefined;
    }
    if (part.mimeType === targetMime && part.body?.data) {
      return decodeBase64Url(part.body.data);
    }
    for (const child of part.parts ?? []) {
      const hit = findPart(child, targetMime);
      if (hit) {
        return hit;
      }
    }
    return undefined;
  };
  const plain = findPart(payload, "text/plain");
  if (plain) {
    return plain.trim().slice(0, 8_000);
  }
  const html = findPart(payload, "text/html");
  if (html) {
    return html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 8_000);
  }
  return decodeBase64Url(payload.body?.data).trim().slice(0, 8_000);
}

function sanitizeHeaderValue(raw: string): string {
  return raw.replace(/[\r\n]+/g, " ").trim();
}

function encodeRfc2822Message(input: {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly cc?: string;
  readonly inReplyTo?: string;
}): string {
  const lines = [
    `To: ${sanitizeHeaderValue(input.to)}`,
    ...(input.cc ? [`Cc: ${sanitizeHeaderValue(input.cc)}`] : []),
    `Subject: ${sanitizeHeaderValue(input.subject)}`,
    ...(input.inReplyTo
      ? [
          `In-Reply-To: ${sanitizeHeaderValue(input.inReplyTo)}`,
          `References: ${sanitizeHeaderValue(input.inReplyTo)}`,
        ]
      : []),
    'Content-Type: text/plain; charset="UTF-8"',
    "MIME-Version: 1.0",
    "",
    input.body,
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function requireNonEmpty(raw: unknown, field: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Gmail tool requires non-empty "${field}"`);
  }
  return raw.trim();
}

/**
 * Native Gmail REST API v1 connector tools plugged into `@horizon/proxy`.
 * Uses host-vault OAuth 2.0 tokens with automatic refresh; sandboxes never receive raw credentials.
 */
export function createGmailConnectorTools(
  options?: ConnectorOptions,
): readonly RpcToolDefinition[] {
  const fetchFn = options?.fetchImpl ?? fetch;
  const baseUrl = (options?.apiBaseUrl ?? GMAIL_API_BASE).replace(/\/$/, "");

  const gmailFetch = async (
    rawSecret: string,
    path: string,
    init?: RequestInit,
    account?: string,
  ): Promise<Response> => {
    const accessToken = await resolveOAuthAccessToken(rawSecret, fetchFn, undefined, account);
    return fetchFn(`${baseUrl}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${accessToken}`,
        "content-type": "application/json",
        ...init?.headers,
      },
    });
  };

  const optAccount = (args: Record<string, unknown>): string | undefined =>
    typeof args.account === "string" && args.account.trim() ? args.account.trim() : undefined;

  return [
    {
      name: "gmail.listAccounts",
      connector: "gmail",
      scope: "service",
      effect: "read",
      description:
        "List connected Gmail accounts (email, label, default) available to target via `account`",
      inputSchema: "{}",
      async handler({ injectedSecret }) {
        return { accounts: listOAuthAccountsFromSecret(injectedSecret) };
      },
    },
    {
      name: "gmail.search",
      connector: "gmail",
      scope: "service",
      effect: "read",
      description:
        "Search Gmail messages using Gmail query syntax (e.g. is:unread, from:alice); pass `account` to target a specific inbox",
      inputSchema: "{ query?: string, maxResults?: number, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const q = typeof args.query === "string" ? args.query.trim() : "";
        const maxResults = clampInt(args.maxResults, 1, 25, 10);
        const qs = new URLSearchParams({
          maxResults: String(maxResults),
          ...(q ? { q } : {}),
        });
        const listRes = await gmailFetch(
          injectedSecret,
          `/messages?${qs.toString()}`,
          undefined,
          account,
        );
        if (!listRes.ok) {
          throw new Error(`Gmail search failed (HTTP ${listRes.status})`);
        }
        const listData = (await listRes.json()) as {
          messages?: readonly { readonly id: string; readonly threadId: string }[];
        };
        const ids = (listData.messages ?? []).slice(0, maxResults);
        const summaries = await Promise.all(
          ids.map(async ({ id }) => {
            const metaRes = await gmailFetch(
              injectedSecret,
              `/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date`,
              undefined,
              account,
            );
            if (!metaRes.ok) {
              return { id, threadId: id, error: `HTTP ${metaRes.status}` };
            }
            const msg = (await metaRes.json()) as GmailApiMessage;
            return {
              id: msg.id,
              threadId: msg.threadId,
              from: getHeader(msg.payload?.headers, "From"),
              to: getHeader(msg.payload?.headers, "To"),
              subject: getHeader(msg.payload?.headers, "Subject"),
              date: getHeader(msg.payload?.headers, "Date"),
              snippet: msg.snippet ?? "",
              labelIds: msg.labelIds ?? [],
            };
          }),
        );
        return { query: q || "all", ...(account ? { account } : {}), messages: summaries };
      },
    },
    {
      name: "gmail.getThread",
      connector: "gmail",
      scope: "service",
      effect: "read",
      description: "Read all messages in a Gmail thread in chronological order",
      inputSchema: "{ threadId: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const threadId = requireNonEmpty(args.threadId, "threadId");
        const res = await gmailFetch(
          injectedSecret,
          `/threads/${encodeURIComponent(threadId)}?format=full`,
          undefined,
          account,
        );
        if (!res.ok) {
          throw new Error(`Gmail getThread failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          id: string;
          historyId?: string;
          messages?: readonly GmailApiMessage[];
        };
        return {
          threadId: data.id,
          ...(data.historyId ? { historyId: data.historyId } : {}),
          messages: (data.messages ?? []).map((msg) => ({
            id: msg.id,
            from: getHeader(msg.payload?.headers, "From"),
            to: getHeader(msg.payload?.headers, "To"),
            cc: getHeader(msg.payload?.headers, "Cc"),
            subject: getHeader(msg.payload?.headers, "Subject"),
            date: getHeader(msg.payload?.headers, "Date"),
            messageIdHeader: getHeader(msg.payload?.headers, "Message-ID"),
            labelIds: msg.labelIds ?? [],
            body: extractBodyText(msg.payload) || msg.snippet || "",
          })),
        };
      },
    },
    {
      name: "gmail.getMessage",
      connector: "gmail",
      scope: "service",
      effect: "read",
      description: "Fetch a single Gmail message with headers and decoded plain-text body",
      inputSchema: "{ messageId: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const messageId = requireNonEmpty(args.messageId, "messageId");
        const res = await gmailFetch(
          injectedSecret,
          `/messages/${encodeURIComponent(messageId)}?format=full`,
          undefined,
          account,
        );
        if (!res.ok) {
          throw new Error(`Gmail getMessage failed (HTTP ${res.status})`);
        }
        const msg = (await res.json()) as GmailApiMessage;
        return {
          id: msg.id,
          threadId: msg.threadId,
          from: getHeader(msg.payload?.headers, "From"),
          to: getHeader(msg.payload?.headers, "To"),
          cc: getHeader(msg.payload?.headers, "Cc"),
          subject: getHeader(msg.payload?.headers, "Subject"),
          date: getHeader(msg.payload?.headers, "Date"),
          messageIdHeader: getHeader(msg.payload?.headers, "Message-ID"),
          labelIds: msg.labelIds ?? [],
          body: extractBodyText(msg.payload) || msg.snippet || "",
        };
      },
    },
    {
      name: "gmail.listLabels",
      connector: "gmail",
      scope: "service",
      effect: "read",
      description: "List labels available in the connected Gmail mailbox",
      inputSchema: "{ account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const res = await gmailFetch(injectedSecret, "/labels", undefined, account);
        if (!res.ok) {
          throw new Error(`Gmail listLabels failed (HTTP ${res.status})`);
        }
        const data = (await res.json()) as {
          labels?: readonly {
            readonly id: string;
            readonly name: string;
            readonly type?: string;
          }[];
        };
        return {
          labels: (data.labels ?? []).map((l) => ({
            id: l.id,
            name: l.name,
            type: l.type ?? "user",
          })),
        };
      },
    },
    {
      name: "gmail.createDraft",
      connector: "gmail",
      scope: "service",
      effect: "write",
      description: "Create a Gmail draft (optionally attached to an existing thread for review)",
      inputSchema:
        "{ to: string, subject: string, body: string, cc?: string, threadId?: string, inReplyTo?: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const to = requireNonEmpty(args.to, "to");
        const subject = requireNonEmpty(args.subject, "subject");
        const body = requireNonEmpty(args.body, "body");
        const cc = typeof args.cc === "string" && args.cc.trim() ? args.cc.trim() : undefined;
        const threadId =
          typeof args.threadId === "string" && args.threadId.trim()
            ? args.threadId.trim()
            : undefined;
        const inReplyTo =
          typeof args.inReplyTo === "string" && args.inReplyTo.trim()
            ? args.inReplyTo.trim()
            : undefined;
        const raw = encodeRfc2822Message({
          to,
          subject,
          body,
          ...(cc ? { cc } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
        });
        const res = await gmailFetch(
          injectedSecret,
          "/drafts",
          {
            method: "POST",
            body: JSON.stringify({
              message: { raw, ...(threadId ? { threadId } : {}) },
            }),
          },
          account,
        );
        if (!res.ok) {
          throw connectorWriteError("Gmail createDraft", res.status);
        }
        const data = (await res.json()) as {
          id?: string;
          message?: { id?: string; threadId?: string };
        };
        return {
          ok: true,
          draftId: data.id ?? "",
          messageId: data.message?.id ?? "",
          threadId: data.message?.threadId ?? threadId ?? "",
          to,
          subject,
        };
      },
    },
    {
      name: "gmail.sendMessage",
      connector: "gmail",
      scope: "service",
      effect: "write",
      description: "Send an email or reply to a thread via Gmail",
      inputSchema:
        "{ to: string, subject: string, body: string, cc?: string, threadId?: string, inReplyTo?: string, account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const to = requireNonEmpty(args.to, "to");
        const subject = requireNonEmpty(args.subject, "subject");
        const body = requireNonEmpty(args.body, "body");
        const cc = typeof args.cc === "string" && args.cc.trim() ? args.cc.trim() : undefined;
        const threadId =
          typeof args.threadId === "string" && args.threadId.trim()
            ? args.threadId.trim()
            : undefined;
        const inReplyTo =
          typeof args.inReplyTo === "string" && args.inReplyTo.trim()
            ? args.inReplyTo.trim()
            : undefined;
        const raw = encodeRfc2822Message({
          to,
          subject,
          body,
          ...(cc ? { cc } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
        });
        const res = await gmailFetch(
          injectedSecret,
          "/messages/send",
          {
            method: "POST",
            body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }),
          },
          account,
        );
        if (!res.ok) {
          throw connectorWriteError("Gmail sendMessage", res.status);
        }
        const data = (await res.json()) as { id?: string; threadId?: string };
        return {
          ok: true,
          messageId: data.id ?? "",
          threadId: data.threadId ?? threadId ?? "",
          to,
          subject,
        };
      },
    },
    {
      name: "gmail.modifyLabels",
      connector: "gmail",
      scope: "service",
      effect: "write",
      description: "Add or remove labels on a Gmail message (archive, mark read, triage)",
      inputSchema:
        "{ messageId: string, addLabels?: string[], removeLabels?: string[], account?: string }",
      async handler({ injectedSecret, args }) {
        const account = optAccount(args);
        const messageId = requireNonEmpty(args.messageId, "messageId");
        const addLabelIds = Array.isArray(args.addLabels)
          ? args.addLabels.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          : [];
        const removeLabelIds = Array.isArray(args.removeLabels)
          ? args.removeLabels.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : [];
        const res = await gmailFetch(
          injectedSecret,
          `/messages/${encodeURIComponent(messageId)}/modify`,
          {
            method: "POST",
            body: JSON.stringify({ addLabelIds, removeLabelIds }),
          },
          account,
        );
        if (!res.ok) {
          throw connectorWriteError("Gmail modifyLabels", res.status);
        }
        const data = (await res.json()) as { id?: string; labelIds?: readonly string[] };
        return {
          ok: true,
          messageId: data.id ?? messageId,
          labelIds: data.labelIds ?? [],
        };
      },
    },
  ];
}
