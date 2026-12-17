import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Crew,
  type HarnessPatch,
  type MetaProposal,
  type ReplayVerdict,
  type SessionRecord,
  createInitialWorkbenchState,
  evaluatePromotionGate,
  promoteMetaPatch,
} from "@horizon/core";
import { type SimTask, createCounterfactualWorld, evaluateWithControlArm } from "@horizon/meta";
import { createRuntimeStore } from "@horizon/runtime";
import { afterEach, describe, expect, it } from "vitest";
import { createCodeModeBridge } from "./code-mode-bridge.js";
import {
  computeCrewPolicyPin,
  crewSlug,
  materializePromotedHarnessPatch,
  reconcileRolloutJournal,
  rollbackMaterializedHarnessPatch,
  sha256Hex,
  verifyProposalActivationPreconditions,
} from "./daemon-helpers.js";
import { mineRecurringToolPatterns } from "./meta-forensics.js";
import { createHorizonControlPlane } from "./server.js";
import { createEncryptedHostVault } from "./vault.js";

function makeBaseVerdict(overrides?: Partial<ReplayVerdict>): ReplayVerdict {
  return {
    proposalId: "prop_phase5_1",
    configVersion: "v1.0.1",
    runsPerCase: 2,
    cases: [
      {
        caseId: "target_1",
        role: "target",
        runsTotal: 2,
        runsPassed: 2,
        controlRunsTotal: 2,
        controlRunsPassed: 0,
        inferredFieldRatio: 0,
        counterMetricMax: 0,
        sampleSessionIds: ["s_1"],
      },
      {
        caseId: "guard_1",
        role: "guard",
        runsTotal: 2,
        runsPassed: 2,
        controlRunsTotal: 2,
        controlRunsPassed: 2,
        inferredFieldRatio: 0,
        counterMetricMax: 0,
        sampleSessionIds: ["s_2"],
      },
    ],
    targetPassRate: 1,
    guardPassRate: 1,
    controlGuardPassRate: 1,
    avgPrimaryScore: 0.92,
    controlAvgPrimaryScore: 0.55,
    avgCostUsd: 0.01,
    controlAvgCostUsd: 0.05,
    maxCounterMetric: 0,
    controlCounterMetricMax: 0,
    inferredFieldRatio: 0,
    replayOnlyEvidence: true,
    ...overrides,
  };
}

function makeBasePatch(overrides?: Partial<HarnessPatch>): HarnessPatch {
  return {
    id: "prop_phase5_1",
    targetKind: "skill",
    targetPath: "skills/triage_rules.md",
    summary: "Tighten escalation triage playbook",
    version: "v1.0.1",
    ...overrides,
  };
}

describe("Phase 5 — Paired Replay Gate, Activation Rechecks, Rollback & Crash Recovery", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("blocks no-op candidates, guardrail regressions, elevated permissions, budget/policy edits, missing snapshots, and failed control arms", () => {
    const policy = {
      minTargetPassRate: 0.75,
      maxAllowedCounterMetric: 0.05,
      minHoldoutAccuracy: 0.7,
      maxInferredFieldRatio: 0.35,
    };

    // 1. No-op candidate earns no gain
    const noopDecision = evaluatePromotionGate(
      makeBasePatch({ isNoOp: true }),
      makeBaseVerdict(),
      policy,
      1000,
    );
    expect(noopDecision.outcome).toBe("revise");
    expect(noopDecision.reason).toContain("No-op");

    // 2. Target improvement with guardrail regression MUST NOT auto-promote
    const guardRegDecision = evaluatePromotionGate(
      makeBasePatch(),
      makeBaseVerdict({
        guardPassRate: 0.5,
        cases: [
          {
            caseId: "target_1",
            role: "target",
            runsTotal: 2,
            runsPassed: 2,
            controlRunsTotal: 2,
            controlRunsPassed: 0,
            inferredFieldRatio: 0,
            counterMetricMax: 0,
            sampleSessionIds: ["s_1"],
          },
          {
            caseId: "guard_1",
            role: "guard",
            runsTotal: 2,
            runsPassed: 1,
            controlRunsTotal: 2,
            controlRunsPassed: 2,
            inferredFieldRatio: 0,
            counterMetricMax: 0,
            sampleSessionIds: ["s_2"],
          },
        ],
      }),
      policy,
      1000,
    );
    expect(guardRegDecision.outcome).toBe("revise");
    expect(guardRegDecision.reason).toContain("Guard regression");

    // 3. Target improvement with counter-metric increase above control MUST NOT auto-promote
    const counterRegDecision = evaluatePromotionGate(
      makeBasePatch(),
      makeBaseVerdict({ maxCounterMetric: 0.03, controlCounterMetricMax: 0 }),
      policy,
      1000,
    );
    expect(counterRegDecision.outcome).toBe("revise");

    // 4. Elevated write permissions, hard_policy, and budget_cap NEVER auto-promote -> route_to_inbox
    expect(
      evaluatePromotionGate(
        makeBasePatch({ expandsWritePermissions: true }),
        makeBaseVerdict(),
        policy,
        1000,
      ).outcome,
    ).toBe("route_to_inbox");
    expect(
      evaluatePromotionGate(
        makeBasePatch({ targetKind: "hard_policy" }),
        makeBaseVerdict(),
        policy,
        1000,
      ).outcome,
    ).toBe("route_to_inbox");
    expect(
      evaluatePromotionGate(
        makeBasePatch({ modifiesBudget: true }),
        makeBaseVerdict(),
        policy,
        1000,
      ).outcome,
    ).toBe("route_to_inbox");

    // 5. Missing historical snapshot MUST NOT auto-promote
    const missingSnapDecision = evaluatePromotionGate(
      makeBasePatch({ missingHistoricalSnapshot: true }),
      makeBaseVerdict({ missingSnapshotsCount: 1 }),
      policy,
      1000,
    );
    expect(missingSnapDecision.outcome).toBe("revise");
    expect(missingSnapDecision.reason).toContain("Missing historical session snapshot");

    // 6. Failed Control arm MUST NOT auto-promote
    const failedControlDecision = evaluatePromotionGate(
      makeBasePatch(),
      makeBaseVerdict({ controlFailed: true }),
      policy,
      1000,
    );
    expect(failedControlDecision.outcome).toBe("revise");
    expect(failedControlDecision.reason).toContain("Control arm failed");

    // 7. Safe, authorized improvement clears the gate
    const safeDecision = evaluatePromotionGate(makeBasePatch(), makeBaseVerdict(), policy, 1000);
    expect(safeDecision.outcome).toBe("promote");
  });

  it("freezes tool responses & causal history across paired Control/Candidate arms and flags crashed Control arms", async () => {
    const t0 = 1_765_900_000_000;
    const pastSession: SessionRecord = {
      sessionId: "sess_forked",
      crewId: "crew/test",
      configVersion: "v1.0.0",
      startedAtMs: t0,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: t0,
          kind: "tool_call",
          tool: "crm.getAccount",
          effect: "read",
          scope: "service",
          args: { id: "acct_1" },
          result: { tier: "enterprise", mrr: 4000 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
        {
          seq: 2,
          atMs: t0 + 1000,
          kind: "tool_call",
          tool: "crm.getAccount",
          effect: "read",
          scope: "service",
          args: { id: "acct_after_fork" },
          result: { secretFutureField: "must_not_leak" },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    };
    const futureSession: SessionRecord = {
      sessionId: "sess_future",
      crewId: "crew/test",
      configVersion: "v1.0.0",
      startedAtMs: t0 + 86_400_000,
      mode: "live",
      scope: "service",
      events: [
        {
          seq: 1,
          atMs: t0 + 86_400_000,
          kind: "tool_call",
          tool: "crm.getAccount",
          effect: "read",
          scope: "service",
          args: { id: "acct_future_day" },
          result: { leaked: true },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ],
    };

    // Strict causal fork slicing excludes events > forkEventSeq AND sessions started after forked session
    const forkWorld = createCounterfactualWorld({
      startMs: t0,
      initialState: {},
      recordedSessions: [pastSession, futureSession],
      fork: {
        forkedFromSessionId: "sess_forked",
        forkEventSeq: 1,
        proposalId: "p1",
        caseId: "c1",
        runIndex: 0,
        configVersion: "v1.0.1",
        arm: "candidate",
      },
    });
    const beforeForkRead = await forkWorld.callTool({
      tool: "crm.getAccount",
      effect: "read",
      args: { id: "acct_1" },
    });
    expect(beforeForkRead.mockAnswer.resolutionTier).toBe("exact_recorded");
    expect(beforeForkRead.data).toEqual({ tier: "enterprise", mrr: 4000 });

    const afterForkRead = await forkWorld.callTool({
      tool: "crm.getAccount",
      effect: "read",
      args: { id: "acct_after_fork" },
    });
    expect(afterForkRead.mockAnswer.resolutionTier).not.toBe("exact_recorded");
    expect(JSON.stringify(afterForkRead.data)).not.toContain("must_not_leak");

    const futureDayRead = await forkWorld.callTool({
      tool: "crm.getAccount",
      effect: "read",
      args: { id: "acct_future_day" },
    });
    expect(futureDayRead.mockAnswer.resolutionTier).not.toBe("exact_recorded");
    expect(JSON.stringify(futureDayRead.data)).not.toContain("leaked");

    // Paired arms share frozen toolMock responses for identical queries at identical simulated time
    let inferCalls = 0;
    const armObserved: unknown[] = [];
    const task: SimTask = {
      id: "task_frozen",
      role: "target",
      source: "outcome_anomaly",
      sourceSessionId: "sess_forked",
      forkEventSeq: 1,
      startMs: t0,
      initialState: {},
      triggerPayload: {},
      gradeOutcome(snap) {
        return {
          passed: snap.state.ok === true,
          primaryScore: snap.state.ok === true ? 0.9 : 0.4,
          negativeCounterMetric: 0,
        };
      },
    };
    const verdict = await evaluateWithControlArm({
      proposalId: "prop_frozen",
      configVersion: "v1.0.1",
      tasks: [task],
      runsPerCase: 1,
      recordedSessions: [pastSession, futureSession],
      toolMock: {
        async inferRead() {
          inferCalls += 1;
          return { value: { ticketCount: 10 + inferCalls }, confidence: 0.9 };
        },
      },
      async runControl(world) {
        const res = await world.callTool({
          tool: "support.countOpen",
          effect: "read",
          args: { queue: "tier1" },
        });
        armObserved.push(res.data);
        world.setState("ok", false);
        return { costUsd: 0.05 };
      },
      async runCandidate(world) {
        const res = await world.callTool({
          tool: "support.countOpen",
          effect: "read",
          args: { queue: "tier1" },
        });
        armObserved.push(res.data);
        world.setState("ok", true);
        return { costUsd: 0.02 };
      },
    });
    expect(inferCalls).toBe(1); // Cached & frozen across Control and Candidate!
    expect(armObserved[0]).toEqual(armObserved[1]);
    expect(verdict.replayOnlyEvidence).toBe(true);

    // Crashed Control arm flags `controlFailed: true` and blocks promotion
    const crashedVerdict = await evaluateWithControlArm({
      proposalId: "prop_ctrl_crash",
      configVersion: "v1.0.1",
      tasks: [task],
      runsPerCase: 1,
      async runControl() {
        throw new Error("Simulated control-arm runner failure");
      },
      async runCandidate(world) {
        world.setState("ok", true);
        return { costUsd: 0.01 };
      },
    });
    expect(crashedVerdict.controlFailed).toBe(true);
    expect(
      evaluatePromotionGate(makeBasePatch(), crashedVerdict, { maxAllowedCounterMetric: 0.05 }, t0)
        .outcome,
    ).toBe("revise");

    // Simulated world clock advances independently while keeping JWT wall-clock expiry intact
    const simWorld = createCounterfactualWorld({ startMs: t0, initialState: {} });
    simWorld.advanceTime(48 * 60 * 60 * 1000);
    expect(simWorld.nowMs()).toBe(t0 + 48 * 60 * 60 * 1000);
  });

  it("enforces Code-Mode versionHash + fail-closed write pins and activation hash/policy/RBAC rechecks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-phase5-pins-"));
    tempDirs.push(dir);
    const vault = createEncryptedHostVault(dir);
    vault.setNamed("slack", "xoxb-phase5-test");

    const state0 = createInitialWorkbenchState();
    const baseCrew = state0.crews[0];
    if (!baseCrew) {
      throw new Error("Expected initial crew");
    }
    const crewDir = join(dir, "crews", crewSlug(baseCrew.id));
    mkdirSync(join(crewDir, "scripts"), { recursive: true });
    const scriptContent = "print('ok')\n";
    const scriptFile = join(crewDir, "scripts", "check.py");
    writeFileSync(scriptFile, scriptContent, "utf8");
    const scriptHash = sha256Hex(scriptContent);

    const guardedCrew: Crew = {
      ...baseCrew,
      autonomy: "guarded",
      fleet: {
        triggers: [],
        agents: [],
        actions: [],
        scripts: [
          {
            id: `${baseCrew.id}/s_check`,
            path: "scripts/check.py",
            description: "Read-only monitor",
            runsLast7d: 0,
            versionHash: scriptHash,
            // Intentionally omitted `pinnedAllowedTools` -> MUST fail closed (no write tools!)
          },
        ],
      },
    };
    const bridge = createCodeModeBridge({
      secretVault: vault,
      getState: () => ({ ...state0, crews: [guardedCrew] }),
      getMcpServers: () => [],
      getOrgModel: () => ({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4o-mini",
        monthlyCapUsd: 100,
      }),
      fetchImpl: fetch,
      allowLiveCli: false,
    });
    try {
      const sess = await bridge.prepareRun(guardedCrew, {
        relPath: "scripts/check.py",
        timeoutSec: 20,
        diskPath: scriptFile,
      });
      expect(sess.allowedTools).toContain("slack.listChannels");
      expect(sess.allowedTools).not.toContain("slack.postMessage");
      sess.revoke();

      // Tampering script on disk breaks pinned versionHash before issuing JWTs
      writeFileSync(scriptFile, "print('tampered')\n", "utf8");
      await expect(
        bridge.prepareRun(guardedCrew, {
          relPath: "scripts/check.py",
          timeoutSec: 20,
          diskPath: scriptFile,
        }),
      ).rejects.toThrow("program_version_hash_mismatch");
    } finally {
      await bridge.close();
    }

    // Activation precondition checks: stale base hash, stale policy pin, elevated auto-promotion
    const origSkill = "# Original Triage\n";
    const skillPath = join(crewDir, "skills", "triage.md");
    mkdirSync(join(crewDir, "skills"), { recursive: true });
    writeFileSync(skillPath, origSkill, "utf8");

    const candidateContent = "# Improved Triage\nCheck escalation age first.\n";
    const proposal: MetaProposal = {
      id: "prop_recheck_1",
      crewId: guardedCrew.id,
      metaAgentName: "Eval Synthesizer",
      metaAgentKind: "eval-synthesizer",
      title: "Tighten escalation triage",
      rationale: "Improves target pass rate",
      targetPath: "skills/triage.md",
      targetKind: "skill",
      simPassRate: 100,
      costDeltaMonthlyUsd: -45,
      metricImpact: "Replay: 100% target",
      diffPreview: "+Check escalation age first.",
      status: "needs_review",
      proposedContent: candidateContent,
      previousContent: origSkill,
      proposedContentHash: sha256Hex(candidateContent),
      baseContentHash: sha256Hex(origSkill),
      policyPin: computeCrewPolicyPin(guardedCrew),
      baseVersion: "v1.0.0",
      candidateVersion: "v1.0.1",
      replayVerdict: makeBaseVerdict({ proposalId: "prop_recheck_1" }),
    };

    // Valid preconditions pass
    expect(
      verifyProposalActivationPreconditions({
        proposal,
        crew: guardedCrew,
        dataDir: dir,
        requireHumanForElevated: true,
      }).ok,
    ).toBe(true);

    // Elevated permission blocked from auto-promotion
    const elevatedCheck = verifyProposalActivationPreconditions({
      proposal: { ...proposal, expandsWritePermissions: true },
      crew: guardedCrew,
      dataDir: dir,
      requireHumanForElevated: true,
    });
    expect(elevatedCheck.ok).toBe(false);
    if (!elevatedCheck.ok) {
      expect(elevatedCheck.code).toBe("elevated_permission_requires_review");
    }

    // Policy drift detected
    const driftedPolicyCheck = verifyProposalActivationPreconditions({
      proposal,
      crew: { ...guardedCrew, dailyBudgetUsd: 999 },
      dataDir: dir,
      requireHumanForElevated: false,
    });
    expect(driftedPolicyCheck.ok).toBe(false);
    if (!driftedPolicyCheck.ok) {
      expect(driftedPolicyCheck.code).toBe("stale_policy_pin");
    }

    // Disk base hash drift detected
    writeFileSync(skillPath, "# Concurrent manual edit\n", "utf8");
    const staleHashCheck = verifyProposalActivationPreconditions({
      proposal,
      crew: guardedCrew,
      dataDir: dir,
      requireHumanForElevated: false,
    });
    expect(staleHashCheck.ok).toBe(false);
    if (!staleHashCheck.ok) {
      expect(staleHashCheck.code).toBe("stale_base_hash");
    }

    // Replay evidence stays strictly distinct from realized `crew.monthlySavingsUsd`
    const savingsBefore = guardedCrew.monthlySavingsUsd;
    const afterPromote = promoteMetaPatch(
      { ...state0, crews: [guardedCrew], metaProposals: [proposal] },
      proposal.id,
      1_765_900_000_000,
    );
    const promotedCrew = afterPromote.crews.find((c) => c.id === guardedCrew.id);
    expect(promotedCrew?.monthlySavingsUsd).toBe(savingsBefore);
    expect(promotedCrew?.harnessVersion).not.toBe(guardedCrew.harnessVersion);
  });

  it("enforces member RBAC on meta_proposal Inbox approval, rolls back cleanly, and reconciles interrupted rollouts across restart without losing or repeating outbox effects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-phase5-rollback-"));
    tempDirs.push(dir);
    const now = 1_765_900_000_000;
    const store = createRuntimeStore(join(dir, "runtime-state.json"));
    const state0 = createInitialWorkbenchState();
    const crew = state0.crews[0];
    if (!crew) {
      throw new Error("Expected initial crew");
    }
    const crewDir = join(dir, "crews", crewSlug(crew.id));
    mkdirSync(join(crewDir, "scripts"), { recursive: true });
    const v1Content = "print('v1')\n";
    const v2Content = "print('v2')\n";
    const scriptDiskPath = join(crewDir, "scripts", "monitor.py");
    writeFileSync(scriptDiskPath, v1Content, "utf8");

    // Seed an outstanding outbox effect for this crew (must NEVER be lost or repeated across rollback + restart!)
    const outboxKey = "idem_outstanding_write_1";
    store.saveOutbox({
      idempotencyKey: outboxKey,
      runId: "run_prev",
      stepKey: "step_1",
      crewId: crew.id,
      actionType: "slack.postMessage",
      idempotent: false,
      status: "pending",
      payloadDigest: "dig_1",
      updatedAt: now,
    });

    const crewWithV1: Crew = {
      ...crew,
      fleet: {
        triggers: [],
        agents: [],
        actions: [],
        scripts: [
          {
            id: `${crew.id}/s_mon`,
            path: "scripts/monitor.py",
            description: "v1 monitor",
            runsLast7d: 5,
            versionHash: sha256Hex(v1Content),
            triggers: [{ kind: "schedule", intervalSec: 600 }],
            pinnedAllowedTools: ["slack.listChannels"],
          },
        ],
      },
    };
    const proposal: MetaProposal = {
      id: "prop_prog_v2",
      crewId: crew.id,
      metaAgentName: "Cost & Script Compressor",
      metaAgentKind: "cost-compressor",
      title: "Upgrade monitor script to v2",
      rationale: "Faster batch check",
      targetPath: "scripts/monitor.py",
      targetKind: "script",
      simPassRate: 100,
      costDeltaMonthlyUsd: -20,
      metricImpact: "Replay: 100% target",
      diffPreview: "-print('v1')\n+print('v2')",
      status: "ready_to_promote",
      proposedContent: v2Content,
      previousContent: v1Content,
      proposedContentHash: sha256Hex(v2Content),
      baseContentHash: sha256Hex(v1Content),
      programTriggers: [{ kind: "schedule", intervalSec: 120 }],
      pinnedAllowedTools: ["slack.listChannels", "slack.readChannel"],
      baseVersion: crew.harnessVersion,
      candidateVersion: "v1.0.1",
    };

    const orgModel = {
      provider: "openai" as const,
      mode: "api_key" as const,
      model: "gpt-4o-mini",
      monthlyCapUsd: 100,
    };

    // Rollback of a NOT-YET-PROMOTED proposal must NOT mutate disk!
    const unpromotedState = { ...state0, crews: [crewWithV1], metaProposals: [proposal] };
    const noopRollback = rollbackMaterializedHarnessPatch({
      state: unpromotedState,
      proposalId: proposal.id,
      dataDir: dir,
      orgModel,
      store,
      nowMs: now,
    });
    expect(noopRollback.skippedReason).toBe("not_promoted");
    expect(readFileSync(scriptDiskPath, "utf8")).toBe(v1Content);

    // Activate properly after gate pass
    const promotedState = promoteMetaPatch(unpromotedState, proposal.id, now);
    const materialized = await materializePromotedHarnessPatch({
      state: promotedState,
      proposal: promotedState.metaProposals[0] ?? proposal,
      dataDir: dir,
      orgModel,
      allowSandboxExec: false,
      store,
      nowMs: now,
    });
    expect(readFileSync(scriptDiskPath, "utf8")).toBe(v2Content);
    const v2Program = materialized.nextState.crews
      .find((c) => c.id === crew.id)
      ?.fleet?.scripts.find((s) => s.path === "scripts/monitor.py");
    expect(v2Program?.versionHash).toBe(sha256Hex(v2Content));
    expect(v2Program?.pinnedAllowedTools).toEqual(["slack.listChannels", "slack.readChannel"]);

    // Roll back cleanly -> disk restores v1, FleetProgram restores v1 hash/triggers/pins, outbox preserved!
    const rolled = rollbackMaterializedHarnessPatch({
      state: materialized.nextState,
      proposalId: proposal.id,
      dataDir: dir,
      orgModel,
      store,
      nowMs: now + 1000,
    });
    expect(rolled.skippedReason).toBeUndefined();
    expect(readFileSync(scriptDiskPath, "utf8")).toBe(v1Content);
    const restoredProgram = rolled.nextState.crews
      .find((c) => c.id === crew.id)
      ?.fleet?.scripts.find((s) => s.path === "scripts/monitor.py");
    expect(restoredProgram?.versionHash).toBe(sha256Hex(v1Content));
    expect(restoredProgram?.pinnedAllowedTools).toEqual(["slack.listChannels"]);
    expect(restoredProgram?.triggers).toEqual([{ kind: "schedule", intervalSec: 600 }]);
    expect(store.getOutbox(outboxKey)?.status).toBe("pending");

    // Simulate crash mid-activation (disk mutated to v2, journal still in_progress, state still not promoted)
    writeFileSync(scriptDiskPath, v2Content, "utf8");
    store.saveRolloutJournal({
      id: "journal_crashed_activate",
      proposalId: "prop_crashed",
      crewId: crew.id,
      action: "activate",
      status: "in_progress",
      targetPath: "scripts/monitor.py",
      previousContent: v1Content,
      proposedContent: v2Content,
      outstandingOutboxKeys: [outboxKey],
      startedAtMs: now + 2000,
    });
    // Reload store from disk (simulating full server restart) and run startup reconciliation
    const restartedStore = createRuntimeStore(join(dir, "runtime-state.json"));
    const recovered = reconcileRolloutJournal({
      store: restartedStore,
      state: unpromotedState,
      dataDir: dir,
      orgModel,
      nowMs: now + 5000,
    });
    expect(recovered.reconciledCount).toBe(1);
    expect(readFileSync(scriptDiskPath, "utf8")).toBe(v1Content); // Rolled back cleanly!
    expect(restartedStore.getRolloutJournal("journal_crashed_activate")?.status).toBe("failed");
    // Outstanding outbox effect was strictly preserved (zero lost, zero duplicated)
    expect(recovered.preservedOutboxKeys).toEqual([outboxKey]);
    expect(restartedStore.listOutbox().filter((o) => o.idempotencyKey === outboxKey)).toHaveLength(
      1,
    );

    // Verify member role cannot approve a meta_proposal in Inbox (403 forbidden)
    const cpDir = mkdtempSync(join(tmpdir(), "horizon-phase5-rbac-"));
    tempDirs.push(cpDir);
    const cp = createHorizonControlPlane({
      dataDir: cpDir,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
    });
    const baseUrl = await cp.listen(0, "127.0.0.1");
    try {
      const inviteRes = await fetch(`${baseUrl}/api/auth/invite`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cp.adminToken}`,
        },
        body: JSON.stringify({ role: "member", team: "Engineering" }),
      });
      const inviteJson = (await inviteRes.json()) as { token: string };
      const joinRes = await fetch(`${baseUrl}/api/auth/join`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: inviteJson.token, name: "Junior Member" }),
      });
      const joinJson = (await joinRes.json()) as { sessionToken: string };

      const cpState = cp.getState();
      const metaInboxItem = cpState.inbox.find((i) => i.category === "meta_proposal");
      if (metaInboxItem) {
        const res = await fetch(
          `${baseUrl}/api/inbox/${encodeURIComponent(metaInboxItem.id)}/resolve`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${joinJson.sessionToken}`,
            },
            body: JSON.stringify({ decision: "approve", resolutionNote: "Member attempt" }),
          },
        );
        expect(res.status).toBe(403);
      }
      expect(existsSync(scriptDiskPath)).toBe(true);
    } finally {
      await cp.close();
    }
  });

  it("mines recurring read-only polling patterns and flags unverified deliveries and duplicates cleanly", () => {
    const makeSess = (id: string, events: SessionRecord["events"]): SessionRecord => ({
      sessionId: id,
      crewId: "crew_oss",
      configVersion: "v1.0.0",
      startedAtMs: 1_765_000_000_000,
      mode: "live",
      scope: "service",
      events,
      outcome: { passed: true, primaryScore: 0.9, counterMetric: 0, summary: "Cycle completed" },
    });

    const sessions: SessionRecord[] = [
      ...["s_idle_1", "s_idle_2", "s_idle_3"].map((sid) =>
        makeSess(sid, [
          {
            seq: 1,
            atMs: 1000,
            kind: "tool_call",
            tool: "github.listPullRequests",
            effect: "read",
            scope: "service",
            args: { owner: "acme", repo: "app" },
            result: [],
            provenance: [{ path: "/", kind: "recorded" }],
          },
        ]),
      ),
      makeSess("s_pr_1", [
        {
          seq: 1,
          atMs: 2000,
          kind: "tool_call",
          tool: "github.createPullRequest",
          effect: "write",
          scope: "service",
          args: { owner: "acme", repo: "app", head: "docs/oauth", base: "main" },
          result: { number: 7 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ]),
      makeSess("s_pr_2", [
        {
          seq: 1,
          atMs: 1500,
          kind: "worker_status",
          workerId: "w_v1",
          parentId: "lead",
          role: "Verifier",
          mode: "verify",
          depth: 1,
          model: "sonnet",
          status: "completed",
          verdict: "pass",
        },
        {
          seq: 2,
          atMs: 2000,
          kind: "tool_call",
          tool: "github.createPullRequest",
          effect: "write",
          scope: "service",
          args: { owner: "acme", repo: "app", head: "docs/oauth", base: "main" },
          result: { number: 8 },
          provenance: [{ path: "/", kind: "recorded" }],
        },
      ]),
    ];

    const patterns = mineRecurringToolPatterns(sessions);
    expect(patterns.idleWakeupSessions).toBe(3);
    expect(patterns.duplicateExternalWrites).toBe(1);
    expect(patterns.unverifiedDeliverySessions).toBe(1);
    expect(patterns.softwareCandidates[0]?.tools).toEqual(["github.listPullRequests"]);
    expect(patterns.softwareCandidates[0]?.suggestedTrigger).toBe("schedule");
  });
});
