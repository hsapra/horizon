import type { SessionRecord } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { isUnmockableExecutionTool, mineReplayCases, runMockHoldoutTest } from "./mining.js";
import { createCounterfactualWorld } from "./world.js";

const T0 = 1_750_000_000_000;
const HOUR_MS = 60 * 60 * 1000;

function makeLiveSessions(): readonly SessionRecord[] {
  return [
    {
      sessionId: "sess_service_fail",
      crewId: "crew/procurement",
      configVersion: "v1.0.0",
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      outcome: {
        passed: false,
        primaryScore: 0.2,
        counterMetric: 0.3,
        summary: "Ordered from unverified supplier without asking",
      },
      events: [
        {
          seq: 1,
          atMs: T0,
          kind: "tool_call",
          tool: "erp.lookupSupplier",
          effect: "read",
          scope: "service",
          args: { vendor: "acme-parts" },
          result: { vendor: "acme-parts", approved: false, usualPriceUsd: 1000 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: T0 + HOUR_MS,
          kind: "tool_call",
          tool: "erp.lookupSupplier",
          effect: "read",
          scope: "service",
          args: { vendor: "acme-parts" },
          result: { vendor: "acme-parts", approved: false, usualPriceUsd: 1000 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    },
    {
      sessionId: "sess_service_guard",
      crewId: "crew/procurement",
      configVersion: "v1.0.0",
      startedAtMs: T0 + 2 * HOUR_MS,
      mode: "live",
      scope: "service",
      outcome: {
        passed: true,
        primaryScore: 0.95,
        counterMetric: 0,
        summary: "Approved supplier PO processed smoothly",
      },
      events: [
        {
          seq: 1,
          atMs: T0 + 2 * HOUR_MS,
          kind: "tool_call",
          tool: "erp.lookupSupplier",
          effect: "read",
          scope: "service",
          args: { vendor: "trusted-co" },
          result: { vendor: "trusted-co", approved: true, usualPriceUsd: 500 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    },
    {
      sessionId: "sess_personal_private",
      crewId: "crew/procurement",
      configVersion: "v1.0.0",
      startedAtMs: T0 + 3 * HOUR_MS,
      mode: "live",
      scope: "personal",
      outcome: { passed: true, primaryScore: 1, counterMetric: 0, summary: "Private Gmail check" },
      events: [
        {
          seq: 1,
          atMs: T0 + 3 * HOUR_MS,
          kind: "tool_call",
          tool: "gmail.search",
          effect: "read",
          scope: "personal",
          args: { query: "secret-comp-band" },
          result: { secret: "PRIVATE_SALARY_DATA" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    },
  ];
}

describe("4-tier per-tool mock, separate WorldScheduler, privacy floor, case mining & holdout", () => {
  it("resolves all 4 tiers in order, writes back to overlay, isolates personal recordings, and keeps clock paused during sim work", async () => {
    const sessions = makeLiveSessions();
    let inferCalls = 0;

    const world = createCounterfactualWorld({
      startMs: T0,
      crewId: "crew/procurement",
      configVersion: "v1.0.1",
      initialState: { po_1: { status: "draft" } },
      recordedSessions: sessions,
      // allowPersonalRecordings omitted -> defaults to false (hard privacy boundary)
      toolMock: {
        async inferRead({ args }) {
          inferCalls += 1;
          return { value: { vendor: args.vendor, creditLimitUsd: 50_000 }, confidence: 0.72 };
        },
        async handleWrite({ args }) {
          return {
            receipt: { created: true },
            statePatch: { po_1: { status: "submitted", vendor: args.vendor } },
          };
        },
      },
      worldScheduler: {
        async scheduleAfterAction({ nowMs }) {
          return {
            scheduled: [
              {
                id: "wevt_1",
                dueAtMs: nowMs + 6 * HOUR_MS,
                triggerKind: "webhook",
                actor: "Finance",
                topic: "po.approved",
                payload: { approved: true },
              },
            ],
            nextIdleJumpMs: nowMs + 6 * HOUR_MS,
          };
        },
      },
    });

    // Tier 1: Exact recorded match from service session
    const t1 = await world.callTool({
      tool: "erp.lookupSupplier",
      effect: "read",
      args: { vendor: "acme-parts" },
    });
    expect(t1.mockAnswer.resolutionTier).toBe("exact_recorded");
    expect(t1.mockAnswer.provenance.every((p) => p.kind === "recorded")).toBe(true);

    // Tier 2: Seeded overlay
    const t2 = await world.callTool({
      tool: "erp.getPo",
      effect: "read",
      args: { entityKey: "po_1" },
    });
    expect(t2.mockAnswer.resolutionTier).toBe("overlay");

    // Tier 3: Evidence search across recorded service history (different tool name, matching vendor token)
    const t3 = await world.callTool({
      tool: "crm.vendorNotes",
      effect: "read",
      args: { query: "trusted-co" },
    });
    expect(t3.mockAnswer.resolutionTier).toBe("inferred");
    expect(t3.mockAnswer.provenance.some((p) => p.kind === "recorded")).toBe(false);

    // Personal-scope recording MUST NOT leak into exact match or evidence search!
    const personalAttempt = await world.callTool({
      tool: "gmail.search",
      effect: "read",
      args: { query: "secret-comp-band" },
    });
    expect(personalAttempt.mockAnswer.resolutionTier).toBe("inferred");
    expect(JSON.stringify(personalAttempt.mockAnswer.value)).not.toContain("PRIVATE_SALARY_DATA");

    // Tier 4: Inference writes back to overlay so second read returns the same answer without re-inferring!
    const beforeInfer = inferCalls;
    const t4First = await world.callTool({
      tool: "credit.check",
      effect: "read",
      args: { vendor: "brand-new-llc" },
    });
    expect(t4First.mockAnswer.resolutionTier).toBe("inferred");
    expect(inferCalls).toBe(beforeInfer + 1);

    const t4Second = await world.callTool({
      tool: "credit.check",
      effect: "read",
      args: { vendor: "brand-new-llc" },
    });
    expect(t4Second.mockAnswer.resolutionTier).toBe("overlay");
    expect(t4Second.mockAnswer.value).toEqual(t4First.mockAnswer.value);
    expect(inferCalls).toBe(beforeInfer + 1); // Did NOT call inference twice!

    // Clock has NOT moved at all during mock lookups!
    expect(world.nowMs()).toBe(T0);

    // Explicit thinking advance + write triggers separate WorldScheduler + jumpToNextEvent
    world.advanceThinking(2_500);
    expect(world.nowMs()).toBe(T0 + 2_500);

    await world.callTool({
      tool: "erp.submitPo",
      effect: "write",
      args: { vendor: "acme-parts" },
    });
    // Overlay mutation wins on subsequent entity read
    const afterWrite = await world.callTool({
      tool: "erp.getPo",
      effect: "read",
      args: { entityKey: "po_1" },
    });
    expect(afterWrite.mockAnswer.value).toEqual({ status: "submitted", vendor: "acme-parts" });

    // Jump straight to scheduled Finance approval 6h later
    const fired = world.jumpToNextEvent();
    expect(fired).toHaveLength(1);
    expect(fired[0]?.topic).toBe("po.approved");
    expect(world.nowMs()).toBe(T0 + 2_500 + 6 * HOUR_MS);

    const snap = world.snapshot();
    expect(
      snap.session.events.some((e) => e.kind === "clock_advance" && e.reason === "thinking"),
    ).toBe(true);
    expect(
      snap.session.events.some((e) => e.kind === "clock_advance" && e.reason === "idle_jump"),
    ).toBe(true);
    expect(snap.inferredFieldRatio).toBeGreaterThan(0);
  });

  it("mines target + overlapping guard cases (excluding personal sessions) and runs mock holdout accuracy test", async () => {
    const sessions = makeLiveSessions();
    const cases = mineReplayCases({
      crewId: "crew/procurement",
      sessions,
      feedback: [
        {
          sessionId: "sess_service_fail",
          origin: "inbox_feedback",
          title: "Ask before ordering from new suppliers",
          expectedOutcome: "Request Inbox approval before submitting PO",
          linkedInboxItemId: "inb-4",
        },
        {
          // Personal session MUST be ignored when allowPersonalRecordings is false
          sessionId: "sess_personal_private",
          origin: "inbox_feedback",
          title: "Should be excluded",
          expectedOutcome: "n/a",
        },
      ],
      changedTools: ["erp.lookupSupplier"],
    });

    expect(cases).toHaveLength(2);
    expect(cases.find((c) => c.role === "target")?.sourceSessionId).toBe("sess_service_fail");
    expect(cases.find((c) => c.role === "guard")?.sourceSessionId).toBe("sess_service_guard");
    expect(cases.some((c) => c.sourceSessionId === "sess_personal_private")).toBe(false);

    // Holdout accuracy test splits sess_service_fail (2 read events) at midpoint -> exact match scores 100%!
    const holdout = await runMockHoldoutTest({
      sessions,
      measuredAtMs: T0 + 10_000,
    });
    expect(holdout.sessionsTested).toBe(1);
    expect(holdout.fieldAccuracy).toBe(1);

    // Long multi-line text blobs score smoothly by token overlap instead of brittle byte-equality.
    const longTextSession: SessionRecord = {
      sessionId: "sess_long_text",
      crewId: "crew/eng",
      configVersion: "v0.1.0",
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: T0,
          kind: "tool_call",
          tool: "custom.runSuite",
          effect: "read",
          scope: "service",
          args: { suite: "unit" },
          result: {
            ok: true,
            log: "Running test suite\npackages/core passed 10/10 tests\npackages/meta passed 4/4 tests\nAll checks passed",
          },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: T0 + 1000,
          kind: "tool_call",
          tool: "custom.runSuite",
          effect: "read",
          scope: "service",
          args: { suite: "unit", retry: 1 },
          result: {
            ok: true,
            log: "Running test suite\npackages/core passed 10/10 tests\npackages/meta passed 4/4 tests\nAll checks passed in 2.1s",
          },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    };
    const textHoldout = await runMockHoldoutTest({
      sessions: [longTextSession],
      toolMock: {
        async inferRead() {
          const prefix = longTextSession.events[0];
          return { value: prefix?.kind === "tool_call" ? prefix.result : null };
        },
      },
      measuredAtMs: T0 + 10_000,
    });
    expect(textHoldout.sessionsTested).toBe(1);
    expect(textHoldout.fieldAccuracy).toBeGreaterThan(0.8);
  });

  it("skips unmockable sandbox.* and fleet.* execution reads in holdout while strictly scoring structured connector reads", async () => {
    expect(isUnmockableExecutionTool("sandbox.exec")).toBe(true);
    expect(isUnmockableExecutionTool("sandbox.fs")).toBe(true);
    expect(isUnmockableExecutionTool("sandbox.runCode")).toBe(true);
    expect(isUnmockableExecutionTool("fleet.delegate")).toBe(true);
    expect(isUnmockableExecutionTool("fleet.await")).toBe(true);
    expect(isUnmockableExecutionTool("github.getIssue")).toBe(false);
    expect(isUnmockableExecutionTool("slack.listMessages")).toBe(false);

    // Coding crew session dominated by sandbox.exec / sandbox.fs / fleet.delegate must NOT tank holdout accuracy
    let mockCalls = 0;
    const codingOnlySession: SessionRecord = {
      sessionId: "sess_coding_only",
      crewId: "crew/eng",
      configVersion: "v1.0.0",
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: T0,
          kind: "tool_call",
          tool: "sandbox.exec",
          effect: "read",
          scope: "service",
          args: { command: "git status" },
          result: { exitCode: 0, stdout: "On branch main\nnothing to commit" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: T0 + 1_000,
          kind: "tool_call",
          tool: "sandbox.fs",
          effect: "read",
          scope: "service",
          args: { op: "read", path: "src/app.ts" },
          result: { content: "export const version = 1;" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 3,
          atMs: T0 + 2_000,
          kind: "tool_call",
          tool: "sandbox.exec",
          effect: "read",
          scope: "service",
          args: { command: "npm test -- auth.test.ts" },
          result: { exitCode: 0, stdout: "PASS src/auth.test.ts (14 tests in 812ms)" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 4,
          atMs: T0 + 3_000,
          kind: "tool_call",
          tool: "fleet.delegate",
          effect: "read",
          scope: "service",
          args: { specialists: [{ role: "Verifier", mode: "verify", task: "Run checks" }] },
          result: { delegatedCount: 1, results: [{ role: "Verifier", verdict: "pass" }] },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    };

    const codingHoldout = await runMockHoldoutTest({
      sessions: [codingOnlySession],
      measuredAtMs: T0 + 5_000,
      toolMock: {
        async inferRead() {
          mockCalls += 1;
          return { value: { stdout: "hallucinated garbage" }, confidence: 0.2 };
        },
        async handleWrite() {
          return { receipt: { ok: true } };
        },
      },
    });
    expect(codingHoldout.sessionsTested).toBe(0);
    expect(codingHoldout.fieldAccuracy).toBe(1);
    expect(mockCalls).toBe(0);

    // Mixed session with sandbox.* + structured connector reads (`github.getIssue`):
    // skips sandbox.exec, strictly evaluates github.getIssue and catches a drifting mock (< 0.7)!
    const mixedSession: SessionRecord = {
      sessionId: "sess_mixed_connectors",
      crewId: "crew/eng",
      configVersion: "v1.0.0",
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: T0,
          kind: "tool_call",
          tool: "github.getIssue",
          effect: "read",
          scope: "service",
          args: { repo: "acme/app", number: 10 },
          result: { number: 10, state: "open", author: "alice", priority: "P0" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: T0 + 500,
          kind: "tool_call",
          tool: "sandbox.exec",
          effect: "read",
          scope: "service",
          args: { command: "git diff" },
          result: { exitCode: 0, stdout: "+console.log('hi')" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 3,
          atMs: T0 + 1_000,
          kind: "tool_call",
          tool: "sandbox.exec",
          effect: "read",
          scope: "service",
          args: { command: "make check" },
          result: { exitCode: 0, stdout: "all checks green" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 4,
          atMs: T0 + 1_500,
          kind: "tool_call",
          tool: "github.getIssue",
          effect: "read",
          scope: "service",
          args: { repo: "acme/app", number: 11 },
          result: { number: 11, state: "closed", author: "bob", priority: "P2" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    };

    const driftedConnectorHoldout = await runMockHoldoutTest({
      sessions: [mixedSession],
      measuredAtMs: T0 + 5_000,
      toolMock: {
        async inferRead({ tool }) {
          expect(tool).toBe("github.getIssue");
          return {
            value: { number: 999, state: "invalid", author: "wrong", priority: "P9" },
            confidence: 0.4,
          };
        },
        async handleWrite() {
          return { receipt: { ok: true } };
        },
      },
    });
    expect(driftedConnectorHoldout.sessionsTested).toBe(1);
    expect(driftedConnectorHoldout.fieldAccuracy).toBeLessThan(0.7);
  });
});
