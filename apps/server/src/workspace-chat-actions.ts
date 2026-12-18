import {
  type AutonomyTier,
  type Crew,
  addGuardrail,
  crewStatus,
  removeGuardrail,
  updateCrewSettings,
} from "@horizon/core";
import { utcDayStartMs } from "@horizon/runtime";
import { rollbackMaterializedHarnessPatch } from "./daemon-helpers.js";
import { type OrgModelConfig, REASONING_EFFORTS, type ReasoningEffort } from "./llm-adapter.js";
import { type RouteContext, canMutateCrew } from "./routes/context.js";
import { applyLiveSteeringNudge, createOwnerSteeringSuggestion } from "./routes/crews.js";
import { resolveInboxItemServerSide } from "./routes/org.js";
import { trimClean } from "./runner-helpers.js";
import { type AuthenticatedSession, filterStateForCaller } from "./sessions.js";
import {
  type WorkspaceChatActionReceipt,
  type WorkspaceChatMode,
  parseCoreStatus,
  toWireStatus,
} from "./workspace-chat-types.js";

const VALID_AUTONOMY = new Set<AutonomyTier>(["shadow", "propose", "guarded", "autonomous"]);
const VALID_EFFORT = new Set<ReasoningEffort>(REASONING_EFFORTS);
const VALID_SPEED = new Set<"standard" | "fast">(["standard", "fast"]);

function failReceipt(
  type: string,
  label: string,
  summary: string,
  error: string,
  crewId?: string,
): WorkspaceChatActionReceipt {
  return {
    type,
    label,
    summary,
    ok: false,
    error,
    ...(crewId ? { crewId } : {}),
  };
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

function crewRoute(crewId: string, tab: "live" | "controls" | "runs" = "live"): string {
  return `#crew/${encodeURIComponent(crewId)}/${tab}`;
}

interface ActionEnv {
  readonly ctx: RouteContext;
  readonly caller: AuthenticatedSession;
  readonly isAdmin: boolean;
  readonly userMessage: string;
  readonly suggestedCrews: Set<string>;
  readonly findVisibleCrew: (crewId: unknown) => Crew | null;
}

async function handleNonOwnerCrewAction(
  env: ActionEnv,
  type: string,
  label: string,
  crew: Crew,
  suggestionText: string,
): Promise<WorkspaceChatActionReceipt> {
  const { ctx, caller, suggestedCrews } = env;
  const ownerId = crew.ownerId?.trim();
  if (!ownerId) {
    return failReceipt(
      type,
      label,
      `${crew.name} has no owner assigned. Only an admin can assign an owner, pause, or archive it.`,
      "not_crew_owner",
      crew.id,
    );
  }
  const ownerMember = ctx.getState().orgMembers.find((m) => m.id === ownerId);
  const ownerName = ownerMember?.name ?? crew.access.owner;
  const cleanText = trimClean(suggestionText, 500);
  if (suggestedCrews.has(crew.id)) {
    return {
      type,
      label: `Included in suggestion to ${ownerName}`,
      summary: cleanText,
      ok: false,
      error: "not_crew_owner",
      crewId: crew.id,
      route: "#inbox",
    };
  }
  suggestedCrews.add(crew.id);
  await createOwnerSteeringSuggestion(ctx, crew, caller, cleanText);
  return {
    type,
    label: `Sent suggestion to ${ownerName}`,
    summary: cleanText,
    ok: true,
    crewId: crew.id,
    route: "#inbox",
  };
}

async function handleOrgSettingsAction(
  env: ActionEnv,
  rec: Record<string, unknown>,
): Promise<WorkspaceChatActionReceipt> {
  const type = "update_org_settings";
  const label = "Update workspace settings";
  if (!env.isAdmin) {
    return failReceipt(
      type,
      label,
      "Org Admin role required to update organization settings.",
      "forbidden",
    );
  }
  const { ctx, caller } = env;
  const state = ctx.getState();
  const currentModel = ctx.getOrgModel();
  const changes: string[] = [];
  let nextModel: OrgModelConfig = currentModel;
  let modelChanged = false;

  if (rec.monthlyCapUsd !== undefined) {
    if (
      typeof rec.monthlyCapUsd !== "number" ||
      !Number.isFinite(rec.monthlyCapUsd) ||
      rec.monthlyCapUsd < 0 ||
      rec.monthlyCapUsd > 1_000_000
    ) {
      return failReceipt(
        type,
        label,
        "monthlyCapUsd must be a finite number between $0 and $1,000,000.",
        "invalid_monthly_cap",
      );
    }
    const nextCap = Number(rec.monthlyCapUsd.toFixed(2));
    changes.push(`Monthly cap $${currentModel.monthlyCapUsd} → $${nextCap}`);
    nextModel = { ...nextModel, monthlyCapUsd: nextCap };
    modelChanged = true;
  }

  if (rec.model !== undefined) {
    if (typeof rec.model !== "string" || !rec.model.trim() || rec.model.trim().length > 120) {
      return failReceipt(
        type,
        label,
        "Model name must be a non-empty string up to 120 characters.",
        "invalid_model",
      );
    }
    const cleanModel = rec.model.trim();
    changes.push(`Model ${currentModel.model ?? "default"} → ${cleanModel}`);
    nextModel = { ...nextModel, model: cleanModel };
    modelChanged = true;
  }

  if (rec.reasoningEffort !== undefined) {
    if (
      typeof rec.reasoningEffort !== "string" ||
      !VALID_EFFORT.has(rec.reasoningEffort as ReasoningEffort)
    ) {
      return failReceipt(
        type,
        label,
        `Invalid reasoningEffort "${String(rec.reasoningEffort)}".`,
        "invalid_reasoning_effort",
      );
    }
    const effort = rec.reasoningEffort as ReasoningEffort;
    changes.push(`Reasoning ${currentModel.reasoningEffort ?? "default"} → ${effort}`);
    nextModel = { ...nextModel, reasoningEffort: effort };
    modelChanged = true;
  }

  if (rec.speedMode !== undefined) {
    if (
      typeof rec.speedMode !== "string" ||
      !VALID_SPEED.has(rec.speedMode as "standard" | "fast")
    ) {
      return failReceipt(
        type,
        label,
        `Invalid speedMode "${String(rec.speedMode)}".`,
        "invalid_speed_mode",
      );
    }
    const speed = rec.speedMode as "standard" | "fast";
    changes.push(`Speed ${currentModel.speedMode ?? "standard"} → ${speed}`);
    nextModel = { ...nextModel, speedMode: speed };
    modelChanged = true;
  }

  let nextPoolId: string | undefined;
  if (rec.defaultSandboxPoolId !== undefined) {
    const poolId =
      typeof rec.defaultSandboxPoolId === "string" ? rec.defaultSandboxPoolId.trim() : "";
    const pool = state.sandboxPools.find((p) => p.id === poolId);
    if (!pool) {
      return failReceipt(type, label, `Unknown sandbox pool "${poolId}".`, "pool_not_found");
    }
    nextPoolId = pool.id;
    changes.push(`Default sandbox → ${pool.name}`);
  }

  if (changes.length === 0) {
    return failReceipt(
      type,
      label,
      "No valid organization setting fields were supplied.",
      "no_changes",
    );
  }

  if (modelChanged) {
    ctx.setOrgModel(nextModel);
  }
  if (nextPoolId) {
    ctx.setState({ ...ctx.getState(), defaultSandboxPoolId: nextPoolId });
  }
  ctx.persist();
  await ctx.bus.publish({
    topic: "org.settings.updated",
    sourcePrincipal: `user/${caller.userId}`,
    targetScope: "org",
    payload: {
      ...(modelChanged ? { orgModel: nextModel } : {}),
      ...(nextPoolId ? { defaultSandboxPoolId: nextPoolId } : {}),
      source: "workspace_chat",
    },
  });
  return {
    type,
    label: "Updated workspace settings",
    summary: changes.join(" · "),
    ok: true,
    route: nextPoolId && !modelChanged ? "#settings/sandboxes" : "#settings/models",
  };
}

async function handleResolveInboxAction(
  env: ActionEnv,
  rec: Record<string, unknown>,
): Promise<WorkspaceChatActionReceipt> {
  const type = "resolve_inbox_item";
  const label = "Resolve Inbox item";
  const { ctx, caller } = env;
  const itemId = typeof rec.itemId === "string" ? rec.itemId.trim() : "";
  const decision = rec.decision === "approve" || rec.decision === "decline" ? rec.decision : null;
  const note = typeof rec.note === "string" ? rec.note.trim().slice(0, 400) : undefined;
  const item = filterStateForCaller(ctx.getState(), caller).inbox.find(
    (i) => i.id === itemId && i.status === "open",
  );
  if (!item) {
    return failReceipt(
      type,
      label,
      `Open Inbox item "${itemId}" not found.`,
      "inbox_item_not_found",
    );
  }
  if (!decision) {
    return failReceipt(type, label, 'Decision must be "approve" or "decline".', "invalid_decision");
  }
  const resolved = await resolveInboxItemServerSide(ctx, {
    itemId: item.id,
    decision: decision === "decline" ? "reject" : "approve",
    ...(note ? { resolutionNote: note } : {}),
    actorUserId: caller.userId,
    actorName: caller.name,
    source: "workbench",
  });
  if (!resolved.ok) {
    return failReceipt(
      type,
      label,
      resolved.message ?? resolved.error,
      resolved.error,
      item.crewId,
    );
  }
  return {
    type,
    label: `${decision === "approve" ? "Approved" : "Declined"} Inbox item`,
    summary: `${item.title}${resolved.executedSummary ? ` — ${resolved.executedSummary}` : ""}`,
    ok: true,
    crewId: item.crewId,
    route: "#inbox",
  };
}

async function handleCrewAction(
  env: ActionEnv,
  type: string,
  rec: Record<string, unknown>,
): Promise<WorkspaceChatActionReceipt> {
  const { ctx, caller, findVisibleCrew } = env;

  switch (type) {
    case "nudge_crew": {
      const crew = findVisibleCrew(rec.crewId);
      const text = typeof rec.text === "string" ? rec.text.trim().slice(0, 500) : "";
      if (!crew) {
        return failReceipt(
          type,
          "Nudge crew",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!text) {
        return failReceipt(
          type,
          "Nudge crew",
          "Nudge text cannot be empty.",
          "empty_nudge",
          crew.id,
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(env, type, "Nudge crew", crew, text);
      }
      await applyLiveSteeringNudge(ctx, crew.id, text, "Steering applied via Command Chat", {
        actorUserId: caller.userId,
        actorName: caller.name,
        source: "workspace_chat",
      });
      return {
        type,
        label: `Nudge sent to ${crew.name}`,
        summary: text,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "live"),
      };
    }

    case "update_crew_status": {
      const crew = findVisibleCrew(rec.crewId);
      const nextStatus = parseCoreStatus(rec.status);
      if (!crew) {
        return failReceipt(
          type,
          "Update crew status",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!nextStatus) {
        return failReceipt(
          type,
          "Update crew status",
          `Invalid status "${String(rec.status ?? "")}". Must be active, dry-run, or paused.`,
          "invalid_status",
          crew.id,
        );
      }
      if (!canMutateCrew(crew, caller, nextStatus === "paused" ? "pause" : "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Update crew status",
          crew,
          env.userMessage || `Set ${crew.name} status to ${toWireStatus(nextStatus)}`,
        );
      }
      const prevStatus = toWireStatus(crewStatus(crew));
      ctx.setState(updateCrewSettings(ctx.getState(), crew.id, { status: nextStatus }));
      ctx.persist();
      const revokedRuns = nextStatus === "paused" ? revokeCrewRuns(ctx, crew.id) : 0;
      await ctx.bus.publish({
        topic: "crew.status.changed",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { status: nextStatus, revokedRuns, source: "workspace_chat" },
      });
      if (nextStatus !== "paused") {
        ctx.daemon.wake(crew.id, { force: nextStatus === "active" });
      }
      return {
        type,
        label: `Updated ${crew.name} status`,
        summary: `${prevStatus} → ${toWireStatus(nextStatus)}`,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "live"),
      };
    }

    case "update_crew_autonomy": {
      const crew = findVisibleCrew(rec.crewId);
      const autonomy =
        typeof rec.autonomy === "string" && VALID_AUTONOMY.has(rec.autonomy as AutonomyTier)
          ? (rec.autonomy as AutonomyTier)
          : null;
      if (!crew) {
        return failReceipt(
          type,
          "Update crew autonomy",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Update crew autonomy",
          crew,
          env.userMessage || `Set ${crew.name} autonomy to ${String(rec.autonomy ?? "")}`,
        );
      }
      if (!autonomy) {
        return failReceipt(
          type,
          "Update crew autonomy",
          `Invalid autonomy tier "${String(rec.autonomy ?? "")}".`,
          "invalid_autonomy",
          crew.id,
        );
      }
      const prev = crew.autonomy;
      ctx.setState(updateCrewSettings(ctx.getState(), crew.id, { autonomy }));
      ctx.persist();
      await ctx.bus.publish({
        topic: "crew.settings.updated",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { autonomy, source: "workspace_chat" },
      });
      return {
        type,
        label: `Updated ${crew.name} autonomy`,
        summary: `${prev} → ${autonomy}`,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "controls"),
      };
    }

    case "update_crew_budget": {
      const crew = findVisibleCrew(rec.crewId);
      const amount = rec.dailyBudgetUsd;
      if (!crew) {
        return failReceipt(
          type,
          "Update daily budget",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Update daily budget",
          crew,
          env.userMessage || `Set ${crew.name} daily budget to $${String(amount ?? "")}`,
        );
      }
      if (
        typeof amount !== "number" ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        amount > 10_000
      ) {
        return failReceipt(
          type,
          "Update daily budget",
          "Daily budget must be a finite number greater than $0 and at most $10,000.",
          "invalid_budget",
          crew.id,
        );
      }
      const prev = crew.dailyBudgetUsd ?? 25;
      const nextBudget = Number(amount.toFixed(2));
      ctx.setState(updateCrewSettings(ctx.getState(), crew.id, { dailyBudgetUsd: nextBudget }));
      ctx.persist();
      if (nextBudget > (crew.spentTodayUsd ?? 0) && crewStatus(crew) !== "paused") {
        ctx.daemon.wake(crew.id, { force: nextBudget > prev });
      }
      await ctx.bus.publish({
        topic: "crew.settings.updated",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { dailyBudgetUsd: nextBudget, source: "workspace_chat" },
      });
      return {
        type,
        label: `Updated ${crew.name} daily budget`,
        summary: `$${prev.toFixed(2)} → $${nextBudget.toFixed(2)}/day`,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "controls"),
      };
    }

    case "add_crew_guardrail": {
      const crew = findVisibleCrew(rec.crewId);
      const rule = typeof rec.rule === "string" ? rec.rule.trim().slice(0, 300) : "";
      if (!crew) {
        return failReceipt(
          type,
          "Add guardrail",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Add guardrail",
          crew,
          env.userMessage || (rule ? `Add guardrail: ${rule}` : `Add a guardrail to ${crew.name}`),
        );
      }
      if (!rule) {
        return failReceipt(
          type,
          "Add guardrail",
          "Guardrail rule cannot be empty.",
          "empty_rule",
          crew.id,
        );
      }
      ctx.setState(addGuardrail(ctx.getState(), crew.id, rule));
      ctx.persist();
      await ctx.bus.publish({
        topic: "crew.settings.updated",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { addedGuardrail: rule, source: "workspace_chat" },
      });
      return {
        type,
        label: `Added guardrail to ${crew.name}`,
        summary: rule,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "controls"),
      };
    }

    case "remove_crew_guardrail": {
      const crew = findVisibleCrew(rec.crewId);
      const rule = typeof rec.rule === "string" ? rec.rule.trim() : "";
      if (!crew) {
        return failReceipt(
          type,
          "Remove guardrail",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Remove guardrail",
          crew,
          env.userMessage ||
            (rule ? `Remove guardrail: ${rule}` : `Remove a guardrail from ${crew.name}`),
        );
      }
      const allRules = [...(crew.guardrails ?? []), ...(crew.pausedGuardrails ?? [])];
      const matched = allRules.find((g) => g.toLowerCase() === rule.toLowerCase());
      if (!matched) {
        return failReceipt(
          type,
          "Remove guardrail",
          `Guardrail "${rule}" not found on ${crew.name}.`,
          "guardrail_not_found",
          crew.id,
        );
      }
      ctx.setState(removeGuardrail(ctx.getState(), crew.id, matched));
      ctx.persist();
      await ctx.bus.publish({
        topic: "crew.settings.updated",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { removedGuardrail: matched, source: "workspace_chat" },
      });
      return {
        type,
        label: `Removed guardrail from ${crew.name}`,
        summary: matched,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "controls"),
      };
    }

    case "trigger_crew_run": {
      const crew = findVisibleCrew(rec.crewId);
      const reason =
        typeof rec.reason === "string" && rec.reason.trim()
          ? trimClean(rec.reason, 160)
          : undefined;
      if (!crew) {
        return failReceipt(
          type,
          "Trigger crew run",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Trigger crew run",
          crew,
          env.userMessage || reason || `Run ${crew.name} now`,
        );
      }
      if (crewStatus(crew) === "paused") {
        return failReceipt(
          type,
          "Trigger crew run",
          `${crew.name} is paused. Resume it before triggering a run.`,
          "crew_paused",
          crew.id,
        );
      }
      const dailyCap = crew.dailyBudgetUsd ?? 25;
      const spentToday = ctx.store.spentSince(crew.id, utcDayStartMs(ctx.nowMs()));
      if (dailyCap > 0 && spentToday >= dailyCap) {
        return failReceipt(
          type,
          "Trigger crew run",
          `${crew.name} reached its daily spend cap ($${spentToday.toFixed(2)} / $${dailyCap.toFixed(2)}).`,
          "daily_budget_cap_reached",
          crew.id,
        );
      }
      if (ctx.daemon.status().running) {
        ctx.daemon.wake(crew.id, { force: true });
      } else if (ctx.autoStartDaemon && ctx.getOrgMeta().initialized) {
        void ctx.daemon.tickCrew(
          crew.id,
          {
            triggerKind: "event",
            actor: `user/${caller.userId}`,
            topic: "crew.run.triggered",
            payload: { source: "workspace_chat", ...(reason ? { reason } : {}) },
          },
          { force: true },
        );
      }
      await ctx.bus.publish({
        topic: "crew.run.triggered",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { source: "workspace_chat", ...(reason ? { reason } : {}) },
      });
      return {
        type,
        label: `Triggered run for ${crew.name}`,
        summary: reason ? `Queued cycle: ${reason}` : "Queued immediate execution cycle.",
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "live"),
      };
    }

    case "trigger_meta_loop": {
      const crew = findVisibleCrew(rec.crewId);
      if (!crew) {
        return failReceipt(
          type,
          "Trigger Meta-Loop",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Trigger Meta-Loop",
          crew,
          env.userMessage || `Run optimization for ${crew.name}`,
        );
      }
      const sessions = ctx.daemon.listSessions(crew.id);
      if (sessions.length === 0) {
        return failReceipt(
          type,
          "Trigger Meta-Loop",
          `${crew.name} has no recorded sessions yet to replay.`,
          "no_recorded_sessions",
          crew.id,
        );
      }
      void ctx.daemon.runMetaLoop(crew.id);
      await ctx.bus.publish({
        topic: "meta.loop.requested",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { source: "workspace_chat", sessionsAvailable: sessions.length },
      });
      return {
        type,
        label: `Started Meta-Loop for ${crew.name}`,
        summary: `Replaying ${sessions.length} recorded ${sessions.length === 1 ? "session" : "sessions"}.`,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "runs"),
      };
    }

    case "rollback_proposal": {
      const crew = findVisibleCrew(rec.crewId);
      const proposalId = typeof rec.proposalId === "string" ? rec.proposalId.trim() : "";
      if (!crew) {
        return failReceipt(
          type,
          "Rollback proposal",
          `Unknown crew "${String(rec.crewId ?? "")}".`,
          "crew_not_found",
        );
      }
      if (!canMutateCrew(crew, caller, "steer")) {
        return handleNonOwnerCrewAction(
          env,
          type,
          "Rollback proposal",
          crew,
          env.userMessage || `Roll back patch ${proposalId} on ${crew.name}`,
        );
      }
      const proposal = ctx
        .getState()
        .metaProposals.find((p) => p.id === proposalId && p.crewId === crew.id);
      if (!proposal || proposal.status !== "promoted") {
        return failReceipt(
          type,
          "Rollback proposal",
          `Promoted proposal "${proposalId}" not found for ${crew.name}.`,
          "proposal_not_found",
          crew.id,
        );
      }
      const rolled = rollbackMaterializedHarnessPatch({
        state: ctx.getState(),
        proposalId: proposal.id,
        dataDir: ctx.dataDir,
        orgModel: ctx.getOrgModel(),
      });
      ctx.setState(rolled.nextState);
      ctx.persist();
      await ctx.bus.publish({
        topic: "meta.patch.rolled_back",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { proposalId: proposal.id, source: "workspace_chat" },
      });
      return {
        type,
        label: `Rolled back ${crew.name} patch`,
        summary: `${proposal.title}${proposal.baseVersion ? ` (reverted to ${proposal.baseVersion})` : ""}`,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "runs"),
      };
    }

    default:
      return failReceipt(
        type,
        "Unsupported action",
        `Unknown action type "${type}".`,
        "unsupported_action",
      );
  }
}

export async function executeValidatedAction(
  ctx: RouteContext,
  caller: AuthenticatedSession,
  mode: WorkspaceChatMode,
  raw: unknown,
  turn?: {
    readonly userMessage?: string;
    readonly suggestedCrews?: Set<string>;
  },
): Promise<WorkspaceChatActionReceipt> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return failReceipt(
      "unknown",
      "Rejected invalid action",
      "Action payload was not an object.",
      "invalid_action",
    );
  }
  const rec = raw as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type.trim() : "unknown";

  if (mode === "inspect") {
    return failReceipt(
      type,
      "Skipped in Inspect mode",
      `Blocked "${type}" because Inspect mode is read-only. Switch to Guide or Configure to apply changes.`,
      "read_only_mode",
    );
  }

  const visibleCrews = filterStateForCaller(ctx.getState(), caller).crews;
  const env: ActionEnv = {
    ctx,
    caller,
    isAdmin: caller.role === "admin",
    userMessage: turn?.userMessage ?? "",
    suggestedCrews: turn?.suggestedCrews ?? new Set<string>(),
    findVisibleCrew: (crewId: unknown): Crew | null => {
      if (typeof crewId !== "string" || !crewId.trim()) {
        return null;
      }
      const id = crewId.trim();
      return visibleCrews.find((c) => c.id === id) ?? null;
    },
  };

  if (type === "update_org_settings") {
    return handleOrgSettingsAction(env, rec);
  }
  if (type === "resolve_inbox_item") {
    return handleResolveInboxAction(env, rec);
  }
  return handleCrewAction(env, type, rec);
}
