import type { SessionRecord, TraceEvent } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { buildDelegationTree, eventMatchesAgent } from "./FleetGraph";

function makeSession(events: readonly TraceEvent[]): SessionRecord {
  return {
    sessionId: "sess_1",
    crewId: "crew_1",
    configVersion: "v1",
    startedAtMs: 1_700_000_000_000,
    mode: "live",
    scope: "service",
    events,
    outcome: {
      passed: true,
      primaryScore: 0.95,
      counterMetric: 0,
      summary: "Completed multi-agent verification cycle.",
    },
  };
}

describe("buildDelegationTree", () => {
  it("builds multi-depth hierarchy with long activity and taskPreview preserved", () => {
    const longTask = `Investigate every regression across packages/core and apps/workbench: ${"details ".repeat(40)}`;
    const longSummary = `Verified all 14 suites cleanly with zero layout regressions: ${"evidence ".repeat(50)}`;
    const session = makeSession([
      {
        seq: 1,
        atMs: 1_700_000_000_100,
        kind: "llm_turn",
        model: "claude-opus-4-6",
        durationMs: 420,
        inputTokens: 500,
        outputTokens: 120,
        costUsd: 0.02,
        promptPreview: "Plan workstreams",
        responsePreview: '{"type":"tool_call","tool":"fleet.delegate"}',
      },
      {
        seq: 2,
        atMs: 1_700_000_000_600,
        kind: "worker_status",
        workerId: "w_1_2",
        parentId: "lead",
        role: "Frontend Manager",
        mode: "manager",
        depth: 1,
        model: "claude-sonnet-4-6",
        status: "running",
        taskPreview: longTask,
      },
      {
        seq: 3,
        atMs: 1_700_000_000_900,
        kind: "worker_status",
        workerId: "w_2_3",
        parentId: "w_1_2",
        role: "Trace Verifier",
        mode: "verify",
        depth: 2,
        model: "claude-haiku-4-5",
        status: "completed",
        verdict: "pass",
        stepsUsed: 3,
        toolCalls: 4,
        costUsd: 0.008,
        summary: longSummary,
      },
      {
        seq: 4,
        atMs: 1_700_000_001_500,
        kind: "worker_status",
        workerId: "w_1_2",
        parentId: "lead",
        role: "Frontend Manager",
        mode: "manager",
        depth: 1,
        model: "claude-sonnet-4-6",
        status: "completed",
        stepsUsed: 2,
        toolCalls: 1,
        costUsd: 0.015,
        summary: "Merged verifier findings.",
      },
    ]);

    const root = buildDelegationTree(session);
    expect(root.id).toBe("lead");
    expect(root.model).toBe("claude-opus-4-6");
    expect(root.turns).toBe(1);
    expect(root.children).toHaveLength(1);

    const mgr = root.children[0];
    expect(mgr?.id).toBe("w_1_2");
    expect(mgr?.taskPreview).toBe(longTask);
    expect(mgr?.status).toBe("completed");
    expect(mgr?.activity).toBe("Merged verifier findings.");
    expect(mgr?.children).toHaveLength(1);

    const verifier = mgr?.children[0];
    expect(verifier?.id).toBe("w_2_3");
    expect(verifier?.verdict).toBe("pass");
    expect(verifier?.activity).toBe(longSummary);
    expect(verifier?.turns).toBe(3);
    expect(verifier?.toolCalls).toBe(4);
  });

  it("preserves generous output length in legacy fleet.delegate fallback", () => {
    const legacyOutput = "Verified diff without truncation. ".repeat(20);
    const session = makeSession([
      {
        seq: 1,
        atMs: 1_700_000_000_100,
        kind: "tool_call",
        tool: "fleet.delegate",
        effect: "read",
        scope: "service",
        args: {},
        result: {
          results: [
            {
              role: "Doc Auditor",
              mode: "read_only",
              depth: 1,
              model: "sonnet",
              stepsUsed: 2,
              toolCalls: 3,
              costUsd: 0.01,
              output: legacyOutput,
            },
          ],
        },
        provenance: [],
      },
    ]);

    const root = buildDelegationTree(session);
    expect(root.children).toHaveLength(1);
    expect(root.children[0]?.activity.length).toBeGreaterThan(200);
    expect(root.children[0]?.activity).toBe(legacyOutput);
  });

  it("labels the root node from session.activeAgentId using persistent fleetTopology display name", () => {
    const routedSession: SessionRecord = {
      ...makeSession([]),
      activeAgentId: "signal-scout",
    };
    const rootWithTopology = buildDelegationTree(routedSession, {
      version: 1,
      strictRoster: true,
      agents: [
        {
          id: "signal-scout",
          name: "Signal Scout",
          role: "Observe incoming telemetry",
          specPath: "agents/signal-scout.md",
          mode: "read_only",
          modelTier: "specialist",
          allowedTools: [],
          boundSkills: [],
          memoryPath: "memory/agents/signal-scout.md",
          maxSteps: 8,
          status: "active",
        },
      ],
      routes: [],
    });
    expect(rootWithTopology.id).toBe("lead");
    expect(rootWithTopology.role).toBe("Signal Scout");

    const rootFallback = buildDelegationTree(routedSession);
    expect(rootFallback.role).toBe("Signal Scout");
  });
});

describe("eventMatchesAgent", () => {
  const leadTrigger: TraceEvent = {
    seq: 1,
    atMs: 1_700_000_000_000,
    kind: "inbound_trigger",
    triggerKind: "schedule",
    actor: "goal-reconciler",
    topic: "crew.goal.tick",
    payload: {},
    scope: "service",
    provenance: "recorded",
  };
  const workerStatus: TraceEvent = {
    seq: 2,
    atMs: 1_700_000_000_100,
    kind: "worker_status",
    workerId: "w_1_2",
    parentId: "lead",
    role: "UI Coder",
    mode: "coder",
    depth: 1,
    model: "sonnet",
    status: "running",
  };
  const workerTool: TraceEvent = {
    seq: 3,
    atMs: 1_700_000_000_200,
    kind: "tool_call",
    tool: "sandbox.exec",
    effect: "read",
    scope: "service",
    args: { command: "make check", _workerId: "w_1_2", _worker: "UI Coder (coder)" },
    result: { exitCode: 0 },
    provenance: [],
  };
  const workerTurn: TraceEvent = {
    seq: 4,
    atMs: 1_700_000_000_300,
    kind: "llm_turn",
    model: "sonnet · UI Coder [coder]",
    durationMs: 250,
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.002,
    promptPreview: "Edit files",
    responsePreview: "Done",
  };

  it("keeps parallel workers with the same role separate in the graph and trace", () => {
    const session = makeSession([
      { ...workerStatus, agentId: "north" },
      { ...workerStatus, seq: 3, workerId: "w_1_3", agentId: "south" },
      { ...workerTurn, seq: 4, workerId: "w_1_2" },
      { ...workerTool, seq: 5 },
    ]);
    const [north, south] = buildDelegationTree(session).children;
    expect(north).toMatchObject({ agentId: "north", turns: 1, toolCalls: 1 });
    expect(south).toMatchObject({ agentId: "south", turns: 0, toolCalls: 0 });
    if (!south) throw new Error("Missing second worker");
    expect(session.events.filter((e) => eventMatchesAgent(e, south)).map((e) => e.seq)).toEqual([
      3,
    ]);
  });

  it("shows the active work item until the recorded outcome arrives", () => {
    const { outcome: _, ...session } = makeSession([
      { ...leadTrigger, payload: { workItemTitle: "Reconcile March invoices" } },
    ]);
    const live = { ...session, activeAgentId: "finance", workItemId: "wi_march" };
    expect(buildDelegationTree(live)).toMatchObject({
      agentId: "finance",
      status: "running",
      taskPreview: "Reconcile March invoices",
    });
    expect(
      buildDelegationTree({
        ...live,
        outcome: { passed: false, primaryScore: 0, counterMetric: 0, summary: "Missing source" },
      }),
    ).toMatchObject({ status: "failed", activity: "Missing source" });
  });

  it("matches lead events accurately and excludes worker events", () => {
    const lead = { id: "lead", role: "Lead Orchestrator", mode: "lead" as const };
    expect(eventMatchesAgent(leadTrigger, lead)).toBe(true);
    expect(eventMatchesAgent(workerStatus, lead)).toBe(false);
    expect(eventMatchesAgent(workerTool, lead)).toBe(false);
    expect(eventMatchesAgent(workerTurn, lead)).toBe(false);
  });

  it("matches worker status, tool calls, and llm turns for a specific worker", () => {
    const worker = { id: "w_1_2", role: "UI Coder", mode: "coder" as const };
    expect(eventMatchesAgent(leadTrigger, worker)).toBe(false);
    expect(eventMatchesAgent(workerStatus, worker)).toBe(true);
    expect(eventMatchesAgent(workerTool, worker)).toBe(true);
    expect(eventMatchesAgent(workerTurn, worker)).toBe(true);
  });
});
