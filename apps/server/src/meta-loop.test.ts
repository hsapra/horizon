import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MetaProposal, SessionRecord } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import * as sandbox from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasNewLearningSignal } from "./crew-dispatch.js";
import { executeCrewRun } from "./crew-runner.js";
import {
  crewSlug,
  materializePromotedHarnessPatch,
  rollbackMaterializedHarnessPatch,
} from "./daemon-helpers.js";
import { buildForensicDigest } from "./meta-forensics.js";
import { runTraceReplayedMetaLoop } from "./meta-runner.js";
import type { SandboxManager } from "./sandbox-manager.js";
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

it("only proposes automating a repeated live connector read once per version and owner", () => {
  const run: SessionRecord = {
    crewId: "demo",
    sessionId: "one",
    activeAgentId: "owner",
    configVersion: "v1",
    mode: "live",
    scope: "service",
    startedAtMs: 0,
    events: [
      {
        kind: "llm_turn",
        seq: 1,
        atMs: 0,
        model: "fixture",
        durationMs: 1,
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.01,
        promptPreview: "",
        responsePreview: "",
      },
      {
        kind: "tool_call",
        seq: 2,
        atMs: 1,
        tool: "github.listPullRequests",
        scope: "service",
        effect: "read",
        args: { repo: "example/project" },
        result: [],
        provenance: [],
      },
    ],
    outcome: { passed: true, primaryScore: 1, counterMetric: 0 },
  };
  const next = { ...run, sessionId: "two" };
  expect(hasNewLearningSignal([run, next], 0)).toBe(true);
  expect(hasNewLearningSignal([run, next, { ...run, sessionId: "three" }], 2)).toBe(false);
  for (const variation of [
    { scope: "personal" as const },
    { mode: "replay" as const },
    { activeAgentId: "other" },
    { configVersion: "v2" },
    { events: run.events.slice(1) },
  ]) {
    expect(hasNewLearningSignal([run, { ...next, ...variation }], 0)).toBe(false);
  }
});

it("opens one investigation at three flat, sourced readings while the target remains unmet", () => {
  const sessions: SessionRecord[] = ["a", "b", "c", "d"].map((sessionId) => ({
    sessionId,
    crewId: "demo",
    mode: "live",
    scope: "service",
    startedAtMs: 0,
    configVersion: "v1",
    outcome: {
      passed: true,
      primaryScore: 1,
      counterMetric: 0,
      kpiReadings: { latency: { value: 12, evidence: "monitor" } },
    },
    events: [
      {
        seq: 1,
        atMs: 0,
        kind: "tool_call",
        scope: "service",
        effect: "read",
        tool: "monitor.get",
        args: {},
        result: { latency: 12 },
        provenance: [],
      },
    ],
  }));
  const metric = {
    id: "latency",
    label: "latency",
    current: "12",
    target: "≤10",
    status: "watch" as const,
    delta: "",
    series: [12, 12, 12, 12],
    seriesSessionIds: ["a", "b", "c", "d"],
  };
  expect(hasNewLearningSignal(sessions, 2, [metric])).toBe(true);
  expect(hasNewLearningSignal(sessions, 3, [metric])).toBe(false);
  expect(hasNewLearningSignal(sessions, 0, [{ ...metric, target: "≤12" }])).toBe(false);
  expect(hasNewLearningSignal(sessions.slice(1), 0, [metric])).toBe(false);
});

function openAiResponse(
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

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveFn: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: () => resolveFn() };
}

describe("Independent Full-Harness Meta-Loops", () => {
  it("runs Meta-Loops asynchronously outside the crew mailbox without blocking concurrent tickCrew, exposes workingNow, deduplicates, and cleans up", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-meta-nonblock-"));
    const synthesisStarted = createDeferred();
    const synthesisGate = createDeferred();

    let synthesisCalls = 0;
    let tickCalls = 0;
    let liveTurns = 0;

    const mockFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";

      if (sys.includes("serving as a Horizon Meta-Agent")) {
        synthesisCalls += 1;
        synthesisStarted.resolve();
        await synthesisGate.promise;
        return openAiResponse(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "skill",
            targetPath: "skills/triage-discipline.md",
            title: "Enforce crisp triage checklist before writing",
            rationale: "Grounded in recorded crew runs.",
            content: "# Triage Discipline\nAlways verify preconditions before proposing changes.",
          }),
        );
      }

      // Replay arms: candidate includes the new skill, control does not.
      const isCandidate = sys.includes("skills/triage-discipline.md");
      if (sys.includes("DURABLE WORK-ITEM LIFECYCLE")) {
        tickCalls += 1;
        const live = JSON.parse(String(init?.body)).tools;
        if (live) liveTurns++;
        if (msgs.length === 2) {
          return openAiResponse(
            init,
            JSON.stringify({ type: "tool_call", tool: "workspace.listFiles", args: {} }),
          );
        }
        return openAiResponse(
          init,
          JSON.stringify({
            type: "final",
            status: live && liveTurns === 4 ? "blocked" : "progressed",
            action: isCandidate ? "Applied triage checklist" : "Completed tick",
            summary: isCandidate
              ? "Followed triage checklist cleanly."
              : "Finished regular live tick.",
            nextCheckSeconds: 30,
          }),
          {
            prompt_tokens: isCandidate ? 200 : 1200,
            completion_tokens: isCandidate ? 50 : 400,
          },
        );
      }

      return openAiResponse(init, JSON.stringify({ ok: true }));
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
      fetchImpl: mockFetch,
      metaLoopEveryNSessions: 2,
    });
    cleanups.push(async () => {
      synthesisGate.resolve();
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const baseUrl = await cp.listen(0);
    // Configure OpenAI API key mode so Meta-Loop uses our mockFetch without wiping crews
    cp.secretVault.setNamed("llm:openai", "sk-test-nonblocking");
    const cfgRes = await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
        monthlyCapUsd: 200,
      }),
    });
    expect(cfgRes.status).toBe(200);

    // An early manual review with no history must not pin a completed promise forever.
    expect(await cp.daemon.runMetaLoop("crew/revenue")).toBeNull();

    // Tick 1 & 2: tick 2 triggers Meta-Loop asynchronously WITHOUT blocking tick 2's return!
    const s1 = await cp.daemon.tickCrew("crew/revenue");
    expect(s1).not.toBeNull();
    const s2 = await cp.daemon.tickCrew("crew/revenue");
    expect(s2).not.toBeNull();

    // Wait until background Meta-Loop enters synthesis and pauses on synthesisGate
    await synthesisStarted.promise;
    expect(synthesisCalls).toBe(1);

    // workingNow MUST show the Meta-Loop actively running and bus MUST emit meta.loop.started
    expect(
      cp
        .getState()
        .workingNow.some(
          (w) =>
            w.crewId === "crew/revenue" &&
            w.kind === "meta-agent" &&
            w.id.startsWith("crew/revenue/wn_meta_") &&
            w.label.includes("Meta-Loop: testing harness improvements"),
        ),
    ).toBe(true);
    expect(cp.bus.replay(1).some((e) => e.topic === "meta.loop.started")).toBe(true);

    // Deduplication: calling runMetaLoop while one is already in-flight joins the same cycle
    const joinedPromise = cp.daemon.runMetaLoop("crew/revenue");
    expect(synthesisCalls).toBe(1);

    // CRITICAL: Concurrent tickCrew MUST complete while Meta-Loop is still blocked in-flight!
    const ticksBefore = tickCalls;
    const s3 = await cp.daemon.tickCrew("crew/revenue", {
      topic: "queue.changed",
      actor: "service",
      triggerKind: "event",
      payload: {},
    });
    expect(s3).not.toBeNull();
    expect(tickCalls).toBeGreaterThan(ticksBefore);
    expect(cp.daemon.listSessions("crew/revenue")).toHaveLength(3);

    // Release the Meta-Loop and verify clean completion + workingNow cleanup
    synthesisGate.resolve();
    const metaOut = await joinedPromise;
    await cp.daemon.waitForIdleMetaLoops();
    expect(metaOut?.outcome).toBe("promote");
    expect(
      cp
        .getState()
        .workingNow.some(
          (w) => w.crewId === "crew/revenue" && w.id.startsWith("crew/revenue/wn_meta_"),
        ),
    ).toBe(false);
    expect(
      existsSync(join(dir, "crews", crewSlug("crew/revenue"), "skills/triage-discipline.md")),
    ).toBe(true);
  });

  it("persists Meta-Loop cadence across daemon restarts so restart never resets progress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-meta-cadence-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let cycle = 0;
    const start = async () => {
      const cp = createHorizonControlPlane({
        dataDir: dir,
        skipCliProbes: true,
        allowLiveCli: false,
        metaLoopEveryNSessions: 3,
        fetchImpl: async (_url, init) => {
          const req = JSON.parse(String(init?.body));
          if (!req.tools)
            return openAiResponse(init, JSON.stringify({ skip: true, reason: "No safe change" }));
          if (req.messages.length === 2) {
            cycle++;
            return openAiResponse(
              init,
              JSON.stringify({
                type: "tool_call",
                tool: cycle === 7 ? "work.list" : "workspace.listFiles",
                args: {},
              }),
            );
          }
          return openAiResponse(
            init,
            JSON.stringify({
              type: "final",
              status: [2, 5, 7].includes(cycle) ? "blocked" : "progressed",
              summary: "Checked the queue.",
            }),
          );
        },
      });
      const baseUrl = await cp.listen(0);
      cp.secretVault.setNamed("llm:openai", "fixture");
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
      return cp;
    };
    const event = {
      triggerKind: "event",
      topic: "queue.changed",
      actor: "service",
      payload: {},
    } as const;
    const cp1 = await start();
    for (let i = 0; i < 2; i++) await cp1.daemon.tickCrew("crew/revenue", event);
    expect(cp1.daemon.status().totalMetaCycles).toBe(0);
    await cp1.close();

    const cp2 = await start();
    cleanups.push(() => cp2.close());
    const dispatch = async () => {
      await cp2.daemon.tickCrew("crew/revenue", event);
      await cp2.daemon.waitForIdleMetaLoops();
    };
    await dispatch();
    expect(cp2.daemon.listSessions("crew/revenue")).toHaveLength(3);
    expect(cp2.daemon.status().totalMetaCycles).toBe(1);
    for (let i = 0; i < 3; i++) await dispatch();
    // The same failure at the same version is not a new experiment.
    expect(cp2.daemon.status().totalMetaCycles).toBe(1);
    await dispatch();
    expect(cp2.daemon.status().totalMetaCycles).toBe(2);
  }, 15_000);

  it("loads assigned instructions, lists playbooks and keeps grading fixtures out of both replay arms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-meta-harness-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
    });
    cleanups.push(() => cp.close());

    const crew = cp.getState().crews[0];
    if (!crew) {
      throw new Error("expected crew");
    }

    const capturedSystemPrompts: { readonly label: string; readonly prompt: string }[] = [];
    let callIdx = 0;
    const harnessFetch: typeof fetch = async (_url, init) => {
      callIdx += 1;
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("INDEPENDENT VERIFIER")) {
        capturedSystemPrompts.push({ label: "verifier", prompt: sys });
        return openAiResponse(
          init,
          JSON.stringify({
            type: "final",
            verdict: "pass",
            summary: "Verified diff and evals.",
            findings: ["All checks passed"],
          }),
        );
      }
      if (sys.includes('You are "SQL Migration Reviewer"')) {
        capturedSystemPrompts.push({ label: "specialist", prompt: sys });
        return openAiResponse(
          init,
          JSON.stringify({
            type: "final",
            summary: "Migration is zero-downtime safe.",
            findings: ["Expand/contract verified"],
          }),
        );
      }
      capturedSystemPrompts.push({ label: `lead_${callIdx}`, prompt: sys });
      if (callIdx === 1) {
        return openAiResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                { role: "SQL Migration Reviewer", mode: "read_only", task: "Audit migration" },
                {
                  role: "Independent PR Verifier",
                  mode: "verify",
                  task: "Verify PR diff before shipping",
                },
              ],
            },
            reason: "Run specialist and verifier",
          }),
        );
      }
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Delegated and verified",
          summary: "Lead, specialist, and verifier completed cleanly.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-harness");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    await executeCrewRun({
      runId: "run_full_harness_1",
      crew,
      assignee: { name: "Ada", role: "Admin" },
      dataDir: dir,
      nowMs: () => 1_750_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 200 },
      fetchImpl: harnessFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      harnessFiles: [
        {
          path: "agents/lead.md",
          content: "---\nname: Lead\ntier: lead\n---\nLEAD_MARKER: Always delegate in parallel.",
        },
        {
          path: "agents/verifier.md",
          content:
            "---\nname: Verifier\nrole: Enforce strict diff and test gates\ntier: specialist\n---\nVERIFIER_MARKER: Reject any diff without tests.",
        },
        {
          path: "agents/sql-migration-reviewer.md",
          content:
            "---\nname: SQL Migration Reviewer\nrole: Audit SQL migrations\ntier: specialist\n---\nSPECIALIST_MARKER: Require expand-and-contract migrations.",
        },
        {
          path: "skills/pr-hygiene.md",
          content: "SKILL_MARKER: Keep PR diffs minimal and scoped.",
        },
        {
          path: "routines/release-train.md",
          content: "ROUTINE_MARKER: Step 1 lint, Step 2 test, Step 3 verify.",
        },
        {
          path: "scripts/check_imports.py",
          content: "print('SCRIPT_MARKER')",
        },
        {
          path: "evals/check_no_any.py",
          content: "import sys\nsys.exit(0)\n# EVAL_MARKER",
        },
      ],
    });

    const leadPrompt = capturedSystemPrompts.find((p) => p.label === "lead_1")?.prompt ?? "";
    const verifierPrompt = capturedSystemPrompts.find((p) => p.label === "verifier")?.prompt ?? "";
    const specialistPrompt =
      capturedSystemPrompts.find((p) => p.label === "specialist")?.prompt ?? "";

    expect(leadPrompt).toContain("LEAD_MARKER: Always delegate in parallel.");
    expect(leadPrompt).toContain("skills/pr-hygiene.md");
    expect(leadPrompt).toContain("routines/release-train.md");
    for (const marker of ["SKILL_MARKER", "ROUTINE_MARKER", "SCRIPT_MARKER", "EVAL_MARKER"]) {
      expect(leadPrompt).not.toContain(marker);
    }
    expect(leadPrompt).toContain("agents/verifier.md");

    // Verifier receives agents/verifier.md even though delegated role was "Independent PR Verifier"
    expect(verifierPrompt).toContain("VERIFIER_MARKER: Reject any diff without tests.");
    expect(verifierPrompt).toContain("evals/check_no_any.py");

    // Specialist receives its agents/<role>.md instructions
    expect(specialistPrompt).toContain(
      "SPECIALIST_MARKER: Require expand-and-contract migrations.",
    );

    // Even when a crew manager is available, replay cannot stage or run code there.
    const liveFs = vi.fn();
    const liveRunCode = vi.fn();
    const mockSandbox = { fs: liveFs, runCode: liveRunCode } as unknown as SandboxManager;
    let failEvalNext = true;

    const sampleSession: SessionRecord = {
      sessionId: "sess_eval_1",
      crewId: crew.id,
      configVersion: crew.harnessVersion,
      startedAtMs: 1_750_000_000_000,
      mode: "live",
      scope: "service",
      outcome: { passed: true, primaryScore: 0.8, counterMetric: 0, summary: "Done" },
      events: [
        {
          seq: 1,
          atMs: 1_750_000_000_100,
          kind: "worker_status",
          workerId: "w_1_1",
          parentId: "lead",
          role: "Async Auditor",
          mode: "read_only",
          depth: 1,
          model: "gpt-4.1",
          status: "completed",
          stepsUsed: 2,
          toolCalls: 3,
          costUsd: 0.012,
        },
      ],
    };

    const history = [{ ...sampleSession, sessionId: "sess_eval_guard", events: [] }, sampleSession];
    const armPrompts: { readonly hasCandidateEval: boolean }[] = [];
    const evalMetaFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiResponse(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "eval",
            targetPath: "evals/check_invariants.py",
            title: "Add regression eval for crew invariants",
            rationale: "Ensure invariants hold before promotion.",
            content: `import os
# CANDIDATE_EVAL_MARKER
assert len(open('/proc/net/route').read().splitlines()) == 1
assert os.getcwd() == '/workspace'
assert ${failEvalNext ? "False" : "True"}, 'missing guard check'
`,
          }),
        );
      }
      const hasCandidateEval = sys.includes("CANDIDATE_EVAL_MARKER");
      armPrompts.push({ hasCandidateEval });
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: hasCandidateEval ? "Passed with regression eval" : "Baseline run",
          summary: hasCandidateEval ? "Candidate passed" : "Control passed",
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: hasCandidateEval ? 180 : 900,
          completion_tokens: hasCandidateEval ? 40 : 250,
        },
      );
    };

    // Verify forensic digest captures async worker_status telemetry, nudges, and harness inventory
    const digest = buildForensicDigest(
      {
        getState: () => cp.getState(),
        crew: { ...crew, nudges: ["Prioritize P0 security bugs first"] },
        sessions: [sampleSession],
        dataDir: dir,
        wiki,
        secretVault: vault,
        mcpServers: [],
      },
      [],
    );
    expect(digest).toContain("Async Auditor [read_only, ad-hoc]");
    expect(digest).toContain("Prioritize P0 security bugs first");

    const checkCandidate = () =>
      runTraceReplayedMetaLoop({
        getState: () => cp.getState(),
        crew,
        sessions: history,
        cycleNumber: 1,
        dataDir: dir,
        store,
        wiki,
        secretVault: vault,
        sandboxManager: mockSandbox,
        mcpServers: [],
        orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 200 },
        nowMs: 1_750_000_001_000,
        fetchImpl: evalMetaFetch,
        allowLiveCli: false,
      });
    const detection = vi.spyOn(sandbox, "detectLocalSandboxDriver").mockResolvedValueOnce(null);
    try {
      const unavailable = await checkCandidate();
      expect(unavailable.outcome).toBe("revise");
      expect(unavailable.reason).toContain("Isolated replay requires");
      expect(armPrompts).toHaveLength(0);
    } finally {
      detection.mockRestore();
    }
    const rejectedEval = await checkCandidate();
    expect(rejectedEval.outcome).toBe("revise");
    expect(rejectedEval.reason).toContain("Sandbox eval-check failed");
    expect(rejectedEval.reason).toContain("missing guard check");
    expect(armPrompts).toHaveLength(0);

    // A passing smoke test alone cannot improve behavior by disclosing the grading fixture.
    failEvalNext = false;
    const unchanged = await runTraceReplayedMetaLoop({
      getState: () => cp.getState(),
      crew,
      sessions: history,
      cycleNumber: 2,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      sandboxManager: mockSandbox,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 200 },
      nowMs: 1_750_000_002_000,
      fetchImpl: evalMetaFetch,
      allowLiveCli: false,
    });
    expect(unchanged.outcome).toBe("revise");
    expect(armPrompts.length).toBeGreaterThanOrEqual(2);
    expect(armPrompts.every((a) => !a.hasCandidateEval)).toBe(true);
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "evals/check_invariants.py"))).toBe(
      false,
    );
    expect(unchanged.nextState.artifacts.some((a) => a.path === "evals/check_invariants.py")).toBe(
      false,
    );

    // An independently installed regression check still gates later proposals.
    const evalDir = join(dir, "crews", crewSlug(crew.id), "evals");
    mkdirSync(evalDir, { recursive: true });
    writeFileSync(join(evalDir, "check_invariants.py"), "assert False, 'guard rejected patch'\n");
    const verifierMetaFetch: typeof fetch = async (_url, init) => {
      const msgs = parseChatMessages(init);
      const sys = msgs[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiResponse(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "agent",
            targetPath: "agents/verifier.md",
            title: "Harden Independent Verifier diff checks",
            rationale: "Ensure verifier enforces tests on every PR.",
            content:
              "---\nname: Verifier\nrole: Strict diff verifier\ntier: specialist\nstatus: active\n---\nAlways run regression evals before approving.",
          }),
        );
      }
      const isCandidate = sys.includes("Strict diff verifier");
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Done",
          summary: "Done",
          nextCheckSeconds: 60,
        }),
        {
          prompt_tokens: isCandidate ? 150 : 800,
          completion_tokens: isCandidate ? 40 : 200,
        },
      );
    };

    // Guard eval fails -> blocks candidate verifier patch before replay!
    const guardBlocked = await runTraceReplayedMetaLoop({
      getState: () => unchanged.nextState,
      crew: unchanged.nextState.crews.find((c) => c.id === crew.id) ?? crew,
      sessions: history,
      cycleNumber: 3,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      sandboxManager: mockSandbox,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 200 },
      nowMs: 1_750_000_003_000,
      fetchImpl: verifierMetaFetch,
      allowLiveCli: false,
    });
    expect(guardBlocked.outcome).toBe("revise");
    expect(guardBlocked.reason).toContain("Regression eval evals/check_invariants.py failed");

    // Guard eval passes -> verifier patch promotes, persists agents/verifier.md to disk & artifacts, and does NOT duplicate into crew.fleet.agents!
    expect(guardBlocked.reason).toContain("guard rejected patch");
    writeFileSync(join(evalDir, "check_invariants.py"), "assert True\n");
    const verifierCountBefore = crew.fleet?.agents.length ?? 0;
    const promotedVerifier = await runTraceReplayedMetaLoop({
      getState: () => unchanged.nextState,
      crew: unchanged.nextState.crews.find((c) => c.id === crew.id) ?? crew,
      sessions: history,
      cycleNumber: 4,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      sandboxManager: mockSandbox,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 200 },
      nowMs: 1_750_000_004_000,
      fetchImpl: verifierMetaFetch,
      allowLiveCli: false,
    });
    expect(promotedVerifier.outcome).toBe("promote");
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "agents/verifier.md"))).toBe(true);
    expect(
      promotedVerifier.nextState.artifacts.some(
        (a) => a.crewId === crew.id && a.path === "agents/verifier.md",
      ),
    ).toBe(true);
    const updatedCrewAfterVerifier = promotedVerifier.nextState.crews.find((c) => c.id === crew.id);
    expect(updatedCrewAfterVerifier?.fleet?.agents.length ?? 0).toBe(verifierCountBefore);
    expect(liveFs).not.toHaveBeenCalled();
    expect(liveRunCode).not.toHaveBeenCalled();
  }, 30_000);

  it("materializes promoted harness files to disk, state.artifacts, and crew.fleet on BOTH Auto-Promote AND Human Inbox Approval (and handles Inbox rejection cleanly)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-meta-materialize-"));
    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
    });
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const baseUrl = await cp.listen(0);

    const crew = cp.getState().crews.find((c) => c.id === "crew/revenue");
    if (!crew) {
      throw new Error("expected crew/revenue");
    }

    // 1. Seed a route_to_inbox specialist proposal + open meta_proposal Inbox item
    const specialistContent = [
      "---",
      "name: Deal Desk Auditor",
      "role: Audit non-standard enterprise discount terms",
      "tier: specialist",
      "status: active",
      "---",
      "Reject any discount above 25% without VP Finance sign-off.",
    ].join("\n");
    const reference = cp.getState().metaProposals.find((p) => p.replayVerdict)?.replayVerdict;
    if (!reference) throw new Error("Missing paired replay");
    function reviewed(proposalId: string, candidateVersion: string, pass = true) {
      if (!reference) throw new Error("Missing paired replay");
      const verdict = {
        ...reference,
        proposalId,
        configVersion: candidateVersion,
        targetPassRate: pass ? 1 : 0,
        cases: reference.cases.map((c) =>
          c.role === "target" && !pass ? { ...c, runsPassed: 0 } : c,
        ),
      };
      return {
        previousContent: null,
        candidateVersion,
        replayVerdict: verdict,
        gateDecision: {
          proposalId,
          verdict,
          outcome: "route_to_inbox" as const,
          evaluatedAtMs: 123,
          reason: "Permission required",
        },
      };
    }
    const specialistProposal: MetaProposal = {
      id: "meta_inbox_specialist_1",
      crewId: crew.id,
      metaAgentName: "Eval Synthesizer",
      metaAgentKind: "eval-synthesizer",
      title: "Add Deal Desk Auditor specialist",
      rationale: "Recurring enterprise pricing exceptions need dedicated review.",
      targetPath: "agents/deal-desk-auditor.md",
      targetKind: "agent",
      proposedContent: specialistContent,
      simPassRate: 100,
      costDeltaMonthlyUsd: -12,
      metricImpact: "100% target · 100% guard · -$12.00/mo",
      diffPreview: "+ Deal Desk Auditor",
      status: "needs_review",
      baseVersion: crew.harnessVersion,
      ...reviewed("meta_inbox_specialist_1", "v9.9.1"),
    };

    // 2. Seed a script proposal routed to Inbox + a rejected proposal routed to Inbox
    const scriptContent = "print('inbox_approved_script_ok')\n";
    const scriptProposal: MetaProposal = {
      id: "meta_inbox_script_2",
      crewId: crew.id,
      metaAgentName: "Cost & Script Compressor",
      metaAgentKind: "cost-compressor",
      title: "Compile deal hygiene check into $0 script",
      rationale: "Replaces repeated manual CRM checks.",
      targetPath: "scripts/deal_hygiene.py",
      targetKind: "script",
      proposedContent: scriptContent,
      simPassRate: 100,
      costDeltaMonthlyUsd: -18,
      metricImpact: "100% target · 100% guard · -$18.00/mo",
      diffPreview: "+ print('inbox_approved_script_ok')",
      status: "needs_review",
      baseVersion: "v9.9.1",
      ...reviewed("meta_inbox_script_2", "v9.9.2"),
    };
    const rejectedProposal: MetaProposal = {
      id: "meta_inbox_reject_3",
      crewId: crew.id,
      metaAgentName: "Boundary Auditor",
      metaAgentKind: "boundary-auditor",
      title: "Relax hard policy cap",
      rationale: "Test rejection path.",
      targetPath: "policies/relaxed_cap.md",
      targetKind: "hard_policy",
      proposedContent: "# Should never be written",
      simPassRate: 90,
      costDeltaMonthlyUsd: 0,
      metricImpact: "90% target",
      diffPreview: "+ relaxed",
      baseVersion: "v9.9.2",
      ...reviewed("meta_inbox_reject_3", "v9.9.3", false),
      status: "needs_review",
    };

    // Inject proposals & open Inbox items via control plane state directly before calling HTTP resolve endpoint
    const stateMut = cp.getState() as unknown as {
      metaProposals: MetaProposal[];
      inbox: typeof cp.getState extends () => infer S
        ? S extends { inbox: readonly (infer I)[] }
          ? I[]
          : never
        : never;
    };
    stateMut.metaProposals = [
      specialistProposal,
      scriptProposal,
      rejectedProposal,
      ...stateMut.metaProposals,
    ];
    stateMut.inbox = [
      {
        id: "inb_meta_spec_1",
        crewId: crew.id,
        crewName: crew.name,
        category: "meta_proposal",
        proposalId: specialistProposal.id,
        assignedTo: "Ada",
        assignedRole: "Crew Owner",
        title: specialistProposal.title,
        summary: specialistProposal.rationale,
        contextEntity: `Harness Patch · ${specialistProposal.targetPath}`,
        proposedAction: "Promote specialist",
        confidence: 1,
        createdAt: "just now",
        status: "open",
      },
      {
        id: "inb_meta_script_2",
        crewId: crew.id,
        crewName: crew.name,
        category: "meta_proposal",
        proposalId: scriptProposal.id,
        assignedTo: "Ada",
        assignedRole: "Crew Owner",
        title: scriptProposal.title,
        summary: scriptProposal.rationale,
        contextEntity: `Harness Patch · ${scriptProposal.targetPath}`,
        proposedAction: "Promote script",
        confidence: 1,
        createdAt: "just now",
        status: "open",
      },
      {
        id: "inb_meta_reject_3",
        crewId: crew.id,
        crewName: crew.name,
        category: "meta_proposal",
        proposalId: rejectedProposal.id,
        assignedTo: "Ada",
        assignedRole: "Crew Owner",
        title: rejectedProposal.title,
        summary: rejectedProposal.rationale,
        contextEntity: `Harness Patch · ${rejectedProposal.targetPath}`,
        proposedAction: "Promote policy",
        confidence: 0.9,
        createdAt: "just now",
        status: "open",
      },
      ...stateMut.inbox,
    ];

    // Approve specialist proposal via Human Inbox API
    const approveSpecRes = await fetch(`${baseUrl}/api/inbox/inb_meta_spec_1/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", resolutionNote: "Looks solid" }),
    });
    expect(approveSpecRes.status).toBe(200);

    const specDiskPath = join(dir, "crews", crewSlug(crew.id), "agents/deal-desk-auditor.md");
    expect(existsSync(specDiskPath)).toBe(true);
    expect(readFileSync(specDiskPath, "utf8")).toBe(specialistContent);
    expect(
      cp
        .getState()
        .artifacts.some(
          (a) =>
            a.crewId === crew.id &&
            a.kind === "agent" &&
            a.path === "agents/deal-desk-auditor.md" &&
            a.content === specialistContent,
        ),
    ).toBe(true);
    const updatedCrewAfterSpec = cp.getState().crews.find((c) => c.id === crew.id);
    expect(updatedCrewAfterSpec?.fleet?.agents.some((a) => a.name === "Deal Desk Auditor")).toBe(
      true,
    );

    // Approve script proposal via Human Inbox API
    const approveScriptRes = await fetch(`${baseUrl}/api/inbox/inb_meta_script_2/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", resolutionNote: "Ship $0 script" }),
    });
    expect(approveScriptRes.status).toBe(200);

    const scriptDiskPath = join(dir, "crews", crewSlug(crew.id), "scripts/deal_hygiene.py");
    expect(existsSync(scriptDiskPath)).toBe(true);
    expect(readFileSync(scriptDiskPath, "utf8")).toBe(scriptContent);
    expect(
      cp
        .getState()
        .artifacts.some(
          (a) =>
            a.crewId === crew.id && a.kind === "script" && a.path === "scripts/deal_hygiene.py",
        ),
    ).toBe(true);
    const updatedCrewAfterScript = cp.getState().crews.find((c) => c.id === crew.id);
    expect(
      updatedCrewAfterScript?.fleet?.scripts.some((s) => s.path === "scripts/deal_hygiene.py"),
    ).toBe(true);

    // Replacing a program and rolling back must restore the exact dispatch binding with its bytes.
    const previous = updatedCrewAfterScript?.fleet?.scripts.find(
      (s) => s.path === scriptProposal.targetPath,
    );
    const update = {
      ...scriptProposal,
      id: "update_script",
      baseVersion: "v9.9.2",
      ...reviewed("update_script", "v9.9.3"),
      previousContent: scriptContent,
      proposedContent: "print('new version')\n",
      programTriggers: [{ kind: "schedule" as const, intervalSec: 3600 }],
      pinnedAllowedTools: ["github.listPullRequests"],
    };
    const options = {
      proposalId: update.id,
      dataDir: dir,
      orgModel: {
        provider: "openai" as const,
        mode: "api_key" as const,
        model: "gpt-4.1",
        monthlyCapUsd: 100,
      },
    };
    const applied = materializePromotedHarnessPatch({
      ...options,
      approval: "human",
      state: { ...cp.getState(), metaProposals: [update] },
    });
    if (!applied) throw new Error("expected program update");
    const installed = applied.nextState.crews
      .find((c) => c.id === crew.id)
      ?.fleet?.scripts.find((s) => s.path === update.targetPath);
    expect(installed?.versionHash).not.toEqual(previous?.versionHash);
    expect(installed?.triggers).toEqual(update.programTriggers);
    const rolledBack = rollbackMaterializedHarnessPatch({ ...options, state: applied.nextState });
    expect(
      rolledBack.nextState.crews
        .find((c) => c.id === crew.id)
        ?.fleet?.scripts.find((s) => s.path === update.targetPath),
    ).toEqual(previous);
    expect(readFileSync(scriptDiskPath, "utf8")).toBe(scriptContent);

    // A previously queued permission request cannot waive three failed target trials.
    const blocked = await fetch(`${baseUrl}/api/inbox/inb_meta_reject_3/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(blocked.status).toBe(409);
    expect(cp.getState().crews.find((c) => c.id === crew.id)?.harnessVersion).toBe("v9.9.2");
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), rejectedProposal.targetPath))).toBe(
      false,
    );
    // Reject policy proposal via Human Inbox API -> dismissed, NOT written to disk!
    const rejectRes = await fetch(`${baseUrl}/api/inbox/inb_meta_reject_3/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "reject", resolutionNote: "Keep hard cap strict" }),
    });
    expect(rejectRes.status).toBe(200);
    expect(cp.getState().metaProposals.find((p) => p.id === rejectedProposal.id)?.status).toBe(
      "dismissed",
    );
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "policies/relaxed_cap.md"))).toBe(
      false,
    );
  });
});
