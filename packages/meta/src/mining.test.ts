import type { SessionRecord, ToolScope, TraceEvent } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { mineReplayCases } from "./mining.js";

const CREW = "crew_a";

function toolCall(seq: number, tool: string, scope: ToolScope = "service"): TraceEvent {
  return {
    seq,
    atMs: 1_000 + seq,
    kind: "tool_call",
    tool,
    effect: "read",
    scope,
    args: {},
    result: { ok: true },
    provenance: [],
  };
}

function session(
  sessionId: string,
  overrides: Partial<SessionRecord> & { tools?: readonly string[] } = {},
): SessionRecord {
  const { tools = ["github.listIssues"], ...rest } = overrides;
  return {
    sessionId,
    crewId: CREW,
    configVersion: "v1",
    startedAtMs: 1_000,
    mode: "live",
    scope: "service",
    events: tools.map((tool, i) => toolCall(i + 1, tool)),
    outcome: { passed: true, primaryScore: 1, counterMetric: 0, summary: `ok ${sessionId}` },
    ...rest,
  };
}

function failing(
  sessionId: string,
  tools: readonly string[] = ["slack.postMessage"],
): SessionRecord {
  return session(sessionId, {
    tools,
    outcome: { passed: false, primaryScore: 0, counterMetric: 1 },
  });
}

describe("mineReplayCases", () => {
  it("returns no cases when there are no sessions", () => {
    expect(mineReplayCases({ crewId: CREW, sessions: [] })).toEqual([]);
  });

  it("excludes personal-scope sessions by default and includes them when allowed", () => {
    const sessions: SessionRecord[] = [
      failing("s_service"),
      { ...failing("s_personal"), scope: "personal" },
    ];

    const denied = mineReplayCases({ crewId: CREW, sessions });
    expect(denied.map((c) => c.sourceSessionId)).toEqual(["s_service"]);

    const allowed = mineReplayCases({ crewId: CREW, sessions, allowPersonalRecordings: true });
    expect(allowed.map((c) => c.sourceSessionId).sort()).toEqual(["s_personal", "s_service"]);
  });

  it("ignores sessions from other crews and replay-mode sessions", () => {
    const sessions: SessionRecord[] = [
      failing("s_live"),
      { ...failing("s_other_crew"), crewId: "crew_b" },
      { ...failing("s_replay"), mode: "replay" },
    ];
    const cases = mineReplayCases({ crewId: CREW, sessions });
    expect(cases.map((c) => c.sourceSessionId)).toEqual(["s_live"]);
  });

  it("builds a target case from explicit feedback and keeps its metadata", () => {
    const cases = mineReplayCases({
      crewId: CREW,
      sessions: [session("s1")],
      feedback: [
        {
          sessionId: "s1",
          forkEventSeq: 2,
          origin: "inbox_feedback",
          title: "Wrong channel",
          expectedOutcome: "Post in #eng",
          linkedInboxItemId: "inbox_9",
        },
      ],
    });

    expect(cases.find((c) => c.role === "target")).toMatchObject({
      id: "target_s1",
      crewId: CREW,
      role: "target",
      title: "Wrong channel",
      sourceSessionId: "s1",
      forkEventSeq: 2,
      origin: "inbox_feedback",
      expectedOutcome: "Post in #eng",
      baselinePassed: false,
      linkedInboxItemId: "inbox_9",
    });
  });

  it("omits linkedInboxItemId when the feedback has none", () => {
    const cases = mineReplayCases({
      crewId: CREW,
      sessions: [session("s1")],
      feedback: [{ sessionId: "s1", origin: "refining", title: "t", expectedOutcome: "e" }],
    });
    expect(cases[0]).toBeDefined();
    expect(cases[0]).not.toHaveProperty("linkedInboxItemId");
  });

  it("skips feedback pointing at missing or privacy-excluded sessions", () => {
    const personal: SessionRecord = { ...session("s_personal"), scope: "personal" };
    const cases = mineReplayCases({
      crewId: CREW,
      sessions: [personal],
      feedback: [
        { sessionId: "missing", origin: "inbox_feedback", title: "a", expectedOutcome: "b" },
        { sessionId: "s_personal", origin: "inbox_feedback", title: "c", expectedOutcome: "d" },
      ],
    });
    expect(cases).toEqual([]);
  });

  it("turns failing sessions into outcome_anomaly targets with a fallback title", () => {
    const withSummary: SessionRecord = {
      ...failing("s_sum"),
      outcome: { passed: false, primaryScore: 0, counterMetric: 1, summary: "Bad post" },
    };
    const cases = mineReplayCases({ crewId: CREW, sessions: [failing("s_plain"), withSummary] });

    expect(cases.find((c) => c.id === "target_s_plain")).toMatchObject({
      role: "target",
      origin: "outcome_anomaly",
      title: "Failing session s_plain",
      baselinePassed: false,
      expectedOutcome: "Resolve failure without violating guardrails",
    });
    expect(cases.find((c) => c.id === "target_s_sum")?.title).toBe("Bad post");
  });

  it("does not duplicate a failing session already matched by feedback", () => {
    const cases = mineReplayCases({
      crewId: CREW,
      sessions: [failing("s1")],
      feedback: [{ sessionId: "s1", origin: "inbox_feedback", title: "t", expectedOutcome: "e" }],
    });
    expect(cases.filter((c) => c.sourceSessionId === "s1")).toHaveLength(1);
    expect(cases[0]?.origin).toBe("inbox_feedback");
  });

  it("adds guard cases only for passing sessions that overlap the target tools", () => {
    const cases = mineReplayCases({
      crewId: CREW,
      sessions: [
        failing("s_fail", ["slack.postMessage"]),
        session("s_overlap", { tools: ["slack.postMessage", "github.listIssues"] }),
        session("s_unrelated", { tools: ["github.listIssues"] }),
      ],
    });

    const guards = cases.filter((c) => c.role === "guard");
    expect(guards.map((g) => g.sourceSessionId)).toEqual(["s_overlap"]);
    expect(guards[0]).toMatchObject({
      id: "guard_s_overlap",
      origin: "history_guard",
      baselinePassed: true,
      title: "ok s_overlap",
      expectedOutcome: "ok s_overlap",
    });
  });

  it("uses changedTools to select guard cases even without target sessions", () => {
    const cases = mineReplayCases({
      crewId: CREW,
      changedTools: ["github.listIssues"],
      sessions: [
        session("s_hit", { tools: ["github.listIssues"] }),
        session("s_miss", { tools: ["slack.postMessage"] }),
      ],
    });
    expect(cases.map((c) => c.id)).toEqual(["guard_s_hit"]);
  });

  it("falls back to generic guard titles when a passing session has no summary", () => {
    const bare: SessionRecord = {
      ...session("s_bare"),
      outcome: { passed: true, primaryScore: 1, counterMetric: 0 },
    };
    const cases = mineReplayCases({
      crewId: CREW,
      changedTools: ["github.listIssues"],
      sessions: [bare],
    });
    expect(cases[0]).toMatchObject({
      title: "Preserve passing session s_bare",
      expectedOutcome: "Preserve original passing outcome",
    });
  });

  it("never turns failing sessions into guards", () => {
    const cases = mineReplayCases({
      crewId: CREW,
      changedTools: ["slack.postMessage"],
      sessions: [failing("s_fail")],
    });
    expect(cases.map((c) => c.role)).toEqual(["target"]);
  });

  it("caps guard cases at maxGuardCases", () => {
    const sessions = ["a", "b", "c", "d"].map((id) => session(`s_${id}`));
    const cases = mineReplayCases({
      crewId: CREW,
      changedTools: ["github.listIssues"],
      maxGuardCases: 2,
      sessions,
    });
    expect(cases.filter((c) => c.role === "guard")).toHaveLength(2);
  });

  it("defaults the guard cap to 12", () => {
    const sessions = Array.from({ length: 20 }, (_, i) => session(`s_${i}`));
    const cases = mineReplayCases({
      crewId: CREW,
      changedTools: ["github.listIssues"],
      sessions,
    });
    expect(cases.filter((c) => c.role === "guard")).toHaveLength(12);
  });
});
