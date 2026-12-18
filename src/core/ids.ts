declare const BRAND: unique symbol;

type Branded<T, Tag extends string> = T & { readonly [BRAND]: Tag };

export type GoalId = Branded<string, "GoalId">;
export type PrincipalId = Branded<string, "PrincipalId">;
export type GrantId = Branded<string, "GrantId">;
export type InvocationId = Branded<string, "InvocationId">;
export type OperationId = Branded<string, "OperationId">;
export type ReservationId = Branded<string, "ReservationId">;
export type EvidenceId = Branded<string, "EvidenceId">;
export type DeliverableId = Branded<string, "DeliverableId">;
export type EvaluationId = Branded<string, "EvaluationId">;
export type AdvisoryId = Branded<string, "AdvisoryId">;
export type PolicyViolationId = Branded<string, "PolicyViolationId">;
export type UtcTimestamp = Branded<string, "UtcTimestamp">;

const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const ISO_UTC_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_PATTERN.test(value);
}

export function isValidUtcTimestamp(value: unknown): value is UtcTimestamp {
  if (typeof value !== "string" || !ISO_UTC_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return false;
  }
  const roundTripDate = new Date(parsed);
  return roundTripDate.toISOString().slice(0, 10) === value.slice(0, 10);
}

function makeIdParser<T>(): (value: unknown) => T | null {
  return (value: unknown): T | null => (isValidId(value) ? (value as T) : null);
}

export const parseGoalId = makeIdParser<GoalId>();
export const parsePrincipalId = makeIdParser<PrincipalId>();
export const parseGrantId = makeIdParser<GrantId>();
export const parseInvocationId = makeIdParser<InvocationId>();
export const parseOperationId = makeIdParser<OperationId>();
export const parseReservationId = makeIdParser<ReservationId>();
export const parseEvidenceId = makeIdParser<EvidenceId>();
export const parseDeliverableId = makeIdParser<DeliverableId>();
export const parseEvaluationId = makeIdParser<EvaluationId>();
export const parseAdvisoryId = makeIdParser<AdvisoryId>();
export const parsePolicyViolationId = makeIdParser<PolicyViolationId>();

export function parseUtcTimestamp(value: unknown): UtcTimestamp | null {
  return isValidUtcTimestamp(value) ? value : null;
}

function normalizeUtcForOrder(ts: UtcTimestamp): string {
  const dot = ts.indexOf(".");
  if (dot === -1) return `${ts.slice(0, -1)}.000000Z`;
  return `${ts.slice(0, dot)}.${ts.slice(dot + 1, -1).padEnd(6, "0")}Z`;
}

/**
 * Exact microsecond-order comparison for validated ISO-8601 UTC timestamps.
 * Prevents fractional-second lexicographical bugs (e.g. `.500Z` vs `Z`).
 */
export function compareUtcTimestamps(a: UtcTimestamp, b: UtcTimestamp): -1 | 0 | 1 {
  const na = normalizeUtcForOrder(a);
  const nb = normalizeUtcForOrder(b);
  return na < nb ? -1 : na > nb ? 1 : 0;
}
