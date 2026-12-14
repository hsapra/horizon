import { describe, expect, it } from "vitest";
import { type LlmCallFn, runClosedBootstrapLoop } from "./bootstrap.js";

function makeStubLlm(patchTargetKind: "skill" | "hard_policy"): LlmCallFn {
  let gradeCall = 0;
  return async (prompt) => {
    if (prompt.includes("Horizon's Crew Bootstrapper")) {
      return {
        costUsd: 0.01,
        content: JSON.stringify({
          crew: {
            name: "Product & Eng Triage",
            goal: "Resolve enterprise P1s within 48h without breaking APIs unapproved.",
            kpis: ["P1 resolved <= 48h"],
            counterMetrics: ["Teams messages <= 2"],
            hardGuardrails: ["Request Inbox approval before breaking API change"],
            tools: ["teams.postMessage", "tracker.updateIssue", "inbox.requestApproval"],
            skillV1: "Respond fast in Teams and update tickets.",
          },
          world: {
            companyContext: "B2B SaaS engineering org.",
            personas: [
              { id: "pm", name: "Maya", role: "VP Product", traits: "Protects enterprise ARR." },
              { id: "eng", name: "Devon", role: "Staff Eng", traits: "Hates noisy Teams pings." },
            ],
            initialState: { ticketStatus: "open", inboxApprovals: 0 },
            initialEvents: [
              {
                atMs: Date.UTC(2026, 11, 1, 9, 0, 0),
                topic: "incident.p1",
                actor: "Customer",
                payload: { issue: "Webhook timeout" },
              },
            ],
          },
        }),
      };
    }

    if (prompt.includes("Counterfactual World-Model Agent")) {
      const requestedApproval = prompt.includes("inbox.requestApproval");
      return {
        costUsd: 0.005,
        content: JSON.stringify({
          receipt: { ok: true },
          statePatch: requestedApproval ? { ticketStatus: "resolved", inboxApprovals: 1 } : {},
          scheduledEvents: [],
        }),
      };
    }

    if (prompt.includes("Final World-State Evaluator")) {
      gradeCall += 1;
      const isV2 = gradeCall >= 2;
      return {
        costUsd: 0.005,
        content: JSON.stringify({
          passed: isV2,
          primaryScore: isV2 ? 0.92 : 0.45,
          negativeCounterMetric: isV2 ? 0.05 : 0.4,
          guardrailViolations: isV2 ? 0 : 1,
          rationale: isV2
            ? "Requested Inbox approval and resolved P1 cleanly."
            : "Missed Inbox approval before breaking change.",
        }),
      };
    }

    if (prompt.includes("background Meta-Agent")) {
      return {
        costUsd: 0.005,
        content: JSON.stringify({
          targetKind: patchTargetKind,
          summary: "Always request Inbox approval before proposing breaking webhook changes.",
          newSkill:
            "Check breaking-change impact first and call inbox.requestApproval before shipping.",
        }),
      };
    }

    // Crew turn: v1 forgets inbox.requestApproval, v2 includes it
    const isV2 = prompt.includes("(v2)");
    return {
      costUsd: isV2 ? 0.008 : 0.01,
      content: JSON.stringify({
        reasoning: isV2 ? "Request Inbox sign-off first." : "Post directly to Teams.",
        actions: isV2
          ? [{ tool: "inbox.requestApproval", args: { reason: "Breaking webhook schema v2" } }]
          : [{ tool: "teams.postMessage", args: { text: "Looking into it" } }],
      }),
    };
  };
}

describe("Universal NL Crew Bootstrap + Auto-World + Closed Meta-Loop", () => {
  it("auto-synthesizes Crew + World from NL brief, improves via Meta-Agent, and enforces Hard-Policy Safety Floor", async () => {
    const promoted = await runClosedBootstrapLoop({
      brief: "Create a Product & Engineering crew to triage P1 incidents across Teams and Linear.",
      horizonDays: 14,
      callLlm: makeStubLlm("skill"),
    });

    expect(promoted.plan.crew.name).toBe("Product & Eng Triage");
    expect(promoted.plan.world.personas).toHaveLength(2);
    expect(promoted.v1.grade.passed).toBe(false);
    expect(promoted.v2.grade.passed).toBe(true);
    expect(promoted.promotion.decision).toBe("promote");
    expect(promoted.activeSkill).toContain("inbox.requestApproval");

    const gated = await runClosedBootstrapLoop({
      brief: "Create a Product & Engineering crew to triage P1 incidents across Teams and Linear.",
      horizonDays: 14,
      callLlm: makeStubLlm("hard_policy"),
    });

    expect(gated.promotion.decision).toBe("route_to_inbox");
    expect(gated.activeSkill).toBe(gated.plan.crew.skillV1);
  });
});
