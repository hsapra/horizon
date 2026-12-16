import {
  type CrewMode,
  type CrewModelTier,
  type CrewPlan,
  type OrgMember,
  addPlanChannel,
  addPlanGuardrail,
  addPlanKpi,
  approvePlanScenario,
  correctPlanScenario,
  draftCrewPlan,
  extractChannels,
  removePlanChannel,
  removePlanGuardrail,
  removePlanKpi,
  setPlanOwner,
  togglePlanCollaborator,
  togglePlanGuardrail,
  updatePlanGuardrail,
  updatePlanKpi,
} from "@horizon/core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ControlPlane, SlackDirectoryChannel } from "../../api/controlPlane";
import type { MentionOption } from "../../components/MentionInput";
import { CardBubble, CrewBubble, ProgressBubble, UserBubble } from "./ChatBubbles";
import { LaunchBar } from "./ChatCards";
import { ComposerBar } from "./ComposerBar";
import { CrewCharterCard } from "./CrewCharterCard";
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
  | { readonly id: number; readonly kind: "charter" };

type NewEntry =
  | { readonly kind: "user" | "crew"; readonly text: string }
  | { readonly kind: "charter" };

interface NewCrewChatProps {
  readonly takenNames: readonly string[];
  readonly members?: readonly OrgMember[];
  readonly activeUserId?: string;
  readonly teams?: readonly string[];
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

function findMentionedMembers(text: string, members: readonly OrgMember[]): readonly OrgMember[] {
  const lower = text.toLowerCase();
  const matched: OrgMember[] = [];
  for (const m of members) {
    const full = m.name.trim().toLowerCase();
    const first = full.split(/\s+/)[0] ?? "";
    const hasFull = full.length >= 2 && lower.includes(full);
    const hasAtFirst = first.length >= 2 && lower.includes(`@${first}`);
    const hasWordFirst =
      first.length >= 3 &&
      new RegExp(`\\b${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(lower);
    if (hasFull || hasAtFirst || hasWordFirst) {
      matched.push(m);
    }
  }
  return matched;
}

function refinePlanFromMessage(
  plan: CrewPlan,
  message: string,
  members: readonly OrgMember[],
): { readonly nextPlan: CrewPlan; readonly reply: string } {
  let next = plan;
  const changes: string[] = [];

  const channels = extractChannels(message);
  for (const ch of channels) {
    const updated = addPlanChannel(next, ch);
    if (updated !== next) {
      next = updated;
      changes.push(`added ${ch}`);
    }
  }

  const lower = message.toLowerCase();
  const mentioned = findMentionedMembers(message, members);
  const isOwnerCommand = /\b(?:owner|owned by|assign.*owner|make\b.*\bowner)\b/i.test(message);
  const isCollabCommand =
    /\b(?:add|include|invite|collaborat|loop in|tag|cc|with)\b/i.test(message) &&
    !/\b(?:never|don't|do not|before|without|require|ask|escalat|pause)\b/i.test(message);

  if (isOwnerCommand && mentioned[0]) {
    const updated = setPlanOwner(next, mentioned[0].id);
    if (updated !== next) {
      next = updated;
      changes.push(`set ${mentioned[0].name} as owner`);
    }
  } else if (mentioned.length > 0 && isCollabCommand) {
    for (const m of mentioned) {
      if (m.id === next.ownerId || (next.collaboratorIds ?? []).includes(m.id)) {
        continue;
      }
      const updated = togglePlanCollaborator(next, m.id);
      if (updated !== next) {
        next = updated;
        changes.push(`added ${m.name} (${m.team})`);
      }
    }
  }

  const kpiMatch = /^(?:add\s+)?(?:kpi|key\s*result|metric|target)\s*[:—-]?\s*(.+)$/i.exec(message);
  if (kpiMatch?.[1]) {
    const raw = kpiMatch[1].trim();
    const targetSplit =
      /^(.+?)(?:\s+(?:to|at|of)\s+|\s*[:—-]\s*|\s+)([<>≤≥]?\s*\d[\w%.$/ -]*)$/i.exec(raw);
    const label = targetSplit?.[1]?.trim() || raw;
    const target = targetSplit?.[2]?.trim() || "Tracked";
    const updated = addPlanKpi(next, label, target);
    if (updated !== next) {
      next = updated;
      changes.push(`added key result “${label}”`);
    }
  }

  const channelOnlyCommand =
    channels.length > 0 &&
    /^(?:add|post(?:\s+updates)?\s+(?:to|in)|send(?:\s+updates)?\s+to|notify|use)\b/i.test(
      message,
    ) &&
    !/\b(?:never|don't|do not|before|without|require|ask|escalat|pause)\b/i.test(message);

  if (
    changes.length === 0 ||
    (!isOwnerCommand && !isCollabCommand && !kpiMatch && !channelOnlyCommand)
  ) {
    const updated = addPlanGuardrail(next, message);
    if (updated !== next) {
      next = updated;
      changes.push("added that guardrail");
    }
    for (const m of mentioned) {
      if (m.id !== next.ownerId && !(next.collaboratorIds ?? []).includes(m.id)) {
        const withCollab = togglePlanCollaborator(next, m.id);
        if (withCollab !== next) {
          next = withCollab;
          changes.push(`added ${m.name} to collaborators`);
        }
      }
    }
  }

  if (changes.length === 0 && lower.length > 0) {
    return { nextPlan: next, reply: "Charter is already up to date with that." };
  }
  const summary = changes.join(" and ");
  return {
    nextPlan: next,
    reply: `Updated the charter: ${summary}.`,
  };
}

export function NewCrewChat({
  takenNames,
  members = [],
  activeUserId,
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
  const [slackChannels, setSlackChannels] = useState<readonly SlackDirectoryChannel[]>([]);
  const nextId = useRef(1);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!api || offline) {
      return;
    }
    let cancelled = false;
    void Promise.all([
      api.getConnectorStatus(),
      api.listMcpServers(),
      api.getSlackDirectory(),
    ]).then(([connRes, mcpRes, slackRes]) => {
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
      if (slackRes.ok && slackRes.data.connected) {
        setSlackChannels(slackRes.data.channels);
      }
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

    // Seed default owner, any #channels mentioned in the prompt, and any explicitly mentioned teammates.
    const defaultOwnerId = drafted.ownerId ?? activeUserId ?? members[0]?.id;
    let enriched: CrewPlan = defaultOwnerId ? setPlanOwner(drafted, defaultOwnerId) : drafted;
    for (const ch of extractChannels(goal)) {
      enriched = addPlanChannel(enriched, ch);
    }
    for (const m of findMentionedMembers(goal, members)) {
      if (m.id !== enriched.ownerId) {
        enriched = togglePlanCollaborator(enriched, m.id);
      }
    }

    const base = enriched.name;
    let candidate = base;
    for (let n = 2; takenNames.some((t) => t.toLowerCase() === candidate.toLowerCase()); n++) {
      candidate = `${base} ${n}`;
    }
    setName(candidate);
    if (enriched.dailyBudgetUsd !== undefined) {
      setDailyBudgetUsd(enriched.dailyBudgetUsd);
    }
    setPlan(enriched);
    push(
      {
        kind: "crew",
        text: "Drafted the crew charter below. Edit any row inline or refine it here in chat before launching.",
      },
      { kind: "charter" },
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
      text: `Updated “${scenario?.account ?? "check"}”: ${updated?.action ?? text}. Added to your guardrails.`,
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
    const { nextPlan, reply } = refinePlanFromMessage(plan, message, members);
    setPlan(nextPlan);
    push({ kind: "crew", text: reply });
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

  const nameTaken = takenNames.some((t) => t.toLowerCase() === name.trim().toLowerCase());
  const placeholder = !plan
    ? "Describe the goal, like you'd text a teammate"
    : "Add a guardrail, #channel, teammate, or key result…";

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
            Describe it like you'd text a teammate. The crew drafts its charter, guardrails, and
            team collaborators so you can review everything in one place before it goes live.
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
              <CrewCharterCard
                key={entry.id}
                plan={plan}
                name={name}
                nameTaken={nameTaken}
                members={members}
                {...(activeUserId ? { activeUserId } : {})}
                mentions={mentions}
                slackChannels={slackChannels}
                onNameChange={setName}
                onOwnerChange={(memberId) => setPlan(setPlanOwner(plan, memberId))}
                onAddKpi={(label, target) => setPlan(addPlanKpi(plan, label, target))}
                onUpdateKpi={(idx, patch) => setPlan(updatePlanKpi(plan, idx, patch))}
                onRemoveKpi={(idx) => setPlan(removePlanKpi(plan, idx))}
                onToggleGuardrail={(id) => setPlan(togglePlanGuardrail(plan, id))}
                onEditGuardrail={(id, text) => setPlan(updatePlanGuardrail(plan, id, text))}
                onRemoveGuardrail={(id) => setPlan(removePlanGuardrail(plan, id))}
                onAddGuardrail={(text) => setPlan(addPlanGuardrail(plan, text))}
                onToggleCollaborator={(memberId) => setPlan(togglePlanCollaborator(plan, memberId))}
                onAddChannel={(ch) => setPlan(addPlanChannel(plan, ch))}
                onRemoveChannel={(ch) => setPlan(removePlanChannel(plan, ch))}
                onApproveScenario={(id) => setPlan(approvePlanScenario(plan, id))}
                onCorrectScenario={(id, note) => correctScenario(plan, id, note)}
              />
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
                hideNameInput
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
