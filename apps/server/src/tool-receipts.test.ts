import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Crew, type TraceEvent, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { buildWorkerToolCatalog, parseWorkerAction } from "./fleet-worker.js";
import { LEAD_STEP_JSON_SCHEMA, WORKER_STEP_JSON_SCHEMA } from "./llm-adapter.js";
import { parseRunnerStep } from "./runner-helpers.js";
import {
  buildLeadToolCatalog,
  classifyToolCallOutcome,
  parseToolBlockerClaims,
  validateToolBlockerClaims,
} from "./tool-receipts.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      fn();
    }
  }
});

function openAiResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 200, completion_tokens: 80 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function makeTestCrew(overrides?: Partial<Crew>): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Fixture crew missing");
  }
  return {
    ...base,
    id: "crew/test-tool-receipts",
    name: "Receipt Verification Crew",
    status: "active",
    autonomy: "guarded",
    guardrails: [],
    nudges: [],
    ...overrides,
  };
}

function makeToolCallEvent(params: {
  readonly seq: number;
  readonly tool: string;
  readonly result: unknown;
  readonly args?: Record<string, unknown>;
  readonly effect?: "read" | "write";
}): Extract<TraceEvent, { kind: "tool_call" }> {
  return {
    seq: params.seq,
    atMs: 1_000 + params.seq * 100,
    kind: "tool_call",
    tool: params.tool,
    effect: params.effect ?? "read",
    scope: "service",
    args: params.args ?? {},
    result: params.result,
    durationMs: 12,
    provenance: [{ path: "/", kind: "recorded" }],
  };
}

describe("parseRunnerStep status preservation and toolBlockers parsing", () => {
  it("preserves all four final status values and sets appropriate nextCheckSeconds defaults", () => {
    for (const status of ["progressed", "waiting", "blocked", "needs_human_input"] as const) {
      const parsed = parseRunnerStep(
        JSON.stringify({
          type: "final",
          status,
          action: `act_${status}`,
          summary: `summary_${status}`,
        }),
      );
      expect(parsed.type).toBe("final");
      if (parsed.type === "final") {
        expect(parsed.status).toBe(status);
        expect(parsed.parseFailed).toBeUndefined();
        expect(parsed.nextCheckSeconds).toBe(status === "progressed" ? 90 : 300);
      }
    }
  });

  it("falls back unknown final status values to progressed", () => {
    const parsed = parseRunnerStep(
      JSON.stringify({
        type: "final",
        status: "unknown_status",
        action: "act",
        summary: "done",
      }),
    );
    expect(parsed.type).toBe("final");
    if (parsed.type === "final") {
      expect(parsed.status).toBe("progressed");
    }
  });

  it("parses structured toolBlockers on lead and worker finals", () => {
    const lead = parseRunnerStep(
      JSON.stringify({
        type: "final",
        status: "blocked",
        action: "check_repo",
        summary: "Blocked on git diff.",
        toolBlockers: [
          { tool: "sandbox.exec", receiptSeq: 7 },
          { tool: "github.getFile" },
          { tool: "   " },
          { tool: "sandbox.repoSync", receiptSeq: 0 },
          { tool: "bad.float", receiptSeq: 3.5 },
        ],
      }),
    );
    expect(lead.type).toBe("final");
    if (lead.type === "final") {
      expect(lead.toolBlockers).toEqual([
        { tool: "sandbox.exec", receiptSeq: 7 },
        { tool: "github.getFile" },
        { tool: "sandbox.repoSync", receiptSeq: 0 },
        { tool: "bad.float" },
      ]);
    }

    const worker = parseWorkerAction(
      JSON.stringify({
        type: "final",
        verdict: "fail",
        summary: "Blocked",
        toolBlockers: [{ tool: "sandbox.repoSync", receiptSeq: 4 }],
      }),
    );
    expect(worker.type).toBe("final");
    if (worker.type === "final") {
      expect(worker.toolBlockers).toEqual([{ tool: "sandbox.repoSync", receiptSeq: 4 }]);
    }

    expect(parseToolBlockerClaims("not-an-array")).toBeUndefined();
    expect(parseToolBlockerClaims([])).toBeUndefined();
  });

  it("declares toolBlockers in LEAD_STEP_JSON_SCHEMA and WORKER_STEP_JSON_SCHEMA", () => {
    const leadProps = LEAD_STEP_JSON_SCHEMA.properties as Record<string, unknown>;
    const workerProps = WORKER_STEP_JSON_SCHEMA.properties as Record<string, unknown>;
    expect(leadProps.toolBlockers).toBeDefined();
    expect(workerProps.toolBlockers).toBeDefined();
  });
});

describe("tool-receipts classification and validation", () => {
  it("classifies every host-produced observation shape strictly from typed fields", () => {
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({ seq: 1, tool: "unknown.tool", result: { error: "tool_unavailable" } }),
      ),
    ).toBe("absent");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 2,
          tool: "unknown.tool",
          result: { error: "tool_unavailable_in_worker" },
        }),
      ),
    ).toBe("absent");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 3,
          tool: "sandbox.repoSync",
          result: { error: "tool_disallowed_for_worker_mode", mode: "read_only" },
        }),
      ),
    ).toBe("denied");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 4,
          tool: "github.createPullRequest",
          effect: "write",
          result: { status: "queued_for_inbox", inboxItemId: "inb_1", pausedBy: "propose" },
        }),
      ),
    ).toBe("denied");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 5,
          tool: "slack.postMessage",
          effect: "write",
          result: { status: "dry_run_drafted" },
        }),
      ),
    ).toBe("denied");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 6,
          tool: "web.fetch",
          result: { url: "http://127.0.0.1", error: "blocked", errorCode: "policy_denied" },
        }),
      ),
    ).toBe("denied");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 7,
          tool: "github.getFile",
          result: { error: "missing_credential:github" },
        }),
      ),
    ).toBe("denied");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 8,
          tool: "fleet.extendTurns",
          result: { granted: false, reason: "cap reached" },
        }),
      ),
    ).toBe("denied");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 9,
          tool: "sandbox.exec",
          result: { exitCode: 128, stdout: "", stderr: "fatal: bad revision", timedOut: false },
        }),
      ),
    ).toBe("failed");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 10,
          tool: "sandbox.exec",
          result: { exitCode: 0, stdout: "", stderr: "", timedOut: true },
        }),
      ),
    ).toBe("failed");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 11,
          tool: "github.getFile",
          result: { error: "GitHub getFile failed (HTTP 404)" },
        }),
      ),
    ).toBe("failed");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 12,
          tool: "web.fetch",
          result: { url: "https://example.com", status: 403, content: "Forbidden" },
        }),
      ),
    ).toBe("failed");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 13,
          tool: "sandbox.exec",
          result: { exitCode: 0, stdout: "ok", stderr: "", timedOut: false },
        }),
      ),
    ).toBe("succeeded");
    expect(
      classifyToolCallOutcome(
        makeToolCallEvent({
          seq: 14,
          tool: "github.createPullRequest",
          effect: "write",
          result: { status: "deduped_already_executed", idempotencyKey: "k1" },
        }),
      ),
    ).toBe("succeeded");
  });

  it("classifies absent, never_dispatched, succeeded, failed, and denied claims accurately", () => {
    const catalog = ["sandbox.status", "sandbox.exec", "sandbox.repoSync", "github.getFile"];
    const events: TraceEvent[] = [
      makeToolCallEvent({ seq: 3, tool: "sandbox.status", result: { isolation: "scoped-host" } }),
      makeToolCallEvent({
        seq: 5,
        tool: "sandbox.exec",
        result: { exitCode: 128, stdout: "", stderr: "shallow clone", timedOut: false },
      }),
    ];

    // Valid unique failure claim + unsupported claims: one valid claim never validates the others.
    const mixed = validateToolBlockerClaims({
      claims: [
        { tool: "sandbox.exec", receiptSeq: 5 },
        { tool: "sandbox.status", receiptSeq: 3 },
        { tool: "sandbox.repoSync" },
        { tool: "slack.postMessage" },
      ],
      events,
      catalog,
    });
    expect(mixed.unsupported).toBe(true);
    expect(mixed.supportedCount).toBe(1);
    expect(mixed.unsupportedCount).toBe(3);
    expect(mixed.verdicts.map((v) => [v.tool, v.classification, v.supported])).toEqual([
      ["sandbox.exec", "failed", true],
      ["sandbox.status", "succeeded", false],
      ["sandbox.repoSync", "never_dispatched", false],
      ["slack.postMessage", "absent", false],
    ]);

    // Supported-only claim passes cleanly.
    const supportedOnly = validateToolBlockerClaims({
      claims: [{ tool: "sandbox.exec", receiptSeq: 5 }],
      events,
      catalog,
    });
    expect(supportedOnly.unsupported).toBe(false);
    expect(supportedOnly.supportedCount).toBe(1);
    expect(supportedOnly.verdicts[0]?.matchedReceiptSeq).toBe(5);
  });

  it("rejects mismatched receiptSeq, ambiguous multiple failures without seq, and cross-context receipts", () => {
    const catalog = ["sandbox.exec", "github.getFile"];
    const events: TraceEvent[] = [
      makeToolCallEvent({
        seq: 3,
        tool: "sandbox.exec",
        result: { exitCode: 1, stderr: "fail 1", timedOut: false },
      }),
      makeToolCallEvent({
        seq: 5,
        tool: "sandbox.exec",
        result: { exitCode: 2, stderr: "fail 2", timedOut: false },
      }),
      makeToolCallEvent({
        seq: 7,
        tool: "github.getFile",
        args: { path: "README.md", _workerId: "w_1_6" },
        result: { error: "HTTP 500" },
      }),
    ];

    // Ambiguous when two failed receipts exist and receiptSeq is omitted.
    const ambiguous = validateToolBlockerClaims({
      claims: [{ tool: "sandbox.exec" }],
      events,
      catalog,
    });
    expect(ambiguous.unsupported).toBe(true);
    expect(ambiguous.verdicts[0]?.supported).toBe(false);

    // Exact receiptSeq resolves ambiguity.
    const exact = validateToolBlockerClaims({
      claims: [{ tool: "sandbox.exec", receiptSeq: 5 }],
      events,
      catalog,
    });
    expect(exact.unsupported).toBe(false);
    expect(exact.verdicts[0]?.matchedReceiptSeq).toBe(5);

    // Lead cannot cite a worker's receiptSeq (#7 belongs to w_1_6).
    const crossContextLead = validateToolBlockerClaims({
      claims: [{ tool: "github.getFile", receiptSeq: 7 }],
      events,
      catalog,
    });
    expect(crossContextLead.unsupported).toBe(true);
    expect(crossContextLead.verdicts[0]?.classification).toBe("never_dispatched");

    // Worker w_1_6 CAN cite its own receipt #7, but NOT lead receipt #3.
    const workerOwn = validateToolBlockerClaims({
      claims: [
        { tool: "github.getFile", receiptSeq: 7 },
        { tool: "sandbox.exec", receiptSeq: 3 },
      ],
      events,
      catalog,
      workerId: "w_1_6",
    });
    expect(workerOwn.unsupported).toBe(true);
    expect(workerOwn.verdicts[0]?.supported).toBe(true);
    expect(workerOwn.verdicts[1]?.supported).toBe(false);
    expect(workerOwn.verdicts[1]?.classification).toBe("never_dispatched");
  });

  it("builds accurate effective catalogs for lead and worker modes", () => {
    const leadCatalog = buildLeadToolCatalog({
      isReplay: false,
      hasSandbox: true,
      liveToolNames: ["github.getFile"],
    });
    expect(leadCatalog.has("sandbox.exec")).toBe(true);
    expect(leadCatalog.has("web.search")).toBe(true);
    expect(leadCatalog.has("github.getFile")).toBe(true);
    expect(leadCatalog.has("slack.postMessage")).toBe(false);

    const readOnlyWorker = buildWorkerToolCatalog({
      mode: "read_only",
      depth: 1,
      isReplay: false,
      hasSandbox: true,
      readOnlyConnectorNames: ["github.getFile"],
    });
    expect(readOnlyWorker.has("sandbox.exec")).toBe(true);
    expect(readOnlyWorker.has("github.getFile")).toBe(true);
    expect(readOnlyWorker.has("sandbox.repoSync")).toBe(false);
    expect(readOnlyWorker.has("workspace.writeFile")).toBe(false);
  });
});

describe("executeCrewRun receipt verification, correction turn, and finalization", () => {
  it("preserves blocked/waiting status with passed=false and shows receipt #seq in tool results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-status-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let turn = 0;
    const seenUserMessages: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content;
      if (lastUser) {
        seenUserMessages.push(lastUser);
      }
      turn += 1;
      if (turn === 1) {
        return openAiResponse(
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.listFiles",
            args: {},
            reason: "list workspace",
          }),
        );
      }
      return openAiResponse(
        JSON.stringify({
          type: "final",
          status: "waiting",
          action: "wait_for_upstream",
          summary: "Waiting on external webhook.",
          nextCheckSeconds: 180,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_status_waiting",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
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

    expect(out.status).toBe("waiting");
    expect(out.session.outcome?.passed).toBe(false);
    expect(seenUserMessages[1]).toMatch(/Tool result \(workspace\.listFiles, receipt #\d+\):/);
  });

  it("runs at most one budgeted correction turn and suppresses Inbox/PLAN/MEMORY/KPI on unsupported blockers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-reject-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let turn = 0;
    const prompts: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user")?.content;
      if (lastUser) {
        prompts.push(lastUser);
      }
      turn += 1;
      // Both initial turn and correction turn stubbornly claim never-dispatched tool blocked them.
      return openAiResponse(
        JSON.stringify({
          type: "final",
          status: "needs_human_input",
          action: "request_access",
          summary: "workspace.listFiles is broken.",
          planUpdate: "# Broken plan that must NOT be written",
          memoryUpdate: "# Broken memory that must NOT be written",
          inboxQuestion: "Please fix workspace.listFiles access.",
          toolBlockers: [{ tool: "workspace.listFiles" }],
          kpiReadings: [{ label: "Open PRs", value: 99, evidence: "fabricated" }],
          nextCheckSeconds: 300,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_unsupported_lead",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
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

    // Exactly 2 turns: initial claim + 1 correction turn (never loops again).
    expect(turn).toBe(2);
    expect(prompts[1]).toContain("HOST RECEIPT VERIFICATION FAILED");
    expect(prompts[1]).toContain("workspace.listFiles");
    expect(out.status).toBe("needs_human_input");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(0);
    expect(out.session.outcome?.kpiReadings).toBeUndefined();
    expect(out.toolBlockerVerdicts).toHaveLength(1);
    expect(out.toolBlockerVerdicts?.[0]?.classification).toBe("never_dispatched");
    expect(out.toolBlockerVerdicts?.[0]?.supported).toBe(false);

    const decisionEvt = out.session.events.find((e) => e.kind === "decision");
    expect(decisionEvt?.kind).toBe("decision");
    if (decisionEvt?.kind === "decision") {
      expect(decisionEvt.outcome).toBe("Rejected unsupported tool blocker claims");
      expect(decisionEvt.toolBlockerVerdicts?.[0]?.classification).toBe("never_dispatched");
    }

    const crewDir = join(dir, "crews", crewSlug(crew.id));
    expect(existsSync(join(crewDir, "PLAN.md"))).toBe(false);
    expect(existsSync(join(crewDir, "MEMORY.md"))).toBe(false);
  });

  it("skips correction turn when maxSteps leaves no budget and still validates checkpoint wrap-up finals", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-wrapup-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    // 1) maxSteps=1 with immediate unsupported final -> no correction turn (turn === 1).
    let singleStepTurns = 0;
    const singleOut = await executeCrewRun({
      runId: "run_no_budget_correction",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: async () => {
        singleStepTurns += 1;
        return openAiResponse(
          JSON.stringify({
            type: "final",
            status: "blocked",
            action: "blocked_now",
            summary: "Claiming blocker without budget.",
            toolBlockers: [{ tool: "workspace.listFiles" }],
          }),
        );
      },
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 1,
    });
    expect(singleStepTurns).toBe(1);
    expect(singleOut.session.outcome?.passed).toBe(false);
    expect(singleOut.toolBlockerVerdicts?.[0]?.supported).toBe(false);

    // 2) maxSteps=1 where step 1 is a tool_call -> wrap-up turn is validated too.
    let wrapTurns = 0;
    const wrapOut = await executeCrewRun({
      runId: "run_wrapup_validation",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: async () => {
        wrapTurns += 1;
        if (wrapTurns === 1) {
          return openAiResponse(
            JSON.stringify({
              type: "tool_call",
              tool: "workspace.listFiles",
              args: {},
              reason: "inspect files",
            }),
          );
        }
        return openAiResponse(
          JSON.stringify({
            type: "final",
            status: "needs_human_input",
            action: "wrap_blocked",
            summary: "Claiming workspace.listFiles failed even though it succeeded.",
            inboxQuestion: "Fix workspace.listFiles",
            toolBlockers: [{ tool: "workspace.listFiles" }],
          }),
        );
      },
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 1,
    });
    expect(wrapTurns).toBe(2);
    expect(wrapOut.session.outcome?.passed).toBe(false);
    expect(wrapOut.createdInboxItems).toHaveLength(0);
    expect(wrapOut.toolBlockerVerdicts?.[0]?.classification).toBe("succeeded");
    expect(wrapOut.toolBlockerVerdicts?.[0]?.supported).toBe(false);
  });

  it("still creates a known_unknown Inbox item for a genuine human decision without toolBlockers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-human-decision-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return openAiResponse(
          JSON.stringify({
            type: "final",
            status: "needs_human_input",
            action: "confirm_launch_region",
            summary: "Need human product decision on launch region.",
            inboxQuestion: "Should we launch in EU or US first?",
            nextCheckSeconds: 300,
          }),
        );
      }
      return openAiResponse(
        JSON.stringify({
          title: "Choose launch region",
          summary: "Need product sign-off on EU vs US rollout.",
          proposedAction: "Reply with preferred launch region.",
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_genuine_human_decision",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
      store,
      wiki,
      secretVault: vault,
      mcpServers: [],
      orgModel: { provider: "openai", mode: "api_key", model: "gpt-4.1", monthlyCapUsd: 100 },
      fetchImpl: mockFetch,
      allowLiveCli: false,
      pendingWrites: new Map(),
      maxSteps: 3,
    });

    expect(out.status).toBe("needs_human_input");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(1);
    expect(out.createdInboxItems[0]?.category).toBe("known_unknown");
  });

  it("validates delegated worker toolBlockers and returns verdicts to the lead without entity pollution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-worker-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let leadTurns = 0;
    let workerTurns = 0;
    const workerUserPrompts: string[] = [];

    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      const msgs = body.messages ?? [];
      const sys = msgs[0]?.content ?? "";
      const lastUser = [...msgs].reverse().find((m) => m.role === "user")?.content ?? "";

      if (sys.includes("specialized worker")) {
        workerTurns += 1;
        workerUserPrompts.push(lastUser);
        return openAiResponse(
          JSON.stringify({
            type: "final",
            summary: "Claiming workspace.listFiles is broken.",
            toolBlockers: [{ tool: "workspace.listFiles" }],
          }),
        );
      }

      leadTurns += 1;
      if (leadTurns === 1) {
        return openAiResponse(
          JSON.stringify({
            type: "tool_call",
            tool: "fleet.delegate",
            args: {
              specialists: [
                {
                  role: "Investigator",
                  mode: "read_only",
                  entityKey: "wi_worker_1",
                  task: "Inspect files in workspace",
                  maxSteps: 3,
                },
              ],
            },
            reason: "delegate workspace inspection",
          }),
        );
      }
      return openAiResponse(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "reviewed_worker_verdict",
          summary: "Saw rejected worker blocker verdicts.",
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_worker_verdicts",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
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

    // Worker got 1 initial turn + 1 budgeted correction turn = 2 turns total.
    expect(workerTurns).toBe(2);
    expect(workerUserPrompts[1]).toContain("HOST RECEIPT VERIFICATION FAILED");

    // Lead received structured worker verdicts inside fleet.delegate tool_call result.
    const delegateEvt = out.session.events.find(
      (e) => e.kind === "tool_call" && e.tool === "fleet.delegate",
    );
    expect(delegateEvt?.kind).toBe("tool_call");
    if (delegateEvt?.kind === "tool_call") {
      const res = delegateEvt.result as { results?: Record<string, unknown>[] };
      const workerRes = res.results?.[0];
      expect(workerRes?.completionStatus).toBe("failed");
      expect(workerRes?.unsupportedToolBlockers).toBe(true);
      expect(Array.isArray(workerRes?.toolBlockerVerdicts)).toBe(true);
    }

    // Worker decision TraceEvent recorded verdicts; entity memory was NOT polluted.
    const workerDecision = out.session.events.find(
      (e) => e.kind === "decision" && e.outcome === "Rejected unsupported tool blocker claims",
    );
    expect(workerDecision).toBeDefined();
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    expect(existsSync(join(crewDir, "entities", "wi_worker_1.md"))).toBe(false);
  });

  it("allows recovery during the single budgeted correction turn via a real tool call", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-recover-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let turn = 0;
    const mockFetch: typeof fetch = async () => {
      turn += 1;
      if (turn === 1) {
        return openAiResponse(
          JSON.stringify({
            type: "final",
            status: "blocked",
            action: "claimed_broken",
            summary: "Claiming workspace.listFiles failed.",
            toolBlockers: [{ tool: "workspace.listFiles" }],
          }),
        );
      }
      if (turn === 2) {
        return openAiResponse(
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.listFiles",
            args: {},
            reason: "actually call workspace.listFiles after host correction",
          }),
        );
      }
      return openAiResponse(
        JSON.stringify({
          type: "final",
          status: "progressed",
          action: "listed_files",
          summary: "Listed workspace files successfully after correction.",
          nextCheckSeconds: 90,
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_recover_after_correction",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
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

    expect(turn).toBe(3);
    expect(out.status).toBe("progressed");
    expect(out.session.outcome?.passed).toBe(true);
    expect(out.toolBlockerVerdicts).toBeUndefined();
  });

  it("preserves known_unknown Inbox creation when toolBlockers are genuinely supported by a failed receipt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-receipt-supported-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeTestCrew();
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const wiki = createOrgWiki(join(dir, "wiki"));

    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return openAiResponse(
          JSON.stringify({
            type: "tool_call",
            tool: "workspace.readFile",
            args: { path: "missing-spec.md" },
            reason: "read required spec file",
          }),
        );
      }
      if (callCount === 2) {
        // seq 1 = inbound_trigger, seq 2 = llm_turn, seq 3 = tool_call (workspace.readFile -> not_found)
        return openAiResponse(
          JSON.stringify({
            type: "final",
            status: "needs_human_input",
            action: "missing_spec_file",
            summary: "Required spec file is missing from workspace.",
            inboxQuestion: "Please upload missing-spec.md so we can proceed.",
            toolBlockers: [{ tool: "workspace.readFile", receiptSeq: 3 }],
            nextCheckSeconds: 300,
          }),
        );
      }
      return openAiResponse(
        JSON.stringify({
          title: "Provide missing-spec.md",
          summary: "workspace.readFile returned not_found on receipt #3.",
          proposedAction: "Upload missing-spec.md to workspace.",
        }),
      );
    };

    const out = await executeCrewRun({
      runId: "run_supported_blocker",
      crew,
      assignee: { name: "Jason", role: "Owner" },
      dataDir: dir,
      nowMs: () => 1_700_000_000_000,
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

    expect(out.status).toBe("needs_human_input");
    expect(out.session.outcome?.passed).toBe(false);
    expect(out.createdInboxItems).toHaveLength(1);
    expect(out.createdInboxItems[0]?.category).toBe("known_unknown");
    expect(out.toolBlockerVerdicts).toHaveLength(1);
    expect(out.toolBlockerVerdicts?.[0]?.classification).toBe("failed");
    expect(out.toolBlockerVerdicts?.[0]?.supported).toBe(true);
    expect(out.toolBlockerVerdicts?.[0]?.matchedReceiptSeq).toBe(3);
  });
});
