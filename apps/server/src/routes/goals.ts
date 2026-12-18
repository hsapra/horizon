import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { goalActions, isGoalBudget } from "@horizon/core";
import { GoalConflict, openGoalRuntime } from "@horizon/runtime";
import { checkGoalSource, goalSources, goalTools, readGoalEvidence } from "../goal-sources.js";
import { LiveModelUnavailableError, goalModelSelection, invokeGoalModel } from "../llm-adapter.js";
import { type RouteContext, readJson, requireRole, sendJson } from "./context.js";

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
    sources: (owner, context) => goalSources(ctx, owner, context),
    tools: (owner, source) => goalTools(ctx, owner, source),
    read: (owner, source) => readGoalEvidence(ctx, owner, source),
    model(owner, source) {
      checkGoalSource(ctx, owner, source);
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
    changed(owner) {
      void ctx.bus.publish({
        topic: "goal.updated",
        sourcePrincipal: "runtime",
        targetScope: `personal/${owner}`,
        payload: {},
      });
    },
  });

  async function handle(req: IncomingMessage, res: ServerResponse, method: string, path: string) {
    const caller = requireRole(ctx, req, res, ["admin", "builder"]);
    if (!caller) return;
    const owner = caller.userId;
    if (path === "/api/goals" && method === "GET") return sendJson(res, 200, runtime.list(owner));
    if (method !== "POST") return sendJson(res, 405, { error: "invalid_method" });
    const body = await readJson(req);
    try {
      if (path === "/api/goals") {
        const objective = typeof body.objective === "string" ? body.objective.trim() : "";
        if (body.budgetMicroUsd !== undefined)
          return sendJson(res, 400, { error: "invalid_command" });
        if (!objective || objective.length > 2000)
          return sendJson(res, 400, {
            error: "invalid_goal",
            message: "Enter an objective of up to 2,000 characters.",
          });
        return sendJson(res, 201, await runtime.create(owner, objective));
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
        return sendJson(res, 200, runtime.review(owner, match[1], revision, lesson, review));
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
        await runtime.command(owner, match[1], action, revision, feedback, budgetMicroUsd),
      );
    } catch (error) {
      if (error instanceof GoalConflict)
        return sendJson(res, 409, { error: "conflict", message: error.message });
      throw error;
    }
  }
  return { ...runtime, handle };
}
