import type { MockHoldoutReport, ReplayCase, ReplayCaseOrigin, SessionRecord } from "@horizon/core";
import { type CounterfactualWorld, type PerToolMock, createCounterfactualWorld } from "./world.js";

export interface FeedbackMatchInput {
  readonly sessionId: string;
  readonly forkEventSeq?: number;
  readonly origin: ReplayCaseOrigin;
  readonly title: string;
  readonly expectedOutcome: string;
  readonly linkedInboxItemId?: string;
}

export interface MineReplayCasesOptions {
  readonly crewId: string;
  readonly sessions: readonly SessionRecord[];
  readonly feedback?: readonly FeedbackMatchInput[];
  readonly changedTools?: readonly string[];
  /** Hard privacy floor (ADR 0004): excludes `scope: "personal"` sessions unless explicitly allowed. */
  readonly allowPersonalRecordings?: boolean;
  readonly maxGuardCases?: number;
}

/**
 * Mines Target cases (from feedback & failing sessions) and Guard cases (passing historical
 * sessions touching overlapping tools) while strictly respecting personal-scope boundaries.
 */
export function mineReplayCases(options: MineReplayCasesOptions): readonly ReplayCase[] {
  const allowPersonal = options.allowPersonalRecordings ?? false;
  const maxGuards = options.maxGuardCases ?? 12;
  const eligible = options.sessions.filter(
    (s) =>
      s.crewId === options.crewId && s.mode === "live" && (allowPersonal || s.scope !== "personal"),
  );
  const byId = new Map<string, SessionRecord>(eligible.map((s) => [s.sessionId, s]));
  const cases: ReplayCase[] = [];
  const targetSessionIds = new Set<string>();

  // 1. Explicit human feedback / outcome anomaly matches -> target cases
  for (const fb of options.feedback ?? []) {
    const session = byId.get(fb.sessionId);
    if (!session) {
      continue; // skipped if missing or excluded by personal-scope privacy rule
    }
    targetSessionIds.add(session.sessionId);
    cases.push({
      id: `target_${session.sessionId}`,
      crewId: options.crewId,
      role: "target",
      title: fb.title,
      sourceSessionId: session.sessionId,
      forkEventSeq: fb.forkEventSeq ?? firstActionSeq(session),
      origin: fb.origin,
      expectedOutcome: fb.expectedOutcome,
      baselinePassed: false,
      ...(fb.linkedInboxItemId ? { linkedInboxItemId: fb.linkedInboxItemId } : {}),
    });
  }

  // 2. Recorded failing sessions not yet matched by explicit feedback -> target cases
  for (const session of eligible) {
    if (targetSessionIds.has(session.sessionId) || session.outcome?.passed !== false) {
      continue;
    }
    targetSessionIds.add(session.sessionId);
    cases.push({
      id: `target_${session.sessionId}`,
      crewId: options.crewId,
      role: "target",
      title: session.outcome.summary ?? `Failing session ${session.sessionId}`,
      sourceSessionId: session.sessionId,
      forkEventSeq: firstActionSeq(session),
      origin: "outcome_anomaly",
      expectedOutcome: "Resolve failure without violating guardrails",
      baselinePassed: false,
    });
  }

  // 3. Passing historical sessions touching overlapping tools -> guard cases
  const targetTools = new Set<string>(options.changedTools ?? []);
  for (const sid of targetSessionIds) {
    const s = byId.get(sid);
    for (const evt of s?.events ?? []) {
      if (evt.kind === "tool_call") {
        targetTools.add(evt.tool);
      }
    }
  }

  let guardsAdded = 0;
  for (const session of eligible) {
    if (guardsAdded >= maxGuards) {
      break;
    }
    if (targetSessionIds.has(session.sessionId) || session.outcome?.passed !== true) {
      continue;
    }
    const touchesOverlap =
      targetTools.size === 0 ||
      session.events.some((e) => e.kind === "tool_call" && targetTools.has(e.tool));
    if (!touchesOverlap) {
      continue;
    }
    guardsAdded += 1;
    cases.push({
      id: `guard_${session.sessionId}`,
      crewId: options.crewId,
      role: "guard",
      title: session.outcome.summary ?? `Preserve passing session ${session.sessionId}`,
      sourceSessionId: session.sessionId,
      forkEventSeq: firstActionSeq(session),
      origin: "history_guard",
      expectedOutcome: session.outcome.summary ?? "Preserve original passing outcome",
      baselinePassed: true,
    });
  }

  return cases;
}

export interface MockHoldoutOptions {
  readonly sessions: readonly SessionRecord[];
  readonly allowPersonalRecordings?: boolean;
  readonly toolMock?: PerToolMock;
  readonly createWorld?: (prefixSession: SessionRecord) => CounterfactualWorld;
  readonly measuredAtMs?: number;
}

/**
 * Non-deterministic local execution and delegated worker tools (`sandbox.*`, `fleet.*`)
 * whose raw stdout or subagent prose cannot be predicted by an LLM mock without executing
 * the real workspace environment. Excluded from mock-field holdout accuracy scoring.
 */
export function isUnmockableExecutionTool(tool: string): boolean {
  const lower = tool.trim().toLowerCase();
  return lower.startsWith("sandbox.") || lower.startsWith("fleet.");
}

function isEphemeralLocalTool(tool: string): boolean {
  const lower = tool.trim().toLowerCase();
  return lower.startsWith("workspace.") || lower.startsWith("web.") || lower.startsWith("crew.");
}

/**
 * Holdout accuracy test for mocks (ADR 0004):
 * Splits each real production session in half, seeds the mock with the first half,
 * and scores its answers against the real recorded second half.
 * Skips unmockable execution tools (`sandbox.*`, `fleet.*`) so coding/delegation traces
 * do not falsely tank holdout accuracy while structured connector reads stay strictly gated.
 */
export async function runMockHoldoutTest(options: MockHoldoutOptions): Promise<MockHoldoutReport> {
  const allowPersonal = options.allowPersonalRecordings ?? false;
  const eligible = options.sessions.filter((s) => {
    if (s.mode !== "live" || (!allowPersonal && s.scope === "personal")) {
      return false;
    }
    const readCount = s.events.filter(
      (e) => e.kind === "tool_call" && e.effect === "read" && !isUnmockableExecutionTool(e.tool),
    ).length;
    return readCount >= 2;
  });

  let sessionsTested = 0;
  let totalFields = 0;
  let matchedFields = 0;
  let timingChecks = 0;
  let timingHits = 0;

  for (let idx = 0; idx < eligible.length; idx += 1) {
    const session = eligible[idx];
    if (!session) {
      continue;
    }
    const mid = Math.floor(session.events.length / 2);
    const prefixEvents = session.events.slice(0, mid);
    const heldOutEvents = session.events.slice(mid);
    const prefixSession: SessionRecord = { ...session, events: prefixEvents };
    const priorSessions = eligible.slice(0, idx);
    const seededSessions = [...priorSessions, prefixSession];
    const seenTools = new Set(
      seededSessions.flatMap((s) =>
        s.events.flatMap((e) =>
          e.kind === "tool_call" && e.effect === "read" && !isUnmockableExecutionTool(e.tool)
            ? [e.tool]
            : [],
        ),
      ),
    );

    const world = options.createWorld
      ? options.createWorld(prefixSession)
      : createCounterfactualWorld({
          startMs: heldOutEvents[0]?.atMs ?? session.startedAtMs,
          crewId: session.crewId,
          configVersion: session.configVersion,
          initialState: {},
          recordedSessions: seededSessions,
          allowPersonalRecordings: allowPersonal,
          ...(options.toolMock ? { toolMock: options.toolMock } : {}),
        });

    let evaluatedInSession = false;
    for (const evt of heldOutEvents) {
      if (evt.kind === "tool_call" && evt.effect === "read") {
        if (evt.scope === "personal" && !allowPersonal) {
          continue;
        }
        if (isUnmockableExecutionTool(evt.tool)) {
          continue;
        }
        if (!options.toolMock && !seenTools.has(evt.tool)) {
          continue;
        }
        const res = await world.callTool({
          tool: evt.tool,
          effect: "read",
          scope: evt.scope,
          args: evt.args,
        });
        // Skip ungrounded cold-start or ephemeral workspace/web inferred reads where the
        // simulator had no matching cassette/overlay/evidence.
        if (
          res.mockAnswer.resolutionTier === "inferred" &&
          (!seenTools.has(evt.tool) || isEphemeralLocalTool(evt.tool))
        ) {
          continue;
        }
        evaluatedInSession = true;
        const score = compareLeafFields(evt.result, res.mockAnswer.value);
        totalFields += score.total;
        matchedFields += score.matched;
      } else if (evt.kind === "inbound_trigger") {
        timingChecks += 1;
        const delta = Math.abs(world.nowMs() - evt.atMs);
        if (delta <= 24 * 60 * 60 * 1000) {
          timingHits += 1;
        }
      }
    }

    if (evaluatedInSession) {
      sessionsTested += 1;
    }
  }

  return {
    sessionsTested,
    fieldAccuracy: totalFields > 0 ? matchedFields / totalFields : 1,
    eventTimingAccuracy: timingChecks > 0 ? timingHits / timingChecks : 1,
    measuredAtMs: options.measuredAtMs ?? 0,
  };
}

function firstActionSeq(session: SessionRecord): number {
  const firstTool = session.events.find((e) => e.kind === "tool_call");
  return firstTool?.seq ?? session.events[0]?.seq ?? 0;
}

function tokenJaccard(a: string, b: string): number {
  const tokens = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .split(/\W+/)
        .filter((t) => t.length >= 2),
    );
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 && tb.size === 0) {
    return 1;
  }
  if (ta.size === 0 || tb.size === 0) {
    return 0;
  }
  let inter = 0;
  for (const t of ta) {
    if (tb.has(t)) {
      inter += 1;
    }
  }
  return inter / (ta.size + tb.size - inter);
}

function compareLeafFields(
  expected: unknown,
  actual: unknown,
): { readonly total: number; readonly matched: number } {
  if (expected === null || typeof expected !== "object") {
    if (Object.is(expected, actual)) {
      return { total: 1, matched: 1 };
    }
    if (typeof expected === "string" && typeof actual === "string") {
      const isLongText = expected.length > 80 || expected.includes("\n") || actual.includes("\n");
      if (isLongText) {
        return { total: 1, matched: tokenJaccard(expected, actual) };
      }
    }
    return { total: 1, matched: 0 };
  }
  if (Array.isArray(expected)) {
    const actualArr = Array.isArray(actual) ? actual : [];
    let total = 0;
    let matched = 0;
    for (let i = 0; i < expected.length; i += 1) {
      const sub = compareLeafFields(expected[i], actualArr[i]);
      total += sub.total;
      matched += sub.matched;
    }
    return { total: Math.max(1, total), matched };
  }
  const expRec = expected as Record<string, unknown>;
  const actRec =
    actual && typeof actual === "object" && !Array.isArray(actual)
      ? (actual as Record<string, unknown>)
      : {};
  const keys = Object.keys(expRec);
  if (keys.length === 0) {
    return { total: 1, matched: Object.keys(actRec).length === 0 ? 1 : 0 };
  }
  let total = 0;
  let matched = 0;
  for (const k of keys) {
    const sub = compareLeafFields(expRec[k], actRec[k]);
    total += sub.total;
    matched += sub.matched;
  }
  return { total, matched };
}
