import { describe, expect, it } from "vitest";
import {
  addPlanGuardrail,
  approvePlanScenario,
  correctPlanScenario,
  createInitialWorkbenchState,
  draftCrewPlan,
  launchCrew,
  planReadyToLaunch,
  togglePlanGuardrail,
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
});
