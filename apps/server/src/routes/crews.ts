import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type AutonomyTier,
  type Crew,
  type CrewAccessConfig,
  type CrewModelTier,
  type CrewStatus,
  type HorizonWorkbenchState,
  type ReplayCase,
  type Responsibility,
  addNudge,
  archiveCrew,
  assignCrewToSandbox,
  checkRealityWatchdog,
  crewStatus,
  rollbackMetaPatch,
  updateCrewSettings,
} from "@horizon/core";
import { safeWorkspacePath } from "@horizon/sandbox";
import { planCrewWithModel } from "../crew-planner.js";
import type { InboundCrewTrigger } from "../crew-runner.js";
import { type RouteContext, readJson, readRawBody, sendJson } from "./context.js";

function verifyHmac(expected: string, actual: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function revokeCrewRuns(ctx: RouteContext, crewId: string): number {
  let count = 0;
  const runs = ctx.activeRunsByCrew.get(crewId);
  if (runs) {
    for (const runId of runs) {
      ctx.proxy.revokeRun(runId);
      count += 1;
    }
    runs.clear();
  }
  return count;
}

function extractStringArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return raw.filter((v): v is string => typeof v === "string");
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
    const connectors = crew.access.serviceConnectors.map((s) => s.toLowerCase());
    if (connectors.some((c) => c.includes(norm))) {
      return true;
    }
    if (norm === "slack" && crew.access.surfaces.includes("Slack")) {
      return true;
    }
    const triggers = crew.fleet?.triggers ?? [];
    if (
      triggers.some(
        (t) =>
          t.kind === (norm === "slack" ? "slack" : "webhook") ||
          t.label.toLowerCase().includes(norm),
      )
    ) {
      return true;
    }
    return false;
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
    if (secret) {
      const sig =
        typeof req.headers["x-slack-signature"] === "string"
          ? req.headers["x-slack-signature"].trim()
          : "";
      const ts =
        typeof req.headers["x-slack-request-timestamp"] === "string"
          ? req.headers["x-slack-request-timestamp"].trim()
          : "";
      const expected = `v0=${createHmac("sha256", secret).update(`v0:${ts}:${rawBody}`).digest("hex")}`;
      if (!sig || !ts || !verifyHmac(expected, sig)) {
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

    if (payload.type === "url_verification" && typeof payload.challenge === "string") {
      sendJson(res, 200, { challenge: payload.challenge });
      return true;
    }

    const eventObj =
      payload.event && typeof payload.event === "object"
        ? (payload.event as Record<string, unknown>)
        : {};
    const eventType =
      typeof eventObj.type === "string"
        ? eventObj.type
        : typeof payload.type === "string"
          ? payload.type
          : "event";
    const channel = typeof eventObj.channel === "string" ? eventObj.channel : undefined;
    const threadTs =
      typeof eventObj.thread_ts === "string"
        ? eventObj.thread_ts
        : typeof eventObj.ts === "string"
          ? eventObj.ts
          : undefined;
    const entityKey = channel
      ? threadTs
        ? `slack/${channel}/${threadTs}`
        : `slack/${channel}`
      : undefined;
    const actor = typeof eventObj.user === "string" ? eventObj.user : "slack";
    const feedbackText = extractFeedbackFromRecord(payload);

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
    const secret = ctx.secretVault.getNamed(`webhook:${source}`);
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

  return false;
}

export async function handlePublicCrewRoutes(
  ctx: RouteContext,
  _req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method === "GET" && path === "/api/daemon/status") {
    sendJson(res, 200, { ...ctx.daemon.status(), orgModel: ctx.getOrgModel() });
    return true;
  }

  const sandboxStatusMatch = path.match(/^\/api\/crews\/(.+)\/sandbox$/);
  if (method === "GET" && sandboxStatusMatch?.[1]) {
    const crewId = decodeURIComponent(sandboxStatusMatch[1]);
    const crew = ctx.getState().crews.find((c) => c.id === crewId);
    if (!crew) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    sendJson(res, 200, await ctx.sandboxManager.status(crew));
    return true;
  }

  const sandboxShotMatch = path.match(/^\/api\/crews\/(.+)\/sandbox\/screenshot$/);
  if (method === "GET" && sandboxShotMatch?.[1]) {
    const crewId = decodeURIComponent(sandboxShotMatch[1]);
    const crew = ctx.getState().crews.find((c) => c.id === crewId);
    if (!crew) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    const reqUrl = new URL(_req.url ?? "/", "http://127.0.0.1");
    const rel = reqUrl.searchParams.get("path") ?? "";
    if (!rel.startsWith(".artifacts/screenshots/") || !rel.endsWith(".png")) {
      sendJson(res, 400, { error: "invalid_screenshot_path" });
      return true;
    }
    try {
      const full = safeWorkspacePath(ctx.sandboxManager.workspaceDirFor(crew.id), rel);
      const png = readFileSync(full);
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" });
      res.end(png);
    } catch {
      sendJson(res, 404, { error: "screenshot_not_found" });
    }
    return true;
  }

  const sessionsMatch = /^\/api\/crews\/(.+)\/sessions$/.exec(path);
  if (method === "GET" && sessionsMatch?.[1]) {
    const crewId = decodeURIComponent(sessionsMatch[1]);
    sendJson(res, 200, { sessions: ctx.daemon.listSessions(crewId) });
    return true;
  }

  return false;
}

export async function handleMutatingCrewRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method === "POST" && path === "/api/crews/plan") {
    const body = await readJson(req);
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (!goal) {
      sendJson(res, 400, { error: "goal_required" });
      return true;
    }
    const connectedConnectors: string[] = [];
    if (ctx.secretVault.getNamed("github")) {
      connectedConnectors.push("GitHub");
    }
    if (ctx.secretVault.getNamed("slack")) {
      connectedConnectors.push("Slack");
    }
    for (const s of ctx.getMcpServers()) {
      if (s.status === "connected") {
        connectedConnectors.push(s.name);
      }
    }
    const githubToken =
      ctx.secretVault.getNamed("github") ??
      (ctx.allowLiveCli && /github\.com\//i.test(goal)
        ? ((await ctx.readGitHubCliToken()) ?? undefined)
        : undefined);
    const planned = await planCrewWithModel(goal, ctx.getOrgModel(), {
      orgName: ctx.getOrgMeta().orgName || ctx.getState().orgName,
      connectedConnectors,
      ...(githubToken ? { githubToken } : {}),
      fetchImpl: ctx.fetchImpl,
      allowLiveCli: ctx.allowLiveCli,
      onProgress: async (message) => {
        await ctx.bus.publish({
          topic: "crew.plan.progress",
          sourcePrincipal: "planner",
          targetScope: "org",
          payload: { message },
        });
      },
    });
    sendJson(res, 200, planned);
    return true;
  }

  if (method === "POST" && path === "/api/crews") {
    const body = await readJson(req);
    const rawCrew = body.crew as Crew | undefined;
    if (!rawCrew || typeof rawCrew.id !== "string" || typeof rawCrew.name !== "string") {
      sendJson(res, 400, { error: "invalid_crew" });
      return true;
    }
    const state = ctx.getState();
    const validPoolId = state.sandboxPools.some((p) => p.id === rawCrew.sandboxPoolId)
      ? rawCrew.sandboxPoolId
      : state.defaultSandboxPoolId;
    const crew: Crew = { ...rawCrew, sandboxPoolId: validPoolId };
    const exists = state.crews.some((c) => c.id === crew.id);
    const incomingArtifacts = Array.isArray(body.artifacts)
      ? (body.artifacts as HorizonWorkbenchState["artifacts"])
      : [];
    const incomingScenarios = Array.isArray(body.scenarios)
      ? (body.scenarios as HorizonWorkbenchState["refiningScenarios"])
      : [];
    const existingArtIds = new Set(state.artifacts.map((a) => a.id));
    const existingScIds = new Set(state.refiningScenarios.map((s) => s.id));
    ctx.setState({
      ...state,
      crews: exists
        ? state.crews.map((c) => (c.id === crew.id ? crew : c))
        : [...state.crews, crew],
      sandboxPools: exists
        ? state.sandboxPools
        : state.sandboxPools.map((p) =>
            p.id === validPoolId
              ? { ...p, capacityUsed: Math.min(p.capacityMax, p.capacityUsed + 1) }
              : p,
          ),
      artifacts: [
        ...incomingArtifacts.filter((a) => !existingArtIds.has(a.id)),
        ...state.artifacts,
      ],
      refiningScenarios: [
        ...incomingScenarios.filter((s) => !existingScIds.has(s.id)),
        ...state.refiningScenarios,
      ],
    });
    ctx.persist();
    await ctx.bus.publish({
      topic: "crew.created",
      sourcePrincipal: "user/builder",
      targetScope: crew.id,
      payload: { name: crew.name, status: crew.status ?? "active" },
    });
    if (ctx.autoStartDaemon && ctx.getOrgMeta().initialized && crew.status !== "paused") {
      void ctx.daemon.tickCrew(crew.id);
    }
    sendJson(res, 201, { ok: true, crew });
    return true;
  }

  const patchMatch = /^\/api\/crews\/(.+)$/.exec(path);
  if (method === "PATCH" && patchMatch?.[1]) {
    const crewId = decodeURIComponent(patchMatch[1]);
    let state = ctx.getState();
    const existing = state.crews.find((c) => c.id === crewId);
    if (!existing) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    const body = await readJson(req);

    if (body.archived === true) {
      revokeCrewRuns(ctx, crewId);
      state = archiveCrew(state, crewId);
      ctx.setState(state);
      ctx.persist();
      await ctx.bus.publish({
        topic: "crew.settings.updated",
        sourcePrincipal: "user/builder",
        targetScope: crewId,
        payload: { archived: true },
      });
      sendJson(res, 200, { ok: true, archived: true });
      return true;
    }

    const status =
      body.status === "active" || body.status === "dry_run" || body.status === "paused"
        ? (body.status as CrewStatus)
        : undefined;
    const autonomy =
      body.autonomy === "shadow" ||
      body.autonomy === "propose" ||
      body.autonomy === "guarded" ||
      body.autonomy === "autonomous"
        ? (body.autonomy as AutonomyTier)
        : undefined;
    const modelTier =
      body.modelTier === "economy" || body.modelTier === "balanced" || body.modelTier === "frontier"
        ? (body.modelTier as CrewModelTier)
        : undefined;
    const dailyBudgetUsd =
      typeof body.dailyBudgetUsd === "number" &&
      Number.isFinite(body.dailyBudgetUsd) &&
      body.dailyBudgetUsd >= 0
        ? body.dailyBudgetUsd
        : undefined;
    const sharedTeams = extractStringArray(body.sharedTeams);
    const personalToSharedPolicy =
      body.personalToSharedPolicy === "deny" ||
      body.personalToSharedPolicy === "redact-and-confirm" ||
      body.personalToSharedPolicy === "allow-classified"
        ? (body.personalToSharedPolicy as CrewAccessConfig["personalToSharedPolicy"])
        : undefined;

    state = updateCrewSettings(state, crewId, {
      ...(status !== undefined ? { status } : {}),
      ...(autonomy !== undefined ? { autonomy } : {}),
      ...(modelTier !== undefined ? { modelTier } : {}),
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      ...(sharedTeams !== undefined ? { sharedTeams } : {}),
      ...(personalToSharedPolicy !== undefined ? { personalToSharedPolicy } : {}),
    });

    if (typeof body.sandboxPoolId === "string" && body.sandboxPoolId.trim()) {
      state = assignCrewToSandbox(state, crewId, body.sandboxPoolId.trim());
    }
    if (typeof body.rollbackProposalId === "string" && body.rollbackProposalId.trim()) {
      state = rollbackMetaPatch(state, body.rollbackProposalId.trim());
    }

    const guardrails = extractStringArray(body.guardrails);
    const pausedGuardrails = extractStringArray(body.pausedGuardrails);
    const responsibilities = Array.isArray(body.responsibilities)
      ? (body.responsibilities as readonly Responsibility[])
      : undefined;
    if (
      guardrails !== undefined ||
      pausedGuardrails !== undefined ||
      responsibilities !== undefined
    ) {
      state = {
        ...state,
        crews: state.crews.map((c) =>
          c.id === crewId
            ? {
                ...c,
                ...(guardrails !== undefined ? { guardrails } : {}),
                ...(pausedGuardrails !== undefined ? { pausedGuardrails } : {}),
                ...(responsibilities !== undefined ? { responsibilities } : {}),
              }
            : c,
        ),
      };
    }

    if (status === "paused") {
      revokeCrewRuns(ctx, crewId);
    }

    ctx.setState(state);
    ctx.persist();
    const updatedCrew = state.crews.find((c) => c.id === crewId);
    await ctx.bus.publish({
      topic: "crew.settings.updated",
      sourcePrincipal: "user/builder",
      targetScope: crewId,
      payload: {
        ...(status !== undefined ? { status } : {}),
        ...(autonomy !== undefined ? { autonomy } : {}),
        ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
        ...(typeof body.sandboxPoolId === "string" ? { sandboxPoolId: body.sandboxPoolId } : {}),
        ...(typeof body.rollbackProposalId === "string"
          ? { rollbackProposalId: body.rollbackProposalId }
          : {}),
      },
    });
    sendJson(res, 200, { ok: true, crew: updatedCrew });
    return true;
  }

  const tickMatch = /^\/api\/crews\/(.+)\/tick$/.exec(path);
  if (method === "POST" && tickMatch?.[1]) {
    const crewId = decodeURIComponent(tickMatch[1]);
    const session = await ctx.daemon.tickCrew(crewId);
    if (!session) {
      sendJson(res, 404, { error: "crew_unavailable_or_paused" });
      return true;
    }
    sendJson(res, 200, { ok: true, session });
    return true;
  }

  const metaLoopMatch = /^\/api\/crews\/(.+)\/meta-loop$/.exec(path);
  if (method === "POST" && metaLoopMatch?.[1]) {
    const crewId = decodeURIComponent(metaLoopMatch[1]);
    const result = await ctx.daemon.runMetaLoop(crewId);
    if (!result) {
      sendJson(res, 400, { error: "no_recorded_sessions" });
      return true;
    }
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const statusMatch = /^\/api\/crews\/(.+)\/status$/.exec(path);
  if (method === "POST" && statusMatch?.[1]) {
    const crewId = decodeURIComponent(statusMatch[1]);
    const body = await readJson(req);
    const status = body.status as CrewStatus | undefined;
    if (status !== "active" && status !== "dry_run" && status !== "paused") {
      sendJson(res, 400, { error: "invalid_status" });
      return true;
    }
    ctx.setState(updateCrewSettings(ctx.getState(), crewId, { status }));
    ctx.persist();
    const revokedCount = status === "paused" ? revokeCrewRuns(ctx, crewId) : 0;
    await ctx.bus.publish({
      topic: "crew.status.changed",
      sourcePrincipal: "user/builder",
      targetScope: crewId,
      payload: { status, revokedRuns: revokedCount },
    });
    if (status !== "paused") {
      ctx.daemon.wake(crewId);
    }
    sendJson(res, 200, { ok: true, status, revokedRuns: revokedCount });
    return true;
  }

  const nudgeMatch = /^\/api\/crews\/(.+)\/nudge$/.exec(path);
  if (method === "POST" && nudgeMatch?.[1]) {
    const crewId = decodeURIComponent(nudgeMatch[1]);
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "empty_nudge" });
      return true;
    }
    ctx.setState(addNudge(ctx.getState(), crewId, text));
    ctx.persist();
    const slug = crewId.replace(/[^a-z0-9]+/gi, "-");
    ctx.wiki.writePage(`playbooks/steering-${slug}`, {
      title: `Live Steering — ${crewId}`,
      visibility: "org-shared",
      ownerCrew: crewId,
      body: text,
      reason: "Live steering nudge from Workbench",
    });
    await ctx.bus.publish({
      topic: "crew.steering.nudged",
      sourcePrincipal: "user/builder",
      targetScope: crewId,
      payload: { text },
    });
    ctx.daemon.wake(crewId);
    sendJson(res, 200, { ok: true, text });
    return true;
  }

  const watchdogMatch = /^\/api\/crews\/(.+)\/watchdog$/.exec(path);
  if (method === "POST" && watchdogMatch?.[1]) {
    const crewId = decodeURIComponent(watchdogMatch[1]);
    let state = ctx.getState();
    const crew = state.crews.find((c) => c.id === crewId);
    if (!crew) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    const body = await readJson(req);
    const verdict = checkRealityWatchdog(
      {
        activeVersion: crew.harnessVersion,
        previousVersion: typeof body.previousVersion === "string" ? body.previousVersion : "v1.0.0",
        observedPrimaryScore: Number(body.observedPrimaryScore ?? 1),
        observedCounterMetric: Number(body.observedCounterMetric ?? 0),
      },
      {
        minPrimaryScore: Number(body.minPrimaryScore ?? 0.7),
        maxCounterMetric: Number(body.maxCounterMetric ?? 0.05),
      },
    );

    if (verdict.status === "rollback") {
      const latestPromoted = state.metaProposals.find(
        (p) => p.crewId === crewId && p.status === "promoted",
      );
      if (latestPromoted) {
        state = rollbackMetaPatch(state, latestPromoted.id);
      }
      const goldenCase: ReplayCase = {
        id: verdict.newGoldenCaseId,
        crewId,
        role: "target",
        title: `Live rollback from ${crew.harnessVersion}`,
        sourceSessionId:
          typeof body.failingSessionId === "string" ? body.failingSessionId : `live_${ctx.nowMs()}`,
        forkEventSeq: 0,
        origin: "watchdog_rollback",
        expectedOutcome: verdict.reason,
        baselinePassed: false,
      };
      state = {
        ...state,
        crews: state.crews.map((c) =>
          c.id === crewId ? { ...c, harnessVersion: verdict.revertToVersion } : c,
        ),
        replayCases: [goldenCase, ...(state.replayCases ?? [])],
      };
      ctx.setState(state);
      ctx.persist();
      await ctx.bus.publish({
        topic: "meta.watchdog.rollback",
        sourcePrincipal: "meta/reality-watchdog",
        targetScope: crewId,
        payload: {
          revertToVersion: verdict.revertToVersion,
          newGoldenCaseId: verdict.newGoldenCaseId,
          reason: verdict.reason,
        },
      });
    }
    sendJson(res, 200, verdict);
    return true;
  }

  return false;
}
