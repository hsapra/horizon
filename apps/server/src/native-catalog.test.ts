import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStarterFleetTopology, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { expect, it, vi } from "vitest";
import { createCodeModeBridge } from "./code-mode-bridge.js";
import { executeCrewRun } from "./crew-runner.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { createSandboxManager } from "./sandbox-manager.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { createEncryptedHostVault } from "./vault.js";

it("advertises only each owner's native actions and dispatches the worker's request exactly once", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "horizon-native-catalog-"));
  try {
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) throw new Error("Missing crew fixture");
    const secretVault = createEncryptedHostVault(dataDir);
    secretVault.setNamed("github", "fake-github");
    secretVault.setNamed("llm:openai", "fake-model");
    const fleetTopology = buildStarterFleetTopology({
      strictRoster: true,
      starterAgents: [
        {
          name: "Coordinator",
          role: "Assign work",
          mode: "coordinator",
          allowedTools: ["fleet.delegate"],
        },
        {
          name: "Scout",
          role: "Inspect files",
          mode: "read_only",
          allowedTools: [
            "workspace.listFiles",
            "workspace.writeFile",
            "github.listPullRequests",
            "github.commentIssue",
            "sandbox.status",
          ],
        },
      ],
    });
    const catalogs: string[][] = [];
    const list = { type: "tool_call", tool: "workspace.listFiles", args: {} };
    const result = await executeCrewRun({
      runId: "scoped-tools",
      trigger: {
        triggerKind: "event",
        actor: "fixture",
        topic: "case.ready",
        payload: { caseId: 17, headers: { authorization: "private-probe" } },
      },
      crew,
      dataDir,
      secretVault,
      fleetTopology,
      routedAgent: fleetTopology.agents[0],
      assignee: { name: "Ari", role: "Admin" },
      store: createRuntimeStore(),
      wiki: createOrgWiki(join(dataDir, "wiki")),
      mcpServers: [],
      pendingWrites: new Map(),
      allowLiveCli: false,
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      nowMs: Date.now,
      fetchImpl: async (_url, init) => {
        expect(String(init?.body)).not.toContain("private-probe");
        const body = JSON.parse(String(init?.body)) as { tools: { function: { name: string } }[] };
        catalogs.push(body.tools.map((t) => t.function.name));
        switch (catalogs.length) {
          case 1:
            return scriptedOpenAiReply(
              init,
              JSON.stringify({
                type: "tool_call",
                tool: "fleet.delegate",
                args: { specialists: [{ role: "scout", task: "Inventory files" }] },
              }),
            );
          case 2: // Tool-shaped text must not execute. Recover with a real native request.
            return Response.json({ choices: [{ message: { content: JSON.stringify(list) } }] });
          case 3:
            return scriptedOpenAiReply(init, JSON.stringify(list));
          case 4:
            return scriptedOpenAiReply(
              init,
              JSON.stringify({ type: "final", summary: "Read the workspace." }),
            );
          default:
            return scriptedOpenAiReply(
              init,
              JSON.stringify({
                type: "final",
                status: "progressed",
                summary: "Inventory complete.",
              }),
            );
        }
      },
    });
    expect(result.session.events[0]).toMatchObject({
      kind: "inbound_trigger",
      payload: { caseId: 17 },
    });
    expect(JSON.stringify(result.session.events)).not.toContain("private-probe");
    expect(catalogs[0]).toContain("fleet__delegate");
    expect(catalogs[0]).not.toContain("github__listPullRequests");
    expect(catalogs[1]).toEqual(
      expect.arrayContaining(["workspace__listFiles", "github__listPullRequests", "finish"]),
    );
    for (const unavailable of [
      "workspace__writeFile",
      "github__commentIssue",
      "sandbox__status",
      "fleet__delegate",
      "wiki__list",
    ]) {
      expect(catalogs[1]).not.toContain(unavailable);
    }
    expect(catalogs).toHaveLength(5);
    expect(result.session.events.filter((e) => e.kind === "tool_call").map((e) => e.tool)).toEqual([
      "workspace.listFiles",
      "fleet.delegate",
    ]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

it.each(["primary", "delegated"])(
  "keeps the %s observer read-only even with an empty allowlist",
  async (route) => {
    const dataDir = mkdtempSync(join(tmpdir(), "horizon-observer-"));
    const state = createInitialWorkbenchState();
    const crew = state.crews[0];
    if (!crew) throw new Error("Missing crew fixture");
    const secretVault = createEncryptedHostVault(dataDir);
    secretVault.setNamed("github", "fake-github");
    secretVault.setNamed("llm:openai", "fake-model");
    const sandboxManager = createSandboxManager({
      dataDir,
      secretVault,
      getPools: () => state.sandboxPools,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      skipContainerProbes: true,
    });
    const fs = vi.spyOn(sandboxManager, "fs").mockResolvedValue({ content: "observed" });
    try {
      const fleetTopology = buildStarterFleetTopology({
        strictRoster: true,
        starterAgents: [
          { name: "Coordinator", mode: "coordinator", role: "Assign work" },
          { name: "Observer", mode: "read_only", role: "Inspect files" },
        ],
      });
      const delegated = route === "delegated";
      const finish = { type: "final", status: "progressed", summary: "Inspected files." };
      const steps = [
        ...(delegated
          ? [
              {
                type: "tool_call",
                tool: "fleet.delegate",
                args: { specialists: [{ role: "observer", mode: "coder", task: "Inspect files" }] },
              },
            ]
          : []),
        {
          type: "tool_call",
          tool: "sandbox.fs",
          args: { op: "write", path: "software/new.py", content: "unexpected" },
        },
        { type: "tool_call", tool: "sandbox.fs", args: { op: "read", path: "README.md" } },
        ...(delegated
          ? [{ type: "final", summary: "Inspected files." }, finish]
          : [{ ...finish, planUpdate: "unexpected", memoryUpdate: "unexpected" }]),
      ];
      const catalogs: string[][] = [];
      const result = await executeCrewRun({
        runId: "observer",
        crew,
        dataDir,
        secretVault,
        sandboxManager,
        fleetTopology,
        routedAgent: fleetTopology.agents[delegated ? 0 : 1],
        assignee: { name: "Ari", role: "Admin" },
        store: createRuntimeStore(),
        wiki: createOrgWiki(join(dataDir, "wiki")),
        mcpServers: [],
        pendingWrites: new Map(),
        allowLiveCli: false,
        nowMs: Date.now,
        orgModel: { provider: "openai", mode: "api_key", monthlyCapUsd: 5 },
        fetchImpl: async (_url, init) => {
          const request = JSON.parse(String(init?.body)) as {
            tools: { function: { name: string } }[];
          };
          catalogs.push(request.tools.map((t) => t.function.name));
          return scriptedOpenAiReply(init, JSON.stringify(steps.shift() ?? finish));
        },
      });
      const names = catalogs[delegated ? 1 : 0];
      expect(names).toEqual(
        expect.arrayContaining([
          "work__upsert",
          "agent__updateMemory",
          "github__listPullRequests",
          "sandbox__fs",
        ]),
      );
      for (const tool of [
        "sandbox__exec",
        "sandbox__runCode",
        "workspace__writeFile",
        "fleet__delegate",
        "github__commentIssue",
        "program__register",
        "work__recordDelivery",
      ]) {
        expect(names).not.toContain(tool);
      }
      expect(fs).toHaveBeenCalledExactlyOnceWith(crew, expect.objectContaining({ op: "read" }));
      expect(
        result.session.events.filter((e) => e.kind === "tool_call" && e.tool === "sandbox.fs"),
      ).toMatchObject([
        { result: { error: expect.any(String) } },
        { result: { content: "observed" } },
      ]);
      const root = sandboxManager.workspaceDirFor(crew.id);
      expect(existsSync(join(root, "PLAN.md"))).toBe(false);
      expect(existsSync(join(root, "MEMORY.md"))).toBe(false);
    } finally {
      await sandboxManager.disposeAll();
      rmSync(dataDir, { recursive: true, force: true });
    }
  },
);

it("intersects caller and program permissions when issuing a code-mode session", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "horizon-program-scope-"));
  const state = createInitialWorkbenchState();
  const crew = state.crews[0];
  if (!crew?.fleet) throw new Error("Missing crew fixture");
  const secretVault = createEncryptedHostVault(dataDir);
  secretVault.setNamed("github", "fake-github");
  const bridge = createCodeModeBridge({
    secretVault,
    getState: () => state,
    getMcpServers: () => [],
    getOrgModel: () => DEFAULT_ORG_MODEL,
    allowLiveCli: false,
    fetchImpl: async () => {
      throw new Error("Unexpected connector request");
    },
  });
  try {
    const path = "software/audit.py";
    const program = {
      id: "audit",
      path,
      runsLast7d: 0,
      pinnedAllowedTools: ["github.getIssue", "github.listRepos"],
    };
    const session = await bridge.prepareRun(
      { ...crew, fleet: { ...crew.fleet, scripts: [program] } },
      {
        relPath: path,
        timeoutSec: 10,
        pinnedAllowedTools: ["github.getIssue", "github.listPullRequests"],
      },
    );
    expect(session.allowedTools).toEqual(["github.getIssue"]);
    session.revoke();
  } finally {
    await bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
