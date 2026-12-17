import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildStarterFleetTopology, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
import { createEncryptedHostVault } from "./vault.js";

it("advertises only each owner's native actions and dispatches the worker's request exactly once", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "horizon-native-catalog-"));
  try {
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) throw new Error("Missing crew fixture");
    const secretVault = createEncryptedHostVault(dataDir);
    secretVault.setNamed(`personal:${crew.ownerId}:github`, "fake-github");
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
