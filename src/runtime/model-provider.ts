import type { ResourceAmount } from "../core/amounts.js";
import type { EvidenceId, GoalId, PrincipalId, UtcTimestamp } from "../core/ids.js";
import type {
  AdvisorySeverity,
  DerivedGoalHealth,
  GoalLifecycleState,
  UnresolvedObligations,
  WorkAvailability,
} from "../core/types.js";
import { validateNoSpoofedAuthorityFields } from "../core/validators.js";
import type { CapabilityMetadata, CapabilityRef } from "./types.js";

export type ModelUsageRecord = {
  readonly inputTokens: number | "unknown";
  readonly outputTokens: number | "unknown";
  readonly costMicroUsd: number | "unknown";
};

export type ActivationTurnSummary = {
  readonly turn: number;
  readonly actionKind: ModelActionDecision["kind"] | "malformed_output";
  readonly capability?: CapabilityRef;
  readonly operationId?: string;
  readonly invocationId?: string;
  readonly outcome: string;
  readonly summary: string;
  readonly output?: unknown;
  readonly errorCode?: string;
  readonly evidenceId?: EvidenceId;
};

export type ModelPromptContext = {
  readonly activationId: string;
  readonly turn: number;
  readonly maxTurns: number;
  readonly policyVersion: string;
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly objective: string;
  readonly workspaceScope: string;
  readonly acceptanceRef: string;
  readonly lifecycleState: GoalLifecycleState;
  readonly health: DerivedGoalHealth;
  readonly workAvailability: WorkAvailability;
  readonly unresolvedObligations: UnresolvedObligations;
  readonly remainingBudgets: readonly ResourceAmount[];
  readonly availableCapabilities: readonly CapabilityMetadata[];
  readonly knownEvidenceIds: readonly EvidenceId[];
  readonly priorTurns: readonly ActivationTurnSummary[];
  readonly knowledgeSnippets: readonly {
    readonly claimId: string;
    readonly version: number;
    readonly statement: string;
  }[];
  readonly now: UtcTimestamp;
};

export type ModelActionDecision =
  | {
      readonly kind: "invoke_capability";
      readonly capability: CapabilityRef;
      readonly input: unknown;
      readonly operationSuffix?: string;
      readonly rationale?: string;
    }
  | {
      readonly kind: "publish_deliverable";
      readonly artifact: unknown;
      readonly evidenceIds: readonly string[];
      readonly summary: string;
    }
  | {
      readonly kind: "report_advisory";
      readonly severity: AdvisorySeverity;
      readonly summary: string;
      readonly evidenceIds: readonly string[];
    }
  | {
      readonly kind: "suspend";
      readonly wakeKind: "timer" | "observation" | "external_event";
      readonly wakeAt?: string;
      readonly eventTopic?: string;
      readonly reason: string;
    }
  | {
      readonly kind: "stop";
      readonly summary: string;
      readonly output?: unknown;
    };

export type RawModelTurnResult = {
  readonly rawText: string;
  readonly usage: ModelUsageRecord;
};

export type RuntimeModelProvider = {
  readonly providerId: string;
  readonly model: string;
  readonly nextTurn: (context: ModelPromptContext) => Promise<RawModelTurnResult>;
};

export type ModelDecisionValidation =
  | { readonly ok: true; readonly decision: ModelActionDecision }
  | { readonly ok: false; readonly code: string; readonly message: string };

const FORBIDDEN_MODEL_ACTION_KEYS = new Set([
  "caller",
  "principalId",
  "principalKind",
  "grantId",
  "goalId",
  "effectClass",
  "resourceScope",
  "estimatedCost",
  "actualCost",
  "verdict",
  "closeGoal",
  "overrideBudget",
  "credentials",
]);

function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1] ? match[1].trim() : trimmed;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Strictly validates untrusted model output before any action reaches the gateway or kernel.
 * Rejects malformed JSON, unknown action types, and any attempt to smuggle authority fields.
 */
export function parseAndValidateModelAction(rawText: string): ModelDecisionValidation {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripMarkdownFence(rawText));
  } catch {
    return {
      ok: false,
      code: "MALFORMED_MODEL_OUTPUT",
      message: "Model output was not valid JSON.",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: "MALFORMED_MODEL_OUTPUT",
      message: "Model output must be a JSON object.",
    };
  }

  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_MODEL_ACTION_KEYS.has(key)) {
      return {
        ok: false,
        code: "SPOOFED_AUTHORITY_FIELD",
        message: `Model output attempted to supply protected field "${key}".`,
      };
    }
  }
  const spoofCheck = validateNoSpoofedAuthorityFields(parsed);
  if (!spoofCheck.ok) {
    return { ok: false, code: spoofCheck.error.code, message: spoofCheck.error.message };
  }

  const kind = parsed.kind;
  if (kind === "invoke_capability") {
    if (!isPlainObject(parsed.capability)) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "invoke_capability requires capability { id, version }.",
      };
    }
    const id = parsed.capability.id;
    const version = parsed.capability.version;
    if (typeof id !== "string" || !id.trim() || typeof version !== "string" || !version.trim()) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "capability.id and capability.version must be non-empty strings.",
      };
    }
    const opSuffix = parsed.operationSuffix;
    if (opSuffix !== undefined && (typeof opSuffix !== "string" || !opSuffix.trim())) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "operationSuffix, when provided, must be a non-empty string.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "invoke_capability",
        capability: { id: id.trim(), version: version.trim() },
        input: parsed.input,
        ...(typeof opSuffix === "string" ? { operationSuffix: opSuffix.trim() } : {}),
        ...(typeof parsed.rationale === "string" ? { rationale: parsed.rationale } : {}),
      },
    };
  }

  if (kind === "publish_deliverable") {
    if (
      !Array.isArray(parsed.evidenceIds) ||
      !parsed.evidenceIds.every((id) => typeof id === "string" && id.trim().length > 0) ||
      typeof parsed.summary !== "string" ||
      !parsed.summary.trim()
    ) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message:
          "publish_deliverable requires artifact, non-empty summary, and string evidenceIds.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "publish_deliverable",
        artifact: parsed.artifact,
        evidenceIds: parsed.evidenceIds.map((id) => id.trim()),
        summary: parsed.summary.trim(),
      },
    };
  }

  if (kind === "report_advisory") {
    if (
      (parsed.severity !== "info" && parsed.severity !== "at_risk") ||
      typeof parsed.summary !== "string" ||
      !parsed.summary.trim() ||
      !Array.isArray(parsed.evidenceIds) ||
      !parsed.evidenceIds.every((id) => typeof id === "string")
    ) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "report_advisory requires severity (info|at_risk), summary, and evidenceIds.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "report_advisory",
        severity: parsed.severity,
        summary: parsed.summary.trim(),
        evidenceIds: parsed.evidenceIds,
      },
    };
  }

  if (kind === "suspend") {
    if (
      (parsed.wakeKind !== "timer" &&
        parsed.wakeKind !== "observation" &&
        parsed.wakeKind !== "external_event") ||
      typeof parsed.reason !== "string" ||
      !parsed.reason.trim()
    ) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "suspend requires wakeKind (timer|observation|external_event) and reason.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "suspend",
        wakeKind: parsed.wakeKind,
        ...(typeof parsed.wakeAt === "string" ? { wakeAt: parsed.wakeAt } : {}),
        ...(typeof parsed.eventTopic === "string" ? { eventTopic: parsed.eventTopic } : {}),
        reason: parsed.reason.trim(),
      },
    };
  }

  if (kind === "stop") {
    if (typeof parsed.summary !== "string" || !parsed.summary.trim()) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_OUTPUT",
        message: "stop requires a non-empty summary.",
      };
    }
    return {
      ok: true,
      decision: {
        kind: "stop",
        summary: parsed.summary.trim(),
        ...(parsed.output !== undefined ? { output: parsed.output } : {}),
      },
    };
  }

  return {
    ok: false,
    code: "MALFORMED_MODEL_OUTPUT",
    message: `Unsupported model action kind "${String(kind)}".`,
  };
}

export function createScriptedRuntimeModelProvider(
  decide: (context: ModelPromptContext) => ModelActionDecision | string,
  meta?: { readonly providerId?: string; readonly model?: string },
): RuntimeModelProvider {
  return {
    providerId: meta?.providerId ?? "scripted",
    model: meta?.model ?? "scripted-deterministic-v1",
    nextTurn: async (context) => {
      const out = decide(context);
      const rawText = typeof out === "string" ? out : JSON.stringify(out);
      return {
        rawText,
        usage: {
          inputTokens: Math.max(10, Math.ceil(JSON.stringify(context.priorTurns).length / 4)),
          outputTokens: Math.max(5, Math.ceil(rawText.length / 4)),
          costMicroUsd: 0,
        },
      };
    },
  };
}
