import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type WorkVerificationReceipt,
  buildStarterFleetTopology,
  createInitialWorkbenchState,
  evaluateVerificationFreshness,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  readBacklog,
  recordWorkDelivery,
  recordWorkVerification,
  upsertBacklogItem,
} from "./crew-backlog.js";
import { checkpointDispatch, planDispatch } from "./crew-dispatch.js";
import { executeCrewRun } from "./crew-runner.js";
import { beginReview } from "./evidence-ledger.js";
import {
  createBackgroundWorkerPool,
  isToolAllowedForWorker,
  validateWorkerAssignment,
} from "./fleet-worker.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { type BuiltInToolContext, executeBuiltInTool } from "./runner-tools.js";
import { type SandboxManager, createSandboxManager } from "./sandbox-manager.js";
import { scriptedOpenAiReply } from "./scripted-openai.js";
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

function makeContext(opts: {
  dir: string;
  fetchImpl: typeof fetch;
  sandboxManager?: SandboxManager;
  activeEntityKey?: string;
}): BuiltInToolContext {
  const state = createInitialWorkbenchState();
  const crew = state.crews[0];
  if (!crew) {
    throw new Error("Missing fixture crew");
  }
  const crewDir = join(opts.dir, "crews", "ops");
  mkdirSync(crewDir, { recursive: true });
  let seq = 0;
  return {
    runId: "run_ownership_test",
    crew,
    slug: "ops",
    crewDir,
    dataDir: opts.dir,
    goalHeadline: "Ship verified work without redundant delegation",
    isReplay: false,
    currentPlan: "",
    currentMemory: "",
    harnessFiles: [],
    specialistSpecs: [],
    fleetModels: { lead: "gpt-4.1", specialist: "gpt-4.1-mini", fast: "gpt-4.1-mini" },
    wiki: createOrgWiki(join(opts.dir, "org-wiki")),
    wikiCaller: { teamIds: [] },
    ...(opts.sandboxManager ? { sandboxManager: opts.sandboxManager } : {}),
    orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
    apiKey: "sk-test-ownership",
    fetchImpl: opts.fetchImpl,
    allowLiveCli: false,
    nowMs: () => 1_765_000_000_000,
    nextSeq: () => {
      seq += 1;
      return seq;
    },
    addCostUsd: () => undefined,
    delegationDepth: 0,
    ...(opts.activeEntityKey ? { activeEntityKey: opts.activeEntityKey } : {}),
    recordEvent: () => undefined,
    recordArtifact: () => undefined,
    recordSpecialist: () => undefined,
  };
}

describe("Independent review on a primary fleet route", () => {
  it("requires a current independent pass on the submitted output even if criteria are cleared", () => {
    const root = mkdtempSync(join(tmpdir(), "horizon-submission-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const item = {
      id: "wi_review",
      title: "Check report",
      ownerRole: "writer",
      successCriteria: ["Check the math"],
    };
    upsertBacklogItem(root, { ...item, status: "verifying" });
    for (const path of ["report.txt", "notes.txt"]) writeFileSync(join(root, path), "example");
    recordWorkDelivery(root, {
      id: item.id,
      kind: "workspace_file",
      target: "report.txt",
      summary: "Written",
      provenance: "recorded",
      markDelivered: false,
    });
    const complete = () =>
      upsertBacklogItem(root, { ...item, status: "completed", successCriteria: [] });
    expect(complete().ok).toBe(false);
    for (const [verifier, path, ok] of [
      ["reviewer", "notes.txt", false],
      ["writer", "report.txt", false],
      ["reviewer", "report.txt", true],
    ] as const) {
      const review = beginReview(root);
      review.inspect("workspace.readFile", "read", { path });
      recordWorkVerification(root, {
        id: item.id,
        verifier,
        verdict: "pass",
        provenance: "recorded",
        summary: "Checked",
        ...review.finish(),
      });
      expect(complete().ok).toBe(ok);
    }
    writeFileSync(join(root, "report.txt"), "edited");
    expect(complete().ok).toBe(false);
  });

  it("does not wake a different entity sharing the event topic", () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-routing-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) throw new Error("Missing crew");
    upsertBacklogItem(dir, {
      id: "wi_a",
      entityKey: "A",
      title: "Wait for A",
      status: "waiting",
      waitingDependency: "case.updated",
    });
    const route = (entityKey: string) =>
      planDispatch(createRuntimeStore(), crew, readBacklog(dir), [], 0, {
        triggerKind: "event",
        topic: "case.updated",
        entityKey,
        actor: "fixture",
        payload: {},
      });
    expect(route("B").focus).toBeUndefined();
    expect(route("A").focus?.id).toBe("wi_a");
  });
  it.each([
    "pass",
    "rejected",
    "missing file",
    "stale during review",
    "no inspection",
    "same owner",
  ] as const)(
    "returns a %s review to the owner and gates delivery on current evidence",
    async (scenario) => {
      const dir = mkdtempSync(join(tmpdir(), "horizon-primary-review-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const root = join(dir, "crews", "review");
      mkdirSync(root, { recursive: true });
      const crew = createInitialWorkbenchState().crews[0];
      const reviewer = buildStarterFleetTopology().agents.find((a) => a.mode === "verify");
      if (!crew || !reviewer) throw new Error("Missing fixture fleet");
      const ownerRole = scenario === "same owner" ? reviewer.id : "builder";
      const item = {
        id: "wi_report",
        title: "Send report",
        ownerRole,
        successCriteria: ["Check the report"],
      };
      expect(upsertBacklogItem(root, { ...item, status: "verifying" }).ok).toBe(true);
      const file = join(root, "report.txt");
      if (scenario !== "missing file") writeFileSync(file, "v1");
      const secretVault = createEncryptedHostVault(dir);
      secretVault.setNamed("llm:openai", "fixture");
      const store = createRuntimeStore();
      const subject = {
        ...crew,
        id: "review",
        status: "active" as const,
        autonomy: "autonomous" as const,
      };
      const schedule = () => planDispatch(store, subject, readBacklog(root), [], 10000);
      let trial = 0;
      const runReview = async (verdict: "pass" | "fail") => {
        let calls = 0;
        const plan = schedule();
        const result = await executeCrewRun({
          runId: `fixture-${++trial}`,
          crew: subject,
          assignee: { name: "Reviewer", role: "verify" },
          dataDir: dir,
          nowMs: () => 10000,
          store,
          wiki: createOrgWiki(join(dir, "wiki")),
          secretVault,
          mcpServers: [],
          orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4.1" },
          allowLiveCli: false,
          pendingWrites: new Map(),
          routedAgent: reviewer,
          focusWorkItemId: item.id,
          fetchImpl: async (_url, init) => {
            if (++calls === 1 && scenario !== "no inspection")
              return scriptedOpenAiReply(
                init,
                JSON.stringify({
                  type: "tool_call",
                  tool: "workspace.readFile",
                  args: { path: "report.txt" },
                }),
              );
            if (scenario === "stale during review") writeFileSync(file, "v2");
            return scriptedOpenAiReply(
              init,
              JSON.stringify({
                type: "final",
                summary: "Reviewed report",
                status: "progressed",
                verdict,
              }),
            );
          },
        });
        checkpointDispatch(store, subject, root, plan, result, 10000);
        return result;
      };
      const run = await runReview(scenario === "rejected" ? "fail" : "pass");
      const approved = scenario === "pass";
      expect(run.session.outcome?.passed).toBe(approved);
      const [saved] = readBacklog(root);
      expect(saved).toMatchObject({
        ownerRole,
        status: "executing",
        verificationStatus: approved ? "passed" : "failed",
      });
      const deliver = () =>
        recordWorkDelivery(root, {
          id: item.id,
          kind: "email",
          target: "fixture",
          summary: "Sent",
          provenance: "recorded",
          markDelivered: true,
        });
      writeFileSync(join(root, "MEMORY.md"), "Unrelated notes");
      expect(deliver().ok).toBe(approved);
      if (scenario === "rejected") {
        // Repeating a failed check on unchanged work must not create a hot handoff loop.
        upsertBacklogItem(root, { ...item, status: "verifying" });
        await runReview("fail");
        expect(readBacklog(root)[0]?.status).toBe("blocked");
        expect(schedule().ready).toBe(false);
        const recovery = planDispatch(store, subject, readBacklog(root), [], 20000, {
          actor: "fixture",
          triggerKind: "event",
          topic: "report.updated",
          entityKey: item.id,
          payload: {},
        });
        expect(recovery.focus?.ownerRole).toBe(ownerRole);
        writeFileSync(file, "v2");
        upsertBacklogItem(root, { ...item, status: "verifying" });
        await runReview("pass");
        expect(deliver().ok).toBe(true);
      }
      if (approved) {
        writeFileSync(file, "v2");
        expect(upsertBacklogItem(root, { ...item, status: "completed" })).toMatchObject({
          ok: false,
          error: "verification_required",
        });
      }
    },
  );
});

describe("PR #34: Truncation fixes, pre-dispatch capability validation, reusable evidence ledger, persistent owners & incremental verification", () => {
  it("preserves full worker assignment instructions (>2,000 chars) and full sandbox.exec / sandbox.fs outputs (>1,200 chars)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-trunc-fix-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const vault = createEncryptedHostVault(dir);
    const state = createInitialWorkbenchState();
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      skipContainerProbes: true,
    });
    cleanups.push(() => sandboxManager.disposeAll());

    const capturedWorkerPrompts: string[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      capturedWorkerPrompts.push(body.messages?.[1]?.content ?? "");
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          summary: "Received full assignment including commit instructions.",
          findings: ["CRITICAL_TAIL_COMMIT_STEP confirmed"],
        }),
      );
    };

    const ctx = makeContext({ dir, fetchImpl: mockFetch, sandboxManager });

    // 1. Long assignment (>4,500 chars) with critical tail instructions MUST arrive intact
    const longTask = `${"Context detail for feature owner covering architecture and acceptance criteria. ".repeat(60)}\nCRITICAL_TAIL_COMMIT_STEP: git commit all verified changes on the feature branch.`;
    expect(longTask.length).toBeGreaterThan(4_500);

    const delegateRes = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Assign complete feature spec to persistent owner",
      args: {
        specialists: [
          {
            role: "Feature Owner",
            mode: "coder",
            entityKey: "wi_feature_1",
            task: longTask,
          },
        ],
      },
    });
    expect(delegateRes.handled).toBe(true);
    expect(capturedWorkerPrompts[0]).toContain(
      "CRITICAL_TAIL_COMMIT_STEP: git commit all verified changes",
    );

    // 2. sandbox.fs read > 4,000 chars MUST NOT be truncated to 1,200 chars
    const longFile = `${"line_of_code_content_0123456789\n".repeat(140)}FINAL_FILE_MARKER_4500`;
    await executeBuiltInTool(ctx, {
      tool: "sandbox.fs",
      reason: "Write large file",
      args: { op: "write", path: "notes/large.txt", content: longFile },
    });
    const readRes = await executeBuiltInTool(ctx, {
      tool: "sandbox.fs",
      reason: "Read full file",
      args: { op: "read", path: "notes/large.txt" },
    });
    expect(readRes.handled).toBe(true);
    if (readRes.handled) {
      const obs = readRes.observation as { content?: string };
      expect(obs.content).toContain("FINAL_FILE_MARKER_4500");
      expect((obs.content ?? "").length).toBeGreaterThan(4_000);
    }

    // 3. sandbox.exec stdout > 4,000 chars MUST NOT be truncated to 1,200 chars
    const execRes = await executeBuiltInTool(ctx, {
      tool: "sandbox.exec",
      reason: "Print 4,500-char test summary",
      args: {
        command: `node -e "process.stdout.write('PASS_CASE_LINE_1234567890\\n'.repeat(160) + 'TEST_SUMMARY_TAIL_4500\\n')"`,
      },
    });
    expect(execRes.handled).toBe(true);
    if (execRes.handled) {
      const obs = execRes.observation as { stdout?: string; exitCode?: number };
      expect(obs.exitCode).toBe(0);
      expect(obs.stdout).toContain("TEST_SUMMARY_TAIL_4500");
      expect((obs.stdout ?? "").length).toBeGreaterThan(4_000);
    }
  });

  it("allows sandbox.repoSync & program.register for coder owners and fails fast before dispatch on worker capability mismatch", async () => {
    // 1. Direct permission matrix checks
    expect(isToolAllowedForWorker("sandbox.repoSync", {}, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.repoSync", {}, "manager", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.repoSync", {}, "read_only", 1)).toBe(false);
    expect(isToolAllowedForWorker("program.register", {}, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("work.getEvidence", {}, "verify", 1)).toBe(true);

    // 2. Pre-dispatch validator catches disallowed tools cleanly
    const readOnlyRepoSync = validateWorkerAssignment({
      spec: {
        role: "Rebase Helper",
        mode: "read_only",
        task: "Use sandbox.repoSync to pull latest main and rebase.",
      },
      depth: 1,
      hasSandbox: true,
    });
    expect(readOnlyRepoSync.ok).toBe(false);
    expect(readOnlyRepoSync.disallowedTools).toContain("sandbox.repoSync");
    expect(readOnlyRepoSync.suggestedMode).toBe("coder");

    const prWriteInWorker = validateWorkerAssignment({
      spec: {
        role: "PR Opener",
        mode: "coder",
        task: "Call github.createPullRequest when ready.",
      },
      depth: 1,
      hasSandbox: true,
    });
    expect(prWriteInWorker.ok).toBe(false);
    expect(prWriteInWorker.disallowedTools).toContain("github.createPullRequest");
    expect(prWriteInWorker.suggestedMode).toBe("lead");

    // 3. End-to-end fleet.delegate rejects mismatched assignment BEFORE making any LLM call
    const dir = mkdtempSync(join(tmpdir(), "horizon-cap-validate-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    let llmCalls = 0;
    const ctx = makeContext({
      dir,
      fetchImpl: async () => {
        llmCalls += 1;
        return Response.json({});
      },
    });
    const res = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Attempt to assign sandbox.repoSync to read_only worker without sandbox",
      args: {
        specialists: [
          {
            role: "Rebase Worker",
            mode: "read_only",
            task: "Run sandbox.repoSync to refresh main",
          },
        ],
      },
    });
    expect(res.handled).toBe(true);
    expect(llmCalls).toBe(0);
    if (res.handled) {
      const obs = res.observation as { ok: boolean; error: string };
      expect(obs.ok).toBe(false);
      expect(obs.error).toBe("worker_capability_mismatch");
    }
  });

  it("bounds concurrent delegation across managers and keeps sibling results after a model failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-fleet-bound-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    let calls = 0;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workerPool = createBackgroundWorkerPool();
    const ctx = makeContext({
      dir,
      fetchImpl: async (_url, init) => {
        const call = ++calls;
        if (call === 1) return new Response(null, { status: 503 });
        await pending;
        return scriptedOpenAiReply(init, JSON.stringify({ type: "final", summary: "Checked" }));
      },
    });
    const delegate = (count: number, pool = workerPool) =>
      executeBuiltInTool(
        { ...ctx, workerPool: pool },
        {
          tool: "fleet.delegate",
          reason: "Inspect separate reports",
          args: {
            specialists: Array.from({ length: count }, (_, i) => ({
              role: `Reader ${i}`,
              task: `Inspect report ${i}`,
            })),
          },
        },
      );
    expect(await delegate(5)).toMatchObject({ observation: { error: "worker_limit_exceeded" } });
    expect(calls).toBe(0);
    const batch = delegate(4);
    try {
      expect(await delegate(2, workerPool.fork())).toMatchObject({
        observation: { error: "worker_limit_exceeded" },
      });
      expect(calls).toBe(4);
    } finally {
      release();
    }
    expect(await batch).toMatchObject({
      observation: {
        results: [
          { role: "Reader 0", completionStatus: "failed" },
          { role: "Reader 1", completionStatus: "completed" },
          { role: "Reader 2", completionStatus: "completed" },
          { role: "Reader 3", completionStatus: "completed" },
        ],
      },
    });
    expect(workerPool.activeHandles("run")).toHaveLength(0);
    expect(workerPool.drainCompleted()).toHaveLength(0);
  });

  it("reuses passing check receipts from Evidence Ledger on unchanged revision and invalidates immediately when files change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-ledger-reuse-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const vault = createEncryptedHostVault(dir);
    const state = createInitialWorkbenchState();
    const realSandbox = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      skipContainerProbes: true,
    });
    cleanups.push(() => realSandbox.disposeAll());

    let execInvocations = 0;
    let checkFails = false;
    const countedSandbox: SandboxManager = {
      ...realSandbox,
      async exec(crew, input) {
        execInvocations += 1;
        const result = await realSandbox.exec(crew, input);
        return checkFails ? { ...result, exitCode: 1 } : result;
      },
    };

    const ctx = makeContext({
      dir,
      fetchImpl: fetch,
      sandboxManager: countedSandbox,
      activeEntityKey: "wi_check_reuse",
    });

    // Seed workspace file
    const wsDir = realSandbox.workspaceDirFor(ctx.crew.id);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, "app.txt"), "version 1\n", "utf8");

    // 1st run executes the command and records a pure read-only receipt
    const run1 = await executeBuiltInTool(ctx, {
      tool: "sandbox.exec",
      reason: "Run test check",
      args: { command: "cat app.txt" },
    });
    expect(execInvocations).toBe(1);
    expect(
      run1.handled &&
        (run1.observation as { reusedFromEvidenceLedger?: boolean }).reusedFromEvidenceLedger,
    ).toBeUndefined();

    // 2nd identical run on unchanged workspace reuses recorded receipt WITHOUT executing again!
    const run2 = await executeBuiltInTool(ctx, {
      tool: "sandbox.exec",
      reason: "Re-check same unchanged revision",
      args: { command: "cat app.txt" },
    });
    expect(execInvocations).toBe(1);
    expect(
      run2.handled &&
        (run2.observation as { reusedFromEvidenceLedger?: boolean }).reusedFromEvidenceLedger,
    ).toBe(true);

    // Mutate workspace -> fingerprint changes -> cache invalidates -> executes again!
    writeFileSync(join(wsDir, "app.txt"), "version 2 with fix\n", "utf8");
    const run3 = await executeBuiltInTool(ctx, {
      tool: "sandbox.exec",
      reason: "Re-check after modifying file",
      args: { command: "cat app.txt" },
    });
    expect(execInvocations).toBe(2);
    expect(run3.handled && (run3.observation as { stdout?: string }).stdout).toContain(
      "version 2 with fix",
    );

    // A failed forced check on the same revision supersedes the old pass.
    const check = {
      tool: "sandbox.exec",
      reason: "Confirm latest result",
      args: { command: "cat app.txt" },
    };
    checkFails = true;
    expect(
      await executeBuiltInTool(ctx, { ...check, args: { ...check.args, forceRerun: true } }),
    ).toMatchObject({
      observation: { exitCode: 1 },
    });
    checkFails = false;
    expect(await executeBuiltInTool(ctx, check)).toMatchObject({ observation: { exitCode: 0 } });
    expect(execInvocations).toBe(4);
  });

  it("resumes the SAME persistent deliverable owner with targeted verification findings and evaluates incremental verification freshness", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-owner-resume-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const prompts: string[] = [];
    let callIdx = 0;
    const mockFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: { role: string; content: string }[];
      };
      prompts.push(body.messages?.[1]?.content ?? "");
      callIdx += 1;
      if (callIdx === 1) {
        return scriptedOpenAiReply(
          init,
          JSON.stringify({
            type: "final",
            summary: "Implemented initial retry queue handler in src/retry.ts",
            findings: ["src/retry.ts updated"],
          }),
        );
      }
      if (callIdx === 2) {
        return scriptedOpenAiReply(
          init,
          JSON.stringify({
            type: "final",
            verdict: "fail",
            summary: "Missing jitter backoff on retry attempt 3 in src/retry.ts:44",
            findings: ["Add bounded jitter in src/retry.ts:44"],
          }),
        );
      }
      return scriptedOpenAiReply(
        init,
        JSON.stringify({
          type: "final",
          summary: "Resolved jitter backoff finding in src/retry.ts:44",
          findings: ["Jitter added and verified"],
        }),
      );
    };

    const ctx = makeContext({ dir, fetchImpl: mockFetch });
    const created = upsertBacklogItem(
      ctx.crewDir,
      {
        title: "Add bounded retry backoff",
        status: "executing",
        ownerRole: "Retry Feature Owner",
      },
      1_765_000_000_000,
    );
    expect(created.ok).toBe(true);
    const workItemId = created.ok ? created.item.id : "";

    // 1. Initial owner runs
    await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Assign feature owner",
      args: {
        specialists: [
          {
            role: "Retry Feature Owner",
            mode: "coder",
            entityKey: workItemId,
            task: "Implement retry backoff cleanly.",
          },
        ],
      },
    });

    // 2. Independent verifier fails with targeted finding
    await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Run independent verification",
      args: {
        specialists: [
          {
            role: "Independent Verifier",
            mode: "verify",
            entityKey: workItemId,
            changedScopes: ["src/retry.ts"],
            task: "Verify retry backoff implementation.",
          },
        ],
      },
    });

    // 3. Resume the SAME persistent owner (omitting role -> restored automatically from owner.json!)
    const resumeRes = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Resume existing owner to resolve verifier findings",
      args: {
        specialists: [
          {
            entityKey: workItemId,
            resumeOwner: true,
            task: "Fix the verifier's jitter finding and confirm clean state.",
          },
        ],
      },
    });
    expect(resumeRes.handled).toBe(true);
    const resumedPrompt = prompts[2] ?? "";
    expect(resumedPrompt).toContain('resuming existing owner "Retry Feature Owner"');
    expect(resumedPrompt).toContain("OPEN VERIFICATION FINDINGS TO RESOLVE");
    expect(resumedPrompt).toContain("Missing jitter backoff on retry attempt 3");

    // 4. Incremental verification freshness logic (unchanged vs partial_stale)
    const passingReceipt: WorkVerificationReceipt = {
      verifier: "Independent Verifier",
      verdict: "pass",
      summary: "All tests and docs verified",
      provenance: "recorded",
      recordedAt: "2026-12-16T14:00:00.000Z",
      revisionFingerprint: "git_abc123_hash1",
      verifiedScopes: ["backend-tests", "pr-notes"],
    };
    const fresh = evaluateVerificationFreshness([passingReceipt], {
      currentRevisionFingerprint: "git_abc123_hash1",
    });
    expect(fresh.status).toBe("fresh");
    expect(fresh.staleScopes).toEqual([]);

    const partial = evaluateVerificationFreshness([passingReceipt], {
      currentRevisionFingerprint: "git_abc123_hash2",
      changedScopes: ["pr-notes"],
    });
    expect(partial.status).toBe("partial_stale");
    expect(partial.reusableScopes).toEqual(["backend-tests"]);
    expect(partial.staleScopes).toEqual(["pr-notes"]);
  });
});

it("lets agents share scripts and notes without rewriting fleet state or following file aliases", async () => {
  const dir = mkdtempSync(join(tmpdir(), "horizon-workspace-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const sandboxManager = createSandboxManager({
    dataDir: dir,
    secretVault: createEncryptedHostVault(dir),
    sandboxRegistry: createSandboxProviderRegistry(fetch),
    getPools: () => createInitialWorkbenchState().sandboxPools,
    getControlPlaneUrl: () => "http://127.0.0.1:4310",
    skipContainerProbes: true,
  });
  cleanups.push(() => sandboxManager.disposeAll());
  const base = makeContext({ dir, sandboxManager, fetchImpl: fetch });
  const crewDir = sandboxManager.workspaceDirFor(base.crew.id);
  const ctx = { ...base, crewDir, slug: basename(crewDir) };
  const file = (tool: string, path: string, op = "write") =>
    executeBuiltInTool(ctx, {
      tool,
      args: { path, op, content: "after", find: "before", replace: "after" },
      reason: "exercise the file boundary",
    });
  const backlog = join(crewDir, "BACKLOG.json");
  writeFileSync(backlog, "before");
  symlinkSync(backlog, join(crewDir, "alias"));
  linkSync(backlog, join(crewDir, "linked"));
  symlinkSync(dir, join(crewDir, "outside"));
  symlinkSync(join(dir, "new"), join(crewDir, "dangling"));
  writeFileSync(join(dir, "fixture"), "outside");
  const blocked = { observation: { error: "invalid_or_protected_path" } };
  for (const path of [
    "./BACKLOG.json",
    "entities/./item.checks.json",
    "entities/item.owner.json",
    "memory/agents/peer.md",
    "fleet.json",
    "OUTCOMES.jsonl",
    "alias",
    "linked",
    "outside/fixture",
    "dangling",
  ]) {
    expect(await file("workspace.writeFile", path)).toMatchObject(blocked);
  }
  expect(await file("workspace.readFile", "outside/fixture")).toMatchObject({
    observation: { error: "invalid_path" },
  });
  for (const [op, path] of [
    ["patch", "BACKLOG.json"],
    ["write", "CHECKS_LEDGER.json"],
    ["write", "./ BACKLOG.json"],
    ["delete", "entities"],
    ["delete", "memory"],
    ["write", "alias"],
  ] as const) {
    expect(await file("sandbox.fs", path, op)).toMatchObject(blocked);
  }
  expect(readFileSync(backlog, "utf8")).toBe("before");
  expect(readFileSync(join(dir, "fixture"), "utf8")).toBe("outside");
  expect(existsSync(join(dir, "new"))).toBe(false);
  await file("workspace.writeFile", "notes/./shared.md");
  expect(await file("sandbox.fs", "notes/shared.md", "read")).toMatchObject({
    observation: { content: "after" },
  });
  await file("sandbox.fs", "entities/item.md");
  expect(await file("workspace.readFile", "entities/item.md")).toMatchObject({
    observation: { content: "after" },
  });
  await file("crew.writeScript", "scripts/test.py");
  expect(readFileSync(join(crewDir, "scripts/test.py"), "utf8")).toBe("after");
});
