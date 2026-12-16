import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Crew } from "@horizon/core";
import { type InstructionContradiction, detectInstructionContradictions } from "./crew-policy.js";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";

export const DEFAULT_COMPACTION_TRIGGER_CHARS = 16_000;

export interface CompactContextInput {
  readonly crew: Crew;
  readonly crewDir: string;
  readonly learnedRules?: readonly string[];
  readonly contradictions?: readonly InstructionContradiction[];
  readonly orgModel?: OrgModelConfig;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly allowLiveCli?: boolean;
  readonly nowMs?: number;
  readonly triggerChars?: number;
}

export interface CompactContextResult {
  readonly compactedFiles: readonly string[];
  readonly archivedPaths: readonly string[];
  readonly usedModel: boolean;
}

function isoFileStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[:.]/g, "-");
}

function splitRecentTail(
  raw: string,
  tailTargetChars = 6_000,
): {
  readonly older: string;
  readonly recent: string;
} {
  if (raw.length <= tailTargetChars) {
    return { older: "", recent: raw.trim() };
  }
  const splitStart = Math.max(0, raw.length - tailTargetChars);
  // Prefer splitting on a markdown heading boundary near the target offset.
  const headingIdx = raw.indexOf("\n## ", splitStart);
  if (headingIdx >= 0 && headingIdx < raw.length - 400) {
    return {
      older: raw.slice(0, headingIdx).trim(),
      recent: raw.slice(headingIdx).trim(),
    };
  }
  const paraIdx = raw.indexOf("\n\n", splitStart);
  if (paraIdx >= 0 && paraIdx < raw.length - 400) {
    return {
      older: raw.slice(0, paraIdx).trim(),
      recent: raw.slice(paraIdx).trim(),
    };
  }
  return {
    older: raw.slice(0, splitStart).trim(),
    recent: raw.slice(splitStart).trim(),
  };
}

function buildDeterministicCompaction(params: {
  readonly fileName: string;
  readonly rawContent: string;
  readonly activeSteering: readonly string[];
  readonly fileContradictions: readonly InstructionContradiction[];
  readonly archiveRelPath: string;
}): string {
  const { older, recent } = splitRecentTail(params.rawContent, 6_000);
  const settledLines: string[] = [
    `<!-- Auto-compacted ${params.fileName}; full pre-compaction snapshot archived at ${params.archiveRelPath} -->`,
  ];

  if (params.activeSteering.length > 0 || params.fileContradictions.length > 0) {
    settledLines.push("### Reconciled Authoritative Steering");
    for (const s of params.activeSteering.slice(0, 8)) {
      settledLines.push(`- Active directive: ${s}`);
    }
    for (const c of params.fileContradictions) {
      settledLines.push(`- Superseded stale rule (${c.topic}): ${c.resolution}`);
    }
  }

  const olderLines = older.split(/\r?\n/);
  const completedItems: string[] = [];
  const headingSummaries: string[] = [];
  const openItems: string[] = [];
  for (const rawLine of olderLines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("- [x] ") || line.startsWith("* [x] ")) {
      completedItems.push(`- [x] ${line.slice(6).slice(0, 180)}`);
    } else if (line.startsWith("- [ ] ") || line.startsWith("* [ ] ")) {
      openItems.push(`- [ ] ${line.slice(6).slice(0, 180)}`);
    } else if (/^#{1,3}\s+/.test(line)) {
      headingSummaries.push(`- ${line.replace(/^#{1,3}\s+/, "").slice(0, 140)}`);
    }
  }

  if (completedItems.length > 0) {
    settledLines.push("### Completed Outcomes", ...completedItems.slice(-20));
  }
  if (headingSummaries.length > 0) {
    settledLines.push("### Archived Topics", ...headingSummaries.slice(-16));
  }
  if (settledLines.length === 1 && older.length > 0) {
    const excerptLines = olderLines
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("<!--"))
      .slice(0, 14)
      .map((l) => `- ${l.slice(0, 180)}`);
    settledLines.push(...excerptLines);
  }

  // Filter out verbatim lines in `recent` that directly match a contradicted stale excerpt
  // so stale thresholds are reconciled cleanly instead of re-triggering contradictions.
  const staleSet = new Set(params.fileContradictions.map((c) => c.staleExcerpt.trim()));
  const reconciledRecent = recent
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed && staleSet.has(trimmed)) {
        const hit = params.fileContradictions.find((c) => c.staleExcerpt.trim() === trimmed);
        return hit
          ? `- [Reconciled — superseded by active steering]: ${hit.steeringDirective}`
          : line;
      }
      return line;
    })
    .join("\n")
    .trim();

  const recentParts = [
    ...(openItems.length > 0
      ? ["### Carried-Forward Open Next Steps", ...openItems.slice(-12), ""]
      : []),
    reconciledRecent,
  ]
    .filter(Boolean)
    .join("\n");

  return [
    "## Settled State & Reconciled Decisions",
    "",
    settledLines.join("\n"),
    "",
    "## Recent Findings & Active Next Steps",
    "",
    recentParts,
    "",
  ].join("\n");
}

async function compactFileWithFastModel(params: {
  readonly fileName: string;
  readonly rawContent: string;
  readonly activeSteering: readonly string[];
  readonly fileContradictions: readonly InstructionContradiction[];
  readonly archiveRelPath: string;
  readonly crew: Crew;
  readonly orgModel: OrgModelConfig;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
}): Promise<string | null> {
  const { older, recent } = splitRecentTail(params.rawContent, 6_000);
  const fastModel = resolveFleetModels(params.orgModel, params.crew.modelTier ?? "balanced").fast;
  const compactModelCfg: OrgModelConfig = { ...params.orgModel, reasoningEffort: "low" };

  try {
    const res = await invokeOrgModel(
      compactModelCfg,
      {
        model: fastModel,
        estimatedMaxCostUsd: 0.02,
        messages: [
          {
            role: "system",
            content: [
              `You compact a Horizon crew's ${params.fileName} between runs so context stays high-signal and contradiction-free.`,
              "Output clean Markdown with strictly TWO top-level sections:",
              "1. `## Settled State & Reconciled Decisions` — high-density summary reconciling any stale thresholds/rules in favor of active human steering, collapsing closed work into 1-line outcomes, and retaining key file paths/invariants.",
              "2. `## Recent Findings & Active Next Steps` — preserve recent active findings and unchecked `- [ ]` next steps cleanly (updating any line that contradicted active human steering).",
              "Never invent facts or omit active human steering directives.",
            ].join("\n"),
          },
          {
            role: "user",
            content: [
              `Crew: ${params.crew.name}`,
              `Archive backup saved at: ${params.archiveRelPath}`,
              ...(params.activeSteering.length > 0
                ? [
                    "Active human steering (HIGHEST PRIORITY):",
                    ...params.activeSteering.map((s) => `- ${s}`),
                  ]
                : []),
              ...(params.fileContradictions.length > 0
                ? [
                    "Contradictions to reconcile:",
                    ...params.fileContradictions.map(
                      (c) => `- ${c.resolution} (stale: "${c.staleExcerpt}")`,
                    ),
                  ]
                : []),
              "",
              "Older content to compress:",
              older.slice(0, 18_000),
              "",
              "Recent tail to preserve cleanly:",
              recent.slice(0, 8_000),
            ].join("\n"),
          },
        ],
      },
      {
        ...(params.apiKey ? { apiKey: params.apiKey } : {}),
        fetchImpl: params.fetchImpl,
        allowLiveCli: params.allowLiveCli,
        modelOverride: fastModel,
      },
    );
    const trimmed = res.content.trim();
    if (
      trimmed.includes("## Settled State & Reconciled Decisions") &&
      trimmed.includes("## Recent Findings & Active Next Steps") &&
      trimmed.length <= Math.max(params.rawContent.length, 14_000)
    ) {
      return `${trimmed}\n`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Post-cycle automatic context compactor (runs safely outside the hot LLM turn loop):
 * - Triggers when `PLAN.md` or `MEMORY.md` exceeds `triggerChars` (default 16,000) OR when
 *   stale lines conflict with active human steering nudges.
 * - Archives the raw pre-compaction file to `crews/<slug>/archive/<file>-<timestamp>.md`.
 * - Rewrites into `## Settled State & Reconciled Decisions` + `## Recent Findings & Active Next Steps`.
 */
export async function maybeCompactCrewContext(
  input: CompactContextInput,
): Promise<CompactContextResult> {
  const triggerChars = input.triggerChars ?? DEFAULT_COMPACTION_TRIGGER_CHARS;
  const nowMs = input.nowMs ?? Date.now();
  const planFile = join(input.crewDir, "PLAN.md");
  const memoryFile = join(input.crewDir, "MEMORY.md");
  const currentPlan = existsSync(planFile) ? readFileSync(planFile, "utf8") : "";
  const currentMemory = existsSync(memoryFile) ? readFileSync(memoryFile, "utf8") : "";

  const contradictions =
    input.contradictions ??
    detectInstructionContradictions({
      crew: input.crew,
      ...(input.learnedRules ? { learnedRules: input.learnedRules } : {}),
      currentPlan,
      currentMemory,
    });

  const activeSteering = [...(input.crew.nudges ?? []), ...(input.learnedRules ?? [])]
    .map((s) => s.trim())
    .filter(Boolean);

  const canUseLiveModel = Boolean(
    input.orgModel &&
      (input.allowLiveCli || (input.orgModel.mode === "api_key" && Boolean(input.apiKey))),
  );

  const targets: readonly {
    readonly fileName: "PLAN.md" | "MEMORY.md";
    readonly baseName: "PLAN" | "MEMORY";
    readonly fullPath: string;
    readonly content: string;
  }[] = [
    { fileName: "PLAN.md", baseName: "PLAN", fullPath: planFile, content: currentPlan },
    { fileName: "MEMORY.md", baseName: "MEMORY", fullPath: memoryFile, content: currentMemory },
  ];

  const compactedFiles: string[] = [];
  const archivedPaths: string[] = [];
  let usedModel = false;

  for (const target of targets) {
    if (!target.content.trim()) {
      continue;
    }
    const fileContradictions = contradictions.filter((c) => c.source === target.fileName);
    const shouldCompact = target.content.length > triggerChars || fileContradictions.length > 0;
    if (!shouldCompact) {
      continue;
    }

    const archiveDir = join(input.crewDir, "archive");
    mkdirSync(archiveDir, { recursive: true });
    const archiveRelPath = `archive/${target.baseName}-${isoFileStamp(nowMs)}.md`;
    writeFileSync(join(input.crewDir, archiveRelPath), target.content, "utf8");
    archivedPaths.push(archiveRelPath);

    let rewritten: string | null = null;
    if (canUseLiveModel && input.orgModel) {
      rewritten = await compactFileWithFastModel({
        fileName: target.fileName,
        rawContent: target.content,
        activeSteering,
        fileContradictions,
        archiveRelPath,
        crew: input.crew,
        orgModel: input.orgModel,
        ...(input.apiKey ? { apiKey: input.apiKey } : {}),
        fetchImpl: input.fetchImpl ?? fetch,
        allowLiveCli: Boolean(input.allowLiveCli),
      });
      if (rewritten) {
        usedModel = true;
      }
    }

    if (!rewritten) {
      rewritten = buildDeterministicCompaction({
        fileName: target.fileName,
        rawContent: target.content,
        activeSteering,
        fileContradictions,
        archiveRelPath,
      });
    }

    writeFileSync(target.fullPath, rewritten, "utf8");
    compactedFiles.push(target.fileName);
  }

  return { compactedFiles, archivedPaths, usedModel };
}
