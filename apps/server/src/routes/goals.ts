import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  type CrewAudience,
  goalActions,
  isGoalBudget,
  isPrivateCrew,
  memberTeams,
  normalizeCrewAudience,
  teamSlug,
} from "@horizon/core";
import { GoalConflict, GoalForbidden, openGoalRuntime } from "@horizon/runtime";
import { checkGoalSource, goalSources, goalTools, readGoalEvidence } from "../goal-sources.js";
import { LiveModelUnavailableError, goalModelSelection, invokeGoalModel } from "../llm-adapter.js";
import { type RouteContext, readJson, requireRole, sendJson } from "./context.js";

type ParsedAudienceResult =
  | { readonly ok: true; readonly present: false }
  | { readonly ok: true; readonly present: true; readonly audience: CrewAudience | null }
  | { readonly ok: false; readonly error: Record<string, unknown> };

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseAudienceInput(
  raw: unknown,
  field: "viewers" | "editors",
  ctx: RouteContext,
  ownerId: string,
): ParsedAudienceResult {
  if (raw === undefined) return { ok: true, present: false };
  if (raw === null) return { ok: true, present: true, audience: null };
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

  const state = ctx.getState();
  const knownMembers = new Set(state.orgMembers.map((m) => m.id));
  const canonicalTeams = new Map<string, string>();
  for (const team of [...ctx.getOrgMeta().teams, ...state.orgMembers.flatMap(memberTeams)]) {
    const slug = teamSlug(team);
    if (slug && !canonicalTeams.has(slug)) canonicalTeams.set(slug, team);
  }
  const memberIds = (rec.memberIds ?? []).map((id) => id.trim()).filter(Boolean);
  const badMember = memberIds.find((id) => !knownMembers.has(id));
  if (badMember)
    return { ok: false, error: { error: "unknown_member", field, memberId: badMember } };
  const teams: string[] = [];
  for (const rawTeam of rec.teams ?? []) {
    const slug = teamSlug(rawTeam);
    if (!slug) continue;
    const canonical = canonicalTeams.get(slug);
    if (!canonical)
      return { ok: false, error: { error: "unknown_team", field, team: rawTeam.trim() } };
    teams.push(canonical);
  }

  const normalized = normalizeCrewAudience(
    { memberIds, teams, ...(rec.everyone === true ? { everyone: true } : {}) },
    ownerId,
  );
  return { ok: true, present: true, audience: normalized ?? null };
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
    changed(_owner, goalId) {
      void ctx.bus.publish({
        topic: "goal.updated",
        sourcePrincipal: "runtime",
        targetScope: `goal/${goalId}`,
        payload: {},
      });
    },
  });

  async function handle(req: IncomingMessage, res: ServerResponse, method: string, path: string) {
    const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
    if (!caller) return;
    const person = { userId: caller.userId, teams: caller.teams, role: caller.role };
    if (path === "/api/goals" && method === "GET") return sendJson(res, 200, runtime.list(person));

    const accessMatch = /^\/api\/goals\/([0-9a-f-]+)\/access$/.exec(path);
    if (accessMatch?.[1] && method === "PATCH") {
      const body = await readJson(req);
      const keys = Object.keys(body);
      if (keys.length === 0 || keys.some((k) => k !== "viewers" && k !== "editors"))
        return sendJson(res, 400, { error: "invalid_command" });
      try {
        const viewers = parseAudienceInput(body.viewers, "viewers", ctx, caller.userId);
        if (!viewers.ok) return sendJson(res, 400, viewers.error);
        const editors = parseAudienceInput(body.editors, "editors", ctx, caller.userId);
        if (!editors.ok) return sendJson(res, 400, editors.error);
        return sendJson(
          res,
          200,
          runtime.updateAccess(person, accessMatch[1], {
            ...(viewers.present ? { viewers: viewers.audience } : {}),
            ...(editors.present ? { editors: editors.audience } : {}),
          }),
        );
      } catch (error) {
        if (error instanceof GoalForbidden)
          return sendJson(res, 403, { error: "forbidden", message: error.message });
        if (error instanceof GoalConflict)
          return sendJson(res, 409, { error: "conflict", message: error.message });
        throw error;
      }
    }

    if (method !== "POST") return sendJson(res, 405, { error: "invalid_method" });
    const body = await readJson(req);
    try {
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
        const viewers = parseAudienceInput(body.viewers, "viewers", ctx, caller.userId);
        if (!viewers.ok) return sendJson(res, 400, viewers.error);
        const editors = parseAudienceInput(body.editors, "editors", ctx, caller.userId);
        if (!editors.ok) return sendJson(res, 400, editors.error);
        return sendJson(
          res,
          201,
          await runtime.create(caller.userId, objective, {
            ...(viewers.present && viewers.audience ? { viewers: viewers.audience } : {}),
            ...(editors.present && editors.audience ? { editors: editors.audience } : {}),
          }),
        );
      }
      const shareCopyMatch = /^\/api\/goals\/([0-9a-f-]+)\/share-copy$/.exec(path);
      if (shareCopyMatch?.[1]) {
        if (Object.keys(body).some((k) => k !== "viewers" && k !== "editors"))
          return sendJson(res, 400, { error: "invalid_command" });
        const viewers = parseAudienceInput(body.viewers, "viewers", ctx, caller.userId);
        if (!viewers.ok) return sendJson(res, 400, viewers.error);
        const editors = parseAudienceInput(body.editors, "editors", ctx, caller.userId);
        if (!editors.ok) return sendJson(res, 400, editors.error);
        const nextViewers = viewers.present ? (viewers.audience ?? undefined) : undefined;
        const nextEditors = editors.present ? (editors.audience ?? undefined) : undefined;
        if (
          isPrivateCrew({ owner: caller.userId, viewers: nextViewers, editors: nextEditors }) &&
          runtime.access(shareCopyMatch[1])?.owner === caller.userId
        ) {
          return sendJson(res, 400, {
            error: "shared_audience_required",
            message: "Choose at least one reader or steerer to share a copy.",
          });
        }
        return sendJson(
          res,
          201,
          await runtime.shareCopy(person, shareCopyMatch[1], {
            ...(nextViewers ? { viewers: nextViewers } : {}),
            ...(nextEditors ? { editors: nextEditors } : {}),
          }),
        );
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
        return sendJson(res, 200, runtime.review(person, match[1], revision, lesson, review));
      }
      const action = goalActions.find((a) => a === match?.[2]);
      if (!match?.[1] || !action) return sendJson(res, 404, { error: "not_found" });
      const { revision, feedback, budgetMicroUsd } = body;
      if (
        typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        (budgetMicroUsd !== undefined && (action !== "approve" || !isGoalBudget(budgetMicroUsd))) ||
        (feedback !== undefined &&
          (action !== "revise" || typeof feedback !== "string" || feedback.length > 2000))
      )
        return sendJson(res, 400, { error: "invalid_command" });
      return sendJson(
        res,
        200,
        await runtime.command(person, match[1], action, revision, feedback, budgetMicroUsd),
      );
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
