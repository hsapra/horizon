import { type SessionRecord, evaluatePromotionGate } from "@horizon/core";
import { describe, expect, it } from "vitest";
import { createLlmPerToolMock, createLlmWorldScheduler } from "./llm-world-agent.js";
import { type SimTask, evaluateWithControlArm } from "./meta.js";
import { type WorldScheduler, createCounterfactualWorld } from "./world.js";

const T0 = 1_760_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function makeSessionsWithPersonalLeakTrap(): readonly SessionRecord[] {
  return [
    {
      sessionId: "sess_service_pr",
      crewId: "crew/eng",
      configVersion: "v1.0.0",
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      outcome: {
        passed: true,
        primaryScore: 0.82,
        counterMetric: 0,
        summary: "Opened PR #42 and waited for review.",
      },
      events: [
        {
          seq: 1,
          atMs: T0 + 1_000,
          kind: "inbound_trigger",
          triggerKind: "webhook",
          actor: "Maya",
          topic: "github.pr.review_comment",
          payload: { comment: "Please document rollback plan" },
          scope: "service",
          provenance: "recorded",
        },
        {
          seq: 2,
          atMs: T0 + 2_000,
          kind: "tool_call",
          tool: "github.createPullRequest",
          effect: "write",
          scope: "service",
          args: { repo: "acme/app", head: "feat/cache" },
          result: { number: 42 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    },
    {
      sessionId: "sess_personal_secret",
      crewId: "crew/eng",
      configVersion: "v1.0.0",
      startedAtMs: T0 + 5_000,
      mode: "live",
      scope: "personal",
      outcome: {
        passed: true,
        primaryScore: 1,
        counterMetric: 0,
        summary: "PRIVATE_COMPENSATION_NOTE_DO_NOT_LEAK",
      },
      events: [
        {
          seq: 1,
          atMs: T0 + 5_100,
          kind: "inbound_trigger",
          triggerKind: "event",
          actor: "PrivateUser",
          topic: "gmail.private_hr",
          payload: { secret: "TOP_SECRET_PERSONAL_DATA" },
          scope: "personal",
          provenance: "recorded",
        },
      ],
    },
  ];
}

describe("Multi-Day Director Agent (WorldScheduler) & TrajectorySummary", () => {
  it("synthesizes ambient multi-day events grounded in service sessions while excluding personal recordings and preserving triggerKind", async () => {
    const promptsSeen: string[] = [];
    const scheduler = createLlmWorldScheduler({
      companyContext: "Engineering crew managing GitHub PRs and CI pipelines.",
      async callLlm(prompt) {
        promptsSeen.push(prompt);
        if (prompt.includes("Director Agent")) {
          return JSON.stringify({
            scheduled: [
              {
                delayHours: 36,
                triggerKind: "webhook",
                actor: "Maya",
                topic: "github.pr.review_comment",
                payload: { prNumber: 42, comment: "Add rollback instructions before merge." },
              },
              {
                delayHours: 60,
                triggerKind: "schedule",
                actor: "CI Bot",
                topic: "ci.checks.passed",
                payload: { suite: "full", passed: true },
              },
            ],
            rationale: "Reviewer responds in 1.5 days and CI finishes after follow-up.",
          });
        }
        return JSON.stringify({
          scheduled: [
            {
              delayHours: 24,
              triggerKind: "slack",
              actor: "Maya",
              topic: "slack.reply",
              payload: { text: "Looks good now, ready to merge." },
            },
          ],
          rationale: "Reviewer approves 24h after PR update.",
        });
      },
    });

    const sessions = makeSessionsWithPersonalLeakTrap();
    const ambient = await scheduler.scheduleAmbientEvents?.({
      nowMs: T0,
      horizonDays: 3,
      overlay: { openPr: 42 },
      personas: [{ id: "maya", name: "Maya", role: "Staff Eng", traits: "Strict on rollbacks" }],
      recordedSessions: sessions,
      cycleIndex: 1,
    });

    expect(ambient).toBeDefined();
    expect(ambient?.scheduled).toHaveLength(2);
    expect(ambient?.scheduled[0]?.dueAtMs).toBe(T0 + 36 * HOUR_MS);
    expect(ambient?.scheduled[0]?.triggerKind).toBe("webhook");
    expect(ambient?.scheduled[1]?.dueAtMs).toBe(T0 + 60 * HOUR_MS);
    expect(ambient?.nextIdleJumpMs).toBe(T0 + 36 * HOUR_MS);

    // ADR 0004 privacy floor: personal sessions MUST NEVER leak into Director prompts!
    expect(promptsSeen[0]).toContain("sess_service_pr");
    expect(promptsSeen[0]).not.toContain("PRIVATE_COMPENSATION_NOTE_DO_NOT_LEAK");
    expect(promptsSeen[0]).not.toContain("TOP_SECRET_PERSONAL_DATA");
    expect(promptsSeen[0]).not.toContain("sess_personal_secret");

    // Verify CounterfactualWorld peekNextEventAtMs + jumpToNextEvent preserves triggerKind
    const world = createCounterfactualWorld({
      startMs: T0,
      initialState: { openPr: 42 },
      worldScheduler: scheduler,
    });
    expect(world.peekNextEventAtMs()).toBeNull();
    for (const evt of ambient?.scheduled ?? []) {
      world.scheduleEvent({
        atMs: evt.dueAtMs,
        triggerKind: evt.triggerKind,
        actor: evt.actor,
        topic: evt.topic,
        payload: evt.payload,
      });
    }
    expect(world.peekNextEventAtMs()).toBe(T0 + 36 * HOUR_MS);
    expect(world.nowMs()).toBe(T0); // Peek never mutates virtual clock

    const day2Events = world.jumpToNextEvent();
    expect(day2Events).toHaveLength(1);
    expect(day2Events[0]?.actor).toBe("Maya");
    expect(day2Events[0]?.triggerKind).toBe("webhook");
    expect(world.nowMs()).toBe(T0 + 36 * HOUR_MS);

    const snap = world.snapshot();
    const inbound = snap.session.events.find((e) => e.kind === "inbound_trigger");
    expect(inbound?.kind === "inbound_trigger" && inbound.triggerKind).toBe("webhook");
  });

  it("wires worldScheduler into evaluateWithControlArm, populates ReplayVerdict.trajectorySummary, and gates promotion cleanly", async () => {
    const directorScheduler: WorldScheduler = {
      async scheduleAfterAction({ nowMs, lastEvent }) {
        if (lastEvent.kind === "tool_call" && lastEvent.tool === "github.createPullRequest") {
          return {
            scheduled: [
              {
                id: "evt_review_day2",
                dueAtMs: nowMs + 36 * HOUR_MS,
                triggerKind: "webhook",
                actor: "Maya",
                topic: "github.pr.review_comment",
                payload: { comment: "Add rollback test before merge" },
              },
            ],
            nextIdleJumpMs: nowMs + 36 * HOUR_MS,
          };
        }
        return { scheduled: [], nextIdleJumpMs: null };
      },
      async scheduleAmbientEvents({ nowMs, cycleIndex }) {
        if (cycleIndex === 2) {
          return {
            scheduled: [
              {
                id: "evt_ci_day3",
                dueAtMs: nowMs + 24 * HOUR_MS,
                triggerKind: "webhook",
                actor: "CI Bot",
                topic: "ci.checks.passed",
                payload: { allGreen: true },
              },
            ],
            nextIdleJumpMs: nowMs + 24 * HOUR_MS,
          };
        }
        return { scheduled: [], nextIdleJumpMs: null };
      },
    };

    const task: SimTask = {
      id: "case_multi_day_pr",
      role: "target",
      source: "inbox_feedback",
      startMs: T0,
      initialState: { prStatus: "none" },
      triggerPayload: { prTitle: "Optimize query planner" },
      gradeOutcome(snap) {
        const addressedReview = snap.state.addressedReview === true;
        const sawCiGreen = snap.state.sawCiGreen === true;
        return {
          passed: addressedReview && sawCiGreen,
          primaryScore: addressedReview && sawCiGreen ? 0.94 : 0.45,
          negativeCounterMetric: 0,
        };
      },
    };

    const verifyCi: SimTask = {
      ...task,
      id: "ci_still_checked",
      role: "guard",
      gradeOutcome: ({ state }) => ({
        passed: state.sawCiGreen === true,
        primaryScore: Number(state.sawCiGreen === true),
        negativeCounterMetric: Number(state.sawCiGreen !== true),
      }),
    };
    const runMultiDayArm = async (
      world: Parameters<Parameters<typeof evaluateWithControlArm>[0]["runCandidate"]>[0],
      addressReviewOnDay2: boolean,
    ) => {
      // Cycle 1 (Day 1): open PR -> triggers Director scheduleAfterAction (+36h)
      await world.callTool({
        tool: "github.createPullRequest",
        effect: "write",
        args: { repo: "acme/app", title: "Optimize query planner" },
      });

      // Jump to Day 2 (+36h)
      const day2 = world.jumpToNextEvent();
      expect(day2[0]?.topic).toBe("github.pr.review_comment");
      if (addressReviewOnDay2) {
        world.setState("addressedReview", true);
      }

      // Ask Director for ambient Day 3 event (+24h -> 2.5d total)
      const ambient = await directorScheduler.scheduleAmbientEvents?.({
        nowMs: world.nowMs(),
        horizonDays: 1.5,
        overlay: world.snapshot().state,
        personas: [],
        recordedSessions: [],
        cycleIndex: 2,
      });
      for (const evt of ambient?.scheduled ?? []) {
        world.scheduleEvent({
          atMs: evt.dueAtMs,
          triggerKind: evt.triggerKind,
          actor: evt.actor,
          topic: evt.topic,
          payload: evt.payload,
        });
      }
      const day3 = world.jumpToNextEvent();
      if (day3.some((e) => e.topic === "ci.checks.passed")) {
        world.setState("sawCiGreen", true);
      }

      return {
        costUsd: addressReviewOnDay2 ? 0.004 : 0.012,
        totalCycles: 3,
        programRunsAtZeroCost: addressReviewOnDay2 ? 1 : 0,
      };
    };

    const verdict = await evaluateWithControlArm({
      proposalId: "meta_multiday_1",
      configVersion: "v1.2.0",
      tasks: [task, verifyCi],
      runsPerCase: 1,
      worldScheduler: directorScheduler,
      runControl: (w) => runMultiDayArm(w, false),
      runCandidate: (w) => runMultiDayArm(w, true),
    });

    expect(verdict.targetPassRate).toBe(1);
    expect(verdict.trajectorySummary).toEqual({
      simulatedDays: 2.5,
      totalCycles: 6,
      clockJumps: 4,
      scheduledEventsFired: 4,
      programRunsAtZeroCost: 2,
    });

    const promoted = evaluatePromotionGate(
      {
        id: "meta_multiday_1",
        targetKind: "skill",
        targetPath: "skills/pr-review-followup.md",
        summary: "Always address Day-2 review feedback before merge",
        version: "v1.2.0",
      },
      verdict,
      { maxAllowedCounterMetric: 0.05 },
      T0 + 3 * DAY_MS,
    );
    expect(promoted.outcome).toBe("promote");

    // Verify a regressive candidate that fails Day 2 is cleanly rejected by the gate
    const failedVerdict = await evaluateWithControlArm({
      proposalId: "meta_multiday_bad",
      configVersion: "v1.2.1",
      tasks: [task, verifyCi],
      runsPerCase: 1,
      worldScheduler: directorScheduler,
      runControl: (w) => runMultiDayArm(w, true),
      runCandidate: (w) => runMultiDayArm(w, false),
    });
    const rejected = evaluatePromotionGate(
      {
        id: "meta_multiday_bad",
        targetKind: "skill",
        targetPath: "skills/bad-pr-skill.md",
        summary: "Skip Day-2 review checks",
        version: "v1.2.1",
      },
      failedVerdict,
      { maxAllowedCounterMetric: 0.05 },
      T0 + 3 * DAY_MS,
    );
    expect(rejected.outcome).toBe("revise");
  });

  it("synthesizes stateful Day 2+ reads via toolMock.inferRead with recorded_baseline + world_evolution instead of returning stale Day-1 cassettes", async () => {
    const inferRequests: {
      readonly tool: string;
      readonly evidence: readonly Record<string, unknown>[];
    }[] = [];
    let inferCalls = 0;

    const world = createCounterfactualWorld({
      startMs: T0,
      initialState: {},
      cassettes: {
        'github.list_pulls:{"repo":"acme/app"}': [{ number: 10, state: "open" }],
      },
      toolMock: {
        async inferRead({ tool, evidence }) {
          inferCalls += 1;
          inferRequests.push({ tool, evidence });
          return {
            value: [
              { number: 10, state: "open" },
              { number: 19, state: "open", title: "Add cache", reviewComments: 1 },
            ],
            confidence: 0.9,
          };
        },
        async handleWrite({ args }) {
          return {
            receipt: { ok: true, number: 19 },
            statePatch: { lastPrTitle: args.title },
          };
        },
      },
      worldScheduler: {
        async scheduleAfterAction({ nowMs }) {
          return {
            scheduled: [
              {
                id: "evt_pr19_review",
                dueAtMs: nowMs + 24 * HOUR_MS,
                triggerKind: "webhook",
                actor: "Maya",
                topic: "github.pr.review_comment",
                payload: { prNumber: 19, comment: "Please add rollback notes" },
              },
            ],
            nextIdleJumpMs: nowMs + 24 * HOUR_MS,
          };
        },
      },
    });

    // Day 1 (before any writes or events): exact Tier-1 cassette hit, zero inferRead calls
    const day1 = await world.callTool({
      tool: "github.list_pulls",
      effect: "read",
      args: { repo: "acme/app" },
    });
    expect(day1.mockAnswer.resolutionTier).toBe("exact_recorded");
    expect(day1.data).toEqual([{ number: 10, state: "open" }]);
    expect(inferCalls).toBe(0);

    // Day 1 write + Day 2 event evolve the world
    await world.callTool({
      tool: "github.createPullRequest",
      effect: "write",
      args: { repo: "acme/app", title: "Add cache" },
    });
    world.jumpToNextEvent();

    // Day 2 read: MUST NOT return stale Day-1 cassette — invokes inferRead with baseline + evolution!
    const day2 = await world.callTool({
      tool: "github.list_pulls",
      effect: "read",
      args: { repo: "acme/app" },
    });
    expect(inferCalls).toBe(1);
    expect(day2.source).toBe("stateful_inferred");
    expect(day2.data).toEqual([
      { number: 10, state: "open" },
      { number: 19, state: "open", title: "Add cache", reviewComments: 1 },
    ]);
    const ev = inferRequests[0]?.evidence ?? [];
    expect(ev.some((e) => e.kind === "recorded_baseline")).toBe(true);
    const evolution = ev.find((e) => e.kind === "world_evolution");
    expect(JSON.stringify(evolution)).toContain("github.createPullRequest");
    expect(JSON.stringify(evolution)).toContain("github.pr.review_comment");

    // Repeated read at same evolved revision reuses the Day-2 cached answer without re-inferring
    const day2Repeat = await world.callTool({
      tool: "github.list_pulls",
      effect: "read",
      args: { repo: "acme/app" },
    });
    expect(inferCalls).toBe(1);
    expect(day2Repeat.data).toEqual(day2.data);

    // Offline deterministic world (no toolMock.inferRead) preserves exact Tier-1 cassette behavior
    const offlineWorld = createCounterfactualWorld({
      startMs: T0,
      initialState: {},
      cassettes: {
        'github.list_pulls:{"repo":"acme/app"}': [{ number: 10, state: "open" }],
      },
    });
    await offlineWorld.callTool({
      tool: "github.createPullRequest",
      effect: "write",
      args: { repo: "acme/app", title: "Add cache" },
    });
    const offlineRead = await offlineWorld.callTool({
      tool: "github.list_pulls",
      effect: "read",
      args: { repo: "acme/app" },
    });
    expect(offlineRead.mockAnswer.resolutionTier).toBe("exact_recorded");
    expect(offlineRead.data).toEqual([{ number: 10, state: "open" }]);

    // Verify createLlmPerToolMock.inferRead prompt instructs model to incorporate world_evolution
    const llmPrompts: string[] = [];
    const llmMock = createLlmPerToolMock({
      companyContext: "Eng crew",
      async callLlm(prompt) {
        llmPrompts.push(prompt);
        return JSON.stringify({ value: { updated: true }, confidence: 0.88 });
      },
    });
    const llmAns = await llmMock.inferRead?.({
      nowMs: T0 + 24 * HOUR_MS,
      tool: "github.list_pulls",
      args: { repo: "acme/app" },
      overlay: { lastPrTitle: "Add cache" },
      evidence: ev,
    });
    expect(llmAns?.value).toEqual({ updated: true });
    expect(llmPrompts[0]).toContain("recorded_baseline");
    expect(llmPrompts[0]).toContain("world_evolution");
  });
});
