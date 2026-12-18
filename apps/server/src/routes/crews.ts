import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  type AutonomyTier,
  type Crew,
  type CrewAccessConfig,
  type CrewModelTier,
  type CrewPlan,
  type CrewStatus,
  type HorizonWorkbenchState,
  type InboxItem,
  type ReplayCase,
  type Responsibility,
  type SessionThread,
  type ThreadMessage,
  type ThreadScope,
  addNudge,
  archiveCrew,
  assignCrewToSandbox,
  checkRealityWatchdog,
  crewStatus,
  deriveCrewSharedTeams,
  normalizeChannelList,
  normalizeCollaboratorIds,
  removeNudge,
  updateCrewSettings,
} from "@horizon/core";
import { safeWorkspacePath, sanitizeDevEnvironmentConfig } from "@horizon/sandbox";
import { recordOutcomeEntry } from "../crew-backlog.js";
import { answerCrewChat } from "../crew-chat.js";
import { planCrewWithModel, refineCrewPlanWithModel } from "../crew-planner.js";
import { crewSlug, rollbackMaterializedHarnessPatch } from "../daemon-helpers.js";
import { ensureCrewFleetTopology, syncCrewFleetFromTopology } from "../fleet-topology-store.js";
import { composeInboxBrief } from "../inbox-writer.js";
import { resolveScopedConnectorSecret } from "../runner-connectors.js";
import { trimClean } from "../runner-helpers.js";
import type { AuthenticatedSession } from "../sessions.js";
import {
  type CrewMutationKind,
  type RouteContext,
  canMutateCrew,
  readJson,
  requireCrewOwner,
  requireRole,
  sendJson,
} from "./context.js";

export { handleWebhookRoutes } from "./webhooks.js";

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

function extractTrimmedStringArray(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return raw
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim())
    .filter(Boolean);
}

function formatChatTime(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(11, 16);
}

function createPersistedThread(
  ctx: RouteContext,
  crewId: string,
  opts: {
    readonly title?: string;
    readonly scope?: ThreadScope;
    readonly ownerId?: string;
  },
): SessionThread {
  const state = ctx.getState();
  const owner =
    (opts.ownerId ? state.orgMembers.find((m) => m.id === opts.ownerId) : undefined) ??
    state.orgMembers[0];
  const ownerId = owner?.id ?? opts.ownerId ?? "usr-1";
  const scope: ThreadScope = opts.scope === "shared" ? "shared" : "personal";
  const stamp = ctx.nowMs();
  const thread: SessionThread = {
    id: `th_${stamp}_${Math.random().toString(36).slice(2, 6)}`,
    crewId,
    title: opts.title?.trim() ? trimClean(opts.title, 64) : "Live chat",
    scope,
    ownerId,
    updatedAt: formatChatTime(stamp),
    messages: [],
  };
  ctx.setState({
    ...state,
    threads: [thread, ...state.threads],
  });
  ctx.persist();
  return thread;
}

export const STEERING_SUGGESTION_ID_PREFIX = "inb_suggest_";

function classifyCrewPatch(body: Record<string, unknown>): CrewMutationKind {
  if (body.archived === true) {
    return "archive";
  }
  const keys = Object.keys(body).filter((k) => body[k] !== undefined);
  if (keys.length === 1 && keys[0] === "status" && body.status === "paused") {
    return "pause";
  }
  if (
    keys.length === 1 &&
    keys[0] === "ownerId" &&
    typeof body.ownerId === "string" &&
    body.ownerId.trim().length > 0
  ) {
    return "assign_owner";
  }
  return "steer";
}

export async function applyLiveSteeringNudge(
  ctx: RouteContext,
  crewId: string,
  text: string,
  reason: string,
  opts?: {
    readonly actorUserId?: string;
    readonly actorName?: string;
    readonly source?: string;
  },
): Promise<{ readonly liveApplied: boolean }> {
  const clean = text.trim();
  ctx.setState(addNudge(ctx.getState(), crewId, clean));
  ctx.persist();
  const slug = crewId.replace(/[^a-z0-9]+/gi, "-");
  ctx.wiki.writePage(`playbooks/steering-${slug}`, {
    title: `Live Steering: ${crewId}`,
    visibility: "org-shared",
    ownerCrew: crewId,
    body: clean,
    reason,
  });
  const crewObj = ctx.getState().crews.find((c) => c.id === crewId);
  recordOutcomeEntry(join(ctx.dataDir, "crews", crewSlug(crewId)), {
    atMs: ctx.nowMs(),
    kind: "steering_correction",
    summary: clean,
    actor: opts?.actorName ?? reason,
    ...(crewObj?.harnessVersion ? { harnessVersion: crewObj.harnessVersion } : {}),
  });
  const liveApplied = ctx.daemon.getLiveRunSnapshot(crewId) !== null;
  await ctx.bus.publish({
    topic: "crew.steering.nudged",
    sourcePrincipal: opts?.actorUserId ? `user/${opts.actorUserId}` : "user/builder",
    targetScope: crewId,
    payload: {
      text: clean,
      liveApplied,
      ...(opts?.source ? { source: opts.source } : {}),
    },
  });
  if (!liveApplied) {
    ctx.daemon.wake(crewId);
  }
  return { liveApplied };
}

export async function createOwnerSteeringSuggestion(
  ctx: RouteContext,
  crew: Crew,
  caller: AuthenticatedSession,
  text: string,
): Promise<InboxItem> {
  const clean = trimClean(text, 500);
  const state = ctx.getState();
  const ownerMember = crew.ownerId
    ? state.orgMembers.find((m) => m.id === crew.ownerId)
    : undefined;
  const assignedTo = ownerMember?.name ?? crew.access.owner;
  const assignedRole = ownerMember?.role ?? "Crew Owner";
  const rawTitle = trimClean(`${caller.name} suggests: ${clean}`, 120);
  const rawContext = `${caller.name} suggested steering ${crew.name}:\n\n${clean}`;
  const orgModel = ctx.getOrgModel();
  const apiKey =
    orgModel.mode === "api_key" ? ctx.secretVault.getNamed(`llm:${orgModel.provider}`) : undefined;

  let summary = rawContext;
  try {
    const brief = await composeInboxBrief({
      category: "approval",
      crewName: crew.name,
      crewGoal: crew.goal?.headline ?? crew.summary,
      rawTitle,
      rawContext,
      orgModel: { ...orgModel, reasoningEffort: "low" },
      ...(apiKey ? { apiKey } : {}),
      fetchImpl: ctx.fetchImpl,
      allowLiveCli: ctx.allowLiveCli,
    });
    if (brief.summary.trim()) {
      summary = brief.summary.trim();
    }
  } catch {
    // Fall back to the direct suggestion context if the writer model is unreachable.
  }

  const item: InboxItem = {
    id: `${STEERING_SUGGESTION_ID_PREFIX}${ctx.nowMs()}_${randomBytes(3).toString("hex")}`,
    crewId: crew.id,
    crewName: crew.name,
    category: "approval",
    assignedTo,
    assignedRole,
    title: rawTitle,
    summary,
    contextEntity: `Suggested by ${caller.name}`,
    proposedAction: clean,
    confidence: 1,
    createdAt: "just now",
    status: "open",
  };

  const latest = ctx.getState();
  ctx.setState({
    ...latest,
    inbox: [item, ...latest.inbox],
  });
  ctx.persist();

  await ctx.bus.publish({
    topic: "inbox.item.created",
    sourcePrincipal: `user/${caller.userId}`,
    targetScope: crew.id,
    payload: {
      itemId: item.id,
      category: item.category,
      assignedTo: item.assignedTo,
      suggestedBy: caller.userId,
      text: clean,
    },
  });

  return item;
}

async function sendThreadChatMessage(
  ctx: RouteContext,
  crewId: string,
  threadId: string,
  opts: {
    readonly text: string;
    readonly caller: AuthenticatedSession;
    readonly steer?: boolean;
  },
): Promise<
  | { readonly ok: false; readonly status: number; readonly error: string }
  | {
      readonly ok: true;
      readonly thread: SessionThread;
      readonly reply: ThreadMessage;
      readonly appliedNudge?: string;
      readonly liveRunActive: boolean;
      readonly source: "llm" | "fallback";
    }
> {
  const initialState = ctx.getState();
  const crew = initialState.crews.find((c) => c.id === crewId);
  if (!crew) {
    return { ok: false, status: 404, error: "crew_not_found" };
  }
  const existingThread = initialState.threads.find((t) => t.id === threadId && t.crewId === crewId);
  if (!existingThread) {
    return { ok: false, status: 404, error: "thread_not_found" };
  }
  if (existingThread.scope === "personal" && existingThread.ownerId !== opts.caller.userId) {
    return { ok: false, status: 403, error: "forbidden_thread" };
  }

  const canSteer = canMutateCrew(crew, opts.caller, "steer");
  const author =
    initialState.orgMembers.find((m) => m.id === opts.caller.userId) ??
    initialState.orgMembers.find((m) => m.id === existingThread.ownerId) ??
    initialState.orgMembers[0];
  const userAt = ctx.nowMs();
  const userMsg: ThreadMessage = {
    id: `msg_${userAt}_u`,
    author: "user",
    authorName: author?.name ?? opts.caller.name ?? "You",
    text: opts.text,
    at: formatChatTime(userAt),
  };
  const shouldAutoTitle =
    existingThread.messages.length === 0 &&
    (existingThread.title === "New thread" || existingThread.title === "Live chat");
  const nextTitle = shouldAutoTitle ? trimClean(opts.text, 56) : existingThread.title;

  const threadWithUser: SessionThread = {
    ...existingThread,
    title: nextTitle,
    updatedAt: userMsg.at,
    messages: [...existingThread.messages, userMsg],
  };
  ctx.setState({
    ...initialState,
    threads: initialState.threads.map((t) => (t.id === threadId ? threadWithUser : t)),
  });
  ctx.persist();

  // Runs strictly outside the crew's EntityMailbox so chat never blocks on an active run.
  const liveSnapshot = ctx.daemon.getLiveRunSnapshot(crewId);
  const steerRequested = canSteer ? opts.steer : false;
  const chatOut = await answerCrewChat({
    crew,
    state: ctx.getState(),
    thread: existingThread,
    userMessage: opts.text,
    ...(steerRequested !== undefined ? { steerRequested } : {}),
    dataDir: ctx.dataDir,
    nowMs: ctx.nowMs,
    wiki: ctx.wiki,
    secretVault: ctx.secretVault,
    orgModel: ctx.getOrgModel(),
    sessions: ctx.daemon.listSessions(crewId),
    liveSnapshot,
    fetchImpl: ctx.fetchImpl,
    allowLiveCli: ctx.allowLiveCli,
  });

  const replyAt = ctx.nowMs();
  const replyMsg: ThreadMessage = {
    id: `msg_${replyAt}_c`,
    author: "crew",
    authorName: crew.name,
    text: chatOut.reply,
    at: formatChatTime(replyAt),
  };

  const latestState = ctx.getState();
  const latestThread = latestState.threads.find((t) => t.id === threadId) ?? threadWithUser;
  const updatedThread: SessionThread = {
    ...latestThread,
    title: nextTitle,
    updatedAt: replyMsg.at,
    messages: [...latestThread.messages, replyMsg],
  };
  ctx.setState({
    ...latestState,
    threads: latestState.threads.map((t) => (t.id === threadId ? updatedThread : t)),
  });
  ctx.persist();

  const appliedNudge = canSteer ? chatOut.appliedNudge : undefined;
  if (appliedNudge) {
    await applyLiveSteeringNudge(
      ctx,
      crewId,
      appliedNudge,
      "Live steering applied from crew chat",
      { actorUserId: opts.caller.userId, actorName: opts.caller.name },
    );
  }

  await ctx.bus.publish({
    topic: "crew.thread.replied",
    sourcePrincipal: crewId,
    targetScope: threadId,
    payload: {
      crewId,
      threadId,
      liveRunActive: chatOut.liveRunActive,
      ...(appliedNudge ? { appliedNudge } : {}),
    },
  });

  return {
    ok: true,
    thread: updatedThread,
    reply: replyMsg,
    ...(appliedNudge ? { appliedNudge } : {}),
    liveRunActive: chatOut.liveRunActive,
    source: chatOut.source,
  };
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
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const body = await readJson(req);
    const goal = typeof body.goal === "string" ? body.goal.trim() : "";
    if (!goal) {
      sendJson(res, 400, { error: "goal_required" });
      return true;
    }
    const connectedConnectors: string[] = [];
    const githubToken = resolveScopedConnectorSecret(ctx.secretVault, "github", caller.userId);
    if (githubToken) {
      connectedConnectors.push("GitHub");
    }
    if (resolveScopedConnectorSecret(ctx.secretVault, "slack", caller.userId)) {
      connectedConnectors.push("Slack");
    }
    for (const s of ctx.getMcpServers(caller.userId)) {
      if (s.status === "connected") {
        connectedConnectors.push(s.name);
      }
    }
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

  if (method === "POST" && path === "/api/crews/plan/refine") {
    if (!requireRole(ctx, req, res, ["admin", "builder", "member"])) {
      return true;
    }
    const body = await readJson(req);
    const plan = body.plan as CrewPlan | undefined;
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (!plan || typeof plan.name !== "string" || typeof plan.goal !== "string") {
      sendJson(res, 400, { error: "invalid_plan" });
      return true;
    }
    if (!message) {
      sendJson(res, 400, { error: "message_required" });
      return true;
    }
    const orgModel = ctx.getOrgModel();
    const apiKey =
      orgModel.mode === "api_key"
        ? ctx.secretVault.getNamed(`llm:${orgModel.provider}`)
        : undefined;
    const slackChannels = Array.isArray(body.slackChannels)
      ? body.slackChannels.filter((c): c is string => typeof c === "string")
      : undefined;
    const refined = await refineCrewPlanWithModel(plan, message, orgModel, {
      members: ctx.getState().orgMembers,
      ...(slackChannels ? { slackChannels } : {}),
      ...(apiKey ? { apiKey } : {}),
      fetchImpl: ctx.fetchImpl,
      allowLiveCli: ctx.allowLiveCli,
    });
    sendJson(res, 200, refined);
    return true;
  }

  if (method === "POST" && path === "/api/crews") {
    const caller = requireRole(ctx, req, res, ["admin", "builder"]);
    if (!caller) {
      return true;
    }
    const body = await readJson(req);
    const rawCrew = body.crew as Crew | undefined;
    if (!rawCrew || typeof rawCrew.id !== "string" || typeof rawCrew.name !== "string") {
      sendJson(res, 400, { error: "invalid_crew" });
      return true;
    }
    const state = ctx.getState();
    const existingCrew = state.crews.find((c) => c.id === rawCrew.id);
    if (existingCrew && !canMutateCrew(existingCrew, caller, "steer")) {
      sendJson(res, 403, {
        error: "not_crew_owner",
        crewId: existingCrew.id,
        ...(existingCrew.ownerId ? { ownerId: existingCrew.ownerId } : {}),
      });
      return true;
    }
    const validPoolId = state.sandboxPools.some((p) => p.id === rawCrew.sandboxPoolId)
      ? rawCrew.sandboxPoolId
      : state.defaultSandboxPoolId;
    const ownerId =
      typeof rawCrew.ownerId === "string" && rawCrew.ownerId.trim()
        ? rawCrew.ownerId.trim()
        : undefined;
    const rawCollabIds = extractTrimmedStringArray(rawCrew.collaboratorIds);
    const collaboratorIds =
      rawCollabIds !== undefined ? normalizeCollaboratorIds(rawCollabIds, ownerId) : undefined;
    const rawChannels = extractTrimmedStringArray(rawCrew.channels);
    const channels = rawChannels !== undefined ? normalizeChannelList(rawChannels) : undefined;
    const hasOwnership = Boolean(ownerId || (collaboratorIds && collaboratorIds.length > 0));
    const derivedTeams = hasOwnership
      ? deriveCrewSharedTeams(
          state.orgMembers,
          ownerId,
          collaboratorIds,
          rawCrew.access?.sharedTeams,
        )
      : rawCrew.access.sharedTeams;
    const ownerMember = ownerId ? state.orgMembers.find((m) => m.id === ownerId) : undefined;
    const hasSlackChannel = (channels ?? []).some((c) => c.startsWith("#"));
    const nextSurfaces =
      hasSlackChannel && !rawCrew.access.surfaces.includes("Slack")
        ? ([...rawCrew.access.surfaces, "Slack"] as const)
        : rawCrew.access.surfaces;
    const baseCrew: Crew = {
      ...rawCrew,
      sandboxPoolId: validPoolId,
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(collaboratorIds !== undefined ? { collaboratorIds } : {}),
      ...(channels !== undefined ? { channels } : {}),
      access: {
        ...rawCrew.access,
        ...(ownerMember ? { owner: `${ownerMember.name} (${ownerMember.role})` } : {}),
        sharedTeams: derivedTeams.length > 0 ? derivedTeams : rawCrew.access.sharedTeams,
        ...(hasOwnership
          ? { activeUsers: Math.max(1, (ownerId ? 1 : 0) + (collaboratorIds?.length ?? 0)) }
          : {}),
        surfaces: nextSurfaces,
      },
    };
    const crewDir = join(ctx.dataDir, "crews", crewSlug(baseCrew.id));
    const topology = ensureCrewFleetTopology(crewDir, baseCrew);
    const crew = syncCrewFleetFromTopology(baseCrew, topology, ctx.getOrgModel());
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
      sourcePrincipal: `user/${caller.userId}`,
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
    if (!requireRole(ctx, req, res, ["admin", "builder", "member"])) {
      return true;
    }
    const crewId = decodeURIComponent(patchMatch[1]);
    const body = await readJson(req);
    const owned = requireCrewOwner(ctx, req, res, crewId, classifyCrewPatch(body));
    if (!owned) {
      return true;
    }
    const { caller, crew: existing } = owned;
    let state = ctx.getState();

    if (body.archived === true) {
      revokeCrewRuns(ctx, crewId);
      state = archiveCrew(state, crewId);
      ctx.setState(state);
      ctx.persist();
      await ctx.bus.publish({
        topic: "crew.settings.updated",
        sourcePrincipal: `user/${caller.userId}`,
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
    const sharedTeams = extractTrimmedStringArray(body.sharedTeams);
    const ownerId =
      typeof body.ownerId === "string" && body.ownerId.trim() ? body.ownerId.trim() : undefined;
    const collaboratorIds = extractTrimmedStringArray(body.collaboratorIds);
    const channels = extractTrimmedStringArray(body.channels);
    const personalToSharedPolicy =
      body.personalToSharedPolicy === "deny" ||
      body.personalToSharedPolicy === "redact-and-confirm" ||
      body.personalToSharedPolicy === "allow-classified"
        ? (body.personalToSharedPolicy as CrewAccessConfig["personalToSharedPolicy"])
        : undefined;
    const devEnvironment =
      body.devEnvironment !== undefined
        ? (sanitizeDevEnvironmentConfig(body.devEnvironment) ?? {})
        : undefined;

    state = updateCrewSettings(state, crewId, {
      ...(status !== undefined ? { status } : {}),
      ...(autonomy !== undefined ? { autonomy } : {}),
      ...(modelTier !== undefined ? { modelTier } : {}),
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
      ...(ownerId !== undefined ? { ownerId } : {}),
      ...(collaboratorIds !== undefined ? { collaboratorIds } : {}),
      ...(channels !== undefined ? { channels } : {}),
      ...(sharedTeams !== undefined ? { sharedTeams } : {}),
      ...(personalToSharedPolicy !== undefined ? { personalToSharedPolicy } : {}),
      ...(devEnvironment !== undefined ? { devEnvironment } : {}),
    });

    if (typeof body.sandboxPoolId === "string" && body.sandboxPoolId.trim()) {
      state = assignCrewToSandbox(state, crewId, body.sandboxPoolId.trim());
    }
    if (typeof body.rollbackProposalId === "string" && body.rollbackProposalId.trim()) {
      state = rollbackMaterializedHarnessPatch({
        state,
        proposalId: body.rollbackProposalId.trim(),
        dataDir: ctx.dataDir,
        orgModel: ctx.getOrgModel(),
      }).nextState;
    }

    const guardrails = extractStringArray(body.guardrails);
    const pausedGuardrails = extractStringArray(body.pausedGuardrails);
    const nudges = extractStringArray(body.nudges);
    const responsibilities = Array.isArray(body.responsibilities)
      ? (body.responsibilities as readonly Responsibility[])
      : undefined;
    if (
      guardrails !== undefined ||
      pausedGuardrails !== undefined ||
      nudges !== undefined ||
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
                ...(nudges !== undefined ? { nudges } : {}),
                ...(responsibilities !== undefined ? { responsibilities } : {}),
              }
            : c,
        ),
      };
    }

    if (status === "paused") {
      revokeCrewRuns(ctx, crewId);
    }

    const prevDailyCap = existing.dailyBudgetUsd ?? 0;
    const prevSpent = existing.spentTodayUsd ?? 0;
    const wasAtBudgetCap = prevDailyCap > 0 && prevSpent >= prevDailyCap;
    const budgetRaised =
      dailyBudgetUsd !== undefined &&
      (dailyBudgetUsd === 0 || dailyBudgetUsd > prevSpent) &&
      existing.dailyBudgetUsd !== dailyBudgetUsd;
    if (budgetRaised && wasAtBudgetCap) {
      state = {
        ...state,
        crews: state.crews.map((c) =>
          c.id === crewId && c.goal
            ? {
                ...c,
                goal: {
                  ...c.goal,
                  nextStep:
                    dailyBudgetUsd === 0
                      ? "Budget cap lifted — resuming work"
                      : `Daily budget raised to $${dailyBudgetUsd.toFixed(0)}/day — resuming work`,
                },
              }
            : c,
        ),
      };
    }

    ctx.setState(state);
    ctx.persist();
    const updatedCrew = state.crews.find((c) => c.id === crewId);
    const switchedToActive = status === "active" && crewStatus(existing) !== "active";
    const isBudgetIncrease =
      budgetRaised && (dailyBudgetUsd === 0 || dailyBudgetUsd > prevDailyCap);
    if ((budgetRaised || switchedToActive) && updatedCrew && crewStatus(updatedCrew) !== "paused") {
      ctx.daemon.wake(crewId, { force: isBudgetIncrease || switchedToActive });
    }
    await ctx.bus.publish({
      topic: "crew.settings.updated",
      sourcePrincipal: `user/${caller.userId}`,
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
    if (!requireCrewOwner(ctx, req, res, crewId, "steer")) {
      return true;
    }
    const session = await ctx.daemon.tickCrew(crewId, undefined, { force: true });
    if (!session) {
      const current = ctx.getState().crews.find((c) => c.id === crewId);
      const dailyCap = current?.dailyBudgetUsd ?? 25;
      const spentToday = current?.spentTodayUsd ?? 0;
      if (current && dailyCap > 0 && spentToday >= dailyCap) {
        sendJson(res, 409, {
          error: "daily_budget_cap_reached",
          dailyBudgetUsd: dailyCap,
          spentTodayUsd: spentToday,
          message: `Daily spend cap reached ($${spentToday.toFixed(2)} spent of $${dailyCap.toFixed(2)}/day cap). Raise the cap above $${spentToday.toFixed(2)} or set to $0 (unlimited) to resume.`,
        });
        return true;
      }
      sendJson(res, 404, { error: "crew_unavailable_or_paused" });
      return true;
    }
    sendJson(res, 200, { ok: true, session });
    return true;
  }

  const metaLoopMatch = /^\/api\/crews\/(.+)\/meta-loop$/.exec(path);
  if (method === "POST" && metaLoopMatch?.[1]) {
    const crewId = decodeURIComponent(metaLoopMatch[1]);
    if (!requireCrewOwner(ctx, req, res, crewId, "steer")) {
      return true;
    }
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
    if (!requireRole(ctx, req, res, ["admin", "builder", "member"])) {
      return true;
    }
    const crewId = decodeURIComponent(statusMatch[1]);
    const body = await readJson(req);
    const status = body.status as CrewStatus | undefined;
    if (status !== "active" && status !== "dry_run" && status !== "paused") {
      sendJson(res, 400, { error: "invalid_status" });
      return true;
    }
    const owned = requireCrewOwner(ctx, req, res, crewId, status === "paused" ? "pause" : "steer");
    if (!owned) {
      return true;
    }
    const { caller } = owned;
    ctx.setState(updateCrewSettings(ctx.getState(), crewId, { status }));
    ctx.persist();
    const revokedCount = status === "paused" ? revokeCrewRuns(ctx, crewId) : 0;
    await ctx.bus.publish({
      topic: "crew.status.changed",
      sourcePrincipal: `user/${caller.userId}`,
      targetScope: crewId,
      payload: { status, revokedRuns: revokedCount },
    });
    if (status !== "paused") {
      ctx.daemon.wake(crewId, { force: status === "active" });
    }
    sendJson(res, 200, { ok: true, status, revokedRuns: revokedCount });
    return true;
  }

  const clearNudgeMatch = /^\/api\/crews\/(.+)\/nudge\/clear$/.exec(path);
  if (method === "POST" && clearNudgeMatch?.[1]) {
    const crewId = decodeURIComponent(clearNudgeMatch[1]);
    const owned = requireCrewOwner(ctx, req, res, crewId, "steer");
    if (!owned) {
      return true;
    }
    const { caller } = owned;
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "empty_nudge" });
      return true;
    }
    ctx.setState(removeNudge(ctx.getState(), crewId, text));
    ctx.persist();
    await ctx.bus.publish({
      topic: "crew.steering.nudge_cleared",
      sourcePrincipal: `user/${caller.userId}`,
      targetScope: crewId,
      payload: { text },
    });
    sendJson(res, 200, { ok: true, text });
    return true;
  }

  const nudgeMatch = /^\/api\/crews\/(.+)\/nudge$/.exec(path);
  if (method === "POST" && nudgeMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const crewId = decodeURIComponent(nudgeMatch[1]);
    const crew = ctx.getState().crews.find((c) => c.id === crewId);
    if (!crew) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "empty_nudge" });
      return true;
    }
    if (!canMutateCrew(crew, caller, "steer")) {
      if (!crew.ownerId?.trim()) {
        requireCrewOwner(ctx, req, res, crewId, "steer");
        return true;
      }
      const inboxItem = await createOwnerSteeringSuggestion(ctx, crew, caller, text);
      sendJson(res, 202, {
        ok: true,
        suggested: true,
        text,
        inboxItemId: inboxItem.id,
        assignedTo: inboxItem.assignedTo,
      });
      return true;
    }
    const { liveApplied } = await applyLiveSteeringNudge(
      ctx,
      crewId,
      text,
      "Live steering nudge from Workbench",
      { actorUserId: caller.userId, actorName: caller.name },
    );
    sendJson(res, 200, { ok: true, text, liveApplied });
    return true;
  }

  const threadMsgMatch = /^\/api\/crews\/(.+)\/threads\/([^/]+)\/messages$/.exec(path);
  if (method === "POST" && threadMsgMatch?.[1] && threadMsgMatch[2]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const crewId = decodeURIComponent(threadMsgMatch[1]);
    const threadId = decodeURIComponent(threadMsgMatch[2]);
    const existingThread = ctx
      .getState()
      .threads.find((t) => t.id === threadId && t.crewId === crewId);
    if (existingThread?.scope === "personal" && existingThread.ownerId !== caller.userId) {
      sendJson(res, 404, { error: "thread_not_found" });
      return true;
    }
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "empty_message" });
      return true;
    }
    const steer = typeof body.steer === "boolean" ? body.steer : undefined;
    if (steer === true && !requireCrewOwner(ctx, req, res, crewId, "steer")) {
      return true;
    }
    const result = await sendThreadChatMessage(ctx, crewId, threadId, {
      text,
      caller,
      ...(steer !== undefined ? { steer } : {}),
    });
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  const threadsMatch = /^\/api\/crews\/(.+)\/threads$/.exec(path);
  if (method === "POST" && threadsMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const crewId = decodeURIComponent(threadsMatch[1]);
    const crew = ctx.getState().crews.find((c) => c.id === crewId);
    if (!crew) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    const body = await readJson(req);
    const title = typeof body.title === "string" ? body.title.trim() : undefined;
    const scope: ThreadScope = body.scope === "shared" ? "shared" : "personal";
    const ownerId = caller.userId;
    const thread = createPersistedThread(ctx, crewId, {
      ...(title ? { title } : {}),
      scope,
      ownerId,
    });
    await ctx.bus.publish({
      topic: "crew.thread.created",
      sourcePrincipal: `user/${thread.ownerId}`,
      targetScope: thread.scope === "personal" ? `personal/${thread.ownerId}` : crewId,
      payload: {
        threadId: thread.id,
        scope: thread.scope,
        ...(thread.scope === "personal" ? { ownerUserId: thread.ownerId } : {}),
        title: thread.title,
      },
    });
    sendJson(res, 201, { ok: true, thread });
    return true;
  }

  const chatMatch = /^\/api\/crews\/(.+)\/chat$/.exec(path);
  if (method === "POST" && chatMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const crewId = decodeURIComponent(chatMatch[1]);
    const state = ctx.getState();
    const crew = state.crews.find((c) => c.id === crewId);
    if (!crew) {
      sendJson(res, 404, { error: "crew_not_found" });
      return true;
    }
    const body = await readJson(req);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) {
      sendJson(res, 400, { error: "empty_message" });
      return true;
    }
    const ownerId = caller.userId;
    const scope: ThreadScope = body.scope === "shared" ? "shared" : "personal";
    const requestedThreadId =
      typeof body.threadId === "string" && body.threadId.trim() ? body.threadId.trim() : undefined;
    const existing = requestedThreadId
      ? state.threads.find(
          (t) =>
            t.id === requestedThreadId &&
            t.crewId === crewId &&
            (t.scope === "shared" || t.ownerId === ownerId),
        )
      : state.threads.find(
          (t) => t.crewId === crewId && (t.scope === "shared" || t.ownerId === ownerId),
        );
    const thread =
      existing ??
      createPersistedThread(ctx, crewId, {
        title: trimClean(text, 56),
        scope,
        ownerId,
      });
    const steer = typeof body.steer === "boolean" ? body.steer : undefined;
    if (steer === true && !requireCrewOwner(ctx, req, res, crewId, "steer")) {
      return true;
    }
    const result = await sendThreadChatMessage(ctx, crewId, thread.id, {
      text,
      caller,
      ...(steer !== undefined ? { steer } : {}),
    });
    if (!result.ok) {
      sendJson(res, result.status, { error: result.error });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  const watchdogMatch = /^\/api\/crews\/(.+)\/watchdog$/.exec(path);
  if (method === "POST" && watchdogMatch?.[1]) {
    const crewId = decodeURIComponent(watchdogMatch[1]);
    const owned = requireCrewOwner(ctx, req, res, crewId, "steer");
    if (!owned) {
      return true;
    }
    let state = ctx.getState();
    const { crew } = owned;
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
        state = rollbackMaterializedHarnessPatch({
          state,
          proposalId: latestPromoted.id,
          dataDir: ctx.dataDir,
          orgModel: ctx.getOrgModel(),
        }).nextState;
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
