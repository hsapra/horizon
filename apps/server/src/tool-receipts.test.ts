import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Crew, type TraceEvent, createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { executeCrewRun } from "./crew-runner.js";
import {
  buildWorkerToolCatalog,
  parseWorkerAction,
  validateWorkerAssignment,
} from "./fleet-worker.js";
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
    expect(mixed.verdicts.map((v) => [v.tool, v.classification, v.supported])).toEqual([
      ["sandbox.exec", "failed", true],
      ["sandbox.status", "succeeded", false],
      ["sandbox.repoSync", "never_dispatched", false],
      ["slack.postMessage", "absent", false],
    ]);

    const supportedOnly = validateToolBlockerClaims({
      claims: [{ tool: "sandbox.exec", receiptSeq: 5 }],
      events,
      catalog,
    });
    expect(supportedOnly.unsupported).toBe(false);
    expect(supportedOnly.verdicts).toHaveLength(1);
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

    const ambiguous = validateToolBlockerClaims({
      claims: [{ tool: "sandbox.exec" }],
      events,
      catalog,
    });
    expect(ambiguous.unsupported).toBe(true);
    expect(ambiguous.verdicts[0]?.supported).toBe(false);

    const exact = validateToolBlockerClaims({
      claims: [{ tool: "sandbox.exec", receiptSeq: 5 }],
      events,
      catalog,
    });
    expect(exact.unsupported).toBe(false);
    expect(exact.verdicts[0]?.matchedReceiptSeq).toBe(5);

    const crossContextLead = validateToolBlockerClaims({
      claims: [{ tool: "github.getFile", receiptSeq: 7 }],
      events,
      catalog,
    });
    expect(crossContextLead.unsupported).toBe(true);
    expect(crossContextLead.verdicts[0]?.classification).toBe("never_dispatched");

    const workerOwn = validateToolBlockerClaims({
      claims: [
        { tool: "github.getFile", receiptSeq: 7 },
        { tool: "sandbox.exec", receiptSeq: 3 },
      ],
      events,
      catalog,
      executionContext: { kind: "worker", workerId: "w_1_6" },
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

    const managerAssignment = validateWorkerAssignment({
      spec: {
        role: "Fleet Manager",
        mode: "manager",
        task: "Persist specialist blueprint via workspace.writeFile under agents/.",
      },
      depth: 1,
      hasSandbox: true,
    });
    expect(managerAssignment.ok).toBe(true);
  });
});

describe("executeCrewRun status preservation and receipt seq formatting", () => {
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
});
