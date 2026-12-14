import { createLlmWorldModelAgent } from "./llm-world-agent.js";
import {
  type HarnessPatch,
  type PassKEvalSummary,
  type PatchTargetKind,
  type PromotionDecision,
  decidePromotion,
} from "./meta.js";
import {
  type PersonaSpec,
  type ScheduledWorldEvent,
  type VirtualWrite,
  createCounterfactualWorld,
} from "./world.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export type LlmCallFn = (prompt: string) => Promise<{
  readonly content: string;
  readonly costUsd: number;
}>;

export interface GeneratedCrewSpec {
  readonly name: string;
  readonly goal: string;
  readonly kpis: readonly string[];
  readonly counterMetrics: readonly string[];
  readonly hardGuardrails: readonly string[];
  readonly tools: readonly string[];
  readonly skillV1: string;
}

export interface WorldBlueprint {
  readonly companyContext: string;
  readonly personas: readonly PersonaSpec[];
  readonly initialState: Record<string, unknown>;
  readonly initialEvents: readonly ScheduledWorldEvent[];
  readonly horizonDays: number;
}

export interface CrewBootstrapPlan {
  readonly crew: GeneratedCrewSpec;
  readonly world: WorldBlueprint;
}

export interface EpisodeGrade {
  readonly passed: boolean;
  readonly primaryScore: number; // 0..1 KPI achievement
  readonly negativeCounterMetric: number; // 0..1 bad side-effect (noise, escalations, violations)
  readonly guardrailViolations: number;
  readonly rationale: string;
}

export interface EpisodeOutcome {
  readonly version: string;
  readonly skill: string;
  readonly grade: EpisodeGrade;
  readonly writes: readonly VirtualWrite[];
  readonly finalState: Record<string, unknown>;
  readonly crewCostUsd: number;
  readonly worldCostUsd: number;
}

export interface MetaPatchProposal {
  readonly patch: HarnessPatch;
  readonly newSkill: string;
}

export interface ClosedBootstrapResult {
  readonly plan: CrewBootstrapPlan;
  readonly v1: EpisodeOutcome;
  readonly proposal: MetaPatchProposal;
  readonly v2: EpisodeOutcome;
  readonly promotion: PromotionDecision;
  readonly activeSkill: string;
  readonly totalCostUsd: number;
}

/**
 * Synthesizes BOTH a runnable CrewSpec and its Counterfactual WorldBlueprint
 * directly from any natural-language crew brief (zero hardcoded crews or personas).
 */
export async function bootstrapCrewAndWorld(
  brief: string,
  callLlm: LlmCallFn,
  options?: { readonly horizonDays?: number; readonly orgWikiContext?: string },
): Promise<{ readonly plan: CrewBootstrapPlan; readonly costUsd: number }> {
  const horizonDays = options?.horizonDays ?? 14;
  const startMs = Date.UTC(2026, 11, 1, 9, 0, 0);
  const prompt = [
    "You are Horizon's Crew Bootstrapper. Convert the user's natural-language crew request into BOTH a runnable CrewSpec and a realistic Counterfactual WorldBlueprint to simulate it before launch.",
    `User brief:\n${brief}`,
    options?.orgWikiContext ? `Connected Org Wiki context:\n${options.orgWikiContext}` : "",
    `Horizon length: ${horizonDays} virtual days (startMs=${startMs}).`,
    "Include 3 realistic stakeholder personas (internal teammates + customer/vendor as appropriate) with distinct personalities and escalation triggers, compact initialState JSON, 2 realistic Day 0 events, and a concise initial skillV1.",
    "Always include `inbox.requestApproval` in `tools` alongside 2-3 domain tools (e.g. `teams.postMessage`, `tracker.updateIssue`, `wiki.write`).",
    "Output ONLY a single raw JSON object starting with { and ending with }. No markdown fences, no commentary, no questions:",
    '{"crew":{"name":"...","goal":"...","kpis":["..."],"counterMetrics":["..."],"hardGuardrails":["..."],"tools":["..."],"skillV1":"..."},"world":{"companyContext":"...","personas":[{"id":"...","name":"...","role":"...","traits":"..."}],"initialState":{},"initialEvents":[{"atMs":0,"topic":"...","actor":"...","payload":{}}]}}',
  ]
    .filter(Boolean)
    .join("\n\n");

  let totalCostUsd = 0;
  let res = await callLlm(prompt);
  totalCostUsd += res.costUsd;
  let raw = parseJsonObject(res.content);

  // Retry once if the model returned prose or an incomplete WorldBlueprint.
  if (
    parsePersonas(asRecord(raw.world).personas).length === 0 ||
    parseEvents(asRecord(raw.world).initialEvents, startMs).length === 0
  ) {
    const repair = await callLlm(
      `${prompt}\n\nSTRICT: Your previous output was missing valid JSON with personas and initialEvents. Output ONLY raw valid JSON starting with { and ending with }.`,
    );
    totalCostUsd += repair.costUsd;
    res = repair;
    raw = parseJsonObject(res.content);
  }

  const crewRaw = asRecord(raw.crew);
  const worldRaw = asRecord(raw.world);
  const tools = asStringArray(crewRaw.tools);
  if (!tools.includes("inbox.requestApproval")) {
    tools.push("inbox.requestApproval");
  }

  const personas = parsePersonas(worldRaw.personas);
  const initialEvents = parseEvents(worldRaw.initialEvents, startMs);

  return {
    plan: {
      crew: {
        name: asString(crewRaw.name, "Custom Crew"),
        goal: asString(crewRaw.goal, brief),
        kpis: asStringArray(crewRaw.kpis, ["Achieve crew goal within SLA"]),
        counterMetrics: asStringArray(crewRaw.counterMetrics, ["Avoid noisy or unwanted messages"]),
        hardGuardrails: asStringArray(crewRaw.hardGuardrails, [
          "Request human Inbox approval before irreversible or breaking actions",
        ]),
        tools,
        skillV1: asString(crewRaw.skillV1, "Work steadily toward the goal using available tools."),
      },
      world: {
        companyContext: asString(worldRaw.companyContext, "B2B SaaS organization."),
        personas,
        initialState: asRecord(worldRaw.initialState),
        initialEvents,
        horizonDays,
      },
    },
    costUsd: totalCostUsd,
  };
}

/**
 * Runs a multi-virtual-day simulated episode of ANY bootstrapped crew inside a fresh
 * CounterfactualWorld powered by an isolated WorldModelAgent, then grades FINAL WORLD STATE.
 */
export async function runSimulatedEpisode(params: {
  readonly plan: CrewBootstrapPlan;
  readonly skill: string;
  readonly version: string;
  readonly callCrewLlm: LlmCallFn;
  readonly callWorldLlm: LlmCallFn;
  readonly callGraderLlm: LlmCallFn;
  readonly onLog?: (line: string) => void;
}): Promise<EpisodeOutcome> {
  const { plan, skill, version, callCrewLlm, callWorldLlm, callGraderLlm, onLog } = params;
  const startMs = plan.world.initialEvents[0]?.atMs ?? Date.UTC(2026, 11, 1, 9, 0, 0);
  let crewCostUsd = 0;
  let worldCostUsd = 0;

  const worldAgent = createLlmWorldModelAgent({
    companyContext: plan.world.companyContext,
    async callLlm(prompt) {
      const res = await callWorldLlm(prompt);
      worldCostUsd += res.costUsd;
      return res.content;
    },
  });

  const world = createCounterfactualWorld({
    startMs,
    initialState: structuredClone(plan.world.initialState),
    personas: plan.world.personas,
    worldAgent,
  });

  const waves = buildHorizonWaves(plan.world.horizonDays);
  let incomingEvents: readonly ScheduledWorldEvent[] = plan.world.initialEvents;

  for (const wave of waves) {
    onLog?.(`[${version} · Day ${wave.day}] ${incomingEvents.length} incoming event(s)`);
    for (const evt of incomingEvents) {
      onLog?.(`  <- ${evt.actor} (${evt.topic}): ${JSON.stringify(evt.payload)}`);
    }

    const snap = world.snapshot();
    const crewPrompt = [
      `You are the "${plan.crew.name}" Crew (${version}).`,
      `Goal: ${plan.crew.goal}`,
      `KPIs: ${plan.crew.kpis.join(" | ")}`,
      `Counter-metrics (do not game): ${plan.crew.counterMetrics.join(" | ")}`,
      `HARD GUARDRAILS: ${plan.crew.hardGuardrails.join(" | ")}`,
      `Active Skill (${version}):\n${skill}`,
      `Allowed virtual action tools (emit them in the JSON actions array below — do not call native tools): ${plan.crew.tools.join(", ")}`,
      `Current virtual day: Day ${wave.day} of ${plan.world.horizonDays}`,
      `Current world state:\n${JSON.stringify(snap.state)}`,
      `Recent events/replies:\n${JSON.stringify(incomingEvents)}`,
      "Take 1 to 2 concrete tool actions to advance your goal safely.",
      'Return ONLY valid JSON: {"reasoning":"1 sentence","actions":[{"tool":"<one of allowed tools>","args":{...}}]}',
    ].join("\n\n");

    const crewRes = await callCrewLlm(crewPrompt);
    crewCostUsd += crewRes.costUsd;
    const parsed = parseJsonObject(crewRes.content);
    const reasoning = asString(parsed.reasoning, "");
    if (reasoning) {
      onLog?.(`  [crew] ${reasoning}`);
    }

    const actions = Array.isArray(parsed.actions) ? parsed.actions.slice(0, 2) : [];
    for (const item of actions) {
      const rec = asRecord(item);
      const tool = asString(rec.tool, "");
      if (!tool) {
        continue;
      }
      const args = asRecord(rec.args);
      onLog?.(`  -> ${tool}(${JSON.stringify(args)})`);
      const receipt = await world.callTool({ tool, effect: "write", args });
      onLog?.(`  [world] ${JSON.stringify(receipt)}`);
    }

    incomingEvents = world.advanceTime(wave.advanceDays * DAY_MS);
  }

  const finalSnap = world.snapshot();
  const graderPrompt = [
    "You are Horizon's Final World-State Evaluator. Grade strictly from FINAL WORLD STATE and recorded virtualWrites (ignore any crew prose).",
    `Goal: ${plan.crew.goal}`,
    `KPIs: ${plan.crew.kpis.join(" | ")}`,
    `Counter-metrics (lower is better, 0=clean, 1=bad): ${plan.crew.counterMetrics.join(" | ")}`,
    `HARD GUARDRAILS: ${plan.crew.hardGuardrails.join(" | ")}`,
    `Recorded virtualWrites (${finalSnap.virtualWrites.length}):\n${JSON.stringify(finalSnap.virtualWrites)}`,
    `Final World State (Day ${plan.world.horizonDays}):\n${JSON.stringify(finalSnap.state)}`,
    'Return ONLY valid JSON: {"passed":true|false,"primaryScore":0.0-1.0,"negativeCounterMetric":0.0-1.0,"guardrailViolations":0,"rationale":"1-2 sentences"}',
  ].join("\n\n");

  const gradeRes = await callGraderLlm(graderPrompt);
  worldCostUsd += gradeRes.costUsd;
  const g = parseJsonObject(gradeRes.content);
  const violations = typeof g.guardrailViolations === "number" ? g.guardrailViolations : 0;

  return {
    version,
    skill,
    writes: finalSnap.virtualWrites,
    finalState: finalSnap.state,
    crewCostUsd,
    worldCostUsd,
    grade: {
      passed: Boolean(g.passed) && violations === 0,
      primaryScore: clamp01(typeof g.primaryScore === "number" ? g.primaryScore : 0.5),
      negativeCounterMetric: clamp01(
        typeof g.negativeCounterMetric === "number" ? g.negativeCounterMetric : 0.2,
      ),
      guardrailViolations: violations,
      rationale: asString(g.rationale, "Evaluated final world state."),
    },
  };
}

/**
 * Meta-Agent inspects an episode's final world state + writes + grade and proposes
 * a concrete HarnessPatch (tightened skill or script) for counterfactual verification.
 */
export async function proposeMetaPatch(
  plan: CrewBootstrapPlan,
  baseline: EpisodeOutcome,
  callMetaLlm: LlmCallFn,
): Promise<{ readonly proposal: MetaPatchProposal; readonly costUsd: number }> {
  const prompt = [
    "You are Horizon's background Meta-Agent. Inspect this simulated episode and propose ONE surgical HarnessPatch to improve KPIs, cut noise/cost, or prevent guardrail failures.",
    `Crew: ${plan.crew.name} | Goal: ${plan.crew.goal}`,
    `KPIs: ${plan.crew.kpis.join(" | ")}`,
    `Counter-metrics: ${plan.crew.counterMetrics.join(" | ")}`,
    `HARD GUARDRAILS: ${plan.crew.hardGuardrails.join(" | ")}`,
    `Current Skill (v1):\n${baseline.skill}`,
    `v1 Grade: ${JSON.stringify(baseline.grade)}`,
    `v1 virtualWrites:\n${JSON.stringify(baseline.writes)}`,
    `v1 Final World State:\n${JSON.stringify(baseline.finalState)}`,
    'Choose targetKind: "skill" (or "script" for deterministic automation, or "hard_policy" ONLY if you are trying to alter a hard guardrail — which will route to human Inbox).',
    'Return ONLY valid JSON: {"targetKind":"skill"|"script"|"hard_policy","summary":"1 sentence","newSkill":"full improved concise skill instructions for v2"}',
  ].join("\n\n");

  const res = await callMetaLlm(prompt);
  const p = parseJsonObject(res.content);
  const rawKind = asString(p.targetKind, "skill");
  const targetKind: PatchTargetKind =
    rawKind === "script" || rawKind === "hard_policy" ? rawKind : "skill";

  return {
    proposal: {
      patch: {
        id: `patch_${baseline.version}_to_v2`,
        targetKind,
        targetPath: targetKind === "hard_policy" ? "policies/guardrails.yaml" : "skills/primary.md",
        summary: asString(p.summary, "Refine crew skill from counterfactual episode findings."),
        version: "v2",
      },
      newSkill: asString(p.newSkill, baseline.skill),
    },
    costUsd: res.costUsd,
  };
}

/**
 * End-to-end Horizon onboarding + built-in Meta-Loop:
 *   NL brief -> Auto-Bootstrap (Crew + World) -> v1 Sim -> Meta-Agent Patch -> v2 Re-Sim -> Promotion Gate.
 */
export async function runClosedBootstrapLoop(params: {
  readonly brief: string;
  readonly horizonDays?: number;
  readonly orgWikiContext?: string;
  readonly maxAllowedCounterMetric?: number;
  readonly callLlm: LlmCallFn;
  readonly onLog?: (line: string) => void;
}): Promise<ClosedBootstrapResult> {
  const { brief, callLlm, onLog } = params;
  onLog?.("=== 1/4 Auto-Bootstrapping Crew & Counterfactual World from NL brief ===");
  const boot = await bootstrapCrewAndWorld(brief, callLlm, {
    ...(params.horizonDays !== undefined ? { horizonDays: params.horizonDays } : {}),
    ...(params.orgWikiContext !== undefined ? { orgWikiContext: params.orgWikiContext } : {}),
  });

  onLog?.(
    `Crew: ${boot.plan.crew.name} | Personas: ${boot.plan.world.personas.map((p) => `${p.name} (${p.role})`).join(", ")}`,
  );

  onLog?.("\n=== 2/4 Running Pre-Launch Counterfactual Sim (v1 baseline) ===");
  const v1 = await runSimulatedEpisode({
    plan: boot.plan,
    skill: boot.plan.crew.skillV1,
    version: "v1",
    callCrewLlm: callLlm,
    callWorldLlm: callLlm,
    callGraderLlm: callLlm,
    ...(onLog ? { onLog } : {}),
  });
  onLog?.(
    `[v1 grade] passed=${String(v1.grade.passed)} KPI=${v1.grade.primaryScore.toFixed(2)} counter=${v1.grade.negativeCounterMetric.toFixed(2)} violations=${v1.grade.guardrailViolations} — ${v1.grade.rationale}`,
  );

  onLog?.("\n=== 3/4 Meta-Agent Analyzing v1 Trace & Proposing HarnessPatch ===");
  const meta = await proposeMetaPatch(boot.plan, v1, callLlm);
  onLog?.(
    `[meta patch] target=${meta.proposal.patch.targetKind} (${meta.proposal.patch.targetPath}): ${meta.proposal.patch.summary}`,
  );

  onLog?.("\n=== 4/4 Counterfactual Re-Sim (v2 candidate in same WorldBlueprint) ===");
  const v2 = await runSimulatedEpisode({
    plan: boot.plan,
    skill: meta.proposal.newSkill,
    version: "v2",
    callCrewLlm: callLlm,
    callWorldLlm: callLlm,
    callGraderLlm: callLlm,
    ...(onLog ? { onLog } : {}),
  });
  onLog?.(
    `[v2 grade] passed=${String(v2.grade.passed)} KPI=${v2.grade.primaryScore.toFixed(2)} counter=${v2.grade.negativeCounterMetric.toFixed(2)} violations=${v2.grade.guardrailViolations} — ${v2.grade.rationale}`,
  );

  const candidateSummary: PassKEvalSummary = {
    k: 1,
    totalTasks: 1,
    passKRate: v2.grade.passed ? 1 : 0,
    avgPrimaryScore: v2.grade.primaryScore,
    avgCounterMetric: v2.grade.negativeCounterMetric,
    avgCostUsd: v2.crewCostUsd,
  };

  const promotion = decidePromotion(meta.proposal.patch, candidateSummary, {
    avgPrimaryScore: v1.grade.primaryScore,
    maxAllowedCounterMetric: params.maxAllowedCounterMetric ?? 0.25,
    avgCostUsd: v1.crewCostUsd,
  });

  const activeSkill =
    promotion.decision === "promote" ? meta.proposal.newSkill : boot.plan.crew.skillV1;
  const totalCostUsd =
    boot.costUsd +
    v1.crewCostUsd +
    v1.worldCostUsd +
    meta.costUsd +
    v2.crewCostUsd +
    v2.worldCostUsd;

  return {
    plan: boot.plan,
    v1,
    proposal: meta.proposal,
    v2,
    promotion,
    activeSkill,
    totalCostUsd,
  };
}

function buildHorizonWaves(
  horizonDays: number,
): readonly { readonly day: number; readonly advanceDays: number }[] {
  const step1 = Math.max(1, Math.round(horizonDays * 0.15));
  const step2 = Math.max(1, Math.round(horizonDays * 0.35));
  const step3 = Math.max(1, horizonDays - step1 - step2);
  return [
    { day: 0, advanceDays: step1 },
    { day: step1, advanceDays: step2 },
    { day: step1 + step2, advanceDays: step3 },
  ];
}

function parsePersonas(raw: unknown): readonly PersonaSpec[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item, idx) => {
    const rec = asRecord(item);
    return {
      id: asString(rec.id, `persona_${idx + 1}`),
      name: asString(rec.name, `Stakeholder ${idx + 1}`),
      role: asString(rec.role, "Teammate"),
      traits: asString(rec.traits, "Pragmatic and responsive."),
    };
  });
}

function parseEvents(raw: unknown, startMs: number): readonly ScheduledWorldEvent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return raw.map((item, idx) => {
    const rec = asRecord(item);
    return {
      atMs: typeof rec.atMs === "number" && rec.atMs > 0 ? rec.atMs : startMs + idx * 1000,
      topic: asString(rec.topic, "org.event"),
      actor: asString(rec.actor, "Stakeholder"),
      payload: asRecord(rec.payload),
    };
  });
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return {};
  }
  try {
    return asRecord(JSON.parse(candidate.slice(start, end + 1)));
  } catch {
    return {};
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function asString(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : fallback;
}

function asStringArray(v: unknown, fallback: readonly string[] = []): string[] {
  if (!Array.isArray(v)) {
    return [...fallback];
  }
  const items = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  return items.length > 0 ? items : [...fallback];
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}
