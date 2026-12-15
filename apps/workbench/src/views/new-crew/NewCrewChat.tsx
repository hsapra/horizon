import {
  type CrewMode,
  type CrewModelTier,
  type CrewPlan,
  addPlanGuardrail,
  approvePlanScenario,
  correctPlanScenario,
  draftCrewPlan,
  removePlanGuardrail,
  togglePlanGuardrail,
  updatePlanGuardrail,
} from "@horizon/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import type { MentionOption } from "../../components/MentionInput";
import { CardBubble, CrewBubble, ProgressBubble, UserBubble } from "./ChatBubbles";
import { GuardrailsCard, LaunchBar, PlanCard, SimulationCard } from "./ChatCards";
import { ComposerBar } from "./ComposerBar";
import { type ConnectedIntegration, StarterRecipes } from "./StarterRecipes";

type Entry =
  | { readonly id: number; readonly kind: "user"; readonly text: string }
  | { readonly id: number; readonly kind: "crew"; readonly text: string }
  | {
      readonly id: number;
      readonly kind: "progress";
      readonly steps: readonly string[];
      readonly done: number;
    }
  | { readonly id: number; readonly kind: "plan" | "guardrails" | "simulation" };

type NewEntry =
  | { readonly kind: "user" | "crew"; readonly text: string }
  | { readonly kind: "plan" | "guardrails" | "simulation" };

interface NewCrewChatProps {
  readonly takenNames: readonly string[];
  readonly mentions?: readonly MentionOption[];
  readonly embedded?: boolean;
  readonly api?: ControlPlane;
  readonly offline?: boolean;
  readonly onOpenSettings?: () => void;
  readonly onPlanGoal?: (goal: string) => Promise<CrewPlan | null>;
  readonly onLaunch: (input: {
    readonly name: string;
    readonly mode: CrewMode;
    readonly plan: CrewPlan;
    readonly modelTier?: CrewModelTier;
    readonly dailyBudgetUsd?: number;
  }) => void;
}

const SURFACE_NAMES = {
  github: "GitHub",
  slack: "Slack",
  teams: "Microsoft Teams",
  sentry: "Sentry",
  datadog: "Datadog",
  posthog: "PostHog",
  notion: "Notion",
  airtable: "Airtable",
  hubspot: "HubSpot",
  stripe: "Stripe",
  resend: "Resend",
} as const;

export function NewCrewChat({
  takenNames,
  mentions = [],
  embedded,
  api,
  offline = false,
  onOpenSettings,
  onPlanGoal,
  onLaunch,
}: NewCrewChatProps) {
  const [entries, setEntries] = useState<readonly Entry[]>([]);
  const [plan, setPlan] = useState<CrewPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState("");
  const [name, setName] = useState("");
  const [modelTier, setModelTier] = useState<CrewModelTier>("balanced");
  const [dailyBudgetUsd, setDailyBudgetUsd] = useState(25);
  const [showLaunch, setShowLaunch] = useState(false);
  const [connected, setConnected] = useState<readonly ConnectedIntegration[]>([]);
  const nextId = useRef(1);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!api || offline) {
      return;
    }
    let cancelled = false;
    void Promise.all([api.getConnectorStatus(), api.listMcpServers()]).then(([connRes, mcpRes]) => {
      if (cancelled) {
        return;
      }
      const items: ConnectedIntegration[] = [];
      if (connRes.ok) {
        for (const id of [
          "github",
          "slack",
          "teams",
          "sentry",
          "datadog",
          "posthog",
          "notion",
          "airtable",
          "hubspot",
          "stripe",
          "resend",
        ] as const) {
          const entry = connRes.data.connected[id];
          if (entry?.connected) {
            items.push({
              id,
              name: SURFACE_NAMES[id],
              ...(entry.account ? { account: entry.account } : {}),
            });
          }
        }
      }
      if (mcpRes.ok) {
        for (const srv of mcpRes.data.servers) {
          if (srv.status === "connected") {
            items.push({ id: srv.logoId, name: srv.name });
          }
        }
      }
      setConnected(items);
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline]);

  useEffect(() => {
    if (entries.length > 0) {
      endRef.current?.scrollIntoView({ block: "end" });
    }
  }, [entries]);

  const push = useCallback((...items: readonly NewEntry[]) => {
    setEntries((list) => [...list, ...items.map((item) => ({ ...item, id: nextId.current++ }))]);
  }, []);

  async function startFromGoal(goal: string) {
    push({ kind: "user", text: goal });
    let drafted: CrewPlan;
    if (onPlanGoal) {
      const planStepId = nextId.current++;
      setBusy(true);
      setEntries((list) => [
        ...list,
        {
          id: planStepId,
          kind: "progress",
          steps: ["Thinking…"],
          done: 0,
        },
      ]);
      const unsubscribe =
        api && !offline
          ? api.subscribe((evt) => {
              if (evt.topic !== "crew.plan.progress") {
                return;
              }
              const msg = typeof evt.payload.message === "string" ? evt.payload.message.trim() : "";
              if (!msg) {
                return;
              }
              setEntries((list) =>
                list.map((e) => {
                  if (e.id !== planStepId || e.kind !== "progress") {
                    return e;
                  }
                  const base = e.steps.length === 1 && e.steps[0] === "Thinking…" ? [] : e.steps;
                  if (base.at(-1) === msg) {
                    return e;
                  }
                  const nextSteps = [...base, msg];
                  return { ...e, steps: nextSteps, done: nextSteps.length - 1 };
                }),
              );
            })
          : null;
      try {
        drafted = (await onPlanGoal(goal)) ?? draftCrewPlan(goal);
      } finally {
        unsubscribe?.();
      }
      setEntries((list) =>
        list.map((e) =>
          e.id === planStepId && e.kind === "progress" ? { ...e, done: e.steps.length } : e,
        ),
      );
      setBusy(false);
    } else {
      drafted = draftCrewPlan(goal);
    }

    const base = drafted.name;
    let candidate = base;
    for (let n = 2; takenNames.some((t) => t.toLowerCase() === candidate.toLowerCase()); n++) {
      candidate = `${base} ${n}`;
    }
    setName(candidate);
    if (drafted.dailyBudgetUsd !== undefined) {
      setDailyBudgetUsd(drafted.dailyBudgetUsd);
    }
    setPlan(drafted);
    push(
      {
        kind: "crew",
        text: "This crew runs continuously toward the goal, building reusable deterministic code for repeatable checks and stopping only at your guardrails.",
      },
      { kind: "plan" },
      { kind: "guardrails" },
      { kind: "simulation" },
    );
    setShowLaunch(true);
  }

  function correctScenario(current: CrewPlan, scenarioId: string, text: string) {
    const scenario = current.scenarios.find((s) => s.id === scenarioId);
    const updatedPlan = correctPlanScenario(current, scenarioId, text);
    const updated = updatedPlan.scenarios.find((s) => s.id === scenarioId);
    setPlan(updatedPlan);
    push({
      kind: "crew",
      text: `Updated "${scenario?.account ?? "check"}": ${updated?.action ?? text}. Added to your guardrails.`,
    });
  }

  function send(text: string) {
    const message = text.trim();
    if (!message || busy) {
      return;
    }
    setDraft("");
    if (!plan) {
      void startFromGoal(message);
      return;
    }
    push({ kind: "user", text: message });
    setPlan(addPlanGuardrail(plan, message));
    push({ kind: "crew", text: "Added that as a guardrail." });
  }

  function launchNow(mode: CrewMode) {
    if (!plan) {
      return;
    }
    const readyPlan = plan.scenarios.reduce(
      (acc, sc) => (sc.status === "pending" ? approvePlanScenario(acc, sc.id) : acc),
      plan,
    );
    onLaunch({ name: name.trim(), mode, plan: readyPlan, modelTier, dailyBudgetUsd });
  }

  function addGuardrail(text: string) {
    if (plan) {
      setPlan(addPlanGuardrail(plan, text));
    }
  }

  const nameTaken = takenNames.some((t) => t.toLowerCase() === name.trim().toLowerCase());
  const placeholder = !plan
    ? "Describe the goal, like you'd text a teammate"
    : "Add a guardrail in plain English";

  return (
    <div className="mx-auto flex min-h-[calc(100vh-44px)] w-full max-w-[740px] flex-col px-6 pt-10">
      {entries.length === 0 ? (
        <div className="flex flex-1 flex-col justify-center pb-8">
          {embedded ? (
            <h2 className="text-[20px] font-semibold tracking-[-0.02em]">
              What company goal should this crew own?
            </h2>
          ) : (
            <h1 className="text-[24px] font-semibold tracking-[-0.02em]">
              What company goal should this crew own?
            </h1>
          )}
          <p className="mt-2 max-w-[52ch] text-[14px] text-[var(--muted)]">
            Describe it like you'd text a teammate. The crew reads your history, drafts its plan and
            guardrails, and shows you a dry run before it goes live.
          </p>
          <div className="mt-6">
            <StarterRecipes connected={connected} onPick={send} />
          </div>
        </div>
      ) : (
        <div className="flex-1 space-y-5 pb-10" aria-live="polite">
          {entries.map((entry) => {
            if (entry.kind === "user") {
              return <UserBubble key={entry.id} text={entry.text} />;
            }
            if (entry.kind === "crew") {
              return <CrewBubble key={entry.id}>{entry.text}</CrewBubble>;
            }
            if (entry.kind === "progress") {
              return <ProgressBubble key={entry.id} steps={entry.steps} done={entry.done} />;
            }
            if (!plan) {
              return null;
            }
            return (
              <CardBubble key={entry.id}>
                {entry.kind === "plan" ? <PlanCard plan={plan} /> : null}
                {entry.kind === "guardrails" ? (
                  <GuardrailsCard
                    plan={plan}
                    mentions={mentions}
                    onToggle={(id) => setPlan(togglePlanGuardrail(plan, id))}
                    onEdit={(id, text) => setPlan(updatePlanGuardrail(plan, id, text))}
                    onRemove={(id) => setPlan(removePlanGuardrail(plan, id))}
                    onAdd={addGuardrail}
                  />
                ) : null}
                {entry.kind === "simulation" ? (
                  <details>
                    <summary className="cursor-pointer text-[12.5px] text-[var(--muted)] hover:text-[var(--ink)]">
                      Preview {plan.scenarios.length} dry-run checks (optional)
                    </summary>
                    <div className="mt-3 border-t border-[var(--border)] pt-3">
                      <SimulationCard
                        scenarios={plan.scenarios}
                        mentions={mentions}
                        onApprove={(id) => setPlan(approvePlanScenario(plan, id))}
                        onCorrect={(id, note) => correctScenario(plan, id, note)}
                      />
                    </div>
                  </details>
                ) : null}
              </CardBubble>
            );
          })}
          {plan && showLaunch ? (
            <CardBubble>
              <LaunchBar
                name={name}
                nameTaken={nameTaken}
                pending={0}
                modelTier={modelTier}
                dailyBudgetUsd={dailyBudgetUsd}
                onName={setName}
                onModelTier={setModelTier}
                onDailyBudget={setDailyBudgetUsd}
                onLaunch={launchNow}
              />
            </CardBubble>
          ) : null}
          <div ref={endRef} className="scroll-mb-36" />
        </div>
      )}

      <ComposerBar
        draft={draft}
        placeholder={placeholder}
        busy={busy}
        composerRef={composerRef}
        api={api}
        offline={offline}
        connectedTools={connected}
        onDraftChange={setDraft}
        onSubmit={() => send(draft)}
        onOpenSettings={onOpenSettings}
      />
    </div>
  );
}
