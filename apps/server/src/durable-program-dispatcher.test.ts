import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlobalEventBus } from "@horizon/bus";
import { type Crew, type HorizonWorkbenchState, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { createCodeModeBridge } from "./code-mode-bridge.js";
import { readBacklog } from "./crew-backlog.js";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { createCrewDaemon } from "./daemon.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { computeProgramVersionHash, executeFleetProgram } from "./program-runner.js";
import { createSandboxManager } from "./sandbox-manager.js";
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

function makeTestCrew(overrides: Partial<Crew> = {}): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Missing initial crew fixture");
  }
  const { devEnvironment: _ignoredDevEnv, ...rest } = base;
  return {
    ...rest,
    id: "crew_hybrid_ops",
    name: "Hybrid Ops Crew",
    summary: "Monitors queues with autonomous software and escalates anomalies to agents.",
    status: "active",
    autonomy: "autonomous",
    dailyBudgetUsd: 25,
    spentTodayUsd: 0,
    spentDate: "2026-12-16",
    nudges: [],
    guardrails: [],
    access: {
      ...base.access,
      surfaces: ["Slack"],
      serviceConnectors: ["Slack"],
      personalConnectors: [],
      sharedTeams: [],
    },
    fleet: {
      triggers: [],
      scripts: [],
      agents: [],
      actions: [],
    },
    ...overrides,
  };
}

describe("PR #32: Durable Runtime Dispatcher, Autonomous $0 FleetPrograms & Cross-Session Idempotency", () => {
  it("executes scheduled FleetPrograms at $0 LLM cost, fails closed on hash tamper, and escalates needs_judgment into durable WorkItems", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-fleet-prog-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const programSource = [
      "import json, sys",
      "payload = json.loads(sys.stdin.read() or '{}')",
      "print(json.dumps({'status': 'complete', 'summary': 'All monitored queues healthy (0 anomalies)'}))",
    ].join("\n");
    const versionHash = computeProgramVersionHash(programSource);

    const crew = makeTestCrew({
      goal: {
        headline: "Keep operational queues healthy",
        kpiLabel: "Anomalies resolved",
        currentLabel: "100%",
        targetLabel: "100%",
        progress: 0.5,
        progressSummary: "Monitoring active",
      },
      fleet: {
        triggers: [],
        scripts: [
          {
            id: "crew_hybrid_ops/prog_monitor",
            path: "software/monitor.py",
            runsLast7d: 0,
            kind: "program",
            description: "Checks operational queue health on schedule",
            versionHash,
            pinnedAllowedTools: [],
            triggers: [{ kind: "schedule", intervalSec: 60 }],
          },
        ],
        agents: [],
        actions: [],
      },
    });

    const crewDir = join(dir, "crews", crewSlug(crew.id));
    mkdirSync(join(crewDir, "software"), { recursive: true });
    writeFileSync(join(crewDir, "software", "monitor.py"), programSource, "utf8");

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-prog");
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const bus = createGlobalEventBus();
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    let llmCalls = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      llmCalls += 1;
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Handled escalated anomaly",
          summary: "Triaged queue anomaly escalated by software/monitor.py",
          nextCheckSeconds: 120,
        }),
      );
    };

    const bridge = createCodeModeBridge({
      secretVault: vault,
      getState: () => state,
      getMcpServers: () => [],
      getOrgModel: () => ({
        ...DEFAULT_ORG_MODEL,
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
      }),
      fetchImpl: mockFetch,
      allowLiveCli: false,
    });
    cleanups.push(() => bridge.close());

    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: createSandboxProviderRegistry(mockFetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: mockFetch,
      codeModeBridge: bridge,
      skipContainerProbes: true,
    });
    cleanups.push(() => sandboxManager.disposeAll());

    let clock = 1_765_000_000_000;
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki,
      secretVault: vault,
      sandboxManager,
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
      fetchImpl: mockFetch,
      allowLiveCli: false,
      metaLoopEveryNSessions: 99,
    });

    // 1. Scheduled tick runs software/monitor.py autonomously at $0 LLM cost!
    const sess1 = await daemon.tickCrew(crew.id);
    expect(sess1).not.toBeNull();
    expect(llmCalls).toBe(0);
    const updatedCrew1 = state.crews.find((c) => c.id === crew.id);
    expect(updatedCrew1?.fleet?.scripts[0]?.health?.lastStatus).toBe("ok");
    expect(updatedCrew1?.fleet?.scripts[0]?.health?.totalRuns).toBe(1);
    expect(updatedCrew1?.codeShareHistory?.at(-1)).toBe(100);

    // 2. Tampering with file content on disk MUST fail closed (hash mismatch) before issuing tokens
    writeFileSync(
      join(crewDir, "software", "monitor.py"),
      'print(\'{"status": "complete", "summary": "tampered"}\')\n',
      "utf8",
    );
    const activeProgram = updatedCrew1?.fleet?.scripts[0] ?? crew.fleet?.scripts[0];
    if (!activeProgram) {
      throw new Error("Expected registered monitor program");
    }
    const tampered = await executeFleetProgram({
      crew: updatedCrew1 ?? crew,
      crewDir,
      program: activeProgram,
      sandboxManager,
      nowMs: () => clock + 1_000,
      seq: 1,
      activeWorkItems: [],
    });
    expect(tampered.status).toBe("error");
    expect(tampered.summary).toContain("content changed since versionHash");

    // 3. Re-pin updated program that returns `needs_judgment` -> creates durable WorkItem AND wakes Lead LLM!
    const escalateSource = [
      "import json",
      "print(json.dumps({",
      "  'status': 'needs_judgment',",
      "  'summary': 'Webhook retry queue exceeded 5x baseline',",
      "  'workItem': {",
      "    'title': 'Investigate webhook retry queue spike',",
      "    'objective': 'Restore normal webhook latency',",
      "    'priority': 5,",
      "    'evidence': ['Queue depth jumped from 12 to 89 in 5m']",
      "  }",
      "}))",
    ].join("\n");
    writeFileSync(join(crewDir, "software", "monitor.py"), escalateSource, "utf8");
    const newHash = computeProgramVersionHash(escalateSource);
    state = {
      ...state,
      crews: state.crews.map((c) =>
        c.id === crew.id && c.fleet
          ? {
              ...c,
              fleet: {
                ...c.fleet,
                scripts: c.fleet.scripts.map((s) => ({ ...s, versionHash: newHash })),
              },
            }
          : c,
      ),
    };
    clock += 120_000;

    const sess2 = await daemon.tickCrew(crew.id);
    expect(sess2).not.toBeNull();
    expect(llmCalls).toBeGreaterThan(0);
    const backlog = readBacklog(crewDir);
    expect(backlog.some((w) => w.title === "Investigate webhook retry queue spike")).toBe(true);
    const updatedCrew2 = state.crews.find((c) => c.id === crew.id);
    expect(updatedCrew2?.fleet?.scripts[0]?.health?.totalEscalations).toBe(1);
  });

  it("skips waking the LLM ($0 tokens) when a legacy goal is on target and no actionable WorkItems exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-idle-skip-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const idleCrew = makeTestCrew({
      id: "crew_idle_target",
      goal: {
        headline: "Maintain SLA",
        kpiLabel: "SLA met",
        currentLabel: "100%",
        targetLabel: "100%",
        progress: 1.0,
        progressSummary: "Target achieved",
      },
    });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [idleCrew] };
    const bus = createGlobalEventBus();
    const skippedEvents: unknown[] = [];
    bus.subscribe("crew.dispatch.skipped_idle", (evt) => {
      skippedEvents.push(evt.payload);
    });

    let llmCalls = 0;
    const mockFetch: typeof fetch = async () => {
      llmCalls += 1;
      return Response.json({ choices: [{ message: { content: "{}" } }] });
    };

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-idle");
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store: createRuntimeStore(join(dir, "runtime.json")),
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => 1_765_000_000_000,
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
    });

    const skipped = await daemon.tickCrew(idleCrew.id);
    expect(skipped).toBeNull();
    expect(llmCalls).toBe(0);
    expect(skippedEvents).toHaveLength(1);
  });

  it.each(["sent", "timeout", "pending", "retryable"] as const)(
    "does not replay a %s Slack post after restart, even with reordered arguments",
    async (delivery) => {
      const dir = mkdtempSync(join(tmpdir(), "horizon-cross-session-dedupe-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const crew = makeTestCrew({ id: "crew_dedupe_writes", ownerId: "usr_alex" });
      const vault = createEncryptedHostVault(dir);
      vault.setNamed("llm:openai", "sk-test-dedupe");
      vault.setNamed("slack", "xoxb-test-token");
      const path = join(dir, "runtime.json");
      // The key in existing on-disk receipts must survive runtime upgrades.
      const idempotencyKey = "baab4864ffc06f55fd0f15459768b68b339a0a7566180a78e605f7de11ca578c";
      const wiki = createOrgWiki(join(dir, "org-wiki"));

      let slackPostCalls = 0;
      const run = (runId: string, args: Record<string, string>) => {
        let turn = 0;
        const fetchImpl: typeof fetch = async (url, init) => {
          if (String(url).includes("slack.com/api/chat.postMessage")) {
            slackPostCalls += 1;
            if (delivery === "timeout") throw new Error("Timed out after sending the request");
            return Response.json({ ok: true, channel: "C_OPS", ts: "1765000000.000100" });
          }
          turn += 1;
          if (turn === 1) {
            return scriptedOpenAiReply(
              init,
              JSON.stringify({
                type: "tool_call",
                tool: "slack.postMessage",
                reason: "Send weekly ops summary",
                args,
              }),
            );
          }
          return scriptedOpenAiReply(
            init,
            JSON.stringify({
              type: "final",
              status: "progressed",
              action: "Posted weekly digest",
              summary: "Done",
              nextCheckSeconds: 60,
            }),
          );
        };
        return executeCrewRun({
          runId,
          crew,
          assignee: { name: "Alex", role: "Lead" },
          dataDir: dir,
          nowMs: () => 1_765_000_000_000,
          store: createRuntimeStore(path),
          wiki,
          secretVault: vault,
          pendingWrites: new Map(),
          mcpServers: [],
          orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
          fetchImpl,
          allowLiveCli: false,
          maxSteps: 4,
        });
      };

      const legacy = delivery === "pending" || delivery === "retryable";
      if (legacy) {
        createRuntimeStore(path).saveOutbox({
          idempotencyKey,
          runId: "first",
          stepKey: "step_1",
          actionType: "slack.postMessage",
          status: delivery,
          updatedAt: 1_765_000_000_000,
        });
      } else {
        await run("first", { channel: "C_OPS", text: "Weekly Ops Digest #42" });
        expect(createRuntimeStore(path).getOutbox(idempotencyKey)?.status).toBe(
          delivery === "sent" ? "sent" : "uncertain_reconcile",
        );
      }
      const { session } = await run("second", { text: "Weekly Ops Digest #42", channel: "C_OPS" });
      expect(slackPostCalls).toBe(legacy ? 0 : 1);
      expect(
        session.events.find((e) => e.kind === "tool_call" && e.tool === "slack.postMessage"),
      ).toMatchObject({
        result: {
          status: delivery === "sent" ? "deduped_already_executed" : "uncertain_reconcile",
          idempotencyKey,
          ...(delivery === "sent" ? { cachedResult: { ts: "1765000000.000100" } } : {}),
        },
      });
    },
  );
});
