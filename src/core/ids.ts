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

export function parseGoalId(value: unknown): GoalId | null {
  return isValidId(value) ? (value as GoalId) : null;
}

export function parsePrincipalId(value: unknown): PrincipalId | null {
  return isValidId(value) ? (value as PrincipalId) : null;
}

export function parseGrantId(value: unknown): GrantId | null {
  return isValidId(value) ? (value as GrantId) : null;
}

export function parseInvocationId(value: unknown): InvocationId | null {
  return isValidId(value) ? (value as InvocationId) : null;
}

export function parseOperationId(value: unknown): OperationId | null {
  return isValidId(value) ? (value as OperationId) : null;
}

export function parseReservationId(value: unknown): ReservationId | null {
  return isValidId(value) ? (value as ReservationId) : null;
}

export function parseEvidenceId(value: unknown): EvidenceId | null {
  return isValidId(value) ? (value as EvidenceId) : null;
}

export function parseDeliverableId(value: unknown): DeliverableId | null {
  return isValidId(value) ? (value as DeliverableId) : null;
}

export function parseEvaluationId(value: unknown): EvaluationId | null {
  return isValidId(value) ? (value as EvaluationId) : null;
}

export function parseUtcTimestamp(value: unknown): UtcTimestamp | null {
  return isValidUtcTimestamp(value) ? value : null;
}
