import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Crew } from "@horizon/core";
import { formatBacklogDigest, readBacklog, readOutcomeLog } from "./crew-backlog.js";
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

async function compactFileWithModel(params: {
  readonly fileName: string;
  readonly rawContent: string;
  readonly activeSteering: readonly string[];
  readonly backlogDigest: string;
  readonly recentOutcomes: readonly string[];
  readonly steeringHash: string;
  readonly archiveRelPath: string;
  readonly crew: Crew;
  readonly orgModel: OrgModelConfig;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
}): Promise<string | null> {
  const model = resolveFleetModels(params.orgModel, params.crew.modelTier ?? "balanced").specialist;
  const compactModelCfg: OrgModelConfig = { ...params.orgModel, reasoningEffort: "low" };

  try {
    const res = await invokeOrgModel(
      compactModelCfg,
      {
        model,
        estimatedMaxCostUsd: 0.03,
        messages: [
          {
            role: "system",
            content: [
              `You compact and semantically reconcile a Horizon crew's ${params.fileName} between runs so context stays concise, authoritative, and contradiction-free.`,
              "Output clean Markdown with strictly TWO top-level sections:",
              "1. `## Settled State & Reconciled Decisions` — high-density summary that resolves ANY stale goals, qualitative priorities, or thresholds conflicting with active human steering, collapses shipped/rejected/already-covered work (cross-checked against BACKLOG.json and OUTCOMES.jsonl) into 1-line outcomes, removes obsolete transient runtime notices (old daily budget-cap pauses, user pauses, step limits, temporary rate limits), and retains key file paths & invariants.",
              "2. `## Recent Findings & Active Next Steps` — preserve recent active findings and unchecked `- [ ]` next steps cleanly, updating or dropping any line superseded by active human steering, closed outcomes, or stale budget/pause notices.",
              "Never invent facts, never drop active human steering directives, and do not wrap the output in code fences.",
            ].join("\n"),
          },
          {
            role: "user",
            content: [
              `Crew: ${params.crew.name}`,
              `Goal: ${params.crew.goal?.headline ?? params.crew.summary}`,
              `Archive backup will be saved at: ${params.archiveRelPath}`,
              ...(params.activeSteering.length > 0
                ? [
                    "",
                    "Active human steering & learned Inbox rulings (HIGHEST PRIORITY — reconcile any conflicting statements below):",
                    ...params.activeSteering.map((s) => `- ${s}`),
                  ]
                : []),
              ...(params.backlogDigest
                ? [
                    "",
                    "Structured BACKLOG.json state (ground truth for closed/shipped/already-covered work):",
                    params.backlogDigest,
                  ]
                : []),
              ...(params.recentOutcomes.length > 0
                ? ["", "Recent real-world outcomes (OUTCOMES.jsonl):", ...params.recentOutcomes]
                : []),
              "",
              `Current ${params.fileName} to semantically compact and reconcile:`,
              params.rawContent.slice(0, 32_000),
            ].join("\n"),
          },
        ],
      },
      {
        ...(params.apiKey ? { apiKey: params.apiKey } : {}),
        fetchImpl: params.fetchImpl,
        allowLiveCli: params.allowLiveCli,
        modelOverride: model,
      },
    );
    const trimmed = res.content.trim();
    if (
      trimmed.includes("## Settled State & Reconciled Decisions") &&
      trimmed.includes("## Recent Findings & Active Next Steps") &&
      trimmed.length <= Math.max(params.rawContent.length + 1_200, 14_000)
    ) {
      const header = [
        `<!-- Auto-compacted ${params.fileName}; full pre-compaction snapshot archived at ${params.archiveRelPath} -->`,
        ...(params.steeringHash ? [steeringMarker(params.steeringHash)] : []),
      ].join("\n");
      return `${header}\n${trimmed}\n`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Post-cycle automatic semantic context compactor (runs strictly via the org's LLM outside the hot
 * turn loop — NEVER overwrites canonical PLAN.md / MEMORY.md with brittle deterministic scraping):
 * - Triggers when `PLAN.md` or `MEMORY.md` exceeds `triggerChars` (default 16,000) OR when
 *   active human steering changed since the last reconciliation pass (via SHA-256 fingerprint).
 * - Feeds active steering, learned Inbox rulings, BACKLOG.json, and OUTCOMES.jsonl into the model.
 * - Archives the raw file to `crews/<slug>/archive/<file>-<timestamp>.md` ONLY after the model
 *   produces a valid reconciled document. If the model is unavailable or fails, leaves the raw
 *   file and fingerprint untouched so the next cycle retries cleanly.
 */
export async function maybeCompactCrewContext(
  input: CompactContextInput,
): Promise<CompactContextResult> {
  const canUseLiveModel = Boolean(
    input.orgModel &&
      (input.allowLiveCli || (input.orgModel.mode === "api_key" && Boolean(input.apiKey))),
  );
  if (!canUseLiveModel || !input.orgModel) {
    return { compactedFiles: [], archivedPaths: [], usedModel: false };
  }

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

  const backlogItems = readBacklog(input.crewDir);
  const backlogDigest = backlogItems.length > 0 ? formatBacklogDigest(backlogItems, 2_400) : "";
  const recentOutcomes = readOutcomeLog(input.crewDir, 10).map(
    (o) => `- [${o.kind}] ${o.timestamp.slice(0, 19)} ${o.summary}`,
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

    const archiveRelPath = `archive/${target.baseName}-${isoFileStamp(nowMs)}.md`;
    const rewritten = await compactFileWithModel({
      fileName: target.fileName,
      rawContent: target.content,
      activeSteering,
      backlogDigest,
      recentOutcomes,
      steeringHash,
      archiveRelPath,
      crew: input.crew,
      orgModel: input.orgModel,
      ...(input.apiKey ? { apiKey: input.apiKey } : {}),
      fetchImpl: input.fetchImpl ?? fetch,
      allowLiveCli: Boolean(input.allowLiveCli),
    });

    if (
      !rewritten ||
      !existsSync(target.fullPath) ||
      readFileSync(target.fullPath, "utf8") !== target.content
    ) {
      // Keep newer notes written while the model was compacting the snapshot.
      continue;
    }

    const archiveDir = join(input.crewDir, "archive");
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(join(input.crewDir, archiveRelPath), target.content, "utf8");
    archivedPaths.push(archiveRelPath);

    writeFileSync(target.fullPath, rewritten, "utf8");
    compactedFiles.push(target.fileName);
    usedModel = true;
  }

  return { compactedFiles, archivedPaths, usedModel };
}
