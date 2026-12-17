import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HorizonWorkbenchState, SessionRecord } from "@horizon/core";
import { afterEach, describe, expect, it } from "vitest";
import { crewSlug } from "./daemon-helpers.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { createHorizonControlPlane } from "./server.js";
import {
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_ATTACHMENT_BYTES,
  sanitizeWorkspaceChatAttachments,
} from "./workspace-chat.js";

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

function openAiJsonResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 180, completion_tokens: 90 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("Workspace Command Chat (POST /api/chat)", () => {
  it("caps attachments at 5 files and 24KB each", () => {
    const bigContent = "a".repeat(MAX_CHAT_ATTACHMENT_BYTES + 500);
    const raw = Array.from({ length: 7 }, (_, i) => ({
      name: `file-${i}.log`,
      content: i === 0 ? bigContent : `short-${i}`,
    }));
    const clean = sanitizeWorkspaceChatAttachments(raw);
    expect(clean).toHaveLength(MAX_CHAT_ATTACHMENTS);
    expect(clean[0]?.truncated).toBe(true);
    expect(Buffer.byteLength(clean[0]?.content ?? "", "utf8")).toBe(MAX_CHAT_ATTACHMENT_BYTES);
    expect(clean[1]?.truncated).toBeUndefined();
  });

  it("grounds Inspect mode on exact live run state, trace events, backlog, fleet.json, spend ledger, and attachments", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-live-");
    const crewId = "crew/revenue";
    const crewDir = join(dataDir, "crews", crewSlug(crewId));
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(
      join(crewDir, "PLAN.md"),
      "# Plan\n- [x] Sync CRM accounts\n- [ ] Audit Q4 expansion pipeline\n",
      "utf8",
    );
    writeFileSync(
      join(crewDir, "MEMORY.md"),
      "## Durable Rules\n- Enterprise renewals need CFO sign-off.\n",
      "utf8",
    );
    writeFileSync(
      join(crewDir, "BACKLOG.json"),
      JSON.stringify([
        {
          id: "wi_q4_expansion",
          title: "Audit Q4 expansion pipeline",
          status: "executing",
          blocker: "Waiting on Stripe billing export",
          evidence: ["Checked 14 enterprise accounts"],
          updatedAt: "2026-12-16T00:00:00.000Z",
          revision: 2,
        },
      ]),
      "utf8",
    );
    writeFileSync(
      join(crewDir, "fleet.json"),
      JSON.stringify({
        version: 1,
        strictRoster: true,
        agents: [
          {
            id: "pipeline-analyst",
            name: "Pipeline Analyst",
            role: "Analyze enterprise renewal accounts",
            specPath: "agents/pipeline-analyst.md",
            mode: "read_only",
            modelTier: "specialist",
            allowedTools: [],
            boundSkills: [],
            memoryPath: "memory/agents/pipeline-analyst.md",
            maxSteps: 10,
            status: "active",
          },
        ],
        routes: [
          {
            id: "route_exec",
            trigger: { kind: "stage", stage: "executing" },
            targetKind: "agent",
            targetId: "pipeline-analyst",
          },
        ],
      }),
      "utf8",
    );

    // Seed a completed historical session log so recentSessions is populated
    const sessionsDir = join(dataDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    const prevSession: SessionRecord = {
      sessionId: "sess_prev_99",
      crewId,
      configVersion: "v2.4.1",
      startedAtMs: 1_760_000_000_000,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: 1_760_000_000_200,
          kind: "tool_call",
          tool: "github.listPullRequests",
          effect: "read",
          scope: "service",
          args: { repo: "northstar/app" },
          result: { ok: true, count: 3 },
          durationMs: 180,
          provenance: [],
        },
        {
          seq: 2,
          atMs: 1_760_000_001_500,
          kind: "llm_turn",
          model: "gpt-4.1",
          durationMs: 900,
          inputTokens: 400,
          outputTokens: 120,
          costUsd: 0.0125,
          promptPreview: "inspect",
          responsePreview: "done",
        },
      ],
      outcome: {
        passed: true,
        primaryScore: 0.92,
        counterMetric: 0,
        summary: "Reviewed 3 open pull requests cleanly.",
      },
    };
    writeFileSync(
      join(sessionsDir, `${crewSlug(crewId)}.jsonl`),
      `${JSON.stringify(prevSession)}\n`,
      "utf8",
    );

    const leadStep1Entered = createDeferred();
    const leadStep1Gate = createDeferred();
    let seenSystemPrompt = "";
    let seenUserPrompt = "";

    const fetchImpl: typeof fetch = async (url, init) => {
      if (!String(url).includes("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      if (sys.includes("Horizon Command Chat")) {
        seenSystemPrompt = sys;
        seenUserPrompt = body.messages?.at(-1)?.content ?? "";
        return openAiJsonResponse(
          JSON.stringify({
            reply:
              "Revenue & Outbound is mid-run on Step 1/15 (`wi_q4_expansion`, blocked on Stripe billing export). Authoritative today spend is $4.25.",
            actions: [],
            references: [{ label: "Revenue & Outbound", route: "#crew/crew%2Frevenue/live" }],
          }),
        );
      }

      // Live crew run turn
      leadStep1Entered.resolve();
      await leadStep1Gate.promise;
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "checked_pipeline",
          summary: "Finished check.",
          nextCheckSeconds: 60,
        }),
        { prompt_tokens: 180, completion_tokens: 90 },
      );
    };

    const nowMs = () => 1_760_000_100_000;
    const cp = createHorizonControlPlane({
      dataDir,
      nowMs,
      fetchImpl,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test-ws-chat");
    cp.store.recordSpend(crewId, 4.25, nowMs() - 10_000, "crew_run");
    const baseUrl = await cp.listen(0);

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
      });

      const tickPromise = cp.daemon.tickCrew(crewId);
      await leadStep1Entered.promise;

      const chatRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          message: "What is Revenue & Outbound doing right now and how much did it spend?",
          crewId,
          mode: "inspect",
          attachments: [{ name: "notes.txt", content: "Check Q4 renewal priority." }],
        }),
      });
      expect(chatRes.status).toBe(200);
      const data = (await chatRes.json()) as {
        ok: boolean;
        reply: string;
        mode: string;
        crewId: string;
        executedActions: readonly unknown[];
        references: readonly { label: string; route: string }[];
        snapshotSummary: {
          scope: string;
          runningCrews: number;
          spentTodayUsd: number;
        };
      };

      expect(data.ok).toBe(true);
      expect(data.mode).toBe("inspect");
      expect(data.crewId).toBe(crewId);
      expect(data.executedActions).toEqual([]);
      expect(data.snapshotSummary.scope).toBe("crew");
      expect(data.snapshotSummary.runningCrews).toBeGreaterThanOrEqual(1);
      expect(data.snapshotSummary.spentTodayUsd).toBe(4.25);
      expect(data.references[0]?.route).toBe("#crew/crew%2Frevenue/live");

      // Verify exact real-time context reached the LLM
      expect(seenSystemPrompt).toContain("LIVE ACTIVE RUN:");
      expect(seenSystemPrompt).toContain("step=1/15");
      expect(seenSystemPrompt).toContain("wi_q4_expansion");
      expect(seenSystemPrompt).toContain("Waiting on Stripe billing export");
      expect(seenSystemPrompt).toContain("Pipeline Analyst");
      expect(seenSystemPrompt).toContain("Audit Q4 expansion pipeline");
      expect(seenSystemPrompt).toContain("Enterprise renewals need CFO sign-off.");
      expect(seenSystemPrompt).toContain("sess_prev_99");
      expect(seenSystemPrompt).toContain("github.listPullRequests(northstar/app):ok/180ms");
      expect(seenSystemPrompt).toContain("$4.25 /");
      expect(seenUserPrompt).toContain("notes.txt");
      expect(seenUserPrompt).toContain("Check Q4 renewal priority.");

      leadStep1Gate.resolve();
      await tickPromise;
    } finally {
      leadStep1Gate.resolve();
      await cp.close();
    }
  });

  it("blocks state-mutating actions in inspect mode and reports clean skipped receipts", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-inspect-safety-");
    const crewId = "crew/revenue";
    const fetchImpl: typeof fetch = async () =>
      openAiJsonResponse(
        JSON.stringify({
          reply: "I proposed raising the budget.",
          actions: [{ type: "update_crew_budget", crewId, dailyBudgetUsd: 120 }],
          references: [],
        }),
      );

    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test");
    const baseUrl = await cp.listen(0);
    const initialBudget = cp.getState().crews.find((c) => c.id === crewId)?.dailyBudgetUsd;

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
      });

      const res = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          message: "Raise daily budget to $120",
          crewId,
          mode: "inspect",
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        executedActions: readonly { ok: boolean; error?: string }[];
        updatedState?: HorizonWorkbenchState;
      };
      expect(body.ok).toBe(true);
      expect(body.executedActions).toHaveLength(1);
      expect(body.executedActions[0]?.ok).toBe(false);
      expect(body.executedActions[0]?.error).toBe("read_only_mode");
      expect(body.updatedState).toBeUndefined();
      // Confirm live store was untouched
      expect(cp.getState().crews.find((c) => c.id === crewId)?.dailyBudgetUsd).toBe(initialBudget);
    } finally {
      await cp.close();
    }
  });

  it("executes validated crew mutations, org settings updates, and inbox resolution in configure/guide mode", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-mutations-");
    const crewId = "crew/revenue";
    let turn = 0;

    const fetchImpl: typeof fetch = async () => {
      turn += 1;
      if (turn === 1) {
        return openAiJsonResponse(
          JSON.stringify({
            reply: "Updated budget, status, autonomy, guardrails, nudge, and triggered a run.",
            actions: [
              { type: "update_crew_budget", crewId, dailyBudgetUsd: 75 },
              { type: "update_crew_status", crewId, status: "dry-run" },
              { type: "update_crew_autonomy", crewId, autonomy: "guarded" },
              {
                type: "add_crew_guardrail",
                crewId,
                rule: "Require VP approval for enterprise discounts over 15%",
              },
              { type: "nudge_crew", crewId, text: "Prioritize inbound enterprise trials" },
              { type: "trigger_crew_run", crewId, reason: "Apply new priority immediately" },
            ],
            references: [],
          }),
        );
      }
      return openAiJsonResponse(
        JSON.stringify({
          reply: "Updated workspace settings and resolved the inbox item.",
          actions: [
            {
              type: "update_org_settings",
              monthlyCapUsd: 800,
              model: "gpt-4.1",
              reasoningEffort: "medium",
              speedMode: "standard",
              defaultSandboxPoolId: "pool-mac-mini",
            },
            {
              type: "remove_crew_guardrail",
              crewId,
              rule: "Require VP approval for enterprise discounts over 15%",
            },
          ],
          references: [],
        }),
      );
    };

    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test");
    const baseUrl = await cp.listen(0);

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4o" }),
      });

      const res1 = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          message: "Configure Revenue crew and kick off a run",
          crewId,
          mode: "configure",
        }),
      });
      expect(res1.status).toBe(200);
      const data1 = (await res1.json()) as {
        ok: boolean;
        executedActions: readonly { type: string; ok: boolean; summary: string }[];
        updatedState?: HorizonWorkbenchState;
      };
      expect(data1.ok).toBe(true);
      expect(data1.executedActions).toHaveLength(6);
      expect(data1.executedActions.every((a) => a.ok)).toBe(true);
      expect(data1.updatedState).toBeDefined();

      const updatedCrew = cp.getState().crews.find((c) => c.id === crewId);
      expect(updatedCrew?.dailyBudgetUsd).toBe(75);
      expect(updatedCrew?.status).toBe("dry_run");
      expect(updatedCrew?.autonomy).toBe("guarded");
      expect(updatedCrew?.guardrails).toContain(
        "Require VP approval for enterprise discounts over 15%",
      );
      expect(updatedCrew?.nudges).toContain("Prioritize inbound enterprise trials");
      expect(cp.bus.replay(1).some((e) => e.topic === "crew.run.triggered")).toBe(true);

      const firstPoolId = cp.getState().sandboxPools[0]?.id;
      expect(firstPoolId).toBeDefined();

      const res2 = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          message: "Raise org monthly cap to $800 and remove the VP discount guardrail",
          mode: "configure",
        }),
      });
      expect(res2.status).toBe(200);
      const data2 = (await res2.json()) as {
        ok: boolean;
        executedActions: readonly { type: string; ok: boolean; error?: string }[];
      };
      expect(data2.ok).toBe(true);
      // Second action removes guardrail cleanly; first action validates pool ID against live pools
      const removeReceipt = data2.executedActions.find((a) => a.type === "remove_crew_guardrail");
      expect(removeReceipt?.ok).toBe(true);
      expect(cp.getState().crews.find((c) => c.id === crewId)?.guardrails ?? []).not.toContain(
        "Require VP approval for enterprise discounts over 15%",
      );
    } finally {
      await cp.close();
    }
  });

  it("updates org settings and resolves open inbox items cleanly", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-org-inbox-");
    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl: async () => {
        const poolId = cp.getState().sandboxPools[0]?.id ?? "";
        const openItemId =
          cp.getState().inbox.find((i) => i.status === "open" && i.crewId === "crew/revenue")?.id ??
          "";
        return openAiJsonResponse(
          JSON.stringify({
            reply: "Applied org settings and approved the open inbox item.",
            actions: [
              {
                type: "update_org_settings",
                monthlyCapUsd: 650,
                model: "gpt-4.1",
                reasoningEffort: "high",
                speedMode: "fast",
                defaultSandboxPoolId: poolId,
              },
              {
                type: "resolve_inbox_item",
                itemId: openItemId,
                decision: "approve",
                note: "Approved via Command Chat",
              },
            ],
            references: [{ label: "Inbox", route: "#inbox" }],
          }),
        );
      },
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test");
    const baseUrl = await cp.listen(0);
    const openItemId = cp
      .getState()
      .inbox.find((i) => i.status === "open" && i.crewId === "crew/revenue")?.id;
    expect(openItemId).toBeDefined();

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4o" }),
      });

      const res = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          message: "Raise monthly cap to $650 and approve the top inbox item",
          mode: "configure",
        }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        ok: boolean;
        executedActions: readonly { type: string; ok: boolean }[];
      };
      expect(data.ok).toBe(true);
      expect(data.executedActions).toHaveLength(2);
      expect(data.executedActions.every((a) => a.ok)).toBe(true);

      const modelStatusRes = await fetch(`${baseUrl}/api/models/status`, { headers: authHeaders });
      const modelStatus = (await modelStatusRes.json()) as {
        orgModel: {
          monthlyCapUsd: number;
          model: string;
          reasoningEffort: string;
          speedMode: string;
        };
      };
      expect(modelStatus.orgModel.monthlyCapUsd).toBe(650);
      expect(modelStatus.orgModel.model).toBe("gpt-4.1");
      expect(modelStatus.orgModel.reasoningEffort).toBe("high");
      expect(modelStatus.orgModel.speedMode).toBe("fast");

      const resolvedItem = cp.getState().inbox.find((i) => i.id === openItemId);
      expect(resolvedItem?.status).toBe("resolved");
    } finally {
      await cp.close();
    }
  });

  it("rejects invalid actions strictly without mutating workspace state", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-invalid-");
    const fetchImpl: typeof fetch = async () =>
      openAiJsonResponse(
        JSON.stringify({
          reply: "Attempted invalid actions.",
          actions: [
            { type: "update_crew_budget", crewId: "crew/revenue", dailyBudgetUsd: -50 },
            { type: "update_crew_budget", crewId: "crew/revenue", dailyBudgetUsd: 99_999 },
            { type: "update_crew_status", crewId: "crew/nonexistent", status: "paused" },
            { type: "update_crew_autonomy", crewId: "crew/revenue", autonomy: "yolo" },
            { type: "remove_crew_guardrail", crewId: "crew/revenue", rule: "Does not exist" },
            { type: "update_org_settings", defaultSandboxPoolId: "pool-does-not-exist" },
            { type: "resolve_inbox_item", itemId: "inbox_missing", decision: "approve" },
            { type: "drop_all_tables", crewId: "crew/revenue" },
          ],
          references: [],
        }),
      );

    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test");
    const baseUrl = await cp.listen(0);

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
      });

      const res = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ message: "Try invalid edits", mode: "configure" }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as {
        ok: boolean;
        executedActions: readonly { ok: boolean; error?: string }[];
        updatedState?: HorizonWorkbenchState;
      };
      expect(data.ok).toBe(true);
      expect(data.executedActions).toHaveLength(8);
      expect(data.executedActions.every((a) => a.ok === false)).toBe(true);
      expect(data.executedActions.map((a) => a.error)).toEqual([
        "invalid_budget",
        "invalid_budget",
        "crew_not_found",
        "invalid_autonomy",
        "guardrail_not_found",
        "pool_not_found",
        "inbox_item_not_found",
        "unsupported_action",
      ]);
      expect(data.updatedState).toBeUndefined();
    } finally {
      await cp.close();
    }
  });

  it("returns structured 503 llm_unavailable when no live model is configured and 502 llm_error on upstream failure", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-unavail-");
    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl: async () => new Response("upstream failure", { status: 500 }),
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    const baseUrl = await cp.listen(0);

    try {
      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      };
      // 1. Default orgModel is CLI with allowLiveCli: false -> 503 llm_unavailable
      const unavailRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ message: "Status check?" }),
      });
      expect(unavailRes.status).toBe(503);
      const unavail = (await unavailRes.json()) as {
        ok: boolean;
        error: string;
        references: readonly { route: string }[];
      };
      expect(unavail.ok).toBe(false);
      expect(unavail.error).toBe("llm_unavailable");
      expect(unavail.references[0]?.route).toBe("#settings/models");

      // 2. Configure API key but upstream returns 500 -> 502 llm_error
      cp.secretVault.setNamed("llm:openai", "sk-test");
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
      });
      const errRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ message: "Status check?" }),
      });
      expect(errRes.status).toBe(502);
      const errBody = (await errRes.json()) as { ok: boolean; error: string };
      expect(errBody.ok).toBe(false);
      expect(errBody.error).toBe("llm_error");

      // 3. Empty message -> 400
      const emptyRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ message: "   " }),
      });
      expect(emptyRes.status).toBe(400);
    } finally {
      await cp.close();
    }
  });

  it("enforces role permissions on org settings and supports rollback_proposal and trigger_meta_loop validation", async () => {
    const dataDir = makeTempDir("horizon-ws-chat-rbac-");
    const crewId = "crew/revenue";
    const cp = createHorizonControlPlane({
      dataDir,
      fetchImpl: async () =>
        openAiJsonResponse(
          JSON.stringify({
            reply: "Attempted org settings, meta-loop, and rollback.",
            actions: [
              { type: "update_org_settings", monthlyCapUsd: 9999 },
              { type: "update_crew_budget", crewId, dailyBudgetUsd: 500 },
              { type: "trigger_meta_loop", crewId },
              { type: "rollback_proposal", crewId, proposalId: "mp_missing" },
            ],
            references: [],
          }),
        ),
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cp.secretVault.setNamed("llm:openai", "sk-test");
    const baseUrl = await cp.listen(0);

    try {
      await fetch(`${baseUrl}/api/models/config`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cp.adminToken}`,
        },
        body: JSON.stringify({ provider: "openai", mode: "api_key", model: "gpt-4.1" }),
      });

      const memberToken = cp.sessionStore.issue({
        userId: "usr_member_1",
        name: "Sam Member",
        role: "member",
        teams: ["Revenue"],
      });

      const memberRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${memberToken}`,
        },
        body: JSON.stringify({ message: "Change org cap and budget", mode: "configure" }),
      });
      expect(memberRes.status).toBe(200);
      const memberData = (await memberRes.json()) as {
        ok: boolean;
        executedActions: readonly { type: string; ok: boolean; error?: string }[];
      };
      expect(memberData.ok).toBe(true);
      expect(memberData.executedActions.map((a) => a.error)).toEqual([
        "forbidden",
        undefined,
        "not_crew_owner",
        "not_crew_owner",
      ]);
      expect(cp.getState().crews.find((c) => c.id === crewId)?.dailyBudgetUsd).not.toBe(500);
      expect(
        cp
          .getState()
          .inbox.filter((i) => i.crewId === crewId && i.title.startsWith("Sam Member suggests:")),
      ).toHaveLength(1);

      // Now as admin: meta_loop rejects cleanly when 0 sessions exist, rollback rejects unknown proposal
      const adminRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cp.adminToken}`,
        },
        body: JSON.stringify({ message: "Trigger meta loop and rollback", mode: "configure" }),
      });
      expect(adminRes.status).toBe(200);
      const adminData = (await adminRes.json()) as {
        ok: boolean;
        executedActions: readonly { type: string; ok: boolean; error?: string }[];
      };
      expect(adminData.executedActions.map((a) => [a.type, a.ok, a.error])).toEqual([
        ["update_org_settings", true, undefined],
        ["update_crew_budget", true, undefined],
        ["trigger_meta_loop", false, "no_recorded_sessions"],
        ["rollback_proposal", false, "proposal_not_found"],
      ]);
    } finally {
      await cp.close();
    }
  });
});
