import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStarterFleetTopology, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { upsertBacklogItem } from "./crew-backlog.js";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import {
  ensureCrewFleetTopology,
  readAgentCraftMemory,
  readFleetTopology,
  writeFleetTopology,
} from "./fleet-topology-store.js";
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

function openAiJson(init: RequestInit | undefined, content: string): Response {
  return scriptedOpenAiReply(init, content, { prompt_tokens: 180, completion_tokens: 60 });
}

describe("Persistent Fleet Topology, Strict Roster, Stage Routing & Per-Agent Craft Memory", () => {
  it("materializes fleet.json and starter agents/*.md on crew launch and routes WorkItem stages deterministically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-persistent-fleet-"));
    const capturedSystemPrompts: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      capturedSystemPrompts.push(body.messages?.[0]?.content ?? "");
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Completed routed stage",
          summary: "Routed persistent agent completed stage.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const cp = createHorizonControlPlane({
      dataDir: dir,
      skipCliProbes: true,
      allowLiveCli: false,
      fetchImpl: mockFetch,
    });
    cleanups.push(async () => {
      await cp.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const baseUrl = await cp.listen(0);
    cp.secretVault.setNamed("llm:openai", "sk-fleet-routing");
    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${cp.adminToken}`,
    };
    await fetch(`${baseUrl}/api/models/config`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
        monthlyCapUsd: 200,
      }),
    });

    const seedCrew = cp.getState().crews[0];
    if (!seedCrew) {
      throw new Error("missing seed crew");
    }

    const customTopology = buildStarterFleetTopology({
      starterAgents: [
        {
          id: "signal-scout",
          name: "Signal Scout",
          role: "Inspect incoming signals",
          mode: "read_only",
        },
        {
          id: "workflow-builder",
          name: "Workflow Builder",
          role: "Build automations",
          mode: "coder",
        },
        {
          id: "release-verifier",
          name: "Release Verifier",
          role: "Verify deliverables",
          mode: "verify",
        },
      ],
      strictRoster: true,
    });
    const newCrew = {
      ...seedCrew,
      id: "crew/ops-persistent",
      name: "Ops Persistent Fleet",
      fleet: {
        ...seedCrew.fleet,
        triggers: seedCrew.fleet?.triggers ?? [],
        scripts: [],
        actions: seedCrew.fleet?.actions ?? [],
        agents: [],
        topology: customTopology,
      },
    };

    const createRes = await fetch(`${baseUrl}/api/crews`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ crew: newCrew }),
    });
    expect(createRes.status).toBe(201);

    const crewDir = join(dir, "crews", crewSlug("crew/ops-persistent"));
    expect(existsSync(join(crewDir, "fleet.json"))).toBe(true);
    expect(existsSync(join(crewDir, "agents/signal-scout.md"))).toBe(true);
    expect(existsSync(join(crewDir, "agents/workflow-builder.md"))).toBe(true);
    expect(existsSync(join(crewDir, "agents/release-verifier.md"))).toBe(true);
    expect(readFleetTopology(crewDir)?.agents.map((a) => a.id)).toEqual([
      "signal-scout",
      "workflow-builder",
      "release-verifier",
    ]);

    // Seed a `verifying` WorkItem -> daemon MUST route directly to `release-verifier`!
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_verify_me",
        title: "Verify nightly ingestion script",
        status: "verifying",
        priority: 5,
      },
      1_760_000_000_000,
    );

    const session = await cp.daemon.tickCrew("crew/ops-persistent");
    expect(session?.activeAgentId).toBe("release-verifier");
    expect(capturedSystemPrompts.at(-1)).toContain("Release Verifier");
    expect(
      cp.bus
        .replay(1)
        .some(
          (e) =>
            e.topic === "crew.route.selected" &&
            JSON.stringify(e.payload).includes("release-verifier"),
        ),
    ).toBe(true);
  });

  it("enforces strict persistent roster in fleet.delegate (rejecting ad-hoc roles with fleet.role_request) and persists per-agent craft memory across runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-strict-roster-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) {
      throw new Error("missing crew");
    }
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    const topology = buildStarterFleetTopology({
      starterAgents: [
        {
          id: "coord",
          name: "Fleet Coordinator",
          role: "Coordinate parallel work",
          mode: "coordinator",
        },
        {
          id: "sql-analyst",
          name: "SQL Analyst",
          role: "Inspect database schemas",
          mode: "read_only",
        },
      ],
      strictRoster: true,
    });
    writeFleetTopology(crewDir, topology);
    ensureCrewFleetTopology(crewDir, crew);

    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-strict-roster");
    const store = createRuntimeStore();
    const wiki = createOrgWiki(join(dir, "org-wiki"));

    let coordStep = 0;
    let specialistStep = 0;
    let secondRunSpecialistUserPrompt = "";

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const sys = body.messages?.[0]?.content ?? "";
      const userPrompt = body.messages?.[1]?.content ?? "";

      if (sys.includes('You are "SQL Analyst"')) {
        specialistStep += 1;
        if (specialistStep === 1) {
          return openAiJson(
            init,
            JSON.stringify({
              type: "tool_call",
              tool: "agent.updateMemory",
              args: {
                content:
                  "CRAFT_LESSON_PERSISTED: Always query read replicas with statement_timeout=5s.",
                mode: "append",
              },
              reason: "Save durable SQL craft memory",
            }),
          );
        }
        if (specialistStep === 2) {
          return openAiJson(
            init,
            JSON.stringify({
              type: "final",
              summary: "Saved durable SQL craft memory.",
            }),
          );
        }
        secondRunSpecialistUserPrompt = userPrompt;
        return openAiJson(
          init,
          JSON.stringify({
            type: "final",
            summary: "Resumed with persisted SQL craft memory.",
          }),
        );
      }

      coordStep += 1;
      if (coordStep === 1) {
        // Attempt unregistered ad-hoc throwaway role -> MUST be rejected cleanly!
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                { role: "Ad-Hoc Throwaway Rewriter", mode: "read_only", task: "Do random task" },
              ],
            },
            reason: "Try unregistered ad-hoc role",
          }),
        );
      }
      if (coordStep === 2) {
        // Hand off to registered persistent agent `sql-analyst` -> succeeds!
        return openAiJson(
          init,
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [{ role: "sql-analyst", task: "Inspect schema and record craft notes" }],
            },
            reason: "Hand off to registered persistent SQL Analyst",
          }),
        );
      }
      return openAiJson(
        init,
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "Handled strict roster handoffs",
          summary: "Done.",
          nextCheckSeconds: 60,
        }),
      );
    };

    const run1 = await executeCrewRun({
      runId: "run_strict_1",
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
      fleetTopology: topology,
      routedAgent: topology.agents[0],
      maxSteps: 5,
    });

    // 1. Unregistered ad-hoc role was rejected & recorded as `fleet.role_request` for Meta-Loop
    const rejectedToolCall = run1.session.events.find(
      (e) =>
        e.kind === "tool_call" &&
        e.tool === "fleet.delegate" &&
        typeof e.result === "object" &&
        e.result !== null &&
        (e.result as Record<string, unknown>).error === "unregistered_fleet_agent",
    );
    expect(rejectedToolCall).toBeDefined();
    expect(
      run1.session.events.some(
        (e) => e.kind === "inbound_trigger" && e.topic === "fleet.role_request",
      ),
    ).toBe(true);

    // 2. Registered persistent specialist persisted craft memory to `memory/agents/sql-analyst.md`
    const sqlAgent = topology.agents[1];
    if (!sqlAgent) {
      throw new Error("missing sqlAgent");
    }
    expect(readAgentCraftMemory(crewDir, sqlAgent)).toContain("CRAFT_LESSON_PERSISTED");
    expect(readFileSync(join(crewDir, "memory/agents/sql-analyst.md"), "utf8")).toContain(
      "statement_timeout=5s",
    );

    // 3. Second separate session wakes the SAME persistent specialist and automatically injects its craft memory!
    coordStep = 1;
    await executeCrewRun({
      runId: "run_strict_2",
      crew,
      assignee: { name: "Ada", role: "Admin" },
      dataDir: dir,
      nowMs: () => 1_760_000_060_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      fleetTopology: topology,
      routedAgent: topology.agents[0],
      maxSteps: 4,
    });
    expect(secondRunSpecialistUserPrompt).toContain("CRAFT_LESSON_PERSISTED");
  });
});
