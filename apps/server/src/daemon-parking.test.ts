import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlobalEventBus } from "@horizon/bus";
import {
  type Crew,
  type HorizonWorkbenchState,
  type InboxItem,
  addNudge,
  createInitialWorkbenchState,
  resolveInboxItem,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { upsertBacklogItem } from "./crew-backlog.js";
import type { CrewRunInput, CrewRunOutput, InboundCrewTrigger } from "./crew-runner.js";
import { crewSlug, mergeInboxItemsForCrew } from "./daemon-helpers.js";
import { createCrewDaemon } from "./daemon.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { createHorizonControlPlane } from "./server.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function makeCrew(overrides: Partial<Crew> = {}): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Missing fixture crew");
  }
  const { devEnvironment: _ignored, ...rest } = base;
  return {
    ...rest,
    id: "crew_park_test",
    name: "Parking Test Crew",
    status: "active",
    autonomy: "autonomous",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    spentDate: "2025-12-06",
    goal: {
      headline: "Deliver reliable changes",
      kpiLabel: "Shipped PRs",
      currentLabel: "1",
      targetLabel: "10",
      progress: 0.1,
      progressSummary: "In progress",
    },
    nudges: [],
    guardrails: [],
    access: {
      ...base.access,
      surfaces: ["Slack"],
      serviceConnectors: ["github"],
      personalConnectors: [],
      sharedTeams: [],
    },
    ...overrides,
  };
}

function makeRunOutput(
  input: CrewRunInput,
  overrides: {
    readonly status: CrewRunOutput["status"];
    readonly nextCheckSeconds?: number;
    readonly summary?: string;
    readonly action?: string;
    readonly createdInboxItems?: readonly InboxItem[];
  },
): CrewRunOutput {
  const now = input.nowMs();
  const status = overrides.status;
  return {
    session: {
      sessionId: input.runId,
      crewId: input.crew.id,
      configVersion: input.crew.harnessVersion,
      startedAtMs: now,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: now,
          kind: "decision",
          plane: "agent",
          summary: overrides.summary ?? `Run finished with ${status}`,
          outcome: status,
        },
      ],
      outcome: {
        passed: status === "progressed",
        primaryScore: status === "progressed" ? 0.8 : 0.2,
        counterMetric: 0,
        summary: overrides.summary ?? `Run finished with ${status}`,
      },
    },
    action: overrides.action ?? `action_${status}`,
    summary: overrides.summary ?? `Run finished with ${status}`,
    status,
    costUsd: 0.01,
    nextCheckSeconds: overrides.nextCheckSeconds ?? 300,
    authoredArtifacts: [],
    createdInboxItems: overrides.createdInboxItems ?? [],
    plane: "agent",
  };
}

function makeInboxQuestion(crew: Crew, overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: `inb_q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    crewId: crew.id,
    crewName: crew.name,
    category: "known_unknown",
    assignedTo: "Alex",
    assignedRole: "Admin",
    title: "Need base commit access",
    summary: "Shallow checkout lacks the base commit needed to rebase.",
    contextEntity: crew.goal?.kpiLabel ?? crew.name,
    proposedAction: "Reply with the base branch or fetch instructions.",
    confidence: 0.55,
    createdAt: "just now",
    status: "open",
    ...overrides,
  };
}

function openAiJson(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("Daemon Parking (Contract Item 7)", () => {
  it("parks on blocked/waiting, skips unchanged nudge, coordinator sweep, and scheduled tick, and resumes once on a new nudge", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-blocked-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_765_000_000_000;
    const crew = makeCrew({
      id: "crew_blocked_loop",
      nudges: ["Check failing build on PR #42"],
    });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const bus = createGlobalEventBus(() => clock);
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-park");

    const crewDir = join(dir, "crews", crewSlug(crew.id));
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_pr42",
        title: "Fix PR #42 rebase",
        status: "blocked",
        blocker: "Shallow checkout missing base commit",
        entityKey: "pr/acme/app/42",
      },
      clock,
    );

    const runLog: { readonly atMs: number; readonly nudges: readonly string[] }[] = [];
    let nextStatus: CrewRunOutput["status"] = "blocked";

    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => clock,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => ({
        ...DEFAULT_ORG_MODEL,
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
      }),
      executeCrewRunImpl: async (input) => {
        runLog.push({ atMs: input.nowMs(), nudges: [...(input.crew.nudges ?? [])] });
        return makeRunOutput(input, {
          status: nextStatus,
          nextCheckSeconds: 300,
          summary: `Status=${nextStatus}`,
        });
      },
      tickIntervalMs: 40,
      metaLoopEveryNSessions: 99,
    });
    cleanups.push(() => daemon.stop());

    // 1. Initial tick runs and parks with typed reason + due retry time
    const s1 = await daemon.tickCrew(crew.id);
    expect(s1).not.toBeNull();
    expect(runLog).toHaveLength(1);

    const parked = daemon.getParkState(crew.id);
    expect(parked?.crew).toBeDefined();
    expect(parked?.crew?.reason).toBe("blocked");
    expect(parked?.crew?.parkedAtMs).toBe(clock);
    expect(parked?.crew?.retryAtMs).toBe(clock + 300_000);
    expect(parked?.crew?.parkedWorkItemIds).toEqual(["wi_pr42"]);
    expect(parked?.crew?.parkedEntityKeys).toEqual(["pr/acme/app/42"]);
    expect(parked?.crew?.seenNudges).toEqual(["Check failing build on PR #42"]);

    // 2. While parked (< retryAtMs): coordinator sweep, scheduled tick, and unchanged nudge MUST NOT re-run
    clock += 60_000;
    daemon.start();
    // Re-add identical nudge text and wake
    state = addNudge(state, crew.id, "Check failing build on PR #42");
    daemon.wake(crew.id);

    // Wait long enough for 4+ coordinator sweeps (tickIntervalMs = 40ms)
    await new Promise((r) => setTimeout(r, 180));
    const skippedTick = await daemon.tickCrew(crew.id);
    expect(skippedTick).toBeNull();
    expect(runLog).toHaveLength(1);
    expect(
      bus
        .replay(1)
        .some((e) => e.topic === "crew.dispatch.skipped_parked" && e.targetScope === crew.id),
    ).toBe(true);

    // 3. A NEW nudge resumes ONCE (and re-parks on "waiting" so subsequent sweeps still do not re-run)
    nextStatus = "waiting";
    clock += 10_000;
    state = addNudge(state, crew.id, "Fetch full history with git fetch --unshallow");
    daemon.wake(crew.id);

    await new Promise((r) => setTimeout(r, 140));
    expect(runLog).toHaveLength(2);
    expect(runLog[1]?.nudges).toContain("Fetch full history with git fetch --unshallow");

    const parkedAfterWaiting = daemon.getParkState(crew.id);
    expect(parkedAfterWaiting?.crew?.reason).toBe("waiting");
    expect(parkedAfterWaiting?.crew?.retryAtMs).toBe(clock + 300_000);
    expect(parkedAfterWaiting?.crew?.seenNudges).toContain(
      "Fetch full history with git fetch --unshallow",
    );

    // Unchanged resubmission of the second nudge + more coordinator sweeps -> still 0 extra runs
    daemon.wake(crew.id);
    await new Promise((r) => setTimeout(r, 140));
    expect(await daemon.tickCrew(crew.id)).toBeNull();
    expect(runLog).toHaveLength(2);
  });

  it("persists parking state across daemon restart and resumes exactly once on due retry time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-restart-retry-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_765_000_000_000;
    const crew = makeCrew({ id: "crew_restart_retry" });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-restart");
    const storePath = join(dir, "runtime-state.json");

    let runCount = 0;
    let nextStatus: CrewRunOutput["status"] = "blocked";

    const bootDaemon = () => {
      const bus = createGlobalEventBus(() => clock);
      const daemon = createCrewDaemon({
        dataDir: dir,
        bus,
        store: createRuntimeStore(storePath),
        wiki: createOrgWiki(join(dir, "org-wiki")),
        secretVault: vault,
        pendingWrites: new Map(),
        getMcpServers: () => [],
        nowMs: () => clock,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
        getOrgModel: () => ({
          ...DEFAULT_ORG_MODEL,
          provider: "openai",
          mode: "api_key",
          model: "gpt-4.1",
        }),
        executeCrewRunImpl: async (input) => {
          runCount += 1;
          return makeRunOutput(input, {
            status: nextStatus,
            nextCheckSeconds: 300,
          });
        },
        tickIntervalMs: 40,
        metaLoopEveryNSessions: 99,
      });
      return { daemon, bus };
    };

    // Instance 1 parks at T with retryAtMs = T + 300_000
    const inst1 = bootDaemon();
    const s1 = await inst1.daemon.tickCrew(crew.id);
    expect(s1).not.toBeNull();
    expect(runCount).toBe(1);
    expect(inst1.daemon.getParkState(crew.id)?.crew?.retryAtMs).toBe(clock + 300_000);
    inst1.daemon.stop();

    // Restart: Instance 2 reloads persisted parking state from disk
    clock += 120_000;
    const inst2 = bootDaemon();
    cleanups.push(() => inst2.daemon.stop());
    expect(inst2.daemon.getParkState(crew.id)?.crew?.reason).toBe("blocked");
    expect(inst2.daemon.getParkState(crew.id)?.crew?.retryAtMs).toBe(1_765_000_300_000);

    // Start coordinator sweeps + explicit wake + scheduled tick before retryAtMs -> 0 runs on Instance 2
    inst2.daemon.start();
    inst2.daemon.wake(crew.id);
    await new Promise((r) => setTimeout(r, 160));
    expect(await inst2.daemon.tickCrew(crew.id)).toBeNull();
    expect(runCount).toBe(1);

    // 1ms before retryAtMs -> still parked
    clock = 1_765_000_299_999;
    expect(await inst2.daemon.tickCrew(crew.id)).toBeNull();
    expect(runCount).toBe(1);

    // Advance fake clock to exact due retry time -> resumes ONCE via coordinator sweep
    clock = 1_765_000_300_000;
    await new Promise((r) => setTimeout(r, 140));
    expect(runCount).toBe(2);
    expect(
      inst2.bus
        .replay(1)
        .some(
          (e) =>
            e.topic === "crew.park.resumed" &&
            (e.payload as { resumeReason?: string }).resumeReason === "retry_due",
        ),
    ).toBe(true);

    // Run 2 also returned blocked -> re-parked until T + 600_000, so subsequent sweeps/ticks do NOT run again
    expect(inst2.daemon.getParkState(crew.id)?.crew?.retryAtMs).toBe(1_765_000_600_000);
    await new Promise((r) => setTimeout(r, 140));
    expect(await inst2.daemon.tickCrew(crew.id)).toBeNull();
    expect(runCount).toBe(2);

    // Next due retry progresses -> park state cleared
    nextStatus = "progressed";
    clock = 1_765_000_600_000;
    const s3 = await inst2.daemon.tickCrew(crew.id);
    expect(s3).not.toBeNull();
    expect(runCount).toBe(3);
    expect(inst2.daemon.getParkState(crew.id)).toBeNull();
  });

  it("reproduces and fixes case 123: parks on open Inbox question across sweeps and restarts, resumes exactly once on Inbox answer, and never duplicates questions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-case123-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_765_100_000_000;
    let llmLeadCalls = 0;
    let phase: "ask_question" | "after_answer" = "ask_question";

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      // Distinguish inbox-writer call from lead cycle call
      if (sys.includes("You write short, crystal-clear Inbox messages")) {
        return openAiJson(
          JSON.stringify({
            title: "Clarify base branch for audit",
            summary: "The checkout is missing the base commit needed for diff review.",
            proposedAction: "Reply with the base branch name so the crew can continue.",
          }),
        );
      }
      llmLeadCalls += 1;
      if (phase === "ask_question") {
        return openAiJson(
          JSON.stringify({
            type: "final",
            status: "needs_human_input",
            action: "Clarify base branch",
            summary: "Need base branch confirmation before running diff audit.",
            inboxQuestion: "Which base branch should I diff against?",
            nextCheckSeconds: 120,
          }),
        );
      }
      return openAiJson(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Completed audit after human answer",
          summary: "Used main branch from Inbox answer and completed audit.",
          nextCheckSeconds: 120,
        }),
      );
    };

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => clock,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      daemonTickIntervalMs: 40,
      metaLoopEveryNSessions: 99,
    });
    const baseUrl1 = await cp1.listen(0);
    await fetch(`${baseUrl1}/api/org/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orgName: "TestOrg", adminName: "Alex", teams: ["Engineering"] }),
    });
    cp1.secretVault.setNamed("llm:openai", "sk-case123");
    await fetch(`${baseUrl1}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
    });

    const targetCrew = makeCrew({
      id: "crew/case-123",
      name: "Audit Crew",
      nudges: ["Audit latest PR changes"],
    });
    const createRes = await fetch(`${baseUrl1}/api/crews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ crew: targetCrew }),
    });
    expect(createRes.status).toBe(201);

    // Run 1 asks a known_unknown question -> parks waiting on that open Inbox item
    const s1 = await cp1.daemon.tickCrew(targetCrew.id);
    expect(s1).not.toBeNull();
    expect(llmLeadCalls).toBe(1);

    const openQuestions1 = cp1
      .getState()
      .inbox.filter((i) => i.crewId === targetCrew.id && i.status === "open");
    expect(openQuestions1).toHaveLength(1);
    const questionId = openQuestions1[0]?.id ?? "";
    expect(questionId).toBeTruthy();

    const park1 = cp1.daemon.getParkState(targetCrew.id);
    expect(park1?.crew?.reason).toBe("needs_human_input");
    expect(park1?.crew?.retryAtMs).toBeNull();
    expect(park1?.crew?.waitingInboxItemIds).toEqual([questionId]);

    // Advance fake clock 10 minutes + run coordinator sweeps + scheduled tick + unchanged nudge
    clock += 600_000;
    cp1.daemon.start();
    await fetch(`${baseUrl1}/api/crews/${encodeURIComponent(targetCrew.id)}/nudge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: "Audit latest PR changes" }),
    });
    await new Promise((r) => setTimeout(r, 160));
    expect(await cp1.daemon.tickCrew(targetCrew.id)).toBeNull();
    expect(llmLeadCalls).toBe(1);
    expect(
      cp1.getState().inbox.filter((i) => i.crewId === targetCrew.id && i.status === "open"),
    ).toHaveLength(1);

    // Restart control plane on same dataDir: still parked, 0 reruns, 0 duplicate questions
    await cp1.close();
    clock += 120_000;
    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => clock,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: true,
      daemonTickIntervalMs: 40,
      metaLoopEveryNSessions: 99,
    });
    cleanups.push(() => cp2.close());
    const baseUrl2 = await cp2.listen(0);

    await new Promise((r) => setTimeout(r, 160));
    expect(await cp2.daemon.tickCrew(targetCrew.id)).toBeNull();
    expect(llmLeadCalls).toBe(1);

    // Answer the Inbox question -> resumes ONCE and clears park state
    phase = "after_answer";
    const resumedDone = new Promise<void>((resolve) => {
      const unsub = cp2.bus.subscribe("crew.kpi.updated", (evt) => {
        if (evt.targetScope === targetCrew.id) {
          cp2.daemon.stop();
          unsub();
          resolve();
        }
      });
    });
    const resolveRes = await fetch(
      `${baseUrl2}/api/inbox/${encodeURIComponent(questionId)}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision: "approve", resolutionNote: "Use main as base branch." }),
      },
    );
    expect(resolveRes.status).toBe(200);
    await resumedDone;
    // Wait briefly to confirm no second tick slipped in after stopping
    await new Promise((r) => setTimeout(r, 80));

    expect(llmLeadCalls).toBe(2);
    expect(cp2.daemon.getParkState(targetCrew.id)).toBeNull();
    expect(
      cp2.bus
        .replay(1)
        .some(
          (e) =>
            e.topic === "crew.park.resumed" &&
            (e.payload as { resumeReason?: string }).resumeReason === "inbox_answered",
        ),
    ).toBe(true);
  });

  it("resumes exactly once on Inbox answer even when wake is called multiple times and the resumed run re-parks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-inbox-once-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const clock = 1_765_200_000_000;
    const crew = makeCrew({ id: "crew_inbox_once" });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const bus = createGlobalEventBus(() => clock);
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const vault = createEncryptedHostVault(dir);

    let runs = 0;
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => clock,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => DEFAULT_ORG_MODEL,
      executeCrewRunImpl: async (input) => {
        runs += 1;
        if (runs === 1) {
          return makeRunOutput(input, {
            status: "needs_human_input",
            createdInboxItems: [makeInboxQuestion(crew, { id: "inb_q1", contextEntity: "pr/1" })],
          });
        }
        // Resumed run still blocked on a follow-up check -> must park again so it only runs ONCE
        return makeRunOutput(input, {
          status: "blocked",
          nextCheckSeconds: 300,
        });
      },
      tickIntervalMs: 40,
      metaLoopEveryNSessions: 99,
    });
    cleanups.push(() => daemon.stop());

    await daemon.tickCrew(crew.id);
    expect(runs).toBe(1);
    expect(daemon.getParkState(crew.id)?.crew?.waitingInboxItemIds).toEqual(["inb_q1"]);

    daemon.start();
    await new Promise((r) => setTimeout(r, 120));
    expect(runs).toBe(1);

    // Resolve Inbox item and fire duplicate wake calls
    state = resolveInboxItem(state, {
      itemId: "inb_q1",
      resolutionNote: "Proceed with option A",
      crystallizeToMemory: false,
      addToEvalSuite: false,
    });
    daemon.wake(crew.id);
    daemon.wake(crew.id);
    daemon.wake(crew.id);

    await new Promise((r) => setTimeout(r, 180));
    expect(runs).toBe(2);
    expect(daemon.getParkState(crew.id)?.crew?.reason).toBe("blocked");
    expect(await daemon.tickCrew(crew.id)).toBeNull();
    expect(runs).toBe(2);
  });

  it("lets unrelated work proceed: other crews, new backlog work items, entity-scoped parks, and unrelated vs relevant triggers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-unrelated-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_765_300_000_000;
    const crewA = makeCrew({ id: "crew_a", name: "Crew A" });
    const crewB = makeCrew({ id: "crew_b", name: "Crew B" });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crewA, crewB] };
    const bus = createGlobalEventBus(() => clock);
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const vault = createEncryptedHostVault(dir);

    const crewADir = join(dir, "crews", crewSlug(crewA.id));
    upsertBacklogItem(
      crewADir,
      {
        id: "wi_a1",
        title: "Investigate PR #1",
        status: "blocked",
        blocker: "Missing base commit",
        entityKey: "pr/acme/repo/1",
      },
      clock,
    );

    const executed: { readonly crewId: string; readonly triggerEntity?: string }[] = [];
    const nextStatusByCrew = new Map<string, CrewRunOutput["status"]>([
      [crewA.id, "blocked"],
      [crewB.id, "progressed"],
    ]);

    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => clock,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => DEFAULT_ORG_MODEL,
      executeCrewRunImpl: async (input) => {
        executed.push({
          crewId: input.crew.id,
          ...(input.trigger?.entityKey ? { triggerEntity: input.trigger.entityKey } : {}),
        });
        const status = nextStatusByCrew.get(input.crew.id) ?? "progressed";
        return makeRunOutput(input, { status, nextCheckSeconds: 300 });
      },
      tickIntervalMs: 120_000,
      metaLoopEveryNSessions: 99,
    });

    // 1. Crew A parks on pr/acme/repo/1
    await daemon.tickCrew(crewA.id);
    expect(daemon.getParkState(crewA.id)?.crew?.parkedEntityKeys).toEqual(["pr/acme/repo/1"]);
    expect(await daemon.tickCrew(crewA.id)).toBeNull();

    // 2. Other crew (Crew B) still runs normally
    const bRun = await daemon.tickCrew(crewB.id);
    expect(bRun).not.toBeNull();
    expect(executed.filter((e) => e.crewId === crewB.id)).toHaveLength(1);

    // 3. Unrelated inbound trigger (pr/acme/repo/2) on Crew A runs and progresses, while Crew A stays parked for pr/acme/repo/1
    nextStatusByCrew.set(crewA.id, "progressed");
    const unrelatedTrigger: InboundCrewTrigger = {
      triggerKind: "webhook",
      actor: "teammate",
      topic: "webhook.github.pull_request",
      payload: { number: 2 },
      entityKey: "pr/acme/repo/2",
    };
    const pr2Run = await daemon.tickCrew(crewA.id, unrelatedTrigger);
    expect(pr2Run).not.toBeNull();
    expect(executed.at(-1)).toEqual({ crewId: crewA.id, triggerEntity: "pr/acme/repo/2" });
    // Crew A's general loop is STILL parked on pr/acme/repo/1!
    expect(daemon.getParkState(crewA.id)?.crew?.parkedEntityKeys).toEqual(["pr/acme/repo/1"]);
    expect(await daemon.tickCrew(crewA.id)).toBeNull();

    // 4. Adding a new actionable work item on Crew A wakes its general loop
    clock += 10_000;
    upsertBacklogItem(
      crewADir,
      {
        id: "wi_a2",
        title: "Fix unrelated flaky test",
        status: "ready",
        entityKey: "issue/acme/repo/99",
      },
      clock,
    );
    const wi2Run = await daemon.tickCrew(crewA.id);
    expect(wi2Run).not.toBeNull();
    expect(daemon.getParkState(crewA.id)).toBeNull();

    // 5. Entity-scoped park: if a triggered entity blocks while wi_a2 is actionable, only that entity parks and scheduled ticks still advance wi_a2
    nextStatusByCrew.set(crewA.id, "blocked");
    await daemon.tickCrew(crewA.id, {
      triggerKind: "webhook",
      actor: "github",
      topic: "webhook.github.pull_request",
      payload: { number: 1 },
      entityKey: "pr/acme/repo/1",
    });
    expect(daemon.getParkState(crewA.id)?.crew).toBeUndefined();
    expect(daemon.getParkState(crewA.id)?.entities?.["pr/acme/repo/1"]?.reason).toBe("blocked");

    // Scheduled tick still runs for wi_a2!
    nextStatusByCrew.set(crewA.id, "progressed");
    const unblockedTick = await daemon.tickCrew(crewA.id);
    expect(unblockedTick).not.toBeNull();

    // 6. Crew-wide park resumes and clears on a RELEVANT inbound trigger matching parkedEntityKeys
    upsertBacklogItem(
      crewADir,
      {
        id: "wi_a2",
        title: "Fix unrelated flaky test",
        status: "blocked",
        blocker: "Waiting on CI runner",
        entityKey: "issue/acme/repo/99",
      },
      clock + 1_000,
    );
    nextStatusByCrew.set(crewA.id, "blocked");
    await daemon.tickCrew(crewA.id);
    expect(daemon.getParkState(crewA.id)?.crew?.parkedEntityKeys).toContain("pr/acme/repo/1");

    nextStatusByCrew.set(crewA.id, "progressed");
    const relevantTrigger: InboundCrewTrigger = {
      triggerKind: "webhook",
      actor: "maintainer",
      topic: "webhook.github.push",
      payload: { ref: "refs/heads/main" },
      entityKey: "pr/acme/repo/1",
    };
    const resumedByTrigger = await daemon.tickCrew(crewA.id, relevantTrigger);
    expect(resumedByTrigger).not.toBeNull();
    expect(daemon.getParkState(crewA.id)).toBeNull();
  });

  it("deduplicates open Inbox questions by crew + open status + same context without collapsing distinct contexts or crews", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-inbox-dedupe-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let clock = 1_765_400_000_000;
    const crewA = makeCrew({ id: "crew_dedupe_a", name: "Dedupe Crew A" });
    const crewB = makeCrew({ id: "crew_dedupe_b", name: "Dedupe Crew B" });

    // Pure helper unit assertions: same crew + open + same context dedupes; different context or crew stays separate
    const firstOpen = makeInboxQuestion(crewA, {
      id: "inb_a_pr1",
      title: "Base commit missing for PR #1",
      contextEntity: "pr/acme/repo/1",
    });
    const duplicateSameContext = makeInboxQuestion(crewA, {
      id: "inb_a_pr1_dup",
      title: "Rephrased question about PR #1",
      contextEntity: "PR/acme/repo/1",
    });
    const distinctContext = makeInboxQuestion(crewA, {
      id: "inb_a_pr2",
      title: "Approve migration for PR #2",
      contextEntity: "pr/acme/repo/2",
    });
    const otherCrewSameContext = makeInboxQuestion(crewB, {
      id: "inb_b_pr1",
      title: "Base commit missing for PR #1",
      contextEntity: "pr/acme/repo/1",
    });

    const m1 = mergeInboxItemsForCrew([firstOpen], crewA.id, [duplicateSameContext]);
    expect(m1.mergedInbox).toHaveLength(1);
    expect(m1.mergedInbox[0]?.id).toBe("inb_a_pr1");
    expect(m1.freshInboxItems).toHaveLength(0);
    expect(m1.touchedOpenItemIds).toEqual(["inb_a_pr1"]);

    const m2 = mergeInboxItemsForCrew(m1.mergedInbox, crewA.id, [distinctContext]);
    expect(m2.mergedInbox).toHaveLength(2);
    expect(m2.freshInboxItems).toHaveLength(1);

    const m3 = mergeInboxItemsForCrew(m2.mergedInbox, crewB.id, [otherCrewSameContext]);
    expect(m3.mergedInbox).toHaveLength(3);
    expect(m3.freshInboxItems).toHaveLength(1);

    // End-to-end daemon check: new nudge triggers a second run returning same context -> still only 1 open Inbox item and waitingInboxItemIds keeps original ID
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crewA] };
    const bus = createGlobalEventBus(() => clock);
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const vault = createEncryptedHostVault(dir);

    let call = 0;
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => clock,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => DEFAULT_ORG_MODEL,
      executeCrewRunImpl: async (input) => {
        call += 1;
        return makeRunOutput(input, {
          status: "needs_human_input",
          createdInboxItems: [
            makeInboxQuestion(crewA, {
              id: `inb_gen_${call}`,
              title: call === 1 ? "Need base ref" : "Still need base ref",
              contextEntity: "pr/acme/repo/1",
            }),
          ],
        });
      },
      tickIntervalMs: 120_000,
      metaLoopEveryNSessions: 99,
    });

    await daemon.tickCrew(crewA.id);
    expect(state.inbox.filter((i) => i.crewId === crewA.id && i.status === "open")).toHaveLength(1);
    expect(daemon.getParkState(crewA.id)?.crew?.waitingInboxItemIds).toEqual(["inb_gen_1"]);

    // New nudge triggers Run 2 which emits another question for the SAME context -> deduped into inb_gen_1
    clock += 10_000;
    state = addNudge(state, crewA.id, "Check again after mirror sync");
    await daemon.tickCrew(crewA.id);

    const openAfter2 = state.inbox.filter((i) => i.crewId === crewA.id && i.status === "open");
    expect(openAfter2).toHaveLength(1);
    expect(openAfter2[0]?.id).toBe("inb_gen_1");
    expect(daemon.getParkState(crewA.id)?.crew?.waitingInboxItemIds).toEqual(["inb_gen_1"]);
    expect(bus.replay(1).filter((e) => e.topic === "inbox.item.created")).toHaveLength(1);
  });
});
