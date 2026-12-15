import type { SessionRecord, TraceEvent } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { buildFieldProvenance, indexRecordedHistory, searchHistoryEvidence } from "./overlay.js";

function toolCall(
  seq: number,
  tool: string,
  args: Record<string, unknown>,
  result: unknown,
  opts: { effect?: "read" | "write"; scope?: "service" | "personal" } = {},
): TraceEvent {
  return {
    seq,
    atMs: seq * 10,
    kind: "tool_call",
    tool,
    effect: opts.effect ?? "read",
    scope: opts.scope ?? "service",
    args,
    result,
    provenance: [],
  };
}

function inbound(
  seq: number,
  payload: Record<string, unknown>,
  scope: "service" | "personal" = "service",
): TraceEvent {
  return {
    seq,
    atMs: seq * 10,
    kind: "inbound_trigger",
    triggerKind: "slack",
    actor: "alice",
    topic: "support",
    payload,
    scope,
    provenance: "recorded",
  };
}

function session(
  sessionId: string,
  scope: "service" | "personal",
  events: readonly TraceEvent[],
): SessionRecord {
  return {
    sessionId,
    crewId: "crew-1",
    configVersion: "v1",
    startedAtMs: 0,
    mode: "live",
    scope,
    events,
  };
}

describe("buildFieldProvenance", () => {
  it("tags a root primitive with the root pointer", () => {
    expect(buildFieldProvenance("hello", "recorded")).toStrictEqual([
      { path: "/", kind: "recorded" },
    ]);
  });

  it("tags null as a leaf", () => {
    expect(buildFieldProvenance(null, "inferred")).toStrictEqual([{ path: "/", kind: "inferred" }]);
  });

  it("emits JSON-pointer paths for nested objects and arrays", () => {
    const paths = buildFieldProvenance(
      { account: { status: "open", tags: ["a", "b"] }, n: 1 },
      "overlay",
    ).map((e) => e.path);
    expect(paths).toStrictEqual(["/account/status", "/account/tags/0", "/account/tags/1", "/n"]);
  });

  it("propagates sourceEventSeq and confidence to every leaf", () => {
    const entries = buildFieldProvenance({ a: 1, b: { c: 2 } }, "recorded", {
      sourceEventSeq: 7,
      confidence: 0.5,
    });
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.kind).toBe("recorded");
      expect(entry.sourceEventSeq).toBe(7);
      expect(entry.confidence).toBe(0.5);
    }
  });

  it("keeps falsy-but-defined meta values such as confidence 0 and seq 0", () => {
    const [entry] = buildFieldProvenance("x", "inferred", { sourceEventSeq: 0, confidence: 0 });
    expect(entry).toStrictEqual({
      path: "/",
      kind: "inferred",
      sourceEventSeq: 0,
      confidence: 0,
    });
  });

  it("omits meta keys entirely when meta is not supplied", () => {
    const [entry] = buildFieldProvenance({ a: 1 }, "recorded");
    expect(entry).toStrictEqual({ path: "/a", kind: "recorded" });
    expect(Object.keys(entry ?? {})).not.toContain("sourceEventSeq");
    expect(Object.keys(entry ?? {})).not.toContain("confidence");
  });

  it("tags an empty array with a single entry at its own path", () => {
    expect(buildFieldProvenance({ tags: [] }, "overlay")).toStrictEqual([
      { path: "/tags", kind: "overlay" },
    ]);
    expect(buildFieldProvenance([], "overlay")).toStrictEqual([{ path: "/", kind: "overlay" }]);
  });
});

describe("indexRecordedHistory", () => {
  it("drops personal-scope sessions when personal access is not allowed", () => {
    const sessions = [
      session("s-service", "service", [toolCall(1, "crm.lookup", { id: "1" }, { ok: 1 })]),
      session("s-personal", "personal", [toolCall(1, "mail.read", { id: "9" }, { ok: 2 })]),
    ];
    const { allowedHistory } = indexRecordedHistory(sessions, false);
    expect(allowedHistory).toHaveLength(1);
    expect(allowedHistory[0]).toMatchObject({ tool: "crm.lookup" });
  });

  it("keeps personal-scope sessions when personal access is allowed", () => {
    const sessions = [
      session("s-service", "service", [toolCall(1, "crm.lookup", { id: "1" }, { ok: 1 })]),
      session("s-personal", "personal", [toolCall(1, "mail.read", { id: "9" }, { ok: 2 })]),
    ];
    const { allowedHistory } = indexRecordedHistory(sessions, true);
    expect(allowedHistory.map((e) => (e.kind === "tool_call" ? e.tool : e.kind))).toStrictEqual([
      "crm.lookup",
      "mail.read",
    ]);
  });

  it("drops personal-scope events inside a service session when personal access is not allowed", () => {
    const events = [
      toolCall(1, "crm.lookup", { id: "1" }, { ok: 1 }),
      toolCall(2, "mail.read", { id: "9" }, { ok: 2 }, { scope: "personal" }),
      inbound(3, { text: "private" }, "personal"),
      inbound(4, { text: "public" }, "service"),
    ];
    const blocked = indexRecordedHistory([session("s", "service", events)], false);
    expect(blocked.allowedHistory.map((e) => e.seq)).toStrictEqual([1, 4]);
    expect(blocked.exactReadIndex.size).toBe(1);

    const allowed = indexRecordedHistory([session("s", "service", events)], true);
    expect(allowed.allowedHistory.map((e) => e.seq)).toStrictEqual([1, 2, 3, 4]);
    expect(allowed.exactReadIndex.size).toBe(2);
  });

  it("indexes only read-effect tool calls for exact lookup", () => {
    const events = [
      toolCall(1, "crm.lookup", { id: "1" }, { ok: 1 }, { effect: "read" }),
      toolCall(2, "crm.update", { id: "1" }, { ok: 2 }, { effect: "write" }),
      inbound(3, { text: "hi" }),
    ];
    const { allowedHistory, exactReadIndex } = indexRecordedHistory(
      [session("s", "service", events)],
      false,
    );
    expect(allowedHistory).toHaveLength(3);
    expect(exactReadIndex.size).toBe(1);
    expect([...exactReadIndex.values()]).toStrictEqual([{ result: { ok: 1 }, seq: 1 }]);
  });

  it("lets a later identical read overwrite the earlier recorded result", () => {
    const events = [
      toolCall(1, "crm.lookup", { id: "1" }, { status: "old" }),
      toolCall(2, "crm.lookup", { id: "2" }, { status: "other" }),
      toolCall(3, "crm.lookup", { id: "1" }, { status: "new" }),
    ];
    const { exactReadIndex } = indexRecordedHistory([session("s", "service", events)], false);
    expect(exactReadIndex.size).toBe(2);
    const values = [...exactReadIndex.values()];
    expect(values).toContainEqual({ result: { status: "new" }, seq: 3 });
    expect(values).not.toContainEqual({ result: { status: "old" }, seq: 1 });
  });

  it("returns empty structures for no sessions", () => {
    const { allowedHistory, exactReadIndex } = indexRecordedHistory([], true);
    expect(allowedHistory).toStrictEqual([]);
    expect(exactReadIndex.size).toBe(0);
  });
});

describe("searchHistoryEvidence", () => {
  const history: readonly TraceEvent[] = [
    toolCall(1, "crm.lookup", { email: "Bob@Example.com" }, { name: "Bob", plan: "Pro" }),
    toolCall(2, "crm.lookup", { email: "carol@example.com" }, { name: "Carol", plan: "Free" }),
    toolCall(3, "billing.invoice", {}, { total: 42 }),
    inbound(4, { text: "Please upgrade Bob to Enterprise" }),
  ];

  it("matches string-arg tokens case-insensitively against tool, args and result", () => {
    const hits = searchHistoryEvidence(history, "crm.lookup", { email: "BOB@example.COM" });
    expect(hits.map((h) => h.seq)).toStrictEqual([1]);
    expect(hits[0]).toMatchObject({ tool: "crm.lookup", result: { name: "Bob", plan: "Pro" } });
  });

  it("matches inbound triggers by payload when tokens are present", () => {
    const hits = searchHistoryEvidence(history, "crm.lookup", { name: "enterprise" });
    expect(hits).toStrictEqual([
      {
        actor: "alice",
        topic: "support",
        payload: { text: "Please upgrade Bob to Enterprise" },
        seq: 4,
      },
    ]);
  });

  it("returns a hit for every event that matches any token", () => {
    const hits = searchHistoryEvidence(history, "crm.lookup", { a: "bob", b: "carol" });
    expect(hits.map((h) => h.seq)).toStrictEqual([1, 2, 4]);
  });

  it("falls back to matching by tool name when there are no usable string args", () => {
    const hits = searchHistoryEvidence(history, "crm.lookup", {});
    expect(hits.map((h) => h.seq)).toStrictEqual([1, 2]);
  });

  it("ignores blank, whitespace-only and non-string args when deriving tokens", () => {
    const hits = searchHistoryEvidence(history, "billing.invoice", {
      blank: "",
      spaces: "   ",
      count: 42,
      flag: true,
    });
    expect(hits.map((h) => h.seq)).toStrictEqual([3]);
  });

  it("never matches inbound triggers in tool-name fallback mode", () => {
    const hits = searchHistoryEvidence(history, "billing.invoice", {});
    expect(hits.every((h) => "tool" in h)).toBe(true);
  });

  it("returns no hits when nothing matches", () => {
    expect(
      searchHistoryEvidence(history, "crm.lookup", { email: "zed@nowhere.test" }),
    ).toStrictEqual([]);
    expect(searchHistoryEvidence([], "crm.lookup", { email: "bob" })).toStrictEqual([]);
  });
});
