import { mkdtempSync, rmSync } from "node:fs";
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
} from "./runner-connectors.js";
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

  it("preserves large remote files intact and refuses to publish truncated PR exports", async () => {
    const crew = makeCrew();
    const full40k = `${"export const line = 'ok';\n".repeat(1600)}export const END = true;\n`;
    expect(full40k.length).toBeGreaterThan(40_000);

    // 1. Clean 40k export requests high maxStdoutChars and hydrates intact
    let capturedMaxStdout = 0;
    const cleanHydrated = await hydratePrFilesFromRemoteSandbox(
      crew,
      { repo: "acme/app", branch: "feat/big", base: "main" },
      async (_c, input) => {
        if (input.command.includes("git diff --name-only")) {
          return { exitCode: 0, stdout: "src/large.ts\n" };
        }
        capturedMaxStdout = input.maxStdoutChars ?? 0;
        return { exitCode: 0, stdout: full40k };
      },
    );
    expect(capturedMaxStdout).toBeGreaterThan(40_000);
    const files = cleanHydrated.files as { path: string; content: string }[];
    expect(files).toHaveLength(1);
    expect(files[0]?.content.length).toBe(full40k.length);

    // 2. Truncated export containing Horizon's truncation marker MUST fail closed with _hydrationError
    const truncatedHydrated = await hydratePrFilesFromRemoteSandbox(
      crew,
      { repo: "acme/app", branch: "feat/truncated", base: "main" },
      async (_c, input) => {
        if (input.command.includes("git diff --name-only")) {
          return { exitCode: 0, stdout: "src/large.ts\n" };
        }
        return {
          exitCode: 0,
          stdout: `${full40k.slice(0, 7500)}\n...[truncated 32500 chars]`,
        };
      },
    );
    expect(typeof truncatedHydrated._hydrationError).toBe("string");
    expect(truncatedHydrated.files).toBeUndefined();
  });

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

    const label = crew.responsibilities[0]?.metrics[0]?.label;
    if (!label) throw new Error("Missing fixture metric");
    for (const key of [label, `${label} extra`]) {
      const claims = { [key]: { value: 10, evidence: "I hit the target" } };
      const estimated = applyEmpiricalCrewMetrics(
        crew,
        [
          {
            ...session,
            outcome: { passed: true, primaryScore: 1, counterMetric: 0, kpiReadings: claims },
          },
        ],
        0,
        "Done",
      );
      const metric = estimated.responsibilities[0]?.metrics[0];
      expect(metric?.status).toBe("watch");
      expect(metric?.current).toBe(key === label ? "10" : "—");
      expect(estimated.goal?.progress).toBe(0);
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
