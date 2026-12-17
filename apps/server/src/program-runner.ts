import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import type {
  Crew,
  FleetProgram,
  FleetProgramHealth,
  FleetProgramTrigger,
  TraceEvent,
  WorkItem,
} from "@horizon/core";
import { normalizeWorkItemStatus } from "@horizon/core";
import { safeWorkspacePath } from "@horizon/sandbox";
import { upsertBacklogItem } from "./crew-backlog.js";
import type { InboundCrewTrigger } from "./crew-runner.js";
import type { SandboxManager } from "./sandbox-manager.js";

export function computeProgramVersionHash(source: string | Uint8Array): string {
  return createHash("sha256").update(source).digest("hex");
}

export function isProgramPath(path: string): boolean {
  return (
    (path.startsWith("scripts/") || path.startsWith("software/")) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

// Apply the same boundary when pinning and when loading previously saved programs.
export function readProgramVersionHash(crewDir: string, path: string): string | undefined {
  if (!isProgramPath(path)) return;
  try {
    const full = safeWorkspacePath(crewDir, path);
    if (realpathSync(full) !== full) return;
    const stat = statSync(full);
    if (!stat.isFile() || stat.nlink !== 1) return;
    return computeProgramVersionHash(readFileSync(full));
  } catch {
    return;
  }
}

export function verifyProgramVersionHash(
  crewDir: string,
  program: FleetProgram,
): { readonly ok: true; readonly hash: string } | { readonly ok: false; readonly reason: string } {
  const actualHash = readProgramVersionHash(crewDir, program.path);
  if (!actualHash) {
    return { ok: false, reason: `Missing or unsafe program file: ${program.path}` };
  }
  if (!program.versionHash) return { ok: false, reason: "Program has no pinned versionHash" };
  if (program.versionHash !== actualHash) {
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

export interface ProgramExecutionOutcome {
  readonly programId: string;
  readonly path: string;
  readonly status: "ok" | "needs_judgment" | "error";
  readonly summary: string;
  readonly durationMs: number;
  readonly escalateToAgent: boolean;
  readonly escalatedWorkItemId?: string;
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
    pinnedAllowedTools: program.pinnedAllowedTools ?? [],
    expectedVersionHash: hashCheck.hash,
  });

  const finishedAt = input.nowMs();
  const durationMs = Math.max(0, finishedAt - startedAt);
  const exitCode = typeof runRes.exitCode === "number" ? runRes.exitCode : -1;
  const parsed =
    runRes.json && typeof runRes.json === "object" && !Array.isArray(runRes.json)
      ? (runRes.json as Record<string, unknown>)
      : {};
  const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
  const needsJudgment = rawStatus === "needs_judgment" || rawStatus === "escalate";
  const runError =
    typeof runRes.error === "string" && runRes.error
      ? runRes.error
      : runRes.timedOut
        ? "Program timed out"
        : parsed.error ||
            parsed.ok === false ||
            (exitCode === 0 && !needsJudgment && !["ok", "complete"].includes(rawStatus))
          ? "Program did not return a successful structured result"
          : undefined;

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
    const shouldEscalateRepair = health.consecutiveFailures === 2;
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

  const summary =
    typeof parsed.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim().slice(0, 320)
      : needsJudgment
        ? `Program ${program.path} requested agent judgment`
        : `Program ${program.path} completed cleanly`;

  let escalatedWorkItemId: string | undefined;
  const workItemPayload =
    parsed.workItem && typeof parsed.workItem === "object" && !Array.isArray(parsed.workItem)
      ? (parsed.workItem as Record<string, unknown>)
      : undefined;

  if (needsJudgment) {
    const title =
      typeof workItemPayload?.title === "string" && workItemPayload.title.trim()
        ? workItemPayload.title.trim()
        : `Program ${program.path}: ${summary.slice(0, 80)}`;
    const nextStatus = normalizeWorkItemStatus(workItemPayload?.status) ?? "ready";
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
    const upserted = upsertBacklogItem(
      input.crewDir,
      {
        ...(typeof workItemPayload?.id === "string" && workItemPayload.id.trim()
          ? { id: workItemPayload.id.trim() }
          : {}),
        title,
        status: nextStatus,
        ...(typeof workItemPayload?.ownerRole === "string"
          ? { ownerRole: workItemPayload.ownerRole }
          : {}),
        ...(typeof workItemPayload?.objective === "string"
          ? { objective: workItemPayload.objective }
          : {}),
        ...(typeof workItemPayload?.hypothesis === "string"
          ? { hypothesis: workItemPayload.hypothesis }
          : {}),
        evidence,
        ...(criteria && criteria.length > 0 ? { successCriteria: criteria } : {}),
        ...(typeof workItemPayload?.nextAction === "string"
          ? { nextAction: workItemPayload.nextAction }
          : { nextAction: summary }),
        priority:
          typeof workItemPayload?.priority === "number" && Number.isFinite(workItemPayload.priority)
            ? workItemPayload.priority
            : 4,
      },
      finishedAt,
    );
    if (upserted.ok) {
      escalatedWorkItemId = upserted.item.id;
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
