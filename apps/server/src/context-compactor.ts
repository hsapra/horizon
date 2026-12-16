import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Crew } from "@horizon/core";
import { computeSteeringFingerprint } from "./crew-policy.js";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";

export const DEFAULT_COMPACTION_TRIGGER_CHARS = 16_000;

export interface CompactContextInput {
  readonly crew: Crew;
  readonly crewDir: string;
  readonly learnedRules?: readonly string[];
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

function steeringMarker(fingerprint: string): string {
  return fingerprint ? `<!-- steering-fingerprint: ${fingerprint} -->` : "";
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
  readonly steeringHash: string;
  readonly archiveRelPath: string;
}): string {
  const { older, recent } = splitRecentTail(params.rawContent, 6_000);
  const settledLines: string[] = [
    `<!-- Auto-compacted ${params.fileName}; full pre-compaction snapshot archived at ${params.archiveRelPath} -->`,
    ...(params.steeringHash ? [steeringMarker(params.steeringHash)] : []),
  ];

  if (params.activeSteering.length > 0) {
    settledLines.push(
      "### Reconciled Authoritative Steering (Supersedes Conflicting Earlier Notes)",
      ...params.activeSteering.slice(0, 10).map((s) => `- ${s}`),
    );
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
  if (settledLines.length <= 2 && older.length > 0) {
    const excerptLines = olderLines
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("<!--"))
      .slice(0, 14)
      .map((l) => `- ${l.slice(0, 180)}`);
    settledLines.push(...excerptLines);
  }

  const recentParts = [
    ...(openItems.length > 0
      ? ["### Carried-Forward Open Next Steps", ...openItems.slice(-12), ""]
      : []),
    recent,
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
  readonly steeringHash: string;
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
              `You compact and semantically reconcile a Horizon crew's ${params.fileName} between runs so context stays high-signal and contradiction-free.`,
              "Output clean Markdown with strictly TWO top-level sections:",
              "1. `## Settled State & Reconciled Decisions` — high-density summary reconciling ANY stale rules, qualitative priorities, or thresholds that conflict with active human steering, collapsing closed work into 1-line outcomes, and retaining key file paths/invariants.",
              "2. `## Recent Findings & Active Next Steps` — preserve recent active findings and unchecked `- [ ]` next steps cleanly, rewriting any line that conflicts with active human steering.",
              "Never invent facts or drop active human steering directives.",
            ].join("\n"),
          },
          {
            role: "user",
            content: [
              `Crew: ${params.crew.name}`,
              `Archive backup saved at: ${params.archiveRelPath}`,
              ...(params.activeSteering.length > 0
                ? [
                    "Active human steering (HIGHEST PRIORITY — reconcile any conflicting statements below):",
                    ...params.activeSteering.map((s) => `- ${s}`),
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
      const marker = params.steeringHash ? `${steeringMarker(params.steeringHash)}\n` : "";
      return `${marker}${trimmed}\n`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Post-cycle automatic context compactor (runs safely outside the hot LLM turn loop):
 * - Triggers when `PLAN.md` or `MEMORY.md` exceeds `triggerChars` (default 16,000) OR when
 *   active human steering changed since the last reconciliation pass (via SHA-256 fingerprint).
 * - Archives the raw pre-compaction file to `crews/<slug>/archive/<file>-<timestamp>.md`.
 * - Semantically reconciles and rewrites into `## Settled State & Reconciled Decisions` +
 *   `## Recent Findings & Active Next Steps`.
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

  const activeSteering = [...(input.crew.nudges ?? []), ...(input.learnedRules ?? [])]
    .map((s) => s.trim())
    .filter(Boolean);
  const steeringHash = computeSteeringFingerprint(activeSteering);
  const expectedMarker = steeringMarker(steeringHash);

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
    const steeringChanged = Boolean(expectedMarker) && !target.content.includes(expectedMarker);
    const shouldCompact = target.content.length > triggerChars || steeringChanged;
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
        steeringHash,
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
        steeringHash,
        archiveRelPath,
      });
    }

    writeFileSync(target.fullPath, rewritten, "utf8");
    compactedFiles.push(target.fileName);
  }

  return { compactedFiles, archivedPaths, usedModel };
}
