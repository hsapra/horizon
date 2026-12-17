import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlobalEventBus } from "@horizon/bus";
import {
  type Crew,
  type FleetTopology,
  type HorizonWorkbenchState,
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
import { crewSlug } from "./daemon-helpers.js";
import { createCrewDaemon } from "./daemon.js";
import { writeFleetTopology } from "./fleet-topology-store.js";
import { createBackgroundWorkerPool } from "./fleet-worker.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { readPersistentOwnerState, savePersistentOwnerCheckpoint } from "./owner-continuity.js";
import { computeProgramVersionHash, executeFleetProgram } from "./program-runner.js";
import { createPersistedApprovalRequest, executeApprovedWrite } from "./runner-connectors.js";
import { type BuiltInToolContext, executeBuiltInTool } from "./runner-tools.js";
import { createSandboxManager } from "./sandbox-manager.js";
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

function openAiJson(payload: Record<string, unknown>): Response {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(payload) } }],
  });
}

function makeCrew(id: string, overrides: Partial<Crew> = {}): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Missing fixture crew");
  }
  const { devEnvironment: _dev, ...rest } = base;
  return {
    ...rest,
    id,
    name: "Phase 3 Hybrid Crew",
    summary: "Routes routine events through $0 software and preserves owner context on escalation.",
    status: "active",
    autonomy: "guarded",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    nudges: [],
    guardrails: [],
    goal: {
      headline: "Process work reliably with software first",
      kpiLabel: "Handled autonomously",
      currentLabel: "50%",
      targetLabel: "100%",
      progress: 0.5,
    },
    fleet: { triggers: [], scripts: [], agents: [], actions: [] },
    ...overrides,
  };
}

describe("Phase 3: Software-first routing, owner judgment handoff, 4-slot concurrency, and single-owner claims", () => {
  it("handles routine events with 1 $0 program and 0 model calls, deduplicates duplicate event delivery, and fails on exit-0 error JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p3-prog-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crewId = "crew/p3-prog";
    const crewDir = join(dir, "crews", crewSlug(crewId));
    const counterFile = join(dir, "program-effects.log");
    const okProgPath = "software/handle_ticket.py";
    const okProgSource = [
      "import json, sys",
      `with open(${JSON.stringify(counterFile)}, 'a') as f:`,
      "    f.write('effect\\n')",
      'print(json.dumps({"status": "ok", "summary": "Triaged routine ticket automatically"}))',
    ].join("\n");
    const errProgPath = "software/exit_zero_err.py";
    const errProgSource = [
      "import json",
      'print(json.dumps({"status": "error", "error": "upstream schema drift detected"}))',
    ].join("\n");
    mkdirSync(join(crewDir, "software"), { recursive: true });
    writeFileSync(join(crewDir, okProgPath), okProgSource, "utf8");
    writeFileSync(join(crewDir, errProgPath), errProgSource, "utf8");

    const crew = makeCrew(crewId, {
      fleet: {
        triggers: [{ id: "tr_ticket", kind: "event", label: "ticket.created" }],
        scripts: [
          {
            id: "prog_ticket",
            path: okProgPath,
            kind: "program",
            runsLast7d: 0,
            versionHash: computeProgramVersionHash(okProgSource),
            triggers: [{ kind: "event", topic: "ticket.created" }],
          },
          {
            id: "prog_err",
            path: errProgPath,
            kind: "program",
            runsLast7d: 0,
            versionHash: computeProgramVersionHash(errProgSource),
            triggers: [{ kind: "event", topic: "sync.failed_payload" }],
          },
        ],
        agents: [],
        actions: [],
      },
    });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-p3-test");
    const store = createRuntimeStore(join(dir, "runtime.json"));
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: fetch,
      skipContainerProbes: true,
    });
    cleanups.push(() => sandboxManager.disposeAll());

    let llmCalls = 0;
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus: createGlobalEventBus(),
      store,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      sandboxManager,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => 1_765_900_000_000,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => ({
        ...DEFAULT_ORG_MODEL,
        provider: "openai",
        mode: "api_key",
        model: "gpt-4o-mini",
      }),
      fetchImpl: async () => {
        llmCalls += 1;
        return openAiJson({
          type: "final",
          status: "progressed",
          action: "unexpected",
          summary: "no",
        });
      },
      allowLiveCli: false,
      orgId: "org_acme",
    });

    // 1. Deliver the exact same event TWICE -> 1 program effect, 0 model calls!
    const evt = {
      triggerKind: "event" as const,
      actor: "zendesk",
      topic: "ticket.created",
      eventId: "evt_ticket_501",
      entityKey: "ticket-501",
      payload: { ticketId: "ticket-501", category: "password_reset" },
    };
    const first = await daemon.tickCrew(crewId, evt);
    const second = await daemon.tickCrew(crewId, evt);
    expect(first?.outcome?.passed).toBe(true);
    expect(second).toBeNull();
    expect(llmCalls).toBe(0);
    const effectLines = readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
    expect(effectLines).toHaveLength(1);

    // 2. Exit-0 explicit error JSON MUST fail (status=error, consecutiveFailures=1, session passed=false)
    const errSession = await daemon.tickCrew(crewId, {
      triggerKind: "event",
      actor: "cron",
      topic: "sync.failed_payload",
      eventId: "evt_err_1",
      entityKey: "sync-1",
      payload: {},
    });
    expect(errSession?.outcome?.passed).toBe(false);
    expect(llmCalls).toBe(0);
    const directErr = await executeFleetProgram({
      crew,
      crewDir,
      program: {
        id: "prog_err",
        path: errProgPath,
        kind: "program",
        runsLast7d: 0,
        versionHash: computeProgramVersionHash(errProgSource),
        triggers: [{ kind: "event", topic: "sync.failed_payload" }],
      },
      sandboxManager,
      nowMs: () => 1_765_900_005_000,
      seq: 1,
      activeWorkItems: [],
    });
    expect(directErr.status).toBe("error");
    expect(directErr.updatedProgram.health?.consecutiveFailures).toBe(1);
  });

  it("resumes the exact accountable owner on judgment handoff with original item, earlier evidence, program output, and precise decision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p3-handoff-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crewId = "crew/p3-handoff";
    const crewDir = join(dir, "crews", crewSlug(crewId));
    const progPath = "software/refund_gate.py";
    const progSource = [
      "import json",
      "print(json.dumps({",
      '  "status": "needs_judgment",',
      '  "summary": "Refund #88 ($620) exceeds $500 auto-approval ceiling",',
      '  "decisionRequired": "Approve exception or request manager sign-off for VIP account acme-42",',
      '  "riskFlags": ["amount_gt_500", "repeat_claim_30d"],',
      '  "workItem": {',
      '    "id": "wi_refund_88",',
      '    "title": "Resolve VIP refund exception #88",',
      '    "evidence": ["Stripe invoice ch_88 = $620"]',
      "  }",
      "}))",
    ].join("\n");
    mkdirSync(join(crewDir, "software"), { recursive: true });
    writeFileSync(join(crewDir, progPath), progSource, "utf8");

    const now = 1_765_900_000_000;
    // Seed original WorkItem owned by "Refund Owner" with earlier evidence AND a higher-stage unrelated item
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_refund_88",
        title: "Resolve VIP refund exception #88",
        status: "investigating",
        entityKey: "wi_refund_88",
        ownerRole: "Refund Owner",
        evidence: ["Customer opened ticket #88 citing duplicate billing"],
      },
      now,
    );
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_unrelated_verifying",
        title: "Unrelated verifying task",
        status: "verifying",
        ownerRole: "Unrelated Verifier",
        priority: 5,
      },
      now,
    );
    savePersistentOwnerCheckpoint(crewDir, {
      entityKey: "wi_refund_88",
      ownerRole: "Refund Owner",
      ownerMode: "coder",
      workItemId: "wi_refund_88",
      summary: "Verified VIP SLA tier on account acme-42",
      nowMs: now,
    });

    // Write persistent fleet topology with multiple agents so routing proves exact owner selection!
    const topology: FleetTopology = {
      version: 1,
      strictRoster: false,
      agents: [
        {
          id: "general-observer",
          name: "General Observer",
          role: "Observes queues",
          specPath: "agents/general-observer.md",
          mode: "read_only",
          modelTier: "fast",
          allowedTools: ["work.list"],
          boundSkills: [],
          memoryPath: "memory/agents/general-observer.md",
          maxSteps: 10,
          status: "active",
        },
        {
          id: "refund-owner",
          name: "Refund Owner",
          role: "Owns refund exceptions end-to-end",
          specPath: "agents/refund-owner.md",
          mode: "coder",
          modelTier: "lead",
          allowedTools: ["work.list", "work.upsert"],
          boundSkills: [],
          memoryPath: "memory/agents/refund-owner.md",
          maxSteps: 12,
          status: "active",
        },
      ],
      routes: [
        {
          id: "r_sched",
          trigger: { kind: "schedule" },
          targetKind: "agent",
          targetId: "general-observer",
        },
        {
          id: "r_verify",
          trigger: { kind: "stage", stage: "verifying" },
          targetKind: "agent",
          targetId: "general-observer",
        },
      ],
    };
    writeFleetTopology(crewDir, topology);

    const crew = makeCrew(crewId, {
      fleet: {
        triggers: [{ id: "tr_ref", kind: "event", label: "refund.requested" }],
        scripts: [
          {
            id: "prog_ref",
            path: progPath,
            kind: "program",
            runsLast7d: 0,
            versionHash: computeProgramVersionHash(progSource),
            triggers: [{ kind: "event", topic: "refund.requested" }],
          },
        ],
        agents: [],
        actions: [],
        topology,
      },
    });
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-p3-handoff");
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: fetch,
      skipContainerProbes: true,
    });
    cleanups.push(() => sandboxManager.disposeAll());

    let capturedPrompt = "";
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus: createGlobalEventBus(),
      store: createRuntimeStore(join(dir, "runtime.json")),
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      sandboxManager,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => now + 1_000,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => ({
        ...DEFAULT_ORG_MODEL,
        provider: "openai",
        mode: "api_key",
        model: "gpt-4o-mini",
      }),
      fetchImpl: async (_url, init) => {
        capturedPrompt = String(init?.body ?? "");
        return openAiJson({
          type: "final",
          status: "progressed",
          action: "decided_refund_88",
          summary: "Escalated VIP refund #88 with owner context",
          nextCheckSeconds: 300,
        });
      },
      allowLiveCli: false,
    });

    const session = await daemon.tickCrew(crewId, {
      triggerKind: "event",
      actor: "stripe",
      topic: "refund.requested",
      entityKey: "wi_refund_88",
      payload: { refundId: "re_88", amountUsd: 620 },
    });

    // Routed directly to the accountable owner ("refund-owner"), NOT General Observer!
    expect(session?.activeAgentId).toBe("refund-owner");
    // Prompt includes original WorkItem, earlier evidence, owner checkpoint, full program output, and precise decision
    expect(capturedPrompt).toContain("wi_refund_88");
    expect(capturedPrompt).toContain("Customer opened ticket #88 citing duplicate billing");
    expect(capturedPrompt).toContain("Stripe invoice ch_88 = $620");
    expect(capturedPrompt).toContain("Verified VIP SLA tier on account acme-42");
    expect(capturedPrompt).toContain("amount_gt_500");
    expect(capturedPrompt).toContain(
      "Approve exception or request manager sign-off for VIP account acme-42",
    );
  });

  it("executes 4 independent items concurrently across 4 fleet slots via synchronization barrier while a 5th waits, and enforces single-owner claim when 2 workers race on 1 item", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p3-concurrency-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crewId = "crew/p3-slots";
    const crew = makeCrew(crewId);
    let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-p3-slots");
    const store = createRuntimeStore(join(dir, "runtime.json"));

    let activeNow = 0;
    let maxConcurrentObserved = 0;
    let fifthStartedBeforeBarrierReleased = false;
    let barrierReleased = false;
    let arrivedAtBarrier = 0;
    let releaseBarrier: () => void = () => undefined;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = () => {
        barrierReleased = true;
        resolve();
      };
    });

    const daemon = createCrewDaemon({
      dataDir: dir,
      bus: createGlobalEventBus(),
      store,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: vault,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => 1_765_900_000_000,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => ({
        ...DEFAULT_ORG_MODEL,
        provider: "openai",
        mode: "api_key",
        model: "gpt-4o-mini",
      }),
      maxConcurrentSlots: 4,
      allowLiveCli: false,
      metaLoopEveryNSessions: 99,
      fetchImpl: async (_url, init) => {
        const body = String(init?.body ?? "");
        const isFifth = body.includes("item-slot-5");
        if (isFifth && !barrierReleased) {
          fifthStartedBeforeBarrierReleased = true;
        }
        activeNow += 1;
        maxConcurrentObserved = Math.max(maxConcurrentObserved, activeNow);
        if (!isFifth) {
          arrivedAtBarrier += 1;
          if (arrivedAtBarrier === 4) {
            // Brief yield so item 5 has every chance to enter if the 4-slot cap were broken
            await new Promise((r) => setTimeout(r, 20));
            releaseBarrier();
          } else {
            await barrierPromise;
          }
        }
        activeNow -= 1;
        return openAiJson({
          type: "final",
          status: "progressed",
          action: "slot_done",
          summary: "Finished independent item",
          nextCheckSeconds: 300,
        });
      },
    });

    const itemJobs = [1, 2, 3, 4, 5].map((n) =>
      daemon.tickCrew(crewId, {
        triggerKind: "event",
        actor: "queue",
        topic: "job.assigned",
        eventId: `evt_slot_${n}`,
        entityKey: `item-slot-${n}`,
        payload: { jobId: `item-slot-${n}` },
      }),
    );

    const sessions = await Promise.all(itemJobs);
    expect(sessions.every((s) => s?.outcome?.passed === true)).toBe(true);
    // Synchronization barrier proves ALL 4 ran simultaneously, ceiling never exceeded 4, and 5th waited!
    expect(arrivedAtBarrier).toBe(4);
    expect(maxConcurrentObserved).toBe(4);
    expect(fifthStartedBeforeBarrierReleased).toBe(false);

    // --- Race 2 workers on ONE item via fleet.delegate -> strictly 1 owner wins, 2nd rejected cleanly ---
    const crewDir = join(dir, "crews", crewSlug(crewId));
    const now = 1_765_900_000_000;
    upsertBacklogItem(
      crewDir,
      { id: "wi_race_1", title: "Single-owner job", status: "executing", entityKey: "wi_race_1" },
      now,
    );
    const workerPool = createBackgroundWorkerPool(4);
    let seq = 0;
    const ctx: BuiltInToolContext = {
      runId: "run_race",
      crew,
      slug: crewSlug(crewId),
      crewDir,
      dataDir: dir,
      goalHeadline: "Single owner guarantee",
      isReplay: false,
      currentPlan: "",
      currentMemory: "",
      harnessFiles: [],
      specialistSpecs: [],
      fleetModels: { lead: "gpt-4o-mini", specialist: "gpt-4o-mini", fast: "gpt-4o-mini" },
      wiki: createOrgWiki(join(dir, "org-wiki")),
      wikiCaller: { teamIds: [] },
      store,
      workerPool,
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4o-mini" },
      apiKey: "sk-race",
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 25));
        return openAiJson({ type: "final", summary: "Completed owned work cleanly" });
      },
      allowLiveCli: false,
      nowMs: () => now,
      nextSeq: () => {
        seq += 1;
        return seq;
      },
      addCostUsd: () => undefined,
      delegationDepth: 0,
      recordEvent: () => undefined,
      recordArtifact: () => undefined,
      recordSpecialist: () => undefined,
    };

    const raceRes = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Race two coders on the exact same item",
      args: {
        specialists: [
          { role: "Owner Alpha", mode: "coder", entityKey: "wi_race_1", task: "Implement fix A" },
          { role: "Owner Beta", mode: "coder", entityKey: "wi_race_1", task: "Implement fix B" },
        ],
      },
    });
    expect(raceRes.handled).toBe(true);
    const results = raceRes.handled
      ? (
          raceRes.observation as {
            results: { role: string; completionStatus: string; output: string }[];
          }
        ).results
      : [];
    expect(results).toHaveLength(2);
    const completed = results.filter((r) => r.completionStatus === "completed");
    const rejected = results.filter(
      (r) => r.completionStatus === "failed" && r.output.includes("already owned by active worker"),
    );
    expect(completed).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(readPersistentOwnerState(crewDir, "wi_race_1")?.ownerRole).toBe(completed[0]?.role);

    // Abandoned claim recovery: expired lease is safely recovered by next owner
    const abandoned = store.tryClaimWorkItem(
      {
        crewId,
        itemKey: "wi_abandoned",
        ownerId: "crashed_worker_1",
        ownerRole: "Crashed Owner",
        claimedAtMs: now,
        leaseExpiresAtMs: now + 1_000,
        expectedRevision: 1,
      },
      now,
    );
    expect(abandoned.ok).toBe(true);
    const recovered = store.tryClaimWorkItem(
      {
        crewId,
        itemKey: "wi_abandoned",
        ownerId: "healthy_worker_2",
        ownerRole: "Recovered Owner",
        claimedAtMs: now + 5_000,
        leaseExpiresAtMs: now + 65_000,
        expectedRevision: 1,
      },
      now + 5_000,
    );
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.recoveredAbandoned).toBe(true);
      expect(recovered.claim.ownerRole).toBe("Recovered Owner");
    }
  });

  it("handles a coding revision-change case (reusing unchanged scopes, rejecting stale verification) and a noncoding human-decision case with zero unnecessary handoffs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p3-cases-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const now = 1_765_900_000_000;

    // --- Case 1: Coding job with changed revision (same owner fixes, no unnecessary handoff, no stale verification) ---
    {
      const crewDir = join(dir, "crews", "p3-coding");
      const created = upsertBacklogItem(
        crewDir,
        {
          id: "wi_code_pr9",
          title: "Fix retry jitter calculation",
          status: "executing",
          ownerRole: "Payments Feature Owner",
          entityKey: "wi_code_pr9",
          successCriteria: ["retry-unit-tests", "pr-notes"],
          currentRevisionFingerprint: "git_rev_1",
        },
        now,
      );
      expect(created.ok).toBe(true);
      savePersistentOwnerCheckpoint(crewDir, {
        entityKey: "wi_code_pr9",
        ownerRole: "Payments Feature Owner",
        ownerMode: "coder",
        workItemId: "wi_code_pr9",
        revisionFingerprint: "git_rev_1",
        summary: "Implemented jitter backoff on git_rev_1",
        nowMs: now,
      });
      recordWorkVerification(
        crewDir,
        {
          id: "wi_code_pr9",
          verifier: "Independent Verifier",
          verdict: "pass",
          summary: "Verified unit tests and PR notes on git_rev_1",
          provenance: "recorded",
          revisionFingerprint: "git_rev_1",
          verifiedScopes: ["retry-unit-tests", "pr-notes"],
        },
        now + 1_000,
      );

      // Material change in pr-notes creates git_rev_2 -> check optimistic revision + incremental freshness
      const afterRev1 = readBacklog(crewDir).find((i) => i.id === "wi_code_pr9");
      const conflict = upsertBacklogItem(
        crewDir,
        {
          id: "wi_code_pr9",
          title: "Fix retry jitter calculation",
          status: "verifying",
          expectedRevision: 999,
        },
        now + 2_000,
      );
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) {
        expect(conflict.error).toBe("revision_conflict");
      }

      const movedToRev2 = upsertBacklogItem(
        crewDir,
        {
          id: "wi_code_pr9",
          title: "Fix retry jitter calculation",
          status: "verifying",
          expectedRevision: afterRev1?.revision,
          currentRevisionFingerprint: "git_rev_2",
        },
        now + 2_000,
      );
      expect(movedToRev2.ok).toBe(true);

      const freshness = evaluateVerificationFreshness(
        readBacklog(crewDir).find((i) => i.id === "wi_code_pr9")?.verificationReceipts ?? [],
        { currentRevisionFingerprint: "git_rev_2", changedScopes: ["pr-notes"] },
      );
      expect(freshness.status).toBe("partial_stale");
      expect(freshness.reusableScopes).toEqual(["retry-unit-tests"]);
      expect(freshness.staleScopes).toEqual(["pr-notes"]);

      // Stale rev_1 pass CANNOT deliver rev_2
      const staleDeliver = recordWorkDelivery(
        crewDir,
        {
          id: "wi_code_pr9",
          kind: "github.createPullRequest",
          target: "acme/payments",
          summary: "PR on rev_2",
          provenance: "recorded",
          hostAttested: true,
          outboxKey: "outbox_pr9",
          markDelivered: true,
        },
        now + 3_000,
      );
      expect(staleDeliver.ok).toBe(false);

      // Re-verify affected scope on git_rev_2 -> SAME owner still intact, delivery succeeds!
      recordWorkVerification(
        crewDir,
        {
          id: "wi_code_pr9",
          verifier: "Independent Verifier",
          verdict: "pass",
          summary: "Re-verified pr-notes on git_rev_2; retry-unit-tests reused",
          provenance: "recorded",
          revisionFingerprint: "git_rev_2",
          verifiedScopes: ["retry-unit-tests", "pr-notes"],
        },
        now + 4_000,
      );
      const delivered = recordWorkDelivery(
        crewDir,
        {
          id: "wi_code_pr9",
          kind: "github.createPullRequest",
          target: "acme/payments",
          summary: "PR #9 opened on git_rev_2",
          url: "https://github.com/acme/payments/pull/9",
          provenance: "recorded",
          hostAttested: true,
          outboxKey: "outbox_pr9",
          markDelivered: true,
        },
        now + 5_000,
      );
      expect(delivered.ok).toBe(true);
      if (delivered.ok) {
        expect(delivered.item.ownerRole).toBe("Payments Feature Owner");
        expect(delivered.item.status).toBe("delivered");
      }
    }

    // --- Case 2: Noncoding job with human decision (single owner, approval -> host-attested delivery, zero handoffs) ---
    {
      const crewId = "crew/p3-noncoding";
      const crewDir = join(dir, "crews", crewSlug(crewId));
      const store = createRuntimeStore(join(dir, "noncoding-runtime.json"));
      const vault = createEncryptedHostVault(dir);
      vault.setNamed("slack", "xoxb-p3-noncoding");
      const crew = makeCrew(crewId, { autonomy: "propose" });

      const itemUp = upsertBacklogItem(
        crewDir,
        {
          id: "wi_refund_approval",
          title: "Send VIP credit confirmation to #billing-ops",
          status: "verifying",
          ownerRole: "Billing Specialist",
          entityKey: "wi_refund_approval",
          evidence: ["Account billing ledger verified"],
        },
        now,
      );
      expect(itemUp.ok).toBe(true);
      const rev = itemUp.ok ? itemUp.item.revision : 1;

      createPersistedApprovalRequest({
        store,
        secretVault: vault,
        itemId: "inb_noncoding_1",
        idempotencyKey: "idem_noncoding_1",
        runId: "run_nc_1",
        crewId,
        tool: "slack.postMessage",
        args: { channel: "C_BILLING", text: "Approved $620 VIP credit for acme-42" },
        requestedByActor: "Billing Specialist",
        workItemId: "wi_refund_approval",
        workItemRevision: rev,
        createdAtMs: now,
      });

      let slackPosts = 0;
      const execOut = await executeApprovedWrite({
        itemId: "inb_noncoding_1",
        crew,
        dataDir: dir,
        pendingWrites: new Map(),
        store,
        secretVault: vault,
        mcpServers: [],
        fetchImpl: async () => {
          slackPosts += 1;
          return Response.json({ ok: true, channel: "C_BILLING", ts: "1765900000.99" });
        },
        nowMs: () => now + 1_000,
        caller: { userId: "usr_admin", name: "Alex", role: "admin", teams: ["Operations"] },
      });
      expect(execOut?.hostAttested).toBe(true);
      expect(slackPosts).toBe(1);

      const delivered = recordWorkDelivery(
        crewDir,
        {
          id: "wi_refund_approval",
          kind: "slack.postMessage",
          target: "#billing-ops",
          summary: "Posted approved VIP credit notice",
          provenance: "recorded",
          hostAttested: true,
          outboxKey: execOut?.idempotencyKey,
          markDelivered: true,
        },
        now + 2_000,
      );
      expect(delivered.ok).toBe(true);
      if (delivered.ok) {
        expect(delivered.item.ownerRole).toBe("Billing Specialist");
        expect(delivered.item.status).toBe("delivered");
      }
    }
  });
});
