import {
  type Crew,
  type HarnessArtifact,
  type MetaProposal,
  type PatchTargetKind,
  type ReplayCase,
  type ReplayVerdict,
  type SessionRecord,
  crewCodeShare,
} from "@horizon/core";
import { ChevronDown, ChevronRight, Code2, Monitor, Shield, Sparkles, Zap } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { DiffReview, parseDiff } from "../../components/DiffReview";
import { ExpandableText } from "../../components/ExpandableText";
import { LineChart } from "../../components/LineChart";
import { AgentDesktopDialog } from "./AgentDesktopDialog";
import { FilesPanel } from "./FilesPanel";
import { PersistentFleetPanel, type TraceTarget } from "./PersistentFleetPanel";
import { TraceViewer } from "./TraceViewer";

const TARGET_SURFACE_LABELS: Partial<Record<PatchTargetKind, string>> = {
  fleet_topology: "Fleet structure",
  agent: "Agent spec",
  script: "Autonomous code",
  skill: "Skill",
  routine: "Routine",
  eval: "Regression eval",
  hard_policy: "Guardrail policy",
  budget_cap: "Budget cap",
  connector_scope: "Connector access",
};

interface HowItRunsTabProps {
  readonly crew: Crew;
  readonly artifacts: readonly HarnessArtifact[];
  readonly proposals: readonly MetaProposal[];
  readonly replayCases?: readonly ReplayCase[];
  readonly onRollbackPatch: (proposalId: string) => void;
  readonly onRollbackCanary: (canaryId: string) => void;
  readonly onRunMetaLoop: () => void | Promise<void>;
  readonly api?: ControlPlane;
  readonly onLoadSessions?: () => Promise<readonly SessionRecord[]>;
  readonly initialSessionId?: string;
  readonly traceRevision?: number;
}

function formatHistoryLabels(
  count: number,
  timestamps: readonly number[] | undefined,
): readonly string[] {
  if (!timestamps || timestamps.length !== count || count === 0) {
    return Array.from({ length: count }, (_, i) => (i === count - 1 ? "Latest" : `Run ${i + 1}`));
  }
  const first = Math.min(...timestamps);
  const last = Math.max(...timestamps);
  const multiDay = last - first >= 24 * 60 * 60 * 1000;
  return timestamps.map((ms, i) => {
    const date = new Date(ms);
    if (multiDay) {
      return date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    }
    const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return `Run ${i + 1} · ${time}`;
  });
}

export function formatTrajectorySummary(verdict: ReplayVerdict | undefined): string | null {
  const ts = verdict?.trajectorySummary;
  if (!ts || (ts.totalCycles <= 1 && ts.simulatedDays <= 0)) {
    return null;
  }
  const parts: string[] = [];
  if (ts.simulatedDays > 0) {
    parts.push(`Simulated ${Number(ts.simulatedDays.toFixed(1))}d`);
  } else {
    parts.push("Simulated");
  }
  parts.push(`${ts.totalCycles} ${ts.totalCycles === 1 ? "cycle" : "cycles"}`);
  if (ts.scheduledEventsFired > 0) {
    parts.push(
      `${ts.scheduledEventsFired} ${ts.scheduledEventsFired === 1 ? "world event" : "world events"}`,
    );
  }
  if (ts.programRunsAtZeroCost > 0) {
    parts.push(
      `${ts.programRunsAtZeroCost} $0 ${ts.programRunsAtZeroCost === 1 ? "program run" : "program runs"}`,
    );
  }
  return parts.join(" · ");
}

function replaySummary(verdict: ReplayVerdict | undefined): string | null {
  if (!verdict) {
    return null;
  }
  const targets = verdict.cases.filter((c) => c.role === "target");
  const guards = verdict.cases.filter((c) => c.role === "guard");
  const targetPassed = targets.filter((c) => c.runsPassed === c.runsTotal).length;
  const guardHeld = guards.filter(
    (c) =>
      c.runsTotal > 0 &&
      c.controlRunsTotal > 0 &&
      c.runsPassed / c.runsTotal >= c.controlRunsPassed / c.controlRunsTotal,
  ).length;
  const parts: string[] = [];
  if (targets.length > 0) {
    parts.push(`${targetPassed}/${targets.length} fixed`);
  }
  if (guards.length > 0) {
    parts.push(`${guardHeld}/${guards.length} past checks held`);
  }
  parts.push(`${verdict.runsPerCase} trials each`);
  return parts.join(" · ");
}

export function HowItRunsTab({
  crew,
  artifacts,
  proposals,
  replayCases = [],
  onRollbackPatch,
  onRollbackCanary,
  onRunMetaLoop,
  onLoadSessions,
  api,
  initialSessionId,
  traceRevision = 0,
}: HowItRunsTabProps) {
  const [desktopAgentId, setDesktopAgentId] = useState<string | null>(null);
  const [traceTarget, setTraceTarget] = useState<TraceTarget | undefined>(
    initialSessionId ? { sessionId: initialSessionId } : undefined,
  );
  const tracesRef = useRef<HTMLElement | null>(null);
  const desktopAction = (agentId: string) =>
    api ? (
      <button
        type="button"
        onClick={() => setDesktopAgentId(agentId)}
        className="inline-flex shrink-0 items-center gap-1.5 text-[12px] font-medium text-[var(--ink-secondary)] hover:underline"
      >
        <Monitor aria-hidden="true" className="h-3.5 w-3.5" />
        Open desktop
      </button>
    ) : null;
  const [showFiles, setShowFiles] = useState(false);
  const [focusFilePath, setFocusFilePath] = useState<string | null>(null);
  const [sessions, setSessions] = useState<readonly SessionRecord[]>([]);
  const [loadingTraces, setLoadingTraces] = useState(false);
  const [expandedProposalId, setExpandedProposalId] = useState<string | null>(null);
  const [optimizing, setOptimizing] = useState(false);
  const filesSectionRef = useRef<HTMLElement | null>(null);
  const loadSessionsRef = useRef(onLoadSessions);
  loadSessionsRef.current = onLoadSessions;
  const hasSessionLoader = Boolean(onLoadSessions);

  function openHarnessFile(path: string) {
    setFocusFilePath(path);
    setShowFiles(true);
    filesSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  const request = useRef(0);
  const loadTraces = useCallback(async (silent = false) => {
    const id = ++request.current;
    const loader = loadSessionsRef.current;
    if (!loader) {
      return;
    }
    if (!silent) {
      setLoadingTraces(true);
    }
    try {
      const loaded = await loader();
      if (request.current === id) setSessions(loaded);
    } finally {
      if (request.current === id) {
        setLoadingTraces(false);
      }
    }
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload traces on crew switch or live SSE progress events
  useEffect(() => {
    if (hasSessionLoader) {
      void loadTraces(traceRevision > 0);
    }
  }, [crew.id, hasSessionLoader, loadTraces, traceRevision]);
  const fleet = crew.fleet;
  const desktopAgent = fleet?.topology?.agents.find(
    (a) => a.id === desktopAgentId && a.status === "active",
  );
  const code = crewCodeShare(crew);
  const history = crew.codeShareHistory ?? [];
  const historyTimestamps =
    crew.codeShareTimestamps && crew.codeShareTimestamps.length === history.length
      ? crew.codeShareTimestamps
      : sessions.length >= history.length && history.length > 0
        ? [...sessions]
            .sort((a, b) => a.startedAtMs - b.startedAtMs)
            .slice(-history.length)
            .map((s) => s.startedAtMs)
        : undefined;
  const historyLabels = formatHistoryLabels(history.length, historyTimestamps);
  const watchdogGuards = replayCases.filter((c) => c.origin === "watchdog_rollback");
  const improvements = [
    ...proposals
      .filter(
        (p) =>
          p.status === "promoted" ||
          p.status === "rolled_back" ||
          p.status === "needs_review" ||
          p.status === "dismissed",
      )
      .map((p) => {
        const replay = replaySummary(p.replayVerdict);
        const surface = p.targetKind ? TARGET_SURFACE_LABELS[p.targetKind] : undefined;
        const versionDelta =
          p.baseVersion && p.candidateVersion
            ? p.status === "rolled_back"
              ? `${p.candidateVersion} → ${p.baseVersion}`
              : `${p.baseVersion} → ${p.candidateVersion}`
            : undefined;
        const detailParts = [
          surface,
          versionDelta,
          replay ? `${p.metaAgentName} · ${p.metricImpact} · ${replay}` : p.metricImpact,
        ].filter((part): part is string => Boolean(part));
        return {
          id: p.id,
          title: p.title,
          rationale: p.rationale,
          detail: detailParts.join(" · "),
          rolledBack: p.status === "rolled_back",
          needsReview: p.status === "needs_review",
          dismissed: p.status === "dismissed",
          targetPath: p.targetPath,
          companionPaths: (p.companionFiles ?? []).map((f) => f.path),
          diffPreview: p.diffPreview,
          verdict: p.replayVerdict,
          rollback:
            p.candidateVersion === crew.harnessVersion ? () => onRollbackPatch(p.id) : undefined,
        };
      }),
    ...(crew.canaries ?? []).map((c) => ({
      id: c.id,
      title: `Testing: ${c.label}`,
      rationale: undefined as string | undefined,
      detail: `${c.trafficPercent}% of traffic · ${c.metric}`,
      rolledBack: c.status === "rolled_back",
      needsReview: false,
      dismissed: false,
      targetPath: undefined as string | undefined,
      companionPaths: [] as readonly string[],
      diffPreview: undefined as string | undefined,
      verdict: undefined as ReplayVerdict | undefined,
      rollback: () => onRollbackCanary(c.id),
    })),
  ];

  return (
    <div className="space-y-10">
      <section aria-labelledby="strip-heading">
        <h2 id="strip-heading" className="text-[13px] font-semibold">
          Every run, start to finish
        </h2>
        <ol className="mt-3 grid grid-cols-1 border-y border-[var(--border)] sm:grid-cols-4 sm:divide-x sm:divide-[var(--border)]">
          <Step
            icon={<Zap className="h-3.5 w-3.5" />}
            title="Triggers"
            items={fleet?.triggers.map((t) => t.label) ?? []}
          />
          <Step
            icon={<Code2 className="h-3.5 w-3.5" />}
            title={history.length ? `Code · ${code}%` : "Code"}
            items={fleet?.scripts.map((s) => s.path) ?? []}
            mono
          />
          <Step
            icon={<Sparkles className="h-3.5 w-3.5" />}
            title={history.length ? `AI agents · ${100 - code}%` : "AI agents"}
            items={
              fleet?.topology?.agents.filter((a) => a.status === "active").map((a) => a.name) ??
              fleet?.agents.map((a) => a.name) ??
              []
            }
          />
          <Step
            icon={<Shield className="h-3.5 w-3.5" />}
            title="Firewall"
            items={[
              "Checks every action against guardrails",
              ...(fleet?.actions.map((a) => a.label) ?? []),
            ]}
            last
          />
        </ol>
      </section>

      {onLoadSessions ? (
        <section
          ref={tracesRef}
          aria-labelledby="traces-heading"
          className="scroll-mt-16 space-y-3"
        >
          <h2 id="traces-heading" className="text-[13px] font-semibold">
            Execution traces
          </h2>
          <TraceViewer
            sessions={sessions}
            loading={loadingTraces}
            onRefresh={() => void loadTraces()}
            desktopAction={desktopAction}
            {...(fleet?.topology ? { fleetTopology: fleet.topology } : {})}
            {...(traceTarget ? { traceTarget } : {})}
          />
        </section>
      ) : null}
      <PersistentFleetPanel
        crew={crew}
        onOpenFile={openHarnessFile}
        desktopAction={desktopAction}
        sessions={sessions}
        onInspect={(target) => {
          setTraceTarget(target);
          tracesRef.current?.scrollIntoView({ block: "start" });
        }}
      />
      {desktopAgent && api ? (
        <AgentDesktopDialog
          api={api}
          crewId={crew.id}
          agentId={desktopAgent.id}
          agentName={desktopAgent.name}
          onClose={() => setDesktopAgentId(null)}
        />
      ) : null}

      <section aria-labelledby="improve-heading">
        <div className="flex items-center justify-between gap-4">
          <h2 id="improve-heading" className="text-[13px] font-semibold">
            Self-improvement
          </h2>
          <Button
            variant="ghost"
            disabled={optimizing}
            onClick={() => {
              setOptimizing(true);
              void Promise.resolve(onRunMetaLoop()).finally(() => setOptimizing(false));
            }}
            className="h-7 px-2.5 text-[12.5px]"
          >
            {optimizing ? "Optimizing…" : "Run optimization"}
          </Button>
        </div>
        {history.length > 1 && history.some((v) => v > 0) ? (
          <div className="mt-4">
            <div className="mb-2 flex items-baseline justify-between gap-4">
              <span className="text-[12.5px] font-medium text-[var(--ink)]">
                Share of decisions made without model calls
              </span>
              <span className="tabular-nums text-[12px] text-[var(--muted)]">
                {code}% code · {100 - code}% AI
              </span>
            </div>
            <LineChart
              label="Share of decisions made without model calls"
              points={history.map((value, i) => ({
                value,
                label: historyLabels[i] ?? `Run ${i + 1}`,
              }))}
              format={(v) => `${Math.round(v)}%`}
              minValue={0}
              maxValue={100}
              height={150}
            />
          </div>
        ) : null}
        <ul className="mt-4 divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {improvements.map((item) => {
            const open = expandedProposalId === item.id;
            const trajectoryLine = formatTrajectorySummary(item.verdict);
            return (
              <li key={item.id} className="py-2.5">
                <div className="flex items-start gap-4">
                  <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setExpandedProposalId(open ? null : item.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div
                      className={`break-words text-[13px] leading-snug ${item.rolledBack ? "text-[var(--muted)] line-through" : "text-[var(--ink)]"}`}
                    >
                      {item.title}
                    </div>
                    <div className="tabular-nums mt-0.5 break-words text-[12px] leading-snug text-[var(--muted)]">
                      {item.detail}
                    </div>
                  </button>
                  {item.rolledBack ? (
                    <span className="shrink-0 text-[12px] text-[var(--muted)]">Rolled back</span>
                  ) : item.needsReview ? (
                    <span className="shrink-0 text-[12px] text-[var(--muted)]">In Inbox</span>
                  ) : item.dismissed ? (
                    <span className="shrink-0 text-[12px] text-[var(--muted)]">Dismissed</span>
                  ) : !item.rollback ? (
                    <span className="shrink-0 text-[12px] text-[var(--muted)]">
                      Earlier version
                    </span>
                  ) : (
                    <Button
                      variant="ghost"
                      onClick={item.rollback}
                      className="h-7 shrink-0 px-2.5 text-[12.5px]"
                    >
                      Rollback
                    </Button>
                  )}
                </div>
                {open && (item.rationale || item.diffPreview || item.verdict) ? (
                  <div className="mt-3 space-y-2.5">
                    {item.rationale ? (
                      <ExpandableText
                        text={item.rationale}
                        maxLines={3}
                        className="text-[12.5px] leading-[1.5] text-[var(--ink-secondary)]"
                      />
                    ) : null}
                    {item.diffPreview ? (
                      <DiffReview
                        title={item.targetPath ?? "patch"}
                        lines={parseDiff(item.diffPreview)}
                      />
                    ) : null}
                    {item.companionPaths.length > 0 ? (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-[var(--muted)]">
                        <span>Companion files:</span>
                        {item.companionPaths.map((p) => (
                          <button
                            key={p}
                            type="button"
                            onClick={() => openHarnessFile(p)}
                            className="font-mono-code text-[11.5px] text-[var(--ink-secondary)] hover:underline"
                          >
                            {p}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    {item.verdict ? (
                      <div className="tabular-nums space-y-1 text-[12px] text-[var(--muted)]">
                        {trajectoryLine ? (
                          <div className="text-[var(--ink-secondary)]">{trajectoryLine}</div>
                        ) : null}
                        {item.verdict.cases.map((c) => (
                          <div key={c.caseId} className="flex items-center justify-between gap-4">
                            <span
                              title={`${c.role} · ${c.caseId}`}
                              className="truncate font-mono-code text-[11.5px]"
                            >
                              {c.role} · {c.caseId}
                            </span>
                            <span className="shrink-0">
                              candidate {c.runsPassed}/{c.runsTotal} vs control{" "}
                              {c.controlRunsPassed}/{c.controlRunsTotal}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
          {improvements.length === 0 ? (
            <li className="py-2.5 text-[12.5px] text-[var(--muted)]">No changes yet.</li>
          ) : null}
        </ul>
        {watchdogGuards.length > 0 ? (
          <div className="mt-5">
            <h3 className="text-[12.5px] font-semibold text-[var(--ink)]">
              Watchdog regression guards
              <span className="tabular-nums ml-1.5 font-normal text-[var(--muted)]">
                {watchdogGuards.length}
              </span>
            </h3>
            <p className="mt-0.5 text-[12px] text-[var(--muted)]">
              Live regressions automatically rolled back and pinned so future Meta-Loop replays must
              pass them before promoting.
            </p>
            <ul className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
              {watchdogGuards.map((rc) => (
                <li key={rc.id} className="py-2">
                  <div className="text-[12.5px] font-medium text-[var(--ink)]">{rc.title}</div>
                  <ExpandableText
                    text={rc.expectedOutcome}
                    maxLines={2}
                    className="mt-0.5 text-[12px] leading-snug text-[var(--muted)]"
                  />
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section ref={filesSectionRef}>
        <button
          type="button"
          aria-expanded={showFiles}
          onClick={() => setShowFiles((v) => !v)}
          className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[var(--ink)]"
        >
          Harness files
          <span className="tabular-nums font-normal text-[var(--muted)]">{artifacts.length}</span>
          <ChevronDown
            aria-hidden="true"
            className={`h-3.5 w-3.5 transition-transform duration-150 ${showFiles ? "rotate-180" : ""}`}
          />
        </button>
        {showFiles ? (
          <div className="mt-3">
            <FilesPanel artifacts={artifacts} sessions={sessions} focusPath={focusFilePath} />
          </div>
        ) : null}
      </section>
    </div>
  );
}

function Step({
  icon,
  title,
  items,
  mono = false,
  last = false,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly items: readonly string[];
  readonly mono?: boolean;
  readonly last?: boolean;
}) {
  return (
    <li className="relative min-w-0 px-4 py-3 first:pl-0">
      <div className="tabular-nums flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--ink)]">
        <span aria-hidden="true" className="text-[var(--muted)]">
          {icon}
        </span>
        {title}
      </div>
      <ul className="mt-1.5 space-y-1">
        {items.slice(0, 4).map((item) => (
          <li
            key={item}
            title={item}
            className={`line-clamp-2 break-words text-[12px] leading-snug text-[var(--muted)] ${mono ? "font-mono-code text-[11.5px]" : ""}`}
          >
            {item}
          </li>
        ))}
        {items.length > 4 ? (
          <li className="tabular-nums text-[11.5px] text-[var(--muted)]">
            +{items.length - 4} more
          </li>
        ) : null}
      </ul>
      {last ? null : (
        <ChevronRight
          aria-hidden="true"
          className="absolute top-3.5 -right-2 hidden h-4 w-4 bg-[var(--bg)] text-[var(--faint)] sm:block"
        />
      )}
    </li>
  );
}
