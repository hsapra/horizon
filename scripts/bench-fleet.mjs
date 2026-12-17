// Run against this build or supply the path to another built checkout for comparison.
// Only the model is scripted. The daemon, routing, durable store and file tools are real.
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { scriptedOpenAiReply } from "../apps/server/dist/scripted-openai.js";

const root = resolve(process.argv[2] ?? ".");
const load = (name) => import(pathToFileURL(join(root, `${name}.js`)));
const server = (name) => load(`apps/server/dist/${name}`);
const { createCrewDaemon } = await server("daemon");
const { createEncryptedHostVault } = await server("vault");
const { DEFAULT_ORG_MODEL } = await server("llm-adapter");
const { crewSlug } = await server("daemon-helpers");
const { upsertBacklogItem, readBacklog } = await server("crew-backlog");
const { createGlobalEventBus } = await load("packages/bus/dist/index");
const { createRuntimeStore } = await load("packages/runtime/dist/index");
const { createOrgWiki } = await load("packages/wiki/dist/index");
const { createInitialWorkbenchState, buildStarterFleetTopology } = await load(
  "packages/core/dist/index",
);

const dataDir = mkdtempSync(join(tmpdir(), "fleet-benchmark-"));
try {
  const base = createInitialWorkbenchState();
  const topology = buildStarterFleetTopology({
    strictRoster: true,
    starterAgents: [
      { name: "Observer", role: "Find work", mode: "read_only" },
      { name: "Generalist", role: "Deliver new work", mode: "coder" },
      { name: "Account Owner", role: "Reconcile statements", mode: "coder" },
    ],
  });
  const crew = {
    ...base.crews[0],
    id: "crew/bench",
    name: "Reconciliation",
    status: "active",
    autonomy: "autonomous",
    dailyBudgetUsd: 100,
    spentTodayUsd: 0,
    responsibilities: [],
    devEnvironment: undefined,
    nudges: ["Reconcile the statement once the entries arrive."],
    guardrails: [],
    goal: { ...base.crews[0].goal, headline: "Reconcile the statement", progress: 0 },
    fleet: { triggers: [], scripts: [], agents: [], actions: [], topology },
  };
  let state = { ...base, crews: [crew], inbox: [], metaProposals: [], proceduralMemory: [] };
  const dir = join(dataDir, "crews", crewSlug(crew.id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "fleet.json"), JSON.stringify(topology));
  let clock = Date.UTC(2026, 0, 5, 12);
  const work = { id: "wi_statement", title: "Reconcile entries", ownerRole: "account-owner" };
  const seeded = upsertBacklogItem(dir, { ...work, status: "ready" }, clock);
  assert.ok(seeded.ok, JSON.stringify(seeded));
  const secretVault = createEncryptedHostVault(dataDir);
  secretVault.setNamed("llm:openai", "fixture");
  let pauses = 0;
  let requests = 0;
  let firstPromptChars = 0;
  let available = false;
  const tool = (tool, args) => ({ type: "tool_call", tool, args, reason: work.title });
  const finish = (status, summary) => ({
    type: "final",
    status,
    summary,
    action: summary,
    nextCheckSeconds: 120,
  });
  const fetchImpl = async (url, init) => {
    assert.match(String(url), /api\.openai\.com/);
    const { messages } = JSON.parse(init.body);
    requests++;
    firstPromptChars ||= messages.reduce((n, m) => n + m.content.length, 0);
    const last = messages.at(-1).content;
    let step;
    if (!available) {
      step = last.includes("Tool result (work.upsert)")
        ? finish("blocked", "Waiting for statement entries")
        : tool("work.upsert", {
            ...work,
            status: "blocked",
            blocker: "Missing entries",
            waitingDependency: "statement.ready",
          });
    } else if (last.includes("Tool result (workspace.writeFile)")) {
      step = finish("progressed", "Saved the reconciled balance");
    } else if (last.includes("Tool result (workspace.readFile)")) {
      const result = JSON.parse(last.slice(last.indexOf("{"), last.indexOf("}") + 1));
      const cents = JSON.parse(result.content).reduce((sum, n) => sum + n, 0);
      step = tool("workspace.writeFile", { path: "reports/balance.txt", content: String(cents) });
    } else {
      step = tool("workspace.readFile", { path: "entries.json" });
    }
    return scriptedOpenAiReply(init, JSON.stringify(step), {
      prompt_tokens: 100,
      completion_tokens: 50,
    });
  };
  const start = () =>
    createCrewDaemon({
      dataDir,
      secretVault,
      fetchImpl,
      bus: createGlobalEventBus(),
      pendingWrites: new Map(),
      store: createRuntimeStore(join(dataDir, "runtime.json")),
      wiki: createOrgWiki(join(dataDir, "wiki")),
      sandboxManager: {
        pauseIdle: async () => {
          pauses++;
        },
      },
      getMcpServers: () => [],
      allowLiveCli: false,
      nowMs: () => clock,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      metaLoopEveryNSessions: 99,
      getOrgModel: () => ({
        ...DEFAULT_ORG_MODEL,
        provider: "openai",
        mode: "api_key",
        model: "gpt-4.1",
      }),
    });
  const first = await start().tickCrew(crew.id);
  const parked = readBacklog(dir).find((i) => i.id === work.id)?.status;
  const before = requests;
  const daemon = start(); // Reload from disk, with the same unconsumed-looking standing instruction.
  for (let i = 0; i < 5; i++) {
    clock += 120001;
    await daemon.tickCrew(crew.id);
  }
  const idleRequests = requests - before;
  available = true;
  writeFileSync(join(dir, "entries.json"), "[1050,-300,42]");
  clock += 120001;
  const resumed = await daemon.tickCrew(crew.id, {
    triggerKind: "event",
    topic: "statement.ready",
    entityKey: work.id,
    actor: "fixture",
    payload: {},
  });
  const report = join(dir, "reports/balance.txt");
  const correctBalance = existsSync(report) && readFileSync(report, "utf8").trim() === "792";
  const owners = [first?.activeAgentId, resumed?.activeAgentId];
  process.stdout.write(
    `${JSON.stringify({
      parked,
      idleRequests,
      requests,
      pauses,
      owners,
      correctBalance,
      firstPromptChars,
    })}\n`,
  );
  if (!process.argv[2]) {
    assert.equal(parked, "blocked");
    assert.equal(idleRequests, 0);
    assert.equal(pauses, 0);
    assert.deepEqual(owners, [work.ownerRole, work.ownerRole]);
    assert.ok(correctBalance);
  }
} finally {
  rmSync(dataDir, { force: true, recursive: true });
}
