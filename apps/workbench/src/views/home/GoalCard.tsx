import {
  type CrewAccessPerson,
  type CrewAudience,
  type Goal,
  type GoalAction,
  type GoalSource,
  type OrgMember,
  TURN_BUDGET_MICRO_USD,
  crewAccessLevel,
  isPrivateCrew,
  memberTeams,
  parseGoalBudgetUsd,
} from "@horizon/core";
import { useEffect, useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { LineChart } from "../../components/LineChart";
import { INPUT } from "../shared/Rows";
import {
  AccessModeToggle,
  CrewAccessList,
  ShareCopyDialog,
  hasSharedAudience,
} from "./CrewAccessPicker";

const states = {
  draft: "Draft",
  active: "Active",
  paused: "Paused",
  cancelling: "Stopping",
  closed: "Closed",
};
const health = {
  unknown: "Unverified",
  on_track: "On track",
  at_risk: "At risk",
  guard_breached: "Guard breached",
};
const dateOptions = {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
} as const;
const date = new Intl.DateTimeFormat(undefined, dateOptions);
const observationTime = new Intl.DateTimeFormat(undefined, { ...dateOptions, second: "2-digit" });
function usd(amount: number) {
  const digits = String(amount).padStart(7, "0");
  const fraction = digits.slice(-6).replace(/0+$/, "");
  return `$${digits.slice(0, -6)}${fraction ? `.${fraction}` : ""}`;
}
type Metric = GoalSource["metrics"][string];
const unitSuffix = ({ unit }: Metric) => (unit && unit !== "%" ? ` ${unit}` : unit);

function measure(metric: Metric, value: number | null | undefined) {
  if (value == null) return "Unknown";
  return `${Number(value.toPrecision(5))}${unitSuffix(metric)}`;
}

function threshold(metric: Metric, value: number) {
  return `${metric.direction === "higher" ? "≥" : "≤"} ${value}${unitSuffix(metric)}`;
}

export type GoalViewer = CrewAccessPerson & { readonly name?: string };

export function GoalCard({
  goal,
  api,
  viewer,
  members = [],
  orgTeams = [],
  onRefresh,
}: {
  readonly goal: Goal;
  readonly api: ControlPlane;
  readonly viewer?: GoalViewer;
  readonly members?: readonly OrgMember[];
  readonly orgTeams?: readonly string[];
  readonly onRefresh: () => void;
}) {
  const [feedback, setFeedback] = useState("");
  const [budget, setBudget] = useState(() => usd(goal.budgetMicroUsd).slice(1));
  const budgetMicroUsd = parseGoalBudgetUsd(budget);
  const minimumBudget = Math.max(TURN_BUDGET_MICRO_USD, goal.spentMicroUsd + goal.heldMicroUsd);
  const invalidBudget = budgetMicroUsd === undefined || budgetMicroUsd < minimumBudget;
  const [pending, setPending] = useState<GoalAction | "share" | "withdraw" | null>(null);
  const [error, setError] = useState("");
  const [accessOpen, setAccessOpen] = useState(false);
  const [shareCopyOpen, setShareCopyOpen] = useState(false);
  const [draftPrivate, setDraftPrivate] = useState(() => isPrivateCrew(goal));
  const [draftViewers, setDraftViewers] = useState<CrewAudience | undefined>(goal.viewers);
  const [draftEditors, setDraftEditors] = useState<CrewAudience | undefined>(goal.editors);
  const [savingAccess, setSavingAccess] = useState(false);
  const [accessError, setAccessError] = useState("");
  const { state, source, proposal, readings, tasks = [] } = goal;
  const accessLevel = viewer ? crewAccessLevel(goal, viewer) : "owner";
  const isOwner = accessLevel === "owner";
  const canSteer = accessLevel === "owner" || accessLevel === "steer";
  const isPrivate = isPrivateCrew(goal);
  const ownerName = goal.owner
    ? (members.find((m) => m.id === goal.owner)?.name ??
      (goal.owner === viewer?.userId ? viewer?.name : undefined))
    : undefined;
  const allTeams = [...new Set([...orgTeams, ...members.flatMap((m) => memberTeams(m))])];
  const draftShared = hasSharedAudience(draftViewers, draftEditors, goal.owner);
  const metric = proposal && source?.metrics[proposal.metric];
  const guard = proposal && source?.metrics[proposal.guard];
  const latest = readings.at(-1);
  // Expire the displayed reading once, even if no new server event arrives.
  const expiresAt =
    state === "active" && goal.health !== "unknown" && latest && proposal
      ? latest.observedAt + proposal.intervalHours * 3_600_000
      : undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expiresAt === undefined || now >= expiresAt) return;
    const timer = window.setTimeout(() => setNow(Date.now()), expiresAt - Date.now());
    return () => window.clearTimeout(timer);
  }, [expiresAt, now]);
  const status = expiresAt !== undefined && now >= expiresAt ? "unknown" : goal.health;
  const historical = state !== "draft" && (status === "unknown" || state !== "active");
  const canApprove =
    metric &&
    guard &&
    latest?.value != null &&
    latest.guardValue !== null &&
    !goal.blocker &&
    !invalidBudget;

  async function review(seq: number, action: "share" | "withdraw") {
    if (
      !window.confirm(
        action === "share"
          ? `Share this lesson with other approved goals that have access to ${source?.label}? Check the text for private information first.`
          : "Withdraw this lesson from future decisions? Its history will be kept.",
      )
    )
      return;
    setError("");
    setPending(action);
    const result = await api.reviewLesson(goal, seq, action);
    setPending(null);
    if (!result.ok) setError(result.message ?? "Couldn’t update this lesson.");
    onRefresh();
  }

  async function act(action: GoalAction) {
    if (
      action === "cancel" &&
      !window.confirm("Stop this goal permanently? Its history will be kept.")
    )
      return;
    setError("");
    setPending(action);
    const result = await api.updateGoal(
      goal,
      action,
      action === "revise" ? feedback.trim() || undefined : undefined,
      action === "approve" ? budgetMicroUsd : undefined,
    );
    setPending((current) => (current === action ? null : current));
    if (result.ok) {
      setFeedback("");
    } else {
      setError(
        result.message ??
          (result.error === "conflict"
            ? "This goal changed. Review the latest version."
            : "Couldn’t update this goal."),
      );
    }
    onRefresh();
  }

  function openAccessEditor() {
    setDraftPrivate(isPrivate);
    setDraftViewers(goal.viewers);
    setDraftEditors(goal.editors);
    setAccessError("");
    setAccessOpen(true);
  }

  async function saveAccess() {
    if (savingAccess || (!draftPrivate && !draftShared)) return;
    setSavingAccess(true);
    setAccessError("");
    const result = await api.updateGoalAccess(
      goal.id,
      draftPrivate
        ? { viewers: null, editors: null }
        : { viewers: draftViewers ?? null, editors: draftEditors ?? null },
    );
    setSavingAccess(false);
    if (result.ok) {
      setAccessOpen(false);
    } else {
      setAccessError(result.message ?? "Couldn’t update crew access.");
    }
    onRefresh();
  }

  return (
    <article className="glass-panel min-w-0 space-y-3 rounded-[12px] border border-[var(--border-chrome)] p-5 text-[13px] [overflow-wrap:anywhere]">
      <header>
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1">
          <h2 className="min-w-[10rem] flex-1 text-[15px] font-semibold">{goal.objective}</h2>
          <span className="text-[12px]">
            {states[state]}
            {state === "active" && ` · ${health[status]}`}
          </span>
        </div>
        <p className="mt-1 text-[var(--muted)]">
          {[isPrivate ? "Private" : "Shared", ownerName ? `Owner: ${ownerName}` : "", source?.label]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </header>
      {proposal && metric && guard && (
        <>
          <div className="tabular-nums space-y-1">
            {historical && latest && (
              <p className="font-medium">Last known result · {date.format(latest.observedAt)}</p>
            )}
            <p>
              {metric.label} ({metric.aggregate})
            </p>
            <p className="flex flex-wrap items-baseline gap-x-3">
              <strong className="text-[20px] font-medium">{measure(metric, latest?.value)}</strong>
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
            <p className="text-[var(--muted)]">
              Last {proposal.sampleSize} samples · Every {proposal.intervalHours}h · Unverified
              after one interval without new evidence
            </p>
          </div>
          <ObservationHistory key={goal.revision} goal={goal} metric={metric} guard={guard} />
        </>
      )}
      {!!goal.lessons?.length && (
        <details>
          <summary className="cursor-pointer font-medium">Lessons · {goal.lessons.length}</summary>
          <ul className="mt-2 space-y-3">
            {goal.lessons.map(
              ({ seq, reading, kind, text, learnedAt, forecast, checked, shared }) => {
                const predicted = forecast && source?.metrics[forecast.metric];
                const contradicted = checked && checked.actual !== forecast?.value;
                const point = readings.find((r) => r.seq === reading);
                return (
                  <li key={seq} className="space-y-1">
                    <p className="text-[var(--muted)]">
                      {kind === "procedure" ? "Procedure" : "Hypothesis"} · {date.format(learnedAt)}{" "}
                      · {contradicted ? "Contradicted" : shared ? "Shared" : "Private"}
                    </p>
                    <p>{text}</p>
                    {point && metric && guard && (
                      <p>
                        {metric.label} {measure(metric, point.value)} · {guard.label}{" "}
                        {measure(guard, point.guardValue)}
                      </p>
                    )}
                    {forecast && predicted && (
                      <p>
                        Forecast for {predicted.label} {measure(predicted, forecast.value)} ·{" "}
                        {checked ? `Measured ${measure(predicted, checked.actual)}` : "Unverified"}
                      </p>
                    )}
                    {isOwner && (state === "active" || state === "paused") && (
                      <div className="flex flex-wrap gap-2">
                        {!shared && !contradicted && (
                          <Button disabled={!!pending} onClick={() => review(seq, "share")}>
                            Share lesson
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          disabled={!!pending}
                          onClick={() => review(seq, "withdraw")}
                        >
                          Withdraw
                        </Button>
                      </div>
                    )}
                  </li>
                );
              },
            )}
          </ul>
        </details>
      )}
      {!!goal.responsibilities?.length && (
        <details>
          <summary className="cursor-pointer font-medium">
            Standing responsibilities · {goal.responsibilities.length}
          </summary>
          {goal.responsibilities.map(({ principal, objective, when }) => (
            <p key={principal} className="mt-2">
              {objective} ·{" "}
              {when === "change"
                ? "New evidence"
                : when === "metric"
                  ? "Metric changes"
                  : "Guard changes"}
            </p>
          ))}
        </details>
      )}
      {tasks.length > 1 && (
        <details>
          <summary className="cursor-pointer font-medium">
            Crew assignments · {tasks.length}
          </summary>
          <ul className="mt-2 space-y-2">
            {tasks.map((task) => (
              <li key={task.id}>
                <p>
                  {task.objective} ·{" "}
                  <span className="capitalize text-[var(--muted)]">{task.status}</span>
                </p>
                {task.parent !== null && task.result && (
                  <p className="text-[var(--muted)]">{task.result}</p>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {!!source?.tools?.length && (
        <div>
          <p className="font-medium">Tool access</p>
          <ul className="space-y-1">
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
      )}
      <div className="tabular-nums text-[12px] text-[var(--muted)]">
        <div className="flex flex-wrap gap-x-3">
          {!historical && goal.checkedAt !== undefined && (
            <span>Last check {date.format(goal.checkedAt)}</span>
          )}
          {goal.nextCheckAt !== undefined && (
            <span>Next check {date.format(goal.nextCheckAt)}</span>
          )}
        </div>
        <p>
          {state === "draft" ? "Discovery" : "Goal"} usage {usd(goal.spentMicroUsd)} of{" "}
          {usd(goal.budgetMicroUsd)} · {usd(TURN_BUDGET_MICRO_USD)} per model call limit
          {goal.heldMicroUsd > 0 && ` · ${usd(goal.heldMicroUsd)} held`}
        </p>
      </div>
      {goal.blocker && <p className="text-[var(--danger)]">Blocked · {goal.blocker}</p>}
      {error && (
        <p role="alert" className="text-[var(--danger)]">
          {error}
        </p>
      )}
      {canSteer && state !== "closed" && state !== "cancelling" && (
        <fieldset
          disabled={pending === "cancel" || pending === "pause"}
          className="flex min-w-0 flex-wrap items-center gap-2 border-t border-[var(--border)] pt-3"
        >
          <legend className="sr-only">Manage goal</legend>
          {state === "draft" && (
            <>
              <form
                className="flex w-full flex-wrap gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act("revise");
                }}
              >
                <input
                  aria-label="Requested changes"
                  placeholder="What should change?"
                  maxLength={2000}
                  className={`${INPUT} grow basis-[10rem]`}
                  value={feedback}
                  disabled={!!pending}
                  onChange={(e) => setFeedback(e.target.value)}
                />
                <Button disabled={!!pending} type="submit">
                  {feedback.trim() ? "Revise draft" : "Retry discovery"}
                </Button>
              </form>
              {proposal && (
                <>
                  <label className="flex w-full flex-wrap items-center gap-2">
                    Total budget including discovery (USD)
                    <input
                      inputMode="decimal"
                      className={`${INPUT} w-40 tabular-nums`}
                      disabled={!!pending}
                      aria-invalid={invalidBudget}
                      value={budget}
                      onChange={(e) => setBudget(e.target.value)}
                    />
                  </label>
                  {invalidBudget && (
                    <p role="alert" className="w-full text-[var(--danger)]">
                      Enter at least {usd(minimumBudget)} with up to 6 decimal places.
                    </p>
                  )}
                  <Button
                    variant="primary"
                    disabled={!!pending || !!feedback.trim() || !canApprove}
                    onClick={() => act("approve")}
                  >
                    Approve & monitor
                  </Button>
                </>
              )}
            </>
          )}
          {state === "active" && (
            <>
              <Button disabled={!!pending} onClick={() => act("check")}>
                Check now
              </Button>
              <Button onClick={() => act("pause")}>Pause</Button>
            </>
          )}
          {state === "paused" && (
            <Button disabled={!!pending} onClick={() => act("resume")}>
              Resume
            </Button>
          )}
          {isOwner && (
            <>
              <Button
                variant="ghost"
                aria-expanded={accessOpen}
                onClick={() => (accessOpen ? setAccessOpen(false) : openAccessEditor())}
              >
                Access
              </Button>
              <Button variant="ghost" onClick={() => act("cancel")}>
                Cancel goal
              </Button>
            </>
          )}
          {pending && <output>Updating…</output>}
        </fieldset>
      )}
      {isOwner && accessOpen && state !== "closed" && state !== "cancelling" && (
        <div className="space-y-3 border-t border-[var(--border)] pt-3">
          {isPrivate ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--ink)]">Access</span>
                <AccessModeToggle
                  value="private"
                  onChange={(next) => {
                    if (next === "shared") setShareCopyOpen(true);
                  }}
                />
              </div>
              <p className="text-[12.5px] text-[var(--muted)]">
                Private crews cannot be shared in place. Share a copy to start a new shared draft
                with the goal text and nothing else.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button onClick={() => setShareCopyOpen(true)}>Share a copy</Button>
                <Button variant="ghost" onClick={() => setAccessOpen(false)}>
                  Close
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--ink)]">Access</span>
                <AccessModeToggle
                  value={draftPrivate ? "private" : "shared"}
                  disabled={savingAccess}
                  onChange={(next) => {
                    setAccessError("");
                    setDraftPrivate(next === "private");
                  }}
                />
              </div>
              {draftPrivate ? (
                <p className="text-[12.5px] text-[var(--muted)]">
                  Making this crew private removes access for everyone else. Only you will be able
                  to see or steer it.
                </p>
              ) : (
                <div className="space-y-2">
                  <CrewAccessList
                    viewers={draftViewers}
                    editors={draftEditors}
                    members={members}
                    teams={allTeams}
                    disabled={savingAccess}
                    {...(goal.owner ? { ownerId: goal.owner } : {})}
                    onChange={(next) => {
                      setAccessError("");
                      setDraftViewers(next.viewers);
                      setDraftEditors(next.editors);
                    }}
                  />
                  {!draftShared && (
                    <p className="text-[12px] text-[var(--muted)]">
                      Add at least one person, team, or everyone, or switch to Private.
                    </p>
                  )}
                </div>
              )}
              {accessError && (
                <p role="alert" className="text-[12.5px] text-[var(--danger)]">
                  {accessError}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  disabled={savingAccess || (!draftPrivate && !draftShared)}
                  onClick={() => void saveAccess()}
                >
                  {savingAccess ? "Saving…" : "Save access"}
                </Button>
                <Button
                  variant="ghost"
                  disabled={savingAccess}
                  onClick={() => setAccessOpen(false)}
                >
                  Cancel
                </Button>
              </div>
            </>
          )}
        </div>
      )}
      {isOwner && shareCopyOpen && (
        <ShareCopyDialog
          objective={goal.objective}
          members={members}
          teams={allTeams}
          {...(goal.owner ? { ownerId: goal.owner } : {})}
          onClose={() => setShareCopyOpen(false)}
          onSubmit={async (access) => {
            const result = await api.shareGoalCopy(goal.id, access);
            if (result.ok) {
              setAccessOpen(false);
              onRefresh();
            }
            return result;
          }}
        />
      )}
    </article>
  );
}

function ObservationHistory({
  goal,
  metric,
  guard,
}: { goal: Goal; metric: Metric; guard: Metric }) {
  const [selected, setSelected] = useState<number | null>(null);
  const { proposal, readings } = goal;
  const latest = readings.at(-1);
  if (!proposal || !latest) return null;
  const finding = latest.finding ?? (readings.length === 1 ? proposal.rationale : undefined);
  const selectedIndex = selected === null ? -1 : readings.findIndex((r) => r.seq === selected);
  const reading = readings[selectedIndex] ?? latest;

  return (
    <>
      {readings.length > 1 && readings.every((r) => r.value !== null) && (
        <LineChart
          label={metric.label}
          format={(v) => measure(metric, v)}
          points={readings.flatMap((r) =>
            r.value === null
              ? []
              : [{ label: observationTime.format(r.observedAt), value: r.value }],
          )}
          height={148}
          minValue={0}
          target={proposal.target}
          targetLabel={threshold(metric, proposal.target)}
          selectedIndex={selectedIndex < 0 ? readings.length - 1 : selectedIndex}
          onSelectIndex={(i) => setSelected(readings[i]?.seq ?? null)}
        />
      )}
      {finding && <p>{finding}</p>}
      <details>
        <summary className="cursor-pointer font-medium">
          Evidence · {reading.evidence.length}
        </summary>
        <select
          aria-label="Observation"
          className={`${INPUT} mt-2 w-full text-ellipsis`}
          value={reading.seq}
          onChange={(e) => setSelected(Number(e.target.value))}
        >
          {readings.map((r) => (
            <option key={r.seq} value={r.seq}>
              {observationTime.format(r.observedAt)} · {measure(metric, r.value)}
            </option>
          ))}
        </select>
        {reading !== latest && (
          <div className="mt-2">
            <p>
              Guard · {guard.label} {measure(guard, reading.guardValue)}
            </p>
            {reading.finding ?? (reading === readings[0] ? proposal.rationale : "")}
          </div>
        )}
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1">
          {reading.evidence.map(({ id, label, href }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a key={id} className="underline" href={href} target="_blank" rel="noreferrer">
                {label}
              </a>
            ) : (
              <span key={id}>{label}</span>
            ),
          )}
        </div>
      </details>
    </>
  );
}
