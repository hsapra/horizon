import { join } from "node:path";
import {
  type FleetProgramTrigger,
  type SessionRecord,
  type TraceEvent,
  crewStatus,
} from "@horizon/core";
import { DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import { utcDayStartMs, utcMonthStartMs } from "@horizon/runtime";
import { readBacklog } from "./crew-backlog.js";
import { crewSlug } from "./daemon-helpers.js";
import type { LiveRunSnapshot } from "./daemon.js";
import { readFleetTopology } from "./fleet-topology-store.js";
import { REASONING_EFFORTS } from "./llm-adapter.js";
import type { RouteContext } from "./routes/context.js";
import { resolveScopedConnectorSecret } from "./runner-connectors.js";
import { readCrewMemory, readCrewPlan, trimClean } from "./runner-helpers.js";
import { type AuthenticatedSession, filterStateForCaller } from "./sessions.js";
import {
  type SnapshotCrewDetail,
  type SnapshotLiveRun,
  type SnapshotProgram,
  type SnapshotSessionSummary,
  type SnapshotToolCall,
  type SnapshotWorkItem,
  type WorkspaceChatMode,
  type WorkspaceChatSnapshot,
  type WorkspaceChatSnapshotSummary,
  toWireStatus,
} from "./workspace-chat-types.js";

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

  const scopedCrew = scopedCrewId ? state.crews.find((c) => c.id === scopedCrewId) : undefined;
  const relevantUserId = scopedCrew ? scopedCrew.ownerId : opts.caller.userId;
  const relevantPersonalMap = relevantUserId
    ? ctx.getPersonalConnectorAccounts(relevantUserId)
    : {};
  const orgConnectors = DEFAULT_CONNECTOR_REGISTRY.ids()
    .filter((id) => Boolean(resolveScopedConnectorSecret(ctx.secretVault, id, relevantUserId)))
    .map((id) => ({
      id,
      ...(relevantPersonalMap[id] ? { account: relevantPersonalMap[id] } : {}),
    }));

  const mcpServers = ctx.getMcpServers(opts.caller.userId).map((s) => ({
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
    if (resolveScopedConnectorSecret(ctx.secretVault, id, opts.caller.userId)) {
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

export function renderSnapshotPrompt(snapshot: WorkspaceChatSnapshot): string {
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

export function buildSystemPrompt(
  mode: WorkspaceChatMode,
  snapshot: WorkspaceChatSnapshot,
): string {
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
    `- {"type":"update_org_settings","monthlyCapUsd":500,"model":"sonnet","reasoningEffort":${REASONING_EFFORTS.map((e) => `"${e}"`).join("|")},"speedMode":"standard"|"fast","defaultSandboxPoolId":"<existing pool id>"}  (include only changed fields)`,
    '- {"type":"resolve_inbox_item","itemId":"<existing open inbox item id>","decision":"approve"|"decline","note":"optional note"}',
    "",
    "Valid reference routes for `references`: `#home`, `#inbox`, `#knowledge`, `#activity`, `#settings`, `#settings/sandboxes`, `#settings/models`, `#settings/access`, `#crew/<crewId>/live`, `#crew/<crewId>/controls`, `#crew/<crewId>/runs`.",
    'Reply with strictly ONE valid JSON object: {"reply":"clear markdown answer","actions":[],"references":[{"label":"Crew Name","route":"#crew/..."}]}',
    "",
    renderSnapshotPrompt(snapshot),
  ].join("\n");
}
