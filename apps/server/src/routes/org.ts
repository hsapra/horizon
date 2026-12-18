import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type OrgMember, memberTeams, resolveTeamNames, teamSlug } from "@horizon/core";
import type { WikiCaller, WikiVisibility } from "@horizon/wiki";
import { type SessionRole, roleFromLabel } from "../sessions.js";
import {
  fetchSlackDirectory,
  fetchSlackUserGroups,
  syncSlackUserGroupsToOrg,
} from "../slack-bridge.js";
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

function parseSessionRole(raw: unknown): SessionRole | null {
  if (raw === "admin" || raw === "builder" || raw === "member") {
    return raw;
  }
  return null;
}

function existingOrgTeams(ctx: RouteContext): readonly string[] {
  return [...ctx.getOrgMeta().teams, ...ctx.getState().orgMembers.flatMap(memberTeams)];
}

function commitOrgTeams(ctx: RouteContext, nextTeams: readonly string[]): readonly string[] {
  const meta = ctx.getOrgMeta();
  if (nextTeams.length !== meta.teams.length || nextTeams.some((t, i) => t !== meta.teams[i])) {
    ctx.setOrgMeta({ ...meta, teams: [...nextTeams] });
  }
  return nextTeams;
}

function ensureOrgTeams(ctx: RouteContext, incoming: readonly string[]): readonly string[] {
  const resolved = resolveTeamNames(incoming, existingOrgTeams(ctx));
  return resolved.ok ? commitOrgTeams(ctx, resolved.orgTeams) : ctx.getOrgMeta().teams;
}

function resolveWikiCaller(ctx: RouteContext, req: IncomingMessage): WikiCaller {
  const caller = ctx.resolveCaller(req);
  if (caller) {
    return {
      userId: caller.userId,
      teamIds: [...caller.teams],
      ...(caller.role === "admin" ? { isAdmin: true } : {}),
    };
  }
  return { teamIds: [] };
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
    const hits = ctx.wiki.search(q, resolveWikiCaller(ctx, req));
    sendJson(res, 200, { hits });
    return true;
  }

  if (method === "GET" && path === "/api/wiki/pages") {
    const caller = resolveWikiCaller(ctx, req);
    const pages = ctx.wiki.listPages(caller);
    const lint = ctx.wiki.lint(caller);
    const schema = ctx.wiki.readSchema();
    sendJson(res, 200, { pages, lint, schema });
    return true;
  }

  if (method === "GET" && path === "/api/wiki/page") {
    const reqPath = url.searchParams.get("path") ?? "";
    if (!reqPath) {
      sendJson(res, 400, { error: "path_required" });
      return true;
    }
    try {
      const page = ctx.wiki.readPage(reqPath, resolveWikiCaller(ctx, req));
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
    const meta = ctx.getOrgMeta();
    sendJson(res, 200, { teams: meta.teams, slackTeams: meta.slackTeams ?? [] });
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
      sendJson(res, 200, {
        connected: false,
        members: [],
        channels: [],
        userGroups: [],
        warnings: [],
      });
      return true;
    }
    const directory = await fetchSlackDirectory(botToken, ctx.fetchImpl);
    sendJson(res, 200, {
      connected: true,
      members: directory.members,
      channels: directory.channels,
      userGroups: directory.userGroups,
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
    if (
      payload.memberId &&
      (!existing || roleFromLabel(existing.role) !== payload.role || existing.team !== payload.team)
    ) {
      sendJson(res, 410, { error: "invite_revoked" });
      return true;
    }
    const userId = existing?.id ?? `usr_${randomBytes(6).toString("hex")}`;
    const cleanName = name || existing?.name || payload.name || "Team Member";
    const finalTeams = existing ? memberTeams(existing) : [payload.team];
    const primaryTeam = payload.team;
    ensureOrgTeams(ctx, finalTeams);

    const nextMember: OrgMember = existing
      ? { ...existing, name: cleanName }
      : {
          id: userId,
          name: cleanName,
          role: roleLabelFor(payload.role),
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
      if (caller.role !== "admin" && !caller.teams.includes(teamName)) {
        sendJson(res, 403, { error: "team_membership_required" });
        return true;
      }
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
        targetScope: isPersonal
          ? `personal/${caller.userId}`
          : visibility.startsWith("team:")
            ? `team/${teamSlug(visibility.slice(5))}`
            : "org",
        payload: {
          path: page.path,
          title: page.title,
          op: "write",
          ...(isPersonal ? { scope: "personal", ownerUserId: caller.userId } : {}),
        },
      });
      // Only expose backlinks visible to the caller, as on GET.
      const visible = ctx.wiki.readPage(page.path, resolveWikiCaller(ctx, req));
      sendJson(res, 200, { ok: true, page: visible ?? { ...page, backlinks: [] } });
    } catch (err) {
      sendJson(res, 400, { error: err instanceof Error ? err.message : "invalid_wiki_write" });
    }
    return true;
  }

  if (method === "POST" && path === "/api/wiki/lint") {
    if (!requireRole(ctx, req, res, ["admin", "builder"])) {
      return true;
    }
    const report = ctx.wiki.lint(resolveWikiCaller(ctx, req));
    sendJson(res, 200, { ok: true, report, updatedPages: [] });
    return true;
  }

  if (method === "POST" && path === "/api/org/teams") {
    if (!requireRole(ctx, req, res, ["admin"])) {
      return true;
    }
    const body = await readJson(req);
    const rawName =
      typeof body.name === "string" ? body.name : typeof body.team === "string" ? body.team : "";
    if (!rawName.trim()) {
      sendJson(res, 400, {
        error: "team_name_required",
        message: "Enter a team name.",
      });
      return true;
    }
    const resolved = resolveTeamNames([rawName], existingOrgTeams(ctx));
    if (!resolved.ok) {
      sendJson(res, 400, { error: resolved.error, message: resolved.message });
      return true;
    }
    const teams = commitOrgTeams(ctx, resolved.orgTeams);
    ctx.persist();
    sendJson(res, 201, { ok: true, teams });
    return true;
  }

  if (method === "POST" && path === "/api/org/teams/import-slack") {
    if (!requireRole(ctx, req, res, ["admin"])) return true;
    const botToken = ctx.secretVault.getNamed("slack");
    if (!botToken) {
      sendJson(res, 400, {
        error: "slack_not_connected",
        message: "Connect Slack before syncing Slack user groups.",
      });
      return true;
    }
    const body = await readJson(req);
    const selectedGroupIds = Array.isArray(body.groupIds)
      ? body.groupIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : undefined;
    const fetched = await fetchSlackUserGroups(botToken, ctx.fetchImpl);
    if (!fetched.ok) {
      sendJson(res, 502, {
        error: "slack_sync_failed",
        message: fetched.error ?? "Could not fetch Slack user groups.",
      });
      return true;
    }
    const state = ctx.getState();
    const synced = syncSlackUserGroupsToOrg({
      members: state.orgMembers,
      orgMeta: ctx.getOrgMeta(),
      liveGroups: fetched.userGroups,
      ...(selectedGroupIds?.length ? { selectedGroupIds } : {}),
    });
    ctx.setOrgMeta(synced.nextOrgMeta);
    ctx.setState({ ...state, orgMembers: synced.nextMembers });
    for (const member of synced.changedMembers) {
      ctx.sessionStore.updateUser(member.id, { teams: memberTeams(member) });
    }
    ctx.persist();
    sendJson(res, 200, {
      ok: true,
      teams: synced.nextOrgMeta.teams,
      slackTeams: synced.nextOrgMeta.slackTeams ?? [],
      members: synced.nextMembers,
      skippedGroups: synced.skippedGroups,
    });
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
    const nextMembers = [...state.orgMembers];
    let knownTeams: readonly string[] = existingOrgTeams(ctx);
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
      const matchIdx = nextMembers.findIndex((m) =>
        m.slackUserId
          ? m.slackUserId === slackUserId
          : Boolean(email && m.email?.toLowerCase() === email.toLowerCase()),
      );
      const existing = nextMembers[matchIdx];
      if (existing) {
        // Role and team changes go through PATCH, including its last-admin and session checks.
        const updated = { ...existing, name, slackUserId, ...(email ? { email } : {}) };
        nextMembers[matchIdx] = updated;
        imported.push(updated);
      } else {
        if (rec.team !== undefined && typeof rec.team !== "string") {
          sendJson(res, 400, {
            error: "invalid_team",
            message: "Team name must be a string.",
          });
          return true;
        }
        const rawTeam =
          rec.team === undefined ? (ctx.getOrgMeta().teams[0] ?? "general") : rec.team;
        const resolved = resolveTeamNames([rawTeam], knownTeams);
        if (!resolved.ok) {
          sendJson(res, 400, { error: resolved.error, message: resolved.message });
          return true;
        }
        const canonicalTeam = resolved.teams[0] ?? "";
        knownTeams = resolved.orgTeams;
        const created: OrgMember = {
          id: `usr_${randomBytes(6).toString("hex")}`,
          name,
          role: roleLabelFor(role),
          team: canonicalTeam,
          teams: canonicalTeam ? [canonicalTeam] : [],
          slackUserId,
          ...(email ? { email } : {}),
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        };
        nextMembers.push(created);
        imported.push(created);
      }
    }

    const orgTeams = commitOrgTeams(ctx, knownTeams);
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
    if (body.team !== undefined && typeof body.team !== "string") {
      sendJson(res, 400, { error: "invalid_team", message: "Team name must be a string." });
      return true;
    }
    if (
      body.teams !== undefined &&
      (!Array.isArray(body.teams) || body.teams.some((t) => typeof t !== "string"))
    ) {
      sendJson(res, 400, { error: "invalid_team", message: "Teams must be a list of names." });
      return true;
    }
    let rawTeams: string[];
    if (body.team === undefined && body.teams === undefined) {
      rawTeams = [ctx.getOrgMeta().teams[0] ?? "general"];
    } else {
      const explicitTeams = Array.isArray(body.teams) ? (body.teams as string[]) : [];
      const primary =
        typeof body.team === "string" && !(body.team === "" && explicitTeams.length === 0)
          ? [body.team]
          : [];
      rawTeams = [...primary, ...explicitTeams];
    }
    const resolved = resolveTeamNames(rawTeams, existingOrgTeams(ctx));
    if (!resolved.ok) {
      sendJson(res, 400, { error: resolved.error, message: resolved.message });
      return true;
    }
    const allTeams = [...resolved.teams];
    const primaryTeam = allTeams[0] ?? "";
    const orgTeams = commitOrgTeams(ctx, resolved.orgTeams);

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

    if (body.team !== undefined && typeof body.team !== "string") {
      sendJson(res, 400, { error: "invalid_team", message: "Team name must be a string." });
      return true;
    }
    if (
      body.teams !== undefined &&
      (!Array.isArray(body.teams) || body.teams.some((t) => typeof t !== "string"))
    ) {
      sendJson(res, 400, { error: "invalid_team", message: "Teams must be a list of names." });
      return true;
    }

    const existingTeams = memberTeams(existing);
    let nextTeams: string[];
    let orgTeams: readonly string[] = ctx.getOrgMeta().teams;
    if (Array.isArray(body.teams)) {
      const explicitPrimary = typeof body.team === "string" && body.team !== "" ? [body.team] : [];
      const resolved = resolveTeamNames(
        [...explicitPrimary, ...(body.teams as string[])],
        existingOrgTeams(ctx),
      );
      if (!resolved.ok) {
        sendJson(res, 400, { error: resolved.error, message: resolved.message });
        return true;
      }
      nextTeams = [...resolved.teams];
      orgTeams = commitOrgTeams(ctx, resolved.orgTeams);
    } else if (typeof body.team === "string") {
      if (body.team === "") {
        nextTeams = existingTeams.filter((t) => teamSlug(t) !== teamSlug(existing.team));
      } else {
        const resolved = resolveTeamNames([body.team], existingOrgTeams(ctx));
        if (!resolved.ok) {
          sendJson(res, 400, { error: resolved.error, message: resolved.message });
          return true;
        }
        const newPrimary = resolved.teams[0] ?? "";
        const rest = existingTeams.filter(
          (t) => teamSlug(t) !== teamSlug(existing.team) && teamSlug(t) !== teamSlug(newPrimary),
        );
        nextTeams = newPrimary ? [newPrimary, ...rest] : rest;
        orgTeams = commitOrgTeams(ctx, resolved.orgTeams);
      }
    } else {
      nextTeams = [...existingTeams];
    }
    const primaryTeam = nextTeams[0] ?? "";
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
    if (body.team !== undefined && typeof body.team !== "string") {
      sendJson(res, 400, { error: "invalid_team", message: "Team name must be a string." });
      return true;
    }
    const rawTeam = body.team === undefined ? (ctx.getOrgMeta().teams[0] ?? "general") : body.team;
    const resolved = resolveTeamNames([rawTeam], existingOrgTeams(ctx));
    if (!resolved.ok) {
      sendJson(res, 400, { error: resolved.error, message: resolved.message });
      return true;
    }
    const team = resolved.teams[0] ?? "general";
    commitOrgTeams(ctx, resolved.orgTeams);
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
