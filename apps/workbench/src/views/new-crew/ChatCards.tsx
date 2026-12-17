import type { CrewMode, CrewModelTier, PlanScenario } from "@horizon/core";
import { ArrowRight, Check, Pencil } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/Button";
import {
  MentionInput,
  type MentionOption,
  renderWithMentions,
} from "../../components/MentionInput";

interface SimulationCardProps {
  readonly scenarios: readonly PlanScenario[];
  readonly mentions?: readonly MentionOption[];
  readonly onApprove: (scenarioId: string) => void;
  readonly onCorrect: (scenarioId: string, note: string) => void;
}

export function SimulationCard({
  scenarios,
  mentions = [],
  onApprove,
  onCorrect,
}: SimulationCardProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [correction, setCorrection] = useState("");

  function submitCorrection(scenarioId: string) {
    const trimmed = correction.trim();
    if (!trimmed) {
      return;
    }
    onCorrect(scenarioId, trimmed);
    setEditingId(null);
    setCorrection("");
  }

  return (
    <div className="space-y-4">
      <p className="text-[12.5px] leading-[1.5] text-[var(--muted)]">
        Quick sanity check — here is how this crew would handle real situations. Approve what looks
        good, or edit how it should respond to turn your note into a permanent guardrail.
      </p>
      <ul className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
        {scenarios.map((s, idx) => {
          const editing = editingId === s.id;
          return (
            <li key={s.id} className="space-y-3 py-4 first:pt-4 last:pb-0">
              <div className="flex items-baseline justify-between gap-3">
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="tabular-nums text-[11.5px] font-medium text-[var(--muted)]">
                    {idx + 1}.
                  </span>
                  <span className="truncate text-[13.5px] font-semibold text-[var(--ink)]">
                    {s.account}
                  </span>
                </div>
                <ScenarioStatus status={s.status} />
              </div>

              <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-[12.5px] leading-[1.5] sm:grid-cols-[88px_minmax(0,1fr)]">
                <dt className="text-[var(--muted)]">When</dt>
                <dd className="text-[var(--ink-secondary)]">{s.situation}</dd>

                <dt className="text-[var(--muted)]">Crew will</dt>
                <dd className="font-medium text-[var(--ink)]">{renderWithMentions(s.action)}</dd>

                <dt className="text-[var(--muted)]">Draft</dt>
                <dd className="border-l-2 border-[var(--border-strong)] pl-3 text-[var(--ink-secondary)]">
                  “{renderWithMentions(s.copy)}”
                </dd>
              </dl>

              {editing ? (
                <form
                  className="flex flex-wrap items-center gap-2 pt-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    submitCorrection(s.id);
                  }}
                >
                  <MentionInput
                    autoFocus
                    ariaLabel={`How should the crew handle ${s.account}?`}
                    value={correction}
                    onChange={setCorrection}
                    options={mentions}
                    placeholder="e.g. Ask @name in Inbox before opening a PR"
                    onEscape={() => {
                      setEditingId(null);
                      setCorrection("");
                    }}
                    className="h-8 w-full rounded-[7px] border border-[var(--accent)] bg-[var(--bg)] px-2.5 text-[12.5px] text-[var(--ink)] outline-none placeholder:text-[var(--faint)]"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={!correction.trim()}
                    className="h-8 px-3 text-[12.5px]"
                  >
                    Save as rule
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setEditingId(null);
                      setCorrection("");
                    }}
                    className="h-8 px-2.5 text-[12.5px]"
                  >
                    Cancel
                  </Button>
                </form>
              ) : (
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  {s.status === "pending" ? (
                    <Button
                      variant="secondary"
                      onClick={() => onApprove(s.id)}
                      className="h-7 px-2.5 text-[12px]"
                    >
                      <Check className="h-3.5 w-3.5" /> Looks right
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    onClick={() => {
                      setEditingId(s.id);
                      setCorrection("");
                    }}
                    className="h-7 px-2.5 text-[12px]"
                  >
                    <Pencil className="h-3 w-3" /> Change how it responds
                  </Button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ScenarioStatus({ status }: { readonly status: PlanScenario["status"] }) {
  if (status === "pending") {
    return <span className="shrink-0 text-[11.5px] text-[var(--muted)]">Needs you</span>;
  }
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 text-[11.5px] ${"text-[var(--ink-secondary)]"}`}
    >
      <Check aria-hidden="true" className="h-3 w-3" strokeWidth={2.5} />
      {status === "approved" ? "Approved" : "Corrected"}
    </span>
  );
}

const MODEL_TIERS: readonly {
  readonly id: CrewModelTier;
  readonly label: string;
  readonly routing: string;
}[] = [
  {
    id: "economy",
    label: "Low cost",
    routing: "Lead: Sonnet · Specialists & checks: Haiku",
  },
  {
    id: "balanced",
    label: "Balanced",
    routing: "Lead & specialists: Sonnet · Fast checks: Haiku",
  },
  {
    id: "frontier",
    label: "Max capability",
    routing: "Lead: Opus · Specialists: Sonnet · Fast checks: Haiku",
  },
];

interface LaunchBarProps {
  readonly name: string;
  readonly nameTaken: boolean;
  readonly pending: number;
  readonly modelTier: CrewModelTier;
  readonly dailyBudgetUsd: number;
  readonly hideNameInput?: boolean;
  readonly launching?: boolean;
  readonly launchError?: string | null;
  readonly onName: (name: string) => void;
  readonly onModelTier: (tier: CrewModelTier) => void;
  readonly onDailyBudget: (usd: number) => void;
  readonly onLaunch: (mode: CrewMode) => void;
}

export function LaunchBar(props: LaunchBarProps) {
  const ready =
    !props.launching && props.pending === 0 && props.name.trim().length > 0 && !props.nameTaken;
  const activeTier = MODEL_TIERS.find((t) => t.id === props.modelTier) ?? MODEL_TIERS[1];
  const helperText = props.nameTaken
    ? "A crew with this name already exists."
    : props.pending > 0
      ? `Approve or edit ${props.pending} pending launch ${props.pending === 1 ? "check" : "checks"} above before launching.`
      : "Dry run drafts without sending. Active works continuously within your budget and guardrails.";

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-3 border-b border-[var(--border)] pb-4 sm:grid-cols-[minmax(0,1fr)_150px]">
        <div>
          <div className="text-[12px] font-medium text-[var(--ink-secondary)]">Fleet model mix</div>
          <div className="mt-1.5 inline-flex flex-wrap gap-1 rounded-[8px] border border-[var(--border)] bg-[var(--sidebar)] p-0.5">
            {MODEL_TIERS.map((tier) => {
              const selected = props.modelTier === tier.id;
              return (
                <button
                  key={tier.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => props.onModelTier(tier.id)}
                  className={`rounded-[6px] px-2.5 py-1 text-[12px] transition-colors duration-150 ${
                    selected
                      ? "bg-[var(--bg)] font-medium text-[var(--ink)] shadow-[var(--shadow-pop)]"
                      : "text-[var(--muted)] hover:text-[var(--ink)]"
                  }`}
                >
                  {tier.label}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-[11.5px] text-[var(--muted)]">
            {activeTier?.routing} · Spawns parallel specialists automatically as needed.
          </p>
        </div>

        <div>
          <label className="block">
            <span className="text-[12px] font-medium text-[var(--ink-secondary)]">
              Daily spend cap
            </span>
            <div className="mt-1.5 flex h-8 items-center rounded-[8px] border border-[var(--border)] bg-[var(--bg)] px-2.5 focus-within:border-[var(--accent)]">
              <span className="text-[12.5px] text-[var(--muted)]">$</span>
              <input
                type="number"
                min={1}
                step={5}
                value={props.dailyBudgetUsd}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  if (Number.isFinite(n) && n >= 0) {
                    props.onDailyBudget(n);
                  }
                }}
                className="tabular-nums min-w-0 flex-1 bg-transparent pl-1 text-[13px] text-[var(--ink)] outline-none"
              />
              <span className="text-[11.5px] text-[var(--muted)]">/day</span>
            </div>
          </label>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        {!props.hideNameInput ? (
          <label className="min-w-[180px] flex-1">
            <span className="sr-only">Crew name</span>
            <input
              value={props.name}
              onChange={(e) => props.onName(e.target.value)}
              aria-invalid={props.nameTaken}
              className="h-8 w-full rounded-[8px] border border-[var(--border)] px-2.5 text-[13.5px] font-medium outline-none transition-[border-color] duration-150 focus:border-[var(--accent)]"
            />
          </label>
        ) : (
          <p className="min-w-0 flex-1 text-[12px] text-[var(--muted)]">{helperText}</p>
        )}
        <div className="flex shrink-0 items-center gap-2">
          <Button disabled={!ready} onClick={() => props.onLaunch("dry_run")}>
            {props.launching ? "Validating…" : "Dry run"}
          </Button>
          <Button variant="primary" disabled={!ready} onClick={() => props.onLaunch("guarded")}>
            {props.launching ? "Launching…" : "Launch"} <ArrowRight className="h-3.5 w-3.5" />
          </Button>
        </div>
        {!props.hideNameInput ? (
          <p className="w-full text-[12px] text-[var(--muted)]">{helperText}</p>
        ) : null}
        {props.launchError ? (
          <p role="alert" className="w-full text-[12.5px] font-medium text-[var(--danger)]">
            {props.launchError}
          </p>
        ) : null}
      </div>
    </div>
  );
}
