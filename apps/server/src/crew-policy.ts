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

  const cap = input.liveBudget?.dailyCapUsd ?? input.crew.dailyBudgetUsd ?? 25;
  const spent = input.liveBudget?.spentTodayUsd ?? input.crew.spentTodayUsd ?? 0;
  const remaining = input.liveBudget?.remainingUsd ?? Math.max(0, cap - spent);
  const budget =
    cap > 0
      ? `$${cap.toFixed(2)}/day ($${spent.toFixed(2)} spent today · $${remaining.toFixed(2)} remaining)`
      : "Unlimited";
  const sections = [
    `${input.crew.name} · ${input.autonomyMode} · Goal: ${input.goalHeadline}`,
    `Live Control Plane budget: ${budget}. Never self-pause for budget.`,
    ...activeGuardrails,
    ...(activeNudges.length || learnedRules.length
      ? [
          "Human steering and rulings (HIGHEST PRIORITY OPERATIONAL OVERRIDE over older notes)",
          ...activeNudges,
          ...learnedRules,
        ]
      : []),
    ...kpiLines,
    ...(backlogSummary ? ["Current work (BACKLOG.json)", backlogSummary] : []),
  ];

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
    sections.push(...section5Parts);
  }

  return sections.join("\n");
}
