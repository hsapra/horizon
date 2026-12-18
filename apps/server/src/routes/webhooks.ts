import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  type Crew,
  type HorizonWorkbenchState,
  crewStatus,
  isInternalTriggerSource,
} from "@horizon/core";
import { attachFeedbackToMatchingBacklogItem, recordOutcomeEntry } from "../crew-backlog.js";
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
  const checkContainer =
    (payload.check_suite as Record<string, unknown> | undefined) ??
    (payload.check_run as Record<string, unknown> | undefined);
  const checkPrs = Array.isArray(checkContainer?.pull_requests)
    ? (checkContainer.pull_requests as Record<string, unknown>[])
    : [];
  const firstCheckPr = checkPrs[0];
  if (typeof firstCheckPr?.number === "number") {
    return `pr/${prefix}${firstCheckPr.number}`;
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

function matchGitHubConnectedCrews(state: HorizonWorkbenchState): readonly Crew[] {
  return state.crews.filter((crew) => {
    if (crewStatus(crew) === "paused") {
      return false;
    }
    const connectors = [...crew.access.serviceConnectors, ...crew.access.personalConnectors].map(
      (s) => s.trim().toLowerCase(),
    );
    return (
      connectors.some((c) => c.includes("github")) ||
      crew.access.surfaces.some((s) => s.trim().toLowerCase() === "github") ||
      (crew.fleet?.triggers ?? []).some(
        (t) => t.kind === "event" && (t.source === "github" || t.source === "webhook"),
      )
    );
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

    const outcomeCrews = matchGitHubConnectedCrews(ctx.getState());
    const pr = payload.pull_request as Record<string, unknown> | undefined;
    const prUrl = typeof pr?.html_url === "string" ? pr.html_url : undefined;
    const prTitle = typeof pr?.title === "string" ? pr.title : "";
    const prNumber = typeof pr?.number === "number" ? pr.number : undefined;
    const prMerged = Boolean(pr?.merged);
    const review = payload.review as Record<string, unknown> | undefined;
    const reviewState = typeof review?.state === "string" ? review.state : undefined;
    const checkObj =
      (payload.check_suite as Record<string, unknown> | undefined) ??
      (payload.check_run as Record<string, unknown> | undefined);
    const checkStatus = typeof checkObj?.status === "string" ? checkObj.status : undefined;
    const checkConclusion =
      typeof checkObj?.conclusion === "string" ? checkObj.conclusion : undefined;

    if (outcomeCrews.length > 0) {
      const now = ctx.nowMs();
      for (const crew of outcomeCrews) {
        const crewDir = join(ctx.dataDir, "crews", crewSlug(crew.id));
        const recentSessions = ctx.daemon.listSessions(crew.id);
        const matchingSession = [...recentSessions]
          .reverse()
          .find(
            (s) =>
              (prUrl && JSON.stringify(s.events).includes(prUrl)) ||
              (entityKey && JSON.stringify(s.events).includes(entityKey)),
          );
        const attributedVersion = matchingSession?.configVersion ?? crew.harnessVersion;
        const attributedAgentId = matchingSession?.activeAgentId;
        if (event === "pull_request" && action === "closed" && prMerged) {
          const summary = `Merged PR${prNumber !== undefined ? ` #${prNumber}` : ""}${repo ? ` (${repo})` : ""}${prTitle ? `: ${prTitle}` : ""}`;
          recordOutcomeEntry(crewDir, {
            atMs: now,
            kind: "pr_merged",
            summary,
            actor,
            harnessVersion: attributedVersion,
            ...(attributedAgentId ? { agentId: attributedAgentId } : {}),
            ...(entityKey ? { entityKey } : {}),
            ...(prUrl ? { prUrl } : {}),
          });
          attachFeedbackToMatchingBacklogItem(
            crewDir,
            `${prUrl ?? ""} ${prTitle} ${entityKey ?? ""}`,
            summary,
            now,
            { status: "completed", ...(prUrl ? { prUrl } : {}) },
          );
          ctx.daemon.syncCrewTimers(crew.id);
        } else if (event === "pull_request" && action === "closed" && !prMerged) {
          const summary = `Closed PR without merge${prNumber !== undefined ? ` #${prNumber}` : ""}${repo ? ` (${repo})` : ""}${prTitle ? `: ${prTitle}` : ""}`;
          recordOutcomeEntry(crewDir, {
            atMs: now,
            kind: "pr_closed_unmerged",
            summary,
            actor,
            harnessVersion: attributedVersion,
            ...(attributedAgentId ? { agentId: attributedAgentId } : {}),
            ...(entityKey ? { entityKey } : {}),
            ...(prUrl ? { prUrl } : {}),
          });
          attachFeedbackToMatchingBacklogItem(
            crewDir,
            `${prUrl ?? ""} ${prTitle} ${entityKey ?? ""}`,
            summary,
            now,
            prUrl ? { prUrl } : undefined,
          );
        } else if (event === "pull_request_review") {
          const summary = `PR review${reviewState ? ` (${reviewState})` : ""}${prNumber !== undefined ? ` on #${prNumber}` : ""}${feedbackText ? `: ${feedbackText}` : ""}`;
          recordOutcomeEntry(crewDir, {
            atMs: now,
            kind: "pr_review_feedback",
            summary,
            actor,
            harnessVersion: attributedVersion,
            ...(attributedAgentId ? { agentId: attributedAgentId } : {}),
            ...(entityKey ? { entityKey } : {}),
            ...(prUrl ? { prUrl } : {}),
          });
          if (feedbackText || reviewState) {
            attachFeedbackToMatchingBacklogItem(
              crewDir,
              `${prUrl ?? ""} ${prTitle} ${entityKey ?? ""}`,
              summary,
              now,
              prUrl ? { prUrl } : undefined,
            );
          }
        }
      }
    }

    const dispatch = await ctx.daemon.dispatchEvent({
      source: "github",
      topic: event,
      actor,
      payload: {
        event,
        ...(repo ? { repository: repo } : {}),
        ...(action ? { action } : {}),
        ...(prMerged ? { merged: true } : {}),
        ...(reviewState ? { reviewState } : {}),
        ...(checkStatus ? { status: checkStatus } : {}),
        ...(checkConclusion ? { conclusion: checkConclusion } : {}),
      },
      ...(entityKey ? { entityKey } : {}),
      ...(feedbackText ? { feedbackText } : {}),
      awaitRun: !ctx.allowLiveCli,
    });
    sendJson(res, 200, {
      ok: true,
      event,
      wokenCrews: dispatch.wokenCrews,
      wokenWorkItems: dispatch.wokenWorkItems,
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
      const slackUserName =
        typeof userObj.name === "string" && userObj.name.trim()
          ? userObj.name.trim()
          : typeof userObj.username === "string" && userObj.username.trim()
            ? userObj.username.trim()
            : "Slack Teammate";

      if (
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
      if (ctx.requireAuth && !member) {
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
      if (existingItem.status === "resolved") {
        sendJson(res, 200, { ok: true, alreadyResolved: true, itemId });
        return true;
      }

      const decision = actionId === "horizon_inbox_approve" ? "approve" : "reject";
      const resolved = await resolveInboxItemServerSide(ctx, {
        itemId,
        decision,
        actorUserId: member?.id ?? (slackUserId ? `slack_${slackUserId}` : "slack_user"),
        actorName: member?.name ?? slackUserName,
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
          (!i.slackChannelId || !channel || i.slackChannelId === channel),
      );
      if (matchedInbox) {
        const member = state.orgMembers.find((m) => m.slackUserId && m.slackUserId === actor);
        if (ctx.requireAuth && !member) {
          sendJson(res, 403, { error: "unauthorized_slack_user" });
          return true;
        }
        const resolved = await resolveInboxItemServerSide(ctx, {
          itemId: matchedInbox.id,
          decision: "approve",
          resolutionNote: feedbackText,
          crystallizeToMemory: matchedInbox.category === "known_unknown",
          actorUserId: member?.id ?? `slack_${actor}`,
          actorName: member?.name ?? actor,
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

    const dispatch = await ctx.daemon.dispatchEvent({
      source: "slack",
      topic: eventType,
      actor,
      payload: { eventType, ...(channel ? { channel } : {}) },
      ...(entityKey ? { entityKey } : {}),
      ...(feedbackText ? { feedbackText } : {}),
      awaitRun: !ctx.allowLiveCli,
    });
    sendJson(res, 200, {
      ok: true,
      eventType,
      ...(entityKey ? { entityKey } : {}),
      wokenCrews: dispatch.wokenCrews,
      wokenWorkItems: dispatch.wokenWorkItems,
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
    if (isInternalTriggerSource(source)) {
      sendJson(res, 400, { error: "invalid_webhook_source" });
      return true;
    }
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

    const dispatch = await ctx.daemon.dispatchEvent({
      source,
      topic: event,
      actor,
      payload:
        payload.payload && typeof payload.payload === "object" && !Array.isArray(payload.payload)
          ? (payload.payload as Record<string, unknown>)
          : { source, event },
      ...(entityKey ? { entityKey } : {}),
      ...(feedbackText ? { feedbackText } : {}),
      ...(crewId ? { crewId } : {}),
      awaitRun: !ctx.allowLiveCli,
    });
    sendJson(res, 200, {
      ok: true,
      source,
      event,
      ...(entityKey ? { entityKey } : {}),
      wokenCrews: dispatch.wokenCrews,
      wokenWorkItems: dispatch.wokenWorkItems,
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
