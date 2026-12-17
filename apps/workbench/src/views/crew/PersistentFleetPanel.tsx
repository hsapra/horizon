import type {
  AgentTier,
  Crew,
  FleetProgram,
  FleetProgramTrigger,
  FleetStageRoute,
  PersistentAgentMode,
  PersistentAgentNode,
  SessionRecord,
  WorkItemStatus,
} from "@horizon/core";
import { ChevronDown, Code2, Sparkles } from "lucide-react";
import { type ReactNode, useState } from "react";
import { ExpandableText } from "../../components/ExpandableText";
import { type AgentTraceFilter, isRunning, sessionTask } from "./FleetGraph";

const MODE_LABELS: Record<PersistentAgentMode, string> = {
  read_only: "Read-only",
  coder: "Builder",
  verify: "Verifier",
  coordinator: "Coordinator",
};

const TIER_LABELS: Record<AgentTier, string> = {
  lead: "Lead model",
  specialist: "Specialist model",
  fast: "Fast model",
};

const STAGE_LABELS: Record<WorkItemStatus, string> = {
  discovered: "Discovered",
  investigating: "Investigating",
  ready: "Ready",
  executing: "Executing",
  verifying: "Verifying",
  delivered: "Delivered",
  measuring: "Measuring outcome",
  completed: "Completed",
  blocked: "Blocked",
  waiting: "Waiting",
  rejected: "Rejected",
  already_covered: "Already covered",
};

export function formatAgentMode(mode: PersistentAgentMode): string {
  return MODE_LABELS[mode];
}

export function formatModelTier(tier: AgentTier): string {
  return TIER_LABELS[tier];
}

export function formatStageLabel(stage: WorkItemStatus): string {
  return STAGE_LABELS[stage];
}

export function formatIntervalSeconds(intervalSec: number): string {
  if (intervalSec < 60) {
    return `Every ${intervalSec}s`;
  }
  if (intervalSec < 3600) {
    const mins = Math.round(intervalSec / 60);
    return `Every ${mins}m`;
  }
  const hrs = Number((intervalSec / 3600).toFixed(1));
  return `Every ${hrs}h`;
}

export function formatRouteTrigger(route: FleetStageRoute): string {
  if (route.trigger.kind === "schedule") {
    return "Scheduled";
  }
  if (route.trigger.kind === "stage") {
    return `Stage: ${formatStageLabel(route.trigger.stage)}`;
  }
  return `Event: ${route.trigger.topic}`;
}

export function formatProgramTrigger(trigger: FleetProgramTrigger): string {
  if (trigger.kind === "schedule") {
    return formatIntervalSeconds(trigger.intervalSec);
  }
  if (trigger.kind === "event") {
    return `Event: ${trigger.topic}`;
  }
  if (trigger.kind === "work_item_stage") {
    return `Stage: ${formatStageLabel(trigger.stage)}`;
  }
  return "Manual";
}

export interface PersistentAgentRow {
  readonly agent: PersistentAgentNode;
  readonly modeLabel: string;
  readonly tierLabel: string;
  readonly routeLabels: readonly string[];
}

export interface AutonomousProgramRow {
  readonly program: FleetProgram;
  readonly isAutonomous: boolean;
  readonly triggerLabels: readonly string[];
  readonly shortHash?: string;
  readonly escalations: number;
  readonly hasError: boolean;
  readonly lastError?: string;
}

export interface PersistentFleetViewModel {
  readonly hasTopology: boolean;
  readonly strictRoster: boolean;
  readonly activeAgents: readonly PersistentAgentRow[];
  readonly retiredAgents: readonly PersistentAgentRow[];
  readonly programs: readonly AutonomousProgramRow[];
  readonly totalAutonomousPrograms: number;
}

export function buildPersistentFleetViewModel(crew: Crew): PersistentFleetViewModel {
  const topology = crew.fleet?.topology;
  const routesByAgent = new Map<string, string[]>();
  for (const route of topology?.routes ?? []) {
    if (route.targetKind !== "agent") {
      continue;
    }
    const label = formatRouteTrigger(route);
    const list = routesByAgent.get(route.targetId) ?? [];
    if (!list.includes(label)) {
      list.push(label);
    }
    routesByAgent.set(route.targetId, list);
  }

  const toRow = (agent: PersistentAgentNode): PersistentAgentRow => ({
    agent,
    modeLabel: formatAgentMode(agent.mode),
    tierLabel: formatModelTier(agent.modelTier),
    routeLabels: routesByAgent.get(agent.id) ?? [],
  });

  const activeAgents = (topology?.agents ?? []).filter((a) => a.status === "active").map(toRow);
  const retiredAgents = (topology?.agents ?? []).filter((a) => a.status === "retired").map(toRow);

  const programs: AutonomousProgramRow[] = (crew.fleet?.scripts ?? []).map((program) => {
    const triggers = program.triggers ?? [];
    const triggerLabels =
      triggers.length > 0 ? triggers.map(formatProgramTrigger) : ["Called by agents"];
    const isAutonomous =
      program.kind === "program" ||
      triggers.some(
        (t) => t.kind === "schedule" || t.kind === "event" || t.kind === "work_item_stage",
      );
    return {
      program,
      isAutonomous,
      triggerLabels,
      ...(program.versionHash ? { shortHash: program.versionHash.slice(0, 8) } : {}),
      escalations: program.health?.totalEscalations ?? 0,
      hasError: program.health?.lastStatus === "error",
      ...(program.health?.lastError ? { lastError: program.health.lastError } : {}),
    };
  });

  return {
    hasTopology: Boolean(topology && topology.agents.length > 0),
    strictRoster: topology?.strictRoster ?? false,
    activeAgents,
    retiredAgents,
    programs,
    totalAutonomousPrograms: programs.filter((p) => p.isAutonomous).length,
  };
}

export interface TraceTarget {
  readonly sessionId: string;
  readonly filter?: AgentTraceFilter;
}

interface PersistentFleetPanelProps {
  readonly sessions: readonly SessionRecord[];
  readonly onInspect: (target: TraceTarget) => void;
  readonly desktopAction?: (agentId: string) => ReactNode;
  readonly crew: Crew;
  readonly onOpenFile?: (path: string) => void;
}

export function PersistentFleetPanel({
  crew,
  onOpenFile,
  desktopAction,
  sessions,
  onInspect,
}: PersistentFleetPanelProps) {
  const [showRetired, setShowRetired] = useState(false);
  const model = buildPersistentFleetViewModel(crew);
  const latest = new Map<string, { session: SessionRecord; filter?: AgentTraceFilter }>();
  for (const session of sessions) {
    if (session.mode !== "live" || session.crewId !== crew.id) continue;
    if (session.activeAgentId) latest.set(session.activeAgentId, { session });
    for (const e of session.events) {
      if (e.kind === "worker_status" && e.agentId && e.agentId !== session.activeAgentId) {
        latest.set(e.agentId, { session, filter: { id: e.workerId, role: e.role, mode: e.mode } });
      }
    }
  }

  if (!model.hasTopology && model.programs.length === 0) {
    return null;
  }

  return (
    <section aria-labelledby="persistent-fleet-heading" className="space-y-6">
      {model.hasTopology ? (
        <div>
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2
              id="persistent-fleet-heading"
              className="text-[13px] font-semibold text-[var(--ink)]"
            >
              Persistent fleet
              <span className="tabular-nums ml-1.5 font-normal text-[var(--muted)]">
                {model.activeAgents.length}
              </span>
            </h2>
            {onOpenFile ? (
              <button
                type="button"
                onClick={() => onOpenFile("fleet.json")}
                className="font-mono-code text-[12px] text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
              >
                fleet.json
              </button>
            ) : null}
          </div>
          <ul className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {model.activeAgents.map((row) => {
              const run = latest.get(row.agent.id);
              return (
                <li key={row.agent.id} className="py-2.5">
                  <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <Sparkles
                          aria-hidden="true"
                          className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]"
                        />
                        <span className="text-[13px] font-medium text-[var(--ink)]">
                          {row.agent.name}
                        </span>
                        <span className="text-[12px] text-[var(--muted)]">
                          agent · {row.modeLabel} · {row.tierLabel}
                        </span>
                      </div>
                      <div className="mt-1">
                        <ExpandableText
                          text={row.agent.role}
                          maxLines={2}
                          className="text-[12.5px] leading-snug text-[var(--ink-secondary)]"
                        />
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
                        {desktopAction?.(row.agent.id)}
                        {run ? (
                          <button
                            type="button"
                            onClick={() =>
                              onInspect({
                                sessionId: run.session.sessionId,
                                ...(run.filter ? { filter: run.filter } : {}),
                              })
                            }
                            className="truncate text-left text-[12px] font-medium text-[var(--ink-secondary)] hover:underline"
                            aria-label={`View latest trace for ${row.agent.name}`}
                          >
                            {isRunning(run.session) ? "View live trace" : "View latest trace"}
                            {sessionTask(run.session) ? ` · ${sessionTask(run.session)}` : ""}
                          </button>
                        ) : null}
                      </div>
                      <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--muted)]">
                        {row.routeLabels.length > 0 ? (
                          <span>Routes: {row.routeLabels.join(", ")}</span>
                        ) : null}
                        {row.agent.boundSkills.length > 0 ? (
                          <span>
                            {row.agent.boundSkills.length}{" "}
                            {row.agent.boundSkills.length === 1 ? "skill" : "skills"}
                          </span>
                        ) : null}
                        {row.agent.allowedTools.length > 0 ? (
                          <span>
                            {row.agent.allowedTools.length}{" "}
                            {row.agent.allowedTools.length === 1 ? "tool" : "tools"}
                          </span>
                        ) : null}
                        <span>Max {row.agent.maxSteps} steps</span>
                      </div>
                    </div>
                    {onOpenFile ? (
                      <button
                        type="button"
                        onClick={() => onOpenFile(row.agent.specPath)}
                        className="font-mono-code shrink-0 text-[11.5px] text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
                      >
                        {row.agent.specPath}
                      </button>
                    ) : (
                      <span className="font-mono-code shrink-0 text-[11.5px] text-[var(--muted)]">
                        {row.agent.specPath}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>

          {model.retiredAgents.length > 0 ? (
            <div className="mt-2.5">
              <button
                type="button"
                aria-expanded={showRetired}
                onClick={() => setShowRetired((v) => !v)}
                className="inline-flex items-center gap-1 text-[12px] text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)]"
              >
                <span className="tabular-nums">Retired roles ({model.retiredAgents.length})</span>
                <ChevronDown
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 transition-transform duration-150 ${showRetired ? "rotate-180" : ""}`}
                />
              </button>
              {showRetired ? (
                <ul className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                  {model.retiredAgents.map((row) => (
                    <li
                      key={row.agent.id}
                      className="flex flex-wrap items-baseline justify-between gap-3 py-2 text-[12.5px] text-[var(--muted)]"
                    >
                      <span className="line-through">{row.agent.name}</span>
                      <span className="font-mono-code text-[11.5px]">{row.agent.specPath}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {model.programs.length > 0 ? (
        <div>
          <h3 className="text-[13px] font-semibold text-[var(--ink)]">
            Autonomous software
            <span className="tabular-nums ml-1.5 font-normal text-[var(--muted)]">
              {model.programs.length}
            </span>
          </h3>
          <p className="mt-0.5 text-[12.5px] text-[var(--muted)]">
            Deterministic programs pinned by content hash that execute at $0 model cost and wake an
            agent only when judgment is needed.
          </p>
          <ul className="mt-3 divide-y divide-[var(--border)] border-y border-[var(--border)]">
            {model.programs.map((row) => (
              <li key={row.program.id} className="py-2.5">
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <Code2
                        aria-hidden="true"
                        className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]"
                      />
                      {onOpenFile ? (
                        <button
                          type="button"
                          onClick={() => onOpenFile(row.program.path)}
                          className="font-mono-code text-[12.5px] font-medium text-[var(--ink)] hover:underline"
                        >
                          {row.program.path}
                        </button>
                      ) : (
                        <span className="font-mono-code text-[12.5px] font-medium text-[var(--ink)]">
                          {row.program.path}
                        </span>
                      )}
                      <span className="tabular-nums text-[12px] text-[var(--muted)]">
                        script · $0
                      </span>
                      {row.hasError ? (
                        <span className="inline-flex items-center gap-1 text-[12px] text-[var(--danger)]">
                          <span
                            aria-hidden="true"
                            className="inline-block h-1.5 w-1.5 rounded-full bg-[var(--danger)]"
                          />
                          Error
                        </span>
                      ) : null}
                    </div>
                    {row.program.description ? (
                      <p className="mt-1 text-[12.5px] leading-snug text-[var(--ink-secondary)]">
                        {row.program.description}
                      </p>
                    ) : null}
                    {row.lastError ? (
                      <p className="mt-1 text-[12px] leading-snug text-[var(--danger)]">
                        {row.lastError}
                      </p>
                    ) : null}
                    <div className="tabular-nums mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--muted)]">
                      <span>{row.triggerLabels.join(" · ")}</span>
                      {row.program.health ? (
                        <span>
                          {row.program.health.totalRuns.toLocaleString()} automatic{" "}
                          {row.program.health.totalRuns === 1 ? "run" : "runs"}
                        </span>
                      ) : null}
                      {row.escalations > 0 ? (
                        <span>
                          {row.escalations} {row.escalations === 1 ? "escalation" : "escalations"}
                        </span>
                      ) : null}
                      {(row.program.pinnedAllowedTools?.length ?? 0) > 0 ? (
                        <span>
                          {row.program.pinnedAllowedTools?.length} pinned read-only{" "}
                          {row.program.pinnedAllowedTools?.length === 1 ? "tool" : "tools"}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {row.shortHash ? (
                    <span className="font-mono-code shrink-0 text-[11.5px] text-[var(--muted)]">
                      sha256:{row.shortHash}
                    </span>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
