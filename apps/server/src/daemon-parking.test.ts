import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlobalEventBus } from "@horizon/bus";
import {
  type Crew,
  type HorizonWorkbenchState,
  type InboxItem,
  type ToolBlockerVerdict,
  addNudge,
  createInitialWorkbenchState,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { upsertBacklogItem } from "./crew-backlog.js";
import type { CrewRunInput, CrewRunOutput, InboundCrewTrigger } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { mergeInboxItemsForCrew } from "./daemon-parking.js";
import { createCrewDaemon } from "./daemon.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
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
    readonly toolBlockerVerdicts?: readonly ToolBlockerVerdict[];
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
    ...(overrides.toolBlockerVerdicts
      ? { toolBlockerVerdicts: overrides.toolBlockerVerdicts }
      : {}),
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

function openAiJson(init: RequestInit | undefined, payload: unknown): Response {
  return scriptedOpenAiReply(init, JSON.stringify(payload), {
    prompt_tokens: 120,
    completion_tokens: 40,
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function jsonReq(
  url: string,
  body?: unknown,
  method: "POST" | "PATCH" = "POST",
  token?: string,
): Promise<Response> {
  return fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function createTestControlPlane(opts: {
  readonly dir: string;
  readonly nowMs: () => number;
  readonly fetchImpl: typeof fetch;
  readonly crew?: Crew;
  readonly autoStartDaemon?: boolean;
}) {
  const cp = createHorizonControlPlane({
    dataDir: opts.dir,
    nowMs: opts.nowMs,
    fetchImpl: opts.fetchImpl,
    skipCliProbes: true,
    allowLiveCli: false,
    ...(opts.autoStartDaemon ? { autoStartDaemon: true } : {}),
    daemonTickIntervalMs: 40,
    metaLoopEveryNSessions: 99,
  });
  cleanups.push(() => cp.close());
  const baseUrl = await cp.listen(0);
  const token = cp.adminToken;
  if (opts.crew) {
    await jsonReq(`${baseUrl}/api/org/setup`, {
      orgName: "TestOrg",
      adminName: "Alex",
      teams: ["Engineering"],
    });
    cp.secretVault.setNamed("llm:openai", "sk-test-cp");
    await jsonReq(
      `${baseUrl}/api/models/config`,
      {
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
      },
      "POST",
      token,
    );
    const adminId = cp.getState().orgMembers[0]?.id ?? "usr_admin";
    expect(
      (
        await jsonReq(
          `${baseUrl}/api/crews`,
          { crew: { ...opts.crew, ownerId: adminId } },
          "POST",
          token,
        )
      ).status,
    ).toBe(201);
  }
  return { cp, baseUrl, token };
}

function createTestDaemon(opts: {
  readonly prefix: string;
  readonly crews: readonly Crew[];
  readonly inbox?: readonly InboxItem[];
  readonly initialClock?: number;
  readonly tickIntervalMs?: number;
  readonly executeCrewRunImpl: (input: CrewRunInput) => Promise<CrewRunOutput>;
}) {
  const dir = mkdtempSync(join(tmpdir(), opts.prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let clock = opts.initialClock ?? 1_765_000_000_000;
  let state: HorizonWorkbenchState = {
    ...createInitialWorkbenchState(),
    crews: [...opts.crews],
    ...(opts.inbox ? { inbox: [...opts.inbox] } : {}),
  };
  const vault = createEncryptedHostVault(dir);
  vault.setNamed("llm:openai", "sk-test-park");
  const storePath = join(dir, "runtime-state.json");

  const boot = () => {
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
      getOrgModel: () => DEFAULT_ORG_MODEL,
      executeCrewRunImpl: opts.executeCrewRunImpl,
      tickIntervalMs: opts.tickIntervalMs ?? 40,
      metaLoopEveryNSessions: 99,
    });
    cleanups.push(() => daemon.stop());
    return { daemon, bus };
  };

  const initial = boot();
  return {
    dir,
    daemon: initial.daemon,
    bus: initial.bus,
    boot,
    getClock: () => clock,
    setClock: (next: number) => {
      clock = next;
    },
    getState: () => state,
    setState: (next: HorizonWorkbenchState) => {
      state = next;
    },
  };
}

describe("Daemon Parking (Contract Item 7)", () => {
  it("parks on blocked/waiting, skips unchanged nudge, coordinator sweep, and scheduled tick, and resumes once on a new nudge", async () => {
    const crew = makeCrew({
      id: "crew_blocked_loop",
      nudges: ["Check failing build on PR #42"],
    });
    const runLog: { readonly atMs: number; readonly nudges: readonly string[] }[] = [];
    let nextStatus: CrewRunOutput["status"] = "blocked";

    const env = createTestDaemon({
      prefix: "horizon-park-blocked-",
      crews: [crew],
      executeCrewRunImpl: async (input) => {
        runLog.push({ atMs: input.nowMs(), nudges: [...(input.crew.nudges ?? [])] });
        return makeRunOutput(input, {
          status: nextStatus,
          nextCheckSeconds: 300,
          summary: `Status=${nextStatus}`,
        });
      },
    });

    const crewDir = join(env.dir, "crews", crewSlug(crew.id));
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_pr42",
        title: "Fix PR #42 rebase",
        status: "blocked",
        blocker: "Shallow checkout missing base commit",
        entityKey: "pr/acme/app/42",
      },
      env.getClock(),
    );

    const s1 = await env.daemon.tickCrew(crew.id);
    expect(s1).not.toBeNull();
    expect(runLog).toHaveLength(1);

    const parked = env.daemon.getParkState(crew.id);
    expect(parked?.crew.reason).toBe("blocked");
    expect(parked?.crew.parkedAtMs).toBe(env.getClock());
    expect(parked?.crew.retryAtMs).toBe(env.getClock() + 300_000);
    expect(parked?.crew.parkedWorkItemIds).toEqual(["wi_pr42"]);
    expect(parked?.crew.parkedEntityKeys).toEqual(["pr/acme/app/42"]);
    expect(parked?.crew.seenNudges).toEqual(["Check failing build on PR #42"]);

    env.setClock(env.getClock() + 60_000);
    env.daemon.start();
    env.setState(addNudge(env.getState(), crew.id, "Check failing build on PR #42"));
    env.daemon.wake(crew.id);

    await sleep(180);
    expect(await env.daemon.tickCrew(crew.id)).toBeNull();
    expect(runLog).toHaveLength(1);
    expect(
      env.bus
        .replay(1)
        .some((e) => e.topic === "crew.dispatch.skipped_parked" && e.targetScope === crew.id),
    ).toBe(true);

    nextStatus = "waiting";
    env.setClock(env.getClock() + 10_000);
    env.setState(
      addNudge(env.getState(), crew.id, "Fetch full history with git fetch --unshallow"),
    );
    env.daemon.wake(crew.id);

    await sleep(140);
    expect(runLog).toHaveLength(2);
    expect(runLog[1]?.nudges).toContain("Fetch full history with git fetch --unshallow");

    const parkedAfterWaiting = env.daemon.getParkState(crew.id);
    expect(parkedAfterWaiting?.crew.reason).toBe("waiting");
    expect(parkedAfterWaiting?.crew.retryAtMs).toBe(env.getClock() + 300_000);
    expect(parkedAfterWaiting?.crew.seenNudges).toContain(
      "Fetch full history with git fetch --unshallow",
    );

    env.daemon.wake(crew.id);
    await sleep(140);
    expect(await env.daemon.tickCrew(crew.id)).toBeNull();
    expect(runLog).toHaveLength(2);
  });

  it("persists parking state across daemon restart and resumes exactly once on due retry time", async () => {
    const crew = makeCrew({ id: "crew_restart_retry" });
    let runCount = 0;
    let nextStatus: CrewRunOutput["status"] = "blocked";

    const env = createTestDaemon({
      prefix: "horizon-park-restart-retry-",
      crews: [crew],
      executeCrewRunImpl: async (input) => {
        runCount += 1;
        return makeRunOutput(input, { status: nextStatus, nextCheckSeconds: 300 });
      },
    });

    const s1 = await env.daemon.tickCrew(crew.id);
    expect(s1).not.toBeNull();
    expect(runCount).toBe(1);
    expect(env.daemon.getParkState(crew.id)?.crew.retryAtMs).toBe(env.getClock() + 300_000);
    env.daemon.stop();

    env.setClock(env.getClock() + 120_000);
    const inst2 = env.boot();
    expect(inst2.daemon.getParkState(crew.id)?.crew.reason).toBe("blocked");
    expect(inst2.daemon.getParkState(crew.id)?.crew.retryAtMs).toBe(1_765_000_300_000);

    inst2.daemon.start();
    inst2.daemon.wake(crew.id);
    await sleep(160);
    expect(await inst2.daemon.tickCrew(crew.id)).toBeNull();
    expect(runCount).toBe(1);

    env.setClock(1_765_000_299_999);
    expect(await inst2.daemon.tickCrew(crew.id)).toBeNull();
    expect(runCount).toBe(1);

    env.setClock(1_765_000_300_000);
    await sleep(140);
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

    expect(inst2.daemon.getParkState(crew.id)?.crew.retryAtMs).toBe(1_765_000_600_000);
    await sleep(140);
    expect(await inst2.daemon.tickCrew(crew.id)).toBeNull();
    expect(runCount).toBe(2);

    nextStatus = "progressed";
    env.setClock(1_765_000_600_000);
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
    let phase: "ask_question" | "after_answer_blocked" | "after_answer_progressed" = "ask_question";

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes("You write short, crystal-clear Inbox messages")) {
        return openAiJson(init, {
          title: "Clarify base branch for audit",
          summary: "The checkout is missing the base commit needed for diff review.",
          proposedAction: "Reply with the base branch name so the crew can continue.",
        });
      }
      llmLeadCalls += 1;
      if (phase === "ask_question") {
        return openAiJson(init, {
          type: "final",
          status: "needs_human_input",
          action: "Clarify base branch",
          summary: "Need base branch confirmation before running diff audit.",
          inboxQuestion: "Which base branch should I diff against?",
          nextCheckSeconds: 120,
        });
      }
      if (phase === "after_answer_blocked") {
        return openAiJson(init, {
          type: "final",
          status: "blocked",
          action: "Re-checked after answer",
          summary: "Still waiting for CI mirror sync.",
          nextCheckSeconds: 300,
        });
      }
      return openAiJson(init, {
        type: "final",
        status: "progressed",
        action: "Completed audit after human answer",
        summary: "Used main branch from Inbox answer and completed audit.",
        nextCheckSeconds: 120,
      });
    };

    const targetCrew = makeCrew({
      id: "crew/case-123",
      name: "Audit Crew",
      nudges: ["Audit latest PR changes"],
    });
    const {
      cp: cp1,
      baseUrl: baseUrl1,
      token: token1,
    } = await createTestControlPlane({
      dir,
      nowMs: () => clock,
      fetchImpl: mockFetch,
      crew: targetCrew,
    });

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
    expect(park1?.crew.reason).toBe("needs_human_input");
    expect(park1?.crew.retryAtMs).toBeNull();
    expect(park1?.crew.waitingInboxItemIds).toEqual([questionId]);

    clock += 600_000;
    cp1.daemon.start();
    await jsonReq(
      `${baseUrl1}/api/crews/${encodeURIComponent(targetCrew.id)}/nudge`,
      {
        text: "Audit latest PR changes",
      },
      "POST",
      token1,
    );
    await sleep(160);
    expect(await cp1.daemon.tickCrew(targetCrew.id)).toBeNull();
    expect(llmLeadCalls).toBe(1);
    expect(
      cp1.getState().inbox.filter((i) => i.crewId === targetCrew.id && i.status === "open"),
    ).toHaveLength(1);

    await cp1.close();
    clock += 120_000;
    const {
      cp: cp2,
      baseUrl: baseUrl2,
      token: token2,
    } = await createTestControlPlane({
      dir,
      nowMs: () => clock,
      fetchImpl: mockFetch,
      autoStartDaemon: true,
    });

    await sleep(160);
    expect(await cp2.daemon.tickCrew(targetCrew.id)).toBeNull();
    expect(llmLeadCalls).toBe(1);

    phase = "after_answer_blocked";
    const resolveRes = await jsonReq(
      `${baseUrl2}/api/inbox/${encodeURIComponent(questionId)}/resolve`,
      { decision: "approve", resolutionNote: "Use main as base branch." },
      "POST",
      token2,
    );
    expect(resolveRes.status).toBe(200);
    cp2.daemon.wake(targetCrew.id);
    cp2.daemon.wake(targetCrew.id);

    await sleep(180);
    expect(llmLeadCalls).toBe(2);
    expect(cp2.daemon.getParkState(targetCrew.id)?.crew.reason).toBe("blocked");
    expect(await cp2.daemon.tickCrew(targetCrew.id)).toBeNull();
    expect(
      cp2.bus
        .replay(1)
        .some(
          (e) =>
            e.topic === "crew.park.resumed" &&
            (e.payload as { resumeReason?: string }).resumeReason === "inbox_answered",
        ),
    ).toBe(true);

    phase = "after_answer_progressed";
    clock += 300_000;
    const s3 = await cp2.daemon.tickCrew(targetCrew.id);
    expect(s3).not.toBeNull();
    expect(llmLeadCalls).toBe(3);
    expect(cp2.daemon.getParkState(targetCrew.id)).toBeNull();
  });

  it("lets unrelated work proceed: other crews, new backlog items, entity-blocked triggers with other actionable work, and unrelated vs relevant triggers", async () => {
    const crewA = makeCrew({ id: "crew_a", name: "Crew A" });
    const crewB = makeCrew({ id: "crew_b", name: "Crew B" });
    const executed: { readonly crewId: string; readonly triggerEntity?: string }[] = [];
    const nextStatusByCrew = new Map<string, CrewRunOutput["status"]>([
      [crewA.id, "blocked"],
      [crewB.id, "progressed"],
    ]);

    const env = createTestDaemon({
      prefix: "horizon-park-unrelated-",
      crews: [crewA, crewB],
      initialClock: 1_765_300_000_000,
      tickIntervalMs: 120_000,
      executeCrewRunImpl: async (input) => {
        executed.push({
          crewId: input.crew.id,
          ...(input.trigger?.entityKey ? { triggerEntity: input.trigger.entityKey } : {}),
        });
        return makeRunOutput(input, {
          status: nextStatusByCrew.get(input.crew.id) ?? "progressed",
          nextCheckSeconds: 300,
        });
      },
    });

    const crewADir = join(env.dir, "crews", crewSlug(crewA.id));
    upsertBacklogItem(
      crewADir,
      {
        id: "wi_a1",
        title: "Investigate PR #1",
        status: "blocked",
        blocker: "Missing base commit",
        entityKey: "pr/acme/repo/1",
      },
      env.getClock(),
    );

    await env.daemon.tickCrew(crewA.id);
    expect(env.daemon.getParkState(crewA.id)?.crew.parkedEntityKeys).toEqual(["pr/acme/repo/1"]);
    expect(await env.daemon.tickCrew(crewA.id)).toBeNull();

    const bRun = await env.daemon.tickCrew(crewB.id);
    expect(bRun).not.toBeNull();
    expect(executed.filter((e) => e.crewId === crewB.id)).toHaveLength(1);

    nextStatusByCrew.set(crewA.id, "progressed");
    const unrelatedTrigger: InboundCrewTrigger = {
      triggerKind: "webhook",
      actor: "teammate",
      topic: "webhook.github.pull_request",
      payload: { number: 2 },
      entityKey: "pr/acme/repo/2",
    };
    const pr2Run = await env.daemon.tickCrew(crewA.id, unrelatedTrigger);
    expect(pr2Run).not.toBeNull();
    expect(executed.at(-1)).toEqual({ crewId: crewA.id, triggerEntity: "pr/acme/repo/2" });
    expect(env.daemon.getParkState(crewA.id)?.crew.parkedEntityKeys).toEqual(["pr/acme/repo/1"]);
    expect(await env.daemon.tickCrew(crewA.id)).toBeNull();

    env.setClock(env.getClock() + 10_000);
    upsertBacklogItem(
      crewADir,
      {
        id: "wi_a2",
        title: "Fix unrelated flaky test",
        status: "ready",
        entityKey: "issue/acme/repo/99",
      },
      env.getClock(),
    );
    const wi2Run = await env.daemon.tickCrew(crewA.id);
    expect(wi2Run).not.toBeNull();
    expect(env.daemon.getParkState(crewA.id)).toBeNull();

    nextStatusByCrew.set(crewA.id, "blocked");
    await env.daemon.tickCrew(crewA.id, {
      triggerKind: "webhook",
      actor: "github",
      topic: "webhook.github.pull_request",
      payload: { number: 1 },
      entityKey: "pr/acme/repo/1",
    });
    expect(env.daemon.getParkState(crewA.id)).toBeNull();

    nextStatusByCrew.set(crewA.id, "progressed");
    expect(await env.daemon.tickCrew(crewA.id)).not.toBeNull();

    upsertBacklogItem(
      crewADir,
      {
        id: "wi_a2",
        title: "Fix unrelated flaky test",
        status: "blocked",
        blocker: "Waiting on CI runner",
        entityKey: "issue/acme/repo/99",
      },
      env.getClock() + 1_000,
    );
    nextStatusByCrew.set(crewA.id, "blocked");
    await env.daemon.tickCrew(crewA.id);
    expect(env.daemon.getParkState(crewA.id)?.crew.parkedEntityKeys).toContain("pr/acme/repo/1");

    nextStatusByCrew.set(crewA.id, "progressed");
    const relevantTrigger: InboundCrewTrigger = {
      triggerKind: "webhook",
      actor: "maintainer",
      topic: "webhook.github.push",
      payload: { ref: "refs/heads/main" },
      entityKey: "pr/acme/repo/1",
    };
    expect(await env.daemon.tickCrew(crewA.id, relevantTrigger)).not.toBeNull();
    expect(env.daemon.getParkState(crewA.id)).toBeNull();
  });

  it("deduplicates open Inbox questions by crew and context without collapsing distinct contexts, crews, or approvals", async () => {
    const crewA = makeCrew({ id: "crew_dedupe_a", name: "Dedupe Crew A" });
    const crewB = makeCrew({ id: "crew_dedupe_b", name: "Dedupe Crew B" });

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

    const approval1 = makeInboxQuestion(crewA, {
      id: "inb_app_1",
      category: "approval",
      title: "Send launch email",
      contextEntity: "",
    });
    const approval2 = makeInboxQuestion(crewA, {
      id: "inb_app_2",
      category: "approval",
      title: "Rotate webhook secret",
      contextEntity: "",
    });
    const mApp = mergeInboxItemsForCrew([approval1], crewA.id, [approval2]);
    expect(mApp.mergedInbox).toHaveLength(2);
    expect(mApp.freshInboxItems).toHaveLength(1);

    let call = 0;
    const env = createTestDaemon({
      prefix: "horizon-park-inbox-dedupe-",
      crews: [crewA],
      initialClock: 1_765_400_000_000,
      tickIntervalMs: 120_000,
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
    });

    await env.daemon.tickCrew(crewA.id);
    expect(
      env.getState().inbox.filter((i) => i.crewId === crewA.id && i.status === "open"),
    ).toHaveLength(1);
    expect(env.daemon.getParkState(crewA.id)?.crew.waitingInboxItemIds).toEqual(["inb_gen_1"]);

    env.setClock(env.getClock() + 10_000);
    env.setState(addNudge(env.getState(), crewA.id, "Check again after mirror sync"));
    await env.daemon.tickCrew(crewA.id);

    const openAfter2 = env
      .getState()
      .inbox.filter((i) => i.crewId === crewA.id && i.status === "open");
    expect(openAfter2).toHaveLength(1);
    expect(openAfter2[0]?.id).toBe("inb_gen_1");
    expect(env.daemon.getParkState(crewA.id)?.crew.waitingInboxItemIds).toEqual(["inb_gen_1"]);
    expect(env.bus.replay(1).filter((e) => e.topic === "inbox.item.created")).toHaveLength(1);
  });

  it("runs a parked crew once on explicit operator actions while keeping sweeps and unchanged nudges parked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-park-operator-force-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const clock = 1_765_500_000_000;
    let leadCalls = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes("You write short, crystal-clear Inbox messages")) {
        return openAiJson(init, {
          title: "Confirm deployment window",
          summary: "Need operator confirmation before deploying.",
          proposedAction: "Reply with the target window.",
        });
      }
      if (sys.includes("trigger_crew_run")) {
        return openAiJson(init, {
          reply: "Triggered a fresh run.",
          actions: [{ type: "trigger_crew_run", crewId: "crew/operator-force" }],
          references: [],
        });
      }
      leadCalls += 1;
      return openAiJson(init, {
        type: "final",
        status: "needs_human_input",
        action: "Wait for window confirmation",
        summary: "Waiting on operator confirmation.",
        inboxQuestion: "Which deployment window should I use?",
        nextCheckSeconds: 300,
      });
    };

    const crew = makeCrew({
      id: "crew/operator-force",
      name: "Release Crew",
      dailyBudgetUsd: 25,
      nudges: ["Check release status"],
    });
    const { cp, baseUrl, token } = await createTestControlPlane({
      dir,
      nowMs: () => clock,
      fetchImpl: mockFetch,
      crew,
    });
    const crewPath = `${baseUrl}/api/crews/${encodeURIComponent(crew.id)}`;

    await cp.daemon.tickCrew(crew.id);
    expect(leadCalls).toBe(1);
    expect(cp.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    cp.daemon.start();
    await jsonReq(`${crewPath}/nudge`, { text: "Check release status" }, "POST", token);
    await sleep(140);
    expect(leadCalls).toBe(1);

    expect((await jsonReq(`${crewPath}/tick`, undefined, "POST", token)).status).toBe(200);
    expect(leadCalls).toBe(2);
    expect(cp.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    await jsonReq(crewPath, { dailyBudgetUsd: 60 }, "PATCH", token);
    await sleep(140);
    expect(leadCalls).toBe(3);
    expect(cp.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    await jsonReq(`${crewPath}/status`, { status: "active" }, "POST", token);
    await sleep(140);
    expect(leadCalls).toBe(4);
    expect(cp.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    const chatRes = await jsonReq(
      `${baseUrl}/api/chat`,
      {
        message: "Run Release Crew right now",
        crewId: crew.id,
        mode: "configure",
      },
      "POST",
      token,
    );
    expect(chatRes.status).toBe(200);
    await sleep(140);
    expect(leadCalls).toBe(5);
    expect(cp.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    await sleep(140);
    expect(leadCalls).toBe(5);
  });

  it("never parks when toolBlockerVerdicts contain an unsupported verdict even with an unrelated open Inbox question", async () => {
    const crew = makeCrew({ id: "crew_unsupported_claim" });
    const unrelatedOpen = makeInboxQuestion(crew, {
      id: "inb_unrelated_open",
      contextEntity: "pr/acme/repo/old",
    });
    let runs = 0;

    const env = createTestDaemon({
      prefix: "horizon-park-unsupported-",
      crews: [crew],
      inbox: [unrelatedOpen],
      tickIntervalMs: 120_000,
      executeCrewRunImpl: async (input) => {
        runs += 1;
        return makeRunOutput(input, {
          status: runs === 1 ? "needs_human_input" : "blocked",
          toolBlockerVerdicts: [
            {
              tool: "sandbox.repoSync",
              classification: "never_dispatched",
              supported: false,
              reason: "Tool is in catalog but was never dispatched in this context.",
            },
          ],
        });
      },
    });

    await env.daemon.tickCrew(crew.id);
    expect(runs).toBe(1);
    expect(env.daemon.getParkState(crew.id)).toBeNull();

    const s2 = await env.daemon.tickCrew(crew.id);
    expect(s2).not.toBeNull();
    expect(runs).toBe(2);
    expect(env.daemon.getParkState(crew.id)).toBeNull();
  });

  it("backs off without a retry storm when a resumed park throws and preserves retryAtMs: null on an unrelated trigger error", async () => {
    const crew = makeCrew({ id: "crew_error_backoff" });
    let runs = 0;
    let mode: "park_inbox" | "throw" = "park_inbox";

    const env = createTestDaemon({
      prefix: "horizon-park-backoff-",
      crews: [crew],
      tickIntervalMs: 40,
      executeCrewRunImpl: async (input) => {
        runs += 1;
        if (mode === "throw") {
          throw new Error("Simulated LLM outage");
        }
        return makeRunOutput(input, {
          status: "needs_human_input",
          createdInboxItems: [makeInboxQuestion(crew, { id: "inb_wait_1", contextEntity: "pr/1" })],
        });
      },
    });

    const crewDir = join(env.dir, "crews", crewSlug(crew.id));
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_b1",
        title: "Investigate PR #1",
        status: "blocked",
        blocker: "Need decision",
        entityKey: "pr/1",
      },
      env.getClock(),
    );

    await env.daemon.tickCrew(crew.id);
    expect(runs).toBe(1);
    expect(env.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    mode = "throw";
    const unrelatedRes = await env.daemon.tickCrew(crew.id, {
      triggerKind: "webhook",
      actor: "github",
      topic: "webhook.github.pull_request",
      payload: { number: 2 },
      entityKey: "pr/2",
    });
    expect(unrelatedRes).toBeNull();
    expect(runs).toBe(2);
    expect(env.daemon.getParkState(crew.id)?.crew.retryAtMs).toBeNull();

    env.daemon.start();
    env.setState(addNudge(env.getState(), crew.id, "Retry after network blip"));
    env.daemon.wake(crew.id);

    await sleep(220);
    expect(runs).toBe(3);
    expect(env.daemon.getParkState(crew.id)).toBeNull();
  });
});
