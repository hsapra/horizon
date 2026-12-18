import {
  type Goal,
  type GoalAction,
  type OrgMember,
  TURN_BUDGET_MICRO_USD,
  isPrivateCrew,
  parseGoalBudgetUsd,
} from "@horizon/core";
import { ArrowLeft, ArrowUpRight, Inbox, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { LiveSpinner } from "../../components/LiveSpinner";
import {
  type GoalViewer,
  ObservationHistory,
  date,
  health,
  measure,
  states,
  threshold,
  usd,
} from "../home/GoalCard";
import { INPUT } from "../shared/Rows";
import { type InboxItem, type InboxKind, inboxItems } from "./inboxItems";

export interface InboxViewProps {
  readonly goals: readonly Goal[];
  readonly api: ControlPlane;
  readonly viewer: GoalViewer;
  readonly members: readonly OrgMember[];
  readonly onRefresh: () => void;
  readonly onOpenCrew: (goalId: string) => void;
}

type Filter = "open" | InboxKind;

const FILTERS: readonly { readonly id: Filter; readonly label: string }[] = [
  { id: "open", label: "Open" },
  { id: "approval", label: "Approvals" },
  { id: "blocked", label: "Blocked" },
  { id: "alert", label: "Alerts" },
];

function ownerLabel(goal: Goal, members: readonly OrgMember[], viewer: GoalViewer) {
  if (!goal.owner) return undefined;
  return (
    members.find((m) => m.id === goal.owner)?.name ??
    (goal.owner === viewer.userId ? viewer.name : undefined)
  );
}

function needsYou(kind: InboxKind) {
  return kind === "approval" || kind === "blocked";
}

function itemSummary(item: InboxItem): string {
  const { goal, kind } = item;
  const { proposal, source, readings } = goal;
  const latest = readings.at(-1);
  const metric = proposal && source?.metrics[proposal.metric];
  const guard = proposal && source?.metrics[proposal.guard];
  if (kind === "blocked") return goal.blocker ?? "Blocked";
  if (kind === "approval") {
    if (proposal && metric) {
      return `Proposed ${metric.label} ${threshold(metric, proposal.target)} · Baseline ${measure(metric, readings[0]?.value)}`;
    }
    return "Ready for approval";
  }
  if (goal.health === "guard_breached" && guard) {
    return `${health[goal.health]} · ${guard.label} ${measure(guard, latest?.guardValue)}`;
  }
  if (metric) {
    return `${health[goal.health]} · ${metric.label} ${measure(metric, latest?.value)}`;
  }
  return health[goal.health];
}

function matchesQuery(
  item: InboxItem,
  needle: string,
  members: readonly OrgMember[],
  viewer: GoalViewer,
): boolean {
  if (!needle) return true;
  const { goal, kind } = item;
  const latest = goal.readings.at(-1);
  const fields = [
    goal.objective,
    goal.blocker,
    goal.proposal?.rationale,
    goal.source?.label,
    latest?.finding,
    ownerLabel(goal, members, viewer),
    kind,
    health[goal.health],
    states[goal.state],
  ];
  return fields.some((value) => value?.toLowerCase().includes(needle));
}

function matchesFilter(item: InboxItem, filter: Filter): boolean {
  return filter === "open" ? true : item.kind === filter;
}

export function InboxView({ goals, api, viewer, members, onRefresh, onOpenCrew }: InboxViewProps) {
  const [filter, setFilter] = useState<Filter>("open");
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);

  const items = inboxItems(goals, viewer);
  const needle = query.trim().toLowerCase();
  const scopedItems = items.filter((item) => matchesQuery(item, needle, members, viewer));
  const visible = scopedItems.filter((item) => matchesFilter(item, filter));
  const current = visible.find((item) => item.goal.id === selectedId) ?? visible[0];
  const index = current ? visible.indexOf(current) : -1;
  const showDetail = mobileOpen && current !== undefined;

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (
        target?.closest("input, textarea, select, [contenteditable='true']") ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (event.key === "Escape" && mobileOpen) {
        event.preventDefault();
        setMobileOpen(false);
        return;
      }
      const down = event.key === "j" || event.key === "ArrowDown";
      const up = event.key === "k" || event.key === "ArrowUp";
      const next = down ? visible[index + 1] : up ? visible[index - 1] : undefined;
      if (next) {
        event.preventDefault();
        setSelectedId(next.goal.id);
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [visible, index, mobileOpen]);

  function selectItem(goalId: string) {
    setSelectedId(goalId);
    setMobileOpen(true);
  }

  function handleActed() {
    const next = visible[index + 1] ?? visible[index - 1];
    if (next) {
      setSelectedId(next.goal.id);
    } else {
      setSelectedId(null);
      setMobileOpen(false);
    }
    onRefresh();
  }

  const emptyTitle = needle ? "No matching messages" : "Inbox zero";
  const emptyBody = needle
    ? "Try clearing your search or switching tabs."
    : "Nothing waiting on you.";

  return (
    <div className="flex min-h-[calc(100vh-48px)] flex-col md:h-[calc(100vh-48px)] md:min-h-[520px] md:flex-row">
      <section
        aria-label="Messages"
        className={`glass-pane-list w-full shrink-0 flex-col border-[var(--border-chrome)] md:w-[360px] md:border-r ${
          showDetail ? "hidden md:flex" : "flex min-h-[calc(100vh-48px)] md:min-h-0"
        }`}
      >
        <div className="flex items-center justify-between gap-2 px-4 pt-4">
          <h1 className="text-[15px] font-semibold">Inbox</h1>
          <span className="hidden text-[11.5px] text-[var(--muted)] md:inline">
            <kbd className="font-mono-code">j</kbd>/<kbd className="font-mono-code">k</kbd>
          </span>
        </div>
        <div className="px-4 pt-2.5">
          <label className="glass-panel-strong flex h-7 items-center gap-2 rounded-[7px] border border-[var(--border-chrome)] px-2.5 text-[12.5px] focus-within:border-[var(--accent)]">
            <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter messages"
              aria-label="Filter inbox messages"
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--muted)]"
            />
          </label>
        </div>
        <div
          role="tablist"
          aria-label="Filter messages"
          className="flex gap-3.5 overflow-x-auto border-b border-[var(--border)] px-4 pt-3"
        >
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`-mb-px shrink-0 border-b-[1.5px] pb-2 text-[12.5px] whitespace-nowrap transition-[color,border-color] duration-150 ${
                filter === f.id
                  ? "border-[var(--accent)] font-medium text-[var(--ink)]"
                  : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]"
              }`}
            >
              {f.label}
              <span className="tabular-nums ml-1 font-normal text-[var(--muted)]">
                {scopedItems.filter((item) => matchesFilter(item, f.id)).length}
              </span>
            </button>
          ))}
        </div>
        {visible.length > 0 ? (
          <ul className="min-h-0 flex-1 divide-y divide-[var(--border)] overflow-y-auto">
            {visible.map((item) => {
              const active = item.goal.id === current?.goal.id;
              const timestamp = item.goal.readings.at(-1)?.observedAt ?? item.goal.checkedAt;
              return (
                <li key={item.goal.id}>
                  <button
                    type="button"
                    aria-current={active ? "true" : undefined}
                    onClick={() => selectItem(item.goal.id)}
                    className={`flex w-full gap-2.5 px-4 py-3 text-left transition-colors duration-150 ${
                      active
                        ? mobileOpen
                          ? "bg-[var(--accent-soft)]"
                          : "hover:bg-[var(--surface-hover)] md:bg-[var(--accent-soft)]"
                        : "hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <span
                      className={`mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full ${
                        needsYou(item.kind) ? "bg-[var(--accent)]" : ""
                      }`}
                    >
                      {needsYou(item.kind) ? (
                        <span className="sr-only">Needs attention</span>
                      ) : null}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-[var(--ink)]">
                          {item.goal.objective}
                        </span>
                        {timestamp !== undefined ? (
                          <span className="tabular-nums shrink-0 text-[11.5px] text-[var(--muted)]">
                            {date.format(timestamp)}
                          </span>
                        ) : null}
                      </span>
                      <span className="mt-0.5 line-clamp-2 break-words text-[12.5px] leading-[1.4] text-[var(--ink-secondary)]">
                        {item.kind === "blocked" ? (
                          <>
                            <span className="text-[var(--danger)]">Blocked</span> ·{" "}
                            {itemSummary(item)}
                          </>
                        ) : (
                          itemSummary(item)
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-1.5 px-6 py-12 text-center md:hidden">
            <Inbox aria-hidden="true" className="h-5 w-5 text-[var(--muted)]" strokeWidth={1.75} />
            <p className="text-[14px] font-medium text-[var(--ink)]">{emptyTitle}</p>
            <p className="text-[13px] text-[var(--muted)]">{emptyBody}</p>
          </div>
        )}
      </section>

      <section
        aria-label="Message"
        className={`min-w-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4 sm:py-4 ${
          showDetail ? "block" : "hidden md:block"
        }`}
      >
        {current ? (
          <InboxMessage
            key={current.goal.id}
            item={current}
            api={api}
            ownerName={ownerLabel(current.goal, members, viewer)}
            onBack={() => setMobileOpen(false)}
            onOpenCrew={onOpenCrew}
            onActed={handleActed}
            onRefresh={onRefresh}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center">
            <Inbox aria-hidden="true" className="h-5 w-5 text-[var(--muted)]" strokeWidth={1.75} />
            <p className="text-[14px] font-medium text-[var(--ink)]">{emptyTitle}</p>
            <p className="text-[13px] text-[var(--muted)]">{emptyBody}</p>
          </div>
        )}
      </section>
    </div>
  );
}

type PendingAction = GoalAction | "retry";

function InboxMessage({
  item,
  api,
  ownerName,
  onBack,
  onOpenCrew,
  onActed,
  onRefresh,
}: {
  readonly item: InboxItem;
  readonly api: ControlPlane;
  readonly ownerName?: string;
  readonly onBack: () => void;
  readonly onOpenCrew: (goalId: string) => void;
  readonly onActed: () => void;
  readonly onRefresh: () => void;
}) {
  const { goal, kind } = item;
  const { state, source, proposal, readings } = goal;
  const metric = proposal && source?.metrics[proposal.metric];
  const guard = proposal && source?.metrics[proposal.guard];
  const latest = readings.at(-1);
  const historical = state !== "draft" && (goal.health === "unknown" || state !== "active");

  const [feedback, setFeedback] = useState("");
  const [budget, setBudget] = useState(() => usd(goal.budgetMicroUsd).slice(1));
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [error, setError] = useState("");
  const busyRef = useRef(false);

  const budgetMicroUsd = parseGoalBudgetUsd(budget);
  const minimumBudget = Math.max(TURN_BUDGET_MICRO_USD, goal.spentMicroUsd + goal.heldMicroUsd);
  const invalidBudget = budgetMicroUsd === undefined || budgetMicroUsd < minimumBudget;
  const canApprove =
    state === "draft" &&
    Boolean(metric) &&
    Boolean(guard) &&
    latest?.value != null &&
    latest.guardValue !== null &&
    !goal.blocker &&
    !invalidBudget;

  const isDraft = state === "draft";
  const isActive = state === "active";
  const isPaused = state === "paused";
  const replyAction: "revise" | "steer" | null = isDraft
    ? "revise"
    : isActive || isPaused
      ? "steer"
      : null;

  async function runAction(
    action: GoalAction,
    feedbackText?: string,
    pendingKey: PendingAction = action,
  ) {
    if (busyRef.current) return;
    busyRef.current = true;
    setPending(pendingKey);
    setError("");
    try {
      const result = await api.updateGoal(
        goal,
        action,
        feedbackText,
        action === "approve" ? budgetMicroUsd : undefined,
      );
      if (result.ok) {
        setFeedback("");
        onActed();
      } else {
        setError(
          result.message ??
            (result.error === "conflict"
              ? "This crew changed. Review the latest version."
              : "Couldn't update this crew."),
        );
        onRefresh();
      }
    } catch {
      setError("Couldn't update this crew.");
    } finally {
      busyRef.current = false;
      setPending(null);
    }
  }

  function submitReply() {
    if (!replyAction) return;
    const trimmed = feedback.trim();
    if (!trimmed) return;
    void runAction(replyAction, trimmed);
  }

  const kindLabel =
    kind === "blocked" ? "Blocked" : kind === "approval" ? "Approval needed" : health[goal.health];
  const metaParts = [
    states[state],
    isPrivateCrew(goal) ? "Private" : "Shared",
    ownerName ? `Owner: ${ownerName}` : "",
    source?.label,
  ].filter(Boolean);

  return (
    <article className="glass-sheet mx-auto max-w-[720px] px-4 pt-5 pb-8 sm:px-8 sm:pt-7 sm:pb-10 [overflow-wrap:anywhere]">
      <button
        type="button"
        onClick={onBack}
        className="mb-3 inline-flex items-center gap-1.5 text-[12.5px] font-medium text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)] md:hidden"
      >
        <ArrowLeft aria-hidden="true" className="h-3.5 w-3.5" />
        Inbox
      </button>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <h2 className="min-w-0 flex-1 text-[19px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
          {goal.objective}
        </h2>
        <button
          type="button"
          onClick={() => onOpenCrew(goal.id)}
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-[7px] border border-[var(--border)] px-2.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
        >
          Open crew
          <ArrowUpRight aria-hidden="true" className="h-3.5 w-3.5" />
        </button>
      </div>

      <p className="mt-2 text-[12.5px] leading-[1.5] text-[var(--muted)]">
        <span
          className={
            kind === "blocked"
              ? "font-medium text-[var(--danger)]"
              : "font-medium text-[var(--ink-secondary)]"
          }
        >
          {kindLabel}
        </span>
        {metaParts.length > 0 ? ` · ${metaParts.join(" · ")}` : null}
      </p>

      <div className="mt-6 space-y-4 border-t border-[var(--border)] pt-5 text-[13.5px] leading-[1.55] text-[var(--ink)]">
        {goal.blocker ? <p className="text-[var(--danger)]">Blocked · {goal.blocker}</p> : null}

        {proposal && metric && guard ? (
          <>
            <div className="tabular-nums space-y-1">
              {historical && latest ? (
                <p className="font-medium">Last known result · {date.format(latest.observedAt)}</p>
              ) : null}
              <p>
                {metric.label} ({metric.aggregate})
              </p>
              <p className="flex flex-wrap items-baseline gap-x-3">
                <strong className="text-[20px] font-medium">
                  {measure(metric, latest?.value)}
                </strong>
                <span>
                  {state === "draft" ? "Proposed" : "Target"} {threshold(metric, proposal.target)}
                </span>
                <span className="text-[var(--muted)]">
                  Baseline {measure(metric, readings[0]?.value)}
                </span>
              </p>
              <p>
                Guard · {guard.label} ({guard.aggregate}) {threshold(guard, proposal.guardTarget)}{" "}
                (last {measure(guard, latest?.guardValue)})
              </p>
              <p className="text-[12.5px] text-[var(--muted)]">
                Last {proposal.sampleSize} samples · Every {proposal.intervalHours}h · Unverified
                after one interval without new evidence
              </p>
            </div>
            <ObservationHistory key={goal.revision} goal={goal} metric={metric} guard={guard} />
          </>
        ) : null}

        {kind === "approval" && source?.tools?.length ? (
          <div className="space-y-1 text-[13px]">
            <p className="font-medium">Tool access</p>
            <ul className="space-y-1 text-[var(--ink-secondary)]">
              {source.tools.map(({ tool, effect, scope, description, costMicroUsd }) => (
                <li key={tool}>
                  {effect === "write" ? "Write" : "Read"} ·{" "}
                  {scope === "personal" ? "Personal account" : "Service account"} ·{" "}
                  {description || tool}
                  {!!costMicroUsd && ` · ${usd(costMicroUsd)} per call`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="tabular-nums space-y-0.5 text-[12px] text-[var(--muted)]">
          <div className="flex flex-wrap gap-x-3">
            {goal.checkedAt !== undefined ? (
              <span>Last check {date.format(goal.checkedAt)}</span>
            ) : null}
            {goal.nextCheckAt !== undefined ? (
              <span>Next check {date.format(goal.nextCheckAt)}</span>
            ) : null}
          </div>
          <p>
            {state === "draft" ? "Discovery" : "Goal"} usage {usd(goal.spentMicroUsd)} of{" "}
            {usd(goal.budgetMicroUsd)} · {usd(TURN_BUDGET_MICRO_USD)} per model call limit
            {goal.heldMicroUsd > 0 ? ` · ${usd(goal.heldMicroUsd)} held` : ""}
          </p>
        </div>
      </div>

      {replyAction ? (
        <div className="mt-6 space-y-5 border-t border-[var(--border)] pt-5">
          {kind === "approval" && proposal ? (
            <div className="space-y-2.5">
              <label className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--ink)]">
                Total budget including discovery (USD)
                <input
                  inputMode="decimal"
                  className={`${INPUT} w-36 tabular-nums sm:w-40`}
                  disabled={pending !== null}
                  aria-invalid={invalidBudget}
                  value={budget}
                  onChange={(e) => setBudget(e.target.value)}
                />
              </label>
              {invalidBudget ? (
                <p role="alert" className="text-[12.5px] text-[var(--danger)]">
                  Enter at least {usd(minimumBudget)} with up to 6 decimal places.
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  disabled={pending !== null || Boolean(feedback.trim()) || !canApprove}
                  onClick={() => void runAction("approve")}
                >
                  {pending === "approve" ? (
                    <span className="inline-flex items-center gap-1.5">
                      <LiveSpinner size={12} />
                      Approving…
                    </span>
                  ) : (
                    "Approve & monitor"
                  )}
                </Button>
              </div>
            </div>
          ) : null}

          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              submitReply();
            }}
          >
            <label className="block">
              <span className="sr-only">{isDraft ? "Requested changes" : "Steering message"}</span>
              <textarea
                value={feedback}
                disabled={pending !== null}
                maxLength={2000}
                onChange={(e) => setFeedback(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    submitReply();
                  }
                }}
                rows={3}
                placeholder={isDraft ? "What should change?" : "Send steering to this crew"}
                className="w-full resize-y rounded-[10px] border border-[var(--border)] bg-[var(--surface-panel-strong)] px-3 py-2.5 text-[14px] leading-[1.55] outline-none transition-[border-color] duration-150 placeholder:text-[var(--muted)] focus:border-[var(--accent)] disabled:opacity-60"
              />
            </label>

            {error ? (
              <p role="alert" className="text-[13px] text-[var(--danger)]">
                {error}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-end gap-2">
              {kind === "blocked" && isDraft ? (
                <Button
                  variant={feedback.trim() ? "secondary" : "primary"}
                  disabled={pending !== null}
                  onClick={() => void runAction("revise", undefined, "retry")}
                >
                  {pending === "retry" ? (
                    <span className="inline-flex items-center gap-1.5">
                      <LiveSpinner size={12} />
                      Retrying…
                    </span>
                  ) : (
                    "Retry discovery"
                  )}
                </Button>
              ) : null}

              {isActive ? (
                <>
                  <Button
                    variant={kind === "blocked" && !feedback.trim() ? "primary" : "secondary"}
                    disabled={pending !== null}
                    onClick={() => void runAction("check")}
                  >
                    {pending === "check" ? (
                      <span className="inline-flex items-center gap-1.5">
                        <LiveSpinner size={12} />
                        Checking…
                      </span>
                    ) : (
                      "Check now"
                    )}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={pending !== null}
                    onClick={() => void runAction("pause")}
                  >
                    {pending === "pause" ? (
                      <span className="inline-flex items-center gap-1.5">
                        <LiveSpinner size={12} />
                        Pausing…
                      </span>
                    ) : (
                      "Pause"
                    )}
                  </Button>
                </>
              ) : null}

              {isPaused ? (
                <Button
                  variant={feedback.trim() ? "secondary" : "primary"}
                  disabled={pending !== null}
                  onClick={() => void runAction("resume")}
                >
                  {pending === "resume" ? (
                    <span className="inline-flex items-center gap-1.5">
                      <LiveSpinner size={12} />
                      Resuming…
                    </span>
                  ) : (
                    "Resume"
                  )}
                </Button>
              ) : null}

              <Button
                variant={
                  kind === "approval" || (!feedback.trim() && kind === "blocked")
                    ? "secondary"
                    : "primary"
                }
                type="submit"
                disabled={pending !== null || !feedback.trim()}
              >
                {pending === replyAction ? (
                  <span className="inline-flex items-center gap-1.5">
                    <LiveSpinner size={12} />
                    Sending…
                  </span>
                ) : isDraft ? (
                  "Revise draft"
                ) : (
                  "Send steering"
                )}
              </Button>
            </div>
          </form>
        </div>
      ) : (
        <div className="mt-6 border-t border-[var(--border)] pt-4 text-[13px] text-[var(--muted)]">
          This crew is stopping.
        </div>
      )}
    </article>
  );
}
