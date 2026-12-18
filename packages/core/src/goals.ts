import type { ToolCallRequest } from "./replay.js";

// Sources describe what the host can verify. A model can select metrics but
// cannot invent their values, scope, aggregation or direction.
export interface GoalSource {
  readonly id: string;
  readonly label: string;
  readonly tools?: readonly (Pick<ToolCallRequest, "tool" | "scope" | "effect"> & {
    readonly description?: string;
    readonly inputSchema?: string;
    readonly costMicroUsd?: number;
    /** Host-verified read-only report. Pins the grader and execution environment. */
    readonly reportVersion?: string;
  })[];
  readonly metrics: Readonly<
    Record<
      string,
      {
        readonly label: string;
        readonly unit: string;
        readonly direction: "higher" | "lower";
        readonly aggregate: "mean" | "median";
      }
    >
  >;
}

export interface GoalSample {
  readonly id: string;
  readonly label: string;
  readonly href?: string;
  readonly at: number;
  readonly values: Readonly<Record<string, number>>;
}

export interface GoalProposal {
  readonly metric: string;
  readonly target: number;
  readonly guard: string;
  readonly guardTarget: number;
  readonly sampleSize: number;
  readonly intervalHours: number;
  readonly rationale: string;
}

export interface GoalReading {
  readonly observedAt: number;
  readonly value: number | null;
  readonly guardValue: number | null;
  readonly evidence: readonly Pick<GoalSample, "id" | "label" | "href">[];
  readonly finding?: string;
}

export type GoalState = "draft" | "active" | "paused" | "cancelling" | "closed";
export type GoalHealth = "unknown" | "on_track" | "at_risk" | "guard_breached";

export interface GoalTask {
  readonly id: number;
  readonly parent: number | null;
  readonly objective: string;
  readonly result: string | null;
  readonly status: "ready" | "waiting" | "running" | "done" | "blocked" | "cancelled";
}

// A reading is an observation. Prose is advice. Only the numeric prediction
// can be checked by a later, independently measured reading.
export interface GoalLesson {
  readonly seq: number;
  readonly reading: number;
  readonly learnedAt: number;
  readonly kind: "hypothesis" | "procedure";
  readonly text: string;
  readonly forecast?: { readonly metric: string; readonly value: number };
  readonly checked?: { readonly reading: number; readonly actual: number };
  readonly shared: boolean;
}

export interface CrewAudience {
  readonly memberIds: readonly string[];
  readonly teams: readonly string[];
  readonly everyone?: boolean;
}

export interface Goal {
  readonly owner?: string;
  readonly viewers?: CrewAudience;
  readonly editors?: CrewAudience;
  readonly responsibilities?: readonly {
    readonly principal: string;
    readonly objective: string;
    readonly when: "metric" | "guard" | "change";
  }[];
  readonly lessons?: readonly GoalLesson[];
  readonly tasks?: readonly GoalTask[];
  readonly id: string;
  readonly objective: string;
  readonly source: GoalSource | null;
  readonly revision: number;
  readonly state: GoalState;
  readonly health: GoalHealth;
  readonly proposal: GoalProposal | null;
  /** First is the baseline. Subsequent entries are distinct evidence windows, oldest first. */
  readonly readings: readonly (GoalReading & { readonly seq: number })[];
  readonly blocker?: string;
  readonly checkedAt?: number;
  readonly nextCheckAt?: number;
  readonly budgetMicroUsd: number;
  readonly spentMicroUsd: number;
  readonly heldMicroUsd: number;
}

export const goalActions = [
  "approve",
  "revise",
  "steer",
  "check",
  "pause",
  "resume",
  "cancel",
] as const;
export type GoalAction = (typeof goalActions)[number];
export const GOAL_BUDGET_MICRO_USD = 5_000_000;
export const TURN_BUDGET_MICRO_USD = 1_000_000;

export function isGoalBudget(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= TURN_BUDGET_MICRO_USD;
}

export function parseGoalBudgetUsd(text: string): number | undefined {
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return undefined;
  const [whole, fraction = ""] = text.split(".");
  // Convert decimal digits directly so a floating-point round trip cannot change the approval.
  const amount = Number(`${whole}${fraction.padEnd(6, "0")}`);
  return isGoalBudget(amount) ? amount : undefined;
}

// From the donor's operational transitions. Measurement never changes lifecycle.
const transitions: Readonly<Record<GoalState, readonly GoalState[]>> = {
  draft: ["active", "cancelling", "closed"],
  active: ["paused", "cancelling", "closed"],
  paused: ["active", "cancelling", "closed"],
  cancelling: ["closed"],
  closed: [],
};

export function canTransitionGoal(from: GoalState, to: GoalState): boolean {
  return transitions[from].includes(to);
}

function validMeasurement(source: GoalSource, key: unknown, value: unknown): key is string {
  return (
    typeof key === "string" &&
    Object.hasOwn(source.metrics, key) &&
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    (source.metrics[key]?.unit !== "%" || value <= 100)
  );
}

export function measure(source: GoalSource, key: string, samples: readonly GoalSample[]) {
  const metric = source.metrics[key];
  if (!metric || !samples.length) return null;
  const values: number[] = [];
  for (const sample of samples) {
    const value = sample.values[key];
    if (value === undefined || !validMeasurement(source, key, value)) return null;
    values.push(value);
  }
  if (metric.aggregate === "mean")
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  values.sort((a, b) => a - b);
  const mid = values.length / 2;
  return ((values[Math.floor(mid)] ?? 0) + (values[Math.ceil(mid) - 1] ?? 0)) / 2;
}

export function evaluateGoal(
  source: GoalSource,
  proposal: GoalProposal,
  samples: readonly GoalSample[],
): GoalReading {
  const window = samples.slice(0, proposal.sampleSize);
  const complete =
    window.length === proposal.sampleSize &&
    new Set(window.map((s) => s.id)).size === window.length;
  return {
    observedAt: Math.max(0, ...window.map((s) => s.at)),
    evidence: window.map(({ id, label, href }) => ({ id, label, ...(href ? { href } : {}) })),
    value: complete ? measure(source, proposal.metric, window) : null,
    guardValue: complete ? measure(source, proposal.guard, window) : null,
  };
}

export function goalHealth(
  source: GoalSource,
  proposal: GoalProposal,
  reading: GoalReading,
  checkedAt: number,
  now: number,
): GoalHealth {
  if (
    now < checkedAt ||
    now - reading.observedAt >= proposal.intervalHours * 3_600_000 ||
    reading.observedAt > checkedAt ||
    new Set(reading.evidence.map((item) => item.id)).size !== proposal.sampleSize ||
    reading.evidence.length !== proposal.sampleSize
  )
    return "unknown";
  const meets = (key: string, value: number, threshold: number) =>
    source.metrics[key]?.direction === "higher" ? value >= threshold : value <= threshold;
  if (reading.guardValue === null || !validMeasurement(source, proposal.guard, reading.guardValue))
    return "unknown";
  if (!meets(proposal.guard, reading.guardValue, proposal.guardTarget)) return "guard_breached";
  if (reading.value === null || !validMeasurement(source, proposal.metric, reading.value))
    return "unknown";
  return meets(proposal.metric, reading.value, proposal.target) ? "on_track" : "at_risk";
}

export function parseGoalProposal(source: GoalSource, input: unknown): GoalProposal | null {
  if (!input || typeof input !== "object") return null;
  const { metric, target, guard, guardTarget, sampleSize, intervalHours, rationale } =
    input as Record<string, unknown>;
  if (
    !validMeasurement(source, metric, target) ||
    !validMeasurement(source, guard, guardTarget) ||
    metric === guard ||
    typeof target !== "number" ||
    typeof guardTarget !== "number" ||
    typeof sampleSize !== "number" ||
    !Number.isInteger(sampleSize) ||
    sampleSize < 2 ||
    sampleSize > 50 ||
    typeof intervalHours !== "number" ||
    !Number.isInteger(intervalHours) ||
    intervalHours < 1 ||
    intervalHours > 168 ||
    typeof rationale !== "string" ||
    !rationale.trim() ||
    rationale.length > 1200
  )
    return null;
  return { metric, target, guard, guardTarget, sampleSize, intervalHours, rationale };
}
