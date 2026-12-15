import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promoteMetaPatch, resolveInboxItem } from "@horizon/core";
import type { WikiCaller, WikiVisibility } from "@horizon/wiki";
import { type ExecutedWriteOutcome, executeApprovedWrite } from "../crew-runner.js";
import { crewSlug, materializePromotedHarnessPatch } from "../daemon-helpers.js";
import {
  type InvitePayload,
  type RouteContext,
  readJson,
  requireRole,
  sendJson,
} from "./context.js";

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
    const userId = `usr_${randomBytes(6).toString("hex")}`;
    const cleanName = name || "Team Member";
    const sessionToken = ctx.sessionStore.issue({
      userId,
      name: cleanName,
      role: payload.role,
      teams: [payload.team],
    });
    const roleLabel =
      payload.role === "admin"
        ? "Org Admin"
        : payload.role === "builder"
          ? "Crew Builder"
          : "Team Member";
    const state = ctx.getState();
    ctx.setState({
      ...state,
      orgMembers: [
        ...state.orgMembers,
        {
          id: userId,
          name: cleanName,
          role: roleLabel,
          team: payload.team,
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
      ],
    });
    ctx.persist();
    sendJson(res, 200, {
      ok: true,
      sessionToken,
      session: {
        userId,
        name: cleanName,
        role: payload.role,
        team: payload.team,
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
    const resolutionNote =
      rawNote ||
      (decision === "approve"
        ? "Approved in Inbox"
        : decision === "reject"
          ? "Rejected in Inbox"
          : "");
    const crystallizeToMemory = Boolean(body.crystallizeToMemory);
    const addToEvalSuite = Boolean(body.addToEvalSuite);

    let state = ctx.getState();
    const item = state.inbox.find((i) => i.id === itemId);
    const crew = item ? state.crews.find((c) => c.id === item.crewId) : undefined;

    let executedWrite: ExecutedWriteOutcome | null = null;
    if (decision === "approve" && ctx.pendingWrites.has(itemId)) {
      try {
        executedWrite = await executeApprovedWrite({
          itemId,
          crew,
          dataDir: ctx.dataDir,
          pendingWrites: ctx.pendingWrites,
          store: ctx.store,
          secretVault: ctx.secretVault,
          mcpServers: ctx.getMcpServers(),
          fetchImpl: ctx.fetchImpl,
          nowMs: ctx.nowMs,
        });
      } catch (err) {
        sendJson(res, 422, {
          error: "write_failed",
          message: err instanceof Error ? err.message : String(err),
        });
        return true;
      }
    } else if (decision === "reject" && ctx.pendingWrites.has(itemId)) {
      ctx.pendingWrites.delete(itemId);
    }

    if (decision === "approve" && item?.category === "meta_proposal" && item.proposalId) {
      state = promoteMetaPatch(state, item.proposalId);
      const promotedProposal = state.metaProposals.find((p) => p.id === item.proposalId);
      if (promotedProposal) {
        const materialized = await materializePromotedHarnessPatch({
          state,
          proposal: promotedProposal,
          dataDir: ctx.dataDir,
          orgModel: ctx.getOrgModel(),
          allowSandboxExec: ctx.allowLiveCli,
        });
        state = materialized.nextState;
        if (materialized.artifact) {
          const slug = crewSlug(promotedProposal.crewId);
          ctx.wiki.writePage(`playbooks/meta-${slug}-${promotedProposal.id}`, {
            title: `Approved ${promotedProposal.candidateVersion ?? ""} (${item.crewName}) — ${promotedProposal.metaAgentName}`,
            visibility: "org-shared",
            ownerCrew: promotedProposal.crewId,
            body: `${promotedProposal.title}\n\n${promotedProposal.rationale}\n\nApproved via Human Inbox: ${resolutionNote}`,
            reason: "Approved meta-proposal in Human Inbox",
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

    state = resolveInboxItem(state, {
      itemId,
      resolutionNote,
      crystallizeToMemory,
      addToEvalSuite,
    });

    if (executedWrite && state.decisionLedger[0]) {
      const top = state.decisionLedger[0];
      const extLabel = formatExternalResult(executedWrite.result);
      state = {
        ...state,
        decisionLedger: [
          {
            ...top,
            rationale: `Approved ${executedWrite.tool} via Human Inbox`,
            outcome: `Executed ${executedWrite.tool}: ${extLabel}`,
          },
          ...state.decisionLedger.slice(1),
        ],
      };
    }

    ctx.setState(state);
    ctx.persist();

    if (crystallizeToMemory && resolutionNote) {
      ctx.wiki.writePage(`playbooks/inbox-${itemId}`, {
        title: `Rule from Inbox ${itemId}`,
        visibility: "org-shared",
        ownerCrew: item?.crewId ?? "org/inbox",
        body: resolutionNote,
        reason: `Crystallized from Inbox ${itemId}`,
      });
      ctx.wikiLibrarian.enqueueIngest({
        title: item?.title ?? `Inbox ruling ${itemId}`,
        source: `inbox:${itemId}`,
        ownerCrew: item?.crewName ?? "Human Inbox",
        namespaceHint: "decisions",
        content: `Decision: ${decision ?? "approved"}\nRule: ${resolutionNote}\nContext: ${item?.summary ?? ""}`,
      });
    }

    await ctx.bus.publish({
      topic: "inbox.item.resolved",
      sourcePrincipal: `user/${caller.userId}`,
      targetScope: itemId,
      payload: {
        crystallizeToMemory,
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
    sendJson(res, 200, {
      ok: true,
      ...(executedWrite ? { executedWrite } : {}),
    });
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

  if (method === "POST" && path === "/api/auth/invite") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const role =
      body.role === "admin" || body.role === "builder" || body.role === "member"
        ? body.role
        : "member";
    const team = typeof body.team === "string" && body.team.trim() ? body.team.trim() : "general";
    const ttlMs = typeof body.ttlMs === "number" && body.ttlMs > 0 ? body.ttlMs : 86_400_000;
    const payload: InvitePayload = {
      id: `inv_${randomBytes(8).toString("hex")}`,
      role,
      team,
      expMs: ctx.nowMs() + ttlMs,
    };
    const token = ctx.signInvite(payload);
    sendJson(res, 201, { token, joinPath: `/join/${token}`, expiresAtMs: payload.expMs });
    return true;
  }

  return false;
}
