import type { SessionRecord, TraceEvent } from "@horizon/core";
import { Check, ChevronDown, ChevronRight, Copy, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { type AgentTraceFilter, FleetGraph, eventMatchesAgent } from "./FleetGraph";

interface TraceViewerProps {
  readonly sessions: readonly SessionRecord[];
  readonly loading: boolean;
  readonly onRefresh: () => void;
  readonly initialSessionId?: string;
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

export function TraceViewer({ sessions, loading, onRefresh, initialSessionId }: TraceViewerProps) {
  const ordered = useMemo(() => [...sessions].reverse().slice(0, 20), [sessions]);
  const [expanded, setExpanded] = useState<Readonly<Record<string, boolean>>>({});
  const [selection, setSelection] = useState<Selection | null>(null);
  const [agentFilter, setAgentFilter] = useState<AgentTraceFilter | null>(null);
  const [viewMode, setViewMode] = useState<"pretty" | "json">("pretty");
  const [copied, setCopied] = useState(false);

  const firstSessionId = ordered[0]?.sessionId;
  useEffect(() => {
    if (initialSessionId && ordered.some((s) => s.sessionId === initialSessionId)) {
      setExpanded((prev) => ({ ...prev, [initialSessionId]: true }));
      setSelection({ kind: "session", sessionId: initialSessionId });
      return;
    }
    if (!firstSessionId) {
      return;
    }
    setExpanded((prev) => (Object.keys(prev).length > 0 ? prev : { [firstSessionId]: true }));
    setSelection((prev) =>
      prev && ordered.some((s) => s.sessionId === prev.sessionId)
        ? prev
        : { kind: "session", sessionId: firstSessionId },
    );
  }, [firstSessionId, initialSessionId, ordered]);

  const selectedSession = ordered.find((s) => s.sessionId === selection?.sessionId) ?? ordered[0];
  const selectedEvent =
    selection?.kind === "event"
      ? selectedSession?.events.find((e) => e.seq === selection.seq)
      : undefined;

  function handleSelectAgent(filter: AgentTraceFilter | null) {
    setAgentFilter(filter);
    if (!filter || !selectedSession) {
      return;
    }
    setExpanded((prev) => ({ ...prev, [selectedSession.sessionId]: true }));
    const firstMatch = selectedSession.events.find(
      (e) => e.kind !== "clock_advance" && eventMatchesAgent(e, filter),
    );
    if (firstMatch) {
      setSelection({ kind: "event", sessionId: selectedSession.sessionId, seq: firstMatch.seq });
    }
  }

  function toggleExpand(sessionId: string) {
    setExpanded((prev) => ({ ...prev, [sessionId]: !prev[sessionId] }));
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

  return (
    <div className="space-y-4">
      <FleetGraph
        session={selectedSession ?? null}
        selectedFilter={agentFilter}
        onSelectFilter={handleSelectAgent}
      />
      <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="grid grid-cols-1 divide-y divide-[var(--border)] lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] lg:divide-x lg:divide-y-0">
          {/* Left pane: hierarchical waterfall timeline */}
          <div className="flex min-w-0 flex-col">
            <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--sidebar)] px-3 py-2 text-[12px] text-[var(--muted)]">
              <span className="tabular-nums">
                {ordered.length} {ordered.length === 1 ? "run" : "runs"}
              </span>
              <button
                type="button"
                onClick={onRefresh}
                disabled={loading}
                className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-40"
              >
                <RefreshCw aria-hidden="true" className={`h-3 w-3 ${loading ? "spin-slow" : ""}`} />
                Refresh
              </button>
            </div>
            <div className="max-h-[460px] overflow-y-auto divide-y divide-[var(--border)]">
              {ordered.map((session) => {
                const bounds = sessionBounds(session);
                const isOpen = Boolean(expanded[session.sessionId]);
                const isSelected =
                  selection?.kind === "session" && selection.sessionId === session.sessionId;
                const isActiveGraphSession = selectedSession?.sessionId === session.sessionId;
                const visibleEvents = session.events.filter(
                  (e) =>
                    e.kind !== "clock_advance" &&
                    (!agentFilter || !isActiveGraphSession || eventMatchesAgent(e, agentFilter)),
                );
                return (
                  <div key={session.sessionId}>
                    <div
                      className={`flex items-center gap-2 px-2.5 py-2 text-[12px] transition-colors duration-150 ${
                        isSelected ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <span className="font-mono-code tabular-nums w-[56px] shrink-0 text-[11px] text-[var(--muted)]">
                        {formatClock(session.startedAtMs)}
                      </span>
                      <button
                        type="button"
                        aria-label={isOpen ? "Collapse run spans" : "Expand run spans"}
                        aria-expanded={isOpen}
                        onClick={() => toggleExpand(session.sessionId)}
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
                            session.outcome?.passed ? "bg-[var(--live)]" : "bg-[var(--danger)]"
                          }`}
                        />
                        <span className="tabular-nums rounded border border-[var(--border)] px-1 text-[10.5px] text-[var(--muted)]">
                          {visibleEvents.length}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-medium text-[var(--ink)]">
                          {session.outcome?.summary ?? session.sessionId}
                        </span>
                        {bounds.inputTokens + bounds.outputTokens > 0 ? (
                          <span className="tabular-nums hidden shrink-0 text-[11px] text-[var(--muted)] sm:inline">
                            ↑{bounds.inputTokens} ↓{bounds.outputTokens}
                          </span>
                        ) : null}
                        <span className="relative hidden h-1.5 w-[72px] shrink-0 overflow-hidden rounded-full bg-[var(--surface-active)] sm:block">
                          <span className="absolute inset-y-0 left-0 w-full rounded-full bg-[var(--accent)]" />
                        </span>
                        <span className="font-mono-code tabular-nums w-[48px] shrink-0 text-right text-[11px] text-[var(--ink)]">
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
                          const active =
                            selection?.kind === "event" &&
                            selection.sessionId === session.sessionId &&
                            selection.seq === evt.seq;
                          const errored = hasToolError(evt);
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
                                onClick={() =>
                                  setSelection({
                                    kind: "event",
                                    sessionId: session.sessionId,
                                    seq: evt.seq,
                                  })
                                }
                                className={`flex w-full items-center gap-2 py-1.5 pr-2.5 pl-3 text-left text-[12px] transition-colors duration-150 ${
                                  active
                                    ? "bg-[var(--accent-soft)]"
                                    : "hover:bg-[var(--surface-hover)]"
                                }`}
                              >
                                <span className="font-mono-code tabular-nums w-[56px] shrink-0 text-[11px] text-[var(--muted)]">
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
                                  {spanLabel(evt)}
                                </span>
                                {evt.kind === "llm_turn" &&
                                evt.inputTokens + evt.outputTokens > 0 ? (
                                  <span className="tabular-nums hidden shrink-0 text-[11px] text-[var(--muted)] sm:inline">
                                    ↑{evt.inputTokens} ↓{evt.outputTokens}
                                  </span>
                                ) : evt.kind === "tool_call" ? (
                                  <span className="hidden shrink-0 text-[11px] text-[var(--muted)] sm:inline">
                                    {evt.effect}
                                  </span>
                                ) : null}
                                <span className="relative hidden h-1.5 w-[72px] shrink-0 overflow-hidden rounded-full bg-[var(--surface-subtle)] sm:block">
                                  <span
                                    className={`absolute inset-y-0 rounded-full ${barColor}`}
                                    style={{ left: `${offsetPct}%`, width: `${widthPct}%` }}
                                  />
                                </span>
                                <span className="font-mono-code tabular-nums w-[48px] shrink-0 text-right text-[11px] text-[var(--muted)]">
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

          {/* Right pane: structured Pretty / JSON inspector */}
          <div className="flex min-w-0 flex-col bg-[var(--bg)]">
            {selectedSession ? (
              <>
                <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-3.5 py-2">
                  <div className="min-w-0">
                    <div className="truncate text-[12.5px] font-semibold text-[var(--ink)]">
                      {selectedEvent
                        ? spanLabel(selectedEvent)
                        : (selectedSession.outcome?.summary ?? selectedSession.sessionId)}
                    </div>
                    <div className="tabular-nums text-[11.5px] text-[var(--muted)]">
                      {selectedSession.configVersion}
                      {selectedSession.mode === "replay" ? " · replay" : ""} ·{" "}
                      {formatClock(selectedEvent?.atMs ?? selectedSession.startedAtMs)}
                      {selectedEvent?.kind === "llm_turn"
                        ? ` · ${formatDuration(selectedEvent.durationMs)} · $${selectedEvent.costUsd.toFixed(4)}`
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
                      onClick={copyJson}
                      title="Copy JSON"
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

                <div className="max-h-[460px] overflow-y-auto p-3.5">
                  {viewMode === "json" ? (
                    <pre className="font-mono-code break-words whitespace-pre-wrap text-[11.5px] leading-[1.6] text-[var(--ink)]">
                      {JSON.stringify(rawPayload, null, 2)}
                    </pre>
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
        <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span className="font-medium text-[var(--ink)]">trigger · {event.topic}</span>
          <span className="text-[var(--muted)]">{event.actor}</span>
        </div>
        <pre className="font-mono-code break-words whitespace-pre-wrap px-3 py-2 text-[11.5px] leading-[1.55] text-[var(--ink-secondary)]">
          {prettyBlock(event.payload)}
        </pre>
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
            <pre className="overflow-x-auto whitespace-pre-wrap px-3 py-2 text-[12px] leading-[1.55] text-[var(--ink-secondary)]">
              {event.promptPreview}
            </pre>
          </div>
        ) : null}
        <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
          <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
            <span className="font-medium text-[var(--ink)]">assistant · {event.model}</span>
            <span className="tabular-nums text-[var(--muted)]">
              {formatDuration(event.durationMs)}
              {event.inputTokens + event.outputTokens > 0
                ? ` · ↑${event.inputTokens} ↓${event.outputTokens}`
                : ""}
            </span>
          </div>
          <pre className="font-mono-code break-words whitespace-pre-wrap px-3 py-2 text-[11.5px] leading-[1.55] text-[var(--ink)]">
            {prettyBlock(event.responsePreview)}
          </pre>
        </div>
      </div>
    );
  }

  if (event.kind === "tool_call") {
    const errored = hasToolError(event);
    return (
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span
            className={`font-mono-code font-medium ${errored ? "text-[var(--danger)]" : "text-[var(--ink)]"}`}
          >
            tool · {event.tool}
          </span>
          <span className="tabular-nums text-[var(--muted)]">
            {event.effect}
            {event.durationMs !== undefined ? ` · ${formatDuration(event.durationMs)}` : ""}
          </span>
        </div>
        <div className="divide-y divide-[var(--border)]">
          <div className="px-3 py-2">
            <div className="text-[11px] font-medium text-[var(--muted)]">Arguments</div>
            <pre className="font-mono-code mt-1 break-words whitespace-pre-wrap text-[11.5px] leading-[1.55] text-[var(--ink)]">
              {prettyBlock(event.args)}
            </pre>
          </div>
          <div className="px-3 py-2">
            <div className="text-[11px] font-medium text-[var(--muted)]">Output</div>
            <pre className="font-mono-code mt-1 max-h-[240px] overflow-y-auto break-words whitespace-pre-wrap text-[11.5px] leading-[1.55] text-[var(--ink-secondary)]">
              {prettyBlock(event.result)}
            </pre>
          </div>
        </div>
      </div>
    );
  }

  if (event.kind === "worker_status") {
    return (
      <div className="rounded-[8px] border border-[var(--border)] bg-[var(--bg)]">
        <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span className="font-medium text-[var(--ink)]">
            {event.role} · {event.mode} (depth {event.depth})
          </span>
          <span className="font-mono-code tabular-nums text-[var(--muted)]">
            {event.model} · {event.verdict ?? event.status}
          </span>
        </div>
        <div className="space-y-1.5 px-3 py-2 text-[12.5px] leading-[1.55] text-[var(--ink)]">
          {event.taskPreview ? (
            <p className="text-[var(--muted)]">Task: {event.taskPreview}</p>
          ) : null}
          {event.summary ? <p>{event.summary}</p> : null}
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
        <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--surface-subtle)] px-3 py-1.5 text-[11.5px]">
          <span className="font-medium text-[var(--ink)]">
            decision · {event.outcome ?? "completed"}
          </span>
          <span className="text-[var(--muted)]">
            {event.plane === "script" ? "script · $0" : "agent"}
          </span>
        </div>
        <p className="px-3 py-2 text-[12.5px] leading-[1.55] text-[var(--ink)]">{event.summary}</p>
      </div>
    );
  }

  return null;
}
