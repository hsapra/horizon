import { describe, expect, it } from "vitest";
import {
  buildStarterFleetTopology,
  diffFleetTopologyWritePermissions,
  evaluatePromotionGate,
  parseFleetTopologyJson,
  resolveFleetRoute,
  resolveStrictRosterHandoff,
  serializeFleetTopology,
  validateFleetTopology,
} from "./index.js";
import type { ReplayVerdict, WorkItem } from "./index.js";

function makeWorkItem(overrides: Partial<WorkItem> & { readonly id: string }): WorkItem {
  return {
    title: overrides.title ?? "Sample work item",
    status: overrides.status ?? "ready",
    evidence: [],
    unresolvedQuestions: [],
    triedApproaches: [],
    successCriteria: [],
    verificationStatus: "unverified",
    verificationReceipts: [],
    deliveryReceipts: [],
    updatedAt: "2026-12-16T12:00:00Z",
    revision: 1,
    ...overrides,
  };
}

describe("@horizon/core persistent FleetTopology, deterministic routing & write-permission boundary", () => {
  it("preserves arbitrary fleet sizes (no artificial clamping or padding) and round-trips cleanly", () => {
    const fourteenStarters = Array.from({ length: 14 }, (_, i) => ({
      name: `Domain Specialist ${i + 1}`,
      role: `Own workflow stream ${i + 1}`,
      mode: (i === 0 ? "read_only" : i === 13 ? "verify" : "coder") as
        | "read_only"
        | "coder"
        | "verify",
      tier: "specialist" as const,
    }));
    const largeFleet = buildStarterFleetTopology({
      starterAgents: fourteenStarters,
      strictRoster: true,
    });
    expect(largeFleet.agents).toHaveLength(14);
    expect(largeFleet.strictRoster).toBe(true);

    const parsed = parseFleetTopologyJson(serializeFleetTopology(largeFleet));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.topology.agents).toHaveLength(14);
    }

    const twoAgentFleet = buildStarterFleetTopology({
      starterAgents: [
        { name: "Scanner", role: "Watch feeds", mode: "read_only" },
        { name: "Verifier", role: "Verify output", mode: "verify" },
      ],
    });
    expect(twoAgentFleet.agents).toHaveLength(2);
  });

  it("deterministically routes WorkItem stages, events, and schedules to the right persistent agent", () => {
    const topology = buildStarterFleetTopology({
      starterAgents: [
        { id: "scout", name: "Scout", role: "Discover opportunities", mode: "read_only" },
        { id: "builder", name: "Builder", role: "Implement changes", mode: "coder" },
        { id: "qa-gate", name: "QA Gate", role: "Verify changes", mode: "verify" },
        { id: "dispatcher", name: "Dispatcher", role: "Resolve blockers", mode: "coordinator" },
      ],
    });

    const verifyingRoute = resolveFleetRoute(topology, {
      activeWorkItems: [
        makeWorkItem({ id: "wi_1", title: "Ready item", status: "ready", priority: 5 }),
        makeWorkItem({ id: "wi_2", title: "Needs verify", status: "verifying", priority: 3 }),
      ],
    });
    expect(verifyingRoute?.primaryAgent.id).toBe("qa-gate");
    expect(verifyingRoute?.focusWorkItem?.id).toBe("wi_2");

    const readyRoute = resolveFleetRoute(topology, {
      activeWorkItems: [makeWorkItem({ id: "wi_3", title: "Build feature", status: "ready" })],
    });
    expect(readyRoute?.primaryAgent.id).toBe("builder");

    const idleScheduleRoute = resolveFleetRoute(topology, { activeWorkItems: [] });
    expect(idleScheduleRoute?.primaryAgent.id).toBe("scout");
  });

  it("enforces strict persistent roster handoffs and rejects unregistered ad-hoc role names", () => {
    const topology = buildStarterFleetTopology({
      starterAgents: [
        { id: "researcher", name: "Signal Researcher", role: "Inspect data", mode: "read_only" },
        { id: "engineer", name: "Feature Engineer", role: "Build fixes", mode: "coder" },
      ],
      strictRoster: true,
    });

    const byId = resolveStrictRosterHandoff(topology, "engineer");
    expect(byId.ok).toBe(true);
    if (byId.ok) {
      expect(byId.agent.name).toBe("Feature Engineer");
    }

    const byName = resolveStrictRosterHandoff(topology, "Signal Researcher");
    expect(byName.ok).toBe(true);

    const adHoc = resolveStrictRosterHandoff(topology, "PR Note Rewriter");
    expect(adHoc.ok).toBe(false);
    if (!adHoc.ok) {
      expect(adHoc.registeredAgents).toHaveLength(2);
      expect(adHoc.message).toContain("fleet.json");
    }
  });

  it("detects external write-tool permission expansions and routes them to Human Inbox", () => {
    const base = buildStarterFleetTopology({
      starterAgents: [
        {
          id: "analyst",
          name: "Analyst",
          role: "Analyze metrics",
          mode: "read_only",
          allowedTools: ["sandbox.runCode", "work.upsert"],
        },
      ],
    });
    const expanded = {
      ...base,
      agents: base.agents.map((a) => ({
        ...a,
        allowedTools: [...a.allowedTools, "slack.postMessage"],
      })),
    };

    expect(validateFleetTopology(expanded).ok).toBe(true);
    const diffs = diffFleetTopologyWritePermissions(base, expanded);
    expect(diffs).toEqual(["analyst:slack.postMessage"]);
    const elevated = {
      ...base,
      agents: base.agents.map((a) => ({ ...a, mode: "coder" as const, allowedTools: [] })),
    };
    expect(diffFleetTopologyWritePermissions(base, elevated)).toContain("analyst:default-coder");
    const restricted = {
      ...elevated,
      agents: elevated.agents.map((a) => ({ ...a, allowedTools: ["workspace.readFile"] })),
    };
    expect(diffFleetTopologyWritePermissions(restricted, elevated)).toContain(
      "analyst:default-coder",
    );
    const retired = {
      ...elevated,
      agents: elevated.agents.map((a) => ({ ...a, status: "retired" as const })),
    };
    expect(diffFleetTopologyWritePermissions(retired, elevated)).toContain("analyst:default-coder");

    const passingVerdict: ReplayVerdict = {
      proposalId: "prop_topo_1",
      configVersion: "v1.0.1",
      runsPerCase: 2,
      cases: [
        {
          caseId: "c1",
          role: "target",
          runsTotal: 2,
          runsPassed: 2,
          controlRunsTotal: 2,
          controlRunsPassed: 1,
          inferredFieldRatio: 0,
          counterMetricMax: 0,
          sampleSessionIds: [],
        },
      ],
      targetPassRate: 1,
      guardPassRate: 1,
      controlGuardPassRate: 1,
      avgPrimaryScore: 0.9,
      controlAvgPrimaryScore: 0.7,
      avgCostUsd: 0.01,
      controlAvgCostUsd: 0.02,
      maxCounterMetric: 0,
      inferredFieldRatio: 0,
    };

    const gated = evaluatePromotionGate(
      {
        id: "prop_topo_1",
        targetKind: "fleet_topology",
        targetPath: "fleet.json",
        summary: "Grant slack.postMessage to analyst",
        version: "v1.0.1",
        expandsWritePermissions: diffs.length > 0,
      },
      passingVerdict,
      { maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(gated.outcome).toBe("route_to_inbox");
    expect(gated.reason).toContain("write-tool permissions");
  });

  it("routes scheduled crew.goal.tick triggers to route_schedule observer instead of wildcard event:*", () => {
    const topo = buildStarterFleetTopology();
    const res = resolveFleetRoute(topo, {
      trigger: { triggerKind: "schedule", topic: "crew.goal.tick" },
      activeWorkItems: [],
    });
    expect(res?.routeId).toBe("route_schedule");
    expect(res?.primaryAgent.mode).toBe("read_only");
  });
});
