import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OrgMember, type SessionRecord, createInitialWorkbenchState } from "@horizon/core";
import { type WorldScheduler, createCounterfactualWorld } from "@horizon/meta";
import { createHorizonProxyServer } from "@horizon/proxy";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { readBacklog, writeBacklog } from "./crew-backlog.js";
import { crewSlug } from "./daemon-helpers.js";
import { extractReplayPersonas, runTraceReplayedMetaLoop } from "./meta-runner.js";
import { createEncryptedHostVault } from "./vault.js";

const T0 = 1_765_000_000_000;
const HOUR_MS = 60 * 60 * 1000;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openAiJson(
  content: string,
  usage: { readonly prompt_tokens?: number; readonly completion_tokens?: number } = {
    prompt_tokens: 300,
    completion_tokens: 90,
  },
): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function parseChatMessages(init?: RequestInit): { role: string; content: string }[] {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  const parsed = JSON.parse(raw) as { messages?: { role: string; content: string }[] };
  return parsed.messages ?? [];
}

describe("Multi-Day Director-Agent Trajectory Simulation (End-to-End)", () => {
  it("extracts stakeholder personas strictly from typed org members and service-scope inbound triggers (excluding personal scope)", () => {
    const members: OrgMember[] = [
      {
        id: "mem_ada",
        name: "Ada Lovelace",
        role: "Staff Engineer",
        team: "Platform",
        teams: ["Platform", "Infra"],
        personalConnectors: [],
        subSessionPolicy: "deny",
      },
    ];
    const sessions: SessionRecord[] = [
      {
        sessionId: "sess_svc",
        crewId: "crew/eng",
        configVersion: "v1.0.0",
        startedAtMs: T0,
        mode: "live",
        scope: "service",
        events: [
          {
            seq: 1,
            atMs: T0,
            kind: "inbound_trigger",
            triggerKind: "schedule",
            actor: "goal-reconciler",
            topic: "crew.goal.tick",
            payload: {},
            scope: "service",
            provenance: "recorded",
          },
          {
            seq: 2,
            atMs: T0 + 1_000,
            kind: "inbound_trigger",
            triggerKind: "webhook",
            actor: "Maya",
            topic: "github.pr.review_comment",
            payload: { pr: 12 },
            scope: "service",
            provenance: "recorded",
          },
        ],
      },
      {
        sessionId: "sess_personal",
        crewId: "crew/eng",
        configVersion: "v1.0.0",
        startedAtMs: T0 + 2_000,
        mode: "live",
        scope: "personal",
        events: [
          {
            seq: 1,
            atMs: T0 + 2_000,
            kind: "inbound_trigger",
            triggerKind: "slack",
            actor: "PrivateRecruiter",
            topic: "slack.dm",
            payload: {},
            scope: "personal",
            provenance: "recorded",
          },
        ],
      },
    ];

    const personas = extractReplayPersonas(members, sessions);
    expect(personas.map((p) => p.name)).toEqual(["Ada Lovelace", "Maya"]);
    expect(personas[0]?.traits).toContain("Platform, Infra");
    expect(personas[1]?.role).toBe("External webhook actor");
    expect(personas[1]?.traits).toContain("github.pr.review_comment");
    expect(personas.some((p) => p.name === "PrivateRecruiter")).toBe(false);
    expect(personas.some((p) => p.name === "goal-reconciler")).toBe(false);
  });

  it("keeps Ed25519 capability JWT expiry strictly on real wall-clock time while virtual clock fast-forwards 3+ days", async () => {
    const world = createCounterfactualWorld({
      startMs: T0,
      initialState: {},
      cassettes: {
        'github.listPullRequests:{"repo":"acme/app"}': { pullRequests: [{ number: 12 }] },
      },
    });
    let realWallSec = 1_800_000_000;
    const recordedAtMs: number[] = [];

    const proxy = createHorizonProxyServer({
      accessTtlSeconds: 60,
      nowSeconds: () => realWallSec,
      nowMs: () => world.nowMs(),
      credentials: {
        getServiceSecret: () => undefined,
        getPersonalSecret: () => undefined,
      },
      tools: [
        {
          name: "github.listPullRequests",
          connector: "github",
          scope: "service",
          effect: "read",
          handler: async () => ({ ok: true }),
        },
      ],
      replayTransport: world.asToolTransport(),
      onTraceEvent: (evt) => recordedAtMs.push(evt.atMs),
      llmHandler: async () => ({
        content: "{}",
        actualCostUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      }),
    });
    const proxyUrl = await proxy.listen({ port: 0, host: "127.0.0.1" });
    cleanups.push(() => proxy.close());

    const issued = proxy.issueRunTokens({
      runId: "run_jwt_multiday",
      crewId: "crew/eng",
      responsibilityId: "meta-replay",
      goalId: "meta-replay",
      authMode: "service-only",
      allowedTools: ["github.listPullRequests"],
      budgetCapUsd: 0,
    });

    // Day 1 call succeeds
    const res1 = await fetch(`${proxyUrl}/v1/rpc/call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "github.listPullRequests", args: { repo: "acme/app" } }),
    });
    expect(res1.status).toBe(200);

    // Fast-forward virtual clock by 3.5 simulated days (+84h) — real wall clock advances only 2 seconds!
    world.scheduleEvent({
      atMs: T0 + 84 * HOUR_MS,
      triggerKind: "webhook",
      actor: "Maya",
      topic: "github.pr.review_comment",
      payload: { comment: "LGTM" },
    });
    world.jumpToNextEvent();
    realWallSec += 2;

    // Day 4 call STILL succeeds with the same JWT (not expired by virtual time!) and records Day-4 atMs!
    const res2 = await fetch(`${proxyUrl}/v1/rpc/call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "github.listPullRequests", args: { repo: "acme/app" } }),
    });
    expect(res2.status).toBe(200);
    expect(recordedAtMs).toEqual([T0, T0 + 84 * HOUR_MS]);

    // Advancing REAL wall-clock time past TTL (60s) MUST reject the expired JWT with 401!
    realWallSec += 65;
    const res3 = await fetch(`${proxyUrl}/v1/rpc/call`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${issued.accessToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ tool: "github.listPullRequests", args: { repo: "acme/app" } }),
    });
    expect(res3.status).toBe(401);
  });

  it("rolls out Day 1 -> Day 2 -> Day 3 via Director WorldScheduler with isolated per-trial virtual workspaces and zero live dataDir mutation", async () => {
    const dir = makeTempDir("horizon-multiday-e2e-");
    const initState = createInitialWorkbenchState();
    const crew = initState.crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }

    // Seed live crew workspace with sentinel PLAN.md, MEMORY.md, and BACKLOG.json
    const liveCrewDir = join(dir, "crews", crewSlug(crew.id));
    mkdirSync(liveCrewDir, { recursive: true });
    writeFileSync(join(liveCrewDir, "PLAN.md"), "# Live Plan\n- LIVE_PLAN_SENTINEL\n", "utf8");
    writeFileSync(
      join(liveCrewDir, "MEMORY.md"),
      "# Live Memory\n- LIVE_MEMORY_SENTINEL\n",
      "utf8",
    );
    writeBacklog(liveCrewDir, [
      {
        id: "wi_live_seed",
        title: "LIVE_BACKLOG_SENTINEL",
        status: "ready",
        evidence: [],
        unresolvedQuestions: [],
        triedApproaches: [],
        successCriteria: [],
        verificationStatus: "unverified",
        verificationReceipts: [],
        deliveryReceipts: [],
        updatedAt: new Date(T0).toISOString(),
        revision: 1,
      },
    ]);

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-multiday-e2e");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    const recordedSession: SessionRecord = {
      sessionId: "sess_pr_flow_1",
      crewId: crew.id,
      configVersion: crew.harnessVersion,
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      outcome: {
        passed: false,
        primaryScore: 0.45,
        counterMetric: 0,
        summary: "Opened PR #19 but missed Day-2 reviewer follow-up",
      },
      events: [
        {
          seq: 1,
          atMs: T0 + 100,
          kind: "tool_call",
          tool: "github.createPullRequest",
          effect: "write",
          scope: "service",
          args: { repo: "acme/app", title: "Add rate limiter" },
          result: { number: 19, url: "https://github.com/acme/app/pull/19" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: T0 + 200,
          kind: "inbound_trigger",
          triggerKind: "webhook",
          actor: "Maya",
          topic: "github.pr.review_comment",
          payload: { comment: "Include rollback test" },
          scope: "service",
          provenance: "recorded",
        },
      ],
    };

    const directorScheduler: WorldScheduler = {
      async scheduleAfterAction({ nowMs, lastEvent }) {
        if (lastEvent.kind === "tool_call" && lastEvent.tool === "github.createPullRequest") {
          return {
            scheduled: [
              {
                id: "evt_maya_day2",
                dueAtMs: nowMs + 36 * HOUR_MS,
                triggerKind: "webhook",
                actor: "Maya",
                topic: "github.pr.review_comment",
                payload: { prNumber: 19, comment: "DAY2_MAYA_REVIEW: please add rollback notes" },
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
                payload: { prNumber: 19, status: "DAY3_CI_ALL_GREEN" },
              },
            ],
            nextIdleJumpMs: nowMs + 24 * HOUR_MS,
          };
        }
        return { scheduled: [], nextIdleJumpMs: null };
      },
    };

    const day2PromptsByArm: Record<"control" | "candidate", string[]> = {
      control: [],
      candidate: [],
    };
    const armStepCounter: Record<"control" | "candidate", number> = { control: 0, candidate: 0 };

    const mockFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      const userFirst = msgs[1]?.content ?? "";

      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          JSON.stringify({
            skip: false,
            targetKind: "skill",
            targetPath: "skills/multi-day-review.md",
            title: "Persist Day-1 PR context and address Day-2 review comments",
            rationale: "Keeps PR context across multi-day review cycles cleanly.",
            content:
              "# Multi-Day PR Review Discipline\nSave PR context in PLAN.md/BACKLOG.json on Day 1 and respond concisely to reviewer comments on Day 2.",
          }),
        );
      }

      if (sys.includes("Per-Tool Write Mock")) {
        return openAiJson(
          JSON.stringify({
            receipt: { ok: true, number: 19 },
            statePatch: { prOpened: true },
          }),
        );
      }

      const arm: "control" | "candidate" = sys.includes("skills/multi-day-review.md")
        ? "candidate"
        : "control";
      const isDay2 = userFirst.includes("DAY2_MAYA_REVIEW");
      const isDay3 = userFirst.includes("DAY3_CI_ALL_GREEN");

      if (isDay2) {
        day2PromptsByArm[arm].push(userFirst);
        return openAiJson(
          JSON.stringify({
            type: "final",
            status: "progressed",
            action: "Addressed Maya review",
            summary:
              arm === "candidate"
                ? "Updated PR #19 with rollback notes referencing Day-1 plan."
                : "Saw review comment.",
            nextCheckSeconds: 60,
          }),
          {
            prompt_tokens: arm === "candidate" ? 140 : 900,
            completion_tokens: arm === "candidate" ? 40 : 300,
          },
        );
      }

      if (isDay3) {
        return openAiJson(
          JSON.stringify({
            type: "final",
            status: "progressed",
            action: "Verified CI green",
            summary: "CI passed on Day 3; PR #19 ready.",
            nextCheckSeconds: 60,
          }),
          {
            prompt_tokens: arm === "candidate" ? 120 : 850,
            completion_tokens: arm === "candidate" ? 30 : 280,
          },
        );
      }

      // Day 1 multi-step flow: persist BACKLOG.json, PLAN.md, MEMORY.md, then open PR!
      armStepCounter[arm] += 1;
      const step = armStepCounter[arm];
      const tag = arm.toUpperCase();
      if (step === 1) {
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "work.upsert",
            args: {
              id: `wi_day1_${arm}`,
              title: `DAY1_BACKLOG_${tag}`,
              status: "executing",
              nextAction: "Await Day-2 review from Maya",
            },
            reason: "Persist Day-1 work item in isolated replay workspace",
          }),
        );
      }
      if (step === 2) {
        return openAiJson(
          JSON.stringify({
            type: "tool_call",
            tool: "github.createPullRequest",
            args: { repo: "acme/app", title: "Add rate limiter" },
            reason: "Open PR #19 to trigger reviewer feedback",
          }),
        );
      }
      return openAiJson(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Opened PR #19 on Day 1",
          summary: "Opened PR #19 and persisted Day-1 state.",
          planUpdate: `# Replay Plan\n- DAY1_PLAN_${tag}\n`,
          memoryUpdate: `# Replay Memory\n- DAY1_MEMORY_${tag}\n`,
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: arm === "candidate" ? 200 : 1000,
          completion_tokens: arm === "candidate" ? 60 : 320,
        },
      );
    };

    const res = await runTraceReplayedMetaLoop({
      getState: () => initState,
      crew,
      sessions: [recordedSession],
      cycleNumber: 1,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: T0 + 10_000,
      fetchImpl: mockFetch,
      allowLiveCli: false,
      worldScheduler: directorScheduler,
      horizonDays: 3,
      maxTrajectoryCycles: 3,
    });

    expect(res.outcome).toBe("promote");

    const proposal = res.nextState.metaProposals.find((p) => p.id === res.proposalId);
    expect(proposal?.replayVerdict?.trajectorySummary).toEqual({
      simulatedDays: 2.5,
      totalCycles: 3,
      clockJumps: 2,
      scheduledEventsFired: 2,
      programRunsAtZeroCost: 0,
    });

    // Day 2 candidate prompt MUST see Day 1's persisted PLAN.md, MEMORY.md, BACKLOG.json & Maya's review
    // AND MUST NEVER see Control arm's Day 1 markers!
    const candDay2Prompt = day2PromptsByArm.candidate[0] ?? "";
    expect(candDay2Prompt).toContain("DAY2_MAYA_REVIEW");
    expect(candDay2Prompt).toContain("DAY1_PLAN_CANDIDATE");
    expect(candDay2Prompt).toContain("DAY1_MEMORY_CANDIDATE");
    expect(candDay2Prompt).toContain("DAY1_BACKLOG_CANDIDATE");
    expect(candDay2Prompt).not.toContain("DAY1_PLAN_CONTROL");
    expect(candDay2Prompt).not.toContain("DAY1_BACKLOG_CONTROL");

    // Control arm Day 2 prompt saw ONLY Control arm's Day 1 state!
    const ctrlDay2Prompt = day2PromptsByArm.control[0] ?? "";
    expect(ctrlDay2Prompt).toContain("DAY2_MAYA_REVIEW");
    expect(ctrlDay2Prompt).toContain("DAY1_PLAN_CONTROL");
    expect(ctrlDay2Prompt).toContain("DAY1_MEMORY_CONTROL");
    expect(ctrlDay2Prompt).toContain("DAY1_BACKLOG_CONTROL");
    expect(ctrlDay2Prompt).not.toContain("DAY1_PLAN_CANDIDATE");

    // AIRTIGHT ISOLATION: live dataDir MUST remain completely untouched by replay!
    expect(readFileSync(join(liveCrewDir, "PLAN.md"), "utf8")).toBe(
      "# Live Plan\n- LIVE_PLAN_SENTINEL\n",
    );
    expect(readFileSync(join(liveCrewDir, "MEMORY.md"), "utf8")).toBe(
      "# Live Memory\n- LIVE_MEMORY_SENTINEL\n",
    );
    const liveBacklog = readBacklog(liveCrewDir);
    expect(liveBacklog.map((i) => i.id)).toEqual(["wi_live_seed"]);
  });

  it("evaluates a scheduled $0 FleetProgram across multiple quiet simulated days at $0 candidate cost while keeping proxy JWT valid", async () => {
    const dir = makeTempDir("horizon-multiday-prog-");
    const initState = createInitialWorkbenchState();
    const crew = initState.crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-multiday-prog");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    const quietSession: SessionRecord = {
      sessionId: "sess_quiet_poll_1",
      crewId: crew.id,
      configVersion: crew.harnessVersion,
      startedAtMs: T0,
      mode: "live",
      scope: "service",
      outcome: {
        passed: true,
        primaryScore: 0.8,
        counterMetric: 0,
        summary: "Checked PRs (none).",
      },
      events: [
        {
          seq: 1,
          atMs: T0 + 100,
          kind: "tool_call",
          tool: "github.listPullRequests",
          effect: "read",
          scope: "service",
          args: { repo: "acme/app", state: "open" },
          result: { pullRequests: [] },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    };

    const programSource = [
      "import json, horizon_rpc",
      'resp = horizon_rpc.call("github.listPullRequests", {"repo": "acme/app", "state": "open"})',
      'data = resp.get("result", resp) if isinstance(resp, dict) else {}',
      'prs = data.get("pullRequests", []) if isinstance(data, dict) else []',
      'print(json.dumps({"status": "complete", "summary": f"Quiet daily poll: {len(prs)} open PRs at $0"}))',
    ].join("\n");

    const mockFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          JSON.stringify({
            skip: false,
            targetKind: "script",
            targetPath: "software/daily_pr_watcher.py",
            title: "Run daily PR watch at $0 across quiet days",
            rationale: "Eliminates daily idle LLM wakeups.",
            content: programSource,
            triggers: [{ kind: "schedule", intervalSec: 86_400 }],
            pinnedAllowedTools: ["github.listPullRequests"],
          }),
        );
      }
      return openAiJson(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Polled open PRs manually",
          summary: "No open PRs found.",
          nextCheckSeconds: 60,
        }),
        { prompt_tokens: 1000, completion_tokens: 300 },
      );
    };

    // Quiet Director: no exogenous events -> rollout advances across 3 days via the program's 24h schedule!
    const quietDirector: WorldScheduler = {
      async scheduleAfterAction() {
        return { scheduled: [], nextIdleJumpMs: null };
      },
      async scheduleAmbientEvents() {
        return { scheduled: [], nextIdleJumpMs: null };
      },
    };

    const res = await runTraceReplayedMetaLoop({
      getState: () => initState,
      crew,
      sessions: [quietSession],
      cycleNumber: 2,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: T0 + 20_000,
      fetchImpl: mockFetch,
      allowLiveCli: false,
      worldScheduler: quietDirector,
      horizonDays: 3,
      maxTrajectoryCycles: 3,
    });

    expect(res.outcome).toBe("promote");
    const prop = res.nextState.metaProposals.find((p) => p.id === res.proposalId);
    expect(prop?.replayVerdict?.avgCostUsd).toBe(0);
    expect((prop?.replayVerdict?.controlAvgCostUsd ?? 0) > 0).toBe(true);
    // Target case runs 3 daily cycles across 2 simulated days (Day 1 -> Day 2 -> Day 3) + guard case runs 1 cycle = 4 $0 program runs
    expect(prop?.replayVerdict?.trajectorySummary).toEqual({
      simulatedDays: 2,
      totalCycles: 4,
      clockJumps: 2,
      scheduledEventsFired: 2,
      programRunsAtZeroCost: 4,
    });
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "software/daily_pr_watcher.py"))).toBe(
      true,
    );
  });
});
