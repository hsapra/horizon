import { createCrew } from "./engine.js";
import type {
  Crew,
  CrewDomain,
  CrewMode,
  CrewModelTier,
  FleetTriggerKind,
  HorizonWorkbenchState,
  WorkingNowItem,
} from "./types.js";

export interface PlanKpi {
  readonly label: string;
  readonly target: string;
}

export interface PlanScript {
  readonly path: string;
  readonly does: string;
}

export interface PlanAgent {
  readonly name: string;
  readonly role: string;
}

export interface PlanGuardrail {
  readonly id: string;
  readonly text: string;
  readonly enabled: boolean;
  readonly origin: "suggested" | "user" | "correction";
}

export type PlanScenarioStatus = "pending" | "approved" | "corrected";

export interface PlanScenario {
  readonly id: string;
  readonly account: string;
  readonly situation: string;
  readonly action: string;
  readonly copy: string;
  readonly status: PlanScenarioStatus;
}

export interface CrewPlan {
  readonly name: string;
  readonly domain: CrewDomain;
  readonly goal: string;
  readonly kpis: readonly PlanKpi[];
  readonly sources: readonly string[];
  readonly trigger: { readonly kind: FleetTriggerKind; readonly label: string };
  readonly scripts: readonly PlanScript[];
  readonly agents: readonly PlanAgent[];
  readonly guardrails: readonly PlanGuardrail[];
  readonly scenarios: readonly PlanScenario[];
  readonly modelTier?: CrewModelTier;
  readonly dailyBudgetUsd?: number;
}

const DOMAIN_PATTERNS: readonly (readonly [CrewDomain, RegExp])[] = [
  ["risk", /security|incident|cve|risk|fraud|compliance|outage/i],
  ["recruiting", /recruit|hiring|candidate|interview|talent/i],
  ["procurement", /vendor|procure|purchase|contract|supplier/i],
  ["account-management", /churn|health|renew|retention|customer success/i],
];

function inferDomain(goal: string): CrewDomain {
  return DOMAIN_PATTERNS.find(([, re]) => re.test(goal))?.[0] ?? "revenue";
}

function inferCrewName(goal: string): string {
  const cleaned = goal
    .replace(/^(?:build|create|launch|set up|make)\s+(?:a|an)\s+/i, "")
    .split(/[.!?\n]|\s+for\s+|\s+goal:/i)[0]
    ?.replace(/\bcrew\b/gi, "")
    .trim();
  if (!cleaned) {
    return "New Crew";
  }
  const words = cleaned
    .split(/\s+/)
    .slice(0, 4)
    .join(" ")
    .replace(/[\s,&-]+$/, "");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function extractDailyBudgetUsd(text: string): number | undefined {
  const match =
    text.match(/(?:daily\s+(?:spend\s+)?cap|cap\s+daily\s+spend)[^$]*\$\s*(\d+(?:\.\d+)?)/i) ??
    text.match(/\$\s*(\d+(?:\.\d+)?)\s*(?:\/\s*day|per\s+day|daily)/i);
  const value = match?.[1] ? Number(match[1]) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Pure offline skeleton builder derived strictly from the user's goal text.
 * When connected to a live Control Plane, `POST /api/crews/plan` synthesizes
 * the full tailored plan directly via the org's configured LLM.
 */
export function draftCrewPlan(goalText: string): CrewPlan {
  const goal = goalText.trim();
  const dailyBudgetUsd = extractDailyBudgetUsd(goal);
  return {
    name: inferCrewName(goal),
    domain: inferDomain(goal),
    goal,
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    kpis: [{ label: "Goal completion rate", target: "≥ 95%" }],
    sources: ["connected workspace context", "recorded execution history", "org-wiki playbooks"],
    trigger: { kind: "event", label: "Inbound event or scheduled goal check" },
    scripts: [
      {
        path: "scripts/precheck.py",
        does: "Validate incoming context and run deterministic checks",
      },
    ],
    agents: [
      {
        name: "Goal Coordinator",
        role: "Handles judgment calls and drafts actions within guardrails",
      },
    ],
    guardrails: [
      {
        id: "g-1",
        text: "Ask an owner in Inbox before any irreversible external action",
        enabled: true,
        origin: "suggested",
      },
    ],
    scenarios: [
      {
        id: "sc-1",
        account: "Missing required context",
        situation: "An incoming task arrives without enough evidence or a clear owner",
        action: "Ask for missing details in Inbox",
        copy: "Pausing to confirm the missing context and owner before taking action.",
        status: "pending",
      },
      {
        id: "sc-2",
        account: "Policy boundary check",
        situation: "A proposed action touches an enabled guardrail",
        action: "Escalate for human approval",
        copy: "Holding this action for approval because it intersects an active guardrail.",
        status: "pending",
      },
    ],
  };
}

function asRule(text: string): string {
  const trimmed = text
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[.!]+$/, "");
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function addPlanGuardrail(
  plan: CrewPlan,
  text: string,
  origin: PlanGuardrail["origin"] = "user",
): CrewPlan {
  const rule = asRule(text);
  if (!rule || plan.guardrails.some((g) => g.text.toLowerCase() === rule.toLowerCase())) {
    return plan;
  }
  return {
    ...plan,
    guardrails: [
      ...plan.guardrails,
      { id: `g-${plan.guardrails.length + 1}`, text: rule, enabled: true, origin },
    ],
  };
}

export function togglePlanGuardrail(plan: CrewPlan, guardrailId: string): CrewPlan {
  return {
    ...plan,
    guardrails: plan.guardrails.map((g) =>
      g.id === guardrailId ? { ...g, enabled: !g.enabled } : g,
    ),
  };
}

export function updatePlanGuardrail(plan: CrewPlan, guardrailId: string, text: string): CrewPlan {
  const rule = asRule(text);
  if (!rule) {
    return plan;
  }
  return {
    ...plan,
    guardrails: plan.guardrails.map((g) =>
      g.id === guardrailId ? { ...g, text: rule, origin: "user" } : g,
    ),
  };
}

export function removePlanGuardrail(plan: CrewPlan, guardrailId: string): CrewPlan {
  return {
    ...plan,
    guardrails: plan.guardrails.filter((g) => g.id !== guardrailId),
  };
}

export function approvePlanScenario(plan: CrewPlan, scenarioId: string): CrewPlan {
  return {
    ...plan,
    scenarios: plan.scenarios.map((s) =>
      s.id === scenarioId && s.status === "pending" ? { ...s, status: "approved" } : s,
    ),
  };
}

export function correctPlanScenario(plan: CrewPlan, scenarioId: string, text: string): CrewPlan {
  const scenario = plan.scenarios.find((s) => s.id === scenarioId);
  const note = text.trim().replace(/[.!]+$/, "");
  if (!scenario || !note) {
    return plan;
  }
  const corrected: PlanScenario = {
    ...scenario,
    action: asRule(note).slice(0, 64),
    copy: note,
    status: "corrected",
  };
  const situation = scenario.situation.charAt(0).toLowerCase() + scenario.situation.slice(1);
  return addPlanGuardrail(
    { ...plan, scenarios: plan.scenarios.map((s) => (s.id === scenarioId ? corrected : s)) },
    `When ${situation}: ${note.charAt(0).toLowerCase()}${note.slice(1)}`,
    "correction",
  );
}

export function planReadyToLaunch(plan: CrewPlan): boolean {
  return plan.scenarios.every((s) => s.status !== "pending");
}

export interface LaunchCrewInput {
  readonly crewId: string;
  readonly name: string;
  readonly ownerId: string;
  readonly mode: CrewMode;
  readonly plan: CrewPlan;
  readonly modelTier?: CrewModelTier;
  readonly dailyBudgetUsd?: number;
}

export function launchCrew(
  state: HorizonWorkbenchState,
  input: LaunchCrewInput,
): HorizonWorkbenchState {
  const { plan } = input;
  if (!planReadyToLaunch(plan)) {
    return state;
  }
  const created = createCrew(state, {
    crewId: input.crewId,
    name: input.name,
    summary: plan.goal,
    domain: plan.domain,
    autonomy: input.mode === "full_auto" ? "autonomous" : "guarded",
    ownerId: input.ownerId,
    responsibilities: plan.kpis.map((k) => ({
      title: k.label,
      outcome: plan.goal,
      metricLabel: k.label,
      target: k.target,
    })),
  });
  const crew = created.crews.find((c) => c.id === input.crewId);
  if (!crew || created === state) {
    return state;
  }

  const guardrails = plan.guardrails.filter((g) => g.enabled).map((g) => g.text);
  const firstKpi = plan.kpis[0];
  const effectiveBudget = input.dailyBudgetUsd ?? plan.dailyBudgetUsd;
  const effectiveTier = input.modelTier ?? plan.modelTier ?? "balanced";
  const launched: Crew = {
    ...crew,
    status: input.mode === "dry_run" ? "dry_run" : "active",
    guardrails,
    modelTier: effectiveTier,
    ...(effectiveBudget !== undefined ? { dailyBudgetUsd: effectiveBudget } : {}),
    codeShareHistory: [0],
    goal: {
      headline: plan.goal,
      kpiLabel: firstKpi?.label.toLowerCase() ?? "goal",
      currentLabel: "—",
      targetLabel: firstKpi?.target ?? "",
      progress: 0,
      secondary: "warming up",
    },
    fleet: {
      triggers: [{ id: `${crew.id}/t-1`, ...plan.trigger }],
      scripts: [],
      agents: plan.agents.map((a, i) => ({
        id: `${crew.id}/a-${i + 1}`,
        name: a.name,
        role: a.role,
        model: effectiveTier === "frontier" ? "opus/sonnet" : "sonnet/haiku",
        costPerRunUsd: 0.01,
      })),
      actions: [{ id: `${crew.id}/x-1`, kind: "connector", label: "Connected tools" }],
    },
  };

  const work: WorkingNowItem[] = [
    ...plan.agents.slice(0, 1).map((a) => ({
      id: `${crew.id}/wn-1`,
      crewId: crew.id,
      kind: "crew-task" as const,
      label: `Starting initial cycle: ${a.name}`,
      startedSecondsAgo: 0,
      plane: "agent" as const,
    })),
  ];

  const starterScenarios = plan.scenarios.map((s, i) => ({
    id: `${crew.id}/plan-sc-${i + 1}`,
    crewId: crew.id,
    title: `${s.account} — ${s.action}`,
    customerContext: s.situation,
    triggerSignal: plan.trigger.label,
    proposedActionType: "escalate_csm" as const,
    proposedExecution: s.copy,
    policyCheck: "Reviewed during crew setup.",
    status: s.status === "corrected" ? ("corrected" as const) : ("verified" as const),
  }));

  return {
    ...created,
    crews: created.crews.map((c) => (c.id === crew.id ? launched : c)),
    refiningScenarios: [...starterScenarios, ...created.refiningScenarios],
    workingNow: [...work, ...created.workingNow],
    proceduralMemory: [
      ...guardrails.map((rule, i) => ({
        id: `${crew.id}/rule-${i + 1}`,
        crewName: crew.name,
        scope: "shared-org" as const,
        rule,
        source: "Crew chat setup",
        evalLinked: true,
      })),
      ...created.proceduralMemory,
    ],
    busEvents: [
      {
        id: `evt_${Date.now()}_launch`,
        timestamp: new Date().toISOString().slice(11, 19),
        topic: "crew.launched",
        sourcePrincipal: "user/builder",
        targetScope: crew.id,
        boundaryStatus: "allowed",
        summary: `Launched ${crew.name} in ${input.mode.replace("_", " ")} mode with ${guardrails.length} guardrails`,
        payloadPreview: JSON.stringify({ crewId: crew.id, guardrails: guardrails.length }),
      },
      ...created.busEvents,
    ],
  };
}
