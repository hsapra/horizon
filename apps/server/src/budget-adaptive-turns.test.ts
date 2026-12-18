import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Crew, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { savePersistedData } from "./persistence.js";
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

function openAiResponse(init: RequestInit | undefined, content: string): Response {
  return scriptedOpenAiReply(init, content, { prompt_tokens: 300, completion_tokens: 120 });
}

function makeTestCrew(overrides?: Partial<Crew>): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Fixture crew missing");
  }
  return {
    ...base,
    id: "crew/test-budget-turns",
    name: "Adaptive Budget Crew",
    status: "active",
    autonomy: "guarded",
    guardrails: ["Never modify production billing without approval"],
    nudges: [],
    ...overrides,
  };
}

describe("Live daily budget propagation & bounded adaptive fleet.extendTurns", () => {
  it("propagates live daily budget updates mid-run to Lead & workers and allows bounded adaptive fleet.extendTurns", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-budget-adapt-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew({ dailyBudgetUsd: 25, spentTodayUsd: 5 });
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let liveBudget = 25;
    let leadCall = 0;
    let workerCall = 0;
    const leadPrompts: string[] = [];
    const workerPrompts: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const msgs = body.messages ?? [];
      const sys = msgs[0]?.content ?? "";
      const lastUser = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";

      if (sys.includes("specialized worker")) {
        workerCall += 1;
        workerPrompts.push(lastUser);
        if (workerCall === 1) {
          return openAiResponse(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "workspace.listFiles",
              args: {},
              reason: "inspect workspace",
            }),
          );
        }
        if (workerCall === 2) {
          // Simulate human raising the daily budget mid-worker!
          liveBudget = 120;
          return openAiResponse(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "fleet.extendTurns",
              args: { extraSteps: 3, reason: "Need extra turns to finish verification" },
              reason: "extend worker turns",
            }),
          );
        }
        if (workerCall === 3) {
          return openAiResponse(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "workspace.listFiles",
              args: {},
              reason: "inspect workspace on extended turn",
            }),
          );
        }
        return openAiResponse(
          init,
          JSON.stringify({
            type: "final",
            summary: "Finished after adaptive turn extension and live budget update.",
            findings: ["Extended turns worked"],
          }),
        );
      }

      leadCall += 1;
      leadPrompts.push(lastUser);
      if (leadCall === 1) {
        return openAiResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Adaptive Implementer",
                  mode: "coder",
                  task: "Inspect workspace and finish work",
                  maxSteps: 3,
                },
              ],
            },
            reason: "delegate to worker",
          }),
        );
      }
      if (leadCall === 2) {
        return openAiResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.extendTurns",
            args: { extraSteps: 2, reason: "Finish final synthesis after worker returned" },
            reason: "extend lead turns",
          }),
        );
      }
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Completed adaptive run",
          summary: "Lead and worker both received live budget update and extended turns cleanly.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_budget_adapt",
      crew,
      assignee: { name: "Admin", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4o", monthlyCapUsd: 200 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      getLiveDailyBudgetUsd: () => liveBudget,
      maxSteps: 2,
    });

    // Worker extended past initial maxSteps=3 (ran 4 LLM turns) and saw live budget update
    expect(workerCall).toBe(4);
    expect(
      workerPrompts.some((p) => p.includes("[LIVE BUDGET UPDATE]") && p.includes("$120.00")),
    ).toBe(true);

    // Lead saw live budget update AND extended past initial maxSteps=2 (ran 3 LLM turns)
    expect(leadCall).toBe(3);
    expect(
      leadPrompts.some((p) => p.includes("[LIVE BUDGET UPDATE]") && p.includes("$120.00")),
    ).toBe(true);
    expect(
      out.session.events.some(
        (e) => e.kind === "inbound_trigger" && e.topic === "crew.budget.live_updated",
      ),
    ).toBe(true);
    expect(out.action).toBe("Completed adaptive run");
  });

  it("denies fleet.extendTurns when no concrete progress has been made yet", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-budget-deny-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew({ dailyBudgetUsd: 50, spentTodayUsd: 0 });
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let leadCall = 0;
    const leadUserPrompts: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const lastUser =
        [...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content ?? "";
      leadCall += 1;
      leadUserPrompts.push(lastUser);
      if (leadCall === 1) {
        return openAiResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.extendTurns",
            args: { extraSteps: 5, reason: "Premature extension before any work" },
            reason: "try premature extend",
          }),
        );
      }
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Wrapped up cleanly",
          summary: "Accepted denial and returned cleanly.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_budget_deny",
      crew,
      assignee: { name: "Admin", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4o", monthlyCapUsd: 200 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      getLiveDailyBudgetUsd: () => 50,
      maxSteps: 3,
    });

    expect(leadCall).toBe(2);
    expect(leadUserPrompts[1]).toContain('"granted":false');
    expect(out.action).toBe("Wrapped up cleanly");
  });

  it("updates goal nextStep based on numeric cap state (not substring matching) when PATCH raises dailyBudgetUsd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-budget-patch-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const initial = createInitialWorkbenchState();
    const targetCrew = initial.crews[0];
    if (!targetCrew) {
      throw new Error("Fixture crew missing");
    }

    // Seed crew numerically at its daily budget cap with an arbitrary nextStep message (no "spend cap" phrase!)
    savePersistedData(dir, {
      org: { initialized: true, orgName: "Test Org", teams: ["Engineering"] },
      state: {
        ...initial,
        crews: initial.crews.map((c) =>
          c.id === targetCrew.id
            ? {
                ...c,
                dailyBudgetUsd: 10,
                spentTodayUsd: 10.25,
                goal: {
                  ...(c.goal ?? {
                    headline: c.summary,
                    kpiLabel: "Tasks",
                    currentLabel: "0",
                    targetLabel: "5",
                    progress: 0,
                  }),
                  nextStep: "Waiting until tomorrow's cycle",
                },
              }
            : c,
        ),
      },
    });

    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cleanups.push(() => cp.close());
    const baseUrl = await cp.listen(0);

    const patchRes = await fetch(`${baseUrl}/api/crews/${encodeURIComponent(targetCrew.id)}`, {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      },
      body: JSON.stringify({ dailyBudgetUsd: 50 }),
    });
    expect(patchRes.status).toBe(200);

    const updated = cp.getState().crews.find((c) => c.id === targetCrew.id);
    expect(updated?.dailyBudgetUsd).toBe(50);
    expect(updated?.goal?.nextStep).toContain("Daily budget raised to $50/day");
  });

  it("injects live Control Plane budget into Authoritative Brief on Turn 1 and never pollutes MEMORY.md with budget-cap pause notes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-memory-hygiene-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew({ dailyBudgetUsd: 75, spentTodayUsd: 25 });
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    mkdirSync(crewDir, { recursive: true });
    writeFileSync(
      join(crewDir, "MEMORY.md"),
      "## Old note\n- Previous run paused at $25/day budget cap.\n",
      "utf8",
    );

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let liveCap = 75;
    let callCount = 0;
    const leadTurn1Prompts: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const msgs = body.messages ?? [];
      callCount += 1;
      if (callCount === 1) {
        leadTurn1Prompts.push(msgs[1]?.content ?? "");
        // Drop live cap mid-run so the run halts for daily budget after executing 1 tool call
        liveCap = 25;
        return openAiResponse(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.listFiles",
            args: {},
            reason: "Check workspace files",
          }),
        );
      }
      return openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "done",
          summary: "done",
          nextCheckSeconds: 60,
        }),
      );
    };

    await executeCrewRun({
      runId: "run_mem_hygiene",
      crew,
      assignee: { name: "Admin", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4o", monthlyCapUsd: 200 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      getLiveDailyBudgetUsd: () => liveCap,
      maxSteps: 4,
    });

    // Turn 1 brief explicitly told the Lead its live budget ($75/day, $50 remaining) & to ignore stale cap notes
    expect(leadTurn1Prompts[0]).toContain("Live Control Plane budget: $75.00/day");
    expect(leadTurn1Prompts[0]).toContain("$50.00 remaining");
    expect(leadTurn1Prompts[0]).toContain("Never self-pause for budget");

    // Mid-run auto-checkpoint wrote completed tool progress WITHOUT polluting MEMORY.md with "paused at $X/day budget cap"
    const memAfter = readFileSync(join(crewDir, "MEMORY.md"), "utf8");
    expect(memAfter).toContain("## Interrupted run checkpoint");
    const checkpointPart = memAfter.split("## Interrupted run checkpoint")[1] ?? "";
    expect(checkpointPart.toLowerCase()).not.toContain("budget cap");
    expect(checkpointPart.toLowerCase()).not.toContain("paused");
  });

  it("persists spentDate across restarts to reset yesterday's spend and returns 409 daily_budget_cap_reached on /tick when over cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-spent-date-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const initial = createInitialWorkbenchState();
    const targetCrew = initial.crews[0];
    if (!targetCrew) {
      throw new Error("Fixture crew missing");
    }

    const todayIso = "2026-12-16";
    const yesterdayIso = "2026-12-15";
    const todayMs = Date.parse(`${todayIso}T14:00:00.000Z`);

    // 1. Crew already at cap TODAY -> POST /tick returns 409 daily_budget_cap_reached
    savePersistedData(dir, {
      org: { initialized: true, orgName: "Test Org", teams: ["Engineering"] },
      state: {
        ...initial,
        crews: initial.crews.map((c) =>
          c.id === targetCrew.id
            ? {
                ...c,
                status: "active",
                dailyBudgetUsd: 25,
                spentTodayUsd: 26.5,
                spentDate: todayIso,
              }
            : c,
        ),
      },
    });

    const mockFetch: typeof fetch = async (_url, init) =>
      openAiResponse(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Resumed cleanly",
          summary: "Resumed after new day reset.",
          nextCheckSeconds: 60,
        }),
      );

    const cpToday = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => todayMs,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cleanups.push(() => cpToday.close());
    cpToday.secretVault.setNamed("llm:openai", "sk-test");
    const urlToday = await cpToday.listen(0);

    const blockedTick = await fetch(
      `${urlToday}/api/crews/${encodeURIComponent(targetCrew.id)}/tick`,
      { method: "POST", headers: { authorization: `Bearer ${cpToday.adminToken}` } },
    );
    expect(blockedTick.status).toBe(409);
    const blockedBody = (await blockedTick.json()) as {
      error: string;
      spentTodayUsd: number;
      dailyBudgetUsd: number;
    };
    expect(blockedBody.error).toBe("daily_budget_cap_reached");
    expect(blockedBody.spentTodayUsd).toBe(26.5);
    expect(blockedBody.dailyBudgetUsd).toBe(25);
    await cpToday.close();

    // 2. Restart on the NEXT UTC day (spentDate === yesterday) -> spentTodayUsd resets to 0 & crew runs!
    savePersistedData(dir, {
      org: { initialized: true, orgName: "Test Org", teams: ["Engineering"] },
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4o", monthlyCapUsd: 200 },
      state: {
        ...initial,
        crews: initial.crews.map((c) =>
          c.id === targetCrew.id
            ? {
                ...c,
                status: "active",
                dailyBudgetUsd: 25,
                spentTodayUsd: 26.5,
                spentDate: yesterdayIso,
              }
            : c,
        ),
      },
    });

    const cpNextDay = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => todayMs,
      fetchImpl: mockFetch,
      skipCliProbes: true,
      allowLiveCli: false,
      autoStartDaemon: false,
      enableEventPoller: false,
    });
    cleanups.push(() => cpNextDay.close());
    const urlNextDay = await cpNextDay.listen(0);

    const resumedTick = await fetch(
      `${urlNextDay}/api/crews/${encodeURIComponent(targetCrew.id)}/tick`,
      { method: "POST", headers: { authorization: `Bearer ${cpNextDay.adminToken}` } },
    );
    expect(resumedTick.status).toBe(200);
    const refreshedCrew = cpNextDay.getState().crews.find((c) => c.id === targetCrew.id);
    expect(refreshedCrew?.spentDate).toBe(todayIso);
    expect((refreshedCrew?.spentTodayUsd ?? 99) < 1).toBe(true);
    expect(existsSync(join(dir, "workbench-state.json"))).toBe(true);
  });
});
