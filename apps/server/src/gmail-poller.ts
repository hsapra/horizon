import { createHash } from "node:crypto";
import type { GlobalEventBus } from "@horizon/bus";
import { type Crew, type HorizonWorkbenchState, crewStatus } from "@horizon/core";
import type { RuntimeStore } from "@horizon/runtime";
import type { InboundCrewTrigger } from "./crew-runner.js";
import type { CrewDaemon } from "./daemon.js";
import type { ConnectedConnectorAccountRef, OAuthManager } from "./oauth.js";
import { teamSlug } from "./sessions.js";

const GMAIL_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";
const PUSH_SUPPRESS_MS = 10 * 60 * 1_000;

export interface GmailPollerOptions {
  readonly oauthManager: OAuthManager;
  readonly store: RuntimeStore;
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

function matchGmailCrews(state: HorizonWorkbenchState): readonly Crew[] {
  return state.crews.filter((crew) => {
    if (crewStatus(crew) === "paused") {
      return false;
    }
    const connectors = [...crew.access.serviceConnectors, ...crew.access.personalConnectors].map(
      (s) => s.trim().toLowerCase(),
    );
    if (connectors.some((c) => c === "gmail" || c === "email" || c === "google")) {
      return true;
    }
    return crew.access.surfaces.some((s) => {
      const lower = s.trim().toLowerCase();
      return lower === "email" || lower === "gmail";
    });
  });
}

function getHeader(
  headers: readonly { readonly name?: string; readonly value?: string }[] | undefined,
  name: string,
): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name?.toLowerCase() === lower)?.value ?? "";
}

function accountCursorKey(acct: ConnectedConnectorAccountRef): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        acct.scope,
        acct.ownerUserId,
        acct.teamId,
        acct.id,
        acct.email.trim().toLowerCase(),
      ]),
    )
    .digest("hex");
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
    const saved = options.store.getStep("gmail-history", cKey).value;
    const previous = typeof saved === "string" ? saved : null;
    function commit(historyId: string | null, newMessages = 0) {
      if (previous !== historyId) options.store.saveStep("gmail-history", cKey, historyId);
      lastHistoryId = historyId;
      return { newMessages, historyId };
    }
    const emailNorm = acct.email.toLowerCase();
    const lastPush = pushAtByEmail.get(emailNorm);
    if (
      !overrideStartHistoryId &&
      lastPush !== undefined &&
      nowMs() - lastPush < PUSH_SUPPRESS_MS
    ) {
      return { newMessages: 0, historyId: previous };
    }

    const headers = { authorization: `Bearer ${token}` };
    // Pub/Sub announces the new high-water mark. Starting there skips the very
    // messages the notification advertised, so prefer the last processed ID.
    const startId =
      previous ??
      (overrideStartHistoryId && /^\d+$/.test(overrideStartHistoryId)
        ? overrideStartHistoryId
        : null);
    if (!startId) {
      const profRes = await fetchImpl(`${GMAIL_API_BASE}/profile`, {
        headers,
        signal: AbortSignal.timeout(8_000),
      }).catch(() => null);
      if (profRes?.ok) {
        const prof = (await profRes.json().catch(() => null)) as { historyId?: string };
        if (typeof prof?.historyId === "string" && /^\d+$/.test(prof.historyId))
          return commit(prof.historyId);
      }
      return { newMessages: 0, historyId: null };
    }

    const unchanged = { newMessages: 0, historyId: previous };
    const addedIds = new Set<string>();
    const pages = new Set<string>();
    let nextHid = startId;
    let pageToken = "";
    do {
      if (pages.has(pageToken)) return unchanged;
      pages.add(pageToken);
      const query = new URLSearchParams({
        startHistoryId: startId,
        historyTypes: "messageAdded",
        maxResults: "100",
      });
      if (pageToken) query.set("pageToken", pageToken);
      const histRes = await fetchImpl(`${GMAIL_API_BASE}/history?${query}`, {
        headers,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (histRes?.status === 404 && !pageToken) return commit(null);
      if (!histRes?.ok) return unchanged;
      const data = (await histRes.json().catch(() => null)) as Record<string, unknown> | null;
      if (
        typeof data?.historyId !== "string" ||
        !/^\d+$/.test(data.historyId) ||
        BigInt(data.historyId) < BigInt(startId) ||
        (data.history !== undefined && !Array.isArray(data.history)) ||
        (data.nextPageToken !== undefined && typeof data.nextPageToken !== "string")
      )
        return unchanged;
      nextHid = data.historyId;
      pageToken = data.nextPageToken ?? "";
      for (const entry of data.history ?? []) {
        if (
          !entry ||
          typeof entry !== "object" ||
          (entry.messagesAdded !== undefined && !Array.isArray(entry.messagesAdded))
        )
          return unchanged;
        for (const item of entry.messagesAdded ?? []) {
          const msg = item?.message;
          if (
            typeof msg?.id !== "string" ||
            !msg.id ||
            (msg.labelIds !== undefined && !Array.isArray(msg.labelIds))
          )
            return unchanged;
          if (!msg.labelIds?.includes("SENT") && !msg.labelIds?.includes("DRAFT"))
            addedIds.add(msg.id);
        }
      }
    } while (pageToken);

    // Shared org accounts wake matching org crews; team accounts wake matching crews in that team;
    // personal accounts stay scoped to their owner.
    const matchedCrews =
      acct.scope === "service"
        ? matchGmailCrews(options.getState())
        : acct.scope === "team" && acct.teamId
          ? matchGmailCrews(options.getState()).filter((c) =>
              c.access.sharedTeams.some((t) => teamSlug(t) === teamSlug(acct.teamId ?? "")),
            )
          : [];
    let emitted = 0;

    const messages = [];
    for (const msgId of addedIds) {
      const metaRes = await fetchImpl(
        `${GMAIL_API_BASE}/messages/${encodeURIComponent(msgId)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`,
        { headers, signal: AbortSignal.timeout(8_000) },
      ).catch(() => null);
      if (metaRes?.status === 404) continue; // Removed since the history entry.
      if (!metaRes?.ok) return unchanged;
      const meta = (await metaRes.json().catch(() => null)) as {
        id: string;
        threadId: string;
        labelIds?: readonly string[];
        snippet?: string;
        payload?: { headers?: readonly { name?: string; value?: string }[] };
      };
      if (
        meta?.id !== msgId ||
        typeof meta.threadId !== "string" ||
        !meta.threadId ||
        (meta.labelIds !== undefined && !Array.isArray(meta.labelIds)) ||
        (meta.payload?.headers !== undefined && !Array.isArray(meta.payload.headers))
      )
        return unchanged;
      if (meta.labelIds?.includes("SENT") || meta.labelIds?.includes("DRAFT")) {
        continue;
      }
      messages.push(meta);
    }
    // Validate the whole batch before publishing so a failed metadata request
    // does not cause earlier messages to fire twice on the next poll.
    for (const meta of messages) {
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

      if (matchedCrews.length > 0) {
        const trigger: InboundCrewTrigger = {
          triggerKind: "webhook",
          actor: from,
          topic: "webhook.gmail.message_received",
          payload: {
            account: acct.email,
            ...(acct.label ? { accountLabel: acct.label } : {}),
            messageId: meta.id,
            threadId: meta.threadId,
            from,
            subject,
          },
          entityKey,
          feedbackText,
        };
        if (options.allowLiveCli) {
          for (const crew of matchedCrews) {
            void options.daemon.tickCrew(crew.id, trigger);
          }
        } else {
          await Promise.all(matchedCrews.map((crew) => options.daemon.tickCrew(crew.id, trigger)));
        }
      }
    }

    return commit(nextHid, emitted);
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
      let latestHid: string | null = null;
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

    markPushReceived(_historyId?: string, emailAddress?: string) {
      const now = nowMs();
      const key = emailAddress?.trim().toLowerCase() || "*";
      pushAtByEmail.set(key, now);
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
