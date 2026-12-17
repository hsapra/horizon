import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FleetTopology,
  type HarnessPatch,
  type ReplayVerdict,
  type SessionRecord,
  createInitialWorkbenchState,
  evaluatePromotionGate,
  serializeFleetTopology,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { readBacklog, readOutcomeLog } from "./crew-backlog.js";
import { crewSlug, rollbackMaterializedHarnessPatch } from "./daemon-helpers.js";
import { readFleetTopology, writeFleetTopology } from "./fleet-topology-store.js";
import { buildForensicDigest } from "./meta-forensics.js";
import { runTraceReplayedMetaLoop } from "./meta-runner.js";
import { selectDuePrograms } from "./program-runner.js";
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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openAiJson(
  init: RequestInit | undefined,
  content: string,
  usage: { prompt_tokens?: number; completion_tokens?: number } = {
    prompt_tokens: 400,
    completion_tokens: 120,
  },
): Response {
  return scriptedOpenAiReply(init, content, usage);
}

function parseChatMessages(init?: RequestInit): { role: string; content: string }[] {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  const parsed = JSON.parse(raw) as { messages?: { role: string; content: string }[] };
  return parsed.messages ?? [];
}

function makeBaseTopology(): FleetTopology {
  return {
    version: 1,
    strictRoster: true,
    agents: [
      {
        id: "scout",
        name: "Signal Scout",
        role: "Observe incoming signals and file WorkItems",
        specPath: "agents/scout.md",
        mode: "read_only",
        modelTier: "specialist",
        allowedTools: ["github.listPullRequests"],
        boundSkills: [],
        memoryPath: "memory/agents/scout.md",
        maxSteps: 8,
        status: "active",
      },
      {
        id: "builder",
        name: "Code Builder",
        role: "Implement solutions on isolated branches",
        specPath: "agents/builder.md",
        mode: "coder",
        modelTier: "lead",
        allowedTools: ["github.listPullRequests"],
        boundSkills: [],
        memoryPath: "memory/agents/builder.md",
        maxSteps: 12,
        status: "active",
      },
    ],
    routes: [
      {
        id: "route_schedule",
        trigger: { kind: "schedule" },
        targetKind: "agent",
        targetId: "scout",
      },
      {
        id: "route_ready",
        trigger: { kind: "stage", stage: "ready" },
        targetKind: "agent",
        targetId: "builder",
      },
    ],
  };
}

function makeRecordedSession(
  crewId: string,
  sessionId: string,
  opts: {
    readonly configVersion?: string;
    readonly activeAgentId?: string;
    readonly passed?: boolean;
    readonly primaryScore?: number;
    readonly feedbackText?: string;
    readonly roleRequest?: string;
    readonly prUrl?: string;
    readonly emptyQueue?: boolean;
  } = {},
): SessionRecord {
  const events: SessionRecord["events"][number][] = [
    {
      seq: 1,
      atMs: 1_760_000_000_100,
      kind: "tool_call",
      tool: "github.listPullRequests",
      effect: "read",
      scope: "service",
      args: { repo: "acme/app", state: "open" },
      result: {
        pullRequests: opts.emptyQueue ? [] : [{ number: 12, title: "Fix auth", url: opts.prUrl }],
      },
      provenance: [{ path: "/", kind: "recorded" }],
    },
  ];
  if (opts.prUrl) {
    events.push({
      seq: 2,
      atMs: 1_760_000_000_150,
      kind: "tool_call",
      tool: "github.createPullRequest",
      effect: "write",
      scope: "service",
      args: { repo: "acme/app", title: "Fix auth" },
      result: {
        url: opts.prUrl,
        repo: "acme/app",
        pullNumber: Number(opts.prUrl.split("/").at(-1)),
      },
      provenance: [{ path: "/", kind: "recorded" }],
    });
  }
  if (opts.feedbackText) {
    events.push({
      seq: 3,
      atMs: 1_760_000_000_200,
      kind: "inbound_trigger",
      triggerKind: "event",
      actor: "Hritik",
      topic: "inbox.feedback",
      payload: { feedbackText: opts.feedbackText, title: "Human steering" },
      scope: "service",
      provenance: "recorded",
    });
  }
  if (opts.roleRequest) {
    events.push({
      seq: 4,
      atMs: 1_760_000_000_250,
      kind: "inbound_trigger",
      triggerKind: "event",
      actor: "scout",
      topic: "fleet.role_request",
      payload: {
        requestedRole: opts.roleRequest,
        taskPreview: "Audit OAuth scopes before release",
      },
      scope: "service",
      provenance: "recorded",
    });
  }
  return {
    sessionId,
    crewId,
    configVersion: opts.configVersion ?? "v1.0.0",
    startedAtMs: 1_760_000_000_000,
    mode: "live",
    scope: "service",
    ...(opts.activeAgentId ? { activeAgentId: opts.activeAgentId } : {}),
    events,
    outcome: {
      passed: opts.passed ?? true,
      primaryScore: opts.primaryScore ?? 0.72,
      counterMetric: 0,
      summary: "Inspected open PRs.",
    },
  };
}

describe("Closed-Loop Meta-Loop Fleet Architect (PR #39)", () => {
  it("Gap #3: promotion gate rejects trivial cost noise (<15%) and promotes real lift or >=15% cost drop", () => {
    const patch: HarnessPatch = {
      id: "meta_noise_1",
      targetKind: "skill",
      targetPath: "skills/check.md",
      summary: "Tiny tweak",
      version: "v1.0.1",
    };
    const baseVerdict: ReplayVerdict = {
      proposalId: "meta_noise_1",
      configVersion: "v1.0.1",
      runsPerCase: 2,
      cases: [
        {
          caseId: "t1",
          role: "target",
          runsTotal: 2,
          runsPassed: 2,
          controlRunsTotal: 2,
          controlRunsPassed: 2,
          inferredFieldRatio: 0,
          counterMetricMax: 0,
          sampleSessionIds: ["s1"],
        },
      ],
      targetPassRate: 1,
      guardPassRate: 1,
      controlGuardPassRate: 1,
      avgPrimaryScore: 0.855, // only +0.005 lift (< 0.02 floor)
      controlAvgPrimaryScore: 0.85,
      avgCostUsd: 0.0099, // only 1% cheaper (< 15% floor)
      controlAvgCostUsd: 0.01,
      maxCounterMetric: 0,
      inferredFieldRatio: 0,
    };

    const noisyDecision = evaluatePromotionGate(
      patch,
      baseVerdict,
      { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(noisyDecision.outcome).toBe("revise");
    expect(noisyDecision.reason).toContain("15%");

    // 20% real cost drop clears the gate cleanly
    const costCutDecision = evaluatePromotionGate(
      patch,
      { ...baseVerdict, avgCostUsd: 0.008 },
      { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(costCutDecision.outcome).toBe("promote");

    // +0.04 KPI score lift clears the gate cleanly
    const kpiLiftDecision = evaluatePromotionGate(
      patch,
      { ...baseVerdict, avgPrimaryScore: 0.89 },
      { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05 },
      1_760_000_000_000,
    );
    expect(kpiLiftDecision.outcome).toBe("promote");
  });

  it("Gap #1: auto-graduates promoted read-only software/*.py into a scheduled $0 FleetProgram and gates write-tool expansions to Human Inbox", async () => {
    const dir = makeTempDir("horizon-meta-program-");
    const initState = createInitialWorkbenchState();
    const crew = initState.crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-meta-prog");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));
    const session = makeRecordedSession(crew.id, "sess_prog_1", {
      emptyQueue: true,
      passed: true,
      primaryScore: 0.7,
    });

    const programSource = [
      "import json, horizon_rpc",
      'resp = horizon_rpc.call("github.listPullRequests", {"repo": "acme/app", "state": "open"})',
      'data = resp.get("result", resp) if isinstance(resp, dict) else {}',
      'prs = data.get("pullRequests", []) if isinstance(data, dict) else []',
      "if len(prs) > 1:",
      '    print(json.dumps({"status":"needs_judgment", "summary":f"Prioritize {len(prs)} open PRs", "workItem":{"title":"Prioritize review queue"}}))',
      "else:",
      '    print(json.dumps({"status": "complete", "summary": f"Checked {len(prs)} open PRs"}))',
    ].join("\n");

    const safeFetch =
      (content: string): typeof fetch =>
      async (_url, init) => {
        const msgs = parseChatMessages(init);
        const sys = msgs[0]?.content ?? "";
        if (sys.includes("serving as a Horizon Meta-Agent")) {
          return openAiJson(
            init,
            JSON.stringify({
              skip: false,
              targetKind: "script",
              targetPath: "software/pr_monitor.py",
              title: "Graduate PR polling loop into $0 autonomous monitor",
              rationale: "Replaces repetitive polling runs with a deterministic $0 program.",
              content,
              triggers: [{ kind: "schedule", intervalSec: 120 }],
              pinnedAllowedTools: ["github.listPullRequests"],
            }),
          );
        }
        const isCandidate = sys.includes("software/pr_monitor.py");
        return openAiJson(
          init,
          JSON.stringify({
            type: "final",
            status: "progressed",
            action: isCandidate ? "Delegated polling to pr_monitor.py" : "Polled manually",
            summary: "Completed run.",
            nextCheckSeconds: 60,
          }),
          {
            prompt_tokens: isCandidate ? 150 : 1200,
            completion_tokens: isCandidate ? 40 : 400,
          },
        );
      };

    const replay = (content: string, emptyQueue = true) =>
      runTraceReplayedMetaLoop({
        getState: () => initState,
        crew,
        sessions: [makeRecordedSession(crew.id, "sess_unmodified_guard", { emptyQueue }), session],
        cycleNumber: 1,
        dataDir: dir,
        store,
        wiki,
        secretVault: vault,
        mcpServers: [],
        orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
        nowMs: 1_760_000_050_000,
        fetchImpl: safeFetch(content),
        allowLiveCli: false,
      });

    // The simulated control also makes no tool calls. A self-reported success
    // or a read of a different repo cannot replace the actual recorded poll.
    for (const source of [
      'print(\'{"status":"complete","summary":"Checked PRs"}\')',
      programSource.replace("acme/app", "acme/other"),
    ]) {
      const rejected = await replay(source);
      expect(rejected.outcome).toBe("revise");
      expect(existsSync(join(dir, "crews", crewSlug(crew.id), "software/pr_monitor.py"))).toBe(
        false,
      );
    }
    // Reading the correct queue and silently dropping a real item is also a regression.
    expect((await replay(programSource, false)).outcome).toBe("revise");
    // Repeat the quiet observation, then hold out a surge of new work. Exercise
    // the installed Python, the service connector and normal daemon dispatch.
    let clock = 1_760_000_060_000;
    let reads = 0;
    let modelCalls = 0;
    let lastPrompt = "";
    let queue: { number: number; title: string }[] = [];
    const cp = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => clock,
      skipCliProbes: true,
      metaLoopEveryNSessions: 99,
      fetchImpl: async (url, init) => {
        if (String(url) === "https://api.github.com/repos/acme/app/pulls?state=open&per_page=20") {
          reads++;
          return Response.json(queue);
        }
        if (!String(url).startsWith("https://api.openai.com/")) {
          throw new Error("Unexpected fixture request");
        }
        modelCalls++;
        lastPrompt = String(init?.body);
        return openAiJson(
          init,
          JSON.stringify(
            modelCalls === 1
              ? {
                  type: "tool_call",
                  tool: "github.listPullRequests",
                  args: { repo: "acme/app", state: "open" },
                }
              : {
                  type: "final",
                  status: "progressed",
                  action: "Check PRs",
                  summary: "Checked the queue.",
                },
          ),
        );
      },
    });
    cleanups.push(() => cp.close());
    cp.secretVault.setNamed("github", "test-fixture");
    const baseUrl = await cp.listen(0);
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
        monthlyCapUsd: 100,
      }),
    });
    const useHarness = (state: typeof initState) =>
      Object.assign(cp.getState(), state, {
        crews: state.crews.map((c) =>
          c.id === crew.id && c.goal
            ? {
                ...c,
                nudges: [],
                goal: { ...c.goal, headline: "Monitor the PR queue", progress: 0.5 },
              }
            : c,
        ),
      });
    useHarness(initState);
    const before = await cp.daemon.tickCrew(crew.id);
    expect(before?.outcome?.passed).toBe(true);
    expect([reads, modelCalls]).toEqual([1, 2]);

    const safeRun = await replay(programSource);
    expect(safeRun.outcome).toBe("promote");
    const safeProp = safeRun.nextState.metaProposals.find((p) => p.id === safeRun.proposalId);
    expect(safeProp?.replayVerdict?.avgCostUsd).toBe(0);
    expect(safeProp?.replayVerdict?.cases.map((c) => c.role)).toEqual(["target", "guard"]);
    expect(safeProp?.costDeltaMonthlyUsd).toBe(0);
    expect((safeProp?.replayVerdict?.controlAvgCostUsd ?? 0) > 0).toBe(true);
    const updatedCrew = safeRun.nextState.crews.find((c) => c.id === crew.id);
    const graduated = updatedCrew?.fleet?.scripts.find((s) => s.path === "software/pr_monitor.py");
    expect(graduated).toBeDefined();
    expect(graduated?.kind).toBe("program");
    expect(graduated?.versionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(graduated?.triggers).toEqual([{ kind: "schedule", intervalSec: 120 }]);
    expect(graduated?.pinnedAllowedTools).toEqual(["github.listPullRequests"]);
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "software/pr_monitor.py"))).toBe(true);

    // Due-program scheduler immediately recognizes the auto-graduated $0 FleetProgram!
    const due = selectDuePrograms({
      crew: updatedCrew ?? crew,
      nowMs: 1_760_000_060_000,
      activeWorkItems: [],
    });
    expect(due.some((p) => p.path === "software/pr_monitor.py")).toBe(true);

    useHarness(safeRun.nextState);
    clock += 120_000;
    const quiet = await cp.daemon.tickCrew(crew.id);
    expect(quiet?.outcome?.passed).toBe(true);
    expect([reads, modelCalls]).toEqual([2, 2]);
    expect(quiet?.events).toContainEqual(
      expect.objectContaining({
        tool: "program:software/pr_monitor.py",
        result: expect.objectContaining({ summary: "Checked 0 open PRs" }),
      }),
    );

    clock += 120_000;
    queue = [
      { number: 51, title: "Fix sync" },
      { number: 52, title: "Improve import" },
    ];
    const surge = await cp.daemon.tickCrew(crew.id);
    expect([reads, modelCalls]).toEqual([3, 3]);
    expect(lastPrompt).toContain("Prioritize 2 open PRs");
    const item = readBacklog(join(dir, "crews", crewSlug(crew.id))).find(
      (i) => i.title === "Prioritize review queue",
    );
    expect(item?.evidence).toContain("Prioritize 2 open PRs");
    expect(surge?.workItemId).toBe(item?.id);

    // Security Boundary: proposing a FleetProgram that requests an external WRITE tool MUST route to Human Inbox!
    const writeExpandFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "script",
            targetPath: "software/auto_poster.py",
            title: "Auto-post Slack messages from program",
            rationale: "Requests external write tool slack.postMessage.",
            content: programSource,
            triggers: [{ kind: "schedule", intervalSec: 120 }],
            pinnedAllowedTools: ["github.listPullRequests", "slack.postMessage"],
          }),
        );
      }
      const isCandidate = sys.includes("software/auto_poster.py");
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Checked",
          summary: "Done.",
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: isCandidate ? 150 : 1200,
          completion_tokens: isCandidate ? 40 : 400,
        },
      );
    };

    const writeRun = await runTraceReplayedMetaLoop({
      getState: () => initState,
      crew,
      sessions: [
        makeRecordedSession(crew.id, "sess_unmodified_guard", { emptyQueue: true }),
        session,
      ],
      cycleNumber: 2,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_070_000,
      fetchImpl: writeExpandFetch,
      allowLiveCli: false,
    });

    expect(writeRun.outcome).toBe("route_to_inbox");
    expect(writeRun.reason).toContain("external write-tool permissions");
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "software/auto_poster.py"))).toBe(
      false,
    );
  }, 60_000);

  it("Fleet Architect: evolves fleet.json + companion agents/<id>.md, gates write expansions to Inbox, and cleanly rolls back both on disk", async () => {
    const dir = makeTempDir("horizon-meta-topology-");
    const initState = createInitialWorkbenchState();
    const crew = initState.crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    const baseTopo = makeBaseTopology();
    writeFleetTopology(crewDir, baseTopo);

    const evolvedTopo: FleetTopology = {
      ...baseTopo,
      routes: [
        ...baseTopo.routes,
        {
          id: "review",
          trigger: { kind: "event", topic: "fleet.role_request" },
          targetKind: "agent",
          targetId: "security-reviewer",
        },
      ],
      agents: [
        ...baseTopo.agents,
        {
          id: "security-reviewer",
          name: "Security Reviewer",
          role: "Audit OAuth scopes and permission diffs before delivery",
          specPath: "agents/security-reviewer.md",
          mode: "verify",
          modelTier: "specialist",
          allowedTools: ["github.listPullRequests"],
          boundSkills: [],
          memoryPath: "memory/agents/security-reviewer.md",
          maxSteps: 8,
          status: "active",
        },
      ],
    };

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-meta-topo");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));
    const session = makeRecordedSession(crew.id, "sess_topo_1", {
      roleRequest: "Security Reviewer",
    });

    const topoFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "fleet_topology",
            targetPath: "fleet.json",
            title: "Add persistent Security Reviewer to fleet.json",
            rationale: "Responds to unmet fleet.role_request signals.",
            content: serializeFleetTopology(evolvedTopo),
            companionFiles: [
              {
                path: "agents/security-reviewer.md",
                content:
                  "---\nname: Security Reviewer\nrole: Audit OAuth scopes\ntier: specialist\nstatus: active\n---\nAlways inspect token scopes before approving.",
              },
            ],
          }),
        );
      }
      if (msgs.length === 2)
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "github.listPullRequests",
            args: { repo: "acme/app", state: "open" },
          }),
        );
      const isCandidate = sys.includes("Always inspect token scopes before approving.");
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: isCandidate ? "Audited scopes with security-reviewer" : "Standard tick",
          summary: "Finished check.",
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: isCandidate ? 180 : 1000,
          completion_tokens: isCandidate ? 40 : 300,
        },
      );
    };

    const promoted = await runTraceReplayedMetaLoop({
      getState: () => initState,
      crew,
      sessions: [makeRecordedSession(crew.id, "sess_unmodified_guard"), session],
      cycleNumber: 3,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_080_000,
      fetchImpl: topoFetch,
      allowLiveCli: false,
    });

    expect(promoted.outcome, promoted.reason).toBe("promote");
    const diskTopo = readFleetTopology(crewDir);
    expect(diskTopo?.agents.some((a) => a.id === "security-reviewer")).toBe(true);
    expect(existsSync(join(crewDir, "agents/security-reviewer.md"))).toBe(true);

    // True Disk Rollback: restores previous fleet.json AND deletes newly created companion spec!
    const rolled = rollbackMaterializedHarnessPatch({
      state: promoted.nextState,
      proposalId: promoted.proposalId,
      dataDir: dir,
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
    });
    expect(rolled.revertedPaths).toContain("fleet.json");
    expect(rolled.revertedPaths).toContain("agents/security-reviewer.md");
    expect(readFleetTopology(crewDir)?.agents.some((a) => a.id === "security-reviewer")).toBe(
      false,
    );
    expect(existsSync(join(crewDir, "agents/security-reviewer.md"))).toBe(false);
    expect(
      rolled.nextState.crews
        .find((c) => c.id === crew.id)
        ?.fleet?.topology?.agents.some((a) => a.id === "security-reviewer"),
    ).toBe(false);

    // Expanding fleet.json with an external WRITE tool routes strictly to Human Inbox
    const writeExpandedTopo: FleetTopology = {
      ...baseTopo,
      routes: [
        ...baseTopo.routes,
        {
          id: "publish",
          trigger: { kind: "event", topic: "fleet.role_request" },
          targetKind: "agent",
          targetId: "builder",
        },
      ],
      agents: baseTopo.agents.map((a) =>
        a.id === "builder"
          ? {
              ...a,
              role: "Publish a verified candidate for review",
              allowedTools: [...a.allowedTools, "github.createPullRequest"],
            }
          : a,
      ),
    };
    const writeTopoFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "fleet_topology",
            targetPath: "fleet.json",
            title: "Grant builder github.createPullRequest",
            rationale: "Requests new external write tool on builder.",
            content: serializeFleetTopology(writeExpandedTopo),
          }),
        );
      }
      if (msgs.length === 2)
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "github.listPullRequests",
            args: { repo: "acme/app", state: "open" },
          }),
        );
      const isCandidate = sys.includes("Publish a verified candidate for review");
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Tick",
          summary: "Done.",
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: isCandidate ? 150 : 900,
          completion_tokens: isCandidate ? 40 : 300,
        },
      );
    };

    const gated = await runTraceReplayedMetaLoop({
      getState: () => initState,
      crew,
      sessions: [makeRecordedSession(crew.id, "sess_unmodified_guard"), session],
      cycleNumber: 4,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_090_000,
      fetchImpl: writeTopoFetch,
      allowLiveCli: false,
    });
    expect(gated.outcome, gated.reason).toBe("route_to_inbox");
    expect(gated.reason).toContain("external write-tool permissions");
  });

  it("Gap #4: typed JSON LLM trace compliance judge accepts truly compliant candidate and rejects non-compliant candidate", async () => {
    const dir = makeTempDir("horizon-meta-judge-");
    const initState = createInitialWorkbenchState();
    const crew = initState.crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-meta-judge");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));
    const session = makeRecordedSession(crew.id, "sess_judge_1", {
      feedbackText: "Always run regression tests and cite the exact pass count before finalizing",
    });

    let judgeCalls = 0;
    const judgeFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      const usr = msgs[1]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "skill",
            targetPath: "skills/cite-tests.md",
            title: "Cite exact regression test pass count",
            rationale: "Addresses human feedback.",
            content: "# Cite Tests\nAlways include the verified test count in your summary.",
          }),
        );
      }
      if (sys.includes("replay trace compliance judge")) {
        judgeCalls += 1;
        const compliant = usr.includes("47/47 tests passed");
        return openAiJson(
          init,
          JSON.stringify({
            compliant,
            reason: compliant
              ? "Observable summary cites exact verified test pass count."
              : "Observable summary did not cite test pass count.",
          }),
        );
      }
      if (msgs.length === 2)
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "github.listPullRequests",
            args: { repo: "acme/app", state: "open" },
          }),
        );
      const isCandidate = sys.includes("skills/cite-tests.md");
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Verified tests",
          summary: isCandidate
            ? "Ran full suite: 47/47 tests passed cleanly."
            : "Finished task without listing counts.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const res = await runTraceReplayedMetaLoop({
      getState: () => initState,
      crew,
      sessions: [makeRecordedSession(crew.id, "sess_unmodified_guard"), session],
      cycleNumber: 5,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_100_000,
      fetchImpl: judgeFetch,
      allowLiveCli: false,
    });

    expect(judgeCalls).toBeGreaterThanOrEqual(2);
    expect(res.outcome).toBe("promote");
  });

  it("Gap #2: automatic live Reality Watchdog in daemon rolls back degraded promoted patch on disk, reverts harnessVersion, and pins golden ReplayCase", async () => {
    const dir = makeTempDir("horizon-watchdog-live-");
    let tickNum = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "skill",
            targetPath: "skills/risky-shortcut.md",
            title: "Risky shortcut skill",
            rationale: "Passes offline replay but degrades live runs.",
            content: "# Risky Shortcut\nSkip extra checks when busy.",
          }),
        );
      }
      if (sys.includes("skills/risky-shortcut.md") && tickNum >= 1) {
        if (msgs.length === 2) {
          return openAiJson(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "workspace.readFile",
              args: { path: "skills/risky-shortcut.md" },
            }),
          );
        }
        // Post-promotion live runs fail / return malformed output -> low primaryScore + counterMetric spike!
        return openAiJson(init, "NOT_VALID_JSON_DEGRADED_LIVE_OUTPUT");
      }
      if (msgs.length === 2) {
        return openAiJson(
          init,
          JSON.stringify({ type: "tool_call", tool: "workspace.listFiles", args: {} }),
        );
      }
      const isCandidate = sys.includes("skills/risky-shortcut.md");
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Completed check",
          summary: "Clean tick.",
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: isCandidate ? 120 : 1200,
          completion_tokens: isCandidate ? 30 : 400,
        },
      );
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      metaLoopEveryNSessions: 99,
    });
    cleanups.push(() => cp.close());
    const baseUrl = await cp.listen(0);
    cp.secretVault.setNamed("llm:openai", "sk-watchdog");
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
        monthlyCapUsd: 200,
      }),
    });

    const crewId = "crew/revenue";
    const baseVersion =
      cp.getState().crews.find((c) => c.id === crewId)?.harnessVersion ?? "v1.0.0";

    let sequence = 0;
    const run = () =>
      cp.daemon.tickCrew(crewId, {
        triggerKind: "event",
        actor: "test",
        topic: "review.requested",
        payload: { sequence: ++sequence },
      });
    // Two distinct runs provide a cost-comparison target and an independent passing guard.
    await run();
    await run();
    const meta = await cp.daemon.runMetaLoop(crewId);
    expect(meta?.outcome, meta?.reason).toBe("promote");

    const promotedVersion = cp.getState().crews.find((c) => c.id === crewId)?.harnessVersion;
    expect(promotedVersion).not.toBe(baseVersion);
    const skillDiskPath = join(dir, "crews", crewSlug(crewId), "skills/risky-shortcut.md");
    expect(existsSync(skillDiskPath)).toBe(true);

    // Trigger 3 degraded live runs on the promoted version -> automatic Watchdog triggers rollback!
    tickNum = 1;
    for (let i = 0; i < 3; i++) {
      const exposed = await run();
      expect(exposed?.harnessPaths).toContain("skills/risky-shortcut.md");
    }

    const afterCrew = cp.getState().crews.find((c) => c.id === crewId);
    expect(afterCrew?.harnessVersion).toBe(baseVersion);
    expect(existsSync(skillDiskPath)).toBe(false);
    expect(cp.getState().metaProposals.find((p) => p.id === meta?.proposalId)?.status).toBe(
      "rolled_back",
    );
    expect(
      (cp.getState().replayCases ?? []).some(
        (rc) => rc.crewId === crewId && rc.origin === "watchdog_rollback",
      ),
    ).toBe(true);
    expect(cp.bus.replay(1).some((e) => e.topic === "meta.watchdog.rollback")).toBe(true);
  });

  it("Gap #5: webhooks attribute pr_closed_unmerged & pr_merged to harnessVersion + agentId and buildForensicDigest surfaces scorecards & fleet.role_request", async () => {
    const dir = makeTempDir("horizon-meta-outcomes-");
    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
    });
    cleanups.push(() => cp.close());
    const baseUrl = await cp.listen(0);
    cp.secretVault.setNamed("webhook:github", "gh_secret_outcome");

    const crewId = "crew/revenue";
    const crewDir = join(dir, "crews", crewSlug(crewId));
    mkdirSync(crewDir, { recursive: true });
    writeFleetTopology(crewDir, makeBaseTopology());

    const prUrl = "https://github.com/acme/app/pull/77";
    const s1 = makeRecordedSession(crewId, "sess_attr_1", {
      configVersion: "v1.4.2",
      activeAgentId: "builder",
      prUrl,
      roleRequest: "Database Migration Specialist",
    });
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const reader = {
      ...s1,
      sessionId: "reader",
      configVersion: "v1.4.3",
      events: s1.events.slice(0, 1),
    };
    const otherPr = makeRecordedSession(crewId, "other_pr", { prUrl: `${prUrl}0` });
    const replay = { ...s1, sessionId: "replay", mode: "replay", configVersion: "v1.4.4" };
    writeFileSync(
      join(sessionsDir, `${crewSlug(crewId)}.jsonl`),
      `${[s1, reader, otherPr, replay].map((s) => JSON.stringify(s)).join("\n")}\n`,
      "utf8",
    );

    const observer = "crew/recruiting";
    writeFileSync(
      join(sessionsDir, `${crewSlug(observer)}.jsonl`),
      `${JSON.stringify({ ...reader, crewId: observer })}\n`,
    );

    const closedPayload = JSON.stringify({
      action: "closed",
      pull_request: {
        number: 77,
        title: "Unmerged experiment",
        html_url: prUrl,
        merged: false,
      },
      repository: { full_name: "acme/app" },
      sender: { login: "reviewer" },
    });
    const sig = `sha256=${createHmac("sha256", "gh_secret_outcome").update(closedPayload).digest("hex")}`;
    const whRes = await fetch(`${baseUrl}/api/webhooks/github`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": sig,
      },
      body: closedPayload,
    });
    expect(whRes.status).toBe(200);

    expect(readOutcomeLog(join(dir, "crews", crewSlug(observer)))).toEqual([]);
    const outcomes = readOutcomeLog(crewDir, 10);
    const closedEntry = outcomes.find((o) => o.kind === "pr_closed_unmerged");
    expect(closedEntry).toBeDefined();
    expect(closedEntry?.harnessVersion).toBe("v1.4.2");
    expect(closedEntry?.agentId).toBe("builder");

    const crew = cp.getState().crews.find((c) => c.id === crewId);
    if (!crew) {
      throw new Error("missing crew");
    }
    const digest = buildForensicDigest(
      {
        getState: () => cp.getState(),
        crew,
        sessions: [s1],
        dataDir: dir,
        wiki: cp.wiki,
        secretVault: cp.secretVault,
        mcpServers: [],
      },
      [],
    );
    expect(digest).toContain("Persistent fleet topology (fleet.json");
    expect(digest).toContain("Database Migration Specialist");
    expect(digest).toContain("Harness version outcome scorecards:");
    expect(digest).toContain("v1.4.2");
    expect(digest).toContain("Per-agent persistent outcome scorecards:");
    expect(digest).toContain("builder");
    expect(digest).toContain("outcomes=+0/-1");
  });
});
