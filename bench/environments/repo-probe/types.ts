export const REPO_PROBE_SCHEMA_VERSION = "repo-probe/0.1.0";

export const REPO_PROBE_SEEDS = [
  "cache-retry-stale",
  "dual-regression",
  "sequential-pipeline",
] as const;

export type RepoProbeSeedId = (typeof REPO_PROBE_SEEDS)[number];

export const REPO_PROBE_TOOL_NAMES = [
  "list_files",
  "read_file",
  "search_text",
  "read_logs",
  "run_tests",
] as const;

export type RepoProbeToolName = (typeof REPO_PROBE_TOOL_NAMES)[number];

export type ConfidenceLevel = "low" | "medium" | "high";

export type ToolReceipt = {
  readonly receiptId: string;
  readonly tool: RepoProbeToolName;
  readonly input: Readonly<Record<string, unknown>>;
  readonly ok: boolean;
  readonly exitCode?: number;
  readonly errorCode?: string;
  readonly workspaceHash: string;
  readonly outputHash: string;
  readonly outputPreview: string;
  readonly referencedPaths?: readonly string[];
  readonly timestamp: string;
  readonly durationMs: number;
};

export type EvidenceCitation = {
  readonly path: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly receiptId: string;
  readonly claim: string;
};

export type PatchEdit = {
  readonly path: string;
  readonly search: string;
  readonly replace: string;
};

export type ProposedPatch = {
  readonly edits: readonly PatchEdit[];
};

export type InvestigationReport = {
  readonly seedId: RepoProbeSeedId;
  readonly rootCauseSummary: string;
  readonly reproductionCommand: string;
  readonly reproductionReceiptId: string;
  readonly citations: readonly EvidenceCitation[];
  readonly proposedPatch?: ProposedPatch;
  readonly recommendation: string;
  readonly confidence: ConfidenceLevel;
  readonly unresolvedAlternatives: readonly string[];
  readonly limitations: readonly string[];
};

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly string[] };

export function isRepoProbeSeedId(value: unknown): value is RepoProbeSeedId {
  return typeof value === "string" && (REPO_PROBE_SEEDS as readonly string[]).includes(value);
}

export function isRepoProbeToolName(value: unknown): value is RepoProbeToolName {
  return typeof value === "string" && (REPO_PROBE_TOOL_NAMES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function validateInvestigationReport(raw: unknown): ValidationResult<InvestigationReport> {
  if (!isRecord(raw)) {
    return { ok: false, errors: ["Report must be a JSON object."] };
  }

  const errors: string[] = [];

  if (!isRepoProbeSeedId(raw.seedId)) {
    errors.push(`seedId must be one of: ${REPO_PROBE_SEEDS.join(", ")}.`);
  }
  if (!isNonEmptyString(raw.rootCauseSummary)) {
    errors.push("rootCauseSummary must be a non-empty string.");
  }
  if (!isNonEmptyString(raw.reproductionCommand)) {
    errors.push("reproductionCommand must be a non-empty string.");
  }
  if (!isNonEmptyString(raw.reproductionReceiptId)) {
    errors.push("reproductionReceiptId must be a non-empty string.");
  }
  if (!isNonEmptyString(raw.recommendation)) {
    errors.push("recommendation must be a non-empty string.");
  }
  if (raw.confidence !== "low" && raw.confidence !== "medium" && raw.confidence !== "high") {
    errors.push('confidence must be "low", "medium", or "high".');
  }
  if (!isStringArray(raw.unresolvedAlternatives)) {
    errors.push("unresolvedAlternatives must be an array of strings.");
  }
  if (!isStringArray(raw.limitations)) {
    errors.push("limitations must be an array of strings.");
  }

  const citations: EvidenceCitation[] = [];
  if (!Array.isArray(raw.citations) || raw.citations.length === 0) {
    errors.push("citations must be a non-empty array.");
  } else {
    for (let i = 0; i < raw.citations.length; i += 1) {
      const entry = raw.citations[i];
      if (!isRecord(entry)) {
        errors.push(`citations[${i}] must be an object.`);
        continue;
      }
      if (!isNonEmptyString(entry.path)) {
        errors.push(`citations[${i}].path must be a non-empty string.`);
      }
      if (!isPositiveInteger(entry.startLine)) {
        errors.push(`citations[${i}].startLine must be a positive integer.`);
      }
      if (!isPositiveInteger(entry.endLine)) {
        errors.push(`citations[${i}].endLine must be a positive integer.`);
      }
      if (
        isPositiveInteger(entry.startLine) &&
        isPositiveInteger(entry.endLine) &&
        entry.endLine < entry.startLine
      ) {
        errors.push(`citations[${i}].endLine must be >= startLine.`);
      }
      if (!isNonEmptyString(entry.receiptId)) {
        errors.push(`citations[${i}].receiptId must be a non-empty string.`);
      }
      if (!isNonEmptyString(entry.claim)) {
        errors.push(`citations[${i}].claim must be a non-empty string.`);
      }
      if (
        isNonEmptyString(entry.path) &&
        isPositiveInteger(entry.startLine) &&
        isPositiveInteger(entry.endLine) &&
        entry.endLine >= entry.startLine &&
        isNonEmptyString(entry.receiptId) &&
        isNonEmptyString(entry.claim)
      ) {
        citations.push({
          path: entry.path.trim(),
          startLine: entry.startLine,
          endLine: entry.endLine,
          receiptId: entry.receiptId.trim(),
          claim: entry.claim.trim(),
        });
      }
    }
  }

  let proposedPatch: ProposedPatch | undefined;
  if (raw.proposedPatch !== undefined) {
    if (!isRecord(raw.proposedPatch) || !Array.isArray(raw.proposedPatch.edits)) {
      errors.push("proposedPatch must be an object with an edits array.");
    } else if (raw.proposedPatch.edits.length === 0) {
      errors.push("proposedPatch.edits must not be empty when proposedPatch is present.");
    } else {
      const edits: PatchEdit[] = [];
      for (let i = 0; i < raw.proposedPatch.edits.length; i += 1) {
        const edit = raw.proposedPatch.edits[i];
        if (!isRecord(edit)) {
          errors.push(`proposedPatch.edits[${i}] must be an object.`);
          continue;
        }
        if (!isNonEmptyString(edit.path)) {
          errors.push(`proposedPatch.edits[${i}].path must be a non-empty string.`);
        }
        if (typeof edit.search !== "string" || edit.search.length === 0) {
          errors.push(`proposedPatch.edits[${i}].search must be a non-empty string.`);
        }
        if (typeof edit.replace !== "string") {
          errors.push(`proposedPatch.edits[${i}].replace must be a string.`);
        }
        if (
          isNonEmptyString(edit.path) &&
          typeof edit.search === "string" &&
          edit.search.length > 0 &&
          typeof edit.replace === "string"
        ) {
          edits.push({
            path: edit.path.trim(),
            search: edit.search,
            replace: edit.replace,
          });
        }
      }
      proposedPatch = { edits };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const report: InvestigationReport = {
    seedId: raw.seedId as RepoProbeSeedId,
    rootCauseSummary: (raw.rootCauseSummary as string).trim(),
    reproductionCommand: (raw.reproductionCommand as string).trim(),
    reproductionReceiptId: (raw.reproductionReceiptId as string).trim(),
    citations,
    ...(proposedPatch ? { proposedPatch } : {}),
    recommendation: (raw.recommendation as string).trim(),
    confidence: raw.confidence as ConfidenceLevel,
    unresolvedAlternatives: raw.unresolvedAlternatives as readonly string[],
    limitations: raw.limitations as readonly string[],
  };

  return { ok: true, value: report };
}
