import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { promoteMetaPatch, resolveInboxItem } from "@horizon/core";
import { type ExecutedWriteOutcome, executeApprovedWrite } from "../crew-runner.js";
import { type InvitePayload, type RouteContext, readJson, sendJson } from "./context.js";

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
    const userId = req.headers["x-horizon-user"];
    const teamsHeader = req.headers["x-horizon-teams"];
    const teamIds =
      typeof teamsHeader === "string"
        ? teamsHeader
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const hits = ctx.wiki.search(q, {
      ...(typeof userId === "string" && userId ? { userId } : {}),
      teamIds,
    });
    sendJson(res, 200, { hits });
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
    const sessionToken = `hrz_ses_${randomBytes(16).toString("hex")}`;
    ctx.validSessionTokens.add(sessionToken);
    sendJson(res, 200, {
      ok: true,
      sessionToken,
      session: {
        userId: `usr_${randomBytes(6).toString("hex")}`,
        name: name || "Team Member",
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
      executedWrite = await executeApprovedWrite({
        itemId,
        crew,
        pendingWrites: ctx.pendingWrites,
        store: ctx.store,
        secretVault: ctx.secretVault,
        mcpServers: ctx.getMcpServers(),
        fetchImpl: ctx.fetchImpl,
        nowMs: ctx.nowMs,
      });
    } else if (decision === "reject" && ctx.pendingWrites.has(itemId)) {
      ctx.pendingWrites.delete(itemId);
    }

    if (decision === "approve" && item?.category === "meta_proposal" && item.proposalId) {
      state = promoteMetaPatch(state, item.proposalId);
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
    }

    await ctx.bus.publish({
      topic: "inbox.item.resolved",
      sourcePrincipal: "user/member",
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

  if (method === "POST" && path === "/api/auth/invite") {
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
