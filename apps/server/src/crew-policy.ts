import { createHash } from "node:crypto";
import type { Crew } from "@horizon/core";
import { type BacklogItem, formatBacklogDigest } from "./crew-backlog.js";
import { type RepoSkillDescriptor, boundHeadTail } from "./runner-helpers.js";

/**
 * Computes a stable short fingerprint over active human steering directives so post-cycle
 * semantic compaction triggers whenever steering changes — with zero keyword or regex heuristics.
 */
export function computeSteeringFingerprint(directives: readonly string[]): string {
  const normalized = directives
    .map((d) => d.trim())
    .filter(Boolean)
    .join("\n");
  if (!normalized) {
    return "";
  }
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

export interface AuthoritativeBriefInput {
  readonly crew: Crew;
  readonly goalHeadline: string;
  readonly autonomyMode: string;
  readonly nudges?: readonly string[];
  readonly learnedRules?: readonly string[];
  readonly backlogItems?: readonly BacklogItem[];
  readonly backlogDigest?: string;
  readonly repoSkills?: readonly RepoSkillDescriptor[];
  readonly currentPlan?: string;
  readonly currentMemory?: string;
  /** Live Control Plane daily budget state — sole source of truth for spend limits. */
  readonly liveBudget?: {
    readonly dailyCapUsd: number;
    readonly spentTodayUsd: number;
    readonly remainingUsd: number;
  };
  /** Max chars for PLAN.md / MEMORY.md sections (default 24_000 for Lead, 8_000 for workers). */
  readonly maxContextChars?: number;
}

/**
 * Produces ONE canonical, deterministic Authoritative Operating Brief injected identically
 * into the Lead Orchestrator AND every delegated worker (`manager`, `read_only`, `coder`, `verify`)
 * with explicit precedence ordering so active human steering always overrides stale files.
 */
export function buildAuthoritativeCrewBrief(input: AuthoritativeBriefInput): string {
  const activeGuardrails = (input.crew.guardrails ?? []).map((g) => g.trim()).filter(Boolean);
  const activeNudges = (input.nudges ?? input.crew.nudges ?? [])
    .map((n) => n.trim())
    .filter(Boolean);
  const learnedRules = (input.learnedRules ?? []).map((r) => r.trim()).filter(Boolean);
  const kpiLines = input.crew.responsibilities
    .flatMap((r) => r.metrics)
    .map((m) => `- ${m.label}: current=${m.current} | target=${m.target}`);
  const backlogSummary =
    input.backlogDigest ??
    (input.backlogItems ? formatBacklogDigest(input.backlogItems, 3_600) : "");
  const repoSkills = input.repoSkills ?? [];
  const maxCtx = input.maxContextChars ?? 24_000;
  const planText = input.currentPlan ? boundHeadTail(input.currentPlan, maxCtx, "PLAN.md") : "";
  const memoryText = input.currentMemory
    ? boundHeadTail(input.currentMemory, maxCtx, "MEMORY.md")
    : "";

  const budgetLine = (() => {
    const cap = input.liveBudget?.dailyCapUsd ?? input.crew.dailyBudgetUsd ?? 25;
    const spent = input.liveBudget?.spentTodayUsd ?? input.crew.spentTodayUsd ?? 0;
    if (cap <= 0) {
      return `Live Control Plane budget: Unlimited ($${spent.toFixed(2)} spent today) — sole source of truth for spend limits; ignore any stale budget-cap or pause notes in PLAN.md/MEMORY.md and never self-pause for budget.`;
    }
    const rem = input.liveBudget?.remainingUsd ?? Math.max(0, cap - spent);
    return `Live Control Plane budget: $${cap.toFixed(2)}/day ($${spent.toFixed(2)} spent today · $${rem.toFixed(2)} remaining) — sole source of truth for spend limits; supersedes any older budget-cap or pause notes in PLAN.md, MEMORY.md, or guardrails. Never self-pause for budget (the Control Plane enforces caps automatically).`;
  })();

  const sections: string[] = [
    `# Authoritative Operating Brief — ${input.crew.name} (${input.crew.harnessVersion})`,
    "",
    "### 1. Hard Safety Guardrails & Live Control Plane Budget (Non-Negotiable)",
    `Autonomy mode: ${input.autonomyMode}`,
    budgetLine,
    ...(activeGuardrails.length > 0
      ? activeGuardrails.map((g, idx) => `${idx + 1}. ${g}`)
      : ["- Standard Horizon safety policy applies."]),
    "",
    "### 2. Active Human Steering & Learned Inbox Rulings (HIGHEST PRIORITY OPERATIONAL OVERRIDE)",
    "These supersede any conflicting older statements, thresholds, metrics, or constraints in `PLAN.md`, `MEMORY.md`, KPI descriptions, or `agents/*.md`. Reconcile stale files rather than obeying outdated rules.",
    ...(activeNudges.length > 0
      ? ["Active human steering nudges:", ...activeNudges.map((n, idx) => `${idx + 1}. ${n}`)]
      : ["Active human steering nudges: None"]),
    ...(learnedRules.length > 0
      ? [
          "Learned rules & human Inbox rulings:",
          ...learnedRules.map((r, idx) => `${idx + 1}. ${r}`),
        ]
      : []),
    "",
    "### 3. Current Goal & KPI Targets",
    `Goal: ${input.goalHeadline}`,
    ...(kpiLines.length > 0 ? ["Tracked KPIs:", ...kpiLines] : []),
  ];

  sections.push(
    "",
    "### 4. Durable Work Queue (Authoritative State — BACKLOG.json)",
    "The Durable Work Queue is the authoritative record of work items, tried approaches, verification receipts, and delivery receipts across sessions. `PLAN.md` and `MEMORY.md` below are secondary readable summaries.",
    backlogSummary ||
      "No work items recorded yet (queue is empty — no need to call `work.list` on Turn 1).",
  );

  const section5Parts: string[] = [];
  if (repoSkills.length > 0) {
    section5Parts.push(
      "Auto-discovered repo skills (read relevant SKILL.md via sandbox.fs/workspace.readFile before investigating):",
      ...repoSkills.map((s) => `- ${s.name} (${s.path}): ${s.description}`),
    );
  }
  if (planText) {
    section5Parts.push(`Current PLAN.md:\n${planText}`);
  }
  if (memoryText) {
    section5Parts.push(`Current MEMORY.md (persistent workspace scratchpad):\n${memoryText}`);
  }
  if (section5Parts.length > 0) {
    sections.push("", "### 5. Discovered Repo Skills & Workspace Memory", ...section5Parts);
  }

  return sections.join("\n");
}
