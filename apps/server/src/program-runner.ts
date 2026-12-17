import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  Crew,
  FleetProgram,
  FleetProgramHealth,
  FleetProgramTrigger,
  TraceEvent,
  WorkItem,
} from "@horizon/core";
import { normalizeWorkItemStatus } from "@horizon/core";
import { canonicalIdempotencyKey } from "@horizon/runtime";
import { readBacklog, upsertBacklogItem } from "./crew-backlog.js";
import type { InboundCrewTrigger } from "./crew-runner.js";
import type { SandboxManager } from "./sandbox-manager.js";

export function computeProgramVersionHash(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

export function verifyProgramVersionHash(
  crewDir: string,
  program: FleetProgram,
): { readonly ok: true; readonly hash: string } | { readonly ok: false; readonly reason: string } {
  const fullPath = join(crewDir, program.path);
  if (!existsSync(fullPath)) {
    return { ok: false, reason: `Program file not found on disk: ${program.path}` };
  }
  const actualHash = computeProgramVersionHash(readFileSync(fullPath, "utf8"));
  if (program.versionHash && program.versionHash !== actualHash) {
    return {
      ok: false,
      reason: `Program "${program.path}" content changed since versionHash ${program.versionHash.slice(0, 12)} was pinned (actual ${actualHash.slice(0, 12)}). Re-verify and re-pin via program.register.`,
    };
  }
  return { ok: true, hash: actualHash };
}

/**
 * Selects crew-authored FleetPrograms that are due to run right now based on
 * structured schedule intervals, inbound event topics, or active WorkItem stages.
 */
export function selectDuePrograms(input: {
  readonly crew: Crew;
  readonly nowMs: number;
  readonly trigger?: InboundCrewTrigger;
  readonly activeWorkItems: readonly WorkItem[];
}): readonly FleetProgram[] {
  const scripts = input.crew.fleet?.scripts ?? [];
  const activeStages = new Set(input.activeWorkItems.map((i) => i.status));
  const due: FleetProgram[] = [];

  for (const prog of scripts) {
    const triggers = prog.triggers ?? [];
    if (triggers.length === 0) {
      continue;
    }
    let matched = false;
    for (const trig of triggers) {
      if (trig.kind === "schedule" && !input.trigger) {
        const intervalMs = Math.max(10, trig.intervalSec) * 1000;
        const lastRun = prog.health?.lastRunAtMs ?? 0;
        if (lastRun === 0 || input.nowMs - lastRun >= intervalMs) {
          matched = true;
          break;
        }
      } else if (trig.kind === "event" && input.trigger) {
        if (trig.topic === "*" || trig.topic === input.trigger.topic) {
          matched = true;
          break;
        }
      } else if (trig.kind === "work_item_stage" && !input.trigger) {
        if (activeStages.has(trig.stage)) {
          const lastRun = prog.health?.lastRunAtMs ?? 0;
          if (lastRun === 0 || input.nowMs - lastRun >= 60_000) {
            matched = true;
            break;
          }
        }
      }
    }
    if (matched) {
      due.push(prog);
    }
  }
  return due;
}

/**
 * Deterministic deduplication key scoped per organization, source event or schedule period,
 * entity, and program operation so duplicate deliveries execute once.
 */
export function buildProgramDedupeKey(input: {
  readonly orgId?: string;
  readonly crewId: string;
  readonly program: FleetProgram;
  readonly trigger?: InboundCrewTrigger;
  readonly nowMs: number;
}): string {
  const org = (input.orgId ?? "default").trim() || "default";
  if (input.trigger) {
    const sourceKey =
      input.trigger.eventId?.trim() ||
      canonicalIdempotencyKey({
        crewId: input.crewId,
        actionType: `prog_evt:${input.program.id}:${input.trigger.topic}`,
        args: {
          org,
          actor: input.trigger.actor,
          entityKey: input.trigger.entityKey ?? "",
          payload: input.trigger.payload,
        },
      });
    return `prog:${org}:${input.crewId}:${input.program.id}:evt:${sourceKey}:${input.trigger.entityKey ?? ""}`;
  }
  const schedTrig = (input.program.triggers ?? []).find((t) => t.kind === "schedule");
  const intervalMs =
    Math.max(10, schedTrig?.kind === "schedule" ? schedTrig.intervalSec : 60) * 1000;
  const periodBucket = Math.floor(input.nowMs / intervalMs);
  return `prog:${org}:${input.crewId}:${input.program.id}:period:${periodBucket}`;
}

export interface ProgramExecutionOutcome {
  readonly programId: string;
  readonly path: string;
  readonly status: "ok" | "needs_judgment" | "error";
  readonly summary: string;
  readonly durationMs: number;
  readonly escalateToAgent: boolean;
  readonly escalatedWorkItemId?: string;
  readonly targetOwnerRole?: string;
  readonly entityKey?: string;
  readonly decisionRequired?: string;
  readonly evidence?: readonly string[];
  readonly programOutput?: Record<string, unknown>;
  readonly updatedProgram: FleetProgram;
  readonly traceEvent: TraceEvent;
}

function nextHealth(
  prev: FleetProgramHealth | undefined,
  update: {
    readonly nowMs: number;
    readonly status: "ok" | "needs_judgment" | "error";
    readonly durationMs: number;
    readonly error?: string;
  },
): FleetProgramHealth {
  return {
    lastRunAtMs: update.nowMs,
    lastStatus: update.status,
    consecutiveFailures: update.status === "error" ? (prev?.consecutiveFailures ?? 0) + 1 : 0,
    totalRuns: (prev?.totalRuns ?? 0) + 1,
    totalEscalations: (prev?.totalEscalations ?? 0) + (update.status === "needs_judgment" ? 1 : 0),
    lastDurationMs: update.durationMs,
    ...(update.error ? { lastError: update.error.slice(0, 300) } : {}),
  };
}

/**
 * Executes a promoted crew-authored FleetProgram directly in the sandbox at $0 LLM cost:
 * - Enforces fail-closed SHA-256 `versionHash` + `pinnedAllowedTools` via Code-Mode bridge
 * - Handles the structured Hybrid Escalation contract:
 *   - `{ status: "complete" | "ok", summary? }` -> records code-plane trace at $0 LLM tokens
 *   - `{ status: "needs_judgment", summary, workItem? }` -> upserts durable WorkItem & escalates to Lead
 *   - repeated failures (>= 2 consecutive) -> creates repair WorkItem & escalates to Lead
 */
export async function executeFleetProgram(input: {
  readonly crew: Crew;
  readonly crewDir: string;
  readonly program: FleetProgram;
  readonly sandboxManager: SandboxManager;
  readonly nowMs: () => number;
  readonly seq: number;
  readonly trigger?: InboundCrewTrigger;
  readonly activeWorkItems: readonly WorkItem[];
}): Promise<ProgramExecutionOutcome> {
  const startedAt = input.nowMs();
  const { program } = input;

  // Fail-closed version hash verification before granting pinned Code-Mode tokens.
  const hashCheck = verifyProgramVersionHash(input.crewDir, program);
  if (!hashCheck.ok) {
    const finishedAt = input.nowMs();
    const durationMs = Math.max(0, finishedAt - startedAt);
    const health = nextHealth(program.health, {
      nowMs: finishedAt,
      status: "error",
      durationMs,
      error: hashCheck.reason,
    });
    const updatedProgram: FleetProgram = { ...program, health };
    return {
      programId: program.id,
      path: program.path,
      status: "error",
      summary: hashCheck.reason,
      durationMs,
      escalateToAgent: true,
      updatedProgram,
      traceEvent: {
        seq: input.seq,
        atMs: startedAt,
        kind: "tool_call",
        tool: `program:${program.path}`,
        effect: "read",
        scope: "service",
        args: { programId: program.id, versionHash: program.versionHash },
        result: { error: "program_version_hash_mismatch", message: hashCheck.reason },
        durationMs,
        provenance: [{ path: "/", kind: "recorded" }],
      },
    };
  }

  const runRes = await input.sandboxManager.runCode(input.crew, {
    path: program.path,
    input: {
      crewId: input.crew.id,
      programId: program.id,
      ...(input.trigger ? { trigger: input.trigger } : {}),
      activeWorkItems: input.activeWorkItems.slice(0, 12).map((w) => ({
        id: w.id,
        title: w.title,
        status: w.status,
        priority: w.priority ?? 3,
      })),
    },
    timeoutSec: 60,
    ...(program.pinnedAllowedTools ? { pinnedAllowedTools: program.pinnedAllowedTools } : {}),
    ...(program.versionHash ? { expectedVersionHash: program.versionHash } : {}),
  });

  const finishedAt = input.nowMs();
  const durationMs = Math.max(0, finishedAt - startedAt);
  const exitCode = typeof runRes.exitCode === "number" ? runRes.exitCode : -1;
  const runError = typeof runRes.error === "string" ? runRes.error : undefined;

  if (runError || exitCode !== 0) {
    const errMsg =
      runError ??
      (typeof runRes.stderr === "string" && runRes.stderr.trim()
        ? runRes.stderr.trim().slice(0, 260)
        : `Program exited with code ${exitCode}`);
    const health = nextHealth(program.health, {
      nowMs: finishedAt,
      status: "error",
      durationMs,
      error: errMsg,
    });
    const updatedProgram: FleetProgram = { ...program, health };
    let escalatedWorkItemId: string | undefined;
    const shouldEscalateRepair = health.consecutiveFailures >= 2;
    if (shouldEscalateRepair) {
      const repair = upsertBacklogItem(
        input.crewDir,
        {
          title: `Repair failing autonomous program ${program.path}`,
          objective: `Restore reliable $0 autonomous execution of ${program.path}`,
          status: "ready",
          priority: 4,
          evidence: [`${health.consecutiveFailures} consecutive failures: ${errMsg}`],
          nextAction: `Inspect ${program.path}, fix root cause, test via sandbox.runCode, and re-pin via program.register`,
        },
        finishedAt,
      );
      if (repair.ok) {
        escalatedWorkItemId = repair.item.id;
      }
    }
    return {
      programId: program.id,
      path: program.path,
      status: "error",
      summary: errMsg,
      durationMs,
      escalateToAgent: shouldEscalateRepair,
      ...(escalatedWorkItemId ? { escalatedWorkItemId } : {}),
      updatedProgram,
      traceEvent: {
        seq: input.seq,
        atMs: startedAt,
        kind: "tool_call",
        tool: `program:${program.path}`,
        effect: "read",
        scope: "service",
        args: { programId: program.id, trigger: input.trigger?.topic ?? "schedule" },
        result: { status: "error", exitCode, error: errMsg },
        durationMs,
        provenance: [{ path: "/", kind: "recorded" }],
      },
    };
  }

  const parsed =
    runRes.json && typeof runRes.json === "object" && !Array.isArray(runRes.json)
      ? (runRes.json as Record<string, unknown>)
      : {};
  const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "ok";
  const explicitErrorMsg =
    typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : undefined;
  const isExplicitProgramError =
    rawStatus === "error" ||
    rawStatus === "failed" ||
    rawStatus === "failure" ||
    parsed.ok === false ||
    Boolean(explicitErrorMsg);

  // Explicit error payload MUST fail even when the subprocess exited with code 0.
  if (isExplicitProgramError) {
    const errMsg =
      explicitErrorMsg ??
      (typeof parsed.message === "string" && parsed.message.trim()
        ? parsed.message.trim().slice(0, 260)
        : typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim().slice(0, 260)
          : `Program ${program.path} reported status=${rawStatus}`);
    const health = nextHealth(program.health, {
      nowMs: finishedAt,
      status: "error",
      durationMs,
      error: errMsg,
    });
    const updatedProgram: FleetProgram = { ...program, health };
    let escalatedWorkItemId: string | undefined;
    const shouldEscalateRepair = health.consecutiveFailures >= 2;
    if (shouldEscalateRepair) {
      const repair = upsertBacklogItem(
        input.crewDir,
        {
          title: `Repair failing autonomous program ${program.path}`,
          objective: `Restore reliable $0 autonomous execution of ${program.path}`,
          status: "ready",
          priority: 4,
          evidence: [`${health.consecutiveFailures} consecutive failures: ${errMsg}`],
          nextAction: `Inspect ${program.path}, fix root cause, test via sandbox.runCode, and re-pin via program.register`,
        },
        finishedAt,
      );
      if (repair.ok) {
        escalatedWorkItemId = repair.item.id;
      }
    }
    return {
      programId: program.id,
      path: program.path,
      status: "error",
      summary: errMsg,
      durationMs,
      escalateToAgent: shouldEscalateRepair,
      ...(escalatedWorkItemId ? { escalatedWorkItemId } : {}),
      programOutput: parsed,
      updatedProgram,
      traceEvent: {
        seq: input.seq,
        atMs: startedAt,
        kind: "tool_call",
        tool: `program:${program.path}`,
        effect: "read",
        scope: "service",
        args: { programId: program.id, trigger: input.trigger?.topic ?? "schedule" },
        result: { status: "error", exitCode, error: errMsg, output: parsed },
        durationMs,
        provenance: [{ path: "/", kind: "recorded" }],
      },
    };
  }

  const needsJudgment = rawStatus === "needs_judgment" || rawStatus === "escalate";
  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 320)
      : needsJudgment
        ? `Program ${program.path} requested agent judgment`
        : `Program ${program.path} completed cleanly`;

  let escalatedWorkItemId: string | undefined;
  let targetOwnerRole: string | undefined;
  let resolvedEntityKey: string | undefined = input.trigger?.entityKey;
  let resolvedEvidence: readonly string[] | undefined;
  const workItemPayload =
    parsed.workItem && typeof parsed.workItem === "object" && !Array.isArray(parsed.workItem)
      ? (parsed.workItem as Record<string, unknown>)
      : undefined;
  const decisionRequired =
    typeof parsed.decisionRequired === "string" && parsed.decisionRequired.trim()
      ? parsed.decisionRequired.trim().slice(0, 400)
      : typeof parsed.decision === "string" && parsed.decision.trim()
        ? parsed.decision.trim().slice(0, 400)
        : typeof workItemPayload?.nextAction === "string" && workItemPayload.nextAction.trim()
          ? workItemPayload.nextAction.trim().slice(0, 400)
          : needsJudgment
            ? summary
            : undefined;

  if (needsJudgment) {
    const requestedId =
      typeof workItemPayload?.id === "string" && workItemPayload.id.trim()
        ? workItemPayload.id.trim()
        : undefined;
    const existingItems = readBacklog(input.crewDir);
    const existingItem = existingItems.find(
      (i) =>
        (requestedId && i.id === requestedId) ||
        (input.trigger?.entityKey &&
          (i.id === input.trigger.entityKey || i.entityKey === input.trigger.entityKey)),
    );
    const title =
      typeof workItemPayload?.title === "string" && workItemPayload.title.trim()
        ? workItemPayload.title.trim()
        : (existingItem?.title ?? `Program ${program.path}: ${summary.slice(0, 80)}`);
    const nextStatus =
      normalizeWorkItemStatus(workItemPayload?.status) ?? existingItem?.status ?? "ready";
    const evidence = Array.isArray(workItemPayload?.evidence)
      ? workItemPayload.evidence.filter(
          (e): e is string => typeof e === "string" && e.trim().length > 0,
        )
      : [summary];
    const criteria = Array.isArray(workItemPayload?.successCriteria)
      ? workItemPayload.successCriteria.filter(
          (e): e is string => typeof e === "string" && e.trim().length > 0,
        )
      : undefined;
    const payloadOwnerRole =
      typeof parsed.ownerRole === "string" && parsed.ownerRole.trim()
        ? parsed.ownerRole.trim()
        : typeof workItemPayload?.ownerRole === "string" && workItemPayload.ownerRole.trim()
          ? workItemPayload.ownerRole.trim()
          : undefined;
    const upserted = upsertBacklogItem(
      input.crewDir,
      {
        ...(requestedId ? { id: requestedId } : existingItem ? { id: existingItem.id } : {}),
        title,
        status: nextStatus,
        ...(typeof workItemPayload?.objective === "string"
          ? { objective: workItemPayload.objective }
          : {}),
        ...(typeof workItemPayload?.hypothesis === "string"
          ? { hypothesis: workItemPayload.hypothesis }
          : {}),
        evidence,
        ...(criteria && criteria.length > 0 ? { successCriteria: criteria } : {}),
        ...(decisionRequired ? { nextAction: decisionRequired } : { nextAction: summary }),
        ...(resolvedEntityKey ? { entityKey: resolvedEntityKey } : {}),
        ...(payloadOwnerRole ? { ownerRole: payloadOwnerRole } : {}),
        priority:
          typeof workItemPayload?.priority === "number" && Number.isFinite(workItemPayload.priority)
            ? workItemPayload.priority
            : (existingItem?.priority ?? 4),
      },
      finishedAt,
    );
    if (upserted.ok) {
      escalatedWorkItemId = upserted.item.id;
      targetOwnerRole = upserted.item.ownerRole ?? existingItem?.ownerRole ?? payloadOwnerRole;
      resolvedEntityKey = upserted.item.entityKey ?? upserted.item.id;
      resolvedEvidence = upserted.item.evidence;
    }
  }

  const finalStatus: "ok" | "needs_judgment" = needsJudgment ? "needs_judgment" : "ok";
  const health = nextHealth(program.health, {
    nowMs: finishedAt,
    status: finalStatus,
    durationMs,
  });
  const updatedProgram: FleetProgram = {
    ...program,
    runsLast7d: program.runsLast7d + 1,
    health,
  };

  return {
    programId: program.id,
    path: program.path,
    status: finalStatus,
    summary,
    durationMs,
    escalateToAgent: needsJudgment,
    ...(escalatedWorkItemId ? { escalatedWorkItemId } : {}),
    ...(targetOwnerRole ? { targetOwnerRole } : {}),
    ...(resolvedEntityKey ? { entityKey: resolvedEntityKey } : {}),
    ...(decisionRequired ? { decisionRequired } : {}),
    ...(resolvedEvidence ? { evidence: resolvedEvidence } : {}),
    programOutput: parsed,
    updatedProgram,
    traceEvent: {
      seq: input.seq,
      atMs: startedAt,
      kind: "tool_call",
      tool: `program:${program.path}`,
      effect: "read",
      scope: "service",
      args: { programId: program.id, trigger: input.trigger?.topic ?? "schedule" },
      result: {
        status: finalStatus,
        summary,
        ...(escalatedWorkItemId ? { escalatedWorkItemId } : {}),
        ...(targetOwnerRole ? { targetOwnerRole } : {}),
        ...(decisionRequired ? { decisionRequired } : {}),
        output: parsed,
      },
      durationMs,
      provenance: [{ path: "/", kind: "recorded" }],
    },
  };
}

export function normalizeProgramTriggers(raw: unknown): readonly FleetProgramTrigger[] {
  if (!Array.isArray(raw)) {
    return [{ kind: "manual" }];
  }
  const out: FleetProgramTrigger[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    if (rec.kind === "schedule" && typeof rec.intervalSec === "number" && rec.intervalSec >= 10) {
      out.push({ kind: "schedule", intervalSec: Math.round(rec.intervalSec) });
    } else if (rec.kind === "event" && typeof rec.topic === "string" && rec.topic.trim()) {
      out.push({ kind: "event", topic: rec.topic.trim() });
    } else if (rec.kind === "work_item_stage") {
      const stage = normalizeWorkItemStatus(rec.stage);
      if (stage) {
        out.push({ kind: "work_item_stage", stage });
      }
    } else if (rec.kind === "manual") {
      out.push({ kind: "manual" });
    }
  }
  return out.length > 0 ? out : [{ kind: "manual" }];
}
