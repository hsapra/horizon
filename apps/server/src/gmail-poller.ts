import type { GlobalEventBus } from "@horizon/bus";
import { type Crew, type HorizonWorkbenchState, crewStatus } from "@horizon/core";
import type { InboundCrewTrigger } from "./crew-runner.js";
import type { CrewDaemon } from "./daemon.js";
import type { OAuthManager } from "./oauth.js";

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
  readonly pushActive: boolean;
}

export interface GmailPollResult {
  readonly connected: boolean;
  readonly newMessages: number;
  readonly historyId: string | null;
}

export interface GmailEventPoller {
  start(): void;
  stop(): void;
  pollOnce(overrideStartHistoryId?: string): Promise<GmailPollResult>;
  markPushReceived(historyId?: string): void;
  status(): GmailPollerStatus;
}

function matchGmailCrews(state: HorizonWorkbenchState): readonly Crew[] {
  return state.crews.filter((crew) => {
    if (crewStatus(crew) === "paused") {
      return false;
    }
    const connectors = crew.access.serviceConnectors.map((s) => s.toLowerCase());
    if (
      connectors.some((c) => c.includes("gmail") || c.includes("email") || c.includes("google"))
    ) {
      return true;
    }
    if (crew.access.surfaces.some((s) => s.toLowerCase() === "email")) {
      return true;
    }
    const triggers = crew.fleet?.triggers ?? [];
    return triggers.some(
      (t) =>
        t.kind === "webhook" ||
        t.label.toLowerCase().includes("gmail") ||
        t.label.toLowerCase().includes("email"),
    );
  });
}

function getHeader(
  headers: readonly { readonly name?: string; readonly value?: string }[] | undefined,
  name: string,
): string {
  const lower = name.toLowerCase();
  return headers?.find((h) => h.name?.toLowerCase() === lower)?.value ?? "";
}

/**
 * Local-first $0-LLM Gmail `historyId` event poller + Google Pub/Sub push companion.
 * Streams new inbound Gmail threads onto the Global Event Bus with `entityKey: email/thread/<id>`
 * and wakes matching crews with per-thread continuity.
 */
export function createGmailEventPoller(options: GmailPollerOptions): GmailEventPoller {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const intervalMs = Math.max(10_000, options.pollIntervalMs ?? 60_000);

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let polling = false;
  let lastPollAtMs: number | null = null;
  let lastHistoryId: string | null = null;
  let lastPushAtMs: number | null = null;

  async function pollOnce(overrideStartHistoryId?: string): Promise<GmailPollResult> {
    if (polling) {
      return { connected: false, newMessages: 0, historyId: lastHistoryId };
    }
    polling = true;
    try {
      const token = await options.oauthManager.getValidAccessToken("gmail").catch(() => null);
      lastPollAtMs = nowMs();
      if (!token) {
        return { connected: false, newMessages: 0, historyId: lastHistoryId };
      }

      // Skip periodic poll when live Pub/Sub push notifications arrived recently (unless explicit sync).
      if (
        !overrideStartHistoryId &&
        lastPushAtMs !== null &&
        nowMs() - lastPushAtMs < PUSH_SUPPRESS_MS
      ) {
        return { connected: true, newMessages: 0, historyId: lastHistoryId };
      }

      const headers = { authorization: `Bearer ${token}` };
      const startId = overrideStartHistoryId || lastHistoryId;

      if (!startId) {
        // First observation: capture baseline historyId so restarts never replay old mail.
        const profRes = await fetchImpl(`${GMAIL_API_BASE}/profile`, {
          headers,
          signal: AbortSignal.timeout(8_000),
        });
        if (profRes.ok) {
          const prof = (await profRes.json()) as { historyId?: string };
          if (prof.historyId) {
            lastHistoryId = String(prof.historyId);
          }
        }
        return { connected: true, newMessages: 0, historyId: lastHistoryId };
      }

      const histRes = await fetchImpl(
        `${GMAIL_API_BASE}/history?startHistoryId=${encodeURIComponent(startId)}&historyTypes=messageAdded&maxResults=25`,
        { headers, signal: AbortSignal.timeout(10_000) },
      );
      if (histRes.status === 404) {
        // History cursor expired; reset watermark from profile.
        lastHistoryId = null;
        return { connected: true, newMessages: 0, historyId: null };
      }
      if (!histRes.ok) {
        return { connected: true, newMessages: 0, historyId: lastHistoryId };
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
      if (histData.historyId) {
        lastHistoryId = String(histData.historyId);
      }

      const seenMsgIds = new Set<string>();
      const addedIds: string[] = [];
      for (const entry of histData.history ?? []) {
        for (const item of entry.messagesAdded ?? []) {
          const msg = item.message;
          if (!msg?.id || seenMsgIds.has(msg.id)) {
            continue;
          }
          const labels = msg.labelIds ?? [];
          // Skip self-sent messages & drafts so crews never trigger themselves in a loop.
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
        return { connected: true, newMessages: 0, historyId: lastHistoryId };
      }

      const matchedCrews = matchGmailCrews(options.getState());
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
        const entityKey = `email/thread/${meta.threadId}`;
        const feedbackText = `${subject} — ${meta.snippet ?? ""}`.trim();

        emitted += 1;
        await options.bus.publish({
          topic: "webhook.gmail",
          sourcePrincipal: `gmail/${from}`,
          targetScope: entityKey,
          payload: {
            messageId: meta.id,
            threadId: meta.threadId,
            from,
            subject,
            entityKey,
            feedbackText,
            via: overrideStartHistoryId ? "pubsub_push" : "history_poller",
          },
        });

        const trigger: InboundCrewTrigger = {
          triggerKind: "webhook",
          actor: from,
          topic: "webhook.gmail.message_received",
          payload: { messageId: meta.id, threadId: meta.threadId, from, subject },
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

      return { connected: true, newMessages: emitted, historyId: lastHistoryId };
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

    markPushReceived(historyId?: string) {
      lastPushAtMs = nowMs();
      if (historyId && !lastHistoryId) {
        lastHistoryId = historyId;
      }
    },

    status(): GmailPollerStatus {
      return {
        running,
        intervalMs,
        lastPollAtMs,
        lastHistoryId,
        pushActive: lastPushAtMs !== null && nowMs() - lastPushAtMs < PUSH_SUPPRESS_MS,
      };
    },
  };
}
