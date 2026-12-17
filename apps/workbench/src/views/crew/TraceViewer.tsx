import type { FleetTopology, SessionRecord, TraceEvent } from "@horizon/core";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Maximize2,
  Minimize2,
  RefreshCw,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { ExpandableCodeBlock, ExpandableText } from "../../components/ExpandableText";
import {
  type AgentTraceFilter,
  FleetGraph,
  eventMatchesAgent,
  isRunning,
  resolveRootRoleLabel,
  sessionTask,
} from "./FleetGraph";
import type { TraceTarget } from "./PersistentFleetPanel";

interface TraceViewerProps {
  readonly sessions: readonly SessionRecord[];
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly fleetTopology?: FleetTopology;
  readonly desktopAction: (agentId: string) => ReactNode;
  readonly traceTarget?: TraceTarget;
}

type Selection =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "event"; readonly sessionId: string; readonly seq: number };

function formatClock(ms: number): string {
  return new Date(ms).toISOString().slice(11, 19);
}

function formatDuration(ms: number): string {
  if (ms < 1) {
    return "<1ms";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  return `${(ms / 1000).toFixed(2)}s`;
}

function sessionBounds(session: SessionRecord): {
  readonly startMs: number;
  readonly totalMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
} {
  let endMs = session.startedAtMs;
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const evt of session.events) {
    const dur =
      evt.kind === "llm_turn"
        ? evt.durationMs
        : evt.kind === "tool_call"
          ? (evt.durationMs ?? 0)
          : 0;
    if (evt.atMs + dur > endMs) {
      endMs = evt.atMs + dur;
    }
    if (evt.kind === "llm_turn") {
      inputTokens += evt.inputTokens;
      outputTokens += evt.outputTokens;
      costUsd += evt.costUsd;
    }
  }
  return {
    startMs: session.startedAtMs,
    totalMs: Math.max(1, endMs - session.startedAtMs),
    inputTokens,
    outputTokens,
    costUsd,
  };
}

function eventDurationMs(evt: TraceEvent, nextEvt?: TraceEvent): number {
  if (evt.kind === "llm_turn") {
    return evt.durationMs;
  }
  if (evt.kind === "tool_call") {
    return evt.durationMs ?? (nextEvt ? Math.max(0, nextEvt.atMs - evt.atMs) : 0);
  }
  if (evt.kind === "clock_advance") {
    return Math.max(0, evt.toMs - evt.fromMs);
  }
  return 0;
}

function hasToolError(evt: TraceEvent): boolean {
  return (
    evt.kind === "tool_call" &&
    typeof evt.result === "object" &&
    evt.result !== null &&
    "error" in (evt.result as Record<string, unknown>)
  );
}

function spanLabel(evt: TraceEvent): string {
  if (evt.kind === "inbound_trigger") {
    return `trigger: ${evt.topic}`;
  }
  if (evt.kind === "llm_turn") {
    return `chat ${evt.model}`;
  }
  if (evt.kind === "tool_call") {
    return `tool: ${evt.tool}`;
  }
  if (evt.kind === "clock_advance") {
    return `clock +${formatDuration(evt.toMs - evt.fromMs)}`;
  }
  if (evt.kind === "worker_status") {
    const tag = evt.status === "running" ? "spawn" : (evt.verdict ?? evt.status);
    return `${tag}: ${evt.role} [${evt.mode}]`;
  }
  return evt.outcome ?? "decision";
}

function prettyBlock(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function TraceViewer({
  sessions,
  loading,
  onRefresh,
  fleetTopology,
  traceTarget,
  desktopAction,
}: TraceViewerProps) {
  // Keep explicit links accessible even when newer sessions have pushed them
  // outside the recent window. A live refresh mustn't clear the inspector.
  const ordered = useMemo(() => {
    const target = traceTarget && sessions.find((s) => s.sessionId === traceTarget.sessionId);
    const recent = sessions.slice(-20).reverse();
    return target ? [target, ...recent.filter((s) => s !== target)] : recent;
  }, [sessions, traceTarget]);
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [agentFilter, setAgentFilter] = useState<AgentTraceFilter | null>(null);
  const [viewMode, setViewMode] = useState<"pretty" | "json">("pretty");
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!traceTarget) return;
    setExpanded({ [traceTarget.sessionId]: true });
    setAgentFilter(traceTarget.filter ?? null);
    setSelection({ kind: "session", sessionId: traceTarget.sessionId });
  }, [traceTarget]);

  const selectedSession = ordered.find((s) => s.sessionId === selection?.sessionId) ?? ordered[0];
  const currentFilter = selectedSession?.sessionId === selection?.sessionId ? agentFilter : null;
  const selectedEvent =
    selection?.kind === "event" && selection.sessionId === selectedSession?.sessionId
      ? selectedSession.events.find((e) => e.seq === selection.seq)
      : currentFilter &&
        selectedSession?.events.findLast(
          (e) => e.kind !== "clock_advance" && eventMatchesAgent(e, currentFilter),
        );

  function handleSelectAgent(filter: AgentTraceFilter | null) {
    setAgentFilter(filter);
    if (!selectedSession) return;
    setExpanded((prev) => ({ ...prev, [selectedSession.sessionId]: true }));
    setSelection({ kind: "session", sessionId: selectedSession.sessionId });
  }

  function toggleExpand(sessionId: string, open: boolean) {
    setExpanded((prev) => ({ ...prev, [sessionId]: !open }));
  }

  function copyJson() {
    const payload = selectedEvent ?? selectedSession;
    if (!payload) {
      return;
    }
    void navigator.clipboard?.writeText(JSON.stringify(payload, null, 2));
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  if (loading && ordered.length === 0) {
    return <p className="text-[12.5px] text-[var(--muted)]">Loading traces…</p>;
  }

  if (ordered.length === 0) {
    return (
      <div className="flex items-center justify-between border-y border-[var(--border)] py-4 text-[12.5px] text-[var(--muted)]">
        <span>No recorded runs yet. Trigger a run to inspect step-by-step traces.</span>
        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1 rounded-[6px] px-2 py-1 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
        >
          <RefreshCw aria-hidden="true" className="h-3 w-3" /> Refresh
        </button>
      </div>
    );
  }

  const rawPayload = selectedEvent ?? selectedSession;
  const inspectorHeading = selectedEvent
    ? spanLabel(selectedEvent)
    : (selectedSession?.outcome?.summary ?? "Run in progress");

  return (
    <div className="space-y-4">
      <FleetGraph
        key={selectedSession?.sessionId}
        session={selectedSession ?? null}
        desktopAction={desktopAction}
        {...(fleetTopology ? { fleetTopology } : {})}
        selectedFilter={currentFilter}
        onSelectFilter={handleSelectAgent}
      />
      <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg)]">
        <div
          className={
            inspectorExpanded
              ? "grid h-[68vh] min-h-[540px] max-h-[820px] grid-cols-1"
              : "grid grid-cols-1 divide-y divide-[var(--border)] lg:h-[68vh] lg:min-h-[540px] lg:max-h-[820px] lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] lg:divide-x lg:divide-y-0"
          }
        >
          {/* Left pane: hierarchical waterfall timeline (hidden when inspector is expanded) */}
          {!inspectorExpanded ? (
            <div className="flex min-h-0 min-w-0 flex-col">
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border)] bg-[var(--sidebar)] px-3 py-2 text-[12px] text-[var(--muted)]">
                <span className="tabular-nums">
                  {ordered.length} {ordered.length === 1 ? "run" : "runs"}
                </span>
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={loading}
                  className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-40"
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={`h-3 w-3 ${loading ? "spin-slow" : ""}`}
                  />
                  Refresh
                </button>
              </div>
              <div className="max-h-[480px] min-h-0 flex-1 divide-y divide-[var(--border)] overflow-y-auto lg:max-h-none">
                {ordered.map((session) => {
                  const bounds = sessionBounds(session);
                  const isOpen = expanded[session.sessionId] ?? session === ordered[0];
                  const isSelected = selection?.kind !== "event" && selectedSession === session;
                  const isActiveGraphSession = selectedSession?.sessionId === session.sessionId;
                  const visibleEvents = session.events.filter(
                    (e) =>
                      e.kind !== "clock_advance" &&
                      (!currentFilter ||
                        !isActiveGraphSession ||
                        eventMatchesAgent(e, currentFilter)),
                  );
                  const runTitle = [
                    resolveRootRoleLabel(session, fleetTopology),
                    sessionTask(session),
                    isRunning(session) ? "Running" : session.outcome?.summary,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <div key={session.sessionId}>
                      <div
                        className={`flex items-center gap-2 px-2.5 py-2 text-[12px] transition-colors duration-150 ${
                          isSelected ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--surface-hover)]"
                        }`}
                      >
                        <span className="font-mono-code tabular-nums w-[58px] shrink-0 text-[11px] text-[var(--muted)]">
                          {formatClock(session.startedAtMs)}
                        </span>
                        <button
                          type="button"
                          aria-label={isOpen ? "Collapse run spans" : "Expand run spans"}
                          aria-expanded={isOpen}
                          onClick={() => toggleExpand(session.sessionId, isOpen)}
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[var(--muted)] hover:text-[var(--ink)]"
                        >
                          {isOpen ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          title={runTitle}
                          onClick={() => {
                            if (selectedSession?.sessionId !== session.sessionId) {
                              setAgentFilter(null);
                            }
                            setSelection({ kind: "session", sessionId: session.sessionId });
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        >
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              isRunning(session)
                                ? "bg-[var(--live)]"
                                : session.outcome?.passed === false
                                  ? "bg-[var(--danger)]"
                                  : "bg-[var(--muted)]"
                            }`}
                          />
                          <span className="tabular-nums w-[30px] shrink-0 rounded border border-[var(--border)] px-1 text-center text-[10.5px] text-[var(--muted)]">
                            {visibleEvents.length}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">
                            {runTitle}
                          </span>
                          <span className="relative hidden h-1.5 w-[64px] shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)] sm:block">
                            <span className="absolute inset-y-0 left-0 w-full rounded-full bg-[var(--accent)]" />
                          </span>
                          <span className="font-mono-code tabular-nums w-[54px] shrink-0 text-right text-[11px] text-[var(--ink)]">
                            {formatDuration(bounds.totalMs)}
                          </span>
                        </button>
                      </div>

                      {isOpen ? (
                        <ul className="border-t border-[var(--border)] bg-[var(--bg)]">
                          {visibleEvents.map((evt, idx) => {
                            const dur = eventDurationMs(evt, visibleEvents[idx + 1]);
                            const offsetPct = Math.min(
                              96,
                              Math.max(0, ((evt.atMs - bounds.startMs) / bounds.totalMs) * 100),
                            );
                            const widthPct = Math.min(
                              100 - offsetPct,
                              Math.max(3, (dur / bounds.totalMs) * 100),
                            );
                            const active = selectedEvent === evt;
                            const errored = hasToolError(evt);
                            const label = spanLabel(evt);
                            const barColor = errored
                              ? "bg-[var(--danger)]"
                              : evt.kind === "worker_status"
                                ? evt.status === "running"
                                  ? "bg-[var(--accent)]"
                                  : evt.status === "failed"
                                    ? "bg-[var(--danger)]"
                                    : "bg-[var(--live)]"
                                : evt.kind === "llm_turn"
                                  ? "bg-[var(--accent)]"
                                  : "bg-[var(--ink-secondary)]";
                            return (
                              <li key={`${session.sessionId}-${evt.seq}`}>
                                <button
                                  type="button"
                                  title={label}
                                  onClick={() => {
                                    if (!isActiveGraphSession) setAgentFilter(null);
                                    setSelection({
                                      kind: "event",
                                      sessionId: session.sessionId,
                                      seq: evt.seq,
                                    });
                                  }}
                                  className={`flex w-full items-center gap-2 py-1.5 pr-2.5 pl-3 text-left text-[12px] transition-colors duration-150 ${
                                    active
                                      ? "bg-[var(--accent-soft)]"
                                      : "hover:bg-[var(--surface-hover)]"
                                  }`}
                                >
                                  <span className="font-mono-code tabular-nums w-[58px] shrink-0 text-[11px] text-[var(--muted)]">
                                    {formatClock(evt.atMs)}
                                  </span>
                                  <span
                                    aria-hidden="true"
                                    className="ml-2 h-3 w-2 shrink-0 border-b border-l border-[var(--border-strong)]"
                                  />
                                  <span
                                    className={`min-w-0 flex-1 truncate ${
                                      evt.kind === "tool_call" ? "font-mono-code text-[11.5px]" : ""
                                    } ${errored ? "text-[var(--danger)]" : "text-[var(--ink)]"}`}
                                  >
                                    {label}
                                  </span>
                                  <span className="relative hidden h-1.5 w-[64px] shrink-0 overflow-hidden rounded-full bg-[var(--surface-subtle)] sm:block">
                                    <span
                                      className={`absolute inset-y-0 rounded-full ${barColor}`}
                                      style={{ left: `${offsetPct}%`, width: `${widthPct}%` }}
                                    />
                                  </span>
                                  <span className="font-mono-code tabular-nums w-[54px] shrink-0 text-right text-[11px] text-[var(--muted)]">
                                    {dur > 0 ? formatDuration(dur) : "—"}
                                  </span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {/* Right pane: structured Pretty / JSON inspector */}
          <div className="flex min-h-0 min-w-0 flex-col bg-[var(--bg)]">
            {selectedSession ? (
              <>
                <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border)] bg-[var(--sidebar)] px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <ExpandableText
                      key={`${selectedSession.sessionId}-${selectedEvent?.seq ?? "session"}`}
                      text={inspectorHeading}
                      maxLines={2}
                      className="text-[12.5px] font-semibold leading-snug text-[var(--ink)]"
                    />
                    <div className="tabular-nums mt-0.5 text-[11.5px] text-[var(--muted)]">
                      {selectedSession.configVersion}
                      {selectedSession.mode === "replay" ? " · replay" : ""} ·{" "}
                      {formatClock(selectedEvent?.atMs ?? selectedSession.startedAtMs)}
                      {selectedEvent?.kind === "llm_turn"
                        ? ` · ${formatDuration(selectedEvent.durationMs)} · ↑${selectedEvent.inputTokens} ↓${selectedEvent.outputTokens} · $${selectedEvent.costUsd.toFixed(4)}`
                        : !selectedEvent
                          ? ` · ${formatDuration(sessionBounds(selectedSession).totalMs)}`
                          : ""}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <div
                      role="tablist"
                      aria-label="Trace view format"
                      className="inline-flex rounded-[7px] border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[11.5px]"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === "pretty"}
                        onClick={() => setViewMode("pretty")}
                        className={`rounded-[5px] px-2 py-0.5 transition-colors duration-150 ${
                          viewMode === "pretty"
                            ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                            : "text-[var(--muted)] hover:text-[var(--ink)]"
                        }`}
                      >
                        Pretty
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={viewMode === "json"}
                        onClick={() => setViewMode("json")}
                        className={`rounded-[5px] px-2 py-0.5 transition-colors duration-150 ${
                          viewMode === "json"
                            ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                            : "text-[var(--muted)] hover:text-[var(--ink)]"
                        }`}
                      >
                        JSON
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => setInspectorExpanded((v) => !v)}
                      aria-label={
                        inspectorExpanded ? "Restore split trace view" : "Expand trace inspector"
                      }
                      title={inspectorExpanded ? "Restore split view" : "Expand full width"}
                      className="inline-flex h-6 items-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                    >
                      {inspectorExpanded ? (
                        <>
                          <Minimize2 className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">Split</span>
                        </>
                      ) : (
                        <>
                          <Maximize2 className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">Expand</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={copyJson}
                      title="Copy JSON"
                      aria-label="Copy JSON"
                      className="inline-flex h-6 w-6 items-center justify-center rounded-[6px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                    >
                      {copied ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                <div className="max-h-[540px] min-h-0 flex-1 overflow-y-auto p-3.5 lg:max-h-none">
                  {viewMode === "json" ? (
                    <ExpandableCodeBlock
                      content={JSON.stringify(rawPayload, null, 2)}
                      defaultMaxLines={40}
                      defaultMaxChars={4_000}
                      collapsedMaxHeightClass="max-h-[480px]"
                    />
                  ) : selectedEvent ? (
                    <EventDetail event={selectedEvent} />
                  ) : (
                    <SessionDetail session={selectedSession} />
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function SessionDetail({ session }: { readonly session: SessionRecord }) {
  const blocks = session.events.filter((e) => e.kind !== "clock_advance");
  return (
    <div className="space-y-3">
      {blocks.map((evt) => (
        <EventDetail key={`${session.sessionId}-blk-${evt.seq}`} event={evt} compact />
      ))}
    </div>
  );
}

function EventDetail({
  event,
  compact = false,
}: {
  readonly event: TraceEvent;
  readonly compact?: boolean;
}) {
  if (event.kind === "inbound_trigger") {
    return (
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span className="min-w-0 truncate font-medium text-[var(--ink)]">
            trigger · {event.topic}
          </span>
          <span className="shrink-0 text-[var(--muted)]">{event.actor}</span>
        </div>
        <div className="px-3 py-2">
          <ExpandableCodeBlock
            content={prettyBlock(event.payload)}
            defaultMaxLines={compact ? 10 : 18}
            contentClassName="text-[var(--ink-secondary)]"
          />
        </div>
      </div>
    );
  }

  if (event.kind === "llm_turn") {
    return (
      <div className="space-y-2.5">
        {!compact && event.promptPreview ? (
          <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
            <div className="border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--ink)]">
              prompt
            </div>
            <div className="px-3 py-2">
              <ExpandableCodeBlock
                content={event.promptPreview}
                mono={false}
                defaultMaxLines={18}
                contentClassName="text-[12px] text-[var(--ink-secondary)]"
              />
            </div>
          </div>
        ) : null}
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
            <span className="min-w-0 truncate font-medium text-[var(--ink)]">
              assistant · {event.model}
            </span>
            <span className="tabular-nums shrink-0 text-[var(--muted)]">
              {formatDuration(event.durationMs)}
              {event.inputTokens + event.outputTokens > 0
                ? ` · ↑${event.inputTokens} ↓${event.outputTokens}`
                : ""}
            </span>
          </div>
          <div className="px-3 py-2">
            <ExpandableCodeBlock
              content={prettyBlock(event.responsePreview)}
              defaultMaxLines={compact ? 12 : 20}
            />
          </div>
        </div>
      </div>
    );
  }

  if (event.kind === "tool_call") {
    const errored = hasToolError(event);
    return (
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span
            className={`font-mono-code min-w-0 truncate font-medium ${errored ? "text-[var(--danger)]" : "text-[var(--ink)]"}`}
          >
            tool · {event.tool}
          </span>
          <span className="tabular-nums shrink-0 text-[var(--muted)]">
            {event.effect}
            {event.durationMs !== undefined ? ` · ${formatDuration(event.durationMs)}` : ""}
          </span>
        </div>
        <div className="divide-y divide-[var(--border)]">
          <div className="px-3 py-2">
            <ExpandableCodeBlock
              label="Arguments"
              content={prettyBlock(event.args)}
              defaultMaxLines={compact ? 8 : 16}
            />
          </div>
          <div className="px-3 py-2">
            <ExpandableCodeBlock
              label="Output"
              content={prettyBlock(event.result)}
              defaultMaxLines={compact ? 10 : 18}
              contentClassName="text-[var(--ink-secondary)]"
            />
          </div>
        </div>
      </div>
    );
  }

  if (event.kind === "worker_status") {
    return (
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span className="min-w-0 truncate font-medium text-[var(--ink)]">
            {event.role} · {event.mode} (depth {event.depth})
          </span>
          <span className="font-mono-code tabular-nums shrink-0 text-[var(--muted)]">
            {event.model} · {event.verdict ?? event.status}
          </span>
        </div>
        <div className="space-y-1.5 px-3 py-2 text-[12.5px] leading-[1.55] text-[var(--ink)]">
          {event.taskPreview ? (
            <ExpandableText
              text={`Task: ${event.taskPreview}`}
              maxLines={3}
              className="text-[var(--muted)]"
            />
          ) : null}
          {event.summary ? <ExpandableText text={event.summary} maxLines={4} /> : null}
          {event.stepsUsed !== undefined || event.costUsd !== undefined ? (
            <p className="tabular-nums text-[11.5px] text-[var(--muted)]">
              {event.stepsUsed ?? 0} turns · {event.toolCalls ?? 0} tools
              {event.costUsd !== undefined ? ` · $${event.costUsd.toFixed(4)}` : ""}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  if (event.kind === "decision") {
    return (
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span className="min-w-0 truncate font-medium text-[var(--ink)]">
            decision · {event.outcome ?? "completed"}
          </span>
          <span className="shrink-0 text-[var(--muted)]">
            {event.plane === "script" ? "script · $0" : "agent"}
          </span>
        </div>
        <div className="px-3 py-2">
          <ExpandableText
            text={event.summary}
            maxLines={4}
            className="text-[12.5px] leading-[1.55] text-[var(--ink)]"
          />
        </div>
      </div>
    );
  }

  return null;
}
