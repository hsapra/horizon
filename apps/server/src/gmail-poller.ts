import type { GlobalEventBus } from "@horizon/bus";
import { type HorizonWorkbenchState, crewStatus } from "@horizon/core";
import type { CrewDaemon } from "./daemon.js";
import type { ConnectedConnectorAccountRef, OAuthManager } from "./oauth.js";
import { teamSlug } from "./sessions.js";

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const PUSH_SUPPRESS_MS = 10 * 60 * 1_000;

export interface GmailPollerOptions {
  readonly oauthManager: OAuthManager;
  readonly bus: GlobalEventBus;
  readonly daemon: CrewDaemon;
  readonly getState: () => HorizonWorkbenchState;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly pollIntervalMs?: number;
  readonly allowLiveCli?: boolean;
}

export interface GmailPollerStatus {
  readonly running: boolean;
  readonly intervalMs: number;
  readonly lastPollAtMs: number | null;
  readonly lastHistoryId: string | null;
  readonly trackedAccounts: readonly string[];
  readonly pushActive: boolean;
}

export interface GmailPollResult {
  readonly connected: boolean;
  readonly polledAccounts: readonly string[];
  readonly newMessages: number;
  readonly historyId: string | null;
}

export interface GmailEventPoller {
  start(): void;
  stop(): void;
  pollOnce(overrideStartHistoryId?: string, targetEmail?: string): Promise<GmailPollResult>;
  markPushReceived(historyId?: string, emailAddress?: string): void;
  status(): GmailPollerStatus;
}

function crewAcceptsGmail(crew: HorizonWorkbenchState["crews"][number]): boolean {
  if (crewStatus(crew) === "paused") {
    return false;
  }
  const hasGmailSurface = crew.access.surfaces.some(
    (s) => s.toLowerCase().includes("gmail") || s.toLowerCase().includes("email"),
  );
  if (hasGmailSurface) {
    return true;
  }
  const hasGmailTrigger = (crew.fleet?.triggers ?? []).some(
    (t) => t.kind === "event" && t.source === "gmail",
  );
  const hasGmailScript = (crew.fleet?.scripts ?? []).some((s) =>
    (s.triggers ?? []).some((t) => t.kind === "event" && t.source === "gmail"),
  );
  return hasGmailTrigger || hasGmailScript;
}

function matchTeamCrewIds(state: HorizonWorkbenchState, teamId: string): readonly string[] {
  const targetSlug = teamSlug(teamId);
  return state.crews
    .filter(
      (crew) =>
        crewAcceptsGmail(crew) && crew.access.sharedTeams.some((t) => teamSlug(t) === targetSlug),
    )
    .map((c) => c.id);
}

function getHeader(
  headers: readonly { readonly name?: string; readonly value?: string }[] | undefined,
  name: string,
): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name?.toLowerCase() === lower)?.value ?? "";
}

function accountCursorKey(acct: ConnectedConnectorAccountRef): string {
  return `${acct.scope}:${acct.ownerUserId ?? (acct.teamId ? teamSlug(acct.teamId) : "org")}:${acct.id}`;
}

/**
 * Multi-account local-first $0-LLM Gmail `historyId` poller + Google Pub/Sub push companion.
 * Maintains an isolated cursor per connected mailbox (both shared org inboxes and per-person
 * personal inboxes) and tags every Event Bus message with `account` and `scope`.
 */
export function createGmailEventPoller(options: GmailPollerOptions): GmailEventPoller {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const intervalMs = Math.max(10_000, options.pollIntervalMs ?? 60_000);

  const historyByAccount = new Map<string, string>();
  const pushAtByEmail = new Map<string, number>();

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let polling = false;
  let lastPollAtMs: number | null = null;
  let lastHistoryId: string | null = null;

  async function pollAccount(
    acct: ConnectedConnectorAccountRef,
    overrideStartHistoryId?: string,
  ): Promise<{ readonly newMessages: number; readonly historyId: string | null }> {
    const token = await options.oauthManager
      .getValidAccessToken("gmail", acct.scope, acct.ownerUserId, acct.id, acct.teamId)
      .catch(() => null);
    if (!token) {
      return { newMessages: 0, historyId: null };
    }

    const cKey = accountCursorKey(acct);
    const emailNorm = acct.email.toLowerCase();
    const lastPush = pushAtByEmail.get(emailNorm);
    if (
      !overrideStartHistoryId &&
      lastPush !== undefined &&
      nowMs() - lastPush < PUSH_SUPPRESS_MS
    ) {
      return { newMessages: 0, historyId: historyByAccount.get(cKey) ?? null };
    }

    const headers = { authorization: `Bearer ${token}` };
    const startId = overrideStartHistoryId || historyByAccount.get(cKey);
    if (!startId) {
      const profRes = await fetchImpl(`${GMAIL_API_BASE}/profile`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (profRes.ok) {
        const prof = (await profRes.json()) as { historyId?: string };
        if (prof.historyId) {
          const hid = String(prof.historyId);
          historyByAccount.set(cKey, hid);
          lastHistoryId = hid;
          return { newMessages: 0, historyId: hid };
        }
      }
      return { newMessages: 0, historyId: null };
    }

    const histRes = await fetchImpl(
      `${GMAIL_API_BASE}/history?startHistoryId=${encodeURIComponent(startId)}&historyTypes=messageAdded&maxResults=25`,
      { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (histRes.status === 404) {
      historyByAccount.delete(cKey);
      return { newMessages: 0, historyId: null };
    }
    if (!histRes.ok) {
      return { newMessages: 0, historyId: startId };
    }

    const histData = (await histRes.json()) as {
      historyId?: string;
      history?: readonly {
        readonly messagesAdded?: readonly {
          readonly message?: {
            readonly id?: string;
            readonly threadId?: string;
            readonly labelIds?: readonly string[];
          };
        }[];
      }[];
    };
    const nextHid = histData.historyId ? String(histData.historyId) : startId;
    historyByAccount.set(cKey, nextHid);
    lastHistoryId = nextHid;

    const seenMsgIds = new Set<string>();
    const addedIds: string[] = [];
    for (const entry of histData.history ?? []) {
      for (const item of entry.messagesAdded ?? []) {
        const msg = item.message;
        if (!msg?.id || seenMsgIds.has(msg.id)) {
          continue;
        }
        const labels = msg.labelIds ?? [];
        if (labels.includes("SENT") || labels.includes("DRAFT")) {
          continue;
        }
        seenMsgIds.add(msg.id);
        addedIds.push(msg.id);
        if (addedIds.length >= 10) {
          break;
        }
      }
      if (addedIds.length >= 10) {
        break;
      }
    }

    if (addedIds.length === 0) {
      return { newMessages: 0, historyId: nextHid };
    }

    const teamCrewIds =
      acct.scope === "team" && acct.teamId
        ? matchTeamCrewIds(options.getState(), acct.teamId)
        : null;
    let emitted = 0;

    for (const msgId of addedIds) {
      const metaRes = await fetchImpl(
        `${GMAIL_API_BASE}/messages/${encodeURIComponent(msgId)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
        { headers, signal: AbortSignal.timeout(8_000) },
      ).catch(() => null);
      if (!metaRes?.ok) {
        continue;
      }
      const meta = (await metaRes.json()) as {
        id: string;
        threadId: string;
        labelIds?: readonly string[];
        snippet?: string;
        payload?: { headers?: readonly { name?: string; value?: string }[] };
      };
      if (meta.labelIds?.includes("SENT") || meta.labelIds?.includes("DRAFT")) {
        continue;
      }
      const from = getHeader(meta.payload?.headers, "From") || "unknown";
      const subject = getHeader(meta.payload?.headers, "Subject") || "(No subject)";
      const entityKey = `email/${acct.email}/thread/${meta.threadId}`;
      const feedbackText =
        `[${acct.label ?? acct.email}] ${subject} — ${meta.snippet ?? ""}`.trim();

      emitted += 1;
      await options.bus.publish({
        topic: "webhook.gmail",
        sourcePrincipal: `gmail/${acct.email}/${from}`,
        targetScope:
          acct.scope === "personal"
            ? `personal/${acct.ownerUserId ?? "user"}`
            : acct.scope === "team" && acct.teamId
              ? `team/${teamSlug(acct.teamId)}`
              : entityKey,
        payload: {
          account: acct.email,
          ...(acct.label ? { accountLabel: acct.label } : {}),
          scope: acct.scope,
          ...(acct.ownerUserId ? { ownerUserId: acct.ownerUserId } : {}),
          ...(acct.teamId ? { teamId: acct.teamId, teamSlug: teamSlug(acct.teamId) } : {}),
          messageId: meta.id,
          threadId: meta.threadId,
          from,
          subject,
          entityKey,
          feedbackText,
          via: overrideStartHistoryId ? "pubsub_push" : "history_poller",
        },
      });

      const eventPayload = {
        account: acct.email,
        ...(acct.label ? { accountLabel: acct.label } : {}),
        messageId: meta.id,
        threadId: meta.threadId,
        from,
        subject,
      };
      if (acct.scope === "service") {
        await options.daemon.dispatchEvent({
          source: "gmail",
          topic: "message_received",
          actor: from,
          payload: eventPayload,
          entityKey,
          feedbackText,
          awaitRun: !options.allowLiveCli,
        });
      } else if (teamCrewIds && teamCrewIds.length > 0) {
        await Promise.all(
          teamCrewIds.map((crewId) =>
            options.daemon.dispatchEvent({
              source: "gmail",
              topic: "message_received",
              actor: from,
              crewId,
              payload: eventPayload,
              entityKey,
              feedbackText,
              awaitRun: !options.allowLiveCli,
            }),
          ),
        );
      }
    }

    return { newMessages: emitted, historyId: nextHid };
  }

  async function pollOnce(
    overrideStartHistoryId?: string,
    targetEmail?: string,
  ): Promise<GmailPollResult> {
    if (polling) {
      return { connected: false, polledAccounts: [], newMessages: 0, historyId: lastHistoryId };
    }
    polling = true;
    try {
      lastPollAtMs = nowMs();
      const all = options.oauthManager.listAllConnectedAccounts("gmail");
      const targets = targetEmail
        ? all.filter((a) => a.email.toLowerCase() === targetEmail.trim().toLowerCase())
        : all;
      if (targets.length === 0) {
        return {
          connected: all.length > 0,
          polledAccounts: [],
          newMessages: 0,
          historyId: lastHistoryId,
        };
      }
      const polledAccounts: string[] = [];
      let totalNew = 0;
      let latestHid: string | null = lastHistoryId;
      for (const acct of targets) {
        polledAccounts.push(acct.email);
        const res = await pollAccount(acct, overrideStartHistoryId);
        totalNew += res.newMessages;
        if (res.historyId) {
          latestHid = res.historyId;
        }
      }
      return {
        connected: true,
        polledAccounts,
        newMessages: totalNew,
        historyId: latestHid,
      };
    } finally {
      polling = false;
    }
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      void pollOnce().catch(() => undefined);
      timer = setInterval(() => {
        void pollOnce().catch(() => undefined);
      }, intervalMs);
      timer.unref();
    },

    stop() {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    pollOnce,

    markPushReceived(historyId?: string, emailAddress?: string) {
      const now = nowMs();
      const key = emailAddress?.trim().toLowerCase() || "*";
      pushAtByEmail.set(key, now);
      if (historyId && !lastHistoryId) {
        lastHistoryId = historyId;
      }
    },

    status(): GmailPollerStatus {
      const now = nowMs();
      const all = options.oauthManager.listAllConnectedAccounts("gmail");
      const pushActive = [...pushAtByEmail.values()].some((ts) => now - ts < PUSH_SUPPRESS_MS);
      return {
        running,
        intervalMs,
        lastPollAtMs,
        lastHistoryId,
        trackedAccounts: all.map((a) => a.email),
        pushActive,
      };
    },
  };
}
