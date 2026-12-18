import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CrewStatus, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { DEFAULT_WORKER_STEPS, MAX_WORKER_STEPS } from "./fleet-worker.js";
import { DEFAULT_CHECKPOINT_STEPS } from "./runner-helpers.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { createHorizonControlPlane } from "./server.js";
import { createEncryptedHostVault } from "./vault.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0, tmpDirs.length)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolveFn: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return { promise, resolve: resolveFn };
}

function openAiJsonResponse(init: RequestInit | undefined, content: string): Response {
  return scriptedOpenAiReply(init, content, { prompt_tokens: 120, completion_tokens: 60 });
}

describe("fast checkpoint pacing, mid-run live nudges & live crew chat", () => {
  it("uses snappy checkpoint and worker step defaults", () => {
    expect(DEFAULT_CHECKPOINT_STEPS).toBe(15);
    expect(DEFAULT_WORKER_STEPS).toBe(8);
    expect(MAX_WORKER_STEPS).toBe(16);
  });

  it("injects newly arrived live nudges into the Lead prompt on the very next turn", async () => {
    const dataDir = makeTempDir("horizon-live-nudge-");
    const store = createRuntimeStore(join(dataDir, "runtime-state.json"));
    const wiki = createOrgWiki(join(dataDir, "org-wiki"));
    const vault = createEncryptedHostVault(dataDir);
    vault.setNamed("llm:openai", "sk-test-key");

    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("fixture crew missing");
    }

    const liveNudges: string[] = [];
    const seenPrompts: string[] = [];
    let callCount = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const lastUser = [...(parsed.messages ?? [])]
        .reverse()
        .find((m) => m.role === "user")?.content;
      seenPrompts.push(lastUser ?? "");
      callCount += 1;

      if (callCount === 1) {
        // Inject a live human nudge right as Step 1 executes
        liveNudges.push("Prioritize auth bugfix before touching docs");
        return openAiJsonResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.listFiles",
            args: {},
            reason: "Inspect workspace files",
          }),
        );
      }

      return openAiJsonResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "switched_to_auth_bugfix",
          summary: "Pivoted immediately to auth bugfix per live steering nudge.",
          overallProgress: "Focused on auth bugfix.",
          nextMilestone: "Verify auth unit tests",
          nextCheckSeconds: 30,
        }),
      );
    };

    let now = 1_750_000_000_000;
    const out = await executeCrewRun({
      runId: "run_live_nudge_1",
      crew,
      assignee: { name: "Elena Vance", role: "Founder" },
      dataDir,
      nowMs: () => {
        now += 100;
        return now;
      },
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl,
      allowLiveCli: false,
      pendingWrites: new Map(),
      getLiveNudges: () => [...liveNudges],
      maxSteps: 5,
    });

    expect(callCount).toBe(2);
    expect(seenPrompts[0]).not.toContain("[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]");
    expect(seenPrompts[1]).toContain("[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]");
    expect(seenPrompts[1]).toContain("Prioritize auth bugfix before touching docs");
    expect(
      out.session.events.some(
        (e) =>
          e.kind === "inbound_trigger" &&
          e.topic === "crew.steering.live_nudge" &&
          e.actor === "human" &&
          e.payload.text === "Prioritize auth bugfix before touching docs",
      ),
    ).toBe(true);
  });

  it("propagates mid-run live nudges into active delegated workers between worker turns", async () => {
    const dataDir = makeTempDir("horizon-worker-nudge-");
    const store = createRuntimeStore(join(dataDir, "runtime-state.json"));
    const wiki = createOrgWiki(join(dataDir, "org-wiki"));
    const vault = createEncryptedHostVault(dataDir);
    vault.setNamed("llm:openai", "sk-test-key");

    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("fixture crew missing");
    }

    const liveNudges: string[] = [];
    const workerPrompts: string[] = [];
    let leadCalls = 0;
    let workerCalls = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = parsed.messages?.[0]?.content ?? "";
      const lastUser = [...(parsed.messages ?? [])]
        .reverse()
        .find((m) => m.role === "user")?.content;

      if (sys.includes('You are "Audit Worker"')) {
        workerCalls += 1;
        workerPrompts.push(lastUser ?? "");
        if (workerCalls === 1) {
          // Inject live nudge while worker is between step 1 and step 2
          liveNudges.push("Skip legacy v1 modules during audit");
          return openAiJsonResponse(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "workspace.listFiles",
              args: {},
              reason: "List files in workspace",
            }),
          );
        }
        return openAiJsonResponse(
          init,
          JSON.stringify({
            type: "final",
            summary: "Completed audit skipping legacy v1 modules per live nudge.",
            findings: ["Skipped legacy v1"],
          }),
        );
      }

      leadCalls += 1;
      if (leadCalls === 1) {
        return openAiJsonResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Audit Worker",
                  mode: "read_only",
                  tier: "fast",
                  task: "Audit workspace modules",
                },
              ],
            },
            reason: "Delegate workspace audit",
          }),
        );
      }
      return openAiJsonResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "audit_complete",
          summary: "Worker completed audit with live steering applied.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_worker_nudge_1",
      crew,
      assignee: { name: "Elena Vance", role: "Founder" },
      dataDir,
      nowMs: () => 1_750_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl,
      allowLiveCli: false,
      pendingWrites: new Map(),
      getLiveNudges: () => [...liveNudges],
      maxSteps: 4,
    });

    expect(workerCalls).toBe(2);
    expect(workerPrompts[1]).toContain("[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]");
    expect(workerPrompts[1]).toContain("Skip legacy v1 modules during audit");
    expect(
      out.session.events.some(
        (e) =>
          e.kind === "inbound_trigger" &&
          e.topic === "crew.steering.live_nudge" &&
          e.payload.role === "Audit Worker",
      ),
    ).toBe(true);
  });

  it("injects a wrap-up cue on the penultimate Lead step", async () => {
    const dataDir = makeTempDir("horizon-wrap-cue-");
    const store = createRuntimeStore(join(dataDir, "runtime-state.json"));
    const wiki = createOrgWiki(join(dataDir, "org-wiki"));
    const vault = createEncryptedHostVault(dataDir);
    vault.setNamed("llm:openai", "sk-test-key");

    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("fixture crew missing");
    }

    const seenPrompts: string[] = [];
    let callCount = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const lastUser = [...(parsed.messages ?? [])]
        .reverse()
        .find((m) => m.role === "user")?.content;
      seenPrompts.push(lastUser ?? "");
      callCount += 1;

      if (callCount < 3) {
        return openAiJsonResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.listFiles",
            args: {},
            reason: `Check step ${callCount}`,
          }),
        );
      }

      return openAiJsonResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "checkpoint_clean",
          summary: "Wrapped cleanly on penultimate turn.",
          nextCheckSeconds: 10,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_wrap_cue_1",
      crew,
      assignee: { name: "Elena Vance", role: "Founder" },
      dataDir,
      nowMs: () => 1_750_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl,
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 4,
    });

    expect(callCount).toBe(3);
    expect(seenPrompts[2]).toContain("Checkpoint approaching: wrap up any in-flight workers");
    expect(out.action).toBe("checkpoint_clean");
  });

  it("halts cleanly mid-run when the user pauses the crew between turns", async () => {
    const dataDir = makeTempDir("horizon-mid-pause-");
    const store = createRuntimeStore(join(dataDir, "runtime-state.json"));
    const wiki = createOrgWiki(join(dataDir, "org-wiki"));
    const vault = createEncryptedHostVault(dataDir);
    vault.setNamed("llm:openai", "sk-test-key");

    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("fixture crew missing");
    }

    let status: CrewStatus = "active";
    let llmCalls = 0;

    const fetchImpl: typeof fetch = async (_url, init) => {
      llmCalls += 1;
      // Pause right after step 1 returns a tool call
      status = "paused";
      return openAiJsonResponse(
        init,
        JSON.stringify({
          type: "tool_call",
          tool: "workspace.listFiles",
          args: {},
          reason: "Inspect files before pause",
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_mid_pause_1",
      crew,
      assignee: { name: "Elena Vance", role: "Founder" },
      dataDir,
      nowMs: () => 1_750_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl,
      allowLiveCli: false,
      pendingWrites: new Map(),
      getCrewStatus: () => status,
      maxSteps: 10,
    });

    // Stopped immediately before step 2 — no extra turns or wrap-up LLM call burned.
    expect(llmCalls).toBe(1);
    expect(out.action).toBe("paused_by_user");
    expect(out.summary).toContain("Paused mid-run by user");
  });

  it("answers live crew chat immediately while tickCrew is actively mid-run, persists threads, and applies live steering", async () => {
    const dataDir = makeTempDir("horizon-live-chat-");
    const crewId = "crew/revenue";

    // Seed PLAN.md in the crew's workspace directory
    const crewDir = join(dataDir, "crews", crewSlug(crewId));
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(
      join(crewDir, "PLAN.md"),
      "# Plan\n- [x] Audit enterprise pipeline\n- [ ] Draft EMEA outbound sequence\n- [ ] Verify bounce guardrails\n",
      "utf8",
    );

    const leadStep1Entered = createDeferred();
    const leadStep1Gate = createDeferred();

    let leadTurn = 0;
    const leadUserPrompts: string[] = [];

    const fetchImpl: typeof fetch = async (url, init) => {
      const target = String(url);
      if (target.includes("/chat/completions")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          model?: string;
          messages?: { role: string; content: string }[];
        };
        const sys = body.messages?.[0]?.content ?? "";
        // Fast chat endpoint call (outside mailbox!)
        if (sys.includes("live status & collaboration voice")) {
          expect(sys).toContain("LIVE IN-FLIGHT RUN (ACTIVE RIGHT NOW)");
          expect(sys).toContain("Draft EMEA outbound sequence");
          return openAiJsonResponse(
            init,
            JSON.stringify({
              reply:
                "Currently mid-run on Step 1/15 inspecting the enterprise pipeline. Next up in PLAN.md is drafting the EMEA outbound sequence.",
              suggestedNudge: "Focus strictly on DACH enterprise leads first",
            }),
          );
        }

        // Post-cycle semantic compaction call triggered by new qualitative DACH steering
        if (sys.includes("You compact and semantically reconcile")) {
          return openAiJsonResponse(
            init,
            [
              "## Settled State & Reconciled Decisions",
              "- Focus strictly on DACH enterprise leads first.",
              "",
              "## Recent Findings & Active Next Steps",
              "- [ ] Draft DACH enterprise outbound sequence",
            ].join("\n"),
          );
        }

        // Crew Lead execution calls
        leadTurn += 1;
        const lastUser = [...(body.messages ?? [])]
          .reverse()
          .find((m) => m.role === "user")?.content;
        leadUserPrompts.push(lastUser ?? "");

        if (leadTurn === 1) {
          leadStep1Entered.resolve();
          await leadStep1Gate.promise;
          return openAiJsonResponse(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "workspace.listFiles",
              args: {},
              reason: "List workspace files",
            }),
          );
        }
        return openAiJsonResponse(
          init,
          JSON.stringify({
            type: "final",
            status: "progressed",
            action: "focused_dach_leads",
            summary: "Applied live steering from chat and focused on DACH leads.",
            overallProgress: "Focused on DACH enterprise leads.",
            nextMilestone: "Send DACH batch for review",
            nextCheckSeconds: 60,
          }),
        );
      }
      return new Response("not found", { status: 404 });
    };

    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test-live-chat");
    const baseUrl = await cp.listen(0);

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      // Configure OpenAI api_key model so both crew runner & live chat use our mock fetchImpl
      const cfgRes = await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
      });
      expect(cfgRes.status).toBe(200);

      // Start tickCrew in the background — it holds the crew's EntityMailbox open!
      const tickPromise = cp.daemon.tickCrew(crewId);
      await leadStep1Entered.promise;

      // Verify live snapshot is active right now while tickCrew is mid-run
      const snap = cp.daemon.getLiveRunSnapshot(crewId);
      expect(snap).not.toBeNull();
      expect(snap?.currentStep).toBe(1);
      expect(snap?.maxSteps).toBe(15);

      // 1. Create a persistent thread while tickCrew is blocked on Step 1
      const createRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent(crewId)}/threads`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ title: "Live check-in", scope: "personal", ownerId: "usr-1" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { ok: boolean; thread: { id: string } };
      expect(created.ok).toBe(true);

      // 2. Send a chat message with steer: true — MUST respond IMMEDIATELY while tickCrew is still blocked!
      const msgRes = await fetch(
        `${baseUrl}/api/crews/${encodeURIComponent(crewId)}/threads/${encodeURIComponent(created.thread.id)}/messages`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            text: "Where are you right now? Also focus on DACH leads first.",
            authorId: "usr-1",
            steer: true,
          }),
        },
      );
      expect(msgRes.status).toBe(200);
      const msgBody = (await msgRes.json()) as {
        ok: boolean;
        liveRunActive: boolean;
        appliedNudge?: string;
        reply: { text: string; author: string };
        thread: { id: string; messages: readonly { text: string }[] };
      };
      expect(msgBody.ok).toBe(true);
      expect(msgBody.liveRunActive).toBe(true);
      expect(msgBody.reply.author).toBe("crew");
      expect(msgBody.reply.text).toContain("Step 1/15");
      expect(msgBody.appliedNudge).toBe("Focus strictly on DACH enterprise leads first");
      expect(msgBody.thread.messages).toHaveLength(2);

      // Confirm thread is persisted in GET /api/state
      const stateRes = await fetch(`${baseUrl}/api/state`, { headers: authHeaders });
      const stateJson = (await stateRes.json()) as {
        threads: readonly { id: string; messages: readonly unknown[] }[];
        crews: readonly { id: string; nudges?: readonly string[] }[];
      };
      const persistedThread = stateJson.threads.find((t) => t.id === created.thread.id);
      expect(persistedThread?.messages).toHaveLength(2);
      const persistedCrew = stateJson.crews.find((c) => c.id === crewId);
      expect(persistedCrew?.nudges).toContain("Focus strictly on DACH enterprise leads first");

      // Now release Step 1 of tickCrew and verify Step 2 IMMEDIATELY picks up the chat-applied live nudge!
      leadStep1Gate.resolve();
      const completedSession = await tickPromise;
      expect(completedSession).not.toBeNull();
      expect(leadTurn).toBe(2);
      expect(leadUserPrompts[1]).toContain("[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]");
      expect(leadUserPrompts[1]).toContain("Focus strictly on DACH enterprise leads first");

      // 3. Test POST /api/crews/:id/nudge/clear persists clearing the nudge
      const clearRes = await fetch(
        `${baseUrl}/api/crews/${encodeURIComponent(crewId)}/nudge/clear`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ text: "Focus strictly on DACH enterprise leads first" }),
        },
      );
      expect(clearRes.status).toBe(200);
      const afterClear = cp.getState().crews.find((c) => c.id === crewId);
      expect(afterClear?.nudges ?? []).not.toContain(
        "Focus strictly on DACH enterprise leads first",
      );
    } finally {
      leadStep1Gate.resolve();
      await cp.close();
    }
  });

  it("supports offline deterministic chat fallback via POST /api/crews/:id/chat without a live LLM", async () => {
    const dataDir = makeTempDir("horizon-chat-offline-");
    const crewId = "crew/revenue";
    const crewDir = join(dataDir, "crews", crewSlug(crewId));
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(join(crewDir, "PLAN.md"), "# Plan\n- [ ] Ship Q2 pricing audit\n", "utf8");

    const cp = createHorizonControlPlane({
      dataDir,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    const baseUrl = await cp.listen(0);
    try {
      const chatRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent(crewId)}/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cp.adminToken}`,
        },
        body: JSON.stringify({ text: "What is next on your plan?", ownerId: "usr-1" }),
      });
      expect(chatRes.status).toBe(200);
      const body = (await chatRes.json()) as {
        ok: boolean;
        source: string;
        reply: { text: string };
        thread: { id: string; messages: readonly unknown[] };
      };
      expect(body.ok).toBe(true);
      expect(body.source).toBe("fallback");
      expect(body.reply.text).toContain("Ship Q2 pricing audit");
      expect(body.thread.messages.length).toBeGreaterThanOrEqual(2);
    } finally {
      await cp.close();
    }
  });
});
