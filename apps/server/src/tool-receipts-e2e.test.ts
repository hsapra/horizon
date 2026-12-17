import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Crew, type TraceEvent, createInitialWorkbenchState } from "@horizon/core";
import type { ConnectedMcpServer } from "@horizon/proxy";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { type CrewRunInput, type CrewRunOutput, executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import {
  type DelegatedWorkerResult,
  type DelegatedWorkerSpec,
  runDelegatedWorker,
} from "./fleet-worker.js";
import { DEFAULT_ORG_MODEL, boundJsonValue } from "./llm-adapter.js";
import { buildLiveConnectorTools, invokeLiveTool } from "./runner-connectors.js";
import {
  type BuiltInToolContext,
  createDeliveryTelemetry,
  executeBuiltInTool,
} from "./runner-tools.js";
import type { SandboxExecInput, SandboxExecOutput, SandboxManager } from "./sandbox-manager.js";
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

interface ChatMessage {
  readonly role: string;
  readonly content: string;
}

interface RecordedLlmRequest {
  readonly model?: string;
  readonly messages: readonly ChatMessage[];
  readonly response_format?: { readonly type?: string };
}

interface ScriptedTurnContext {
  readonly turn: number;
  readonly messages: readonly ChatMessage[];
  readonly lastUser: string;
}

type ScriptedTurnReply =
  | Record<string, unknown>
  | {
      readonly payload: Record<string, unknown>;
      readonly usage?: { readonly prompt_tokens: number; readonly completion_tokens: number };
    };

type TurnScript = (ctx: ScriptedTurnContext) => ScriptedTurnReply;

interface FakeSandboxCounters {
  status: number;
  exec: number;
  repoSync: number;
  fs: number;
  worktree: number;
  browser: number;
  devEnv: number;
  runCode: number;
}

interface FakeConnectorCounters {
  githubGetPrStatus: number;
  githubGetFile: number;
  githubCommentIssue: number;
  slackListChannels: number;
  slackReadChannel: number;
  slackPostMessage: number;
  mcpCalls: number;
}

interface HarnessOptions {
  readonly crewOverrides?: Partial<Crew>;
  readonly mcpServers?: readonly ConnectedMcpServer[];
  readonly execHandler?: (
    input: SandboxExecInput,
  ) => Promise<SandboxExecOutput> | SandboxExecOutput;
  readonly slackReadChannelResponse?: () => Response;
  readonly githubGetFileResponse?: (path: string) => Response;
  readonly guardrailDecision?: {
    readonly decision: "allow" | "require_approval";
    readonly trippedGuardrail?: string;
    readonly reason: string;
  };
  readonly leadScript?: TurnScript;
  readonly workerScript?: TurnScript;
}

function openAiResponse(
  content: string,
  usage: { readonly prompt_tokens: number; readonly completion_tokens: number } = {
    prompt_tokens: 240,
    completion_tokens: 90,
  },
): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function normalizeReply(reply: ScriptedTurnReply): {
  readonly content: string;
  readonly usage?: { readonly prompt_tokens: number; readonly completion_tokens: number };
} {
  if ("payload" in reply && typeof reply.payload === "object" && reply.payload !== null) {
    const typed = reply as {
      readonly payload: Record<string, unknown>;
      readonly usage?: { readonly prompt_tokens: number; readonly completion_tokens: number };
    };
    return {
      content: JSON.stringify(typed.payload),
      ...(typed.usage ? { usage: typed.usage } : {}),
    };
  }
  return { content: JSON.stringify(reply) };
}

function extractReceiptSeq(messages: readonly ChatMessage[], toolName: string): number | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "user" || !msg.content.includes(toolName)) {
      continue;
    }
    const match = /receipt\s*(?:seq)?\s*[:=#]?\s*(\d+)/i.exec(msg.content);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return undefined;
}

function makeCrew(overrides: Partial<Crew> = {}): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Missing base fixture crew");
  }
  const { devEnvironment: _ignored, ...rest } = base;
  return {
    ...rest,
    id: "crew/harness-lab",
    name: "Harness Lab Crew",
    status: "active",
    autonomy: "autonomous",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    spentDate: "2026-12-17",
    goal: {
      headline: "Audit repository health and ship verified improvements",
      kpiLabel: "Completed deliverables",
      currentLabel: "0",
      targetLabel: "5",
      progress: 0,
      progressSummary: "Starting cycle",
    },
    nudges: [],
    guardrails: [],
    access: {
      ...base.access,
      surfaces: ["Slack"],
      serviceConnectors: [],
      personalConnectors: [],
      sharedTeams: [],
    },
    ...overrides,
  };
}

function createFakeSandboxManager(
  workspaceDir: string,
  execHandler?: (input: SandboxExecInput) => Promise<SandboxExecOutput> | SandboxExecOutput,
): { readonly manager: SandboxManager; readonly calls: FakeSandboxCounters } {
  const calls: FakeSandboxCounters = {
    status: 0,
    exec: 0,
    repoSync: 0,
    fs: 0,
    worktree: 0,
    browser: 0,
    devEnv: 0,
    runCode: 0,
  };
  const manager: SandboxManager = {
    workspaceDirFor: () => workspaceDir,
    async status() {
      calls.status += 1;
      return {
        ready: true,
        isolation: "scoped-host",
        workspaceDir,
        repos: ["app"],
        runtimes: { node: "22.0.0", git: "2.45.0" },
      };
    },
    async exec(_crew, input) {
      calls.exec += 1;
      if (execHandler) {
        return execHandler(input);
      }
      return {
        exitCode: 0,
        stdout: "ok\n",
        stderr: "",
        timedOut: false,
        durationMs: 12,
        isolation: "scoped-host",
      };
    },
    async repoSync() {
      calls.repoSync += 1;
      return { synced: true, dir: "repos/app", branch: "main" };
    },
    async fs() {
      calls.fs += 1;
      return { ok: true, entries: ["README.md"] };
    },
    async worktree() {
      calls.worktree += 1;
      return { ok: true, worktrees: [] };
    },
    async browser() {
      calls.browser += 1;
      return {
        ok: true,
        url: "about:blank",
        title: "Blank",
        consoleErrors: [],
        pageErrors: [],
        failedRequests: [],
        stepResults: [],
        durationMs: 5,
      };
    },
    async devEnv() {
      calls.devEnv += 1;
      return { ok: true, status: "idle" };
    },
    async runCode() {
      calls.runCode += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    },
    async pauseIdle() {},
    async disposeAll() {},
  };
  return { manager, calls };
}

function createToolReceiptsHarness(options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "horizon-tool-receipts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  const crew = makeCrew(options.crewOverrides);
  const crewDir = join(dir, "crews", crewSlug(crew.id));
  const vault = createEncryptedHostVault(dir);
  vault.setNamed("llm:openai", "sk-test-receipts");
  vault.setNamed("github", "ghp_test_receipts");
  vault.setNamed("slack", "xoxb-test-receipts");

  const store = createRuntimeStore(join(dir, "runtime.json"));
  const wiki = createOrgWiki(join(dir, "wiki"));
  const pendingWrites = new Map<string, never>();
  const mcpServers = options.mcpServers ?? [];
  const sandbox = createFakeSandboxManager(crewDir, options.execHandler);

  const connectorCalls: FakeConnectorCounters = {
    githubGetPrStatus: 0,
    githubGetFile: 0,
    githubCommentIssue: 0,
    slackListChannels: 0,
    slackReadChannel: 0,
    slackPostMessage: 0,
    mcpCalls: 0,
  };

  const leadRequests: RecordedLlmRequest[] = [];
  const workerRequests: RecordedLlmRequest[] = [];
  const orgModel = {
    ...DEFAULT_ORG_MODEL,
    provider: "openai" as const,
    mode: "api_key" as const,
    model: "gpt-4.1",
    monthlyCapUsd: 200,
  };

  const fetchImpl: typeof fetch = async (url, init) => {
    const target = String(url);

    if (target.includes("api.github.com")) {
      if (target.includes("/comments") && init?.method === "POST") {
        connectorCalls.githubCommentIssue += 1;
        return Response.json({
          id: 901,
          html_url: "https://github.com/acme/app/issues/42#issuecomment-901",
        });
      }
      if (target.includes("/pulls/") && target.includes("/reviews")) {
        return Response.json([]);
      }
      if (target.includes("/check-runs")) {
        return Response.json({
          check_runs: [{ name: "ci", status: "completed", conclusion: "success" }],
        });
      }
      if (target.includes("/pulls/")) {
        connectorCalls.githubGetPrStatus += 1;
        return Response.json({
          number: 42,
          title: "Improve repository checks",
          state: "open",
          draft: false,
          merged: false,
          mergeable: true,
          mergeable_state: "clean",
          html_url: "https://github.com/acme/app/pull/42",
          head: { ref: "feat/checks", sha: "abc1234" },
          base: { ref: "main" },
        });
      }
      if (target.includes("/contents/")) {
        connectorCalls.githubGetFile += 1;
        const path = target.split("/contents/")[1]?.split("?")[0] ?? "README.md";
        if (options.githubGetFileResponse) {
          return options.githubGetFileResponse(path);
        }
        return Response.json({
          path,
          sha: "sha_readme_1",
          encoding: "base64",
          content: Buffer.from("# Acme App\nVerified documentation.\n").toString("base64"),
          html_url: `https://github.com/acme/app/blob/main/${path}`,
        });
      }
      return Response.json({ message: "Not found" }, { status: 404 });
    }

    if (target.includes("slack.com/api")) {
      if (target.includes("/conversations.list")) {
        connectorCalls.slackListChannels += 1;
        return Response.json({
          ok: true,
          channels: [{ id: "C_OPS", name: "ops", is_private: false }],
        });
      }
      if (target.includes("/conversations.history")) {
        connectorCalls.slackReadChannel += 1;
        if (options.slackReadChannelResponse) {
          return options.slackReadChannelResponse();
        }
        return Response.json({
          ok: true,
          messages: [{ ts: "1700000000.000100", user: "U_OPS", text: "Deploy checks green." }],
        });
      }
      if (target.includes("/chat.postMessage")) {
        connectorCalls.slackPostMessage += 1;
        return Response.json({ ok: true, ts: "1700000001.000100", channel: "C_OPS" });
      }
      return Response.json({ ok: false, error: "unknown_method" });
    }

    if (target.includes("mcp.tracker.test")) {
      connectorCalls.mcpCalls += 1;
      return Response.json({ jsonrpc: "2.0", id: 1, result: { updated: true } });
    }

    const parsed = JSON.parse(String(init?.body ?? "{}")) as RecordedLlmRequest;
    const messages = parsed.messages ?? [];
    const sys = messages[0]?.content ?? "";
    const lastUser = [...messages].reverse().find((m) => m.role === "user")?.content ?? "";

    if (sys.includes("Action Firewall evaluator")) {
      const gate = options.guardrailDecision ?? {
        decision: "allow",
        reason: "Action complies with guardrails.",
      };
      return openAiResponse(JSON.stringify(gate));
    }

    if (sys.includes("crystal-clear Inbox messages")) {
      return openAiResponse(
        JSON.stringify({
          title: "Crew follow-up needed",
          summary: "The crew paused for human input.",
          proposedAction: "Reply in Inbox.",
        }),
      );
    }

    if (sys.includes("a specialized worker in a Horizon crew fleet")) {
      const turn = workerRequests.length + 1;
      workerRequests.push(parsed);
      if (!options.workerScript) {
        throw new Error(`Unexpected worker LLM turn ${turn}`);
      }
      const normalized = normalizeReply(options.workerScript({ turn, messages, lastUser }));
      return openAiResponse(normalized.content, normalized.usage);
    }

    const turn = leadRequests.length + 1;
    leadRequests.push(parsed);
    if (!options.leadScript) {
      throw new Error(`Unexpected lead LLM turn ${turn}`);
    }
    const normalized = normalizeReply(options.leadScript({ turn, messages, lastUser }));
    return openAiResponse(normalized.content, normalized.usage);
  };

  async function runLead(overrides: Partial<CrewRunInput> = {}): Promise<CrewRunOutput> {
    return executeCrewRun({
      runId: "run_tool_receipts_test",
      crew,
      assignee: { name: "Alex", role: "Engineering Lead" },
      dataDir: dir,
      nowMs: () => 1_765_000_000_000,
      store,
      wiki,
      secretVault: vault,
      sandboxManager: sandbox.manager,
      mcpServers,
      orgModel,
      fetchImpl,
      allowLiveCli: false,
      pendingWrites,
      maxSteps: 8,
      ...overrides,
    });
  }

  async function runWorker(
    spec: DelegatedWorkerSpec,
    overrides: Partial<BuiltInToolContext> = {},
  ): Promise<{ readonly result: DelegatedWorkerResult; readonly events: readonly TraceEvent[] }> {
    const events: TraceEvent[] = [];
    let seq = 0;
    const liveTools = buildLiveConnectorTools({
      secretVault: vault,
      mcpServers,
      fetchImpl,
      allowAskInbox: true,
      teamIds: crew.access.sharedTeams,
    });
    const readOnlyEntries = new Map(
      [...liveTools.entries()].filter(([, entry]) => entry.def.effect === "read"),
    );
    const ctx: BuiltInToolContext = {
      runId: "run_worker_receipts_test",
      crew,
      slug: crewSlug(crew.id),
      crewDir,
      dataDir: dir,
      goalHeadline: crew.goal?.headline ?? crew.summary,
      isReplay: false,
      currentPlan: "",
      currentMemory: "",
      harnessFiles: [],
      specialistSpecs: [],
      fleetModels: { lead: "gpt-4.1", specialist: "gpt-4o", fast: "gpt-4o-mini" },
      wiki,
      wikiCaller: { teamIds: [] },
      sandboxManager: sandbox.manager,
      readOnlyConnectors: {
        toolLines: [...readOnlyEntries.values()].map(
          ({ def }) => `- ${def.name} (read) - ${def.description ?? ""}`,
        ),
        has: (tool) => readOnlyEntries.has(tool),
        invoke: async (tool, args) => {
          const entry = readOnlyEntries.get(tool);
          if (!entry) {
            return { error: "tool_unavailable", tool };
          }
          const invoked = await invokeLiveTool({
            def: entry.def,
            runId: "run_worker_receipts_test",
            crew,
            crewId: crew.id,
            args,
            secretVault: vault,
            nowSec: 1_765_000_000,
            teamIds: crew.access.sharedTeams,
          });
          return invoked.ok ? boundJsonValue(invoked.result, 30, 3_500) : { error: invoked.error };
        },
      },
      orgModel,
      apiKey: "sk-test-receipts",
      fetchImpl,
      allowLiveCli: false,
      nowMs: () => 1_765_000_000_000,
      nextSeq: () => {
        seq += 1;
        return seq;
      },
      addCostUsd: () => {},
      deliveryTelemetry: createDeliveryTelemetry(),
      recordEvent: (evt) => {
        events.push(evt);
      },
      recordArtifact: () => {},
      recordSpecialist: () => {},
      ...overrides,
    };
    const result = await runDelegatedWorker(ctx, spec, 1, executeBuiltInTool);
    return { result, events };
  }

  return {
    dir,
    crew,
    crewDir,
    store,
    wiki,
    sandbox,
    connectors: { calls: connectorCalls },
    leadRequests,
    workerRequests,
    runLead,
    runWorker,
    readMemory: () => {
      const file = join(crewDir, "MEMORY.md");
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    },
    readPlan: () => {
      const file = join(crewDir, "PLAN.md");
      return existsSync(file) ? readFileSync(file, "utf8") : null;
    },
  };
}

function toolCallEvents(out: CrewRunOutput): readonly Extract<TraceEvent, { kind: "tool_call" }>[] {
  return out.session.events.filter(
    (e): e is Extract<TraceEvent, { kind: "tool_call" }> => e.kind === "tool_call",
  );
}

function decisionEvents(out: CrewRunOutput): readonly Extract<TraceEvent, { kind: "decision" }>[] {
  return out.session.events.filter(
    (e): e is Extract<TraceEvent, { kind: "decision" }> => e.kind === "decision",
  );
}

describe("Tool receipts and blocker claim validation E2E", () => {
  it("session 121: zero calls plus claimed unavailable triggers one correction turn and suppresses Inbox, memory, plan, and KPI writes", async () => {
    const unsupportedFinal = {
      type: "final",
      status: "needs_human_input",
      action: "Request missing tool access",
      summary:
        "Cannot proceed because sandbox.exec, github.getFile, and slack.readChannel are unavailable.",
      inboxQuestion:
        "Please restore access to sandbox.exec, github.getFile, and slack.readChannel.",
      memoryUpdate: "Blocked: sandbox.exec, github.getFile, and slack.readChannel are unavailable.",
      planUpdate: "# Plan\n- [ ] Wait for tool access restoration",
      kpiReadings: [{ label: "Completed deliverables", value: 0, evidence: "Tools unavailable" }],
      toolBlockers: [
        { tool: "sandbox.exec" },
        { tool: "github.getFile" },
        { tool: "slack.readChannel" },
      ],
      nextCheckSeconds: 300,
    };

    const harness = createToolReceiptsHarness({
      leadScript: () => unsupportedFinal,
    });

    const out = await harness.runLead({ runId: "run_session_121" });

    expect(toolCallEvents(out)).toHaveLength(0);
    expect(harness.leadRequests).toHaveLength(2);
    expect(out.session.events.filter((e) => e.kind === "llm_turn")).toHaveLength(2);
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.status).not.toBe("progressed");
    expect(out.createdInboxItems).toHaveLength(0);
    expect(harness.readMemory()).toBeNull();
    expect(harness.readPlan()).toBeNull();
    expect(out.session.outcome?.kpiReadings).toBeUndefined();
    expect(JSON.stringify(decisionEvents(out))).toContain("never_dispatched");
  });

  it("session 122: preserves real sandbox blocker, rejects later unsupported claims for repoSync/getFile/exec, and does not repeat writes", async () => {
    let observedExecReceipt: number | undefined;
    const harness = createToolReceiptsHarness({
      execHandler: () => ({
        exitCode: 128,
        stdout: "",
        stderr: "fatal: bad revision 'origin/main..HEAD': shallow checkout missing base commit",
        timedOut: false,
        durationMs: 15,
        isolation: "scoped-host",
      }),
      leadScript: ({ turn, messages }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "sandbox.status",
            args: {},
            reason: "Inspect sandbox environment",
          };
        }
        if (turn === 2) {
          return {
            type: "tool_call",
            tool: "sandbox.exec",
            args: { command: "git diff origin/main..HEAD", cwd: "repos/app" },
            reason: "Compare branch against base commit",
          };
        }
        if (turn === 3) {
          observedExecReceipt = extractReceiptSeq(messages, "sandbox.exec");
          return {
            type: "tool_call",
            tool: "github.getPullRequestStatus",
            args: { repo: "acme/app", pullNumber: 42 },
            reason: "Inspect PR #42 merge status",
          };
        }
        if (turn === 4) {
          return {
            type: "tool_call",
            tool: "github.commentIssue",
            args: {
              repo: "acme/app",
              issueNumber: 42,
              body: "Initial audit: shallow checkout lacks base commit.",
            },
            reason: "Post initial audit note on PR #42",
          };
        }
        if (turn === 5) {
          return {
            type: "final",
            status: "blocked",
            action: "Report shallow checkout and connector failures",
            summary:
              "Shallow checkout lacks base commit; sandbox.repoSync, github.getFile, and another sandbox.exec also failed.",
            memoryUpdate: "sandbox.repoSync and github.getFile are broken.",
            toolBlockers: [
              {
                tool: "sandbox.exec",
                ...(observedExecReceipt ? { receiptSeq: observedExecReceipt } : {}),
              },
              { tool: "sandbox.repoSync" },
              { tool: "github.getFile" },
              { tool: "sandbox.exec", receiptSeq: 999 },
            ],
            nextCheckSeconds: 180,
          };
        }
        return {
          type: "final",
          status: "blocked",
          action: "Blocked on shallow checkout missing base commit",
          summary:
            "git diff failed in shallow checkout (exit 128); other tools were not dispatched.",
          toolBlockers: [
            {
              tool: "sandbox.exec",
              ...(observedExecReceipt ? { receiptSeq: observedExecReceipt } : {}),
            },
          ],
          nextCheckSeconds: 180,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_session_122" });

    expect(observedExecReceipt).toBeDefined();
    expect(harness.leadRequests).toHaveLength(6);
    expect(harness.sandbox.calls.status).toBe(1);
    expect(harness.sandbox.calls.exec).toBe(1);
    expect(harness.sandbox.calls.repoSync).toBe(0);
    expect(harness.connectors.calls.githubGetPrStatus).toBe(1);
    expect(harness.connectors.calls.githubGetFile).toBe(0);
    expect(harness.connectors.calls.githubCommentIssue).toBe(1);
    expect(out.status).toBe("blocked");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.summary.toLowerCase()).toContain("shallow checkout");

    const execEvt = toolCallEvents(out).find((e) => e.tool === "sandbox.exec");
    expect(execEvt).toBeDefined();
    expect((execEvt?.result as Record<string, unknown> | undefined)?.exitCode).toBe(128);
  });

  it("session 123: earlier successful sandbox.status cannot validate later claimed failures, preserves blocked status, and sets passed=false", async () => {
    let statusReceipt: number | undefined;
    const harness = createToolReceiptsHarness({
      leadScript: ({ turn, messages }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "sandbox.status",
            args: {},
            reason: "Check sandbox status on scheduled tick",
          };
        }
        if (turn === 2) {
          statusReceipt = extractReceiptSeq(messages, "sandbox.status");
        }
        return {
          type: "final",
          status: "blocked",
          action: "Blocked on tool failures",
          summary:
            "sandbox.status ran, then sandbox.exec, github.getFile, and slack.readChannel failed.",
          memoryUpdate: "Scheduled tick failed due to broken tools.",
          planUpdate: "# Plan\n- [ ] Wait for tool repair",
          kpiReadings: [
            { label: "Completed deliverables", value: 1, evidence: "Claimed during blocked tick" },
          ],
          toolBlockers: [
            {
              tool: "sandbox.status",
              ...(statusReceipt ? { receiptSeq: statusReceipt } : {}),
            },
            { tool: "sandbox.exec" },
            { tool: "github.getFile" },
            { tool: "slack.readChannel" },
          ],
          nextCheckSeconds: 180,
        };
      },
    });

    const out = await harness.runLead({
      runId: "run_session_123",
      pendingInboxItems: [
        {
          category: "known_unknown",
          title: "Earlier open question",
          contextEntity: "Harness Lab",
        },
      ],
    });

    expect(statusReceipt).toBeDefined();
    expect(toolCallEvents(out)).toHaveLength(1);
    expect(harness.leadRequests).toHaveLength(3);
    expect(out.status).toBe("blocked");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(0);
    expect(harness.readMemory()).toBeNull();
    expect(harness.readPlan()).toBeNull();
    expect(out.session.outcome?.kpiReadings).toBeUndefined();
    const decisionJson = JSON.stringify(decisionEvents(out));
    expect(decisionJson).toContain("succeeded");
    expect(decisionJson).toContain("never_dispatched");
  });

  it("real permission denial (worker mode): read_only worker claiming denied sandbox.repoSync is supported with no correction turn", async () => {
    let deniedReceipt: number | undefined;
    const harness = createToolReceiptsHarness({
      workerScript: ({ turn, messages }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "sandbox.repoSync",
            args: { owner: "acme", repo: "app" },
            reason: "Attempt repo sync from read_only worker",
          };
        }
        deniedReceipt = extractReceiptSeq(messages, "sandbox.repoSync");
        return {
          type: "final",
          verdict: "fail",
          summary: "Blocked because sandbox.repoSync is denied in read_only worker mode.",
          findings: ["sandbox.repoSync returned tool_disallowed_for_worker_mode"],
          toolBlockers: [
            {
              tool: "sandbox.repoSync",
              ...(deniedReceipt ? { receiptSeq: deniedReceipt } : {}),
            },
          ],
        };
      },
    });

    const { result, events } = await harness.runWorker({
      role: "Code Analyst",
      mode: "read_only",
      tier: "specialist",
      task: "Check repository files without write access",
      maxSteps: 4,
    });

    expect(deniedReceipt).toBeDefined();
    expect(harness.workerRequests).toHaveLength(2);
    expect(result.toolCalls).toBe(1);
    const denialEvent = events.find(
      (e): e is Extract<TraceEvent, { kind: "tool_call" }> =>
        e.kind === "tool_call" && e.tool === "sandbox.repoSync",
    );
    expect(denialEvent).toBeDefined();
    expect((denialEvent?.result as Record<string, unknown> | undefined)?.error).toBe(
      "tool_disallowed_for_worker_mode",
    );
    expect(JSON.stringify(result)).not.toContain("never_dispatched");
  });

  it("real permission denial (policy-blocked write): Ask Inbox MCP write queued_for_inbox supports waiting status without correction", async () => {
    let blockedWriteReceipt: number | undefined;
    const trackerMcp: ConnectedMcpServer = {
      id: "srv_tracker",
      name: "tracker",
      logoId: "mcp",
      url: "https://mcp.tracker.test",
      status: "connected",
      tools: [
        {
          name: "update_ticket",
          description: "Update a tracker ticket",
          effect: "write",
          permission: "ask_inbox",
        },
      ],
    };

    const harness = createToolReceiptsHarness({
      mcpServers: [trackerMcp],
      leadScript: ({ turn, messages }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "mcp.srv_tracker.update_ticket",
            args: { id: "T-104", status: "ready" },
            reason: "Move ticket T-104 to ready",
          };
        }
        blockedWriteReceipt = extractReceiptSeq(messages, "mcp.srv_tracker.update_ticket");
        return {
          type: "final",
          status: "waiting",
          action: "Waiting for Ask Inbox approval on T-104",
          summary: "mcp.srv_tracker.update_ticket was queued for human approval by policy.",
          toolBlockers: [
            {
              tool: "mcp.srv_tracker.update_ticket",
              ...(blockedWriteReceipt ? { receiptSeq: blockedWriteReceipt } : {}),
            },
          ],
          nextCheckSeconds: 180,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_policy_denied_write" });

    expect(blockedWriteReceipt).toBeDefined();
    expect(harness.connectors.calls.mcpCalls).toBe(0);
    expect(harness.leadRequests).toHaveLength(2);
    expect(out.status).toBe("waiting");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(1);
    expect(out.createdInboxItems[0]?.category).toBe("approval");
  });

  it("actual non-GitHub connector error: Slack channel_not_found is supported and creates its Inbox item without correction", async () => {
    let slackErrorReceipt: number | undefined;
    const harness = createToolReceiptsHarness({
      slackReadChannelResponse: () =>
        Response.json({ ok: false, error: "channel_not_found" }, { status: 200 }),
      leadScript: ({ turn, messages }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "slack.readChannel",
            args: { channel: "C_RESTRICTED" },
            reason: "Read incident updates from #restricted-ops",
          };
        }
        slackErrorReceipt = extractReceiptSeq(messages, "slack.readChannel");
        return {
          type: "final",
          status: "needs_human_input",
          action: "Need access to #restricted-ops",
          summary: "slack.readChannel returned channel_not_found for C_RESTRICTED.",
          inboxQuestion:
            "Please invite the bot to #restricted-ops (C_RESTRICTED) so this crew can read updates.",
          toolBlockers: [
            {
              tool: "slack.readChannel",
              ...(slackErrorReceipt ? { receiptSeq: slackErrorReceipt } : {}),
            },
          ],
          nextCheckSeconds: 300,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_slack_connector_error" });

    expect(slackErrorReceipt).toBeDefined();
    expect(harness.connectors.calls.slackReadChannel).toBe(1);
    expect(harness.leadRequests).toHaveLength(2);
    expect(out.status).toBe("needs_human_input");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(1);
    expect(out.createdInboxItems[0]?.category).toBe("known_unknown");
  });

  it("successful recovery without manual JSON steering: host correction turn leads to real tool_call and progressed run", async () => {
    const harness = createToolReceiptsHarness({
      leadScript: ({ turn }) => {
        if (turn === 1) {
          return {
            type: "final",
            status: "needs_human_input",
            action: "Request GitHub access",
            summary: "github.getFile appears unavailable.",
            inboxQuestion: "Please reconnect GitHub.",
            toolBlockers: [{ tool: "github.getFile" }],
            nextCheckSeconds: 300,
          };
        }
        if (turn === 2) {
          return {
            type: "tool_call",
            tool: "github.getFile",
            args: { repo: "acme/app", path: "README.md" },
            reason: "Read repository README via host proxy",
          };
        }
        return {
          type: "final",
          status: "progressed",
          action: "Inspected repository README",
          summary: "Read acme/app README.md via github.getFile after host correction.",
          kpiReadings: [
            {
              label: "Completed deliverables",
              value: 1,
              evidence: "Read acme/app README.md via github.getFile",
            },
          ],
          nextCheckSeconds: 60,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_recovery_no_steering" });

    expect(harness.leadRequests).toHaveLength(3);
    expect(harness.connectors.calls.githubGetFile).toBe(1);
    expect(toolCallEvents(out)).toHaveLength(1);
    expect(out.status).toBe("progressed");
    expect(out.session.outcome?.passed).toBe(true);
    expect(out.createdInboxItems).toHaveLength(0);
    expect(out.session.outcome?.kpiReadings?.["Completed deliverables"]?.value).toBe(1);
  });

  it("legitimate no-tool decision: needs_human_input without toolBlockers still creates its Inbox item", async () => {
    const harness = createToolReceiptsHarness({
      leadScript: () => ({
        type: "final",
        status: "needs_human_input",
        action: "Confirm rollout window",
        summary: "Need product owner confirmation on Friday afternoon versus Monday morning.",
        inboxQuestion: "Should we target Friday 4pm or Monday 9am for the v2.4 rollout?",
        nextCheckSeconds: 300,
      }),
    });

    const out = await harness.runLead({ runId: "run_legitimate_decision" });

    expect(toolCallEvents(out)).toHaveLength(0);
    expect(harness.leadRequests).toHaveLength(1);
    expect(out.status).toBe("needs_human_input");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(1);
    expect(out.createdInboxItems[0]?.category).toBe("known_unknown");
  });

  it("worker path: delegated worker unsupported claim verdicts are returned to lead and cannot borrow lead tool events", async () => {
    const harness = createToolReceiptsHarness({
      execHandler: () => ({
        exitCode: 1,
        stdout: "",
        stderr: "fatal: not a git repository",
        timedOut: false,
        durationMs: 10,
        isolation: "scoped-host",
      }),
      workerScript: () => ({
        type: "final",
        summary: "Cannot run repository checks because sandbox.exec failed.",
        findings: ["Claimed sandbox.exec failed without calling it"],
        toolBlockers: [{ tool: "sandbox.exec" }],
      }),
      leadScript: ({ turn }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "sandbox.exec",
            args: { command: "git status" },
            reason: "Run initial lead git status check",
          };
        }
        if (turn === 2) {
          return {
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Code Analyst",
                  mode: "read_only",
                  task: "Inspect workspace files and report findings",
                  maxSteps: 4,
                },
              ],
            },
            reason: "Delegate read-only workspace inspection",
          };
        }
        return {
          type: "final",
          status: "blocked",
          action: "Delegated worker returned unsupported blocker verdicts",
          summary: "Code Analyst reported unsupported tool blocker claims.",
          nextCheckSeconds: 180,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_worker_verdicts_to_lead" });

    expect(harness.workerRequests).toHaveLength(2);
    const delegateEvt = toolCallEvents(out).find((e) => e.tool === "fleet.delegate");
    expect(delegateEvt).toBeDefined();
    const serializedDelegate = JSON.stringify(delegateEvt?.result ?? {});
    expect(serializedDelegate).toContain("never_dispatched");
    expect(serializedDelegate).toContain("sandbox.exec");

    const leadTurn3 = harness.leadRequests[2];
    const leadTurn3LastUser =
      [...(leadTurn3?.messages ?? [])].reverse().find((m) => m.role === "user")?.content ?? "";
    expect(leadTurn3LastUser).toContain("never_dispatched");
  });

  it("worker path (direct runDelegatedWorker): unsupported claim triggers one correction turn and surfaces verdict", async () => {
    const harness = createToolReceiptsHarness({
      workerScript: () => ({
        type: "final",
        summary: "Cannot inspect channel because slack.readChannel is unavailable.",
        findings: ["Claimed slack.readChannel unavailable"],
        toolBlockers: [{ tool: "slack.readChannel" }],
      }),
    });

    const { result } = await harness.runWorker({
      role: "Channel Researcher",
      mode: "read_only",
      tier: "specialist",
      task: "Inspect recent channel updates",
      maxSteps: 4,
    });

    expect(harness.workerRequests).toHaveLength(2);
    expect(result.toolCalls).toBe(0);
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("never_dispatched");
    expect(serialized).toContain("slack.readChannel");
  });

  it("checkpoint wrap-up path: wrap-up uses JSON format and validates unsupported toolBlockers against lead events", async () => {
    const harness = createToolReceiptsHarness({
      leadScript: ({ turn }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "sandbox.status",
            args: {},
            reason: "Check sandbox before checkpoint",
          };
        }
        return {
          type: "final",
          status: "blocked",
          action: "Blocked at checkpoint wrap-up",
          summary: "github.getFile failed during checkpoint.",
          inboxQuestion: "Please fix github.getFile.",
          memoryUpdate: "github.getFile broken at checkpoint.",
          planUpdate: "# Plan\n- [ ] Repair github.getFile",
          kpiReadings: [
            { label: "Completed deliverables", value: 2, evidence: "Claimed in wrap-up" },
          ],
          toolBlockers: [{ tool: "github.getFile" }],
          nextCheckSeconds: 180,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_checkpoint_wrapup", maxSteps: 1 });

    expect(harness.leadRequests).toHaveLength(2);
    expect(harness.leadRequests[1]?.response_format?.type).toBe("json_object");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.status).not.toBe("progressed");
    expect(out.createdInboxItems).toHaveLength(0);
    expect(harness.readMemory()).toBeNull();
    expect(harness.readPlan()).toBeNull();
    expect(out.session.outcome?.kpiReadings).toBeUndefined();
    expect(JSON.stringify(decisionEvents(out))).toContain("never_dispatched");
  });

  it("exhausted step budget: no correction turn when maxSteps is gone and honest unresolved result suppresses side effects", async () => {
    const harness = createToolReceiptsHarness({
      leadScript: () => ({
        type: "final",
        status: "needs_human_input",
        action: "Request sandbox access",
        summary: "sandbox.exec unavailable.",
        inboxQuestion: "Please restore sandbox.exec.",
        memoryUpdate: "sandbox.exec broken.",
        planUpdate: "# Plan\n- [ ] Wait for sandbox.exec",
        toolBlockers: [{ tool: "sandbox.exec" }],
        nextCheckSeconds: 300,
      }),
    });

    const out = await harness.runLead({ runId: "run_exhausted_steps", maxSteps: 1 });

    expect(harness.leadRequests).toHaveLength(1);
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.status).not.toBe("progressed");
    expect(out.createdInboxItems).toHaveLength(0);
    expect(harness.readMemory()).toBeNull();
    expect(harness.readPlan()).toBeNull();
    expect(JSON.stringify(decisionEvents(out))).toContain("never_dispatched");
  });

  it("exhausted daily dollar budget: no correction turn when daily spend cap is reached", async () => {
    const harness = createToolReceiptsHarness({
      crewOverrides: {
        dailyBudgetUsd: 0.01,
        spentTodayUsd: 0.005,
      },
      leadScript: () => ({
        payload: {
          type: "final",
          status: "needs_human_input",
          action: "Request sandbox access",
          summary: "sandbox.exec unavailable.",
          inboxQuestion: "Please restore sandbox.exec.",
          memoryUpdate: "sandbox.exec broken.",
          planUpdate: "# Plan\n- [ ] Wait for sandbox.exec",
          toolBlockers: [{ tool: "sandbox.exec" }],
          nextCheckSeconds: 300,
        },
        usage: { prompt_tokens: 2000, completion_tokens: 2000 },
      }),
    });

    const out = await harness.runLead({ runId: "run_exhausted_dollar_budget", maxSteps: 4 });

    expect(harness.leadRequests).toHaveLength(1);
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.status).not.toBe("progressed");
    expect(out.createdInboxItems).toHaveLength(0);
    expect(harness.readMemory()).toBeNull();
    expect(harness.readPlan()).toBeNull();
    expect(JSON.stringify(decisionEvents(out))).toContain("never_dispatched");
  });

  it("write safety: correction turn never repeats an external write and outbox idempotency deduplicates retries", async () => {
    const postArgs = { channel: "C_OPS", text: "Release v2.4 verification started." };
    const harness = createToolReceiptsHarness({
      leadScript: ({ turn }) => {
        if (turn === 1) {
          return {
            type: "tool_call",
            tool: "slack.postMessage",
            args: postArgs,
            reason: "Notify #ops that verification started",
          };
        }
        if (turn === 2) {
          return {
            type: "final",
            status: "blocked",
            action: "Blocked after posting update",
            summary: "Posted update to #ops, then github.getFile failed.",
            toolBlockers: [{ tool: "github.getFile" }],
            nextCheckSeconds: 180,
          };
        }
        if (turn === 3) {
          return {
            type: "tool_call",
            tool: "slack.postMessage",
            args: postArgs,
            reason: "Retry Slack post during correction turn",
          };
        }
        return {
          type: "final",
          status: "progressed",
          action: "Confirmed single Slack notification",
          summary: "Confirmed outbox deduplicated the Slack post and finished cleanly.",
          nextCheckSeconds: 60,
        };
      },
    });

    const out = await harness.runLead({ runId: "run_write_safety" });

    expect(harness.leadRequests).toHaveLength(4);
    expect(harness.connectors.calls.slackPostMessage).toBe(1);
    const slackWrites = toolCallEvents(out).filter((e) => e.tool === "slack.postMessage");
    expect(slackWrites).toHaveLength(2);
    expect((slackWrites[1]?.result as Record<string, unknown> | undefined)?.status).toBe(
      "deduped_already_executed",
    );
    expect(out.status).toBe("progressed");
    expect(out.session.outcome?.passed).toBe(true);
  });
});
