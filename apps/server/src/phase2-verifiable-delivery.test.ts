import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Crew, createInitialWorkbenchState, validateWorkItemTransition } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import {
  readBacklog,
  recordWorkDelivery,
  recordWorkVerification,
  upsertBacklogItem,
} from "./crew-backlog.js";
import { executeCrewRun } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import {
  ApprovalExecutionError,
  createPersistedApprovalRequest,
  executeApprovedWrite,
} from "./runner-connectors.js";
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
    name: "Phase 2 Delivery Crew",
    summary: "Verifies immutable approval persistence, reconciliation, and host-attested delivery.",
    status: "active",
    autonomy: "propose",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    nudges: [],
    guardrails: ["Ask Inbox before posting externally"],
    goal: {
      headline: "Deliver verified external updates",
      kpiLabel: "Verified deliveries",
      currentLabel: "0",
      targetLabel: "10",
      progress: 0.1,
    },
    access: {
      ...base.access,
      sharedTeams: ["Operations"],
      serviceConnectors: ["Slack"],
    },
    fleet: { triggers: [], scripts: [], agents: [], actions: [] },
    ...overrides,
  };
}

describe("Phase 2: Verifiable approval, crash reconciliation, and host-attested delivery", () => {
  it("executes an approved write 0 times before approval, 1 time after approval, and still 1 time across simultaneous/sequential retries and server restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p2-approval-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let externalEffects = 0;
    let now = 1_765_900_000_000;
    const stubFetch: typeof fetch = async (url, init) => {
      const href = String(url);
      if (href.includes("slack.com/api/chat.postMessage")) {
        // Introduce tiny async delay so simultaneous Promise.all approval requests truly race the lock!
        await new Promise((r) => setTimeout(r, 15));
        externalEffects += 1;
        return Response.json({ ok: true, channel: "C_OPS", ts: `1765900000.${externalEffects}` });
      }
      const body = String(init?.body ?? "");
      if (body.includes("Inbox brief") || body.includes("proposedAction")) {
        return openAiJson({
          title: "Approve incident notice to #ops",
          summary: "Post incident status #77 to #ops",
          proposedAction: "Send Slack post to C_OPS",
        });
      }
      if (body.includes("Tool result (slack.postMessage)")) {
        return openAiJson({
          type: "final",
          status: "waiting",
          action: "await_approval",
          summary: "Queued Slack write for approval",
          waitingOn: "inbox_approval",
          nextCheckSeconds: 1800,
        });
      }
      return openAiJson({
        type: "tool_call",
        tool: "slack.postMessage",
        args: { channel: "C_OPS", text: "Incident #77 mitigated", token: "should-be-stripped" },
        reason: "Post incident mitigation notice",
      });
    };

    const cp1 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => now,
      fetchImpl: stubFetch,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
    });
    const base1 = await cp1.listen(0, "127.0.0.1");
    const adminToken = cp1.adminToken;
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    await fetch(`${base1}/api/org/setup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ orgName: "Acme Ops", adminName: "Alex" }),
    });
    cp1.secretVault.setNamed("llm:openai", "sk-p2-test");
    cp1.secretVault.setNamed("slack", "xoxb-p2-secret-value");
    await fetch(`${base1}/api/models/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4o-mini",
        apiKey: "sk-p2-test",
      }),
    });

    const crew = makeCrew("crew/p2-approve");
    await fetch(`${base1}/api/crews`, {
      method: "POST",
      headers,
      body: JSON.stringify({ crew }),
    });

    await cp1.daemon.tickCrew(crew.id);
    const openItem = cp1
      .getState()
      .inbox.find((i) => i.crewId === crew.id && i.category === "approval" && i.status === "open");
    expect(openItem).toBeDefined();
    if (!openItem) {
      throw new Error("Expected open approval item");
    }
    const approvalItemId = openItem.id;
    expect(externalEffects).toBe(0);

    // Verify secrets NEVER leaked into persisted runtime-state.json or approval/outbox records
    const rawRuntimeState = readFileSync(join(dir, "runtime-state.json"), "utf8");
    expect(rawRuntimeState).not.toContain("xoxb-p2-secret-value");
    const parsedRuntime = JSON.parse(rawRuntimeState) as {
      approvals?: Record<string, unknown>;
      outbox?: Record<string, unknown>;
    };
    expect(JSON.stringify(parsedRuntime.approvals ?? {})).not.toContain("should-be-stripped");
    expect(JSON.stringify(parsedRuntime.outbox ?? {})).not.toContain("should-be-stripped");

    // Restart server BEFORE approval
    await cp1.close();
    now += 30_000;

    const cp2 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => now,
      fetchImpl: stubFetch,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
      adminToken,
    });
    cleanups.push(() => cp2.close());
    const base2 = await cp2.listen(0, "127.0.0.1");

    // Simultaneous retries race on approval -> STILL executes external connector EXACTLY ONCE!
    const [r1, r2, r3] = await Promise.all([
      fetch(`${base2}/api/inbox/${encodeURIComponent(approvalItemId)}/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      }),
      fetch(`${base2}/api/inbox/${encodeURIComponent(approvalItemId)}/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      }),
      fetch(`${base2}/api/inbox/${encodeURIComponent(approvalItemId)}/resolve`, {
        method: "POST",
        headers,
        body: JSON.stringify({ decision: "approve" }),
      }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(200);
    expect(externalEffects).toBe(1);

    // Sequential retry after restart -> STILL 1 external effect!
    const cp3 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => now + 60_000,
      fetchImpl: stubFetch,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
      adminToken,
    });
    cleanups.push(() => cp3.close());
    const base3 = await cp3.listen(0, "127.0.0.1");
    const r4 = await fetch(`${base3}/api/inbox/${encodeURIComponent(approvalItemId)}/resolve`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision: "approve" }),
    });
    expect(r4.status).toBe(200);
    expect(externalEffects).toBe(1);
  });

  it("rejects denial, revocation, tampered payload digest, expired scope, unauthorized actor, changed item revision, and missing historical payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p2-guards-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    let externalEffects = 0;
    let now = 1_765_900_000_000;
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("slack", "xoxb-p2-guards");
    const crew = makeCrew("crew/p2-guards");
    const crewDir = join(dir, "crews", crewSlug(crew.id));

    upsertBacklogItem(
      crewDir,
      { id: "wi_rev_check", title: "Send vendor notice", status: "executing" },
      now,
    );

    const stubFetch: typeof fetch = async () => {
      externalEffects += 1;
      return Response.json({ ok: true, channel: "C_OPS", ts: "1765900000.1" });
    };

    const runApprove = (
      itemId: string,
      extra: Partial<Parameters<typeof executeApprovedWrite>[0]> = {},
    ) =>
      executeApprovedWrite({
        itemId,
        crew,
        dataDir: dir,
        pendingWrites: new Map(),
        store,
        secretVault: vault,
        mcpServers: [],
        fetchImpl: stubFetch,
        nowMs: () => now,
        requirePersistedPayload: true,
        caller: { userId: "usr_admin", name: "Alex", role: "admin", teams: ["Operations"] },
        ...extra,
      });

    // 1. Missing historical payload -> 409 missing_approval_payload
    await expect(runApprove("inb_historical_missing")).rejects.toMatchObject({
      httpStatus: 409,
      code: "missing_approval_payload",
    });

    // 2. Denied approval -> cannot execute later
    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_denied",
      idempotencyKey: "idem_denied",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "Denied" },
      requestedByActor: "Lead",
      createdAtMs: now,
    });
    store.updateApprovalStatus("inb_denied", { status: "rejected", resolvedAtMs: now + 100 });
    await expect(runApprove("inb_denied")).rejects.toMatchObject({
      httpStatus: 409,
      code: "approval_rejected",
    });

    // 3. Revoked approval -> cannot execute
    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_revoked",
      idempotencyKey: "idem_revoked",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "Revoked" },
      requestedByActor: "Lead",
      createdAtMs: now,
    });
    store.updateApprovalStatus("inb_revoked", { status: "revoked", resolvedAtMs: now + 100 });
    await expect(runApprove("inb_revoked")).rejects.toMatchObject({
      httpStatus: 409,
      code: "approval_revoked",
    });

    // 4. Changed payload digest -> rejected
    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_digest",
      idempotencyKey: "idem_digest",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "Original" },
      requestedByActor: "Lead",
      createdAtMs: now,
    });
    await expect(
      runApprove("inb_digest", { expectedPayloadDigest: "0000tampered_digest" }),
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: "payload_digest_mismatch",
    });

    // 5. Expired scope -> 410 approval_scope_expired
    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_expired",
      idempotencyKey: "idem_expired",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "Expired" },
      requestedByActor: "Lead",
      createdAtMs: now,
      expiresAtMs: now + 1_000,
    });
    now += 5_000;
    await expect(runApprove("inb_expired")).rejects.toMatchObject({
      httpStatus: 410,
      code: "approval_scope_expired",
    });

    // 6. Unauthorized actor (wrong role, wrong personal scope user, wrong team)
    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_personal",
      idempotencyKey: "idem_personal",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "Personal scoped" },
      requestedByActor: "Lead",
      scope: "personal",
      scopedUserId: "usr_owner",
      allowedRoles: ["admin", "builder"],
      allowedTeams: ["Operations"],
      createdAtMs: now,
    });
    await expect(
      runApprove("inb_personal", {
        caller: { userId: "usr_other", name: "Other", role: "admin", teams: ["Operations"] },
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "unauthorized_actor" });

    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_team",
      idempotencyKey: "idem_team",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "Team scoped" },
      requestedByActor: "Lead",
      allowedRoles: ["admin", "builder"],
      allowedTeams: ["Operations"],
      createdAtMs: now,
    });
    await expect(
      runApprove("inb_team", {
        caller: { userId: "usr_member", name: "Viewer", role: "member", teams: ["Operations"] },
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "unauthorized_actor" });
    await expect(
      runApprove("inb_team", {
        caller: { userId: "usr_sales", name: "Sales Builder", role: "builder", teams: ["Sales"] },
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: "unauthorized_team_scope" });

    // 7. WorkItem revision changed after approval proposed -> 409 work_item_revision_changed
    createPersistedApprovalRequest({
      store,
      secretVault: vault,
      itemId: "inb_rev",
      idempotencyKey: "idem_rev",
      runId: "run_1",
      crewId: crew.id,
      tool: "slack.postMessage",
      args: { channel: "C_OPS", text: "For rev 1" },
      requestedByActor: "Lead",
      workItemId: "wi_rev_check",
      workItemRevision: 1,
      createdAtMs: now,
    });
    upsertBacklogItem(
      crewDir,
      { id: "wi_rev_check", title: "Send vendor notice", status: "verifying" },
      now + 100,
    );
    await expect(runApprove("inb_rev")).rejects.toMatchObject({
      httpStatus: 409,
      code: "work_item_revision_changed",
    });

    // Zero external calls occurred across ALL rejected attempts!
    expect(externalEffects).toBe(0);
  });

  it("reconciles a crash after external success without a second write, and leaves visibly uncertain when lookup is impossible", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p2-crash-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const now = 1_765_900_000_000;
    const crew = makeCrew("crew/p2-crash");
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("slack", "xoxb-p2-crash");

    // --- Subcase A: Crash after external write succeeded -> lookup confirms -> reconciled with 1 total write ---
    {
      const storePath = join(dir, "runtime-a.json");
      const realStore = createRuntimeStore(storePath);
      let externalPosts = 0;

      createPersistedApprovalRequest({
        store: realStore,
        secretVault: vault,
        itemId: "inb_crash_a",
        idempotencyKey: "idem_crash_a",
        runId: "run_crash",
        crewId: crew.id,
        tool: "slack.postMessage",
        args: { channel: "C_OPS", text: "Post once even across crash" },
        requestedByActor: "Lead",
        createdAtMs: now,
      });

      // Wrap store to simulate process crash right when persisting the final `"sent"` receipt
      const crashingStore = {
        ...realStore,
        saveOutbox(record: Parameters<typeof realStore.saveOutbox>[0]) {
          if (record.status === "sent") {
            throw new Error("SIMULATED_CRASH_BEFORE_LOCAL_RECEIPT");
          }
          realStore.saveOutbox(record);
        },
      };

      await expect(
        executeApprovedWrite({
          itemId: "inb_crash_a",
          crew,
          pendingWrites: new Map(),
          store: crashingStore,
          secretVault: vault,
          mcpServers: [],
          fetchImpl: async () => {
            externalPosts += 1;
            return Response.json({ ok: true, channel: "C_OPS", ts: "1765900000.555" });
          },
          nowMs: () => now,
        }),
      ).rejects.toThrow("SIMULATED_CRASH_BEFORE_LOCAL_RECEIPT");
      expect(externalPosts).toBe(1);

      // Process restarts cleanly with disk store and reconciliation lookup enabled
      const recoveredStore = createRuntimeStore(storePath);
      const outcome = await executeApprovedWrite({
        itemId: "inb_crash_a",
        crew,
        pendingWrites: new Map(),
        store: recoveredStore,
        secretVault: vault,
        mcpServers: [],
        fetchImpl: async () => {
          externalPosts += 1;
          return Response.json({ ok: true, channel: "C_OPS", ts: "SHOULD_NOT_SEND_TWICE" });
        },
        nowMs: () => now + 5_000,
        reconcileWrite: async ({ idempotencyKey }) => {
          expect(idempotencyKey).toBe("idem_crash_a");
          return {
            found: true,
            externalReceiptId: "1765900000.555",
            result: { ok: true, channel: "C_OPS", ts: "1765900000.555" },
          };
        },
      });
      expect(outcome?.reconciled).toBe(true);
      expect(outcome?.hostAttested).toBe(true);
      expect(externalPosts).toBe(1); // ZERO second write!
      expect(recoveredStore.getOutbox("idem_crash_a")?.status).toBe("sent");
      expect(recoveredStore.getApprovalRequest("inb_crash_a")?.status).toBe("executed");
    }

    // --- Subcase B: Crash after external write succeeded -> lookup IMPOSSIBLE -> visibly uncertain_reconcile, 0 second write ---
    {
      const storePath = join(dir, "runtime-b.json");
      const realStore = createRuntimeStore(storePath);
      let externalPosts = 0;

      createPersistedApprovalRequest({
        store: realStore,
        secretVault: vault,
        itemId: "inb_crash_b",
        idempotencyKey: "idem_crash_b",
        runId: "run_crash_b",
        crewId: crew.id,
        tool: "slack.postMessage",
        args: { channel: "C_OPS", text: "Uncertain without lookup" },
        requestedByActor: "Lead",
        createdAtMs: now,
      });

      const crashingStore = {
        ...realStore,
        saveOutbox(record: Parameters<typeof realStore.saveOutbox>[0]) {
          if (record.status === "sent") {
            throw new Error("SIMULATED_CRASH_BEFORE_LOCAL_RECEIPT");
          }
          realStore.saveOutbox(record);
        },
      };

      await expect(
        executeApprovedWrite({
          itemId: "inb_crash_b",
          crew,
          pendingWrites: new Map(),
          store: crashingStore,
          secretVault: vault,
          mcpServers: [],
          fetchImpl: async () => {
            externalPosts += 1;
            return Response.json({ ok: true, channel: "C_OPS", ts: "1765900000.777" });
          },
          nowMs: () => now,
        }),
      ).rejects.toThrow("SIMULATED_CRASH_BEFORE_LOCAL_RECEIPT");
      expect(externalPosts).toBe(1);

      const recoveredStore = createRuntimeStore(storePath);
      let errCaught: unknown;
      try {
        await executeApprovedWrite({
          itemId: "inb_crash_b",
          crew,
          pendingWrites: new Map(),
          store: recoveredStore,
          secretVault: vault,
          mcpServers: [],
          fetchImpl: async () => {
            externalPosts += 1;
            return Response.json({ ok: true });
          },
          nowMs: () => now + 5_000,
        });
      } catch (e) {
        errCaught = e;
      }
      expect(errCaught).toBeInstanceOf(ApprovalExecutionError);
      expect((errCaught as ApprovalExecutionError).code).toBe("uncertain_external_outcome");
      expect(externalPosts).toBe(1); // ZERO second write!
      expect(recoveredStore.getOutbox("idem_crash_b")?.status).toBe("uncertain_reconcile");
      expect(recoveredStore.getApprovalRequest("inb_crash_b")?.status).toBe("uncertain_reconcile");
    }
  });

  it("enforces revision-bound verification, keeps observable deliveries in measuring, and blocks dry-run / URL-only / unbacked delivery claims", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-p2-verify-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const crewDir = join(dir, "crews", "p2-verify");
    const now = 1_765_900_000_000;

    // 1. Bare prUrl cannot complete delivery
    const urlOnly = validateWorkItemTransition({
      nextStatus: "delivered",
      nextPrUrl: "https://github.com/acme/app/pull/42",
      policy: { requireLiveDeliveryReceipt: true, requireIndependentVerification: false },
    });
    expect(urlOnly.ok).toBe(false);
    if (!urlOnly.ok) {
      expect(urlOnly.error).toBe("delivery_receipt_required");
    }

    // 2. Stale verification from rev_1 CANNOT complete rev_2
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_obs_1",
        title: "Roll out retry jitter patch",
        status: "verifying",
        successCriteria: ["unit-tests", "latency-check"],
        requiresObservation: true,
        currentRevisionFingerprint: "rev_1",
      },
      now,
    );
    recordWorkVerification(
      crewDir,
      {
        id: "wi_obs_1",
        verifier: "Independent Verifier",
        verdict: "pass",
        summary: "Passed on rev_1",
        provenance: "recorded",
        revisionFingerprint: "rev_1",
        verifiedScopes: ["unit-tests", "latency-check"],
      },
      now + 1_000,
    );
    // Code changes -> rev_2
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_obs_1",
        title: "Roll out retry jitter patch",
        status: "verifying",
        currentRevisionFingerprint: "rev_2",
      },
      now + 2_000,
    );

    const staleDeliveryAttempt = recordWorkDelivery(
      crewDir,
      {
        id: "wi_obs_1",
        kind: "github.createPullRequest",
        target: "acme/app",
        summary: "Opened PR on rev_2",
        provenance: "recorded",
        hostAttested: true,
        outboxKey: "outbox_rev2",
        markDelivered: true,
      },
      now + 3_000,
    );
    expect(staleDeliveryAttempt.ok).toBe(false);
    if (!staleDeliveryAttempt.ok) {
      expect(staleDeliveryAttempt.error).toContain("stale verification");
    }

    // Re-verify against rev_2 -> delivery succeeds and stays in `measuring` because requiresObservation=true!
    recordWorkVerification(
      crewDir,
      {
        id: "wi_obs_1",
        verifier: "Independent Verifier",
        verdict: "pass",
        summary: "Passed on rev_2",
        provenance: "recorded",
        revisionFingerprint: "rev_2",
        verifiedScopes: ["unit-tests", "latency-check"],
      },
      now + 4_000,
    );
    const freshDelivery = recordWorkDelivery(
      crewDir,
      {
        id: "wi_obs_1",
        kind: "github.createPullRequest",
        target: "acme/app",
        summary: "Opened PR on rev_2",
        provenance: "recorded",
        hostAttested: true,
        outboxKey: "outbox_rev2",
        markDelivered: true,
      },
      now + 5_000,
    );
    expect(freshDelivery.ok).toBe(true);
    if (freshDelivery.ok) {
      expect(freshDelivery.item.status).toBe("measuring");
    }

    // Cannot mark `completed` while requiresObservation=true without measuredOutcome
    const prematureComplete = upsertBacklogItem(
      crewDir,
      { id: "wi_obs_1", title: "Roll out retry jitter patch", status: "completed" },
      now + 6_000,
    );
    expect(prematureComplete.ok).toBe(false);
    if (!prematureComplete.ok) {
      expect(prematureComplete.error).toBe("outcome_required_for_completion");
    }

    // Recording real measuredOutcome completes cleanly
    const completed = upsertBacklogItem(
      crewDir,
      {
        id: "wi_obs_1",
        title: "Roll out retry jitter patch",
        status: "completed",
        measuredOutcome: "Retry timeouts dropped from 4.2% to 0.3% over 48h",
      },
      now + 7_000,
    );
    expect(completed.ok).toBe(true);

    // 3. Dry-run delivery rejected cleanly and never reports liveDeliveryConfirmed=true
    const dryStore = createRuntimeStore(join(dir, "dry-runtime.json"));
    const dryVault = createEncryptedHostVault(dir);
    dryVault.setNamed("llm:openai", "sk-dry");
    const dryCrew = makeCrew("crew/p2-dry", { status: "dry_run" });
    const dryDir = join(dir, "crews", crewSlug(dryCrew.id));
    upsertBacklogItem(dryDir, { id: "wi_dry", title: "Dry run item", status: "executing" }, now);
    let turn = 0;
    const dryRun = await executeCrewRun({
      runId: "run_p2_dry",
      crew: dryCrew,
      assignee: { name: "Alex", role: "Admin" },
      dataDir: dir,
      nowMs: () => now,
      store: dryStore,
      wiki: createOrgWiki(join(dir, "org-wiki")),
      secretVault: dryVault,
      pendingWrites: new Map(),
      mcpServers: [],
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4o-mini" },
      allowLiveCli: false,
      fetchImpl: async () => {
        turn += 1;
        if (turn === 1) {
          return openAiJson({
            type: "tool_call",
            tool: "work.recordDelivery",
            args: {
              id: "wi_dry",
              kind: "slack.postMessage",
              target: "#ops",
              summary: "Drafted message",
              markDelivered: true,
            },
            reason: "Attempt dry-run delivery",
          });
        }
        return openAiJson({
          type: "final",
          status: "progressed",
          action: "dry_run_draft",
          summary: "Drafted only",
          nextCheckSeconds: 120,
        });
      },
    });
    expect(dryRun.session.outcome?.outcomeAxes?.liveDeliveryConfirmed).toBe(false);
    expect(dryRun.session.outcome?.outcomeAxes?.deliveryScore).toBe(0);
    expect(readBacklog(dryDir).find((i) => i.id === "wi_dry")?.status).not.toBe("delivered");
  });
});
