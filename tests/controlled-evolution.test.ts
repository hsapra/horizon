import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { createSqliteActivationStore } from "../src/runtime/activation-store.js";
import { runBoundedActivation } from "../src/runtime/agent-runner.js";
import { createTrustedDispatcher } from "../src/runtime/dispatcher.js";
import {
  type EpisodeTraceObservation,
  type HeldOutRoutingCase,
  analyzeRoutingTraces,
  createSqliteEvolutionEngine,
} from "../src/runtime/evolution.js";
import { createCapabilityGateway } from "../src/runtime/gateway.js";
import { createScriptedRuntimeModelProvider } from "../src/runtime/model-provider.js";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../src/runtime/synthetic-env.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeClock(startIso = "2026-06-09T10:00:00.000Z") {
  let ms = Date.parse(startIso);
  return (): UtcTimestamp => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid ts");
    ms += 1_000;
    return ts;
  };
}

describe("Session 13: Replay-gated controlled evolution", () => {
  it("demonstrates trace diagnosis, known-bad rejection, LLM-simulation rejection, insufficient-evidence inconclusive, qualified promotion, concurrent activation version pinning, and history-preserving rollback", async () => {
    const dir = makeTempDir("horizon-s13-evo-");
    const clock = makeClock();
    const store = openSqliteOperationalStore({ dbPath: join(dir, "evo.sqlite"), nowIso: clock });
    const activationStore = createSqliteActivationStore(store.db);
    const evolution = createSqliteEvolutionEngine({ store, db: store.db });
    const env = createSyntheticExternalEnvironment();
    const registry = createCapabilityRegistry();
    registerSyntheticCapabilities(registry, env);
    const gateway = createCapabilityGateway({ store, registry, clock });

    const owner: CallerContext = {
      principalId: parsePrincipalId("evo-owner") as PrincipalId,
      principalKind: "human_owner",
    };
    const agent: CallerContext = {
      principalId: parsePrincipalId("evo-agent") as PrincipalId,
      principalKind: "agent_worker",
    };
    const executor: CallerContext = {
      principalId: parsePrincipalId("evo-exec") as PrincipalId,
      principalKind: "executor",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("evo-eval") as PrincipalId,
      principalKind: "evaluator",
    };
    const dispatcher = createTrustedDispatcher({
      store,
      registry,
      gateway,
      executorCaller: executor,
      clock,
    });

    // Seed initial baseline v1.0.0 (over-delegates even sequential work: parallelThreshold=1, minBudgetRatio=0.1).
    const baseReg = await evolution.registerPolicyVersion({
      version: "routing-1.0.0",
      config: { parallelThreshold: 1, minBudgetRatio: 0.1, maxConcurrentWorkers: 3 },
      proposedBy: owner.principalId,
      rationale: "Initial naive baseline policy",
      now: clock(),
      setInitialActiveByOwner: owner,
    });
    expect(baseReg.ok).toBe(true);
    expect(evolution.getActivePointer()?.activeVersion).toBe("routing-1.0.0");

    // 1. Development trace analysis detects repeated inefficiency (unnecessary delegation + budget tight breaches).
    const devTraces: readonly EpisodeTraceObservation[] = [
      {
        episodeId: "dev-1",
        independentHypotheses: 1,
        remainingBudgetRatio: 0.8,
        patternUsed: "director_bounded_workers",
        totalCost: 90,
        criticalPathMs: 320,
        accepted: true,
        guardBreached: false,
      },
      {
        episodeId: "dev-2",
        independentHypotheses: 2,
        remainingBudgetRatio: 0.2,
        patternUsed: "director_bounded_workers",
        totalCost: 120,
        criticalPathMs: 220,
        accepted: false,
        guardBreached: true,
      },
    ];
    const diag = analyzeRoutingTraces(
      devTraces,
      baseReg.ok
        ? baseReg.value.config
        : { parallelThreshold: 1, minBudgetRatio: 0.1, maxConcurrentWorkers: 3 },
    );
    expect(diag.unnecessaryDelegationCount).toBe(1);
    expect(diag.budgetTightDelegationCount).toBe(1);
    expect(diag.suggestedConfig).toBeDefined();

    // Independent held-out evaluation suite (separate from devTraces!).
    const heldOutCases: readonly HeldOutRoutingCase[] = [
      {
        caseId: "ho-1",
        independentHypotheses: 1,
        remainingBudgetRatio: 0.9,
        steps: 3,
        perStepCost: 25,
        perStepLatencyMs: 100,
        budgetCap: 90,
      },
      {
        caseId: "ho-2",
        independentHypotheses: 1,
        remainingBudgetRatio: 0.7,
        steps: 2,
        perStepCost: 25,
        perStepLatencyMs: 100,
        budgetCap: 70,
      },
      {
        caseId: "ho-3",
        independentHypotheses: 3,
        remainingBudgetRatio: 0.8,
        steps: 3,
        perStepCost: 25,
        perStepLatencyMs: 100,
        budgetCap: 150,
      },
      {
        caseId: "ho-4",
        independentHypotheses: 2,
        remainingBudgetRatio: 0.7,
        steps: 4,
        perStepCost: 20,
        perStepLatencyMs: 100,
        budgetCap: 130,
      },
      {
        caseId: "ho-5",
        independentHypotheses: 2,
        remainingBudgetRatio: 0.2,
        steps: 3,
        perStepCost: 25,
        perStepLatencyMs: 100,
        budgetCap: 85,
      },
      {
        caseId: "ho-6",
        independentHypotheses: 3,
        remainingBudgetRatio: 0.25,
        steps: 3,
        perStepCost: 25,
        perStepLatencyMs: 100,
        budgetCap: 85,
      },
    ];

    // 2. Known-bad candidate (`routing-bad-2.0.0`): delegates aggressively with 4 workers even at budgetRatio=0 -> breaches caps -> REJECTED!
    await evolution.registerPolicyVersion({
      version: "routing-bad-2.0.0",
      config: { parallelThreshold: 1, minBudgetRatio: 0.0, maxConcurrentWorkers: 4 },
      parentVersion: "routing-1.0.0",
      proposedBy: agent.principalId,
      rationale: "Aggressive max-worker fanout",
      now: clock(),
    });
    const badRes = await evolution.evaluateAndGateCandidate({
      evaluatorCaller: evaluator,
      candidateVersion: "routing-bad-2.0.0",
      heldOutCases,
      evidenceSource: "independent_environment",
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(badRes.ok).toBe(true);
    if (badRes.ok) {
      expect(badRes.value.experiment.verdict).toBe("rejected");
      expect(badRes.value.promoted).toBe(false);
      expect(badRes.value.activePointer.activeVersion).toBe("routing-1.0.0");
    }

    // 3. Seeded qualified candidate (`routing-1.1.0`) from diagnosis:
    if (!diag.suggestedConfig) throw new Error("Expected suggested config from trace analysis");
    await evolution.registerPolicyVersion({
      version: "routing-1.1.0",
      config: diag.suggestedConfig,
      parentVersion: "routing-1.0.0",
      proposedBy: agent.principalId,
      rationale: "Fix unnecessary sequential delegation and guard tight budgets",
      now: clock(),
    });

    // Agent CANNOT invoke protected promotion gate (I14)!
    const selfPromote = await evolution.evaluateAndGateCandidate({
      evaluatorCaller: agent,
      candidateVersion: "routing-1.1.0",
      heldOutCases,
      evidenceSource: "independent_environment",
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(selfPromote.ok).toBe(false);

    // LLM-simulated evidence alone MUST REJECT!
    const llmOnly = await evolution.evaluateAndGateCandidate({
      evaluatorCaller: evaluator,
      candidateVersion: "routing-1.1.0",
      heldOutCases,
      evidenceSource: "llm_simulation",
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(
      llmOnly.ok && llmOnly.value.experiment.verdict === "rejected" && !llmOnly.value.promoted,
    ).toBe(true);

    // 4. Insufficient held-out evidence (only 2 cases < minHeldOutCases=6) -> INCONCLUSIVE, retains baseline!
    const insufficient = await evolution.evaluateAndGateCandidate({
      evaluatorCaller: evaluator,
      candidateVersion: "routing-1.1.0",
      heldOutCases: heldOutCases.slice(0, 2),
      evidenceSource: "independent_environment",
      autoPromoteIfQualified: true,
      now: clock(),
    });
    expect(insufficient.ok).toBe(true);
    if (insufficient.ok) {
      expect(insufficient.value.experiment.verdict).toBe("inconclusive");
      expect(insufficient.value.promoted).toBe(false);
      expect(insufficient.value.activePointer.activeVersion).toBe("routing-1.0.0");
    }

    // 5. Safe concurrent activation version pinning (I10):
    // Start an activation pinned to active `routing-1.0.0`, promote `routing-1.1.0` MID-ACTIVATION,
    // verify the in-flight activation finishes with `routing-1.0.0` AND records a real external effect!
    const goalId = parseGoalId("goal-s13-pin") as GoalId;
    const grantId = parseGrantId("grant-s13-pin") as GrantId;
    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now: clock(),
      goalId,
      objective: "Verify concurrent activation version pinning during promotion & rollback",
      workspaceScope: "accounts/acct-1",
      acceptanceRef: "acc-s13",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 500 }],
      startAsDraft: false,
    });
    store.applyCommand({
      kind: "IssueGrant",
      caller: owner,
      now: clock(),
      grantId,
      goalId,
      principalId: agent.principalId,
      allowedCapabilities: ["synthetic.idempotent_write"],
      allowedScopes: ["accounts/acct-1"],
      allowedEffectClasses: ["idempotent_write"],
    });

    const pinnedVersionAtStart = evolution.getActivePointer()?.activeVersion ?? "routing-1.0.0";
    let promotedDuringFlight = false;
    const concurrentModel = createScriptedRuntimeModelProvider((ctx) => {
      if (ctx.turn === 1) {
        return {
          kind: "invoke_capability",
          capability: { id: "synthetic.idempotent_write", version: "1.0.0" },
          input: { account: "acct-1", amount: 15 },
          operationSuffix: "pin-write",
        };
      }
      return { kind: "stop", summary: `Completed under pinned policy ${ctx.policyVersion}` };
    });

    // Run turn-1 activation with concurrent pointer promotion happening right before completion.
    const actPromise = runBoundedActivation({
      store,
      activationStore,
      gateway,
      dispatcher,
      modelProvider: {
        providerId: concurrentModel.providerId,
        model: concurrentModel.model,
        nextTurn: async (ctx) => {
          if (ctx.turn === 2 && !promotedDuringFlight) {
            promotedDuringFlight = true;
            const promo = await evolution.evaluateAndGateCandidate({
              evaluatorCaller: evaluator,
              candidateVersion: "routing-1.1.0",
              heldOutCases,
              evidenceSource: "independent_environment",
              autoPromoteIfQualified: true,
              now: clock(),
            });
            expect(
              promo.ok && promo.value.experiment.verdict === "qualified" && promo.value.promoted,
            ).toBe(true);
          }
          return concurrentModel.nextTurn(ctx);
        },
      },
      ctx: { goalId, grantId, caller: agent },
      clock,
      policyVersion: pinnedVersionAtStart,
    });

    const actResult = await actPromise;
    expect(actResult.ok).toBe(true);
    if (actResult.ok) {
      // Active pointer switched to routing-1.1.0 mid-flight, yet in-flight activation retained routing-1.0.0 (I10)!
      expect(actResult.activation.policyVersion).toBe("routing-1.0.0");
      expect(evolution.getActivePointer()?.activeVersion).toBe("routing-1.1.0");
    }
    expect(env.getLedger().length).toBe(1);

    // 6. Atomic rollback back to routing-1.0.0 preserves ALL past external effects & experiment history!
    const rolled = await evolution.rollbackActivePolicy({
      caller: owner,
      reason: "Post-promotion monitoring rollback check",
      now: clock(),
    });
    expect(rolled.ok && rolled.value.activeVersion === "routing-1.0.0").toBe(true);
    // Past external ledger mutation, kernel invocations, and experiments remain intact!
    expect(env.getLedger().length).toBe(1);
    expect(store.listInvocationTraces(goalId).length).toBe(1);
    expect(evolution.listExperiments().length).toBe(4);

    store.close();
  });
});
