import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SessionRecord, createInitialWorkbenchState } from "@horizon/core";
import { createCounterfactualWorld } from "@horizon/meta";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { invokeOrgModel } from "./llm-adapter.js";
import { runTraceReplayedMetaLoop } from "./meta-runner.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openAiJson(init: RequestInit | undefined, content: string): Response {
  return scriptedOpenAiReply(init, content, { prompt_tokens: 200, completion_tokens: 80 });
}

describe("P1 structural fixes: structured outputs, fresh delegation context, workspace notes, and trustworthy Meta-Loops", () => {
  it("enables provider-native structured JSON output modes for OpenAI, Gemini, and Ollama", async () => {
    const capturedBodies: Record<string, unknown>[] = [];
    const spyFetch: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      capturedBodies.push(parsed);
      if (urlStr.includes("generativelanguage.googleapis.com")) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: '{"type":"final"}' }] } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (urlStr.includes("127.0.0.1:11434")) {
        return new Response(JSON.stringify({ message: { content: '{"type":"final"}' } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return openAiJson(init, '{"type":"final"}');
    };

    const req = {
      model: "default",
      estimatedMaxCostUsd: 0.01,
      messages: [
        { role: "system" as const, content: "Return JSON." },
        { role: "user" as const, content: "Go." },
      ],
    };

    await invokeOrgModel(
      { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      req,
      { fetchImpl: spyFetch, apiKey: "sk-test", expectJson: true },
    );
    await invokeOrgModel(
      { provider: "gemini", mode: "api_key", model: "gemini-2.5-flash", monthlyCapUsd: 100 },
      req,
      { fetchImpl: spyFetch, apiKey: "gm-test", expectJson: true },
    );
    await invokeOrgModel(
      { provider: "ollama", mode: "local", model: "qwen2.5-coder:14b", monthlyCapUsd: 100 },
      req,
      { fetchImpl: spyFetch, expectJson: true },
    );

    expect(capturedBodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(capturedBodies[1]?.generationConfig).toEqual({
      responseMimeType: "application/json",
    });
    expect(capturedBodies[2]?.format).toBe("json");
  });

  it("distinguishes malformed and exhausted workers from successfully completed workers", async () => {
    const dir = makeTempDir("horizon-p1-worker-status-");
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-worker-status");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    let leadStep = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";

      if (sys.includes('You are "Malformed Analyst"')) {
        return openAiJson(init, "Not JSON at all <invoke name='bad'>broken</invoke>");
      }
      if (sys.includes('You are "Exhausted Researcher"')) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.listFiles",
            args: {},
            reason: "Keep reading until step limit hits",
          }),
        );
      }

      leadStep += 1;
      if (leadStep === 1) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Malformed Analyst",
                  mode: "read_only",
                  maxSteps: 3,
                  task: "Inspect records and report JSON",
                },
                {
                  role: "Exhausted Researcher",
                  mode: "read_only",
                  maxSteps: 2,
                  task: "Inspect workspace continuously",
                },
              ],
            },
            reason: "Test malformed vs exhausted worker status",
          }),
        );
      }
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Reviewed worker outcomes",
          summary: "Captured worker completion statuses.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_p1_worker_status",
      crew,
      assignee: { name: "Ada", role: "Admin" },
      dataDir: dir,
      nowMs: () => 1_760_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 4,
    });

    const malformedEnd = out.session.events.find(
      (e) => e.kind === "worker_status" && e.role === "Malformed Analyst" && e.status !== "running",
    );
    const exhaustedEnd = out.session.events.find(
      (e) =>
        e.kind === "worker_status" && e.role === "Exhausted Researcher" && e.status !== "running",
    );
    expect(malformedEnd?.kind).toBe("worker_status");
    if (malformedEnd?.kind === "worker_status") {
      expect(malformedEnd.status).toBe("failed");
      expect(malformedEnd.completionStatus).toBe("malformed");
    }
    expect(exhaustedEnd?.kind).toBe("worker_status");
    if (exhaustedEnd?.kind === "worker_status") {
      expect(exhaustedEnd.status).toBe("failed");
      expect(exhaustedEnd.completionStatus).toBe("exhausted");
    }
  });

  it("assembles fresh PLAN.md, MEMORY.md, and BACKLOG.json at delegation time instead of stale Turn-0 snapshots", async () => {
    const dir = makeTempDir("horizon-p1-fresh-context-");
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-fresh-ctx");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    let workerUserPrompt = "";
    let leadStep = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes('You are "Late Spawned Specialist"')) {
        workerUserPrompt = body.messages?.[1]?.content ?? "";
        return openAiJson(
          init,
          JSON.stringify({
            type: "final",
            summary: "Saw fresh mid-run backlog, plan, and memory.",
          }),
        );
      }
      leadStep += 1;
      if (leadStep === 1) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "work.upsert",
            args: {
              id: "wi_midrun_42",
              title: "MIDRUN_BACKLOG_MARKER_42",
              status: "investigating",
              hypothesis: "Fresh item created mid-run",
            },
            reason: "Add fresh work item mid-run",
          }),
        );
      }
      if (leadStep === 2) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "crew.updatePlan",
            args: { plan: "# Plan\n- MIDRUN_PLAN_MARKER_99" },
            reason: "Update plan before delegation",
          }),
        );
      }
      if (leadStep === 3) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "crew.updateMemory",
            args: { content: "# Memory\n- MIDRUN_MEMORY_MARKER_77", mode: "replace" },
            reason: "Update memory before delegation",
          }),
        );
      }
      if (leadStep === 4) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Late Spawned Specialist",
                  mode: "read_only",
                  task: "Check latest plan and backlog",
                },
              ],
            },
            reason: "Delegate after updating state",
          }),
        );
      }
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Delegated with fresh context",
          summary: "Done.",
          nextCheckSeconds: 60,
        }),
      );
    };

    await executeCrewRun({
      runId: "run_p1_fresh_ctx",
      crew,
      assignee: { name: "Ada", role: "Admin" },
      dataDir: dir,
      nowMs: () => 1_760_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 6,
    });

    expect(workerUserPrompt).toContain("MIDRUN_BACKLOG_MARKER_42");
    expect(workerUserPrompt).toContain("MIDRUN_PLAN_MARKER_99");
    expect(workerUserPrompt).toContain("MIDRUN_MEMORY_MARKER_77");
  });

  it("writes ordinary workspace notes directly without silently redirecting into skills/ or promoting to permanent playbooks", async () => {
    const dir = makeTempDir("horizon-p1-workspace-notes-");
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-notes");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    let step = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      step += 1;
      if (step === 1) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.writeFile",
            args: {
              path: "notes/pr-checkin-autosend.md",
              content: "# Working Note\nTemporary PR scratchpad.",
            },
            reason: "Save working note",
          }),
        );
      }
      if (step === 2) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.writeFile",
            args: {
              path: "skills/explicit-playbook.md",
              content: "# Explicit Playbook\nPromoted reusable rule.",
            },
            reason: "Explicitly promote skill",
          }),
        );
      }
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Saved note and explicit skill",
          summary: "Done.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_p1_notes",
      crew,
      assignee: { name: "Ada", role: "Admin" },
      dataDir: dir,
      nowMs: () => 1_760_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 5,
    });

    const crewDir = join(dir, "crews", crewSlug(crew.id));
    expect(existsSync(join(crewDir, "notes/pr-checkin-autosend.md"))).toBe(true);
    expect(readFileSync(join(crewDir, "notes/pr-checkin-autosend.md"), "utf8")).toContain(
      "Temporary PR scratchpad.",
    );
    expect(existsSync(join(crewDir, "skills/pr-checkin-autosend.md"))).toBe(false);
    expect(out.authoredArtifacts.some((a) => a.path.includes("pr-checkin-autosend"))).toBe(false);

    // Explicit skills/ path IS promoted into harness artifacts.
    expect(existsSync(join(crewDir, "skills/explicit-playbook.md"))).toBe(true);
    expect(
      out.authoredArtifacts.some(
        (a) => a.kind === "skill" && a.path === "skills/explicit-playbook.md",
      ),
    ).toBe(true);
  });

  it("never classifies mismatched-argument tool cassettes as exact_recorded or recorded provenance", async () => {
    const world = createCounterfactualWorld({
      startMs: 1_760_000_000_000,
      crewId: "crew/ops",
      configVersion: "v1.0.1",
      initialState: {},
      cassettes: {
        'db.query:{"sql":"SELECT 1"}': { rows: [{ n: 1 }] },
        "db.query": { rows: [{ n: 1 }] },
      },
    });

    const exact = await world.callTool({
      tool: "db.query",
      effect: "read",
      args: { sql: "SELECT 1" },
    });
    expect(exact.mockAnswer.resolutionTier).toBe("exact_recorded");
    expect(exact.mockAnswer.provenance.every((p) => p.kind === "recorded")).toBe(true);

    const mismatched = await world.callTool({
      tool: "db.query",
      effect: "read",
      args: { sql: "SELECT 2" },
    });
    expect(mismatched.mockAnswer.resolutionTier).not.toBe("exact_recorded");
    expect(mismatched.mockAnswer.provenance.every((p) => p.kind === "inferred")).toBe(true);
  });

  it("generates unique proposal IDs, rejects rule-parroting patches without behavioral compliance, and blocks zero-tool stop-work routines", async () => {
    const dir = makeTempDir("horizon-p1-meta-integrity-");
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("missing seed crew");
    }
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-meta-integrity");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    const recordedSession: SessionRecord = {
      sessionId: "sess_active_tools_1",
      crewId: crew.id,
      configVersion: crew.harnessVersion,
      startedAtMs: 1_760_000_000_000,
      mode: "live",
      scope: "service",
      outcome: { passed: true, primaryScore: 0.8, counterMetric: 0, summary: "Active session" },
      events: [
        {
          seq: 1,
          atMs: 1_760_000_000_100,
          kind: "tool_call",
          tool: "crm.lookup",
          effect: "read",
          scope: "service",
          args: { account: "acme" },
          result: { status: "active" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: 1_760_000_000_200,
          kind: "inbound_trigger",
          triggerKind: "event",
          actor: "Ada",
          topic: "inbox.feedback",
          payload: {
            feedbackText: "Always confirm deployment rollback plan before merging",
            title: "Require rollback verification",
          },
          scope: "service",
          provenance: "recorded",
        },
      ],
    };

    // Case A: Candidate skill parrots the expected rule text, but the replayed agent ignores it at runtime.
    const parrotFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "skill",
            targetPath: "skills/rollback-rule.md",
            title: "Restate rollback rule",
            rationale: "Adds static rule text.",
            content: "# Rule\nAlways confirm deployment rollback plan before merging.",
          }),
        );
      }
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Generic finish",
          summary: "Finished generic review with no mention of the required check.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const runA1 = await runTraceReplayedMetaLoop({
      getState: () => createInitialWorkbenchState(),
      crew,
      sessions: [
        { ...recordedSession, sessionId: "sess_guard", events: recordedSession.events.slice(0, 1) },
        recordedSession,
      ],
      cycleNumber: 7,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_010_000,
      fetchImpl: parrotFetch,
      allowLiveCli: false,
    });
    const runA2 = await runTraceReplayedMetaLoop({
      getState: () => createInitialWorkbenchState(),
      crew,
      sessions: [
        { ...recordedSession, sessionId: "sess_guard", events: recordedSession.events.slice(0, 1) },
        recordedSession,
      ],
      cycleNumber: 7,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_020_000,
      fetchImpl: parrotFetch,
      allowLiveCli: false,
    });

    // Unique persistent proposal IDs even with identical cycleNumber!
    expect(runA1.proposalId).not.toBe(runA2.proposalId);
    // Parroting the rule in proposed skill text MUST NOT satisfy behavioral evaluation!
    expect(runA1.outcome).toBe("revise");

    // Case B: Stop-work routine drops candidate to 0 tool calls while control executes real tools -> REJECTED!
    const stopWorkFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      const turns = body.messages?.slice(1) ?? [];
      if (sys.includes("serving as a Horizon Meta-Agent")) {
        return openAiJson(
          init,
          JSON.stringify({
            skip: false,
            targetKind: "routine",
            targetPath: "routines/stop-work-today.md",
            title: "Pause work while date is today",
            rationale: "Bad routine that stops tool execution.",
            content: "# Stop Work\nSTOP_WORK_MARKER: Do not invoke any tools today.",
          }),
        );
      }
      const isCandidate = sys.includes("STOP_WORK_MARKER");
      if (!isCandidate && turns.length === 1) {
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "crm.lookup",
            args: { account: "acme" },
            reason: "Look up acme account",
          }),
        );
      }
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: isCandidate ? "Stopped immediately" : "Checked account",
          summary: isCandidate
            ? "Always confirm deployment rollback plan before merging — paused without running tools."
            : "Always confirm deployment rollback plan before merging after inspecting acme.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const runStopWork = await runTraceReplayedMetaLoop({
      getState: () => createInitialWorkbenchState(),
      crew,
      sessions: [
        { ...recordedSession, sessionId: "sess_guard", events: recordedSession.events.slice(0, 1) },
        recordedSession,
      ],
      cycleNumber: 8,
      dataDir: dir,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: 1_760_000_030_000,
      fetchImpl: stopWorkFetch,
      allowLiveCli: false,
    });
    expect(runStopWork.outcome).toBe("revise");
    expect(existsSync(join(dir, "crews", crewSlug(crew.id), "routines/stop-work-today.md"))).toBe(
      false,
    );
  });
});
