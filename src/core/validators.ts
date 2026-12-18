import { type ResourceAmount, createResourceAmount } from "./amounts.js";
import {
  type EvaluationId,
  type EvidenceId,
  type GoalId,
  type GrantId,
  type OperationId,
  type UtcTimestamp,
  parseEvaluationId,
  parseEvidenceId,
  parseGoalId,
  parseGrantId,
  parseOperationId,
  parseUtcTimestamp,
} from "./ids.js";
import {
  CAPABILITY_EFFECT_CLASSES,
  type CapabilityEffectClass,
  EVALUATION_VERDICTS,
  type EvaluationVerdict,
  GOAL_MODES,
  type GoalMode,
  MEASUREMENT_FRESHNESS_STATES,
  type MeasurementFreshness,
  type Result,
} from "./types.js";

/**
 * Untrusted command inputs may never carry caller identity or privilege overrides.
 * Actual authority originates strictly from host-stamped `CallerContext`.
 */
export const RESERVED_AUTHORITY_FIELDS = [
  "principalKind",
  "callerKind",
  "callerRole",
  "role",
  "isOwner",
  "isEvaluator",
  "asEvaluator",
  "asOwner",
  "bypassAuth",
  "trustedCaller",
] as const;

export type ValidatedCreateGoalInput = {
  readonly goalId: GoalId;
  readonly mode: GoalMode;
  readonly objective: string;
  readonly workspaceScope: string;
  readonly acceptanceRef: string;
  readonly budgets: readonly ResourceAmount[];
  readonly requiresHumanApproval: boolean;
  readonly ambiguous: boolean;
  readonly deadlineAt?: UtcTimestamp;
};

export type ValidatedInvocationRequestInput = {
  readonly goalId: GoalId;
  readonly grantId: GrantId;
  readonly operationId: OperationId;
  readonly capabilityName: string;
  readonly capabilityVersion: string;
  readonly effectClass: CapabilityEffectClass;
  readonly estimatedCost: ResourceAmount;
};

export type ValidatedEvaluationInput = {
  readonly evaluationId: EvaluationId;
  readonly goalId: GoalId;
  readonly contractVersion: number;
  readonly verdict: EvaluationVerdict;
  readonly freshness: MeasurementFreshness;
  readonly guardBreached: boolean;
  readonly evidenceIds: readonly EvidenceId[];
  readonly summary: string;
  readonly observedAt: UtcTimestamp;
  readonly score?: number;
  readonly maxScore?: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateNoSpoofedAuthorityFields(
  raw: Readonly<Record<string, unknown>>,
): Result<true> {
  for (const forbidden of RESERVED_AUTHORITY_FIELDS) {
    if (Object.hasOwn(raw, forbidden)) {
      return {
        ok: false,
        error: {
          code: "SPOOFED_AUTHORITY_FIELD",
          message: `Untrusted input may not specify reserved authority field "${forbidden}".`,
        },
      };
    }
  }
  return { ok: true, value: true };
}

export function validateCreateGoalInput(raw: unknown): Result<ValidatedCreateGoalInput> {
  if (!isRecord(raw)) {
    return { ok: false, error: { code: "INVALID_INPUT", message: "Input must be a JSON object." } };
  }

  const spoofCheck = validateNoSpoofedAuthorityFields(raw);
  if (!spoofCheck.ok) {
    return spoofCheck;
  }

  const goalId = parseGoalId(raw.goalId);
  if (!goalId) {
    return { ok: false, error: { code: "INVALID_ID", message: "Invalid or missing goalId." } };
  }

  if (typeof raw.mode !== "string" || !(GOAL_MODES as readonly string[]).includes(raw.mode)) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        message: `mode must be one of: ${GOAL_MODES.join(", ")}.`,
      },
    };
  }

  if (!isNonEmptyString(raw.objective)) {
    return { ok: false, error: { code: "INVALID_INPUT", message: "objective must be non-empty." } };
  }
  if (!isNonEmptyString(raw.workspaceScope)) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "workspaceScope must be non-empty." },
    };
  }
  if (!isNonEmptyString(raw.acceptanceRef)) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "acceptanceRef must be non-empty." },
    };
  }

  if (!Array.isArray(raw.budgets) || raw.budgets.length === 0) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "budgets must be a non-empty array." },
    };
  }

  const budgets: ResourceAmount[] = [];
  const seenUnits = new Set<string>();
  for (const item of raw.budgets) {
    if (!isRecord(item)) {
      return {
        ok: false,
        error: { code: "INVALID_AMOUNT", message: "Each budget entry must be an object." },
      };
    }
    const parsedAmount = createResourceAmount(item.unit, item.value);
    if (!parsedAmount.ok) {
      return parsedAmount;
    }
    if (seenUnits.has(parsedAmount.value.unit)) {
      return {
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: `Duplicate budget unit "${parsedAmount.value.unit}".`,
        },
      };
    }
    seenUnits.add(parsedAmount.value.unit);
    budgets.push(parsedAmount.value);
  }

  const requiresHumanApproval = raw.requiresHumanApproval ?? false;
  if (typeof requiresHumanApproval !== "boolean") {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "requiresHumanApproval must be a boolean." },
    };
  }

  const ambiguous = raw.ambiguous ?? false;
  if (typeof ambiguous !== "boolean") {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "ambiguous must be a boolean." },
    };
  }

  let deadlineAt: UtcTimestamp | undefined;
  if (raw.deadlineAt !== undefined) {
    const parsedTs = parseUtcTimestamp(raw.deadlineAt);
    if (!parsedTs) {
      return {
        ok: false,
        error: {
          code: "INVALID_TIMESTAMP",
          message: "deadlineAt must be a valid ISO-8601 UTC timestamp ending in Z.",
        },
      };
    }
    deadlineAt = parsedTs;
  }

  return {
    ok: true,
    value: {
      goalId,
      mode: raw.mode as GoalMode,
      objective: raw.objective.trim(),
      workspaceScope: raw.workspaceScope.trim(),
      acceptanceRef: raw.acceptanceRef.trim(),
      budgets,
      requiresHumanApproval,
      ambiguous,
      ...(deadlineAt ? { deadlineAt } : {}),
    },
  };
}

export function validateInvocationRequestInput(
  raw: unknown,
): Result<ValidatedInvocationRequestInput> {
  if (!isRecord(raw)) {
    return { ok: false, error: { code: "INVALID_INPUT", message: "Input must be a JSON object." } };
  }

  const spoofCheck = validateNoSpoofedAuthorityFields(raw);
  if (!spoofCheck.ok) {
    return spoofCheck;
  }

  const goalId = parseGoalId(raw.goalId);
  if (!goalId) {
    return { ok: false, error: { code: "INVALID_ID", message: "Invalid or missing goalId." } };
  }
  const grantId = parseGrantId(raw.grantId);
  if (!grantId) {
    return { ok: false, error: { code: "INVALID_ID", message: "Invalid or missing grantId." } };
  }
  const operationId = parseOperationId(raw.operationId);
  if (!operationId) {
    return { ok: false, error: { code: "INVALID_ID", message: "Invalid or missing operationId." } };
  }
  if (!isNonEmptyString(raw.capabilityName)) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "capabilityName must be non-empty." },
    };
  }
  if (!isNonEmptyString(raw.capabilityVersion)) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "capabilityVersion must be non-empty." },
    };
  }
  if (
    typeof raw.effectClass !== "string" ||
    !(CAPABILITY_EFFECT_CLASSES as readonly string[]).includes(raw.effectClass)
  ) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        message: `effectClass must be one of: ${CAPABILITY_EFFECT_CLASSES.join(", ")}.`,
      },
    };
  }

  if (!isRecord(raw.estimatedCost)) {
    return {
      ok: false,
      error: { code: "INVALID_AMOUNT", message: "estimatedCost must be a ResourceAmount object." },
    };
  }
  const estimatedCost = createResourceAmount(raw.estimatedCost.unit, raw.estimatedCost.value);
  if (!estimatedCost.ok) {
    return estimatedCost;
  }

  return {
    ok: true,
    value: {
      goalId,
      grantId,
      operationId,
      capabilityName: raw.capabilityName.trim(),
      capabilityVersion: raw.capabilityVersion.trim(),
      effectClass: raw.effectClass as CapabilityEffectClass,
      estimatedCost: estimatedCost.value,
    },
  };
}

export function validateEvaluationInput(raw: unknown): Result<ValidatedEvaluationInput> {
  if (!isRecord(raw)) {
    return { ok: false, error: { code: "INVALID_INPUT", message: "Input must be a JSON object." } };
  }

  const spoofCheck = validateNoSpoofedAuthorityFields(raw);
  if (!spoofCheck.ok) {
    return spoofCheck;
  }

  const evaluationId = parseEvaluationId(raw.evaluationId);
  if (!evaluationId) {
    return {
      ok: false,
      error: { code: "INVALID_ID", message: "Invalid or missing evaluationId." },
    };
  }
  const goalId = parseGoalId(raw.goalId);
  if (!goalId) {
    return { ok: false, error: { code: "INVALID_ID", message: "Invalid or missing goalId." } };
  }
  if (
    typeof raw.contractVersion !== "number" ||
    !Number.isInteger(raw.contractVersion) ||
    raw.contractVersion < 1
  ) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "contractVersion must be a positive integer." },
    };
  }
  if (
    typeof raw.verdict !== "string" ||
    !(EVALUATION_VERDICTS as readonly string[]).includes(raw.verdict)
  ) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        message: `verdict must be one of: ${EVALUATION_VERDICTS.join(", ")}.`,
      },
    };
  }
  if (
    typeof raw.freshness !== "string" ||
    !(MEASUREMENT_FRESHNESS_STATES as readonly string[]).includes(raw.freshness)
  ) {
    return {
      ok: false,
      error: {
        code: "INVALID_INPUT",
        message: `freshness must be one of: ${MEASUREMENT_FRESHNESS_STATES.join(", ")}.`,
      },
    };
  }
  if (typeof raw.guardBreached !== "boolean") {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "guardBreached must be a boolean." },
    };
  }
  if (!Array.isArray(raw.evidenceIds)) {
    return {
      ok: false,
      error: { code: "INVALID_INPUT", message: "evidenceIds must be an array." },
    };
  }

  const evidenceIds: EvidenceId[] = [];
  for (const item of raw.evidenceIds) {
    const parsedId = parseEvidenceId(item);
    if (!parsedId) {
      return {
        ok: false,
        error: { code: "INVALID_ID", message: `Invalid evidenceId: "${String(item)}".` },
      };
    }
    evidenceIds.push(parsedId);
  }

  if (!isNonEmptyString(raw.summary)) {
    return { ok: false, error: { code: "INVALID_INPUT", message: "summary must be non-empty." } };
  }

  const observedAt = parseUtcTimestamp(raw.observedAt);
  if (!observedAt) {
    return {
      ok: false,
      error: {
        code: "INVALID_TIMESTAMP",
        message: "observedAt must be a valid ISO-8601 UTC timestamp ending in Z.",
      },
    };
  }

  let score: number | undefined;
  let maxScore: number | undefined;
  if (raw.score !== undefined || raw.maxScore !== undefined) {
    if (
      typeof raw.score !== "number" ||
      !Number.isFinite(raw.score) ||
      raw.score < 0 ||
      typeof raw.maxScore !== "number" ||
      !Number.isFinite(raw.maxScore) ||
      raw.maxScore <= 0 ||
      raw.score > raw.maxScore
    ) {
      return {
        ok: false,
        error: {
          code: "INVALID_AMOUNT",
          message: "score and maxScore must be finite numbers with 0 <= score <= maxScore.",
        },
      };
    }
    score = raw.score;
    maxScore = raw.maxScore;
  }

  return {
    ok: true,
    value: {
      evaluationId,
      goalId,
      contractVersion: raw.contractVersion,
      verdict: raw.verdict as EvaluationVerdict,
      freshness: raw.freshness as MeasurementFreshness,
      guardBreached: raw.guardBreached,
      evidenceIds,
      summary: raw.summary.trim(),
      observedAt,
      ...(score !== undefined && maxScore !== undefined ? { score, maxScore } : {}),
    },
  };
}
