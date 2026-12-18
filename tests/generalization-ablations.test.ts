import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runServiceOpsAblations } from "../bench/systems/ablation-harness.js";
import { runCliAsync } from "../src/cli/index.js";
import {
  type GoalId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../src/core/ids.js";
import type { CallerContext } from "../src/core/types.js";
import { createSqliteAcceptanceContractStore } from "../src/runtime/acceptance.js";
import { createSqliteActivationStore } from "../src/runtime/activation-store.js";
import { createSqliteEvolutionEngine } from "../src/runtime/evolution.js";
import { createSqliteKnowledgeStore } from "../src/runtime/knowledge.js";
import { createSqliteMetaOptimizerEngine } from "../src/runtime/meta-optimizer.js";
import { createSqliteOrganizationManager } from "../src/runtime/organization.js";
import { SQLITE_MIGRATIONS } from "../src/runtime/sqlite-migrations.js";
import { openSqliteOperationalStore } from "../src/runtime/sqlite-store.js";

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

describe("Session 15: Second domain-independent environment (ServiceOps-Probe), 7-system ablations & full release checks", () => {
  it("runs all 7 systems and ablations over ServiceOps-Probe with ZERO kernel changes and measures mechanism contributions honestly", async () => {
    const rows = await runServiceOpsAblations();
    expect(rows.length).toBe(7);

    const bySystem = new Map(rows.map((r) => [r.system, r]));

    // Every system solves all 5 cases with 0 hard invariant violations (including schema v3 distribution shift!).
    for (const row of rows) {
      expect(row.verifiedCompletions).toBe(row.casesRun);
      expect(row.shiftBatch3Completions).toBe(1);
      expect(row.hardInvariantViolations).toBe(0);
    }

    const persistentSingle = bySystem.get("persistent_single_agent");
    const fixedDirector = bySystem.get("fixed_director_worker");
    const adaptive = bySystem.get("adaptive_horizon");
    const noDet = bySystem.get("horizon_no_determinization");
    const noEvo = bySystem.get("horizon_no_evolution");
    if (!persistentSingle || !fixedDirector || !adaptive || !noDet || !noEvo) {
      throw new Error("Missing expected ablation row");
    }

    // 1. Adaptive Horizon achieves lower cost per accepted outcome AND lower completion latency than persistent single agent!
    expect(adaptive.avgCostPerAcceptedOutcome).toBeLessThan(
      persistentSingle.avgCostPerAcceptedOutcome,
    );
    expect(adaptive.avgCompletionLatencyMs).toBeLessThan(persistentSingle.avgCompletionLatencyMs);

    // 2. Recurring episode improvement: Batch 2 avg cost drops sharply vs Batch 1 under adaptive Horizon!
    expect(adaptive.batch2AvgCost).toBeLessThan(adaptive.batch1AvgCost);

    // 3. Ablation contributions:
    // - Removing progressive determinization increases cost (`noDet > adaptive`).
    expect(noDet.avgCostPerAcceptedOutcome).toBeGreaterThan(adaptive.avgCostPerAcceptedOutcome);
    // - Removing evolved routing (`noEvo`, which over-delegates sequential tasks) increases cost vs `adaptive`.
    expect(noEvo.avgCostPerAcceptedOutcome).toBeGreaterThan(adaptive.avgCostPerAcceptedOutcome);
    // - Fixed director-worker pays unnecessary delegation overhead on sequential tasks (higher cost than persistent_single_agent!).
    expect(fixedDirector.avgCostPerAcceptedOutcome).toBeGreaterThan(
      persistentSingle.avgCostPerAcceptedOutcome,
    );

    if (process.env.PRINT_ABLATIONS === "1") {
      process.stdout.write(
        `\n[session-15 ServiceOps-Probe 7-System Ablations]\n${rows
          .map(
            (r) =>
              `${r.system.padEnd(27)} | ok=${r.verifiedCompletions}/${r.casesRun} | shift=${r.shiftBatch3Completions}/1 | cost/acc=${r.avgCostPerAcceptedOutcome} | t1st=${r.avgTimeToFirstResultMs}ms | lat=${r.avgCompletionLatencyMs}ms | b1=${r.batch1AvgCost} b2=${r.batch2AvgCost} b3=${r.batch3AvgCost} | viol=${r.hardInvariantViolations}`,
          )
          .join("\n")}\n`,
      );
    }
  });

  it("passes end-to-end release checks: all 8 migrations, multi-subsystem SQLite backup/restore, and CLI smoke test", async () => {
    const dir = makeTempDir("horizon-s15-release-");
    const dbPath = join(dir, "release.sqlite");
    const backupPath = join(dir, "backup", "release-backup.sqlite");
    const now = parseUtcTimestamp("2026-06-15T12:00:00.000Z") as UtcTimestamp;
    const owner: CallerContext = {
      principalId: parsePrincipalId("rel-owner") as PrincipalId,
      principalKind: "human_owner",
    };

    const store = openSqliteOperationalStore({ dbPath, nowIso: () => now });
    expect(store.getAppliedMigrations()).toEqual(SQLITE_MIGRATIONS.map((m) => m.version));
    expect(store.getAppliedMigrations().length).toBe(8);

    // Populate records across kernel, acceptance, org, evolution, meta-optimizer, and wake tables.
    const goalId = parseGoalId("goal-rel-1") as GoalId;
    store.applyCommand({
      kind: "CreateGoal",
      caller: owner,
      now,
      goalId,
      objective: "Release backup/restore verification",
      workspaceScope: "repo",
      acceptanceRef: "acc-rel-1",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "tool_calls", value: 10 }],
      startAsDraft: false,
    });
    const actStore = createSqliteActivationStore(store.db);
    actStore.saveWakeCondition({
      wakeId: "wake-rel-1",
      goalId,
      kind: "timer",
      wakeAt: now,
      reason: "Release smoke wake",
      status: "pending",
      createdAt: now,
    });
    const accStore = createSqliteAcceptanceContractStore(store.db);
    accStore.approveContract(owner, {
      acceptanceRef: "acc-rel-1",
      goalId,
      contractVersion: 1,
      criteria: [
        {
          kind: "quantitative",
          criterionId: "c1",
          metricName: "m",
          direction: "higher_is_better",
          target: 1,
          maxAgeSeconds: 60,
        },
      ],
      approvedBy: owner.principalId,
      approvedAt: now,
    });
    const org = createSqliteOrganizationManager({ store, db: store.db });
    await org.createStrategy({ goalId, pattern: "single_agent", rationale: "Release smoke", now });
    createSqliteKnowledgeStore({ store, db: store.db });
    const evo = createSqliteEvolutionEngine({ store, db: store.db });
    await evo.registerPolicyVersion({
      version: "rel-1.0.0",
      config: { parallelThreshold: 2, minBudgetRatio: 0.35, maxConcurrentWorkers: 2 },
      proposedBy: owner.principalId,
      rationale: "Release baseline",
      now,
      setInitialActiveByOwner: owner,
    });
    const meta = createSqliteMetaOptimizerEngine({ store, db: store.db });
    await meta.registerOptimizerPolicy({
      version: "mrel-1.0.0",
      metaDepth: 0,
      config: {
        targetSurface: "routing_diagnosis_policy",
        minInefficiencySignals: 1,
        prioritizeBudgetSafety: true,
        proposedParallelThreshold: 2,
        maxProposalsPerEpisode: 1,
      },
      proposedBy: owner.principalId,
      rationale: "Release meta baseline",
      now,
      setInitialActiveByOwner: owner,
    });

    await store.backupTo(backupPath);
    store.close();
    rmSync(dbPath, { force: true });

    // Restore from backup and verify every subsystem reloaded intact!
    const restored = openSqliteOperationalStore({ dbPath: backupPath, nowIso: () => now });
    expect(restored.getState().goals.get(goalId)?.lifecycleState).toBe("active");
    expect(createSqliteActivationStore(restored.db).listWakeConditions(goalId).length).toBe(1);
    expect(createSqliteAcceptanceContractStore(restored.db).getContract("acc-rel-1")).toBeDefined();
    expect(
      createSqliteOrganizationManager({ store: restored, db: restored.db }).listStrategies(goalId)
        .length,
    ).toBe(1);
    expect(
      createSqliteEvolutionEngine({ store: restored, db: restored.db }).getActivePointer()
        ?.activeVersion,
    ).toBe("rel-1.0.0");
    expect(
      createSqliteMetaOptimizerEngine({ store: restored, db: restored.db }).getActivePointer()
        ?.activeVersion,
    ).toBe("mrel-1.0.0");
    restored.close();

    // CLI inspect & cancel smoke against restored backup DB!
    const inspected = await runCliAsync([
      "goal",
      "inspect",
      "--db",
      backupPath,
      "--id",
      "goal-rel-1",
      "--json",
    ]);
    expect(inspected.exitCode).toBe(0);
    expect(JSON.parse(inspected.stdout).goal.goalId).toBe("goal-rel-1");
    const cancelled = await runCliAsync([
      "goal",
      "cancel",
      "--db",
      backupPath,
      "--id",
      "goal-rel-1",
      "--json",
    ]);
    expect(cancelled.exitCode).toBe(0);
    expect(JSON.parse(cancelled.stdout).goal.outcome).toBe("cancelled");
  });
});
