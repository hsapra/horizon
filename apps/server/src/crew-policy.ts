import type { AgentHarnessSpec, Crew } from "@horizon/core";
import { type BacklogItem, formatBacklogDigest } from "./crew-backlog.js";
import { type RepoSkillDescriptor, boundHeadTail } from "./runner-helpers.js";

export interface InstructionContradiction {
  readonly source: string;
  readonly topic: string;
  readonly steeringDirective: string;
  readonly staleExcerpt: string;
  readonly resolution: string;
}

interface ExtractedMetricDirective {
  readonly category: string;
  readonly rawMatch: string;
  readonly value: number;
  readonly unit: string;
  readonly contextTokens: readonly string[];
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "only",
  "must",
  "should",
  "when",
  "than",
  "over",
  "under",
  "more",
  "less",
  "each",
  "every",
  "about",
  "target",
  "threshold",
  "limit",
  "focus",
  "keep",
  "update",
  "change",
  "instead",
]);

function significantTokens(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t) && !/^\d+$/.test(t));
}

function extractNumericDirectives(text: string): readonly ExtractedMetricDirective[] {
  const out: ExtractedMetricDirective[] = [];
  const patterns: readonly {
    readonly category: string;
    readonly unit: string;
    readonly re: RegExp;
  }[] = [
    {
      category: "hours-per-week",
      unit: "hours/week",
      re: /(\d+(?:\.\d+)?)\s*(?:\+)?\s*(?:hours?|hrs?|h)\s*(?:\/|per\s+)(?:week|wk)/gi,
    },
    {
      category: "hours-per-day",
      unit: "hours/day",
      re: /(\d+(?:\.\d+)?)\s*(?:\+)?\s*(?:hours?|hrs?|h)\s*(?:\/|per\s+)day/gi,
    },
    {
      category: "usd-amount",
      unit: "usd",
      re: /\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g,
    },
    {
      category: "percentage",
      unit: "%",
      re: /(\d+(?:\.\d+)?)\s*%/g,
    },
    {
      category: "days-window",
      unit: "days",
      re: /(\d+(?:\.\d+)?)\s*(?:days?|d)\b/gi,
    },
    {
      category: "cadence-per-week",
      unit: "per-week",
      re: /(\d+(?:\.\d+)?)\s*(?:x|times?)\s*(?:\/|per\s+)(?:week|wk)/gi,
    },
  ];

  for (const spec of patterns) {
    const re = new RegExp(spec.re.source, spec.re.flags);
    for (const match of text.matchAll(re)) {
      const numRaw = (match[1] ?? "").replace(/,/g, "");
      const value = Number(numRaw);
      if (!Number.isFinite(value)) {
        continue;
      }
      const idx = match.index ?? 0;
      const windowText = text.slice(Math.max(0, idx - 60), Math.min(text.length, idx + 80));
      out.push({
        category: spec.category,
        rawMatch: match[0].trim(),
        value,
        unit: spec.unit,
        contextTokens: significantTokens(windowText),
      });
    }
  }
  return out;
}

function directivesShareTopic(a: ExtractedMetricDirective, b: ExtractedMetricDirective): boolean {
  if (a.category !== b.category) {
    return false;
  }
  if (a.category === "hours-per-week" || a.category === "hours-per-day") {
    return true;
  }
  const setB = new Set(b.contextTokens);
  const overlap = a.contextTokens.filter((t) => setB.has(t));
  return overlap.length >= 1;
}

/**
 * Deterministically detects conflicts between active human steering directives (live nudges
 * & learned Inbox rulings) and older thresholds/targets stored in PLAN.md, MEMORY.md,
 * KPI target descriptions, or `agents/*.md` specs.
 */
export function detectInstructionContradictions(input: {
  readonly crew: Crew;
  readonly nudges?: readonly string[];
  readonly learnedRules?: readonly string[];
  readonly currentPlan?: string;
  readonly currentMemory?: string;
  readonly agentSpecs?: readonly AgentHarnessSpec[];
}): readonly InstructionContradiction[] {
  const steeringEntries = [
    ...(input.nudges ?? input.crew.nudges ?? []),
    ...(input.learnedRules ?? []),
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  if (steeringEntries.length === 0) {
    return [];
  }

  const steeringDirectives = steeringEntries.flatMap((text) =>
    extractNumericDirectives(text).map((dir) => ({ text, dir })),
  );
  if (steeringDirectives.length === 0) {
    return [];
  }

  const sources: { readonly source: string; readonly lines: readonly string[] }[] = [];
  if (input.currentPlan?.trim()) {
    sources.push({ source: "PLAN.md", lines: input.currentPlan.split(/\r?\n/) });
  }
  if (input.currentMemory?.trim()) {
    sources.push({ source: "MEMORY.md", lines: input.currentMemory.split(/\r?\n/) });
  }
  const kpiLines = input.crew.responsibilities.flatMap((r) =>
    r.metrics.map((m) => `${m.label}: target ${m.target}`),
  );
  if (kpiLines.length > 0) {
    sources.push({ source: "KPI Targets", lines: kpiLines });
  }
  for (const spec of input.agentSpecs ?? []) {
    if (spec.status === "active" && spec.prompt.trim()) {
      sources.push({ source: spec.path, lines: spec.prompt.split(/\r?\n/) });
    }
  }

  const contradictions: InstructionContradiction[] = [];
  const seen = new Set<string>();

  for (const src of sources) {
    for (const rawLine of src.lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("<!--")) {
        continue;
      }
      const lineDirectives = extractNumericDirectives(line);
      if (lineDirectives.length === 0) {
        continue;
      }
      for (const { text: steeringText, dir: sDir } of steeringDirectives) {
        for (const lDir of lineDirectives) {
          if (!directivesShareTopic(sDir, lDir)) {
            continue;
          }
          if (Math.abs(sDir.value - lDir.value) < 1e-6) {
            continue;
          }
          // Skip lines that already cite the new steering value alongside an old value as a reconciled note.
          if (line.toLowerCase().includes("superseded") || line.includes(sDir.rawMatch)) {
            continue;
          }
          const dedupeKey = `${src.source}::${sDir.category}::${lDir.value}->${sDir.value}`;
          if (seen.has(dedupeKey)) {
            continue;
          }
          seen.add(dedupeKey);
          contradictions.push({
            source: src.source,
            topic: sDir.category,
            steeringDirective: steeringText.slice(0, 260),
            staleExcerpt: line.slice(0, 240),
            resolution: `Active human steering (${sDir.rawMatch}) supersedes older ${src.source} value (${lDir.rawMatch}); obey human steering and reconcile ${src.source}.`,
          });
          if (contradictions.length >= 12) {
            return contradictions;
          }
        }
      }
    }
  }

  return contradictions;
}

export interface AuthoritativeBriefInput {
  readonly crew: Crew;
  readonly goalHeadline: string;
  readonly autonomyMode: string;
  readonly nudges?: readonly string[];
  readonly learnedRules?: readonly string[];
  readonly contradictions?: readonly InstructionContradiction[];
  readonly backlogItems?: readonly BacklogItem[];
  readonly backlogDigest?: string;
  readonly repoSkills?: readonly RepoSkillDescriptor[];
  readonly currentPlan?: string;
  readonly currentMemory?: string;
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
  const contradictions = input.contradictions ?? [];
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

  const sections: string[] = [
    `# Authoritative Operating Brief — ${input.crew.name} (${input.crew.harnessVersion})`,
    "",
    "### 1. Hard Safety Guardrails (Non-Negotiable)",
    `Autonomy mode: ${input.autonomyMode}`,
    ...(activeGuardrails.length > 0
      ? activeGuardrails.map((g, idx) => `${idx + 1}. ${g}`)
      : ["- Standard Horizon safety policy applies."]),
    "",
    "### 2. Active Human Steering & Learned Inbox Rulings (HIGHEST PRIORITY OPERATIONAL OVERRIDE)",
    "These supersede any conflicting older thresholds, metrics, or constraints in `PLAN.md`, `MEMORY.md`, KPI descriptions, or `agents/*.md`. Reconcile stale files rather than obeying outdated thresholds.",
    ...(activeNudges.length > 0
      ? ["Active human steering nudges:", ...activeNudges.map((n, idx) => `${idx + 1}. ${n}`)]
      : ["Active human steering nudges: None"]),
    ...(learnedRules.length > 0
      ? [
          "Learned rules & human Inbox rulings:",
          ...learnedRules.map((r, idx) => `${idx + 1}. ${r}`),
        ]
      : []),
    ...(contradictions.length > 0
      ? [
          "Detected stale-file contradictions (OBEY HUMAN STEERING ABOVE, NOT THE STALE LINE):",
          ...contradictions.map(
            (c) => `- [${c.source}] ${c.resolution} (stale: "${c.staleExcerpt}")`,
          ),
        ]
      : []),
    "",
    "### 3. Current Goal & KPI Targets",
    `Goal: ${input.goalHeadline}`,
    ...(kpiLines.length > 0 ? ["Tracked KPIs:", ...kpiLines] : []),
  ];

  if (backlogSummary) {
    sections.push("", "### 4. Structured Backlog Snapshot (BACKLOG.json)", backlogSummary);
  }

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
