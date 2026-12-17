import type {
  ToolBlockerClaim,
  ToolBlockerClassification,
  ToolBlockerVerdict,
  TraceEvent,
} from "@horizon/core";

export type { ToolBlockerClaim, ToolBlockerClassification, ToolBlockerVerdict };

export type ToolCallTraceEvent = Extract<TraceEvent, { kind: "tool_call" }>;
export type ToolReceiptOutcome = "absent" | "denied" | "failed" | "succeeded";

export interface ToolBlockerValidationInput {
  readonly claims: readonly ToolBlockerClaim[] | undefined;
  readonly events: readonly TraceEvent[];
  readonly catalog: ReadonlySet<string> | readonly string[];
  /**
   * Optional worker execution context ID.
   * When set, only tool_call events with args._workerId === workerId are considered.
   * When omitted, only non-worker (lead) tool_call events are considered.
   */
  readonly workerId?: string;
}

export interface ToolBlockerValidationResult {
  readonly verdicts: readonly ToolBlockerVerdict[];
  readonly unsupported: boolean;
  readonly supportedCount: number;
  readonly unsupportedCount: number;
}

const ABSENT_ERROR_CODES: ReadonlySet<string> = new Set([
  "tool_unavailable",
  "tool_unavailable_in_worker",
]);

const DENIED_ERROR_CODES: ReadonlySet<string> = new Set([
  "tool_disallowed_for_worker_mode",
  "daily_budget_exceeded",
  "max_delegation_depth_exceeded",
  "unregistered_fleet_agent",
  "worker_capability_mismatch",
  "simulated_delivery_rejected",
  "reopen_requires_new_evidence",
  "delivery_receipt_required",
  "verification_required",
  "outcome_required_for_completion",
  "program_version_hash_mismatch",
]);

const DENIED_STATUS_CODES: ReadonlySet<string> = new Set(["queued_for_inbox", "dry_run_drafted"]);

const DENIED_MARKER_CODES: ReadonlySet<string> = new Set(["policy_denied", "missing_credential"]);

/** Every host-executed built-in tool id. Single source for lead/worker catalogs and task tool references. */
export const BUILTIN_TOOL_IDS: readonly string[] = [
  "sandbox.status",
  "sandbox.repoSync",
  "sandbox.fs",
  "sandbox.exec",
  "sandbox.browser",
  "sandbox.devEnv",
  "sandbox.runCode",
  "sandbox.worktree",
  "program.register",
  "work.list",
  "work.upsert",
  "work.recordAttempt",
  "work.recordDelivery",
  "work.recordOutcome",
  "work.getEvidence",
  "backlog.list",
  "backlog.upsert",
  "backlog.recordOutcome",
  "crew.updatePlan",
  "crew.updateMemory",
  "crew.writeScript",
  "fleet.delegate",
  "fleet.await",
  "fleet.extendTurns",
  "workspace.listFiles",
  "workspace.readFile",
  "workspace.writeFile",
  "agent.updateMemory",
  "wiki.list",
  "wiki.search",
  "wiki.read",
  "wiki.write",
  "wiki.ingest",
  "web.search",
  "web.fetch",
];

/** Built-ins available in this context: sandbox tools need a sandbox, live web tools never run in replay. */
export function isBuiltinAvailable(
  tool: string,
  params: { readonly isReplay: boolean; readonly hasSandbox: boolean },
): boolean {
  if (tool.startsWith("sandbox.")) {
    return params.hasSandbox;
  }
  if (tool === "web.search" || tool === "web.fetch") {
    return !params.isReplay;
  }
  return true;
}

export function buildLeadToolCatalog(params: {
  readonly isReplay: boolean;
  readonly hasSandbox: boolean;
  readonly liveToolNames?: Iterable<string>;
  readonly replayToolNames?: Iterable<string>;
}): ReadonlySet<string> {
  const catalog = new Set(BUILTIN_TOOL_IDS.filter((tool) => isBuiltinAvailable(tool, params)));
  const external = params.isReplay ? params.replayToolNames : params.liveToolNames;
  for (const tool of external ?? []) {
    if (tool.trim()) {
      catalog.add(tool.trim());
    }
  }
  return catalog;
}

/**
 * Parses an untrusted JSON field into a normalized array of structured toolBlocker claims.
 * Keeps integer receiptSeq values (including invalid or out-of-range integers) so validation
 * rejects fabricated receipt references instead of silently dropping them.
 */
export function parseToolBlockerClaims(raw: unknown): readonly ToolBlockerClaim[] | undefined {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const claims: ToolBlockerClaim[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const tool = typeof rec.tool === "string" ? rec.tool.trim() : "";
    if (!tool) {
      continue;
    }
    const receiptSeq =
      typeof rec.receiptSeq === "number" && Number.isInteger(rec.receiptSeq)
        ? rec.receiptSeq
        : undefined;
    claims.push(receiptSeq !== undefined ? { tool, receiptSeq } : { tool });
  }
  return claims.length > 0 ? claims : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Classifies a host-recorded tool_call TraceEvent strictly from typed host observation fields
 * (never from free-form prose strings).
 */
export function classifyToolCallOutcome(evt: ToolCallTraceEvent): ToolReceiptOutcome {
  const rec = asRecord(evt.result);
  if (!rec) {
    return "succeeded";
  }

  const errorVal = rec.error;
  const errorStr = typeof errorVal === "string" ? errorVal.trim() : "";

  if (errorStr && ABSENT_ERROR_CODES.has(errorStr)) {
    return "absent";
  }

  if (
    (errorStr && DENIED_ERROR_CODES.has(errorStr)) ||
    errorStr.startsWith("missing_credential:") ||
    (typeof rec.errorCode === "string" && DENIED_MARKER_CODES.has(rec.errorCode)) ||
    (typeof rec.status === "string" && DENIED_STATUS_CODES.has(rec.status)) ||
    rec.granted === false
  ) {
    return "denied";
  }

  if (
    Boolean(errorVal) ||
    rec.ok === false ||
    rec.saved === false ||
    (typeof rec.exitCode === "number" && rec.exitCode !== 0) ||
    rec.timedOut === true ||
    (evt.tool === "web.fetch" && typeof rec.status === "number" && rec.status >= 400)
  ) {
    return "failed";
  }

  return "succeeded";
}

function filterContextToolCalls(
  events: readonly TraceEvent[],
  workerId: string | undefined,
): readonly ToolCallTraceEvent[] {
  return events.filter((evt): evt is ToolCallTraceEvent => {
    if (evt.kind !== "tool_call") {
      return false;
    }
    if (workerId !== undefined) {
      return evt.args._workerId === workerId;
    }
    return typeof evt.args._workerId !== "string";
  });
}

function verdictFromReceipt(
  claim: ToolBlockerClaim,
  evt: ToolCallTraceEvent,
  outcome: ToolReceiptOutcome,
): ToolBlockerVerdict {
  const base = {
    tool: claim.tool,
    ...(claim.receiptSeq !== undefined ? { receiptSeq: claim.receiptSeq } : {}),
    matchedReceiptSeq: evt.seq,
    classification: outcome,
  };
  if (outcome === "denied") {
    return {
      ...base,
      supported: true,
      reason: `Receipt #${evt.seq} for ${evt.tool} was denied by host policy.`,
    };
  }
  if (outcome === "failed") {
    return {
      ...base,
      supported: true,
      reason: `Receipt #${evt.seq} for ${evt.tool} recorded a host tool failure.`,
    };
  }
  if (outcome === "absent") {
    return {
      ...base,
      supported: false,
      reason: `Receipt #${evt.seq} reports ${evt.tool} is unavailable in this agent's catalog.`,
    };
  }
  return {
    ...base,
    supported: false,
    reason: `Receipt #${evt.seq} for ${evt.tool} succeeded; claim is contradicted by host receipt.`,
  };
}

/**
 * Verifies structured toolBlocker claims strictly against the effective per-agent tool catalog
 * and host-recorded tool_call TraceEvents in the same execution context.
 * Pure, deterministic, zero I/O, never reads model prose.
 */
export function validateToolBlockerClaims(
  params: ToolBlockerValidationInput,
): ToolBlockerValidationResult {
  const claims = params.claims ?? [];
  if (claims.length === 0) {
    return {
      verdicts: [],
      unsupported: false,
      supportedCount: 0,
      unsupportedCount: 0,
    };
  }

  const catalogSet: ReadonlySet<string> =
    params.catalog instanceof Set ? params.catalog : new Set(params.catalog);
  const contextCalls = filterContextToolCalls(params.events, params.workerId);
  const bySeq = new Map<number, ToolCallTraceEvent>();
  for (const evt of contextCalls) {
    bySeq.set(evt.seq, evt);
  }

  const verdicts: ToolBlockerVerdict[] = [];

  for (const rawClaim of claims) {
    const toolName = rawClaim.tool.trim();
    const claim: ToolBlockerClaim =
      rawClaim.receiptSeq !== undefined
        ? { tool: toolName, receiptSeq: rawClaim.receiptSeq }
        : { tool: toolName };

    if (!toolName) {
      verdicts.push({
        tool: "",
        ...(claim.receiptSeq !== undefined ? { receiptSeq: claim.receiptSeq } : {}),
        classification: "absent",
        supported: false,
        reason: "Empty tool name is not in this agent's catalog.",
      });
      continue;
    }

    const inCatalog = catalogSet.has(toolName);

    if (claim.receiptSeq !== undefined) {
      const cited = bySeq.get(claim.receiptSeq);
      if (cited && cited.tool === toolName) {
        const outcome = classifyToolCallOutcome(cited);
        verdicts.push(verdictFromReceipt(claim, cited, outcome));
      } else if (!inCatalog) {
        verdicts.push({
          tool: toolName,
          receiptSeq: claim.receiptSeq,
          classification: "absent",
          supported: false,
          reason: cited
            ? `Tool ${toolName} is not in this agent's catalog, and receipt #${claim.receiptSeq} belongs to ${cited.tool}.`
            : `Tool ${toolName} is not in this agent's catalog, and receipt #${claim.receiptSeq} does not exist in this context.`,
        });
      } else {
        verdicts.push({
          tool: toolName,
          receiptSeq: claim.receiptSeq,
          classification: "never_dispatched",
          supported: false,
          reason: cited
            ? `Receipt #${claim.receiptSeq} belongs to ${cited.tool}, not ${toolName}.`
            : `No tool_call receipt #${claim.receiptSeq} for ${toolName} exists in this execution context.`,
        });
      }
      continue;
    }

    const matching = contextCalls.filter((evt) => evt.tool === toolName);
    if (matching.length === 0) {
      verdicts.push({
        tool: toolName,
        classification: inCatalog ? "never_dispatched" : "absent",
        supported: false,
        reason: inCatalog
          ? `Tool ${toolName} is in this agent's catalog but was never dispatched in this execution context.`
          : `Tool ${toolName} is not in this agent's effective tool catalog.`,
      });
      continue;
    }

    if (matching.length === 1) {
      const only = matching[0];
      if (only) {
        verdicts.push(verdictFromReceipt(claim, only, classifyToolCallOutcome(only)));
      }
      continue;
    }

    const classified = matching.map((evt) => ({
      evt,
      outcome: classifyToolCallOutcome(evt),
    }));
    const supporting = classified.filter(
      (entry) => entry.outcome === "denied" || entry.outcome === "failed",
    );

    if (supporting.length === 1) {
      const unique = supporting[0];
      if (unique) {
        verdicts.push(verdictFromReceipt(claim, unique.evt, unique.outcome));
      }
      continue;
    }

    if (supporting.length > 1) {
      const latestSupport = supporting[supporting.length - 1];
      const seqList = supporting.map((entry) => `#${entry.evt.seq}`).join(", ");
      verdicts.push({
        tool: toolName,
        classification: latestSupport?.outcome ?? "failed",
        supported: false,
        reason: `Multiple failed/denied receipts exist for ${toolName} (${seqList}); cite the exact receiptSeq.`,
      });
      continue;
    }

    const latest = classified[classified.length - 1];
    if (latest) {
      verdicts.push(verdictFromReceipt(claim, latest.evt, latest.outcome));
    }
  }

  const supportedCount = verdicts.filter((v) => v.supported).length;
  const unsupportedCount = verdicts.length - supportedCount;
  return {
    verdicts,
    unsupported: unsupportedCount > 0,
    supportedCount,
    unsupportedCount,
  };
}

export function summarizeUnsupportedToolBlockers(validation: ToolBlockerValidationResult): string {
  const rejected = validation.verdicts.filter((v) => !v.supported);
  if (rejected.length === 0) {
    return "";
  }
  return `Rejected unsupported tool blocker claim(s): ${rejected
    .map(
      (v) =>
        `${v.tool || "(empty)"}${v.receiptSeq !== undefined ? ` #${v.receiptSeq}` : ""} (${v.classification})`,
    )
    .join(", ")}.`;
}

/**
 * Formats the single budgeted correction turn message showing the host's authoritative
 * tool catalog and recorded tool_call receipts for this execution context.
 */
export function formatToolBlockerCorrectionPrompt(params: {
  readonly validation: ToolBlockerValidationResult;
  readonly catalog: ReadonlySet<string> | readonly string[];
  readonly events: readonly TraceEvent[];
  readonly workerId?: string;
}): string {
  const catalogList = [...(params.catalog instanceof Set ? params.catalog : params.catalog)].sort();
  const contextCalls = filterContextToolCalls(params.events, params.workerId);
  const verdictLines = params.validation.verdicts.map(
    (v) =>
      `- ${v.tool || "(empty)"}${v.receiptSeq !== undefined ? ` (cited receipt #${v.receiptSeq})` : ""}: ${v.classification} [${v.supported ? "supported" : "UNSUPPORTED"}] - ${v.reason}`,
  );
  const receiptLines =
    contextCalls.length > 0
      ? contextCalls.map(
          (evt) => `- receipt #${evt.seq}: ${evt.tool} -> ${classifyToolCallOutcome(evt)}`,
        )
      : ["- (none dispatched in this context)"];

  return [
    "HOST RECEIPT VERIFICATION FAILED: Your final response claimed toolBlockers that are not supported by host receipts.",
    "Verdicts:",
    ...verdictLines,
    "",
    `Authoritative effective tool catalog for this agent (${catalogList.length}): ${catalogList.join(", ")}`,
    "Recorded host tool_call receipts in this context:",
    ...receiptLines,
    "",
    "You have ONE correction turn. Either call a real tool from your catalog with a JSON tool_call, or return an honest final JSON whose toolBlockers only cite receipts that were actually denied or failed. Do NOT fabricate tool failures or repeat already-executed writes.",
  ].join("\n");
}
