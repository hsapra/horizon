import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGlobalEventBus } from "@horizon/bus";
import {
  type Crew,
  type HorizonWorkbenchState,
  createInitialWorkbenchState,
  selectActionableWorkItems,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { readBacklog, recordWorkAttempt, upsertBacklogItem } from "./crew-backlog.js";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { createCrewDaemon } from "./daemon.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import { readPersistentOwnerState, savePersistentOwnerCheckpoint } from "./owner-continuity.js";
import { type BuiltInToolContext, executeBuiltInTool } from "./runner-tools.js";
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

function makeCrew(id: string): Crew {
  const base = createInitialWorkbenchState().crews[0];
  if (!base) {
    throw new Error("Missing fixture crew");
  }
  const { devEnvironment: _dev, ...rest } = base;
  return {
    ...rest,
    id,
    name: "Phase 1 Durable Crew",
    summary: "Verifies durable blocked/waiting state, dependency resumes, and owner continuity.",
    status: "active",
    autonomy: "guarded",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    nudges: [],
    guardrails: [],
    goal: {
      headline: "Complete active work items cleanly",
      kpiLabel: "Completion rate",
      currentLabel: "25%",
      targetLabel: "100%",
      progress: 0.25,
    },
    fleet: { triggers: [], scripts: [], agents: [], actions: [] },
  };
}

function openAiJson(payload: Record<string, unknown>): Response {
  return Response.json({
    choices: [{ message: { content: JSON.stringify(payload) } }],
  });
}

describe("Phase 1: Durable work state, restart-safe waits, owner survival, and exhausted study guard", () => {
  it("preserves blocked and waiting finals as passed=false with reason, dependency, due time, and requests missing evidence once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p1-blocked-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeCrew("crew/p1-blocked");
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const wiki = createOrgWiki(join(dir, "org-wiki"));
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("llm:openai", "sk-test-p1");
    const now = 1_765_900_000_000;

    const seeded = upsertBacklogItem(
      crewDir,
      {
        id: "wi_billing_audit",
        title: "Audit invoice reconciliation discrepancies",
        status: "investigating",
        ownerRole: "Finance Investigator",
        evidence: ["Found 4 mismatched invoices in Q4 ledger"],
      },
      now,
    );
    expect(seeded.ok).toBe(true);

    const makeBlockedFetch = (): typeof fetch => async (_url, init) => {
      const body = String(init?.body ?? "");
      if (body.includes("Inbox brief") || body.includes("proposedAction")) {
        return openAiJson({
          title: "Missing Q4 ERP export for billing audit",
          summary: "Need the Q4 ERP CSV export to reconcile the 4 mismatched invoices.",
          proposedAction: "Upload or grant read access to Q4 ERP export",
        });
      }
      return openAiJson({
        type: "final",
        status: "blocked",
        action: "await_erp_export",
        summary: "Blocked: Q4 ERP ledger export is missing",
        blocker: "Missing Q4 ERP ledger export",
        workItemId: "wi_billing_audit",
        missingEvidence: ["Q4 ERP ledger CSV export", "Settlement batch IDs"],
        nextCheckSeconds: 1800,
      });
    };

    const run1 = await executeCrewRun({
      runId: "sess_p1_block_1",
      crew,
      assignee: { name: "Alex", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => now,
      store,
      wiki,
      secretVault: vault,
      pendingWrites: new Map(),
      mcpServers: [],
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4o-mini" },
      fetchImpl: makeBlockedFetch(),
      allowLiveCli: false,
    });

    expect(run1.status).toBe("blocked");
    expect(run1.session.outcome?.passed).toBe(false);
    expect(run1.session.outcome?.status).toBe("blocked");
    expect(run1.blocker).toBe("Missing Q4 ERP ledger export");
    expect(run1.session.outcome?.blockedReason).toBe("Missing Q4 ERP ledger export");
    expect(run1.ownerRole).toBe("Finance Investigator");
    expect(run1.workItemId).toBe("wi_billing_audit");
    expect(run1.missingEvidence).toEqual(["Q4 ERP ledger CSV export", "Settlement batch IDs"]);
    expect(run1.createdInboxItems).toHaveLength(1);

    // Persisted onto BACKLOG.json with owner preserved
    const after1 = readBacklog(crewDir).find((i) => i.id === "wi_billing_audit");
    expect(after1?.status).toBe("blocked");
    expect(after1?.blocker).toBe("Missing Q4 ERP ledger export");
    expect(after1?.ownerRole).toBe("Finance Investigator");
    expect(after1?.missingEvidence).toEqual(["Q4 ERP ledger CSV export", "Settlement batch IDs"]);
    expect(after1?.missingEvidenceRequestedAt).toBeDefined();

    // Second blocked run with the exact same missingEvidence must NOT create a duplicate Inbox ask
    const run2 = await executeCrewRun({
      runId: "sess_p1_block_2",
      crew,
      assignee: { name: "Alex", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => now + 60_000,
      store,
      wiki,
      secretVault: vault,
      pendingWrites: new Map(),
      mcpServers: [],
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4o-mini" },
      fetchImpl: makeBlockedFetch(),
      allowLiveCli: false,
    });
    expect(run2.session.outcome?.passed).toBe(false);
    expect(run2.createdInboxItems).toHaveLength(0);
  });

  it("honors a 30-minute wait across daemon restart, ignores unrelated events, and resumes exactly once on duplicate dependency or due-time delivery", async () => {
    // --- Case A: 30m wait -> +2m -> restart -> unrelated event (0 calls) -> duplicate matching dependency (1 call) ---
    {
      const dir = mkdtempSync(join(tmpdir(), "horizon-p1-wait-dep-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const crew = makeCrew("crew/p1-wait-dep");
      let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
      const vault = createEncryptedHostVault(dir);
      vault.setNamed("llm:openai", "sk-test-p1");
      const wiki = createOrgWiki(join(dir, "org-wiki"));

      let clock = 1_765_900_000_000;
      let llmCalls = 0;
      const mockFetch: typeof fetch = async () => {
        llmCalls += 1;
        if (llmCalls === 1) {
          return openAiJson({
            type: "final",
            status: "waiting",
            action: "await_warehouse_sync",
            summary: "Waiting 30 minutes for warehouse.export.completed",
            waitingOn: "warehouse.export.completed",
            waitingDependency: "warehouse.export.completed",
            nextCheckSeconds: 1800,
          });
        }
        return openAiJson({
          type: "final",
          status: "progressed",
          action: "processed_warehouse_export",
          summary: "Consumed warehouse export and updated metrics.",
          nextCheckSeconds: 120,
        });
      };

      const makeDaemon = () =>
        createCrewDaemon({
          dataDir: dir,
          bus: createGlobalEventBus(),
          store: createRuntimeStore(join(dir, "runtime-state.json")),
          wiki,
          secretVault: vault,
          pendingWrites: new Map(),
          getMcpServers: () => [],
          nowMs: () => clock,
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
          fetchImpl: mockFetch,
          allowLiveCli: false,
          metaLoopEveryNSessions: 99,
        });

      const daemon1 = makeDaemon();
      const s1 = await daemon1.tickCrew(crew.id);
      expect(s1?.outcome?.passed).toBe(false);
      expect(s1?.outcome?.status).toBe("waiting");
      expect(s1?.outcome?.dueAtMs).toBe(clock + 1_800_000);
      expect(llmCalls).toBe(1);
      daemon1.stop();

      // Advance 2 minutes and restart daemon from persisted disk RuntimeStore
      clock += 120_000;
      const daemon2 = makeDaemon();
      cleanups.push(() => daemon2.stop());
      daemon2.start();

      // Deliver unrelated event + scheduled tick while still waiting -> 0 new model calls!
      const ignoredEvt = await daemon2.tickCrew(crew.id, {
        triggerKind: "event",
        actor: "github",
        topic: "github.star.created",
        payload: { repo: "unrelated/repo" },
      });
      const earlyTick = await daemon2.tickCrew(crew.id);
      expect(ignoredEvt).toBeNull();
      expect(earlyTick).toBeNull();
      expect(llmCalls).toBe(1);

      // Deliver matching dependency TWICE (duplicate delivery) -> resumes EXACTLY ONCE!
      const depEvent = {
        triggerKind: "event" as const,
        actor: "warehouse",
        topic: "warehouse.export.completed",
        eventId: "evt_wh_batch_99",
        payload: { batchId: "batch_99" },
      };
      const [res1, res2] = await Promise.all([
        daemon2.tickCrew(crew.id, depEvent),
        daemon2.tickCrew(crew.id, depEvent),
      ]);
      const res3 = await daemon2.tickCrew(crew.id, depEvent);
      expect([res1, res2, res3].filter(Boolean)).toHaveLength(1);
      expect(llmCalls).toBe(2);
    }

    // --- Case B: 30m wait -> +2m -> restart -> advance to 30m due time -> duplicate due wake (1 call) ---
    {
      const dir = mkdtempSync(join(tmpdir(), "horizon-p1-wait-due-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

      const crew = makeCrew("crew/p1-wait-due");
      let state: HorizonWorkbenchState = { ...createInitialWorkbenchState(), crews: [crew] };
      const vault = createEncryptedHostVault(dir);
      vault.setNamed("llm:openai", "sk-test-p1");
      const wiki = createOrgWiki(join(dir, "org-wiki"));

      let clock = 1_765_900_000_000;
      let llmCalls = 0;
      const mockFetch: typeof fetch = async () => {
        llmCalls += 1;
        if (llmCalls === 1) {
          return openAiJson({
            type: "final",
            status: "waiting",
            action: "wait_30m_retry",
            summary: "Waiting 30 minutes before checking upstream status",
            waitingOn: "upstream.job.done",
            nextCheckSeconds: 1800,
          });
        }
        return openAiJson({
          type: "final",
          status: "progressed",
          action: "due_retry_completed",
          summary: "Resumed on due retry and verified upstream job.",
          nextCheckSeconds: 120,
        });
      };

      const makeDaemon = () =>
        createCrewDaemon({
          dataDir: dir,
          bus: createGlobalEventBus(),
          store: createRuntimeStore(join(dir, "runtime-state.json")),
          wiki,
          secretVault: vault,
          pendingWrites: new Map(),
          getMcpServers: () => [],
          nowMs: () => clock,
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
          fetchImpl: mockFetch,
          allowLiveCli: false,
          metaLoopEveryNSessions: 99,
        });

      const d1 = makeDaemon();
      await d1.tickCrew(crew.id);
      expect(llmCalls).toBe(1);
      d1.stop();

      // +2m after restart: still waiting
      clock += 120_000;
      const d2 = makeDaemon();
      cleanups.push(() => d2.stop());
      expect(await d2.tickCrew(crew.id)).toBeNull();
      expect(llmCalls).toBe(1);

      // Advance remaining 28m to exact 30m due time and fire duplicate due ticks!
      clock += 1_680_000;
      const [due1, due2] = await Promise.all([d2.tickCrew(crew.id), d2.tickCrew(crew.id)]);
      const due3 = await d2.tickCrew(crew.id);
      expect([due1, due2, due3].filter(Boolean)).toHaveLength(1);
      expect(llmCalls).toBe(2);
    }
  });

  it("preserves deliverable owner and earlier evidence across BACKLOG.json roundtrip and a read-only worker review", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p1-owner-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const crew = makeCrew("crew/p1-owner");
    const crewDir = join(dir, "crews", "p1-owner");
    mkdirSync(crewDir, { recursive: true });
    const now = 1_765_900_000_000;

    const up = upsertBacklogItem(
      crewDir,
      {
        id: "wi_checkout_fix",
        title: "Fix idempotency key on checkout webhook",
        status: "verifying",
        entityKey: "wi_checkout_fix",
        ownerRole: "Checkout Feature Owner",
        evidence: ["Integration test confirmed single charge on duplicate webhook"],
        verificationReceipt: {
          verifier: "Independent Verifier",
          verdict: "pass",
          summary: "Verified rev_abc123",
          provenance: "recorded",
          recordedAt: new Date(now).toISOString(),
          revisionFingerprint: "rev_abc123",
          verifiedScopes: ["checkout-tests"],
        },
      },
      now,
    );
    expect(up.ok).toBe(true);

    savePersistentOwnerCheckpoint(crewDir, {
      entityKey: "wi_checkout_fix",
      ownerRole: "Checkout Feature Owner",
      ownerMode: "coder",
      workItemId: "wi_checkout_fix",
      revisionFingerprint: "rev_abc123",
      summary: "Implemented webhook dedupe key and ran integration suite",
      nowMs: now,
    });

    // Run a real delegated read_only reviewer worker on the SAME entityKey
    let seq = 0;
    const ctx: BuiltInToolContext = {
      runId: "run_p1_review",
      crew,
      slug: "p1-owner",
      crewDir,
      dataDir: dir,
      goalHeadline: "Keep checkout reliable",
      isReplay: false,
      currentPlan: "",
      currentMemory: "",
      harnessFiles: [],
      specialistSpecs: [],
      fleetModels: { lead: "gpt-4o-mini", specialist: "gpt-4o-mini", fast: "gpt-4o-mini" },
      wiki: createOrgWiki(join(dir, "org-wiki")),
      wikiCaller: { teamIds: [] },
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4o-mini" },
      apiKey: "sk-test-p1",
      fetchImpl: async () =>
        openAiJson({
          type: "final",
          summary: "Read-only architecture review complete; no issues found.",
          findings: ["Dedupe key format is clean"],
        }),
      allowLiveCli: false,
      nowMs: () => now + 5_000,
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

    const reviewRes = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Perform read-only review",
      args: {
        specialists: [
          {
            role: "Read-Only Architecture Reviewer",
            mode: "read_only",
            entityKey: "wi_checkout_fix",
            task: "Review checkout dedupe implementation without modifying code.",
          },
        ],
      },
    });
    expect(reviewRes.handled).toBe(true);

    // Also ensure upserting without allowOwnerTransfer never displaces owner
    const reviewUpsert = upsertBacklogItem(
      crewDir,
      {
        id: "wi_checkout_fix",
        title: "Fix idempotency key on checkout webhook",
        status: "verifying",
        ownerRole: "Read-Only Architecture Reviewer",
        evidence: ["Architecture reviewer checked diff"],
      },
      now + 6_000,
    );
    expect(reviewUpsert.ok).toBe(true);

    const reloaded = readBacklog(crewDir).find((i) => i.id === "wi_checkout_fix");
    expect(reloaded?.ownerRole).toBe("Checkout Feature Owner");
    expect(reloaded?.evidence).toContain(
      "Integration test confirmed single charge on duplicate webhook",
    );
    expect(reloaded?.verificationReceipts[0]?.revisionFingerprint).toBe("rev_abc123");
    expect(reloaded?.verificationReceipts[0]?.verifiedScopes).toEqual(["checkout-tests"]);

    const ownerState = readPersistentOwnerState(crewDir, "wi_checkout_fix");
    expect(ownerState?.ownerRole).toBe("Checkout Feature Owner");
    expect(ownerState?.ownerMode).toBe("coder");
    expect(ownerState?.lastOutcomeSummary).toContain("Implemented webhook dedupe key");
    expect(ownerState?.reviewNotes?.length).toBeGreaterThan(0);
    expect(ownerState?.reviewNotes?.[0]?.reviewerRole).toBe("Read-Only Architecture Reviewer");
  });

  it("blocks repeating an exhausted research study without changed hypothesis, input, or evidence and enforces due waiting selection", () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p1-exhausted-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const crewDir = join(dir, "crews", "p1-research");
    const now = 1_765_900_000_000;

    // 1. Seed a research item and exhaust it with two inconclusive attempts
    const created = upsertBacklogItem(
      crewDir,
      {
        id: "wi_study_1",
        title: "Investigate enterprise churn spike in EU",
        status: "investigating",
        hypothesis: "EU churn rose due to VAT invoice formatting",
        evidence: ["Support ticket count up 12% in Germany"],
      },
      now,
    );
    expect(created.ok).toBe(true);
    expect(
      recordWorkAttempt(
        crewDir,
        {
          id: "wi_study_1",
          summary: "Checked VAT ticket tags; sample too small",
          outcome: "inconclusive",
        },
        now + 1_000,
      ).ok,
    ).toBe(true);
    const secondAttempt = recordWorkAttempt(
      crewDir,
      {
        id: "wi_study_1",
        summary: "Re-checked invoice logs; still inconclusive",
        outcome: "inconclusive",
      },
      now + 2_000,
    );
    expect(secondAttempt.ok).toBe(true);
    if (secondAttempt.ok) {
      expect(secondAttempt.item.researchExhausted).toBe(true);
    }

    // 2. Repeating the same exhausted study (by ID, by duplicate hypothesis under a new title, or another inconclusive attempt) MUST fail and create NO new item!
    const repeatSameId = upsertBacklogItem(
      crewDir,
      {
        id: "wi_study_1",
        title: "Investigate enterprise churn spike in EU",
        status: "investigating",
        hypothesis: "EU churn rose due to VAT invoice formatting",
      },
      now + 3_000,
    );
    expect(repeatSameId.ok).toBe(false);
    if (!repeatSameId.ok) {
      expect(repeatSameId.error).toBe("research_exhausted_requires_new_evidence");
    }

    const repeatDuplicateTitle = upsertBacklogItem(
      crewDir,
      {
        title: "Fresh study on EU enterprise churn",
        status: "investigating",
        hypothesis: "EU churn rose due to VAT invoice formatting",
      },
      now + 4_000,
    );
    expect(repeatDuplicateTitle.ok).toBe(false);
    expect(readBacklog(crewDir)).toHaveLength(1);

    const repeatAttempt = recordWorkAttempt(
      crewDir,
      { id: "wi_study_1", summary: "Trying same query again", outcome: "inconclusive" },
      now + 5_000,
    );
    expect(repeatAttempt.ok).toBe(false);

    // 3. Providing genuinely new evidence unlocks investigating cleanly!
    const unlocked = upsertBacklogItem(
      crewDir,
      {
        id: "wi_study_1",
        title: "Investigate enterprise churn spike in EU",
        status: "investigating",
        newEvidence: ["Payment processor logs show 43% SEPA decline rate starting Dec 10"],
      },
      now + 6_000,
    );
    expect(unlocked.ok).toBe(true);
    if (unlocked.ok) {
      expect(unlocked.item.researchExhausted).toBeUndefined();
      expect(unlocked.item.researchAttempts).toBe(0);
    }

    // 4. Waiting item is non-actionable before wakeAtMs and actionable at wakeAtMs
    const waitingUp = upsertBacklogItem(
      crewDir,
      {
        id: "wi_wait_1",
        title: "Wait for partner API activation",
        status: "waiting",
        waitingDependency: "partner.api.ready",
        wakeAtMs: now + 1_800_000,
      },
      now + 7_000,
    );
    expect(waitingUp.ok).toBe(true);
    const items = readBacklog(crewDir).filter((i) => i.id === "wi_wait_1");
    expect(selectActionableWorkItems(items, 5, now + 120_000)).toHaveLength(0);
    expect(selectActionableWorkItems(items, 5, now + 1_800_000)).toHaveLength(1);
  });
});
