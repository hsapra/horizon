import { describe, expect, it } from "vitest";
import {
  addGuardrail,
  addNudge,
  archiveCrew,
  createInitialWorkbenchState,
  crewMode,
  crewStatus,
  deriveCrewSharedTeams,
  modePatch,
  removeGuardrail,
  removeNudge,
  rollbackCanary,
  rollbackMetaPatch,
  simulateScenarios,
  toggleCollaborator,
  toggleGuardrail,
  updateCrewSettings,
  updateMetricTarget,
} from "./index.js";

const crewOf = (state: ReturnType<typeof createInitialWorkbenchState>, id = "crew/revenue") =>
  state.crews.find((c) => c.id === id);

describe("crew controls", () => {
  it("switches status and mode reversibly, ignoring no-ops", () => {
    let state = createInitialWorkbenchState();
    expect(crewOf(state) && crewStatus(crewOf(state) as never)).toBe("active");
    state = updateCrewSettings(state, "crew/revenue", { status: "paused" });
    expect(crewOf(state)?.status).toBe("paused");
    state = updateCrewSettings(state, "crew/revenue", modePatch("full_auto"));
    expect(crewOf(state) && crewMode(crewOf(state) as never)).toBe("full_auto");
    expect(crewOf(state)?.status).toBe("active");
    expect(updateCrewSettings(state, "crew/revenue", { status: "active" })).toBe(state);
    expect(updateCrewSettings(state, "crew/revenue", { dailyBudgetUsd: -1 })).toBe(state);
    expect(state.busEvents[0]?.topic).toBe("crew.settings.updated");
  });

  it("adds and removes visible nudges", () => {
    let state = addNudge(createInitialWorkbenchState(), "crew/risk", " Focus on EMEA this week ");
    expect(crewOf(state, "crew/risk")?.nudges).toEqual(["Focus on EMEA this week"]);
    expect(state.busEvents[0]?.topic).toBe("crew.nudged");
    expect(addNudge(state, "crew/risk", "Focus on EMEA this week")).toBe(state);
    state = removeNudge(state, "crew/risk", "Focus on EMEA this week");
    expect(crewOf(state, "crew/risk")?.nudges).toEqual([]);
  });

  it("adds, pauses, resumes, and removes guardrails", () => {
    let state = addGuardrail(
      createInitialWorkbenchState(),
      "crew/risk",
      "Never freeze accounts on weekends.",
    );
    const rule = "Never freeze accounts on weekends";
    expect(crewOf(state, "crew/risk")?.guardrails).toContain(rule);
    state = toggleGuardrail(state, "crew/risk", rule);
    expect(crewOf(state, "crew/risk")?.pausedGuardrails).toEqual([rule]);
    expect(addGuardrail(state, "crew/risk", rule)).toBe(state);
    state = toggleGuardrail(state, "crew/risk", rule);
    expect(crewOf(state, "crew/risk")?.guardrails).toContain(rule);
    state = removeGuardrail(state, "crew/risk", rule);
    expect(crewOf(state, "crew/risk")?.guardrails).not.toContain(rule);
  });

  it("edits a KPI target and toggles a collaborator without exposing schemas", () => {
    let state = updateMetricTarget(
      createInitialWorkbenchState(),
      "crew/revenue",
      "m-rev-vol",
      "≥ 400",
    );
    const metric = crewOf(state)?.responsibilities[0]?.metrics[0];
    expect(metric?.target).toBe("≥ 400");
    state = toggleCollaborator(state, "crew/revenue", "crew/recruiting");
    expect(crewOf(state)?.collaborations.some((c) => c.peerCrewId === "crew/recruiting")).toBe(
      true,
    );
    state = toggleCollaborator(state, "crew/revenue", "crew/recruiting");
    expect(crewOf(state)?.collaborations.some((c) => c.peerCrewId === "crew/recruiting")).toBe(
      false,
    );
  });

  it("rolls back promoted patches and canaries, and archives a crew", () => {
    let state = rollbackMetaPatch(createInitialWorkbenchState(), "meta-1");
    expect(state.metaProposals.find((p) => p.id === "meta-1")?.status).toBe("rolled_back");
    expect(rollbackMetaPatch(state, "meta-2")).toBe(state);
    state = rollbackCanary(state, "crew/revenue", "can-rev-1");
    expect(crewOf(state)?.canaries?.[0]?.status).toBe("rolled_back");
    state = archiveCrew(state, "crew/revenue");
    expect(crewOf(state)).toBeUndefined();
    expect(state.workingNow.some((w) => w.crewId === "crew/revenue")).toBe(false);
    expect(state.busEvents[0]?.topic).toBe("crew.archived");
  });

  it("generates guardrail boundary checks in simulateScenarios without mutating unknown crews", () => {
    const initial = createInitialWorkbenchState();
    expect(simulateScenarios(initial, "crew/missing")).toBe(initial);

    const withRule = addGuardrail(initial, "crew/risk", "Require sign-off on high-risk actions");
    const before = withRule.refiningScenarios.filter((s) => s.crewId === "crew/risk").length;
    const next = simulateScenarios(withRule, "crew/risk");
    const added = next.refiningScenarios.filter((s) => s.crewId === "crew/risk").slice(before);
    expect(added.length).toBeGreaterThan(0);
    expect(added.every((s) => s.status === "needs_review")).toBe(true);
    expect(next.busEvents[0]?.topic).toBe("refine.simulation.ran");
  });

  it("updates owner, collaborators, channels, and synchronizes derived sharedTeams", () => {
    const base = createInitialWorkbenchState();
    const stateWithMembers = {
      ...base,
      orgMembers: [
        {
          id: "usr-priya",
          name: "Priya Sharma",
          role: "Sales Lead",
          team: "Sales",
          teams: ["Sales"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
        {
          id: "usr-sam",
          name: "Sam Patel",
          role: "RevOps",
          team: "RevOps",
          teams: ["RevOps"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
        {
          id: "usr-eng",
          name: "Devon Brooks",
          role: "Engineer",
          team: "Engineering",
          teams: ["Engineering"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
      ],
    };

    expect(
      deriveCrewSharedTeams(stateWithMembers.orgMembers, "usr-priya", ["usr-sam"], ["sales"]),
    ).toEqual(["Sales", "RevOps"]);

    let next = updateCrewSettings(stateWithMembers, "crew/revenue", {
      ownerId: "usr-priya",
      collaboratorIds: ["usr-sam", "usr-priya"],
      channels: ["leads", "#LEADS", "#revops"],
    });
    const crew1 = crewOf(next);
    expect(crew1?.ownerId).toBe("usr-priya");
    expect(crew1?.collaboratorIds).toEqual(["usr-sam"]);
    expect(crew1?.channels).toEqual(["#leads", "#revops"]);
    expect(crew1?.access.owner).toBe("Priya Sharma (Sales Lead)");
    expect(crew1?.access.sharedTeams).toEqual(["Sales", "RevOps"]);
    expect(crew1?.access.activeUsers).toBe(2);
    expect(crew1?.access.surfaces).toContain("Slack");

    // Switching owner to Sam removes Sam from collaboratorIds and narrows sharedTeams to RevOps
    next = updateCrewSettings(next, "crew/revenue", { ownerId: "usr-sam" });
    const crew2 = crewOf(next);
    expect(crew2?.ownerId).toBe("usr-sam");
    expect(crew2?.collaboratorIds).toEqual([]);
    expect(crew2?.access.sharedTeams).toEqual(["RevOps"]);
    expect(crew2?.access.activeUsers).toBe(1);
  });
});
