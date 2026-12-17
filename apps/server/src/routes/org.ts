import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { type OrgMember, memberTeams, promoteMetaPatch, resolveInboxItem } from "@horizon/core";
import type { WikiCaller, WikiVisibility } from "@horizon/wiki";
import {
  attachFeedbackToMatchingBacklogItem,
  recordOutcomeEntry,
  recordWorkDelivery,
} from "../crew-backlog.js";
import { type ExecutedWriteOutcome, executeApprovedWrite } from "../crew-runner.js";
import {
  crewSlug,
  materializePromotedHarnessPatch,
  verifyProposalActivationPreconditions,
} from "../daemon-helpers.js";
import { ApprovalExecutionError } from "../runner-connectors.js";
import { type SessionRole, teamSlug } from "../sessions.js";
import { fetchSlackDirectory, updateSlackInboxMessage } from "../slack-bridge.js";
import {
  type InvitePayload,
  type RouteContext,
  readJson,
  requireRole,
  sendJson,
} from "./context.js";

function roleLabelFor(role: SessionRole): string {
  return role === "admin" ? "Org Admin" : role === "builder" ? "Crew Builder" : "Team Member";
}

function roleFromLabel(label: string): SessionRole {
  const lower = label.trim().toLowerCase();
  if (lower.includes("admin") || lower.includes("owner")) {
    return "admin";
  }
  if (lower.includes("builder")) {
    return "builder";
  }
  return "member";
}

function parseSessionRole(raw: unknown): SessionRole | null {
  if (raw === "admin" || raw === "builder" || raw === "member") {
    return raw;
  }
  return null;
}

function deduplicateTeams(rawTeams: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of rawTeams) {
    const clean = t.trim();
    const slug = teamSlug(clean);
    if (!clean || !slug || seen.has(slug)) {
      continue;
    }
    seen.add(slug);
    out.push(clean);
  }
  return out;
}

function ensureOrgTeams(ctx: RouteContext, incoming: readonly string[]): readonly string[] {
  const meta = ctx.getOrgMeta();
  const merged = deduplicateTeams([...meta.teams, ...incoming]);
  if (merged.length !== meta.teams.length) {
    ctx.setOrgMeta({ ...meta, teams: merged });
  }
  return merged;
}

function resolveWikiCaller(
  ctx: RouteContext,
  req: IncomingMessage,
  defaultTeams: readonly string[],
): WikiCaller {
  const caller = ctx.resolveCaller(req);
  if (caller) {
    return { userId: caller.userId, teamIds: [...caller.teams] };
  }
  if (ctx.requireAuth) {
    return { teamIds: [] };
  }
  const userId = req.headers["x-horizon-user"];
  const teamsHeader = req.headers["x-horizon-teams"];
  const teamIds =
    typeof teamsHeader === "string"
      ? teamsHeader
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [...defaultTeams];
  return {
    ...(typeof userId === "string" && userId ? { userId } : {}),
    teamIds,
  };
}

function formatExternalResult(result: unknown): string {
  if (result && typeof result === "object") {
    const rec = result as Record<string, unknown>;
    if (typeof rec.url === "string" && rec.url) {
      return rec.url;
    }
    if (typeof rec.ts === "string" && rec.ts) {
      return `Slack ts ${rec.ts}`;
    }
  }
  return JSON.stringify(result).slice(0, 140);
}

export interface ServerInboxResolveInput {
  readonly itemId: string;
  readonly decision?: "approve" | "reject";
  readonly resolutionNote?: string;
  readonly crystallizeToMemory?: boolean;
  readonly addToEvalSuite?: boolean;
  readonly expectedPayloadDigest?: string;
  readonly actorUserId: string;
  readonly actorName: string;
  readonly actorRole?: "admin" | "builder" | "member";
  readonly actorTeams?: readonly string[];
  readonly source?: "workbench" | "slack";
}

export type ServerInboxResolveResult =
  | {
      readonly ok: true;
      readonly executedWrite?: ExecutedWriteOutcome;
      readonly executedSummary?: string;
      readonly crewId?: string;
      readonly finalResolutionNote: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message?: string;
    };

export async function resolveInboxItemServerSide(
  ctx: RouteContext,
  input: ServerInboxResolveInput,
): Promise<ServerInboxResolveResult> {
  const decision = input.decision;
  const sourceLabel = input.source === "slack" ? "Slack" : "Inbox";
  const rawNote = input.resolutionNote?.trim() ?? "";
  const resolutionNote =
    rawNote ||
    (decision === "approve"
      ? `Approved in ${sourceLabel}`
      : decision === "reject"
        ? `Rejected in ${sourceLabel}`
        : "");
  const crystallizeToMemory = Boolean(input.crystallizeToMemory);
  const addToEvalSuite = Boolean(input.addToEvalSuite);

  let state = ctx.getState();
  const item = state.inbox.find((i) => i.id === input.itemId);
  const crew = item ? state.crews.find((c) => c.id === item.crewId) : undefined;

  let executedWrite: ExecutedWriteOutcome | null = null;
  const persistedApproval = ctx.store.getApprovalRequest(input.itemId);
  const hasApprovalRecord = Boolean(persistedApproval || ctx.pendingWrites.has(input.itemId));
  const requiresWriteExecution =
    decision === "approve" && (hasApprovalRecord || item?.category === "approval");

  if (requiresWriteExecution) {
    try {
      executedWrite = await executeApprovedWrite({
        itemId: input.itemId,
        crew,
        dataDir: ctx.dataDir,
        pendingWrites: ctx.pendingWrites,
        store: ctx.store,
        secretVault: ctx.secretVault,
        mcpServers: ctx.getMcpServers(),
        fetchImpl: ctx.fetchImpl,
        nowMs: ctx.nowMs,
        requirePersistedPayload: item?.category === "approval",
        ...(input.expectedPayloadDigest
          ? { expectedPayloadDigest: input.expectedPayloadDigest }
          : {}),
        ...(input.actorRole
          ? {
              caller: {
                userId: input.actorUserId,
                name: input.actorName,
                role: input.actorRole,
                ...(input.actorTeams ? { teams: input.actorTeams } : {}),
              },
            }
          : {}),
        ...(ctx.reconcileWrite ? { reconcileWrite: ctx.reconcileWrite } : {}),
      });
    } catch (err) {
      if (err instanceof ApprovalExecutionError) {
        return {
          ok: false,
          status: err.httpStatus,
          error: err.code,
          message: err.message,
        };
      }
      return {
        ok: false,
        status: 422,
        error: "write_failed",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  } else if (decision === "reject" && hasApprovalRecord) {
    ctx.store.updateApprovalStatus(input.itemId, {
      status: "rejected",
      resolvedAtMs: ctx.nowMs(),
      resolvedByActorId: input.actorUserId,
    });
    ctx.pendingWrites.delete(input.itemId);
  }

  if (decision === "approve" && item?.category === "meta_proposal" && item.proposalId) {
    if (input.actorRole && input.actorRole !== "admin" && input.actorRole !== "builder") {
      return {
        ok: false,
        status: 403,
        error: "forbidden",
        message: "Only org admins and builders can approve and activate harness proposals.",
      };
    }
    const candidateProposal = state.metaProposals.find((p) => p.id === item.proposalId);
    if (candidateProposal) {
      const check = verifyProposalActivationPreconditions({
        proposal: candidateProposal,
        crew,
        dataDir: ctx.dataDir,
        requireHumanForElevated: false,
      });
      if (!check.ok) {
        return {
          ok: false,
          status: 409,
          error: check.code,
          message: check.reason,
        };
      }
    }
    state = promoteMetaPatch(state, item.proposalId, ctx.nowMs());
    const promotedProposal = state.metaProposals.find((p) => p.id === item.proposalId);
    if (promotedProposal) {
      const materialized = await materializePromotedHarnessPatch({
        state,
        proposal: promotedProposal,
        dataDir: ctx.dataDir,
        orgModel: ctx.getOrgModel(),
        allowSandboxExec: ctx.allowLiveCli,
        store: ctx.store,
        nowMs: ctx.nowMs(),
      });
      state = materialized.nextState;
      if (materialized.artifact) {
        const slug = crewSlug(promotedProposal.crewId);
        ctx.wiki.writePage(`playbooks/meta-${slug}-${promotedProposal.id}`, {
          title: `Approved ${promotedProposal.candidateVersion ?? ""} (${item.crewName}) — ${promotedProposal.metaAgentName}`,
          visibility: "org-shared",
          ownerCrew: promotedProposal.crewId,
          body: `${promotedProposal.title}\n\n${promotedProposal.rationale}\n\nApproved via ${sourceLabel}: ${resolutionNote}`,
          reason: `Approved meta-proposal in ${sourceLabel}`,
        });
      }
    }
  } else if (decision === "reject" && item?.category === "meta_proposal" && item.proposalId) {
    state = {
      ...state,
      metaProposals: state.metaProposals.map((p) =>
        p.id === item.proposalId && p.status !== "promoted"
          ? { ...p, status: "dismissed" as const }
          : p,
      ),
    };
  }

  const executedSummary = executedWrite ? formatExternalResult(executedWrite.result) : undefined;
  const finalResolutionNote =
    executedSummary && !resolutionNote.includes(executedSummary)
      ? `${resolutionNote} — ${executedSummary}`
      : resolutionNote;

  state = resolveInboxItem(state, {
    itemId: input.itemId,
    resolutionNote: finalResolutionNote,
    crystallizeToMemory,
    addToEvalSuite,
  });

  if (executedWrite && state.decisionLedger[0]) {
    const top = state.decisionLedger[0];
    const extLabel = executedSummary ?? formatExternalResult(executedWrite.result);
    state = {
      ...state,
      decisionLedger: [
        {
          ...top,
          rationale: `Approved ${executedWrite.tool} via ${sourceLabel}`,
          outcome: `Executed ${executedWrite.tool}: ${extLabel}`,
        },
        ...state.decisionLedger.slice(1),
      ],
    };
  }

  ctx.setState(state);
  ctx.persist();

  if (item) {
    const crewDir = join(ctx.dataDir, "crews", crewSlug(item.crewId));
    const targetCrew = state.crews.find((c) => c.id === item.crewId);
    const sourceSession = item.sourceSessionId
      ? ctx.daemon.listSessions(item.crewId).find((s) => s.sessionId === item.sourceSessionId)
      : undefined;
    const outcomeKind =
      decision === "reject"
        ? "inbox_rejected"
        : rawNote.length > 0
          ? "inbox_edited"
          : "inbox_approved";
    recordOutcomeEntry(crewDir, {
      atMs: ctx.nowMs(),
      kind: outcomeKind,
      summary: `[${item.category}] ${item.title}: ${finalResolutionNote}`,
      actor: input.actorName,
      refId: item.id,
      ...(sourceSession?.configVersion || targetCrew?.harnessVersion
        ? { harnessVersion: sourceSession?.configVersion ?? targetCrew?.harnessVersion }
        : {}),
      ...(sourceSession?.activeAgentId ? { agentId: sourceSession.activeAgentId } : {}),
      ...(item.contextEntity ? { entityKey: item.contextEntity } : {}),
    });
    attachFeedbackToMatchingBacklogItem(
      crewDir,
      `${item.title} ${item.contextEntity} ${item.summary}`,
      `[${outcomeKind}] ${finalResolutionNote}`,
      ctx.nowMs(),
    );
    // Attach host-attested delivery receipt onto the bound WorkItem after confirmed execution.
    if (executedWrite?.hostAttested && executedWrite.workItemId) {
      const resultRec =
        executedWrite.result &&
        typeof executedWrite.result === "object" &&
        !Array.isArray(executedWrite.result)
          ? (executedWrite.result as Record<string, unknown>)
          : undefined;
      const receiptUrl = typeof resultRec?.url === "string" ? resultRec.url : undefined;
      recordWorkDelivery(
        crewDir,
        {
          id: executedWrite.workItemId,
          kind: executedWrite.tool,
          target: item.contextEntity,
          summary: executedSummary ?? `Executed ${executedWrite.tool}`,
          ...(receiptUrl ? { url: receiptUrl } : {}),
          provenance: "recorded",
          confirmedBy: "host_outbox",
          hostAttested: true,
          ...(executedWrite.idempotencyKey ? { outboxKey: executedWrite.idempotencyKey } : {}),
          markDelivered: true,
          policy: { requireHostAttestation: true, requireIndependentVerification: false },
        },
        ctx.nowMs(),
      );
    }
  }

  if (crystallizeToMemory && resolutionNote) {
    ctx.wiki.writePage(`playbooks/inbox-${input.itemId}`, {
      title: `Rule from Inbox ${input.itemId}`,
      visibility: "org-shared",
      ownerCrew: item?.crewId ?? "org/inbox",
      body: resolutionNote,
      reason: `Crystallized from Inbox ${input.itemId}`,
    });
    ctx.wikiLibrarian.enqueueIngest({
      title: item?.title ?? `Inbox ruling ${input.itemId}`,
      source: `inbox:${input.itemId}`,
      ownerCrew: item?.crewName ?? "Human Inbox",
      namespaceHint: "decisions",
      content: `Decision: ${decision ?? "approved"}\nRule: ${resolutionNote}\nContext: ${item?.summary ?? ""}`,
    });
  }

  const slackToken = ctx.secretVault.getNamed("slack");
  if (slackToken && item?.slackChannelId && item.slackMessageTs) {
    await updateSlackInboxMessage({
      botToken: slackToken,
      channelId: item.slackChannelId,
      messageTs: item.slackMessageTs,
      item,
      resolvedBy: input.actorName,
      decision: decision ?? "approve",
      ...(finalResolutionNote ? { outcomeText: finalResolutionNote } : {}),
      fetchImpl: ctx.fetchImpl,
    }).catch(() => false);
  }

  await ctx.bus.publish({
    topic: "inbox.item.resolved",
    sourcePrincipal: `user/${input.actorUserId}`,
    targetScope: input.itemId,
    payload: {
      crystallizeToMemory,
      source: input.source ?? "workbench",
      ...(decision ? { decision } : {}),
      ...(executedWrite
        ? {
            executedWrite: {
              tool: executedWrite.tool,
              result: executedWrite.result,
              alreadyExecuted: executedWrite.alreadyExecuted,
            },
          }
        : {}),
    },
  });
  if (item) {
    ctx.daemon.wake(item.crewId);
  }

  return {
    ok: true,
    ...(executedWrite ? { executedWrite } : {}),
    ...(executedSummary ? { executedSummary } : {}),
    ...(item ? { crewId: item.crewId } : {}),
    finalResolutionNote,
  };
}

export async function handlePublicOrgRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  url: URL,
): Promise<boolean> {
  if (method === "GET" && path === "/api/wiki/search") {
    const q = url.searchParams.get("q") ?? "";
    const hits = ctx.wiki.search(q, resolveWikiCaller(ctx, req, []));
    sendJson(res, 200, { hits });
    return true;
  }

  if (method === "GET" && path === "/api/wiki/pages") {
    const caller = resolveWikiCaller(ctx, req, ctx.getOrgMeta().teams);
    const pages = ctx.wiki.listPages(caller);
    const lint = ctx.wiki.lint(caller);
    const log = ctx.wiki.readLog(30);
    const schema = ctx.wiki.readSchema();
    sendJson(res, 200, { pages, lint, log, schema });
    return true;
  }

  if (method === "GET" && path === "/api/wiki/page") {
    const reqPath = url.searchParams.get("path") ?? "";
    if (!reqPath) {
      sendJson(res, 400, { error: "path_required" });
      return true;
    }
    try {
      const page = ctx.wiki.readPage(reqPath, resolveWikiCaller(ctx, req, ctx.getOrgMeta().teams));
      if (!page) {
        sendJson(res, 404, { error: "not_found" });
        return true;
      }
      sendJson(res, 200, { page });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "invalid_path" });
    }
    return true;
  }

  if (method === "GET" && path === "/api/org/teams") {
    sendJson(res, 200, { teams: ctx.getOrgMeta().teams });
    return true;
  }

  if (method === "GET" && path === "/api/connectors/slack/directory") {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    let botToken = ctx.secretVault.getNamed("slack");
    if (!botToken) {
      for (const team of caller.teams) {
        const slug = teamSlug(team);
        const teamToken = slug ? ctx.secretVault.getNamed(`team:${slug}:slack`) : undefined;
        if (teamToken) {
          botToken = teamToken;
          break;
        }
      }
    }
    if (!botToken) {
      botToken = ctx.secretVault.getNamed(`personal:${caller.userId}:slack`);
    }
    if (!botToken) {
      sendJson(res, 200, { connected: false, members: [], channels: [], warnings: [] });
      return true;
    }
    const directory = await fetchSlackDirectory(botToken, ctx.fetchImpl);
    sendJson(res, 200, {
      connected: true,
      members: directory.members,
      channels: directory.channels,
      warnings: directory.warnings,
    });
    return true;
  }

  if (method === "POST" && path === "/api/auth/join") {
    const body = await readJson(req);
    const token = typeof body.token === "string" ? body.token : "";
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const payload = ctx.verifyInvite(token);
    if (!payload) {
      sendJson(res, 401, { error: "invalid_invite" });
      return true;
    }
    if (ctx.nowMs() >= payload.expMs) {
      sendJson(res, 410, { error: "invite_expired" });
      return true;
    }
    if (ctx.usedInvites.has(payload.id)) {
      sendJson(res, 410, { error: "invite_used" });
      return true;
    }
    ctx.usedInvites.add(payload.id);

    const state = ctx.getState();
    const existing = payload.memberId
      ? state.orgMembers.find((m) => m.id === payload.memberId)
      : undefined;
    const userId = existing?.id ?? `usr_${randomBytes(6).toString("hex")}`;
    const cleanName = name || existing?.name || payload.name || "Team Member";
    const finalTeams = deduplicateTeams([payload.team, ...(existing ? memberTeams(existing) : [])]);
    const primaryTeam = finalTeams[0] ?? payload.team ?? "general";
    ensureOrgTeams(ctx, finalTeams);

    const roleLabel = roleLabelFor(payload.role);
    const nextMember: OrgMember = existing
      ? {
          ...existing,
          name: cleanName,
          role: roleLabel,
          team: primaryTeam,
          ...(finalTeams.length > 1 ? { teams: finalTeams } : { teams: finalTeams }),
        }
      : {
          id: userId,
          name: cleanName,
          role: roleLabel,
          team: primaryTeam,
          teams: finalTeams,
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        };

    const nextMembers = existing
      ? state.orgMembers.map((m) => (m.id === userId ? nextMember : m))
      : [...state.orgMembers, nextMember];

    ctx.setState({
      ...state,
      orgMembers: nextMembers,
    });
    const sessionToken = ctx.sessionStore.issue({
      userId,
      name: cleanName,
      role: payload.role,
      teams: finalTeams,
    });
    ctx.persist();
    sendJson(res, 200, {
      ok: true,
      sessionToken,
      session: {
        userId,
        name: cleanName,
        role: payload.role,
        team: primaryTeam,
        teams: finalTeams,
      },
    });
    return true;
  }

  return false;
}

export async function handleMutatingOrgRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  const inboxMatch = /^\/api\/inbox\/([^/]+)\/resolve$/.exec(path);
  if (method === "POST" && inboxMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) {
      return true;
    }
    const itemId = decodeURIComponent(inboxMatch[1]);
    const body = await readJson(req);
    const decision =
      body.decision === "approve" || body.decision === "reject" ? body.decision : undefined;
    const rawNote = typeof body.resolutionNote === "string" ? body.resolutionNote.trim() : "";
    const expectedPayloadDigest =
      typeof body.expectedPayloadDigest === "string" && body.expectedPayloadDigest.trim()
        ? body.expectedPayloadDigest.trim()
        : undefined;
    const resolved = await resolveInboxItemServerSide(ctx, {
      itemId,
      ...(decision ? { decision } : {}),
      ...(rawNote ? { resolutionNote: rawNote } : {}),
      ...(expectedPayloadDigest ? { expectedPayloadDigest } : {}),
      crystallizeToMemory: Boolean(body.crystallizeToMemory),
      addToEvalSuite: Boolean(body.addToEvalSuite),
      actorUserId: caller.userId,
      actorName: caller.name,
      actorRole: caller.role,
      actorTeams: caller.teams,
      source: "workbench",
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
      ...(resolved.executedWrite ? { executedWrite: resolved.executedWrite } : {}),
      ...(resolved.executedSummary ? { executedSummary: resolved.executedSummary } : {}),
    });
    return true;
  }

  const revokeMatch = /^\/api\/inbox\/([^/]+)\/revoke$/.exec(path);
  if (method === "POST" && revokeMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin", "builder"]);
    if (!caller) {
      return true;
    }
    const itemId = decodeURIComponent(revokeMatch[1]);
    const existing = ctx.store.getApprovalRequest(itemId);
    if (!existing) {
      sendJson(res, 404, { error: "approval_not_found" });
      return true;
    }
    if (existing.status === "executed") {
      sendJson(res, 409, { error: "approval_already_executed" });
      return true;
    }
    ctx.store.updateApprovalStatus(itemId, {
      status: "revoked",
      resolvedAtMs: ctx.nowMs(),
      resolvedByActorId: caller.userId,
    });
    ctx.pendingWrites.delete(itemId);
    sendJson(res, 200, { ok: true, itemId, status: "revoked" });
    return true;
  }

  if (method === "PUT" && path === "/api/wiki/page") {
    const body = await readJson(req);
    const rawVis = typeof body.visibility === "string" ? body.visibility.trim() : "org-shared";
    const isPersonal = rawVis === "personal" || rawVis.startsWith("personal:");
    const isTeam = rawVis === "team-shared" || rawVis.startsWith("team:");
    const caller = isPersonal
      ? requireRole(ctx, req, res, ["admin", "builder", "member"])
      : requireRole(ctx, req, res, ["admin", "builder"]);
    if (!caller) {
      return true;
    }
    const reqPath = typeof body.path === "string" ? body.path.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const content = typeof body.body === "string" ? body.body.trim() : "";
    if (!reqPath || !title || !content) {
      sendJson(res, 400, { error: "path_title_body_required" });
      return true;
    }
    let visibility: WikiVisibility = "org-shared";
    if (isPersonal) {
      visibility = `personal:${caller.userId}`;
    } else if (isTeam) {
      const explicitTeam = rawVis.startsWith("team:") ? rawVis.slice("team:".length).trim() : "";
      const bodyTeams = Array.isArray(body.teamIds)
        ? body.teamIds.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [];
      const teamName =
        explicitTeam ||
        (typeof body.team === "string" && body.team.trim() ? body.team.trim() : "") ||
        bodyTeams[0]?.trim() ||
        caller.teams[0] ||
        "general";
      visibility = `team:${teamName}`;
    }
    try {
      const page = ctx.wiki.writePage(reqPath, {
        title,
        visibility,
        ownerCrew: caller.name,
        body: content,
        ...(typeof body.summary === "string" && body.summary.trim()
          ? { summary: body.summary.trim() }
          : {}),
        ...(Array.isArray(body.tags)
          ? { tags: body.tags.filter((t): t is string => typeof t === "string") }
          : {}),
        op: "write",
        reason: "Edited in Workbench Knowledge view",
      });
      await ctx.bus.publish({
        topic: "wiki.page.updated",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: isPersonal ? `personal/${caller.userId}` : "org",
        payload: {
          path: page.path,
          title: page.title,
          op: "write",
          ...(isPersonal ? { scope: "personal", ownerUserId: caller.userId } : {}),
        },
      });
      sendJson(res, 200, { ok: true, page });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "invalid_wiki_write" });
    }
    return true;
  }

  if (method === "POST" && path === "/api/wiki/bootstrap") {
    if (!requireRole(ctx, req, res, ["admin", "builder"])) {
      return true;
    }
    const result = await ctx.wikiLibrarian.bootstrap();
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "POST" && path === "/api/wiki/ingest") {
    const caller = requireRole(ctx, req, res, ["admin", "builder"]);
    if (!caller) {
      return true;
    }
    const body = await readJson(req);
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!title || !content) {
      sendJson(res, 400, { error: "title_and_content_required" });
      return true;
    }
    const result = await ctx.wikiLibrarian.ingest({
      title,
      source: typeof body.source === "string" && body.source.trim() ? body.source.trim() : "manual",
      ownerCrew: caller.name,
      content,
      ...(typeof body.namespaceHint === "string" && body.namespaceHint.trim()
        ? { namespaceHint: body.namespaceHint.trim() }
        : {}),
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "POST" && path === "/api/wiki/lint") {
    if (!requireRole(ctx, req, res, ["admin", "builder"])) {
      return true;
    }
    const result = await ctx.wikiLibrarian.lint();
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  if (method === "POST" && path === "/api/org/teams") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const rawName =
      typeof body.name === "string"
        ? body.name.trim()
        : typeof body.team === "string"
          ? body.team.trim()
          : "";
    if (!rawName || !teamSlug(rawName)) {
      sendJson(res, 400, { error: "team_name_required" });
      return true;
    }
    const teams = ensureOrgTeams(ctx, [rawName]);
    ctx.persist();
    sendJson(res, 201, { ok: true, teams });
    return true;
  }

  if (method === "POST" && path === "/api/org/members/import-slack") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const rawMembers = Array.isArray(body.members) ? body.members : [];
    if (rawMembers.length === 0) {
      sendJson(res, 400, { error: "members_required" });
      return true;
    }

    const state = ctx.getState();
    let nextMembers = [...state.orgMembers];
    const incomingTeams: string[] = [];
    const imported: OrgMember[] = [];

    for (const raw of rawMembers) {
      if (!raw || typeof raw !== "object") {
        continue;
      }
      const rec = raw as Record<string, unknown>;
      const slackUserId = typeof rec.slackUserId === "string" ? rec.slackUserId.trim() : "";
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!slackUserId || !name) {
        continue;
      }
      const email =
        typeof rec.email === "string" && rec.email.trim() ? rec.email.trim() : undefined;
      const role = parseSessionRole(rec.role) ?? "member";
      const rawTeam =
        typeof rec.team === "string" && rec.team.trim()
          ? rec.team.trim()
          : (ctx.getOrgMeta().teams[0] ?? "general");
      incomingTeams.push(rawTeam);

      const matchIdx = nextMembers.findIndex(
        (m) =>
          (m.slackUserId && m.slackUserId === slackUserId) ||
          (email && m.email && m.email.toLowerCase() === email.toLowerCase()) ||
          m.name.trim().toLowerCase() === name.toLowerCase(),
      );

      if (matchIdx >= 0) {
        const existing = nextMembers[matchIdx];
        if (existing) {
          const mergedTeams = deduplicateTeams([rawTeam, ...memberTeams(existing)]);
          const updated: OrgMember = {
            ...existing,
            name,
            role: roleLabelFor(role),
            team: mergedTeams[0] ?? rawTeam,
            teams: mergedTeams,
            slackUserId,
            ...(email ? { email } : existing.email ? { email: existing.email } : {}),
          };
          nextMembers = nextMembers.map((m, idx) => (idx === matchIdx ? updated : m));
          imported.push(updated);
        }
      } else {
        const created: OrgMember = {
          id: `usr_${randomBytes(6).toString("hex")}`,
          name,
          role: roleLabelFor(role),
          team: rawTeam,
          teams: [rawTeam],
          slackUserId,
          ...(email ? { email } : {}),
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        };
        nextMembers.push(created);
        imported.push(created);
      }
    }

    const orgTeams = ensureOrgTeams(ctx, incomingTeams);
    ctx.setState({ ...state, orgMembers: nextMembers });
    ctx.persist();
    sendJson(res, 200, {
      ok: true,
      imported,
      members: nextMembers,
      teams: orgTeams,
    });
    return true;
  }

  if (method === "POST" && path === "/api/org/members") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) {
      sendJson(res, 400, { error: "name_required" });
      return true;
    }
    const role = parseSessionRole(body.role) ?? "member";
    const rawPrimary =
      typeof body.team === "string" && body.team.trim()
        ? body.team.trim()
        : (ctx.getOrgMeta().teams[0] ?? "general");
    const extraTeams = Array.isArray(body.teams)
      ? body.teams.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const allTeams = deduplicateTeams([rawPrimary, ...extraTeams]);
    const primaryTeam = allTeams[0] ?? "general";
    const orgTeams = ensureOrgTeams(ctx, allTeams);

    const memberId = `usr_${randomBytes(6).toString("hex")}`;
    const member: OrgMember = {
      id: memberId,
      name,
      role: roleLabelFor(role),
      team: primaryTeam,
      teams: allTeams,
      personalConnectors: [],
      subSessionPolicy: "Private sub-session",
    };
    const state = ctx.getState();
    ctx.setState({ ...state, orgMembers: [...state.orgMembers, member] });

    const ttlMs = typeof body.ttlMs === "number" && body.ttlMs > 0 ? body.ttlMs : 86_400_000;
    const payload: InvitePayload = {
      id: `inv_${randomBytes(8).toString("hex")}`,
      role,
      team: primaryTeam,
      memberId,
      name,
      expMs: ctx.nowMs() + ttlMs,
    };
    const token = ctx.signInvite(payload);
    ctx.persist();
    sendJson(res, 201, {
      ok: true,
      member,
      teams: orgTeams,
      invite: { token, joinPath: `/join/${token}`, expiresAtMs: payload.expMs },
    });
    return true;
  }

  const memberMatch = /^\/api\/org\/members\/([^/]+)$/.exec(path);
  if (method === "PATCH" && memberMatch?.[1]) {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const memberId = decodeURIComponent(memberMatch[1]);
    const state = ctx.getState();
    const existing = state.orgMembers.find((m) => m.id === memberId);
    if (!existing) {
      sendJson(res, 404, { error: "member_not_found" });
      return true;
    }
    const body = await readJson(req);
    const nextRole =
      body.role !== undefined ? parseSessionRole(body.role) : roleFromLabel(existing.role);
    if (!nextRole) {
      sendJson(res, 400, { error: "invalid_role" });
      return true;
    }
    const currentRole = roleFromLabel(existing.role);
    if (currentRole === "admin" && nextRole !== "admin") {
      const otherAdmins = state.orgMembers.filter(
        (m) => m.id !== memberId && roleFromLabel(m.role) === "admin",
      );
      if (otherAdmins.length === 0) {
        sendJson(res, 400, { error: "cannot_demote_last_admin" });
        return true;
      }
    }

    const existingTeams = memberTeams(existing);
    let nextTeams: string[];
    if (Array.isArray(body.teams)) {
      const fromArray = body.teams.filter(
        (t): t is string => typeof t === "string" && t.trim().length > 0,
      );
      const explicitPrimary =
        typeof body.team === "string" && body.team.trim() ? [body.team.trim()] : [];
      nextTeams = deduplicateTeams([...explicitPrimary, ...fromArray]);
    } else if (typeof body.team === "string" && body.team.trim()) {
      const newPrimary = body.team.trim();
      const rest = existingTeams.filter(
        (t) => teamSlug(t) !== teamSlug(existing.team) && teamSlug(t) !== teamSlug(newPrimary),
      );
      nextTeams = deduplicateTeams([newPrimary, ...rest]);
    } else {
      nextTeams = [...existingTeams];
    }
    if (nextTeams.length === 0) {
      nextTeams = [ctx.getOrgMeta().teams[0] ?? "general"];
    }
    const primaryTeam = nextTeams[0] ?? existing.team;
    const orgTeams = ensureOrgTeams(ctx, nextTeams);
    const nextName =
      typeof body.name === "string" && body.name.trim() ? body.name.trim() : existing.name;

    const updatedMember: OrgMember = {
      ...existing,
      name: nextName,
      role: roleLabelFor(nextRole),
      team: primaryTeam,
      teams: nextTeams,
    };

    ctx.setState({
      ...state,
      orgMembers: state.orgMembers.map((m) => (m.id === memberId ? updatedMember : m)),
    });
    ctx.sessionStore.updateUser(memberId, {
      role: nextRole,
      teams: nextTeams,
      name: nextName,
    });
    ctx.persist();
    sendJson(res, 200, { ok: true, member: updatedMember, teams: orgTeams });
    return true;
  }

  if (method === "DELETE" && memberMatch?.[1]) {
    const caller = requireRole(ctx, req, res, ["admin"]);
    if (!caller) {
      return true;
    }
    const memberId = decodeURIComponent(memberMatch[1]);
    if (memberId === caller.userId) {
      sendJson(res, 400, { error: "cannot_delete_self" });
      return true;
    }
    const state = ctx.getState();
    const existing = state.orgMembers.find((m) => m.id === memberId);
    if (!existing) {
      sendJson(res, 404, { error: "member_not_found" });
      return true;
    }
    if (roleFromLabel(existing.role) === "admin") {
      const otherAdmins = state.orgMembers.filter(
        (m) => m.id !== memberId && roleFromLabel(m.role) === "admin",
      );
      if (otherAdmins.length === 0) {
        sendJson(res, 400, { error: "cannot_delete_last_admin" });
        return true;
      }
    }
    ctx.setState({
      ...state,
      orgMembers: state.orgMembers.filter((m) => m.id !== memberId),
    });
    ctx.sessionStore.revokeUser(memberId);
    ctx.persist();
    sendJson(res, 200, { ok: true, removedId: memberId });
    return true;
  }

  if (method === "POST" && path === "/api/auth/invite") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const role = parseSessionRole(body.role) ?? "member";
    const team = typeof body.team === "string" && body.team.trim() ? body.team.trim() : "general";
    ensureOrgTeams(ctx, [team]);
    const ttlMs = typeof body.ttlMs === "number" && body.ttlMs > 0 ? body.ttlMs : 86_400_000;
    const payload: InvitePayload = {
      id: `inv_${randomBytes(8).toString("hex")}`,
      role,
      team,
      expMs: ctx.nowMs() + ttlMs,
    };
    const token = ctx.signInvite(payload);
    ctx.persist();
    sendJson(res, 201, { token, joinPath: `/join/${token}`, expiresAtMs: payload.expMs });
    return true;
  }

  return false;
}
