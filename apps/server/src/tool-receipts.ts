import type {
  ToolBlockerClaim,
  ToolBlockerClassification,
  ToolBlockerVerdict,
  TraceEvent,
} from "@horizon/core";

export type { ToolBlockerClaim, ToolBlockerClassification, ToolBlockerVerdict };

type ToolCallTraceEvent = Extract<TraceEvent, { kind: "tool_call" }>;
type ToolReceiptOutcome = "absent" | "denied" | "failed" | "succeeded";

export type ToolBlockerExecutionContext =
  | { readonly kind: "lead" }
  | { readonly kind: "worker"; readonly workerId: string };

interface ToolBlockerValidationInput {
  readonly claims: readonly ToolBlockerClaim[] | undefined;
  readonly events: readonly TraceEvent[];
  readonly catalog: ReadonlySet<string> | readonly string[];
  readonly executionContext?: ToolBlockerExecutionContext;
}

export interface ToolBlockerValidationResult {
  readonly verdicts: readonly ToolBlockerVerdict[];
  readonly unsupported: boolean;
}

export type ToolBlockerGateDecision =
  | {
      readonly action: "correct";
      readonly validation: ToolBlockerValidationResult;
      readonly prompt: string;
    }
  | {
      readonly action: "accept";
      readonly validation: ToolBlockerValidationResult | null;
    }
  | {
      readonly action: "reject";
      readonly validation: ToolBlockerValidationResult;
      readonly summary: string;
    };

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
  context: ToolBlockerExecutionContext,
): readonly ToolCallTraceEvent[] {
  return events.filter((evt): evt is ToolCallTraceEvent => {
    if (evt.kind !== "tool_call") {
      return false;
    }
    return context.kind === "worker"
      ? evt.args._workerId === context.workerId
      : typeof evt.args._workerId !== "string";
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

function evaluateSingleClaim(
  rawClaim: ToolBlockerClaim,
  catalogSet: ReadonlySet<string>,
  contextCalls: readonly ToolCallTraceEvent[],
  bySeq: ReadonlyMap<number, ToolCallTraceEvent>,
): ToolBlockerVerdict {
  const toolName = rawClaim.tool.trim();
  const claim: ToolBlockerClaim =
    rawClaim.receiptSeq !== undefined
      ? { tool: toolName, receiptSeq: rawClaim.receiptSeq }
      : { tool: toolName };

  if (!toolName) {
    return {
      tool: "",
      ...(claim.receiptSeq !== undefined ? { receiptSeq: claim.receiptSeq } : {}),
      classification: "absent",
      supported: false,
      reason: "Empty tool name is not in this agent's catalog.",
    };
  }

  const inCatalog = catalogSet.has(toolName);

  if (claim.receiptSeq !== undefined) {
    const cited = bySeq.get(claim.receiptSeq);
    if (cited && cited.tool === toolName) {
      return verdictFromReceipt(claim, cited, classifyToolCallOutcome(cited));
    }
    if (!inCatalog) {
      return {
        tool: toolName,
        receiptSeq: claim.receiptSeq,
        classification: "absent",
        supported: false,
        reason: cited
          ? `Tool ${toolName} is not in this agent's catalog, and receipt #${claim.receiptSeq} belongs to ${cited.tool}.`
          : `Tool ${toolName} is not in this agent's catalog, and receipt #${claim.receiptSeq} does not exist in this context.`,
      };
    }
    return {
      tool: toolName,
      receiptSeq: claim.receiptSeq,
      classification: "never_dispatched",
      supported: false,
      reason: cited
        ? `Receipt #${claim.receiptSeq} belongs to ${cited.tool}, not ${toolName}.`
        : `No tool_call receipt #${claim.receiptSeq} for ${toolName} exists in this execution context.`,
    };
  }

  const matching = contextCalls.filter((evt) => evt.tool === toolName);
  if (matching.length === 0) {
    return {
      tool: toolName,
      classification: inCatalog ? "never_dispatched" : "absent",
      supported: false,
      reason: inCatalog
        ? `Tool ${toolName} is in this agent's catalog but was never dispatched in this execution context.`
        : `Tool ${toolName} is not in this agent's effective tool catalog.`,
    };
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
      return verdictFromReceipt(claim, unique.evt, unique.outcome);
    }
  }

  if (supporting.length > 1) {
    const latestSupport = supporting[supporting.length - 1];
    const seqList = supporting.map((entry) => `#${entry.evt.seq}`).join(", ");
    return {
      tool: toolName,
      classification: latestSupport?.outcome ?? "failed",
      supported: false,
      reason: `Multiple failed/denied receipts exist for ${toolName} (${seqList}); cite the exact receiptSeq.`,
    };
  }

  const latest = classified[classified.length - 1];
  if (latest) {
    return verdictFromReceipt(claim, latest.evt, latest.outcome);
  }
  return {
    tool: toolName,
    classification: inCatalog ? "never_dispatched" : "absent",
    supported: false,
    reason: `Tool ${toolName} has no supporting receipt in this execution context.`,
  };
}

export function validateToolBlockerClaims(
  params: ToolBlockerValidationInput,
): ToolBlockerValidationResult {
  const claims = params.claims ?? [];
  if (claims.length === 0) {
    return { verdicts: [], unsupported: false };
  }

  const catalogSet: ReadonlySet<string> =
    params.catalog instanceof Set ? params.catalog : new Set(params.catalog);
  const contextCalls = filterContextToolCalls(
    params.events,
    params.executionContext ?? { kind: "lead" },
  );
  const bySeq = new Map<number, ToolCallTraceEvent>();
  for (const evt of contextCalls) {
    bySeq.set(evt.seq, evt);
  }

  const verdicts = claims.map((rawClaim) =>
    evaluateSingleClaim(rawClaim, catalogSet, contextCalls, bySeq),
  );
  return {
    verdicts,
    unsupported: verdicts.some((v) => !v.supported),
  };
}

function summarizeUnsupportedToolBlockers(validation: ToolBlockerValidationResult): string {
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

function formatToolBlockerCorrectionPrompt(params: {
  readonly validation: ToolBlockerValidationResult;
  readonly catalog: ReadonlySet<string> | readonly string[];
  readonly events: readonly TraceEvent[];
  readonly executionContext: ToolBlockerExecutionContext;
}): string {
  const catalogList = [...(params.catalog instanceof Set ? params.catalog : params.catalog)].sort();
  const contextCalls = filterContextToolCalls(params.events, params.executionContext);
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

export function createToolBlockerGate(params: {
  readonly catalog: ReadonlySet<string> | readonly string[];
  readonly getEvents: () => readonly TraceEvent[];
  readonly executionContext: ToolBlockerExecutionContext;
}): {
  evaluateFinal(input: {
    readonly claims: readonly ToolBlockerClaim[] | undefined;
    readonly parseFailed?: boolean | undefined;
    readonly canRetry: boolean;
  }): ToolBlockerGateDecision;
} {
  let correctionUsed = false;

  return {
    evaluateFinal(input) {
      if (input.parseFailed || !input.claims || input.claims.length === 0) {
        return { action: "accept", validation: null };
      }
      const events = params.getEvents();
      const validation = validateToolBlockerClaims({
        claims: input.claims,
        events,
        catalog: params.catalog,
        executionContext: params.executionContext,
      });
      if (!validation.unsupported) {
        return { action: "accept", validation };
      }
      if (!correctionUsed && input.canRetry) {
        correctionUsed = true;
        return {
          action: "correct",
          validation,
          prompt: formatToolBlockerCorrectionPrompt({
            validation,
            catalog: params.catalog,
            events,
            executionContext: params.executionContext,
          }),
        };
      }
      return {
        action: "reject",
        validation,
        summary: summarizeUnsupportedToolBlockers(validation),
      };
    },
  };
}
