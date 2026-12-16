import { join } from "node:path";
import {
  type AutonomyTier,
  type Crew,
  type CrewStatus,
  type FleetProgramTrigger,
  type HorizonWorkbenchState,
  type SessionRecord,
  type TraceEvent,
  addGuardrail,
  addNudge,
  crewStatus,
  removeGuardrail,
  updateCrewSettings,
} from "@horizon/core";
import { DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import { utcDayStartMs, utcMonthStartMs } from "@horizon/runtime";
import { readBacklog, recordOutcomeEntry } from "./crew-backlog.js";
import { crewSlug, rollbackMaterializedHarnessPatch } from "./daemon-helpers.js";
import type { LiveRunSnapshot } from "./daemon.js";
import { readFleetTopology } from "./fleet-topology-store.js";
import {
  type OrgModelConfig,
  type ReasoningEffort,
  invokeOrgModel,
  resolveFleetModels,
} from "./llm-adapter.js";
import type { RouteContext } from "./routes/context.js";
import { resolveInboxItemServerSide } from "./routes/org.js";
import {
  extractFirstJsonObject,
  readCrewMemory,
  readCrewPlan,
  trimClean,
} from "./runner-helpers.js";
import { type AuthenticatedSession, filterStateForCaller } from "./sessions.js";

export type WorkspaceChatMode = "inspect" | "guide" | "configure";

export interface WorkspaceChatHistoryTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface WorkspaceChatAttachment {
  readonly name: string;
  readonly content: string;
  readonly truncated?: boolean;
}

export interface WorkspaceChatRequest {
  readonly message: string;
  readonly crewId?: string | null;
  readonly mode?: WorkspaceChatMode;
  readonly history?: readonly WorkspaceChatHistoryTurn[];
  readonly attachments?: readonly WorkspaceChatAttachment[];
}

export type WorkspaceChatAction =
  | { readonly type: "nudge_crew"; readonly crewId: string; readonly text: string }
  | {
      readonly type: "update_crew_status";
      readonly crewId: string;
      readonly status: "active" | "dry-run" | "paused";
    }
  | {
      readonly type: "update_crew_autonomy";
      readonly crewId: string;
      readonly autonomy: AutonomyTier;
    }
  | {
      readonly type: "update_crew_budget";
      readonly crewId: string;
      readonly dailyBudgetUsd: number;
    }
  | { readonly type: "add_crew_guardrail"; readonly crewId: string; readonly rule: string }
  | { readonly type: "remove_crew_guardrail"; readonly crewId: string; readonly rule: string }
  | { readonly type: "trigger_crew_run"; readonly crewId: string; readonly reason?: string }
  | { readonly type: "trigger_meta_loop"; readonly crewId: string }
  | {
      readonly type: "rollback_proposal";
      readonly crewId: string;
      readonly proposalId: string;
    }
  | {
      readonly type: "update_org_settings";
      readonly monthlyCapUsd?: number;
      readonly model?: string;
      readonly reasoningEffort?: ReasoningEffort;
      readonly speedMode?: "standard" | "fast";
      readonly defaultSandboxPoolId?: string;
    }
  | {
      readonly type: "resolve_inbox_item";
      readonly itemId: string;
      readonly decision: "approve" | "decline";
      readonly note?: string;
    };

export interface WorkspaceChatActionReceipt {
  readonly type: string;
  readonly label: string;
  readonly summary: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly crewId?: string;
  readonly route?: string;
}

export interface WorkspaceChatReference {
  readonly label: string;
  readonly route: string;
}

export interface WorkspaceChatSnapshotSummary {
  readonly scope: "workspace" | "crew";
  readonly crewId: string | null;
  readonly crewName?: string;
  readonly crewsTotal: number;
  readonly runningCrews: number;
  readonly spentTodayUsd: number;
  readonly spentThisMonthUsd: number;
  readonly monthlyCapUsd: number;
  readonly openInboxCount: number;
  readonly pendingProposalsCount: number;
  readonly capturedAtMs: number;
}

export interface SnapshotToolCall {
  readonly tool: string;
  readonly target?: string;
  readonly ok: boolean;
  readonly durationMs?: number;
}

export interface SnapshotSessionSummary {
  readonly sessionId: string;
  readonly status: "passed" | "failed" | "running";
  readonly durationMs: number;
  readonly costUsd: number;
  readonly outcome?: string;
  readonly error?: string;
  readonly recentToolCalls: readonly SnapshotToolCall[];
}

export interface SnapshotLiveWorker {
  readonly workerId: string;
  readonly role: string;
  readonly mode: string;
  readonly depth: number;
  readonly status: "running" | "completed" | "failed";
  readonly elapsedSec: number;
  readonly taskPreview?: string;
  readonly summary?: string;
  readonly verdict?: "pass" | "fail";
}

export interface SnapshotLiveRun {
  readonly runId: string;
  readonly currentStep: number;
  readonly maxSteps: number;
  readonly elapsedSec: number;
  readonly activePhase: string;
  readonly workers: readonly SnapshotLiveWorker[];
  readonly recentTraceEvents: readonly string[];
}

export interface SnapshotWorkItem {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly owner?: string;
  readonly blockers: readonly string[];
  readonly latestEvidence?: string;
  readonly prUrl?: string;
}

export interface SnapshotProgram {
  readonly id: string;
  readonly path: string;
  readonly kind: "script" | "program";
  readonly trigger: string;
  readonly status: string;
  readonly runCount: number;
  readonly lastError?: string;
}

export interface SnapshotCrewDetail {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "dry-run" | "paused";
  readonly autonomy: AutonomyTier;
  readonly harnessVersion: string;
  readonly dailyBudgetUsd: number;
  readonly spentTodayUsd: number;
  readonly sandboxPoolId: string;
  readonly goalHeadline: string;
  readonly progressSummary?: string;
  readonly nextStep?: string;
  readonly kpis: readonly {
    readonly label: string;
    readonly current: string;
    readonly target: string;
    readonly status: string;
  }[];
  readonly guardrails: readonly string[];
  readonly pausedGuardrails: readonly string[];
  readonly activeSteeringNudges: readonly string[];
  readonly liveRun: SnapshotLiveRun | null;
  readonly recentSessions: readonly SnapshotSessionSummary[];
  readonly planMd: string;
  readonly memoryMd: string;
  readonly workItems: readonly SnapshotWorkItem[];
  readonly persistentAgents: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly mode: string;
    readonly modelTier: string;
    readonly status: string;
  }[];
  readonly programs: readonly SnapshotProgram[];
}

export interface WorkspaceChatSnapshot {
  readonly capturedAtMs: number;
  readonly orgName: string;
  readonly scopedCrewId: string | null;
  readonly spentTodayTotalUsd: number;
  readonly spentThisMonthUsd: number;
  readonly monthlyCapUsd: number;
  readonly activeModel: {
    readonly provider: OrgModelConfig["provider"];
    readonly mode: OrgModelConfig["mode"];
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly speedMode?: "standard" | "fast";
  };
  readonly defaultSandboxPoolId: string;
  readonly sandboxPools: readonly {
    readonly id: string;
    readonly name: string;
    readonly provider: string;
    readonly status: string;
    readonly capacityUsed: number;
    readonly capacityMax: number;
  }[];
  readonly openInbox: readonly {
    readonly id: string;
    readonly crewId: string;
    readonly crewName: string;
    readonly title: string;
    readonly kind: string;
    readonly guardrail?: string;
    readonly createdAt: string;
    readonly summary: string;
  }[];
  readonly metaProposals: readonly {
    readonly id: string;
    readonly crewId: string;
    readonly title: string;
    readonly status: string;
    readonly verdict: string;
    readonly targetFiles: readonly string[];
  }[];
  readonly orgConnectors: readonly {
    readonly id: string;
    readonly account?: string;
  }[];
  readonly mcpServers: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly toolCount: number;
  }[];
  readonly personalConnectors: readonly {
    readonly provider: string;
    readonly email?: string;
    readonly label?: string;
    readonly services: readonly string[];
  }[];
  readonly crews: readonly SnapshotCrewDetail[];
  readonly summary: WorkspaceChatSnapshotSummary;
}

export type WorkspaceChatResult =
  | {
      readonly ok: true;
      readonly reply: string;
      readonly mode: WorkspaceChatMode;
      readonly crewId: string | null;
      readonly model: string;
      readonly executedActions: readonly WorkspaceChatActionReceipt[];
      readonly references: readonly WorkspaceChatReference[];
      readonly snapshotSummary: WorkspaceChatSnapshotSummary;
      readonly updatedState?: HorizonWorkbenchState;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: "llm_unavailable" | "llm_error" | "crew_not_found";
      readonly message: string;
      readonly mode: WorkspaceChatMode;
      readonly crewId: string | null;
      readonly executedActions: readonly WorkspaceChatActionReceipt[];
      readonly references: readonly WorkspaceChatReference[];
      readonly snapshotSummary: WorkspaceChatSnapshotSummary;
    };

export const MAX_CHAT_ATTACHMENTS = 5;
export const MAX_CHAT_ATTACHMENT_BYTES = 24 * 1024;
const MAX_CHAT_HISTORY_TURNS = 16;

const VALID_AUTONOMY = new Set<AutonomyTier>(["shadow", "propose", "guarded", "autonomous"]);
const VALID_EFFORT = new Set<ReasoningEffort>(["low", "medium", "high", "xhigh", "max"]);
const VALID_SPEED = new Set<"standard" | "fast">(["standard", "fast"]);

export function sanitizeWorkspaceChatAttachments(raw: unknown): readonly WorkspaceChatAttachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkspaceChatAttachment[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_CHAT_ATTACHMENTS) {
      break;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 120) : "";
    const content = typeof rec.content === "string" ? rec.content : "";
    if (!name) {
      continue;
    }
    const buf = Buffer.from(content, "utf8");
    if (buf.byteLength > MAX_CHAT_ATTACHMENT_BYTES) {
      out.push({
        name,
        content: buf.subarray(0, MAX_CHAT_ATTACHMENT_BYTES).toString("utf8"),
        truncated: true,
      });
    } else {
      out.push({ name, content });
    }
  }
  return out;
}

export function sanitizeWorkspaceChatHistory(raw: unknown): readonly WorkspaceChatHistoryTurn[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkspaceChatHistoryTurn[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const role = rec.role === "user" || rec.role === "assistant" ? rec.role : null;
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    if (!role || !content) {
      continue;
    }
    out.push({ role, content: content.slice(0, 6_000) });
  }
  return out.slice(-MAX_CHAT_HISTORY_TURNS);
}

function toWireStatus(status: CrewStatus): "active" | "dry-run" | "paused" {
  return status === "dry_run" ? "dry-run" : status;
}

function parseCoreStatus(raw: unknown): CrewStatus | null {
  if (raw === "active" || raw === "paused") {
    return raw;
  }
  if (raw === "dry-run" || raw === "dry_run") {
    return "dry_run";
  }
  return null;
}

function extractToolTarget(args: Readonly<Record<string, unknown>>): string | undefined {
  const targetKeys = [
    "path",
    "filePath",
    "repo",
    "repository",
    "url",
    "channel",
    "id",
    "itemId",
    "prNumber",
    "issueNumber",
    "query",
    "command",
    "name",
    "to",
    "email",
    "title",
  ] as const;
  for (const key of targetKeys) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      return trimClean(val, 80);
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return `${key}=${val}`;
    }
  }
  return undefined;
}

function isToolResultOk(result: unknown): { readonly ok: boolean; readonly error?: string } {
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    if (typeof rec.ok === "boolean") {
      const err =
        !rec.ok && typeof rec.error === "string" && rec.error.trim()
          ? trimClean(rec.error, 140)
          : !rec.ok && typeof rec.message === "string" && rec.message.trim()
            ? trimClean(rec.message, 140)
            : undefined;
      return err ? { ok: rec.ok, error: err } : { ok: rec.ok };
    }
    if (typeof rec.error === "string" && rec.error.trim()) {
      return { ok: false, error: trimClean(rec.error, 140) };
    }
  }
  return { ok: true };
}

function summarizeToolEvent(evt: Extract<TraceEvent, { kind: "tool_call" }>): SnapshotToolCall {
  const target = extractToolTarget(evt.args);
  const verdict = isToolResultOk(evt.result);
  return {
    tool: evt.tool,
    ...(target ? { target } : {}),
    ok: verdict.ok,
    ...(typeof evt.durationMs === "number" && Number.isFinite(evt.durationMs)
      ? { durationMs: evt.durationMs }
      : {}),
  };
}

function summarizeTraceEventLine(evt: TraceEvent): string | null {
  if (evt.kind === "tool_call") {
    const tc = summarizeToolEvent(evt);
    const dur = tc.durationMs !== undefined ? ` (${tc.durationMs}ms)` : "";
    const tgt = tc.target ? ` [${tc.target}]` : "";
    return `tool ${tc.tool}${tgt} -> ${tc.ok ? "ok" : "error"}${dur}`;
  }
  if (evt.kind === "worker_status") {
    const detail = evt.summary
      ? trimClean(evt.summary, 120)
      : evt.taskPreview
        ? trimClean(evt.taskPreview, 100)
        : "";
    const verdict = evt.verdict ? ` [${evt.verdict}]` : "";
    return `worker ${evt.role} (${evt.mode}, d${evt.depth}) ${evt.status}${verdict}${detail ? `: ${detail}` : ""}`;
  }
  if (evt.kind === "inbound_trigger") {
    return `trigger ${evt.topic} from ${evt.actor}`;
  }
  if (evt.kind === "decision") {
    return `decision (${evt.outcome ?? evt.plane}): ${trimClean(evt.summary, 140)}`;
  }
  if (evt.kind === "llm_turn") {
    return `llm ${evt.model} ($${evt.costUsd.toFixed(4)}, ${evt.durationMs}ms)`;
  }
  return null;
}

function summarizeSessionRecord(session: SessionRecord): SnapshotSessionSummary {
  let lastAtMs = session.startedAtMs;
  let sumDurationMs = 0;
  let costUsd = 0;
  let firstError: string | undefined;
  const toolCalls: SnapshotToolCall[] = [];

  for (const evt of session.events) {
    if (evt.atMs > lastAtMs) {
      lastAtMs = evt.atMs;
    }
    if (evt.kind === "llm_turn") {
      sumDurationMs += evt.durationMs;
      costUsd += evt.costUsd;
    } else if (evt.kind === "tool_call") {
      if (typeof evt.durationMs === "number") {
        sumDurationMs += evt.durationMs;
      }
      const tc = summarizeToolEvent(evt);
      toolCalls.push(tc);
      if (!tc.ok && !firstError) {
        firstError = isToolResultOk(evt.result).error ?? `${evt.tool} failed`;
      }
    } else if (evt.kind === "worker_status") {
      if (typeof evt.costUsd === "number") {
        costUsd += evt.costUsd;
      }
      if (evt.status === "failed" && !firstError && evt.summary) {
        firstError = trimClean(evt.summary, 140);
      }
    }
  }

  const wallDurationMs = Math.max(0, lastAtMs - session.startedAtMs);
  const durationMs = wallDurationMs > 0 ? wallDurationMs : sumDurationMs;
  const passed = session.outcome ? session.outcome.passed : true;
  const status: SnapshotSessionSummary["status"] = passed ? "passed" : "failed";
  const outcome = session.outcome?.summary ? trimClean(session.outcome.summary, 180) : undefined;
  const error = !passed ? (firstError ?? outcome) : undefined;

  return {
    sessionId: session.sessionId,
    status,
    durationMs,
    costUsd: Number(costUsd.toFixed(4)),
    ...(outcome ? { outcome } : {}),
    ...(error ? { error } : {}),
    recentToolCalls: toolCalls.slice(-6),
  };
}

function formatProgramTrigger(triggers: readonly FleetProgramTrigger[] | undefined): string {
  if (!triggers || triggers.length === 0) {
    return "manual";
  }
  return triggers
    .map((t) => {
      if (t.kind === "schedule") {
        return `every ${t.intervalSec}s`;
      }
      if (t.kind === "event") {
        return `event:${t.topic}`;
      }
      if (t.kind === "work_item_stage") {
        return `stage:${t.stage}`;
      }
      return "manual";
    })
    .join(", ");
}

function buildLiveRunSection(live: LiveRunSnapshot | null, nowMs: number): SnapshotLiveRun | null {
  if (!live) {
    return null;
  }
  return {
    runId: live.runId,
    currentStep: live.currentStep,
    maxSteps: live.maxSteps,
    elapsedSec: Math.max(0, Math.round((nowMs - live.startedAtMs) / 1000)),
    activePhase: live.lastProgressLabel,
    workers: live.workers.map((w) => ({
      workerId: w.workerId,
      role: w.role,
      mode: w.mode,
      depth: w.depth,
      status: w.status,
      elapsedSec: Math.max(0, Math.round((nowMs - w.updatedAtMs) / 1000)),
      ...(w.taskPreview ? { taskPreview: trimClean(w.taskPreview, 120) } : {}),
      ...(w.summary ? { summary: trimClean(w.summary, 140) } : {}),
      ...(w.verdict ? { verdict: w.verdict } : {}),
    })),
    recentTraceEvents: live.recentEvents
      .map(summarizeTraceEventLine)
      .filter((line): line is string => Boolean(line))
      .slice(-14),
  };
}

/**
 * Assembles an exact ground-truth live snapshot of the workspace (or a single crew)
 * from the runtime store, live daemon runs, persisted sessions, disk workspace files
 * (`PLAN.md`, `MEMORY.md`, `BACKLOG.json`, `fleet.json`), spend ledger, Inbox,
 * Meta-Loop proposals, and connected org/personal connectors.
 */
export function buildWorkspaceChatSnapshot(
  ctx: RouteContext,
  opts: {
    readonly crewId?: string | null;
    readonly caller: AuthenticatedSession;
  },
): WorkspaceChatSnapshot {
  const nowMs = ctx.nowMs();
  const dayStart = utcDayStartMs(nowMs);
  const monthStart = utcMonthStartMs(nowMs);
  const state = filterStateForCaller(ctx.getState(), opts.caller);
  const orgModel = ctx.getOrgModel();
  const scopedCrewId = opts.crewId?.trim() || null;
  const scoped = Boolean(scopedCrewId);
  const targetCrews = scopedCrewId ? state.crews.filter((c) => c.id === scopedCrewId) : state.crews;

  const sessionLimit = scoped ? 5 : 2;
  const workItemLimit = scoped ? 15 : 6;
  const planLimit = scoped ? 3_000 : 900;
  const memoryLimit = scoped ? 2_400 : 700;

  let runningCrews = 0;
  for (const crew of state.crews) {
    if (
      ctx.daemon.getLiveRunSnapshot(crew.id) !== null ||
      state.workingNow.some((w) => w.crewId === crew.id)
    ) {
      runningCrews += 1;
    }
  }

  const crews: SnapshotCrewDetail[] = targetCrews.map((crew) => {
    const crewDir = join(ctx.dataDir, "crews", crewSlug(crew.id));
    const liveSnap = ctx.daemon.getLiveRunSnapshot(crew.id);
    const liveRun = buildLiveRunSection(liveSnap, nowMs);

    const allSessions = ctx.daemon.listSessions(crew.id);
    const completedSessions = allSessions
      .filter((s) => !liveSnap || s.sessionId !== liveSnap.runId)
      .slice(-sessionLimit)
      .map(summarizeSessionRecord);

    const planMd = readCrewPlan(crewDir).slice(0, planLimit);
    const memoryMd = readCrewMemory(crewDir).slice(0, memoryLimit);
    const backlog = readBacklog(crewDir).slice(0, workItemLimit);
    const topology = readFleetTopology(crewDir) ?? crew.fleet?.topology ?? null;
    const ownerByStage = new Map<string, string>();
    if (topology) {
      for (const route of topology.routes) {
        if (route.trigger.kind === "stage") {
          ownerByStage.set(route.trigger.stage, route.targetId);
        }
      }
    }

    const workItems: SnapshotWorkItem[] = backlog.map((item) => {
      const blockers = [item.blocker, item.waitingOn].filter((b): b is string =>
        Boolean(b?.trim()),
      );
      const latestEvidence =
        item.verificationReceipts.at(-1)?.summary ??
        item.deliveryReceipts.at(-1)?.summary ??
        item.evidence.at(-1);
      const owner = ownerByStage.get(item.status);
      return {
        id: item.id,
        title: item.title,
        stage: item.status,
        ...(owner ? { owner } : {}),
        blockers,
        ...(latestEvidence ? { latestEvidence: trimClean(latestEvidence, 160) } : {}),
        ...(item.prUrl ? { prUrl: item.prUrl } : {}),
      };
    });

    const persistentAgents = (topology?.agents ?? []).map((a) => ({
      id: a.id,
      name: a.name,
      role: a.role,
      mode: a.mode,
      modelTier: a.modelTier,
      status: a.status,
    }));

    const programs: SnapshotProgram[] = (crew.fleet?.scripts ?? []).map((s) => ({
      id: s.id,
      path: s.path,
      kind: s.kind ?? "script",
      trigger: formatProgramTrigger(s.triggers),
      status: s.health?.lastStatus ?? "idle",
      runCount: s.health?.totalRuns ?? s.runsLast7d,
      ...(s.health?.lastError ? { lastError: trimClean(s.health.lastError, 140) } : {}),
    }));

    const kpis = crew.responsibilities.flatMap((r) =>
      r.metrics.map((m) => ({
        label: m.label,
        current: m.current,
        target: m.target,
        status: m.status,
      })),
    );

    const spentTodayUsd = ctx.store.spentSince(crew.id, dayStart);

    return {
      id: crew.id,
      name: crew.name,
      status: toWireStatus(crewStatus(crew)),
      autonomy: crew.autonomy,
      harnessVersion: crew.harnessVersion,
      dailyBudgetUsd: crew.dailyBudgetUsd ?? 25,
      spentTodayUsd,
      sandboxPoolId: crew.sandboxPoolId,
      goalHeadline: crew.goal?.headline ?? crew.summary,
      ...(crew.goal?.progressSummary ? { progressSummary: crew.goal.progressSummary } : {}),
      ...(crew.goal?.nextStep ? { nextStep: crew.goal.nextStep } : {}),
      kpis,
      guardrails: crew.guardrails ?? [],
      pausedGuardrails: crew.pausedGuardrails ?? [],
      activeSteeringNudges: crew.nudges ?? [],
      liveRun,
      recentSessions: completedSessions,
      planMd,
      memoryMd,
      workItems,
      persistentAgents,
      programs,
    };
  });

  const openInbox = state.inbox
    .filter((i) => i.status === "open" && (!scopedCrewId || i.crewId === scopedCrewId))
    .slice(0, 20)
    .map((i) => ({
      id: i.id,
      crewId: i.crewId,
      crewName: i.crewName,
      title: i.title,
      kind: i.category,
      ...(i.pausedBy ? { guardrail: i.pausedBy } : {}),
      createdAt: i.createdAt,
      summary: trimClean(i.summary, 180),
    }));

  const metaProposals = state.metaProposals
    .filter((p) => !scopedCrewId || p.crewId === scopedCrewId)
    .slice(0, 12)
    .map((p) => ({
      id: p.id,
      crewId: p.crewId,
      title: p.title,
      status: p.status,
      verdict:
        p.gateDecision?.outcome ??
        (p.replayVerdict
          ? `target ${Math.round(p.replayVerdict.targetPassRate * 100)}%, guard ${Math.round(p.replayVerdict.guardPassRate * 100)}%`
          : p.status),
      targetFiles: [p.targetPath, ...(p.companionFiles?.map((f) => f.path) ?? [])],
    }));

  const connectorAccounts = ctx.getConnectorAccounts();
  const orgConnectors = DEFAULT_CONNECTOR_REGISTRY.ids()
    .filter((id) => Boolean(ctx.secretVault.getNamed(id)))
    .map((id) => ({
      id,
      ...(connectorAccounts[id] ? { account: connectorAccounts[id] } : {}),
    }));

  const mcpServers = ctx.getMcpServers().map((s) => ({
    id: s.id,
    name: s.name,
    status: s.status,
    toolCount: s.tools.length,
  }));

  const personalConnectors: {
    readonly provider: string;
    readonly email?: string;
    readonly label?: string;
    readonly services: readonly string[];
  }[] = [];
  for (const provider of ctx.oauthManager.listProviders("personal", opts.caller.userId)) {
    for (const acct of provider.accounts) {
      personalConnectors.push({
        provider: provider.displayName,
        email: acct.email,
        ...(acct.label ? { label: acct.label } : {}),
        services: acct.services,
      });
    }
  }
  const personalMap = ctx.getPersonalConnectorAccounts(opts.caller.userId);
  for (const id of DEFAULT_CONNECTOR_REGISTRY.ids()) {
    if (ctx.secretVault.getNamed(`personal:${opts.caller.userId}:${id}`)) {
      personalConnectors.push({
        provider: id,
        ...(personalMap[id] ? { email: personalMap[id] } : {}),
        services: [id],
      });
    }
  }

  const spentTodayTotalUsd = ctx.store.spentTotalSince(dayStart);
  const spentThisMonthUsd = ctx.store.spentTotalSince(monthStart);
  const totalOpenInbox = state.inbox.filter((i) => i.status === "open").length;
  const pendingProposalsCount = state.metaProposals.filter(
    (p) => p.status === "needs_review" || p.status === "ready_to_promote",
  ).length;
  const scopedCrew = scopedCrewId ? state.crews.find((c) => c.id === scopedCrewId) : undefined;

  const summary: WorkspaceChatSnapshotSummary = {
    scope: scopedCrewId ? "crew" : "workspace",
    crewId: scopedCrewId,
    ...(scopedCrew ? { crewName: scopedCrew.name } : {}),
    crewsTotal: state.crews.length,
    runningCrews,
    spentTodayUsd: scopedCrewId ? ctx.store.spentSince(scopedCrewId, dayStart) : spentTodayTotalUsd,
    spentThisMonthUsd,
    monthlyCapUsd: orgModel.monthlyCapUsd,
    openInboxCount: totalOpenInbox,
    pendingProposalsCount,
    capturedAtMs: nowMs,
  };

  return {
    capturedAtMs: nowMs,
    orgName: ctx.getOrgMeta().orgName || state.orgName,
    scopedCrewId,
    spentTodayTotalUsd,
    spentThisMonthUsd,
    monthlyCapUsd: orgModel.monthlyCapUsd,
    activeModel: {
      provider: orgModel.provider,
      mode: orgModel.mode,
      ...(orgModel.model ? { model: orgModel.model } : {}),
      ...(orgModel.reasoningEffort ? { reasoningEffort: orgModel.reasoningEffort } : {}),
      ...(orgModel.speedMode ? { speedMode: orgModel.speedMode } : {}),
    },
    defaultSandboxPoolId: state.defaultSandboxPoolId,
    sandboxPools: state.sandboxPools.map((p) => ({
      id: p.id,
      name: p.name,
      provider: p.provider,
      status: p.status,
      capacityUsed: p.capacityUsed,
      capacityMax: p.capacityMax,
    })),
    openInbox,
    metaProposals,
    orgConnectors,
    mcpServers,
    personalConnectors,
    crews,
    summary,
  };
}

function renderSnapshotPrompt(snapshot: WorkspaceChatSnapshot): string {
  const lines: string[] = [
    `# LIVE HORIZON WORKSPACE SNAPSHOT (${snapshot.orgName})`,
    `Scope: ${snapshot.scopedCrewId ? `Single crew (${snapshot.scopedCrewId})` : `Entire workspace (${snapshot.crews.length} crews)`}`,
    `Org spend: $${snapshot.spentTodayTotalUsd.toFixed(2)} today | $${snapshot.spentThisMonthUsd.toFixed(2)} this month / $${snapshot.monthlyCapUsd.toFixed(0)} monthly cap`,
    `Active org model: ${snapshot.activeModel.provider}/${snapshot.activeModel.model ?? "default"} (mode=${snapshot.activeModel.mode}, reasoning=${snapshot.activeModel.reasoningEffort ?? "default"}, speed=${snapshot.activeModel.speedMode ?? "standard"})`,
    `Default sandbox pool: ${snapshot.defaultSandboxPoolId}`,
    `Sandbox pools: ${snapshot.sandboxPools.map((p) => `${p.id} (${p.name}, ${p.provider}, ${p.status}, ${p.capacityUsed}/${p.capacityMax})`).join("; ") || "None"}`,
    `Connected Org connectors: ${snapshot.orgConnectors.map((c) => (c.account ? `${c.id} (${c.account})` : c.id)).join(", ") || "None"}`,
    `Connected MCP servers: ${snapshot.mcpServers.map((s) => `${s.name} (${s.status}, ${s.toolCount} tools)`).join(", ") || "None"}`,
    `Connected Personal connectors (active user): ${snapshot.personalConnectors.map((p) => `${p.provider}${p.email ? ` ${p.email}` : ""}${p.label ? ` [${p.label}]` : ""} (${p.services.join(",")})`).join("; ") || "None"}`,
  ];

  if (snapshot.openInbox.length > 0) {
    lines.push(
      "",
      `## OPEN INBOX ITEMS (${snapshot.openInbox.length})`,
      ...snapshot.openInbox.map(
        (i) =>
          `- id=${i.id} | crew=${i.crewId} (${i.crewName}) | kind=${i.kind} | created=${i.createdAt}${i.guardrail ? ` | guardrail="${i.guardrail}"` : ""} | title="${i.title}" — ${i.summary}`,
      ),
    );
  } else {
    lines.push("", "## OPEN INBOX ITEMS\nNone.");
  }

  if (snapshot.metaProposals.length > 0) {
    lines.push(
      "",
      `## META-LOOP PROPOSALS (${snapshot.metaProposals.length})`,
      ...snapshot.metaProposals.map(
        (p) =>
          `- id=${p.id} | crew=${p.crewId} | status=${p.status} | verdict=${p.verdict} | files=${p.targetFiles.join(", ")} | title="${p.title}"`,
      ),
    );
  }

  for (const crew of snapshot.crews) {
    lines.push(
      "",
      `## CREW: ${crew.name} (id=${crew.id})`,
      `- Status: ${crew.status} | Autonomy: ${crew.autonomy} | Harness: ${crew.harnessVersion} | Sandbox: ${crew.sandboxPoolId}`,
      `- Spend today (ledger): $${crew.spentTodayUsd.toFixed(2)} / $${crew.dailyBudgetUsd.toFixed(2)} daily budget`,
      `- Goal: ${crew.goalHeadline}`,
      ...(crew.progressSummary ? [`- Progress: ${crew.progressSummary}`] : []),
      ...(crew.nextStep ? [`- Next step: ${crew.nextStep}`] : []),
      `- Steering nudges: ${crew.activeSteeringNudges.join(" | ") || "None"}`,
      `- Guardrails: ${crew.guardrails.join(" | ") || "None"}`,
    );
    if (crew.kpis.length > 0) {
      lines.push(
        `- KPIs: ${crew.kpis.map((k) => `${k.label}=${k.current} (target ${k.target}, ${k.status})`).join("; ")}`,
      );
    }
    if (crew.liveRun) {
      lines.push(
        `- LIVE ACTIVE RUN: runId=${crew.liveRun.runId}, step=${crew.liveRun.currentStep}/${crew.liveRun.maxSteps}, elapsed=${crew.liveRun.elapsedSec}s, phase="${crew.liveRun.activePhase}"`,
      );
      if (crew.liveRun.workers.length > 0) {
        lines.push(
          "  Live delegated workers:",
          ...crew.liveRun.workers.map(
            (w) =>
              `  - ${w.role} (${w.mode}, d${w.depth}): ${w.status}, updated ${w.elapsedSec}s ago${w.verdict ? ` [${w.verdict}]` : ""}${w.summary ? ` — ${w.summary}` : w.taskPreview ? ` — ${w.taskPreview}` : ""}`,
          ),
        );
      }
      if (crew.liveRun.recentTraceEvents.length > 0) {
        lines.push(
          "  Recent live trace events:",
          ...crew.liveRun.recentTraceEvents.map((e) => `  - ${e}`),
        );
      }
    } else {
      lines.push("- LIVE ACTIVE RUN: Idle (no run in flight).");
    }

    if (crew.recentSessions.length > 0) {
      lines.push(
        "- Recent sessions:",
        ...crew.recentSessions.map((s) => {
          const tools = s.recentToolCalls
            .map(
              (t) =>
                `${t.tool}${t.target ? `(${t.target})` : ""}:${t.ok ? "ok" : "err"}${t.durationMs !== undefined ? `/${t.durationMs}ms` : ""}`,
            )
            .join(", ");
          return `  - ${s.sessionId} [${s.status}, ${s.durationMs}ms, $${s.costUsd.toFixed(4)}]${s.outcome ? ` outcome="${s.outcome}"` : ""}${s.error ? ` error="${s.error}"` : ""}${tools ? ` tools=[${tools}]` : ""}`;
        }),
      );
    }
    if (crew.workItems.length > 0) {
      lines.push(
        "- BACKLOG.json WorkItems:",
        ...crew.workItems.map(
          (w) =>
            `  - ${w.id} [${w.stage}] "${w.title}"${w.owner ? ` owner=${w.owner}` : ""}${w.blockers.length > 0 ? ` blockers=[${w.blockers.join("; ")}]` : ""}${w.latestEvidence ? ` evidence="${w.latestEvidence}"` : ""}${w.prUrl ? ` pr=${w.prUrl}` : ""}`,
        ),
      );
    }
    if (crew.persistentAgents.length > 0) {
      lines.push(
        `- Persistent fleet.json agents: ${crew.persistentAgents.map((a) => `${a.id} (${a.name}, ${a.mode}, ${a.modelTier}, ${a.status})`).join("; ")}`,
      );
    }
    if (crew.programs.length > 0) {
      lines.push(
        `- $0 FleetPrograms & scripts: ${crew.programs.map((p) => `${p.path} [${p.kind}, trigger=${p.trigger}, status=${p.status}, runs=${p.runCount}${p.lastError ? `, err="${p.lastError}"` : ""}]`).join("; ")}`,
      );
    }
    if (crew.planMd.trim()) {
      lines.push(`- PLAN.md:\n${crew.planMd}`);
    }
    if (crew.memoryMd.trim()) {
      lines.push(`- MEMORY.md:\n${crew.memoryMd}`);
    }
  }

  return lines.join("\n");
}

function buildSystemPrompt(mode: WorkspaceChatMode, snapshot: WorkspaceChatSnapshot): string {
  const modeGuidance =
    mode === "inspect"
      ? 'MODE: INSPECT (STRICTLY READ-ONLY). Do NOT propose any state-mutating actions — always return `"actions": []`. Answer thoroughly using exact facts from the snapshot below.'
      : mode === "guide"
        ? "MODE: GUIDE. You may inspect live state AND propose validated operational actions (steering nudges, triggering runs, updating crew status, resolving open Inbox items, triggering Meta-Loops, or other requested crew actions) ONLY when explicitly asked by the user."
        : "MODE: CONFIGURE. You may inspect live state AND propose validated configuration/operational actions (budgets, autonomy, guardrails, status, nudges, Meta-Loop rollback, org settings, Inbox resolution) ONLY when explicitly asked by the user.";

  return [
    "You are Horizon Command Chat — the authoritative live workspace assistant for Horizon.",
    modeGuidance,
    "Ground every answer strictly in the live snapshot below. Cite exact run IDs, step numbers, tool calls, WorkItem IDs, dollar spend amounts, and Inbox item IDs. Never invent status, runs, metrics, or files.",
    "",
    "Supported action objects (ONLY include in `actions` when the user explicitly requests a change and mode is NOT inspect):",
    '- {"type":"nudge_crew","crewId":"<existing crew id>","text":"<concise steering note>"}',
    '- {"type":"update_crew_status","crewId":"<existing crew id>","status":"active"|"dry-run"|"paused"}',
    '- {"type":"update_crew_autonomy","crewId":"<existing crew id>","autonomy":"shadow"|"propose"|"guarded"|"autonomous"}',
    '- {"type":"update_crew_budget","crewId":"<existing crew id>","dailyBudgetUsd":50}  (number > 0 and <= 10000)',
    '- {"type":"add_crew_guardrail","crewId":"<existing crew id>","rule":"<guardrail text>"}',
    '- {"type":"remove_crew_guardrail","crewId":"<existing crew id>","rule":"<exact existing guardrail text>"}',
    '- {"type":"trigger_crew_run","crewId":"<existing crew id>","reason":"optional reason"}',
    '- {"type":"trigger_meta_loop","crewId":"<existing crew id>"}',
    '- {"type":"rollback_proposal","crewId":"<existing crew id>","proposalId":"<existing promoted proposal id>"}',
    '- {"type":"update_org_settings","monthlyCapUsd":500,"model":"sonnet","reasoningEffort":"low"|"medium"|"high"|"xhigh"|"max","speedMode":"standard"|"fast","defaultSandboxPoolId":"<existing pool id>"}  (include only changed fields)',
    '- {"type":"resolve_inbox_item","itemId":"<existing open inbox item id>","decision":"approve"|"decline","note":"optional note"}',
    "",
    "Valid reference routes for `references`: `#home`, `#inbox`, `#knowledge`, `#activity`, `#settings`, `#settings/sandboxes`, `#settings/models`, `#settings/access`, `#crew/<crewId>/live`, `#crew/<crewId>/controls`, `#crew/<crewId>/runs`.",
    'Reply with strictly ONE valid JSON object: {"reply":"clear markdown answer","actions":[],"references":[{"label":"Crew Name","route":"#crew/..."}]}',
    "",
    renderSnapshotPrompt(snapshot),
  ].join("\n");
}

interface ParsedWorkspaceChatModelOutput {
  readonly reply: string;
  readonly rawActions: readonly unknown[];
  readonly references: readonly WorkspaceChatReference[];
}

function isValidReferenceRoute(route: string): boolean {
  return /^#(?:home|chat(?:\/.+)?|inbox|knowledge|activity|new-crew|settings(?:\/(?:sandboxes|models|access))?|crew\/.+)$/.test(
    route,
  );
}

function parseWorkspaceChatModelOutput(raw: string): ParsedWorkspaceChatModelOutput {
  const trimmed = raw.trim();
  const jsonText = extractFirstJsonObject(trimmed);
  if (jsonText) {
    try {
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      if (typeof parsed.reply === "string" && parsed.reply.trim()) {
        const rawActions = Array.isArray(parsed.actions) ? parsed.actions : [];
        const references: WorkspaceChatReference[] = [];
        if (Array.isArray(parsed.references)) {
          for (const entry of parsed.references) {
            if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
              continue;
            }
            const r = entry as Record<string, unknown>;
            const label = typeof r.label === "string" ? r.label.trim().slice(0, 80) : "";
            const route = typeof r.route === "string" ? r.route.trim() : "";
            if (label && isValidReferenceRoute(route)) {
              references.push({ label, route });
            }
          }
        }
        return {
          reply: parsed.reply.trim(),
          rawActions,
          references: references.slice(0, 8),
        };
      }
    } catch {
      // Fall through cleanly to plain text reply with zero actions.
    }
  }
  return { reply: trimmed, rawActions: [], references: [] };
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

async function executeValidatedAction(
  ctx: RouteContext,
  caller: AuthenticatedSession,
  mode: WorkspaceChatMode,
  raw: unknown,
): Promise<WorkspaceChatActionReceipt> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      type: "unknown",
      label: "Rejected invalid action",
      summary: "Action payload was not an object.",
      ok: false,
      error: "invalid_action",
    };
  }
  const rec = raw as Record<string, unknown>;
  const type = typeof rec.type === "string" ? rec.type.trim() : "unknown";

  if (mode === "inspect") {
    return {
      type,
      label: "Skipped in Inspect mode",
      summary: `Blocked "${type}" because Inspect mode is read-only. Switch to Guide or Configure to apply changes.`,
      ok: false,
      error: "read_only_mode",
    };
  }

  const state = ctx.getState();
  const visibleCrews = filterStateForCaller(state, caller).crews;
  const findVisibleCrew = (crewId: unknown): Crew | null => {
    if (typeof crewId !== "string" || !crewId.trim()) {
      return null;
    }
    const id = crewId.trim();
    return visibleCrews.find((c) => c.id === id) ?? null;
  };

  const canBuild = caller.role === "admin" || caller.role === "builder";
  const isAdmin = caller.role === "admin";

  switch (type) {
    case "nudge_crew": {
      const crew = findVisibleCrew(rec.crewId);
      const text = typeof rec.text === "string" ? rec.text.trim().slice(0, 500) : "";
      if (!crew) {
        return {
          type,
          label: "Nudge crew",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      if (!text) {
        return {
          type,
          label: "Nudge crew",
          summary: "Nudge text cannot be empty.",
          ok: false,
          error: "empty_nudge",
          crewId: crew.id,
        };
      }
      ctx.setState(addNudge(ctx.getState(), crew.id, text));
      ctx.persist();
      const slug = crew.id.replace(/[^a-z0-9]+/gi, "-");
      ctx.wiki.writePage(`playbooks/steering-${slug}`, {
        title: `Live Steering — ${crew.id}`,
        visibility: "org-shared",
        ownerCrew: crew.id,
        body: text,
        reason: "Steering applied via Command Chat",
      });
      recordOutcomeEntry(join(ctx.dataDir, "crews", crewSlug(crew.id)), {
        atMs: ctx.nowMs(),
        kind: "steering_correction",
        summary: text,
        actor: caller.name,
        harnessVersion: crew.harnessVersion,
      });
      const liveApplied = ctx.daemon.getLiveRunSnapshot(crew.id) !== null;
      await ctx.bus.publish({
        topic: "crew.steering.nudged",
        sourcePrincipal: `user/${caller.userId}`,
        targetScope: crew.id,
        payload: { text, liveApplied, source: "workspace_chat" },
      });
      if (!liveApplied) {
        ctx.daemon.wake(crew.id);
      }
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
      if (!canBuild) {
        return {
          type,
          label: "Update crew status",
          summary: "Admin or Crew Builder role required to change crew status.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      const nextStatus = parseCoreStatus(rec.status);
      if (!crew) {
        return {
          type,
          label: "Update crew status",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      if (!nextStatus) {
        return {
          type,
          label: "Update crew status",
          summary: `Invalid status "${String(rec.status ?? "")}". Must be active, dry-run, or paused.`,
          ok: false,
          error: "invalid_status",
          crewId: crew.id,
        };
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
        ctx.daemon.wake(crew.id);
      }
      const wireNext = toWireStatus(nextStatus);
      return {
        type,
        label: `Updated ${crew.name} status`,
        summary: `${prevStatus} → ${wireNext}`,
        ok: true,
        crewId: crew.id,
        route: crewRoute(crew.id, "live"),
      };
    }

    case "update_crew_autonomy": {
      if (!canBuild) {
        return {
          type,
          label: "Update crew autonomy",
          summary: "Admin or Crew Builder role required to change autonomy tier.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      const autonomy =
        typeof rec.autonomy === "string" && VALID_AUTONOMY.has(rec.autonomy as AutonomyTier)
          ? (rec.autonomy as AutonomyTier)
          : null;
      if (!crew) {
        return {
          type,
          label: "Update crew autonomy",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      if (!autonomy) {
        return {
          type,
          label: "Update crew autonomy",
          summary: `Invalid autonomy tier "${String(rec.autonomy ?? "")}".`,
          ok: false,
          error: "invalid_autonomy",
          crewId: crew.id,
        };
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
      if (!canBuild) {
        return {
          type,
          label: "Update daily budget",
          summary: "Admin or Crew Builder role required to change daily budgets.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      const amount = rec.dailyBudgetUsd;
      if (!crew) {
        return {
          type,
          label: "Update daily budget",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      if (
        typeof amount !== "number" ||
        !Number.isFinite(amount) ||
        amount <= 0 ||
        amount > 10_000
      ) {
        return {
          type,
          label: "Update daily budget",
          summary: "Daily budget must be a finite number greater than $0 and at most $10,000.",
          ok: false,
          error: "invalid_budget",
          crewId: crew.id,
        };
      }
      const prev = crew.dailyBudgetUsd ?? 25;
      const nextBudget = Number(amount.toFixed(2));
      ctx.setState(updateCrewSettings(ctx.getState(), crew.id, { dailyBudgetUsd: nextBudget }));
      ctx.persist();
      if (nextBudget > (crew.spentTodayUsd ?? 0) && crewStatus(crew) !== "paused") {
        ctx.daemon.wake(crew.id);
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
      if (!canBuild) {
        return {
          type,
          label: "Add guardrail",
          summary: "Admin or Crew Builder role required to edit guardrails.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      const rule = typeof rec.rule === "string" ? rec.rule.trim().slice(0, 300) : "";
      if (!crew) {
        return {
          type,
          label: "Add guardrail",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      if (!rule) {
        return {
          type,
          label: "Add guardrail",
          summary: "Guardrail rule cannot be empty.",
          ok: false,
          error: "empty_rule",
          crewId: crew.id,
        };
      }
      const nextState = addGuardrail(ctx.getState(), crew.id, rule);
      ctx.setState(nextState);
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
      if (!canBuild) {
        return {
          type,
          label: "Remove guardrail",
          summary: "Admin or Crew Builder role required to edit guardrails.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      const rule = typeof rec.rule === "string" ? rec.rule.trim() : "";
      if (!crew) {
        return {
          type,
          label: "Remove guardrail",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      const allRules = [...(crew.guardrails ?? []), ...(crew.pausedGuardrails ?? [])];
      const matched = allRules.find((g) => g.toLowerCase() === rule.toLowerCase());
      if (!matched) {
        return {
          type,
          label: "Remove guardrail",
          summary: `Guardrail "${rule}" not found on ${crew.name}.`,
          ok: false,
          error: "guardrail_not_found",
          crewId: crew.id,
        };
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
        return {
          type,
          label: "Trigger crew run",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      if (crewStatus(crew) === "paused") {
        return {
          type,
          label: "Trigger crew run",
          summary: `${crew.name} is paused. Resume it before triggering a run.`,
          ok: false,
          error: "crew_paused",
          crewId: crew.id,
        };
      }
      const dailyCap = crew.dailyBudgetUsd ?? 25;
      const spentToday = ctx.store.spentSince(crew.id, utcDayStartMs(ctx.nowMs()));
      if (dailyCap > 0 && spentToday >= dailyCap) {
        return {
          type,
          label: "Trigger crew run",
          summary: `${crew.name} reached its daily spend cap ($${spentToday.toFixed(2)} / $${dailyCap.toFixed(2)}).`,
          ok: false,
          error: "daily_budget_cap_reached",
          crewId: crew.id,
        };
      }
      if (ctx.daemon.status().running) {
        ctx.daemon.wake(crew.id);
      } else if (ctx.autoStartDaemon && ctx.getOrgMeta().initialized) {
        void ctx.daemon.tickCrew(crew.id, {
          triggerKind: "event",
          actor: `user/${caller.userId}`,
          topic: "crew.run.triggered",
          payload: { source: "workspace_chat", ...(reason ? { reason } : {}) },
        });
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
      if (!canBuild) {
        return {
          type,
          label: "Trigger Meta-Loop",
          summary: "Admin or Crew Builder role required to run Meta-Loop optimization.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      if (!crew) {
        return {
          type,
          label: "Trigger Meta-Loop",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      const sessions = ctx.daemon.listSessions(crew.id);
      if (sessions.length === 0) {
        return {
          type,
          label: "Trigger Meta-Loop",
          summary: `${crew.name} has no recorded sessions yet to replay.`,
          ok: false,
          error: "no_recorded_sessions",
          crewId: crew.id,
        };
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
      if (!canBuild) {
        return {
          type,
          label: "Rollback proposal",
          summary: "Admin or Crew Builder role required to roll back harness patches.",
          ok: false,
          error: "forbidden",
        };
      }
      const crew = findVisibleCrew(rec.crewId);
      const proposalId = typeof rec.proposalId === "string" ? rec.proposalId.trim() : "";
      if (!crew) {
        return {
          type,
          label: "Rollback proposal",
          summary: `Unknown crew "${String(rec.crewId ?? "")}".`,
          ok: false,
          error: "crew_not_found",
        };
      }
      const proposal = state.metaProposals.find((p) => p.id === proposalId && p.crewId === crew.id);
      if (!proposal || proposal.status !== "promoted") {
        return {
          type,
          label: "Rollback proposal",
          summary: `Promoted proposal "${proposalId}" not found for ${crew.name}.`,
          ok: false,
          error: "proposal_not_found",
          crewId: crew.id,
        };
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

    case "update_org_settings": {
      if (!isAdmin) {
        return {
          type,
          label: "Update workspace settings",
          summary: "Org Admin role required to update organization settings.",
          ok: false,
          error: "forbidden",
        };
      }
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
          return {
            type,
            label: "Update workspace settings",
            summary: "monthlyCapUsd must be a finite number between $0 and $1,000,000.",
            ok: false,
            error: "invalid_monthly_cap",
          };
        }
        const nextCap = Number(rec.monthlyCapUsd.toFixed(2));
        changes.push(`Monthly cap $${currentModel.monthlyCapUsd} → $${nextCap}`);
        nextModel = { ...nextModel, monthlyCapUsd: nextCap };
        modelChanged = true;
      }

      if (rec.model !== undefined) {
        if (typeof rec.model !== "string" || !rec.model.trim() || rec.model.trim().length > 120) {
          return {
            type,
            label: "Update workspace settings",
            summary: "Model name must be a non-empty string up to 120 characters.",
            ok: false,
            error: "invalid_model",
          };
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
          return {
            type,
            label: "Update workspace settings",
            summary: `Invalid reasoningEffort "${String(rec.reasoningEffort)}".`,
            ok: false,
            error: "invalid_reasoning_effort",
          };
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
          return {
            type,
            label: "Update workspace settings",
            summary: `Invalid speedMode "${String(rec.speedMode)}".`,
            ok: false,
            error: "invalid_speed_mode",
          };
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
          return {
            type,
            label: "Update workspace settings",
            summary: `Unknown sandbox pool "${poolId}".`,
            ok: false,
            error: "pool_not_found",
          };
        }
        nextPoolId = pool.id;
        changes.push(`Default sandbox → ${pool.name}`);
      }

      if (changes.length === 0) {
        return {
          type,
          label: "Update workspace settings",
          summary: "No valid organization setting fields were supplied.",
          ok: false,
          error: "no_changes",
        };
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

    case "resolve_inbox_item": {
      const itemId = typeof rec.itemId === "string" ? rec.itemId.trim() : "";
      const decision =
        rec.decision === "approve" || rec.decision === "decline" ? rec.decision : null;
      const note = typeof rec.note === "string" ? rec.note.trim().slice(0, 400) : undefined;
      const item = filterStateForCaller(state, caller).inbox.find(
        (i) => i.id === itemId && i.status === "open",
      );
      if (!item) {
        return {
          type,
          label: "Resolve Inbox item",
          summary: `Open Inbox item "${itemId}" not found.`,
          ok: false,
          error: "inbox_item_not_found",
        };
      }
      if (!decision) {
        return {
          type,
          label: "Resolve Inbox item",
          summary: 'Decision must be "approve" or "decline".',
          ok: false,
          error: "invalid_decision",
        };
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
        return {
          type,
          label: "Resolve Inbox item",
          summary: resolved.message ?? resolved.error,
          ok: false,
          error: resolved.error,
          crewId: item.crewId,
        };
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

    default:
      return {
        type,
        label: "Unsupported action",
        summary: `Unknown action type "${type}".`,
        ok: false,
        error: "unsupported_action",
      };
  }
}

/**
 * Executes a Workspace Command Chat turn against real-time workspace state.
 * Routes all natural-language understanding through the org's configured LLM
 * and strictly validates every proposed mutation against live domain state.
 */
export async function runWorkspaceChat(
  ctx: RouteContext,
  input: WorkspaceChatRequest & {
    readonly caller: AuthenticatedSession;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<WorkspaceChatResult> {
  const mode: WorkspaceChatMode =
    input.mode === "guide" || input.mode === "configure" ? input.mode : "inspect";
  const crewId = input.crewId?.trim() || null;

  if (crewId) {
    const visibleCrews = filterStateForCaller(ctx.getState(), input.caller).crews;
    if (!visibleCrews.some((c) => c.id === crewId)) {
      const fallbackSnap = buildWorkspaceChatSnapshot(ctx, {
        crewId: null,
        caller: input.caller,
      });
      return {
        ok: false,
        status: 404,
        error: "crew_not_found",
        message: `Crew "${crewId}" was not found in this workspace.`,
        mode,
        crewId,
        executedActions: [],
        references: [{ label: "View crews", route: "#home" }],
        snapshotSummary: fallbackSnap.summary,
      };
    }
  }

  const snapshot = buildWorkspaceChatSnapshot(ctx, { crewId, caller: input.caller });
  const orgModel = ctx.getOrgModel();
  const apiKey =
    orgModel.mode === "api_key" ? ctx.secretVault.getNamed(`llm:${orgModel.provider}`) : undefined;
  const canInvokeLiveModel =
    (orgModel.mode === "cli" && ctx.allowLiveCli) ||
    (orgModel.mode === "api_key" && Boolean(apiKey)) ||
    orgModel.provider === "ollama" ||
    orgModel.mode === "local";

  if (!canInvokeLiveModel) {
    return {
      ok: false,
      status: 503,
      error: "llm_unavailable",
      message:
        "No live model is configured for Command Chat. Connect an API key, CLI login, or local model in Workspace settings → Models.",
      mode,
      crewId,
      executedActions: [],
      references: [{ label: "Configure models", route: "#settings/models" }],
      snapshotSummary: snapshot.summary,
    };
  }

  const attachments = sanitizeWorkspaceChatAttachments(input.attachments);
  const history = sanitizeWorkspaceChatHistory(input.history);
  const systemPrompt = buildSystemPrompt(mode, snapshot);

  const userContentParts = [input.message.trim()];
  if (attachments.length > 0) {
    userContentParts.push(
      "",
      "## ATTACHED FILES",
      ...attachments.map(
        (f) =>
          `### ${f.name}${f.truncated ? " (truncated to 24KB)" : ""}\n\`\`\`\n${f.content}\n\`\`\``,
      ),
    );
  }
  const userMessage = userContentParts.join("\n");

  const messages: { role: string; content: string }[] = [
    { role: "system", content: systemPrompt },
    ...history.map((h) => ({ role: h.role, content: h.content })),
    { role: "user", content: userMessage },
  ];

  const fleetModels = resolveFleetModels(orgModel, "balanced");
  const chosenModel = orgModel.model?.trim() || fleetModels.lead;
  const chatModelConfig: OrgModelConfig = {
    ...orgModel,
    reasoningEffort: orgModel.reasoningEffort ?? "low",
    speedMode: orgModel.speedMode ?? "fast",
  };

  const baseFetch = input.fetchImpl ?? ctx.fetchImpl;
  let upstreamFailure: string | null = null;
  const trackedFetch: typeof fetch = async (reqUrl, init) => {
    try {
      const res = await baseFetch(reqUrl, init);
      if (!res.ok) {
        upstreamFailure = `Model provider returned HTTP ${res.status}.`;
      }
      return res;
    } catch (err) {
      upstreamFailure =
        err instanceof Error && err.message.trim()
          ? `Model request failed: ${err.message.trim()}`
          : "Network error reaching the model provider.";
      throw err;
    }
  };

  let rawModelReply: string;
  try {
    const res = await invokeOrgModel(
      chatModelConfig,
      {
        model: chosenModel,
        estimatedMaxCostUsd: 0.05,
        messages,
      },
      {
        fetchImpl: trackedFetch,
        allowLiveCli: ctx.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: chosenModel,
      },
    );
    if (upstreamFailure) {
      return {
        ok: false,
        status: 502,
        error: "llm_error",
        message: upstreamFailure,
        mode,
        crewId,
        executedActions: [],
        references: [{ label: "Check model settings", route: "#settings/models" }],
        snapshotSummary: snapshot.summary,
      };
    }
    rawModelReply = res.content;
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: "llm_error",
      message:
        upstreamFailure ??
        (err instanceof Error && err.message.trim()
          ? `Model request failed: ${err.message.trim()}`
          : "The configured model could not be reached right now."),
      mode,
      crewId,
      executedActions: [],
      references: [{ label: "Check model settings", route: "#settings/models" }],
      snapshotSummary: snapshot.summary,
    };
  }

  const parsed = parseWorkspaceChatModelOutput(rawModelReply);
  const executedActions: WorkspaceChatActionReceipt[] = [];
  for (const rawAction of parsed.rawActions.slice(0, 8)) {
    executedActions.push(await executeValidatedAction(ctx, input.caller, mode, rawAction));
  }

  const anyMutated = executedActions.some((a) => a.ok);
  const refSeen = new Set<string>();
  const references: WorkspaceChatReference[] = [];
  const pushRef = (ref: WorkspaceChatReference) => {
    if (!refSeen.has(ref.route)) {
      refSeen.add(ref.route);
      references.push(ref);
    }
  };
  for (const ref of parsed.references) {
    pushRef(ref);
  }
  for (const receipt of executedActions) {
    if (receipt.ok && receipt.route) {
      pushRef({ label: receipt.label, route: receipt.route });
    }
  }

  const finalSnapshot = anyMutated
    ? buildWorkspaceChatSnapshot(ctx, { crewId, caller: input.caller })
    : snapshot;

  return {
    ok: true,
    reply: parsed.reply || "Done.",
    mode,
    crewId,
    model: chosenModel,
    executedActions,
    references: references.slice(0, 8),
    snapshotSummary: finalSnapshot.summary,
    ...(anyMutated ? { updatedState: filterStateForCaller(ctx.getState(), input.caller) } : {}),
  };
}
