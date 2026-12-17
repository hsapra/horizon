import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  CLOSED_WORK_ITEM_STATUSES,
  type Crew,
  type HorizonWorkbenchState,
  type WorkItem,
  crewStatus,
  isRecordedExternalWrite,
} from "@horizon/core";
import {
  readBacklog,
  readOutcomeLog,
  recordBacklogOutcome,
  recordOutcomeEntry,
} from "../crew-backlog.js";
import type { InboundCrewTrigger } from "../crew-runner.js";
import { crewSlug } from "../daemon-helpers.js";
import { type RouteContext, readJson, readRawBody, requireRole, sendJson } from "./context.js";
import { resolveInboxItemServerSide } from "./org.js";

function verifyHmac(expected: string, actual: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractFeedbackFromRecord(obj: Record<string, unknown>): string | undefined {
  const candidates: unknown[] = [
    (obj.comment as Record<string, unknown> | undefined)?.body,
    (obj.review as Record<string, unknown> | undefined)?.body,
    (obj.event as Record<string, unknown> | undefined)?.text,
    (obj.message as Record<string, unknown> | undefined)?.text,
    obj.text,
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractGitHubEntityKey(
  payload: Record<string, unknown>,
  repo?: string,
): string | undefined {
  const prefix = repo ? `${repo}/` : "";
  const pr = payload.pull_request as Record<string, unknown> | undefined;
  if (typeof pr?.number === "number") {
    return `pr/${prefix}${pr.number}`;
  }
  const issue = payload.issue as Record<string, unknown> | undefined;
  if (typeof issue?.number === "number") {
    return `issue/${prefix}${issue.number}`;
  }
  if (typeof payload.ref === "string" && payload.ref.startsWith("refs/heads/")) {
    return `branch/${prefix}${payload.ref.slice("refs/heads/".length)}`;
  }
  return repo ? `repo/${repo}` : undefined;
}

function findPullRequestSource(
  ctx: RouteContext,
  crewId: string,
  crewDir: string,
  matchesReceipt: (result: unknown, requestedRepo?: unknown) => boolean,
) {
  // Approval happens after the source session was persisted. Its sent outbox
  // record connects the delivery to the original run, even after a restart.
  const delivered = new Map<string, WorkItem>();
  for (const item of readBacklog(crewDir)) {
    for (const receipt of item.deliveryReceipts) {
      if (
        receipt.kind !== "github.createPullRequest" ||
        receipt.provenance !== "recorded" ||
        !receipt.confirmedBy
      )
        continue;
      const sent = ctx.store.getOutbox(receipt.confirmedBy);
      if (
        sent?.status === "sent" &&
        sent.actionType === receipt.kind &&
        matchesReceipt(sent.result)
      ) {
        delivered.set(sent.runId, item);
      }
    }
  }
  const source = ctx.daemon
    .listSessions(crewId)
    .findLast(
      (s) =>
        s.crewId === crewId &&
        s.mode === "live" &&
        !s.fork &&
        s.scope === "service" &&
        (delivered.has(s.sessionId) ||
          s.events.some(
            (e) =>
              e.kind === "tool_call" &&
              e.scope === "service" &&
              e.tool === "github.createPullRequest" &&
              isRecordedExternalWrite(e) &&
              matchesReceipt(e.result, e.args.repo),
          )),
    );
  return source ? { source, item: delivered.get(source.sessionId) } : undefined;
}

function matchWebhookCrews(
  state: HorizonWorkbenchState,
  source: string,
  explicitCrewId?: string,
): readonly Crew[] {
  const active = state.crews.filter((c) => crewStatus(c) !== "paused");
  if (explicitCrewId) {
    return active.filter((c) => c.id === explicitCrewId);
  }
  const norm = source.trim().toLowerCase();
  return active.filter((crew) => {
    const connectors = [...crew.access.serviceConnectors, ...crew.access.personalConnectors].map(
      (s) => s.trim().toLowerCase(),
    );
    if (connectors.includes(norm)) {
      return true;
    }
    if (crew.access.surfaces.some((s) => s.trim().toLowerCase() === norm)) {
      return true;
    }
    const triggers = crew.fleet?.triggers ?? [];
    return triggers.some((t) => t.kind === (norm === "slack" ? "slack" : "webhook"));
  });
}

export async function handleWebhookRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method === "POST" && path === "/api/webhooks/github") {
    const rawBody = await readRawBody(req);
    const secret = ctx.secretVault.getNamed("webhook:github");
    if (!secret && ctx.getRequireSignedWebhooks()) {
      sendJson(res, 401, { error: "webhook_secret_not_configured" });
      return true;
    }
    if (secret) {
      const sig =
        typeof req.headers["x-hub-signature-256"] === "string"
          ? req.headers["x-hub-signature-256"].trim()
          : "";
      const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
      if (!sig || !verifyHmac(expected, sig)) {
        sendJson(res, 401, { error: "invalid_signature" });
        return true;
      }
    }
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawBody.trim() ? JSON.parse(rawBody) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return true;
    }
    const event =
      typeof req.headers["x-github-event"] === "string" && req.headers["x-github-event"].trim()
        ? req.headers["x-github-event"].trim()
        : "event";
    const repo =
      typeof (payload.repository as Record<string, unknown> | undefined)?.full_name === "string"
        ? String((payload.repository as Record<string, unknown>).full_name)
        : undefined;
    const actor =
      typeof (payload.sender as Record<string, unknown> | undefined)?.login === "string"
        ? String((payload.sender as Record<string, unknown>).login)
        : "github";
    const action = typeof payload.action === "string" ? payload.action : undefined;
    const feedbackText = extractFeedbackFromRecord(payload);
    const entityKey = extractGitHubEntityKey(payload, repo);
    if (repo) {
      ctx.eventPoller.markWebhookReceived(repo);
    }

    await ctx.bus.publish({
      topic: "webhook.github",
      sourcePrincipal: `webhook/github/${actor}`,
      targetScope: entityKey ?? "org",
      payload: {
        event,
        ...(repo ? { repository: repo } : {}),
        ...(action ? { action } : {}),
        ...(entityKey ? { entityKey } : {}),
        ...(feedbackText ? { feedbackText } : {}),
      },
    });

    const matched = matchWebhookCrews(ctx.getState(), "github");
    const pr = payload.pull_request as Record<string, unknown> | undefined;
    const prNumber = typeof pr?.number === "number" ? pr.number : undefined;
    const review = payload.review as Record<string, unknown> | undefined;
    const kind =
      event === "pull_request" && action === "closed" && typeof pr?.merged === "boolean"
        ? pr.merged
          ? "pr_merged"
          : "pr_closed_unmerged"
        : event === "pull_request_review" && review
          ? "pr_review_feedback"
          : undefined;

    const prUrl = `https://github.com/${repo}/pull/${prNumber}`;
    const matchesUrl = (url: unknown) =>
      typeof url === "string" && url.replace(/\/+$/, "").toLowerCase() === prUrl.toLowerCase();
    // Receiving an event or reading a PR does not establish who delivered it.
    // Only trust a signed outcome and the exact PR returned by a live write.
    if (
      kind &&
      secret &&
      repo &&
      prNumber !== undefined &&
      Number.isSafeInteger(prNumber) &&
      prNumber > 0 &&
      (pr?.html_url === undefined || matchesUrl(pr.html_url))
    ) {
      const matchesReceipt = (result: unknown, requestedRepo?: unknown) => {
        if (!result || typeof result !== "object") return false;
        const r = result as Record<string, unknown>;
        const resultRepo = r.repo ?? requestedRepo;
        const number = r.pullNumber ?? r.number;
        if (
          resultRepo !== undefined &&
          (typeof resultRepo !== "string" || resultRepo.toLowerCase() !== repo.toLowerCase())
        )
          return false;
        if (number !== undefined && number !== prNumber) return false;
        return r.url !== undefined
          ? matchesUrl(r.url)
          : resultRepo !== undefined && number === prNumber;
      };
      const now = ctx.nowMs();
      const title = typeof pr?.title === "string" ? pr.title : "";
      const summary =
        kind === "pr_review_feedback"
          ? `PR review${typeof review?.state === "string" ? ` (${review.state})` : ""} on #${prNumber}${feedbackText ? `: ${feedbackText}` : ""}`
          : `${kind === "pr_merged" ? "Merged PR" : "Closed PR without merge"} #${prNumber} (${repo})${title ? `: ${title}` : ""}`;
      for (const crew of matched) {
        const crewDir = join(ctx.dataDir, "crews", crewSlug(crew.id));
        const attribution = findPullRequestSource(ctx, crew.id, crewDir, matchesReceipt);
        if (!attribution) continue;
        const { source, item } = attribution;
        const deliveryId = req.headers["x-github-delivery"];
        if (
          readOutcomeLog(crewDir, Number.MAX_SAFE_INTEGER).some(
            (o) =>
              o.kind === kind &&
              matchesUrl(o.prUrl) &&
              (kind !== "pr_review_feedback" ||
                (typeof deliveryId === "string" && deliveryId === o.refId)),
          )
        )
          continue;
        recordOutcomeEntry(crewDir, {
          atMs: now,
          kind,
          summary,
          actor,
          prUrl,
          harnessVersion: source.configVersion,
          ...(source.activeAgentId ? { agentId: source.activeAgentId } : {}),
          ...(entityKey ? { entityKey } : {}),
          ...(item ? { backlogItemId: item.id } : {}),
          ...(typeof deliveryId === "string" ? { refId: deliveryId } : {}),
        });
        if (item) {
          recordBacklogOutcome(
            crewDir,
            {
              id: item.id,
              humanFeedback: summary,
              ...(kind === "pr_merged" &&
              !CLOSED_WORK_ITEM_STATUSES.has(item.status) &&
              item.status !== "measuring"
                ? { status: "delivered" }
                : {}),
            },
            now,
          );
        }
      }
    }

    const trigger: InboundCrewTrigger = {
      triggerKind: "webhook",
      actor,
      topic: `webhook.github.${event}`,
      payload: { event, ...(repo ? { repository: repo } : {}), ...(action ? { action } : {}) },
      ...(entityKey ? { entityKey } : {}),
      ...(feedbackText ? { feedbackText } : {}),
    };
    if (ctx.allowLiveCli) {
      for (const crew of matched) {
        void ctx.daemon.tickCrew(crew.id, trigger);
      }
    } else {
      await Promise.all(matched.map((crew) => ctx.daemon.tickCrew(crew.id, trigger)));
    }
    sendJson(res, 200, {
      ok: true,
      event,
      wokenCrews: matched.map((c) => c.id),
    });
    return true;
  }

  if (method === "POST" && path === "/api/webhooks/slack") {
    const rawBody = await readRawBody(req);
    const secret = ctx.secretVault.getNamed("webhook:slack");
    if (!secret && ctx.getRequireSignedWebhooks()) {
      sendJson(res, 401, { error: "webhook_secret_not_configured" });
      return true;
    }
    if (secret) {
      const sig =
        typeof req.headers["x-slack-signature"] === "string"
          ? req.headers["x-slack-signature"].trim()
          : "";
      const ts =
        typeof req.headers["x-slack-request-timestamp"] === "string"
          ? req.headers["x-slack-request-timestamp"].trim()
          : "";
      const tsNum = Number(ts);
      if (
        !ts ||
        !Number.isFinite(tsNum) ||
        Math.abs(Math.floor(ctx.nowMs() / 1000) - tsNum) > 300
      ) {
        sendJson(res, 401, { error: "stale_timestamp" });
        return true;
      }
      const expected = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${rawBody}`).digest("hex")}`;
      if (!sig || !verifyHmac(expected, sig)) {
        sendJson(res, 401, { error: "invalid_signature" });
        return true;
      }
    }

    const contentType =
      typeof req.headers["content-type"] === "string"
        ? req.headers["content-type"].toLowerCase()
        : "";
    let payload: Record<string, unknown> = {};
    try {
      let jsonSource = rawBody.trim();
      if (
        contentType.includes("application/x-www-form-urlencoded") ||
        jsonSource.startsWith("payload=")
      ) {
        const params = new URLSearchParams(rawBody);
        jsonSource = params.get("payload")?.trim() ?? "";
      }
      const parsed: unknown = jsonSource ? JSON.parse(jsonSource) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return true;
    }

    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      sendJson(res, 200, { challenge: payload.challenge });
      return true;
    }

    if (payload.type === "block_actions") {
      if (!secret) {
        sendJson(res, 401, { error: "webhook_secret_not_configured" });
        return true;
      }
      const actions = Array.isArray(payload.actions) ? payload.actions : [];
      const firstAction =
        actions[0] && typeof actions[0] === "object"
          ? (actions[0] as Record<string, unknown>)
          : null;
      const actionId = typeof firstAction?.action_id === "string" ? firstAction.action_id : "";
      const itemId = typeof firstAction?.value === "string" ? firstAction.value.trim() : "";
      const userObj =
        payload.user && typeof payload.user === "object"
          ? (payload.user as Record<string, unknown>)
          : {};
      const slackUserId = typeof userObj.id === "string" ? userObj.id.trim() : "";
      if (
        actions.length !== 1 ||
        !itemId ||
        (actionId !== "horizon_inbox_approve" && actionId !== "horizon_inbox_decline")
      ) {
        sendJson(res, 400, { error: "unsupported_slack_action" });
        return true;
      }

      const state = ctx.getState();
      const member = slackUserId
        ? state.orgMembers.find((m) => m.slackUserId && m.slackUserId === slackUserId)
        : undefined;
      if (!member) {
        sendJson(res, 403, {
          error: "unauthorized_slack_user",
          response_type: "ephemeral",
          text: "Your Slack account is not linked to a Horizon workspace member.",
        });
        return true;
      }

      const existingItem = state.inbox.find((i) => i.id === itemId);
      if (!existingItem) {
        sendJson(res, 404, { error: "inbox_item_not_found" });
        return true;
      }
      const container = payload.container as Record<string, unknown> | undefined;
      if (
        (existingItem.category !== "approval" && existingItem.category !== "meta_proposal") ||
        !existingItem.slackChannelId ||
        !existingItem.slackMessageTs ||
        container?.channel_id !== existingItem.slackChannelId ||
        container.message_ts !== existingItem.slackMessageTs
      ) {
        sendJson(res, 403, { error: "slack_action_mismatch" });
        return true;
      }
      if (existingItem.status === "resolved") {
        sendJson(res, 200, { ok: true, alreadyResolved: true, itemId });
        return true;
      }

      const decision = actionId === "horizon_inbox_approve" ? "approve" : "reject";
      const resolved = await resolveInboxItemServerSide(ctx, {
        itemId,
        decision,
        actorUserId: member.id,
        actorName: member.name,
        source: "slack",
      });
      if (!resolved.ok) {
        sendJson(res, resolved.status, {
          error: resolved.error,
          ...(resolved.message ? { message: resolved.message } : {}),
        });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        itemId,
        decision,
        ...(resolved.executedWrite ? { executedWrite: resolved.executedWrite } : {}),
        ...(resolved.executedSummary ? { executedSummary: resolved.executedSummary } : {}),
      });
      return true;
    }

    const eventObj =
      payload.event && typeof payload.event === "object"
        ? (payload.event as Record<string, unknown>)
        : {};
    if (eventObj.bot_id || eventObj.subtype === "bot_message") {
      sendJson(res, 200, { ok: true, ignored: "bot_message" });
      return true;
    }

    const eventType =
      typeof eventObj.type === "string"
        ? eventObj.type
        : typeof payload.type === "string"
          ? payload.type
          : "event";
    const channel = typeof eventObj.channel === "string" ? eventObj.channel : undefined;
    const rawThreadTs = typeof eventObj.thread_ts === "string" ? eventObj.thread_ts : undefined;
    const rawMsgTs = typeof eventObj.ts === "string" ? eventObj.ts : undefined;
    const threadTs = rawThreadTs ?? rawMsgTs;
    const entityKey = channel
      ? threadTs
        ? `slack/${channel}/${threadTs}`
        : `slack/${channel}`
      : undefined;
    const actor = typeof eventObj.user === "string" ? eventObj.user : "slack";
    const feedbackText = extractFeedbackFromRecord(payload);

    if (rawThreadTs && rawThreadTs !== rawMsgTs && feedbackText) {
      const state = ctx.getState();
      const matchedInbox = state.inbox.find(
        (i) =>
          i.status === "open" &&
          i.slackMessageTs === rawThreadTs &&
          Boolean(channel) &&
          i.slackChannelId === channel,
      );
      if (matchedInbox) {
        if (matchedInbox.category === "approval" || matchedInbox.category === "meta_proposal") {
          sendJson(res, 200, { ok: true, ignored: "explicit_action_required" });
          return true;
        }
        if (!secret) {
          sendJson(res, 401, { error: "webhook_secret_not_configured" });
          return true;
        }
        const member = state.orgMembers.find((m) => m.slackUserId && m.slackUserId === actor);
        if (!member) {
          sendJson(res, 403, { error: "unauthorized_slack_user" });
          return true;
        }
        const resolved = await resolveInboxItemServerSide(ctx, {
          itemId: matchedInbox.id,
          resolutionNote: feedbackText,
          crystallizeToMemory: matchedInbox.category === "known_unknown",
          actorUserId: member.id,
          actorName: member.name,
          source: "slack",
        });
        if (!resolved.ok) {
          sendJson(res, resolved.status, {
            error: resolved.error,
            ...(resolved.message ? { message: resolved.message } : {}),
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          resolvedInboxItemId: matchedInbox.id,
          ...(resolved.executedSummary ? { executedSummary: resolved.executedSummary } : {}),
        });
        return true;
      }
    }

    await ctx.bus.publish({
      topic: "webhook.slack",
      sourcePrincipal: `webhook/slack/${actor}`,
      targetScope: entityKey ?? "org",
      payload: {
        eventType,
        ...(channel ? { channel } : {}),
        ...(entityKey ? { entityKey } : {}),
        ...(feedbackText ? { feedbackText } : {}),
      },
    });

    const matched = matchWebhookCrews(ctx.getState(), "slack");
    const trigger: InboundCrewTrigger = {
      triggerKind: "slack",
      actor,
      topic: `webhook.slack.${eventType}`,
      payload: { eventType, ...(channel ? { channel } : {}) },
      ...(entityKey ? { entityKey } : {}),
      ...(feedbackText ? { feedbackText } : {}),
    };
    if (ctx.allowLiveCli) {
      for (const crew of matched) {
        void ctx.daemon.tickCrew(crew.id, trigger);
      }
    } else {
      await Promise.all(matched.map((crew) => ctx.daemon.tickCrew(crew.id, trigger)));
    }
    sendJson(res, 200, {
      ok: true,
      eventType,
      ...(entityKey ? { entityKey } : {}),
      wokenCrews: matched.map((c) => c.id),
    });
    return true;
  }

  if (method === "POST" && path === "/api/webhooks/event") {
    const rawBody = await readRawBody(req);
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawBody.trim() ? JSON.parse(rawBody) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return true;
    }
    const source =
      typeof payload.source === "string" && payload.source.trim()
        ? payload.source.trim().toLowerCase()
        : "webhook";
    const secret =
      ctx.secretVault.getNamed(`webhook:${source}`) ?? ctx.secretVault.getNamed("webhook:generic");
    if (!secret && ctx.getRequireSignedWebhooks()) {
      sendJson(res, 401, { error: "webhook_secret_not_configured" });
      return true;
    }
    if (secret) {
      const sig =
        typeof req.headers["x-horizon-signature-256"] === "string"
          ? req.headers["x-horizon-signature-256"].trim()
          : "";
      const expected = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
      if (!sig || !verifyHmac(expected, sig)) {
        sendJson(res, 401, { error: "invalid_signature" });
        return true;
      }
    }
    const event =
      typeof payload.event === "string" && payload.event.trim() ? payload.event.trim() : "event";
    const actor =
      typeof payload.actor === "string" && payload.actor.trim() ? payload.actor.trim() : source;
    const entityKey =
      typeof payload.entityKey === "string" && payload.entityKey.trim()
        ? payload.entityKey.trim().slice(0, 96)
        : undefined;
    const crewId =
      typeof payload.crewId === "string" && payload.crewId.trim()
        ? payload.crewId.trim()
        : undefined;
    const feedbackText =
      typeof payload.summary === "string" && payload.summary.trim()
        ? payload.summary.trim()
        : extractFeedbackFromRecord(payload);

    await ctx.bus.publish({
      topic: `webhook.${source}.${event}`,
      sourcePrincipal: `webhook/${source}/${actor}`,
      targetScope: entityKey ?? "org",
      payload: {
        source,
        event,
        ...(entityKey ? { entityKey } : {}),
        ...(feedbackText ? { feedbackText } : {}),
      },
    });

    const matched = matchWebhookCrews(ctx.getState(), source, crewId);
    const trigger: InboundCrewTrigger = {
      triggerKind: "webhook",
      actor,
      topic: `webhook.${source}.${event}`,
      payload:
        payload.payload && typeof payload.payload === "object" && !Array.isArray(payload.payload)
          ? (payload.payload as Record<string, unknown>)
          : { source, event },
      ...(entityKey ? { entityKey } : {}),
      ...(feedbackText ? { feedbackText } : {}),
    };
    if (ctx.allowLiveCli) {
      for (const crew of matched) {
        void ctx.daemon.tickCrew(crew.id, trigger);
      }
    } else {
      await Promise.all(matched.map((crew) => ctx.daemon.tickCrew(crew.id, trigger)));
    }
    sendJson(res, 200, {
      ok: true,
      source,
      event,
      ...(entityKey ? { entityKey } : {}),
      wokenCrews: matched.map((c) => c.id),
    });
    return true;
  }

  if (method === "POST" && path === "/api/webhooks/gmail") {
    const rawBody = await readRawBody(req);
    const secret = ctx.secretVault.getNamed("webhook:gmail");
    if (!secret && ctx.getRequireSignedWebhooks()) {
      sendJson(res, 401, { error: "webhook_secret_not_configured" });
      return true;
    }
    if (secret) {
      const auth =
        typeof req.headers.authorization === "string"
          ? req.headers.authorization.replace(/^Bearer\s+/i, "").trim()
          : "";
      if (!auth || !verifyHmac(secret, auth)) {
        sendJson(res, 401, { error: "invalid_signature" });
        return true;
      }
    }
    let payload: Record<string, unknown> = {};
    try {
      const parsed: unknown = rawBody.trim() ? JSON.parse(rawBody) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      sendJson(res, 400, { error: "invalid_json" });
      return true;
    }

    // Google Cloud Pub/Sub wraps Gmail notifications in `{ message: { data: base64(json) } }`.
    let historyId: string | undefined;
    let emailAddress: string | undefined;
    const msg = payload.message as Record<string, unknown> | undefined;
    if (typeof msg?.data === "string") {
      try {
        const decoded = JSON.parse(Buffer.from(msg.data, "base64").toString("utf8")) as {
          emailAddress?: string;
          historyId?: string | number;
        };
        if (decoded.historyId !== undefined) {
          historyId = String(decoded.historyId);
        }
        if (typeof decoded.emailAddress === "string") {
          emailAddress = decoded.emailAddress;
        }
      } catch {
        // Ignore malformed Pub/Sub inner payload; fall back to current cursor.
      }
    } else if (payload.historyId !== undefined) {
      historyId = String(payload.historyId);
    }

    ctx.gmailPoller.markPushReceived(historyId, emailAddress);
    const syncResult = await ctx.gmailPoller.pollOnce(historyId, emailAddress);
    sendJson(res, 200, {
      ok: true,
      ...(emailAddress ? { emailAddress } : {}),
      ...syncResult,
    });
    return true;
  }

  return false;
}

/**
 * Authenticated webhook configuration & local ETag poller control routes.
 * Mounted behind Bearer auth when `--require-auth` is enabled.
 */
export async function handleWebhookAdminRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method === "GET" && path === "/api/webhooks/config") {
    const base = ctx.getPublicUrl().replace(/\/$/, "");
    sendJson(res, 200, {
      publicUrl: base,
      urls: {
        github: `${base}/api/webhooks/github`,
        slack: `${base}/api/webhooks/slack`,
        event: `${base}/api/webhooks/event`,
      },
      secrets: {
        github: Boolean(ctx.secretVault.getNamed("webhook:github")),
        slack: Boolean(ctx.secretVault.getNamed("webhook:slack")),
        generic: Boolean(ctx.secretVault.getNamed("webhook:generic")),
      },
      requireSignedWebhooks: ctx.getRequireSignedWebhooks(),
      poller: ctx.eventPoller.status(),
    });
    return true;
  }

  if (method === "POST" && path === "/api/webhooks/config") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    if (typeof body.publicUrl === "string" && body.publicUrl.trim()) {
      try {
        const parsed = new URL(body.publicUrl.trim());
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          ctx.setPublicUrl(parsed.toString().replace(/\/$/, ""));
        } else {
          sendJson(res, 400, { error: "invalid_public_url" });
          return true;
        }
      } catch {
        sendJson(res, 400, { error: "invalid_public_url" });
        return true;
      }
    }
    if (typeof body.requireSignedWebhooks === "boolean") {
      ctx.setRequireSignedWebhooks(body.requireSignedWebhooks);
    }
    if (typeof body.githubSecret === "string" && body.githubSecret.trim()) {
      ctx.secretVault.setNamed("webhook:github", body.githubSecret.trim());
    }
    if (typeof body.slackSecret === "string" && body.slackSecret.trim()) {
      ctx.secretVault.setNamed("webhook:slack", body.slackSecret.trim());
    }
    if (typeof body.genericSecret === "string" && body.genericSecret.trim()) {
      ctx.secretVault.setNamed("webhook:generic", body.genericSecret.trim());
    }
    ctx.persist();
    const base = ctx.getPublicUrl().replace(/\/$/, "");
    sendJson(res, 200, {
      ok: true,
      publicUrl: base,
      urls: {
        github: `${base}/api/webhooks/github`,
        slack: `${base}/api/webhooks/slack`,
        event: `${base}/api/webhooks/event`,
      },
      secrets: {
        github: Boolean(ctx.secretVault.getNamed("webhook:github")),
        slack: Boolean(ctx.secretVault.getNamed("webhook:slack")),
        generic: Boolean(ctx.secretVault.getNamed("webhook:generic")),
      },
      requireSignedWebhooks: ctx.getRequireSignedWebhooks(),
    });
    return true;
  }

  if (method === "POST" && path === "/api/webhooks/poll") {
    if (!requireRole(ctx, req, res, ["admin", "builder"])) {
      return true;
    }
    const result = await ctx.eventPoller.pollOnce();
    sendJson(res, 200, { ok: true, ...result, poller: ctx.eventPoller.status() });
    return true;
  }

  return false;
}
