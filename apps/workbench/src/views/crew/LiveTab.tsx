import {
  CLOSED_WORK_ITEM_STATUSES,
  type Crew,
  type InboxItem,
  type SessionThread,
  type UpcomingRoutine,
  type WorkItem,
  type WorkItemStatus,
  type WorkingNowItem,
  computeNextTriggerFireMs,
  crewStatus,
  formatDueTimestamp,
  formatTaskWakeSummary,
  formatTriggerPlainEnglish,
  isRecurringScheduleTrigger,
  isScheduleTrigger,
} from "@horizon/core";
import { ArrowUp, CirclePause, MessageCircle, MessageSquare, Play, Plus, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { CrewTimerEntry } from "../../api/controlPlane";
import { ExpandableText } from "../../components/ExpandableText";
import { LiveSpinner } from "../../components/LiveSpinner";
import { GoalsPanel } from "./GoalsPanel";

const TASK_STATUS_LABEL: Record<WorkItemStatus, string> = {
  discovered: "Discovered",
  investigating: "Investigating",
  ready: "Ready",
  executing: "In progress",
  verifying: "Verifying",
  delivered: "Delivered",
  measuring: "Measuring",
  completed: "Completed",
  blocked: "Blocked",
  waiting: "Waiting",
  rejected: "Rejected",
  already_covered: "Covered",
};

interface RoutineRow {
  readonly id: string;
  readonly label: string;
  readonly schedule: string;
}

function buildUpcomingRoutines(
  crew: Crew,
  timers: readonly CrewTimerEntry[],
  fallbackUpcoming: readonly UpcomingRoutine[],
  nowMs: number,
): readonly RoutineRow[] {
  const rows: RoutineRow[] = [];
  const seen = new Set<string>();

  for (let idx = 0; idx < (crew.fleet?.triggers ?? []).length; idx += 1) {
    const trig = crew.fleet?.triggers[idx];
    if (!trig || !isScheduleTrigger(trig) || !isRecurringScheduleTrigger(trig)) {
      continue;
    }
    const schedule = formatTriggerPlainEnglish(trig, { nowMs });
    const label =
      trig.label && trig.label.toLowerCase() !== schedule.toLowerCase()
        ? trig.label
        : "Scheduled check";
    const key = `${label.toLowerCase()}::${schedule.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rows.push({
      id: `trig_${trig.id ?? idx}`,
      label,
      schedule,
    });
  }

  for (const prog of crew.fleet?.scripts ?? []) {
    for (let idx = 0; idx < (prog.triggers ?? []).length; idx += 1) {
      const trig = prog.triggers?.[idx];
      if (!trig || !isScheduleTrigger(trig) || !isRecurringScheduleTrigger(trig)) {
        continue;
      }
      const schedule = formatTriggerPlainEnglish(trig, { nowMs });
      const label = prog.description?.trim() || prog.path;
      const key = `${label.toLowerCase()}::${schedule.toLowerCase()}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      rows.push({
        id: `prog_${prog.id}_${idx}`,
        label,
        schedule,
      });
    }
  }

  // Include live scheduled timers not already covered above (e.g., pending one-off non-workitem timers)
  for (const t of timers) {
    if (t.workItemId || t.triggerId === "initial_wake" || t.triggerId.startsWith("continue:")) {
      continue;
    }
    const schedule = isRecurringScheduleTrigger(t.trigger)
      ? formatTriggerPlainEnglish(t.trigger, { dueAtMs: t.dueAt, nowMs })
      : formatDueTimestamp(t.dueAt, nowMs);
    const label = t.label?.trim() || "Scheduled run";
    const key = `${label.toLowerCase()}::${schedule.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rows.push({
      id: `timer_${t.triggerId}`,
      label,
      schedule,
    });
  }

  for (const u of fallbackUpcoming) {
    const key = `${u.label.toLowerCase()}::${u.scheduledFor.toLowerCase()}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rows.push({
      id: u.id,
      label: u.label,
      schedule: u.scheduledFor,
    });
  }

  if (rows.length === 0) {
    for (const trig of crew.fleet?.triggers ?? []) {
      if (isScheduleTrigger(trig)) {
        const nextMs = computeNextTriggerFireMs(trig, nowMs);
        rows.push({
          id: `sched_${trig.id ?? rows.length}`,
          label: trig.label ?? "Scheduled run",
          schedule: formatTriggerPlainEnglish(trig, {
            ...(nextMs !== null ? { dueAtMs: nextMs } : {}),
            nowMs,
          }),
        });
      }
    }
  }

  return rows;
}

function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

function useClockTick(): { readonly elapsed: number; readonly nowMs: number } {
  const [tick, setTick] = useState(() => ({ elapsed: 0, nowMs: Date.now() }));
  useEffect(() => {
    const id = window.setInterval(
      () => setTick((prev) => ({ elapsed: prev.elapsed + 1, nowMs: Date.now() })),
      1000,
    );
    return () => window.clearInterval(id);
  }, []);
  return tick;
}

interface LiveTabProps {
  readonly crew: Crew;
  readonly waiting: readonly InboxItem[];
  readonly running: readonly WorkingNowItem[];
  readonly upcoming: readonly UpcomingRoutine[];
  readonly workItems?: readonly WorkItem[];
  readonly timers?: readonly CrewTimerEntry[];
  readonly threads: readonly SessionThread[];
  readonly onNudge: (text: string) => void;
  readonly onClearNudge: (text: string) => void;
  readonly onTarget: (metricId: string, target: string) => void;
  readonly onOpenInboxItem: (itemId: string) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenInChat?: () => void;
  readonly onNewThread: () => void | Promise<void>;
  readonly onQuickChat: (text: string) => void | Promise<void>;
  readonly onRunNow: () => void | Promise<void>;
  readonly onViewTraces: () => void;
  readonly onInspectSession: (sessionId: string) => void;
}

export function LiveTab(props: LiveTabProps) {
  const { crew } = props;
  const [draft, setDraft] = useState("");
  const [chatDraft, setChatDraft] = useState("");
  const [askingChat, setAskingChat] = useState(false);
  const nudges = crew.nudges ?? [];
  const isLiveRunning = props.running.length > 0 && crewStatus(crew) !== "paused";
  const openTasks = (props.workItems ?? []).filter(
    (item) => !CLOSED_WORK_ITEM_STATUSES.has(item.status),
  );
  const nowMs = Date.now();
  const routines = buildUpcomingRoutines(crew, props.timers ?? [], props.upcoming, nowMs);

  function nudge(text: string) {
    if (text.trim()) {
      props.onNudge(text);
      setDraft("");
    }
  }

  function askCrew(text: string) {
    const clean = text.trim();
    if (!clean || askingChat) {
      return;
    }
    setChatDraft("");
    setAskingChat(true);
    void Promise.resolve(props.onQuickChat(clean)).finally(() => setAskingChat(false));
  }

  return (
    <div className="space-y-7">
      <section aria-label="Steer this crew">
        <form
          className="flex items-center gap-2 rounded-[10px] border border-[var(--border-strong)] bg-[var(--surface-panel-strong)] py-1 pr-1 pl-3 transition-[border-color] duration-150 focus-within:border-[var(--accent)]"
          onSubmit={(e) => {
            e.preventDefault();
            nudge(draft);
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            aria-label="Nudge this crew"
            placeholder={
              isLiveRunning
                ? "Steer this crew mid-run — picked up on its very next turn"
                : "Nudge this crew, e.g. Focus on EMEA this week, or stop mentioning Q3 pricing"
            }
            className="h-8 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none placeholder:text-[var(--faint)]"
          />
          {isLiveRunning ? (
            <span className="hidden shrink-0 text-[11.5px] text-[var(--muted)] sm:inline">
              Applies on next turn
            </span>
          ) : null}
          <button
            type="submit"
            disabled={!draft.trim()}
            className="h-8 shrink-0 rounded-[7px] bg-[var(--primary)] px-3 text-[13px] font-medium text-[var(--on-primary)] transition-opacity duration-150 disabled:opacity-30"
          >
            Nudge
          </button>
        </form>
        <div className="mt-2 flex flex-wrap items-start gap-2">
          {nudges.map((n) => (
            <span
              key={n}
              className="inline-flex max-w-full items-start gap-1.5 rounded-[12px] border border-[var(--border)] py-1 pr-1 pl-2.5 text-[12.5px] leading-snug text-[var(--ink)]"
            >
              <span className="min-w-0 break-words">Steering: {n}</span>
              <button
                type="button"
                aria-label={`Stop steering: ${n}`}
                onClick={() => props.onClearNudge(n)}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors duration-150 hover:bg-[var(--surface-hover)]"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0 space-y-8">
          <GoalProgressSummary
            crew={crew}
            onViewTraces={props.onViewTraces}
            {...(props.onOpenInChat ? { onOpenInChat: props.onOpenInChat } : {})}
          />
          {props.waiting.length > 0 ? (
            <section aria-labelledby="waiting-heading">
              <h2 id="waiting-heading" className="text-[13px] font-semibold">
                Waiting on you
              </h2>
              <ul className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {props.waiting.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => props.onOpenInboxItem(item.id)}
                      className="flex w-full items-start gap-2.5 py-2.5 text-left transition-colors duration-150 hover:bg-[var(--surface-subtle)]"
                    >
                      <CirclePause
                        aria-hidden="true"
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--muted)]"
                        strokeWidth={1.75}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block break-words text-[13px] leading-snug text-[var(--ink)]">
                          {item.title}
                        </span>
                      </span>
                      <span className="shrink-0 text-[12.5px] font-medium text-[var(--ink)]">
                        Review
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          {openTasks.length > 0 ? (
            <section aria-labelledby="tasks-heading">
              <div className="flex items-baseline justify-between gap-4">
                <h2 id="tasks-heading" className="text-[13px] font-semibold">
                  Tasks
                  <span className="tabular-nums ml-1.5 font-normal text-[var(--muted)]">
                    {openTasks.length}
                  </span>
                </h2>
              </div>
              <ul className="mt-2 divide-y divide-[var(--border)] border-y border-[var(--border)]">
                {openTasks.map((item) => {
                  const wakeLine = formatTaskWakeSummary(item, props.timers, nowMs);
                  return (
                    <li key={item.id} className="py-2.5">
                      <div className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 flex-1 break-words text-[13px] font-medium leading-snug text-[var(--ink)]">
                          {item.title}
                        </span>
                        <span className="shrink-0 text-[12px] text-[var(--muted)]">
                          {TASK_STATUS_LABEL[item.status]}
                        </span>
                      </div>
                      {wakeLine ? (
                        <p className="tabular-nums mt-0.5 text-[12.5px] leading-snug text-[var(--ink-secondary)]">
                          {wakeLine}
                        </p>
                      ) : item.nextAction ? (
                        <p className="mt-0.5 text-[12.5px] leading-snug text-[var(--muted)]">
                          {item.nextAction}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
          <GoalsPanel
            crew={crew}
            onTarget={props.onTarget}
            onInspectSession={props.onInspectSession}
          />
        </div>

        <aside aria-label="Activity" className="space-y-7">
          <WorkingOnNow crew={crew} items={props.running} onRunNow={props.onRunNow} />
          <section aria-labelledby="next-heading">
            <h2 id="next-heading" className="text-[13px] font-semibold">
              Up next
            </h2>
            <ul className="mt-2 space-y-2">
              {routines.slice(0, 4).map((r) => (
                <li key={r.id} className="flex items-start justify-between gap-3 text-[12.5px]">
                  <span className="min-w-0 flex-1 break-words leading-snug text-[var(--ink)]">
                    {r.label}
                  </span>
                  <span className="tabular-nums shrink-0 text-right text-[var(--muted)]">
                    {r.schedule}
                  </span>
                </li>
              ))}
              {routines.length === 0 ? (
                <li className="text-[12.5px] text-[var(--muted)]">Event-driven only.</li>
              ) : null}
            </ul>
          </section>
          <section aria-labelledby="threads-heading">
            <div className="flex items-center justify-between">
              <h2 id="threads-heading" className="text-[13px] font-semibold">
                Ask &amp; threads
              </h2>
              <button
                type="button"
                onClick={() => void props.onNewThread()}
                className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
              >
                <Plus aria-hidden="true" className="h-3 w-3" /> New
              </button>
            </div>
            <form
              className="mt-2 flex items-center gap-1.5 rounded-[8px] border border-[var(--border-strong)] py-1 pr-1 pl-2.5 transition-[border-color] duration-150 focus-within:border-[var(--accent)]"
              onSubmit={(e) => {
                e.preventDefault();
                askCrew(chatDraft);
              }}
            >
              <input
                value={chatDraft}
                onChange={(e) => setChatDraft(e.target.value)}
                disabled={askingChat}
                aria-label="Ask this crew"
                placeholder="Ask where it's at or what's blocked…"
                className="h-6 min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-[var(--faint)] disabled:opacity-50"
              />
              <button
                type="submit"
                aria-label="Ask crew"
                disabled={!chatDraft.trim() || askingChat}
                className="pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] bg-[var(--primary)] text-[var(--on-primary)] disabled:opacity-25"
              >
                {askingChat ? <LiveSpinner size={11} /> : <ArrowUp className="h-3 w-3" />}
              </button>
            </form>
            <ul className="mt-2.5 space-y-0.5">
              {props.threads.slice(0, 4).map((t) => (
                <li key={t.id}>
                  <button
                    type="button"
                    onClick={() => props.onOpenThread(t.id)}
                    className="flex w-full items-center gap-2 rounded-[6px] px-1 py-1 text-left text-[12.5px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                  >
                    <MessageCircle
                      aria-hidden="true"
                      className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]"
                    />
                    <span className="min-w-0 flex-1 truncate">{t.title}</span>
                    {t.messages.length > 0 ? (
                      <span className="tabular-nums shrink-0 text-[11px] text-[var(--muted)]">
                        {t.messages.length}
                      </span>
                    ) : null}
                  </button>
                </li>
              ))}
              {props.threads.length === 0 ? (
                <li className="text-[12.5px] text-[var(--muted)]">
                  Ask a question above to check live status.
                </li>
              ) : null}
            </ul>
          </section>
        </aside>
      </div>
    </div>
  );
}

function GoalProgressSummary({
  crew,
  onViewTraces,
  onOpenInChat,
}: {
  readonly crew: Crew;
  readonly onViewTraces: () => void;
  readonly onOpenInChat?: () => void;
}) {
  const goalText = crew.goal?.headline ?? crew.summary;
  const progressText =
    crew.goal?.progressSummary ??
    crew.responsibilities[0]?.latest?.headline ??
    "Just launched — completing its first baseline check.";
  const nextStep = crew.goal?.nextStep;
  const statsLine = crew.goal?.secondary;

  return (
    <section aria-labelledby="overview-heading">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="overview-heading" className="text-[13px] font-semibold">
          Goal & progress
        </h2>
        <div className="flex items-center gap-3">
          {onOpenInChat ? (
            <button
              type="button"
              onClick={onOpenInChat}
              className="inline-flex items-center gap-1 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
            >
              <MessageSquare aria-hidden="true" className="h-3 w-3" strokeWidth={1.75} />
              Open in Chat
            </button>
          ) : null}
          <button
            type="button"
            onClick={onViewTraces}
            className="text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:text-[var(--ink)] hover:underline"
          >
            View traces
          </button>
        </div>
      </div>
      <div className="mt-2 space-y-3 border-y border-[var(--border)] py-4">
        <p className="text-[14.5px] leading-[1.45] font-medium text-[var(--ink)]">{goalText}</p>
        <dl className="grid grid-cols-1 gap-x-4 gap-y-2 border-t border-[var(--border)] pt-3 text-[13px] leading-[1.5] sm:grid-cols-[118px_minmax(0,1fr)]">
          <dt className="text-[var(--muted)]">Overall progress</dt>
          <dd className="min-w-0">
            <ExpandableText
              text={progressText}
              maxLines={3}
              className="text-[var(--ink-secondary)]"
            />
          </dd>
          {nextStep ? (
            <>
              <dt className="text-[var(--muted)]">Next milestone</dt>
              <dd className="min-w-0">
                <ExpandableText text={nextStep} maxLines={3} className="text-[var(--ink)]" />
              </dd>
            </>
          ) : null}
          {statsLine ? (
            <>
              <dt className="text-[var(--muted)]">Activity</dt>
              <dd className="tabular-nums break-words text-[12.5px] text-[var(--muted)]">
                {statsLine}
              </dd>
            </>
          ) : null}
        </dl>
      </div>
    </section>
  );
}

function WorkingOnNow({
  crew,
  items,
  onRunNow,
}: {
  readonly crew: Crew;
  readonly items: readonly WorkingNowItem[];
  readonly onRunNow: () => void | Promise<void>;
}) {
  const { elapsed, nowMs } = useClockTick();
  const [runningNow, setRunningNow] = useState(false);
  const status = crewStatus(crew);
  const paused = status === "paused";
  return (
    <section aria-labelledby="now-heading">
      <div className="flex items-center justify-between gap-2">
        <h2 id="now-heading" className="text-[13px] font-semibold">
          Working on now
        </h2>
        <button
          type="button"
          disabled={paused || runningNow}
          onClick={() => {
            setRunningNow(true);
            void Promise.resolve(onRunNow()).finally(() => setRunningNow(false));
          }}
          className="inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Play aria-hidden="true" className="h-3 w-3" />
          {runningNow ? "Running…" : "Run now"}
        </button>
      </div>
      <ul className={`mt-2 space-y-2 ${paused ? "opacity-45" : ""}`}>
        {items.map((item) => (
          <li key={item.id} className="flex items-start gap-2.5 text-[12.5px]">
            <span className="mt-0.5 shrink-0">
              {paused ? (
                <span
                  aria-hidden="true"
                  className="block h-3 w-3 rounded-full border-[1.5px] border-dashed border-[var(--faint)]"
                />
              ) : (
                <LiveSpinner />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <ExpandableText
                text={item.label}
                maxLines={2}
                className="leading-[1.45] text-[var(--ink)]"
              />
            </div>
            <span className="tabular-nums w-[54px] shrink-0 text-right text-[11.5px] text-[var(--muted)]">
              {paused
                ? "—"
                : formatElapsed(
                    item.startedAtMs
                      ? Math.max(0, Math.floor((nowMs - item.startedAtMs) / 1000))
                      : item.startedSecondsAgo + elapsed,
                  )}
            </span>
          </li>
        ))}
        {items.length === 0 ? (
          <li className="text-[12.5px] text-[var(--muted)]">Idle until the next trigger.</li>
        ) : null}
      </ul>
    </section>
  );
}
