import { describe, expect, it } from "vitest";
import {
  answerKnownUnknown,
  appendThreadMessage,
  applyRefiningCorrection,
  assignCrewToSandbox,
  createCrew,
  createInitialWorkbenchState,
  evaluateInterCrewBoundary,
  promoteMetaPatch,
  recordReplayVerdict,
  resolveInboxItem,
  rollbackMetaPatch,
  startThread,
  visibleThreads,
} from "./index.js";

describe("@horizon/core domain transitions", () => {
  it("reassigns a crew between sandbox pools, updates pool capacity, and emits a bus event", () => {
    const initial = createInitialWorkbenchState();
    const next = assignCrewToSandbox(initial, "crew/revenue", "sb-modal");

    const movedCrew = next.crews.find((c) => c.id === "crew/revenue");
    const macPool = next.sandboxPools.find((p) => p.id === "sb-mac-mini");
    const modalPool = next.sandboxPools.find((p) => p.id === "sb-modal");

    expect(movedCrew?.sandboxPoolId).toBe("sb-modal");
    expect(macPool?.capacityUsed).toBe(1);
    expect(modalPool?.capacityUsed).toBe(1);
    expect(next.busEvents[0]?.topic).toBe("runtime.sandbox.reassigned");
  });

  it("resolves an Inbox item and crystallizes a procedural memory rule + decision record", () => {
    const initial = createInitialWorkbenchState();
    const next = resolveInboxItem(initial, {
      itemId: "inb-1",
      resolutionNote: "Approve 8% credit instead of 10% for 24-month renewals under $100k ARR.",
      crystallizeToMemory: true,
      addToEvalSuite: true,
    });

    const resolved = next.inbox.find((i) => i.id === "inb-1");
    expect(resolved?.status).toBe("resolved");
    expect(next.proceduralMemory.length).toBe(initial.proceduralMemory.length + 1);
    expect(next.proceduralMemory[0]?.evalLinked).toBe(true);
    expect(next.decisionLedger[0]?.executionPlane).toBe("human-inbox");
    expect(next.busEvents[0]?.topic).toBe("inbox.item.resolved");
  });

  it("compiles dual-axis refining corrections (action type + phrasing) into procedural memory", () => {
    const initial = createInitialWorkbenchState();
    const next = applyRefiningCorrection(initial, {
      scenarioId: "sim-1",
      actionType: "in_product_notification",
      executionCopy:
        "Share a 2-minute workflow template tip before offering any commercial discount.",
      correctionNote: "Never lead with discounts on utilization dips without budget objection.",
    });

    const scenario = next.refiningScenarios.find((s) => s.id === "sim-1");
    expect(scenario?.status).toBe("corrected");
    expect(scenario?.proposedActionType).toBe("in_product_notification");
    expect(next.proceduralMemory[0]?.source).toBe("Refining Action-Space Simulator");
  });

  it("captures Bootstrapping Known Unknowns answers directly into shared memory", () => {
    const initial = createInitialWorkbenchState();
    const next = answerKnownUnknown(
      initial,
      "ku-1",
      "Notify the CSM silently in Slack first; only send an in-app nudge if CSM approves.",
    );

    const ku = next.knownUnknowns.find((u) => u.id === "ku-1");
    expect(ku?.status).toBe("answered");
    expect(next.proceduralMemory[0]?.source).toBe("Bootstrapping Known Unknowns Elicitation");
  });

  it("promotes a replayed patch without booking projected savings as realized", () => {
    const fixture = createInitialWorkbenchState();
    const replay = fixture.metaProposals.find((p) => p.id === "meta-1")?.replayVerdict;
    if (!replay) throw new Error("Missing paired replay");
    const verdict = { ...replay, configVersion: "v2.4.2" };
    const initial = {
      ...fixture,
      metaProposals: fixture.metaProposals.map((p) =>
        p.id === "meta-1"
          ? {
              ...p,
              status: "ready_to_promote" as const,
              baseVersion: "v2.4.1",
              candidateVersion: verdict.configVersion,
              replayVerdict: verdict,
              gateDecision: {
                outcome: "promote" as const,
                proposalId: p.id,
                verdict,
                evaluatedAtMs: 123,
                reason: "Target fixed",
              },
            }
          : p,
      ),
    };
    const ready = initial.metaProposals.find((p) => p.id === "meta-1");
    if (!ready?.gateDecision) throw new Error("Missing promotion decision");
    const collision = {
      ...ready,
      status: "dismissed" as const,
      candidateVersion: "v2.4.3",
      targetPath: "skills/other.md",
    };
    const ambiguous = { ...initial, metaProposals: [ready, collision] };
    expect(recordReplayVerdict(ambiguous, ready.gateDecision)).toBe(ambiguous);
    expect(promoteMetaPatch(ambiguous, ready.id)).toBe(ambiguous);
    const installed = {
      ...initial,
      metaProposals: [{ ...ready, status: "promoted" as const }, collision],
    };
    expect(rollbackMetaPatch(installed, ready.id)).toBe(installed);

    const beforeCrew = initial.crews.find((c) => c.id === "crew/revenue");
    const next = promoteMetaPatch(initial, "meta-1");
    const afterCrew = next.crews.find((c) => c.id === "crew/revenue");

    expect(afterCrew?.harnessVersion).toBe("v2.4.2");
    expect(afterCrew?.monthlySavingsUsd).toBe(beforeCrew?.monthlySavingsUsd);
    expect(next.metaProposals.find((p) => p.id === "meta-1")?.status).toBe("promoted");
  });

  it("enforces inter-crew collaboration contracts and blocks context extraction attempts", () => {
    const state = createInitialWorkbenchState();

    const allowed = evaluateInterCrewBoundary(
      state,
      "crew/revenue",
      "crew/account-mgmt",
      "crew.revenue.deal.closed_won",
      false,
    );
    expect(allowed.allowed).toBe(true);

    const unauthorizedTopic = evaluateInterCrewBoundary(
      state,
      "crew/revenue",
      "crew/recruiting",
      "crew.recruiting.candidate_notes",
      false,
    );
    expect(unauthorizedTopic.allowed).toBe(false);

    const extraction = evaluateInterCrewBoundary(
      state,
      "crew/revenue",
      "crew/account-mgmt",
      "crew.revenue.deal.closed_won",
      true,
    );
    expect(extraction.allowed).toBe(false);
  });

  it("keeps personal sub-session threads private to their owner", () => {
    const state = createInitialWorkbenchState();
    const elena = visibleThreads(state, "usr-1");
    const marcus = visibleThreads(state, "usr-2");

    expect(elena.some((t) => t.id === "th-2")).toBe(true);
    expect(marcus.some((t) => t.id === "th-2")).toBe(false);
    expect(marcus.some((t) => t.id === "th-5")).toBe(true);
    expect(elena.every((t) => t.scope === "shared" || t.ownerId === "usr-1")).toBe(true);
  });

  it("starts a scoped thread and emits a sub-session bus event", () => {
    const initial = createInitialWorkbenchState();
    const next = startThread(initial, {
      threadId: "th-new",
      crewId: "crew/revenue",
      ownerId: "usr-1",
      scope: "personal",
      title: "  ",
    });

    expect(next.threads[0]?.id).toBe("th-new");
    expect(next.threads[0]?.title).toBe("New thread");
    expect(next.busEvents[0]?.topic).toBe("subsession.thread.started");
    expect(next.busEvents[0]?.targetScope).toBe("user/usr-1");
    expect(
      startThread(next, {
        threadId: "th-new",
        crewId: "x",
        ownerId: "usr-1",
        scope: "shared",
        title: "dup",
      }),
    ).toBe(next);
  });

  it("appends messages only when the author may write to the thread", () => {
    const initial = createInitialWorkbenchState();
    const next = appendThreadMessage(initial, "th-1", "usr-2", "  Looping in CS on Meridian.  ");
    const thread = next.threads.find((t) => t.id === "th-1");
    expect(thread?.messages.at(-1)?.text).toBe("Looping in CS on Meridian.");
    expect(thread?.messages.at(-1)?.authorName).toBe("Marcus Chen");

    expect(appendThreadMessage(initial, "th-2", "usr-2", "peek")).toBe(initial);
    expect(appendThreadMessage(initial, "th-1", "usr-1", "   ")).toBe(initial);
  });

  it("creates a crew owned by a member, reserves a sandbox slot, and emits a bus event", () => {
    const initial = createInitialWorkbenchState();
    const input = {
      crewId: "crew/support",
      name: "  Support Triage ",
      summary: "Routes inbound tickets",
      domain: "account-management" as const,
      autonomy: "shadow" as const,
      sandboxPoolId: "sb-e2b",
      ownerId: "usr-2",
    };
    const next = createCrew(initial, input);
    const crew = next.crews.at(-1);

    expect(crew?.name).toBe("Support Triage");
    expect(crew?.access.owner).toBe("Marcus Chen (Head of Customer Success)");
    expect(crew?.access.personalToSharedPolicy).toBe("deny");
    expect(crew?.responsibilities).toEqual([]);
    expect(next.sandboxPools.find((p) => p.id === "sb-e2b")?.capacityUsed).toBe(2);
    expect(next.busEvents[0]?.topic).toBe("crew.created");

    expect(createCrew(next, { ...input, crewId: "crew/other", name: "support triage" })).toBe(next);
    expect(createCrew(initial, { ...input, name: " " })).toBe(initial);
    expect(createCrew(initial, { ...input, sandboxPoolId: "nope" })).toBe(initial);
  });
});
