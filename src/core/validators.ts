import { type ResourceAmount, createResourceAmount } from "./amounts.js";
import {
  type EvidenceId,
  type PolicyViolationId,
  type UtcTimestamp,
  parseAdvisoryId,
  parseEvaluationId,
  parseEvidenceId,
  parseGoalId,
  parseGrantId,
  parseOperationId,
  parsePolicyViolationId,
  parseUtcTimestamp,
} from "./ids.js";
import {
  ADVISORY_SEVERITIES,
  CAPABILITY_EFFECT_CLASSES,
  COMPLETION_POLICIES,
  EVALUATION_VERDICTS,
  MEASUREMENT_FRESHNESS_STATES,
  type Rejection,
  type Result,
  type ValidatedAdvisoryInput,
  type ValidatedCreateGoalInput,
  type ValidatedEvaluationInput,
  type ValidatedInvocationRequestInput,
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

function bad(code: Rejection["code"], message: string): Result<never> {
  return { ok: false, error: { code, message } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateNoSpoofedAuthorityFields(
  raw: Readonly<Record<string, unknown>>,
): Result<true> {
  for (const forbidden of RESERVED_AUTHORITY_FIELDS) {
    if (Object.hasOwn(raw, forbidden)) {
      return bad(
        "SPOOFED_AUTHORITY_FIELD",
        `Untrusted input may not specify reserved authority field "${forbidden}".`,
      );
    }
  }
  return { ok: true, value: true };
}

function parseBoundaryObject(raw: unknown): Result<Record<string, unknown>> {
  if (!isRecord(raw)) return bad("INVALID_INPUT", "Input must be a JSON object.");
  const spoofCheck = validateNoSpoofedAuthorityFields(raw);
  return spoofCheck.ok ? { ok: true, value: raw } : spoofCheck;
}

function requireNonEmpty(value: unknown, label: string): Result<string> {
  if (typeof value !== "string" || value.trim().length === 0) {
    return bad("INVALID_INPUT", `${label} must be non-empty.`);
  }
  return { ok: true, value: value.trim() };
}

function requireEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): Result<T> {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    return bad("INVALID_INPUT", `${label} must be one of: ${allowed.join(", ")}.`);
  }
  return { ok: true, value: value as T };
}

function requireId<T>(parsed: T | null, label: string): Result<T> {
  return parsed ? { ok: true, value: parsed } : bad("INVALID_ID", `Invalid or missing ${label}.`);
}

function parseEvidenceIdArray(raw: unknown): Result<readonly EvidenceId[]> {
  if (!Array.isArray(raw)) return bad("INVALID_INPUT", "evidenceIds must be an array.");
  const ids: EvidenceId[] = [];
  for (const item of raw) {
    const id = parseEvidenceId(item);
    if (!id) return bad("INVALID_ID", `Invalid evidenceId: "${String(item)}".`);
    ids.push(id);
  }
  return { ok: true, value: ids };
}

function parseOptionalViolationIdArray(
  raw: unknown,
): Result<readonly PolicyViolationId[] | undefined> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return bad("INVALID_INPUT", "resolvesViolationIds must be an array.");
  const ids: PolicyViolationId[] = [];
  for (const item of raw) {
    const id = parsePolicyViolationId(item);
    if (!id) return bad("INVALID_ID", `Invalid policy violationId: "${String(item)}".`);
    ids.push(id);
  }
  return { ok: true, value: ids };
}

export function validateCreateGoalInput(raw: unknown): Result<ValidatedCreateGoalInput> {
  const obj = parseBoundaryObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;

  const goalId = requireId(parseGoalId(d.goalId), "goalId");
  if (!goalId.ok) return goalId;
  const objective = requireNonEmpty(d.objective, "objective");
  if (!objective.ok) return objective;
  const workspaceScope = requireNonEmpty(d.workspaceScope, "workspaceScope");
  if (!workspaceScope.ok) return workspaceScope;
  const acceptanceRef = requireNonEmpty(d.acceptanceRef, "acceptanceRef");
  if (!acceptanceRef.ok) return acceptanceRef;
  const completionPolicy = requireEnum(
    d.completionPolicy ?? "close_on_accept",
    COMPLETION_POLICIES,
    "completionPolicy",
  );
  if (!completionPolicy.ok) return completionPolicy;

  if (!Array.isArray(d.budgets) || d.budgets.length === 0) {
    return bad("INVALID_INPUT", "budgets must be a non-empty array.");
  }
  const budgets: ResourceAmount[] = [];
  const seenUnits = new Set<string>();
  for (const item of d.budgets) {
    if (!isRecord(item)) return bad("INVALID_AMOUNT", "Each budget entry must be an object.");
    const amount = createResourceAmount(item.unit, item.value);
    if (!amount.ok) return amount;
    if (seenUnits.has(amount.value.unit)) {
      return bad("INVALID_INPUT", `Duplicate budget unit "${amount.value.unit}".`);
    }
    seenUnits.add(amount.value.unit);
    budgets.push(amount.value);
  }

  const startAsDraft = d.startAsDraft ?? false;
  if (typeof startAsDraft !== "boolean") {
    return bad("INVALID_INPUT", "startAsDraft must be a boolean.");
  }

  let deadlineAt: UtcTimestamp | undefined;
  if (d.deadlineAt !== undefined) {
    const parsedTs = parseUtcTimestamp(d.deadlineAt);
    if (!parsedTs) {
      return bad("INVALID_TIMESTAMP", "deadlineAt must be a valid ISO-8601 UTC timestamp.");
    }
    deadlineAt = parsedTs;
  }

  return {
    ok: true,
    value: {
      goalId: goalId.value,
      objective: objective.value,
      workspaceScope: workspaceScope.value,
      acceptanceRef: acceptanceRef.value,
      completionPolicy: completionPolicy.value,
      budgets,
      startAsDraft,
      ...(deadlineAt ? { deadlineAt } : {}),
    },
  };
}

export function validateInvocationRequestInput(
  raw: unknown,
): Result<ValidatedInvocationRequestInput> {
  const obj = parseBoundaryObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;

  const goalId = requireId(parseGoalId(d.goalId), "goalId");
  if (!goalId.ok) return goalId;
  const grantId = requireId(parseGrantId(d.grantId), "grantId");
  if (!grantId.ok) return grantId;
  const operationId = requireId(parseOperationId(d.operationId), "operationId");
  if (!operationId.ok) return operationId;
  const capabilityName = requireNonEmpty(d.capabilityName, "capabilityName");
  if (!capabilityName.ok) return capabilityName;
  const capabilityVersion = requireNonEmpty(d.capabilityVersion, "capabilityVersion");
  if (!capabilityVersion.ok) return capabilityVersion;
  const effectClass = requireEnum(d.effectClass, CAPABILITY_EFFECT_CLASSES, "effectClass");
  if (!effectClass.ok) return effectClass;

  if (!isRecord(d.estimatedCost)) {
    return bad("INVALID_AMOUNT", "estimatedCost must be a ResourceAmount object.");
  }
  const estimatedCost = createResourceAmount(d.estimatedCost.unit, d.estimatedCost.value);
  if (!estimatedCost.ok) return estimatedCost;

  return {
    ok: true,
    value: {
      goalId: goalId.value,
      grantId: grantId.value,
      operationId: operationId.value,
      capabilityName: capabilityName.value,
      capabilityVersion: capabilityVersion.value,
      effectClass: effectClass.value,
      estimatedCost: estimatedCost.value,
    },
  };
}

export function validateEvaluationScores(
  score: unknown,
  maxScore: unknown,
): Result<{ readonly score?: number; readonly maxScore?: number }> {
  if (score === undefined && maxScore === undefined) {
    return { ok: true, value: {} };
  }
  if (
    typeof score !== "number" ||
    !Number.isFinite(score) ||
    score < 0 ||
    typeof maxScore !== "number" ||
    !Number.isFinite(maxScore) ||
    maxScore <= 0 ||
    score > maxScore
  ) {
    return bad("INVALID_AMOUNT", "score and maxScore must satisfy 0 <= score <= maxScore.");
  }
  return { ok: true, value: { score, maxScore } };
}

export function validateEvaluationInput(raw: unknown): Result<ValidatedEvaluationInput> {
  const obj = parseBoundaryObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;

  const evaluationId = requireId(parseEvaluationId(d.evaluationId), "evaluationId");
  if (!evaluationId.ok) return evaluationId;
  const goalId = requireId(parseGoalId(d.goalId), "goalId");
  if (!goalId.ok) return goalId;
  if (
    typeof d.contractVersion !== "number" ||
    !Number.isInteger(d.contractVersion) ||
    d.contractVersion < 1
  ) {
    return bad("INVALID_INPUT", "contractVersion must be a positive integer.");
  }
  const verdict = requireEnum(d.verdict, EVALUATION_VERDICTS, "verdict");
  if (!verdict.ok) return verdict;
  const freshness = requireEnum(d.freshness, MEASUREMENT_FRESHNESS_STATES, "freshness");
  if (!freshness.ok) return freshness;
  if (typeof d.guardBreached !== "boolean") {
    return bad("INVALID_INPUT", "guardBreached must be a boolean.");
  }
  const evidenceIds = parseEvidenceIdArray(d.evidenceIds);
  if (!evidenceIds.ok) return evidenceIds;
  const resolvesViolationIds = parseOptionalViolationIdArray(d.resolvesViolationIds);
  if (!resolvesViolationIds.ok) return resolvesViolationIds;
  const summary = requireNonEmpty(d.summary, "summary");
  if (!summary.ok) return summary;
  const observedAt = parseUtcTimestamp(d.observedAt);
  if (!observedAt) {
    return bad("INVALID_TIMESTAMP", "observedAt must be a valid ISO-8601 UTC timestamp.");
  }

  const scores = validateEvaluationScores(d.score, d.maxScore);
  if (!scores.ok) return scores;

  return {
    ok: true,
    value: {
      evaluationId: evaluationId.value,
      goalId: goalId.value,
      contractVersion: d.contractVersion,
      verdict: verdict.value,
      freshness: freshness.value,
      guardBreached: d.guardBreached,
      evidenceIds: evidenceIds.value,
      ...(resolvesViolationIds.value ? { resolvesViolationIds: resolvesViolationIds.value } : {}),
      summary: summary.value,
      observedAt,
      ...(scores.value.score !== undefined && scores.value.maxScore !== undefined
        ? { score: scores.value.score, maxScore: scores.value.maxScore }
        : {}),
    },
  };
}

export function validateAdvisoryInput(raw: unknown): Result<ValidatedAdvisoryInput> {
  const obj = parseBoundaryObject(raw);
  if (!obj.ok) return obj;
  const d = obj.value;

  const advisoryId = requireId(parseAdvisoryId(d.advisoryId), "advisoryId");
  if (!advisoryId.ok) return advisoryId;
  const goalId = requireId(parseGoalId(d.goalId), "goalId");
  if (!goalId.ok) return goalId;
  const severity = requireEnum(d.severity, ADVISORY_SEVERITIES, "severity");
  if (!severity.ok) return severity;
  const summary = requireNonEmpty(d.summary, "summary");
  if (!summary.ok) return summary;
  const evidenceIds = parseEvidenceIdArray(d.evidenceIds);
  if (!evidenceIds.ok) return evidenceIds;

  return {
    ok: true,
    value: {
      advisoryId: advisoryId.value,
      goalId: goalId.value,
      severity: severity.value,
      summary: summary.value,
      evidenceIds: evidenceIds.value,
    },
  };
}
