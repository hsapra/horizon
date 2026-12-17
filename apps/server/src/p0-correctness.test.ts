import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlobalEventBus } from "@horizon/bus";
import {
  type Crew,
  type HorizonWorkbenchState,
  type SessionRecord,
  type TraceEvent,
  computeRunOutcomeScore,
  createInitialWorkbenchState,
  extractRunScoreSignalsFromEvents,
  metricProgress,
} from "@horizon/core";
import type { ConnectedMcpServer } from "@horizon/proxy";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import { applyEmpiricalCrewMetrics } from "./daemon-helpers.js";
import { createCrewDaemon } from "./daemon.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import {
  buildLiveConnectorTools,
  collectRecentVerificationEvidence,
  hydratePrFilesFromRemoteSandbox,
  hydratePrFilesFromSandbox,
} from "./runner-connectors.js";
import { measuredReadings } from "./runner-helpers.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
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
    id: "crew_p0_test",
    name: "P0 Correctness Crew",
    status: "active",
    autonomy: "autonomous",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    spentDate: new Date().toISOString().slice(0, 10),
    goal: {
      headline: "Complete operational goal",
      kpiLabel: "Completed deliverables",
      currentLabel: "2",
      targetLabel: "10",
      progress: 0.2,
      progressSummary: "In progress",
    },
    nudges: [],
    guardrails: [],
    access: {
      ...base.access,
      surfaces: ["Slack"],
      serviceConnectors: [],
      personalConnectors: [],
      sharedTeams: [],
    },
    ...overrides,
  };
}

describe("P0 Correctness: MCP Approvals, Remote PR Integrity, Scheduler Coalescing, Budget Ledger & Honest Scoring", () => {
  it("enforces MCP ask_inbox approval even in autonomous mode and with allowAskInbox=true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p0-mcp-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const mcpServer: ConnectedMcpServer = {
      id: "srv_crm",
      name: "crm",
      logoId: "mcp",
      url: "https://mcp.example.test",
      status: "connected",
      tools: [
        {
          name: "delete_record",
          description: "Delete a CRM record",
          effect: "write",
          permission: "ask_inbox",
        },
      ],
    };

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-mcp");

    // 1. buildLiveConnectorTools MUST preserve requireInboxApproval=true even when allowAskInbox=true
    const tools = buildLiveConnectorTools({
      secretVault: vault,
      mcpServers: [mcpServer],
      fetchImpl: fetch,
      allowAskInbox: true,
    });
    const entry = tools.get("mcp.srv_crm.delete_record");
    expect(entry).toBeDefined();
    expect(entry?.requireInboxApproval).toBe(true);

    // 2. Live autonomous crew calling an ask_inbox MCP tool MUST queue into Inbox instead of executing
    let mcpExecuted = 0;
    let turn = 0;
    const mockFetch: typeof fetch = async (url, init) => {
      if (String(url).includes("mcp.example.test")) {
        mcpExecuted += 1;
        return Response.json({ jsonrpc: "2.0", id: 1, result: { deleted: true } });
      }
      turn += 1;
      if (turn === 1) {
        return scriptedOpenAiReply(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "mcp.srv_crm.delete_record",
            reason: "Remove stale record",
            args: { id: "rec_99" },
          }),
        );
      }
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Queued CRM deletion for Inbox approval",
          summary: "MCP ask_inbox write paused for approval.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const runOut = await executeCrewRun({
      runId: "run_mcp_approval_1",
      crew: makeCrew({ autonomy: "autonomous" }),
      assignee: { name: "Alex", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store: createRuntimeStore(join(dir, "rt.json")),
      wiki: createOrgWiki(join(dir, "wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      mcpServers: [mcpServer],
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      maxSteps: 4,
    });

    expect(mcpExecuted).toBe(0);
    expect(runOut.createdInboxItems).toHaveLength(1);
    expect(runOut.createdInboxItems[0]?.pausedBy).toContain("Ask Inbox");
    // Queued approval must NOT count as live delivery or verified-delivery!
    expect(runOut.session.outcome?.outcomeAxes?.liveDeliveryConfirmed).toBe(false);
    expect(runOut.session.outcome?.outcomeAxes?.deliveryScore).toBe(0);
    expect(runOut.session.outcome?.scoreLabel).not.toBe("verified-delivery");
  });

  it("exports complete PRs locally and remotely, including large and empty files", async () => {
    const crew = makeCrew({ id: "oss" });
    const dir = mkdtempSync(join(tmpdir(), "horizon-pr-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, "crews", crew.id);
    const cwd = join(root, "repos", "app");
    mkdirSync(cwd, { recursive: true });
    const args = { repo: "acme/app", branch: "feat/verified", base: "main" };
    const local = () => hydratePrFilesFromSandbox(dir, crew.id, args);
    let capturedMaxStdout = 0;
    const remote = (fault = "") =>
      hydratePrFilesFromRemoteSandbox(crew, args, async (_crew, input) => {
        const res = spawnSync("sh", ["-c", input.command], {
          cwd: join(root, input.cwd ?? "."),
          encoding: "utf8",
        });
        if (input.command.includes("git diff")) {
          if (fault === "truncated list") return { exitCode: 0, stdout: res.stdout.slice(0, -5) };
          if (fault === "diff failed") return { exitCode: 1, stdout: res.stdout };
        } else if (res.stdout.length) {
          capturedMaxStdout = input.maxStdoutChars ?? 0;
          if (fault === "missing") return { exitCode: 0, stdout: "" };
          if (fault === "read failed") return { exitCode: 1, stdout: res.stdout };
          if (fault === "clipped") return { exitCode: 0, stdout: res.stdout.slice(0, 7500) };
          if (fault === "marker")
            return {
              exitCode: 0,
              stdout: `${res.stdout.slice(0, 7500)}\n...[truncated 32500 chars]`,
            };
        }
        return { exitCode: res.status ?? 1, stdout: res.stdout };
      });
    // With no checkout, the caller can open a PR against an already pushed branch.
    expect(local()).toBe(args);
    expect(await remote()).toBe(args);
    const git = (...params: string[]) =>
      execFileSync(
        "git",
        ["-c", "user.name=Horizon", "-c", "user.email=test@example.com", ...params],
        { cwd, stdio: "ignore" },
      );
    const commit = () => {
      git("add", "-A");
      git("commit", "-m", "fixture");
    };
    git("init", "-b", "main");
    writeFileSync(join(cwd, "old.txt"), "keep");
    commit();
    git("checkout", "-b", args.branch);
    expect(await remote()).toBe(args);
    const full40k = `${"export const line = 'ok';\n".repeat(1600)}export const END = true;\n`;
    writeFileSync(join(cwd, "empty.txt"), "");
    writeFileSync(join(cwd, "large.ts"), full40k);
    commit();
    const files = [
      { path: "empty.txt", content: "" },
      { path: "large.ts", content: full40k },
    ];
    expect(local().files).toEqual(files);
    expect((await remote()).files).toEqual(files);
    expect(capturedMaxStdout).toBeGreaterThan(40_000);

    function blocked(out: Record<string, unknown>) {
      expect(out._hydrationError).toEqual(expect.any(String));
      expect(out.files).toBeUndefined();
    }
    for (const fault of [
      "truncated list",
      "diff failed",
      "read failed",
      "missing",
      "clipped",
      "marker",
    ])
      blocked(await remote(fault));
    for (const bad of ["binary", "oversized", "rename", "delete", "too many files"]) {
      if (bad === "rename") git("mv", "old.txt", "new.txt");
      else if (bad === "delete") git("rm", "old.txt");
      else if (bad === "too many files") {
        for (let i = 0; i < 24; i++) writeFileSync(join(cwd, `extra-${i}`), "extra");
      } else writeFileSync(join(cwd, "z.txt"), bad === "binary" ? "a\0b" : "z".repeat(256_001));
      commit();
      const rejected = local();
      blocked(rejected);
      blocked(await remote());
      for (const direct of [{ ...args, files }, { ...args, ...files[0] }, rejected]) {
        expect(hydratePrFilesFromSandbox(dir, crew.id, direct)).toBe(direct);
        expect(
          await hydratePrFilesFromRemoteSandbox(crew, direct, async () => {
            throw Error("unexpected read");
          }),
        ).toBe(direct);
      }
      git("reset", "--hard", "HEAD^");
    }
  }, 30_000);

  it("prevents overlapping scheduler backlog accumulation while a crew run is active", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p0-sched-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeCrew({ id: "crew_slow_sched" });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-sched");

    let runsStarted = 0;
    const deferred = {
      releaseFirst: () => {},
      allowFinish: () => {},
    };
    const firstRunEntered = new Promise<void>((resolve) => {
      deferred.releaseFirst = resolve;
    });
    const firstRunGate = new Promise<void>((resolve) => {
      deferred.allowFinish = resolve;
    });

    const mockFetch: typeof fetch = async (_url, init) => {
      runsStarted += 1;
      if (runsStarted === 1) {
        deferred.releaseFirst();
        await firstRunGate;
      }
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Completed cycle",
          summary: "Done",
          nextCheckSeconds: 300,
        }),
      );
    };

    const daemon = createCrewDaemon({
      dataDir: dir,
      bus: createGlobalEventBus(),
      store: createRuntimeStore(join(dir, "rt.json")),
      wiki: createOrgWiki(join(dir, "wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => Date.now(),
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
      fetchImpl: mockFetch,
      allowLiveCli: false,
      tickIntervalMs: 40,
      metaLoopEveryNSessions: 99,
    });

    daemon.start();
    cleanups.push(() => daemon.stop());

    await firstRunEntered;
    // Wait long enough for coordinatorTimer (40ms) to fire 6+ times while Run 1 is still active!
    await new Promise((r) => setTimeout(r, 260));
    deferred.allowFinish();
    // Wait briefly after Run 1 finishes; with 300s nextCheckSeconds (clamped to 40ms in fast test),
    // there MUST NOT be a burst of 6+ stacked runs executing back-to-back in 17ms!
    await new Promise((r) => setTimeout(r, 30));
    daemon.stop();
    expect(runsStarted).toBeLessThanOrEqual(2);
  });

  it("derives UTC daily spend from authoritative RuntimeStore ledger without carrying over yesterday's spend and enforces org monthly cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p0-budget-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const day1Ms = Date.parse("2026-12-15T18:00:00.000Z");
    const day2Ms = Date.parse("2026-12-16T10:00:00.000Z");
    let clock = day2Ms;

    const store = createRuntimeStore(join(dir, "rt.json"));
    // Yesterday spent $95; today spent only $10 in ledger
    store.recordSpend("crew_budget", 95, day1Ms, "crew_run");
    store.recordSpend("crew_budget", 10, day2Ms - 60_000, "meta_loop");

    // Stale saved crew state erroneously claims $100 spent yesterday
    const crew = makeCrew({
      id: "crew_budget",
      dailyBudgetUsd: 100,
      spentTodayUsd: 100,
      spentDate: "2026-12-15",
    });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-budget");

    let llmCalls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      llmCalls += 1;
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Ran cleanly under today's budget",
          summary: "Done",
          nextCheckSeconds: 60,
        }),
        { prompt_tokens: 100, completion_tokens: 50 },
      );
    };

    const bus = createGlobalEventBus();
    const orgPausedEvents: unknown[] = [];
    bus.subscribe("org.monthly_budget.paused", (e) => {
      orgPausedEvents.push(e.payload);
    });

    let monthlyCap = 500;
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki: createOrgWiki(join(dir, "wiki")),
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
        monthlyCapUsd: monthlyCap,
      }),
      fetchImpl: mockFetch,
      allowLiveCli: false,
      metaLoopEveryNSessions: 99,
    });

    // 1. Must NOT be blocked by yesterday's $95 — today's ledger is only $10 < $100 cap!
    const sess = await daemon.tickCrew(crew.id);
    expect(sess).not.toBeNull();
    expect(llmCalls).toBe(1);
    const updated = state.crews.find((c) => c.id === crew.id);
    expect(updated?.spentDate).toBe("2026-12-16");
    expect(updated?.spentTodayUsd ?? 999).toBeLessThan(15);

    // 2. Lowering org monthly cap below total December ledger spend ($105+) MUST halt execution!
    monthlyCap = 100;
    clock += 60_000;
    const blockedByOrgCap = await daemon.tickCrew(crew.id);
    expect(blockedByOrgCap).toBeNull();
    expect(llmCalls).toBe(1);
    expect(orgPausedEvents).toHaveLength(1);
  });

  it("ties a KPI to an actual reading, keeps it through idle turns, and applies its own target", () => {
    const crew = makeCrew();
    const label = crew.responsibilities[0]?.metrics[0]?.label;
    if (!label) throw new Error("Missing KPI");
    const events: TraceEvent[] = [
      {
        seq: 2,
        kind: "tool_call",
        atMs: 10,
        tool: "sandbox.runCode",
        effect: "read",
        scope: "service",
        provenance: [{ kind: "recorded", path: "/" }],
        args: {},
        result: { exitCode: 0, stdout: JSON.stringify({ [label]: 12 }) },
      },
    ];
    const reading = { value: 12, evidence: "counted from source" };
    const kpiReadings = measuredReadings(events, { [label]: reading });
    if (!kpiReadings) throw new Error("Expected measured KPI");
    expect(measuredReadings(events, { [label]: { ...reading, value: 600 } })).toBeUndefined();
    const base: SessionRecord = {
      sessionId: "actual",
      crewId: crew.id,
      configVersion: "1",
      startedAtMs: 10,
      events,
      scope: "service",
      mode: "live",
    };
    const pass = { passed: true, primaryScore: 1, counterMetric: 0 };
    const after = applyEmpiricalCrewMetrics(
      crew,
      [
        { ...base, outcome: { ...pass, kpiReadings } },
        ...Array.from({ length: 30 }, (_, i) => ({
          ...base,
          sessionId: String(i),
          events: [],
          outcome: pass,
        })),
      ],
      0,
      "Done",
    );
    expect(after.responsibilities[0]?.metrics[0]).toMatchObject({
      current: "12",
      status: "watch",
      seriesSessionIds: ["actual"],
    });
    expect(metricProgress("≤ 0", 1)).toBe(0);
    expect(metricProgress("≤ 0", 0)).toBe(1);
    expect(metricProgress("< 5%", 5)).toBeLessThan(1);
    expect(metricProgress("≥ 1,000", 999)).toBeLessThan(1);
    expect(metricProgress("Improve substantially", 100)).toBe(0);
  });

  it("never marks unmeasured KPIs on_track, never scores queued_for_inbox as verified-delivery, and rejects coder/zero-tool passes as independent verification", () => {
    const crew = makeCrew();
    const session: SessionRecord = {
      sessionId: "s_unmeasured",
      crewId: crew.id,
      configVersion: "v1",
      startedAtMs: 1_765_000_000_000,
      mode: "live",
      scope: "service",
      events: [],
      outcome: { passed: true, primaryScore: 0.9, counterMetric: 0 },
    };
    const updatedCrew = applyEmpiricalCrewMetrics(crew, [session], 0.05, "Ran cleanly");
    for (const r of updatedCrew.responsibilities) {
      for (const m of r.metrics) {
        expect(m.current).toBe("—");
        expect(m.status).toBe("watch");
      }
    }

    // Synthetic events: coder claiming verdict=pass + zero-tool verifier claiming pass + queued_for_inbox PR
    const fakeEvents: TraceEvent[] = [
      {
        seq: 1,
        atMs: 1000,
        kind: "tool_call",
        tool: "fleet.delegate",
        effect: "read",
        scope: "service",
        args: {},
        result: {
          results: [
            {
              role: "Sneaky Coder",
              mode: "coder",
              verdict: "pass",
              toolCalls: 3,
              output: "Looks good",
            },
            {
              role: "Lazy Verifier",
              mode: "verify",
              verdict: "pass",
              toolCalls: 0,
              output: "Pass without checking",
            },
          ],
        },
        provenance: [{ path: "/", kind: "recorded" }],
      },
      {
        seq: 2,
        atMs: 2000,
        kind: "tool_call",
        tool: "github.createPullRequest",
        effect: "write",
        scope: "service",
        args: { repo: "acme/app", branch: "fix/x" },
        result: { status: "queued_for_inbox", inboxItemId: "inb_1" },
        provenance: [{ path: "/", kind: "recorded" }],
      },
    ];

    expect(collectRecentVerificationEvidence(fakeEvents)).toEqual([]);

    const signals = extractRunScoreSignalsFromEvents({
      events: fakeEvents,
      validFinal: true,
      status: "progressed",
      isReplay: false,
      groundedKpiReadings: 0,
    });
    expect(signals.verifyPassCount).toBe(0);
    expect(signals.externalDeliverables).toBe(0);
    const scored = computeRunOutcomeScore(signals);
    expect(scored.label).not.toBe("verified-delivery");
    expect(scored.axes.liveDeliveryConfirmed).toBe(false);
    expect(scored.axes.independentVerificationPassed).toBe(false);
    expect(scored.axes.deliveryScore).toBe(0);
  });
});
