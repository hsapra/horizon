import { describe, expect, it } from "vitest";
import {
  addPlanChannel,
  addPlanGuardrail,
  addPlanKpi,
  approvePlanScenario,
  correctPlanScenario,
  createInitialWorkbenchState,
  draftCrewPlan,
  launchCrew,
  planReadyToLaunch,
  removePlanChannel,
  removePlanKpi,
  setPlanOwner,
  togglePlanCollaborator,
  togglePlanGuardrail,
  updatePlanKpi,
} from "./index.js";

describe("crew planner", () => {
  it("derives a clean skeleton from any goal without hardcoded templates", () => {
    const plan = draftCrewPlan("Monitor customer health & prevent churn");
    expect(plan.domain).toBe("account-management");
    expect(plan.name).toBe("Monitor customer health");
    expect(plan.scripts.length).toBeGreaterThan(0);
    expect(plan.agents.length).toBeGreaterThan(0);
    expect(plan.guardrails.every((g) => g.enabled)).toBe(true);
    expect(plan.scenarios.every((s) => s.status === "pending")).toBe(true);
    expect(draftCrewPlan("").name).toBe("New Crew");
  });

  it("adds typed guardrails once, as plain rules, and toggles them", () => {
    let plan = draftCrewPlan("Qualify inbound leads");
    const before = plan.guardrails.length;
    plan = addPlanGuardrail(plan, "  never offer >10% discount without Finance approval. ");
    plan = addPlanGuardrail(plan, "Never offer >10% discount without Finance approval");
    expect(plan.guardrails).toHaveLength(before + 1);
    expect(plan.guardrails.at(-1)?.text).toBe("Never offer >10% discount without Finance approval");
    const id = plan.guardrails[0]?.id ?? "";
    expect(togglePlanGuardrail(plan, id).guardrails[0]?.enabled).toBe(false);
  });

  it("corrects a scenario from a text reply and turns the reply into a guardrail", () => {
    const plan = draftCrewPlan("Prevent churn");
    const first = plan.scenarios[0];
    const next = correctPlanScenario(
      plan,
      first?.id ?? "",
      "Send a short check-in instead of escalating",
    );
    const updated = next.scenarios[0];
    expect(updated?.status).toBe("corrected");
    expect(updated?.copy).toBe("Send a short check-in instead of escalating");
    expect(next.guardrails.at(-1)?.origin).toBe("correction");
  });

  it("launches a live crew with goal, budget, guardrails, artifacts, and running work once reviewed", () => {
    const state = createInitialWorkbenchState();
    let plan = draftCrewPlan(
      "Build a Security & Incident Triage crew for CVE advisories and P0 outages, cap daily spend at $15.",
    );
    expect(plan.domain).toBe("risk");
    expect(plan.dailyBudgetUsd).toBe(15);

    const input = {
      crewId: "crew/sec-triage",
      name: "Security & Incident Triage",
      ownerId: "usr-1",
      mode: "guarded" as const,
    };
    expect(launchCrew(state, { ...input, plan })).toBe(state);
    expect(planReadyToLaunch(plan)).toBe(false);

    for (const s of plan.scenarios) {
      plan = approvePlanScenario(plan, s.id);
    }
    const next = launchCrew(state, { ...input, plan });
    const crew = next.crews.find((c) => c.id === "crew/sec-triage");

    expect(crew?.status).toBe("active");
    expect(crew?.dailyBudgetUsd).toBe(15);
    expect(crew?.guardrails).toEqual(plan.guardrails.filter((g) => g.enabled).map((g) => g.text));
    expect(crew?.fleet?.scripts).toHaveLength(0);
    expect(next.artifacts.some((a) => a.crewId === "crew/sec-triage")).toBe(false);
    expect(
      next.workingNow.filter((w) => w.crewId === "crew/sec-triage").map((w) => w.plane),
    ).toEqual(["agent"]);
    expect(next.proceduralMemory[0]?.source).toBe("Crew chat setup");
    expect(next.busEvents[0]?.topic).toBe("crew.launched");
  });

  it("edits plan KPIs, owner, collaborators, and channels cleanly and derives team scoping on launch", () => {
    const baseState = createInitialWorkbenchState();
    const state = {
      ...baseState,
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
          role: "RevOps Lead",
          team: "RevOps",
          teams: ["RevOps", "Growth"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
        {
          id: "usr-eng",
          name: "Devon Brooks",
          role: "Staff Engineer",
          team: "Engineering",
          teams: ["Engineering"],
          personalConnectors: [],
          subSessionPolicy: "Private sub-session",
        },
      ],
    };

    let plan = draftCrewPlan("Qualify inbound leads and post updates in #leads");
    expect(plan.channels).toEqual(["#leads"]);

    plan = addPlanKpi(plan, "Response SLA", "< 10m");
    plan = addPlanKpi(plan, "response sla", "< 5m"); // case-insensitive dedupe
    expect(plan.kpis).toHaveLength(2);
    plan = updatePlanKpi(plan, 1, { target: "< 5m" });
    expect(plan.kpis[1]).toEqual({ label: "Response SLA", target: "< 5m" });
    plan = removePlanKpi(plan, 0);
    expect(plan.kpis).toEqual([{ label: "Response SLA", target: "< 5m" }]);

    plan = setPlanOwner(plan, "usr-priya");
    plan = togglePlanCollaborator(plan, "usr-priya"); // owner cannot be duplicated as collaborator
    expect(plan.collaboratorIds).toBeUndefined();
    plan = togglePlanCollaborator(plan, "usr-sam");
    plan = togglePlanCollaborator(plan, "usr-eng");
    plan = togglePlanCollaborator(plan, "usr-eng"); // toggle off
    expect(plan.collaboratorIds).toEqual(["usr-sam"]);

    plan = addPlanChannel(plan, "revops-deals");
    plan = addPlanChannel(plan, "#LEADS"); // case-insensitive dedupe
    expect(plan.channels).toEqual(["#leads", "#revops-deals"]);
    plan = removePlanChannel(plan, "#revops-deals");
    expect(plan.channels).toEqual(["#leads"]);

    for (const s of plan.scenarios) {
      plan = approvePlanScenario(plan, s.id);
    }

    const next = launchCrew(state, {
      crewId: "crew/inbound-leads",
      name: "Inbound Lead Qualifier",
      ownerId: "usr-eng", // plan.ownerId ("usr-priya") takes precedence
      mode: "guarded",
      plan,
    });
    const launched = next.crews.find((c) => c.id === "crew/inbound-leads");
    expect(launched?.ownerId).toBe("usr-priya");
    expect(launched?.collaboratorIds).toEqual(["usr-sam"]);
    expect(launched?.channels).toEqual(["#leads"]);
    expect(launched?.access.owner).toBe("Priya Sharma (Sales Lead)");
    expect(launched?.access.sharedTeams).toEqual(["Sales", "RevOps", "Growth"]);
    expect(launched?.access.sharedTeams).not.toContain("Engineering");
    expect(launched?.access.activeUsers).toBe(2);
    expect(launched?.access.surfaces).toContain("Slack");
  });
});
