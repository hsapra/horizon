import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  type Goal,
  crewAccessLevel,
  goalActions,
  isGoalBudget,
  memberTeams,
  normalizeCrewAudience,
  teamSlug,
} from "@horizon/core";
import {
  type GoalAccessPatch,
  GoalConflict,
  GoalForbidden,
  openGoalRuntime,
} from "@horizon/runtime";
import { checkGoalSource, goalSources, goalTools, readGoalEvidence } from "../goal-sources.js";
import { LiveModelUnavailableError, goalModelSelection, invokeGoalModel } from "../llm-adapter.js";
import { type RouteContext, readJson, requireRole, sendJson } from "./context.js";

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseAccessInput(
  body: Record<string, unknown>,
  ctx: RouteContext,
  ownerId: string,
):
  | { readonly ok: true; readonly access: GoalAccessPatch }
  | { readonly ok: false; readonly error: Record<string, unknown> } {
  const fields = (["viewers", "editors"] as const).filter((f) => body[f] !== undefined);
  if (fields.length === 0) return { ok: true, access: {} };

  const state = ctx.getState();
  const knownMembers = new Set(state.orgMembers.map((m) => m.id));
  const canonicalTeams = new Map<string, string>();
  for (const team of [...ctx.getOrgMeta().teams, ...state.orgMembers.flatMap(memberTeams)]) {
    const slug = teamSlug(team);
    if (slug && !canonicalTeams.has(slug)) canonicalTeams.set(slug, team);
  }

  const access: { viewers?: GoalAccessPatch["viewers"]; editors?: GoalAccessPatch["editors"] } = {};
  for (const field of fields) {
    const raw = body[field];
    if (raw === null) {
      access[field] = null;
      continue;
    }
    const rec =
      typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (
      !rec ||
      Object.keys(rec).some((k) => k !== "memberIds" && k !== "teams" && k !== "everyone") ||
      (rec.everyone !== undefined && typeof rec.everyone !== "boolean") ||
      (rec.memberIds !== undefined && !isStringList(rec.memberIds)) ||
      (rec.teams !== undefined && !isStringList(rec.teams))
    ) {
      return { ok: false, error: { error: "invalid_audience", field } };
    }
    const memberIds: string[] = [];
    for (const rawId of rec.memberIds ?? []) {
      const id = rawId.trim();
      if (!id) return { ok: false, error: { error: "invalid_audience", field } };
      if (!knownMembers.has(id))
        return { ok: false, error: { error: "unknown_member", field, memberId: id } };
      memberIds.push(id);
    }
    const teams: string[] = [];
    for (const rawTeam of rec.teams ?? []) {
      const clean = rawTeam.trim();
      const slug = teamSlug(clean);
      if (!clean || !slug) return { ok: false, error: { error: "invalid_audience", field } };
      const canonical = canonicalTeams.get(slug);
      if (!canonical) return { ok: false, error: { error: "unknown_team", field, team: clean } };
      teams.push(canonical);
    }
    access[field] =
      normalizeCrewAudience(
        { memberIds, teams, ...(rec.everyone === true ? { everyone: true } : {}) },
        ownerId,
      ) ?? null;
  }
  return { ok: true, access };
}

export function createGoalRoutes(ctx: RouteContext) {
  const runtime = openGoalRuntime({
    path: join(ctx.dataDir, "goals-v2.sqlite"),
    now: ctx.nowMs,
    availableMicroUsd(): number {
      const cap = ctx.getOrgModel().monthlyCapUsd;
      if (cap <= 0) return Number.POSITIVE_INFINITY;
      const now = new Date(ctx.nowMs());
      const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
      return Math.round(cap * 1_000_000) - runtime.committedSince(start);
    },
    sources: (owner, context, isPrivate) => goalSources(ctx, owner, context, isPrivate),
    tools: (owner, source, isPrivate) => goalTools(ctx, owner, source, isPrivate),
    read: (owner, source, isPrivate) => readGoalEvidence(ctx, owner, source, isPrivate),
    model(owner, source, isPrivate) {
      checkGoalSource(ctx, owner, source, isPrivate);
      const config = ctx.getOrgModel();
      return ctx.allowLiveCli && config.provider === "anthropic" && config.mode === "cli"
        ? goalModelSelection(config)
        : undefined;
    },
    async infer(request) {
      try {
        return await invokeGoalModel(ctx.getOrgModel(), request);
      } catch (error) {
        if (error instanceof LiveModelUnavailableError) throw new GoalConflict(error.message);
        throw error;
      }
    },
    changed(goalId) {
      void ctx.bus.publish({
        topic: "goal.updated",
        sourcePrincipal: "runtime",
        targetScope: `goal/${goalId}`,
        payload: {},
      });
    },
  });

  function sendGoalIfVisible(
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    goal: Goal,
  ) {
    const live = ctx.resolveCaller(req);
    if (!live) return sendJson(res, 401, { error: "unauthorized" });
    const access = runtime.access(goal.id);
    if (!access || crewAccessLevel(access, live) === "none")
      return sendJson(res, 409, { error: "conflict", message: "Goal not found" });
    return sendJson(res, status, goal);
  }

  async function handle(req: IncomingMessage, res: ServerResponse, method: string, path: string) {
    if (!ctx.resolveCaller(req)) return sendJson(res, 401, { error: "unauthorized" });
    if (path === "/api/goals" && method === "GET") {
      const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
      if (!caller) return;
      return sendJson(res, 200, runtime.list(caller));
    }

    const accessMatch = /^\/api\/goals\/([0-9a-f-]+)\/access$/.exec(path);
    const isPatchAccess = Boolean(accessMatch?.[1] && method === "PATCH");
    if (!isPatchAccess && method !== "POST") return sendJson(res, 405, { error: "invalid_method" });
    const body = await readJson(req);
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) return;
    try {
      if (isPatchAccess && accessMatch?.[1]) {
        const keys = Object.keys(body);
        if (keys.length === 0 || keys.some((k) => k !== "viewers" && k !== "editors"))
          return sendJson(res, 400, { error: "invalid_command" });
        const parsed = parseAccessInput(body, ctx, caller.userId);
        if (!parsed.ok) return sendJson(res, 400, parsed.error);
        return sendJson(res, 200, runtime.updateAccess(caller, accessMatch[1], parsed.access));
      }
      if (path === "/api/goals") {
        if (caller.role === "member")
          return sendJson(res, 403, { error: "forbidden", requiredRoles: ["admin", "builder"] });
        const objective = typeof body.objective === "string" ? body.objective.trim() : "";
        if (body.budgetMicroUsd !== undefined)
          return sendJson(res, 400, { error: "invalid_command" });
        if (!objective || objective.length > 2000)
          return sendJson(res, 400, {
            error: "invalid_goal",
            message: "Enter an objective of up to 2,000 characters.",
          });
        const parsed = parseAccessInput(body, ctx, caller.userId);
        if (!parsed.ok) return sendJson(res, 400, parsed.error);
        const created = await runtime.create(caller.userId, objective, parsed.access);
        return sendGoalIfVisible(req, res, 201, created);
      }
      const shareCopyMatch = /^\/api\/goals\/([0-9a-f-]+)\/share-copy$/.exec(path);
      if (shareCopyMatch?.[1]) {
        if (caller.role === "member")
          return sendJson(res, 403, { error: "forbidden", requiredRoles: ["admin", "builder"] });
        if (Object.keys(body).some((k) => k !== "viewers" && k !== "editors"))
          return sendJson(res, 400, { error: "invalid_command" });
        const parsed = parseAccessInput(body, ctx, caller.userId);
        if (!parsed.ok) return sendJson(res, 400, parsed.error);
        const copied = await runtime.shareCopy(caller, shareCopyMatch[1], parsed.access);
        return sendGoalIfVisible(req, res, 201, copied);
      }
      const match = /^\/api\/goals\/([0-9a-f-]+)\/([a-z]+)$/.exec(path);
      const review = match?.[2];
      if (match?.[1] && (review === "share" || review === "withdraw")) {
        const { revision, lesson } = body;
        if (
          typeof revision !== "number" ||
          !Number.isSafeInteger(revision) ||
          revision < 1 ||
          typeof lesson !== "number" ||
          !Number.isSafeInteger(lesson) ||
          lesson < 1 ||
          Object.keys(body).some((k) => k !== "revision" && k !== "lesson")
        )
          return sendJson(res, 400, { error: "invalid_command" });
        return sendJson(res, 200, runtime.review(caller, match[1], revision, lesson, review));
      }
      const action = goalActions.find((a) => a === match?.[2]);
      if (!match?.[1] || !action) return sendJson(res, 404, { error: "not_found" });
      const { revision, feedback, budgetMicroUsd } = body;
      if (
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        (budgetMicroUsd !== undefined && (action !== "approve" || !isGoalBudget(budgetMicroUsd))) ||
        (action === "steer" &&
          (typeof feedback !== "string" || !feedback.trim() || feedback.length > 2000)) ||
        (action !== "steer" &&
          feedback !== undefined &&
          (action !== "revise" || typeof feedback !== "string" || feedback.length > 2000))
      )
        return sendJson(res, 400, { error: "invalid_command" });
      const updated = await runtime.command(
        caller,
        match[1],
        action,
        revision,
        typeof feedback === "string" ? feedback : undefined,
        budgetMicroUsd,
      );
      return sendGoalIfVisible(req, res, 200, updated);
    } catch (error) {
      if (error instanceof GoalForbidden)
        return sendJson(res, 403, { error: "forbidden", message: error.message });
      if (error instanceof GoalConflict)
        return sendJson(res, 409, { error: "conflict", message: error.message });
      throw error;
    }
  }
  return { ...runtime, handle };
}
