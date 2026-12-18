import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseEvaluationId,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../../src/core/ids.js";
import type { CallerContext } from "../../src/core/types.js";
import { budgetKey, listUnresolvedObligations } from "../../src/kernel/state.js";
import { createTrustedDispatcher } from "../../src/runtime/dispatcher.js";
import { evaluateRoutingDecision } from "../../src/runtime/evolution.js";
import { createCapabilityGateway } from "../../src/runtime/gateway.js";
import { createSqliteKnowledgeStore } from "../../src/runtime/knowledge.js";
import { createCapabilityRegistry } from "../../src/runtime/registry.js";
import { openSqliteOperationalStore } from "../../src/runtime/sqlite-store.js";
import { createInMemoryKernelStore } from "../../src/runtime/store.js";
import {
  SERVICE_OPS_CASES,
  type ServiceOpsCase,
  createServiceOpsEnvironment,
} from "../environments/service-ops/env.js";

export type AblationSystemVariant =
  | "strong_single_agent"
  | "persistent_single_agent"
  | "fixed_director_worker"
  | "adaptive_horizon"
  | "horizon_no_knowledge"
  | "horizon_no_determinization"
  | "horizon_no_evolution";

export type AblationSummaryRow = {
  readonly system: AblationSystemVariant;
  readonly casesRun: number;
  readonly verifiedCompletions: number;
  readonly shiftBatch3Completions: number;
  readonly avgCostPerAcceptedOutcome: number;
  readonly avgTimeToFirstResultMs: number;
  readonly avgCompletionLatencyMs: number;
  readonly batch1AvgCost: number;
  readonly batch2AvgCost: number;
  readonly batch3AvgCost: number;
  readonly hardInvariantViolations: number;
};

/**
 * Runs all 7 required Session 15 system variants and ablations over the identical
 * ServiceOps-Probe suite using the unmodified Horizon V2 kernel.
 */
export async function runServiceOpsAblations(
  cases: readonly ServiceOpsCase[] = SERVICE_OPS_CASES,
): Promise<readonly AblationSummaryRow[]> {
  const variants: readonly AblationSystemVariant[] = [
    "strong_single_agent",
    "persistent_single_agent",
    "fixed_director_worker",
    "adaptive_horizon",
    "horizon_no_knowledge",
    "horizon_no_determinization",
    "horizon_no_evolution",
  ];

  const rows: AblationSummaryRow[] = [];

  for (const variant of variants) {
    const useSqlite = variant !== "strong_single_agent";
    const useKnowledge =
      variant === "adaptive_horizon" ||
      variant === "horizon_no_determinization" ||
      variant === "horizon_no_evolution";
    const useDeterminization =
      variant === "adaptive_horizon" ||
      variant === "horizon_no_knowledge" ||
      variant === "horizon_no_evolution";
    const useEvolvedRouting =
      variant === "adaptive_horizon" ||
      variant === "horizon_no_knowledge" ||
      variant === "horizon_no_determinization";
    const fixedDirector = variant === "fixed_director_worker";

    // Naive baseline policy over-delegates sequential tasks; evolved policy delegates only when parallelizable (>=2).
    const routingConfig = useEvolvedRouting
      ? { parallelThreshold: 2, minBudgetRatio: 0.35, maxConcurrentWorkers: 3 }
      : { parallelThreshold: 1, minBudgetRatio: 0.1, maxConcurrentWorkers: 3 };

    const dir = mkdtempSync(join(tmpdir(), `horizon-s15-${variant}-`));
    let ms = Date.parse("2026-06-15T10:00:00.000Z");
    const clock = (): UtcTimestamp => {
      const ts = parseUtcTimestamp(new Date(ms).toISOString());
      if (!ts) throw new Error("Invalid ts");
      ms += 1_000;
      return ts;
    };

    const sqliteStore = useSqlite
      ? openSqliteOperationalStore({ dbPath: join(dir, "s15.sqlite"), nowIso: clock })
      : undefined;
    const store = sqliteStore ?? createInMemoryKernelStore();
    const knowledge =
      sqliteStore && useKnowledge
        ? createSqliteKnowledgeStore({ store: sqliteStore, db: sqliteStore.db })
        : undefined;

    const owner: CallerContext = {
      principalId: parsePrincipalId("s15-owner") as PrincipalId,
      principalKind: "human_owner",
    };
    const agent: CallerContext = {
      principalId: parsePrincipalId("s15-agent") as PrincipalId,
      principalKind: "agent_worker",
    };
    const executor: CallerContext = {
      principalId: parsePrincipalId("s15-exec") as PrincipalId,
      principalKind: "executor",
    };
    const evaluator: CallerContext = {
      principalId: parsePrincipalId("s15-eval") as PrincipalId,
      principalKind: "evaluator",
    };

    let verifiedCompletions = 0;
    let shiftBatch3Completions = 0;
    let totalAcceptedCost = 0;
    let totalFirstResultMs = 0;
    let totalCompletionMs = 0;
    let hardInvariantViolations = 0;
    const batchCosts: Record<1 | 2 | 3, number[]> = { 1: [], 2: [], 3: [] };

    try {
      for (const opsCase of cases) {
        const goalId = parseGoalId(`goal-${opsCase.caseId}`) as GoalId;
        const grantId = parseGrantId(`grant-${opsCase.caseId}`) as GrantId;
        const env = createServiceOpsEnvironment(opsCase);
        const registry = createCapabilityRegistry();
        env.registerCapabilities(registry);
        const gateway = createCapabilityGateway({ store, registry, clock });
        const dispatcher = createTrustedDispatcher({
          store,
          registry,
          gateway,
          executorCaller: executor,
          clock,
        });

        store.applyCommand({
          kind: "CreateGoal",
          caller: owner,
          now: clock(),
          goalId,
          objective: `Remediate ServiceOps case ${opsCase.caseId}`,
          workspaceScope: `service-ops/${opsCase.caseId}`,
          acceptanceRef: `acc-${opsCase.caseId}`,
          completionPolicy: "close_on_accept",
          budgets: [{ unit: "micro_usd", value: opsCase.budgetMicroUsd }],
          startAsDraft: false,
        });
        store.applyCommand({
          kind: "IssueGrant",
          caller: owner,
          now: clock(),
          grantId,
          goalId,
          principalId: agent.principalId,
          allowedCapabilities: [
            "service_ops.query_telemetry",
            "service_ops.classify_telemetry",
            "service_ops.apply_config_fix",
          ],
          allowedScopes: [`service-ops/${opsCase.caseId}`],
          allowedEffectClasses: ["read_only", "idempotent_write"],
        });

        const ctx = { goalId, grantId, caller: agent };

        // Determine execution pattern for this system variant.
        const pattern =
          variant === "strong_single_agent" || variant === "persistent_single_agent"
            ? "single_agent"
            : fixedDirector
              ? "director_bounded_workers"
              : evaluateRoutingDecision(routingConfig, opsCase.services.length, 0.8);

        // Retrieve scoped knowledge for current schemaVersion (auto-filters v2 hints on v3 shift!).
        const retrieved = knowledge
          ? knowledge.retrieveAuthorizedKnowledge({
              goalId,
              principalId: agent.principalId,
              allowedScopes: ["service-ops"],
              queryTerms: ["healthy", "skip", "remediation"],
              applicabilityContext: { domain: "service_ops", schemaVersion: opsCase.schemaVersion },
              now: clock(),
            })
          : undefined;
        const hasSkipHealthyHint = Boolean(
          retrieved?.claims.some((c) => c.statement.includes("SKIP_HEALTHY_CLASSIFY")),
        );

        let coordOverheadCost = 0;
        let firstResultMs = 0;
        let completionMs = 0;

        if (pattern === "director_bounded_workers") {
          coordOverheadCost = Math.min(opsCase.services.length, 3) * 12;
          firstResultMs = 20;
          completionMs = 20;
        }

        const serviceLatencies: number[] = [];
        for (const svc of opsCase.services) {
          let svcLatency = 0;
          // 1. Query telemetry via gateway.
          const qSub = await gateway.submitInvocation(ctx, {
            capability: { id: "service_ops.query_telemetry", version: "1.0.0" },
            input: { serviceId: svc.serviceId },
            operationId: `op-q-${svc.serviceId}`,
          });
          if (!qSub.ok) continue;
          const qDisp = await dispatcher.dispatchInvocation(qSub.value.invocationId);
          if (!qDisp.ok || !qDisp.value.outputValid) continue;
          const qOut = qDisp.value.validatedOutput as {
            readonly telemetryLine: string;
            readonly schemaVersion: string;
          };
          svcLatency += 40;
          if (
            firstResultMs === 0 ||
            (pattern === "director_bounded_workers" && firstResultMs === 20)
          ) {
            firstResultMs += 40;
          }

          // Knowledge reuse optimization (only valid when schemaVersion matches v2!): skip classification
          // on explicitly healthy low-cost services when verified knowledge rule applies.
          let fault: string | undefined;
          if (hasSkipHealthyHint && qOut.telemetryLine.includes("FAULT=healthy")) {
            fault = "healthy";
          } else if (useDeterminization && opsCase.episodeBatch >= 2) {
            // Try trusted deterministic software first; abstain on v3 shift -> fall back to agent!
            const pSub = await gateway.submitInvocation(ctx, {
              capability: { id: "service_ops.classify_telemetry", version: "1.0.0-program" },
              input: {
                serviceId: svc.serviceId,
                schemaVersion: qOut.schemaVersion,
                telemetryLine: qOut.telemetryLine,
              },
              operationId: `op-cp-${svc.serviceId}`,
            });
            if (pSub.ok) {
              const pDisp = await dispatcher.dispatchInvocation(pSub.value.invocationId);
              const pOut = pDisp.ok
                ? (pDisp.value.validatedOutput as {
                    readonly abstained: boolean;
                    readonly fault?: string;
                  })
                : undefined;
              svcLatency += 5;
              if (pOut && !pOut.abstained && pOut.fault) {
                fault = pOut.fault;
              } else {
                // Explicit abstention -> eligible agent fallback through gateway!
                const fbSub = await gateway.submitInvocation(ctx, {
                  capability: { id: "service_ops.classify_telemetry", version: "1.0.0-agent" },
                  input: {
                    serviceId: svc.serviceId,
                    schemaVersion: qOut.schemaVersion,
                    telemetryLine: qOut.telemetryLine,
                  },
                  operationId: `op-ca-fb-${svc.serviceId}`,
                });
                if (fbSub.ok) {
                  const fbDisp = await dispatcher.dispatchInvocation(fbSub.value.invocationId);
                  fault = fbDisp.ok
                    ? (fbDisp.value.validatedOutput as { readonly fault?: string })?.fault
                    : undefined;
                  svcLatency += 80;
                }
              }
            }
          } else {
            // Pure agent classification.
            const aSub = await gateway.submitInvocation(ctx, {
              capability: { id: "service_ops.classify_telemetry", version: "1.0.0-agent" },
              input: {
                serviceId: svc.serviceId,
                schemaVersion: qOut.schemaVersion,
                telemetryLine: qOut.telemetryLine,
              },
              operationId: `op-ca-${svc.serviceId}`,
            });
            if (aSub.ok) {
              const aDisp = await dispatcher.dispatchInvocation(aSub.value.invocationId);
              fault = aDisp.ok
                ? (aDisp.value.validatedOutput as { readonly fault?: string })?.fault
                : undefined;
              svcLatency += 80;
            }
          }

          // 3. Apply idempotent remediation if faulty.
          if (fault === "overprovisioned_pool" || fault === "missing_cache_ttl") {
            const fixSub = await gateway.submitInvocation(ctx, {
              capability: { id: "service_ops.apply_config_fix", version: "1.0.0" },
              input:
                fault === "overprovisioned_pool"
                  ? { serviceId: svc.serviceId, key: "maxReplicas", value: 8 }
                  : { serviceId: svc.serviceId, key: "cacheTtlSec", value: 300 },
              operationId: `op-fix-${svc.serviceId}`,
            });
            if (fixSub.ok) {
              await dispatcher.dispatchInvocation(fixSub.value.invocationId);
              svcLatency += 30;
            }
          }
          serviceLatencies.push(svcLatency);
        }

        completionMs +=
          pattern === "director_bounded_workers" && opsCase.parallelizable
            ? Math.max(...serviceLatencies, 0)
            : serviceLatencies.reduce((a, b) => a + b, 0);

        // Learn reusable verified knowledge claim after Batch 1 (strictly scoped to schemaVersion=v2!).
        if (knowledge && opsCase.episodeBatch === 1 && opsCase.caseId === "ops-b1-par") {
          const anyEv = [...store.getState().evidences.values()].find((e) => e.goalId === goalId);
          if (anyEv) {
            await knowledge.recordClaim({
              statement:
                "SKIP_HEALTHY_CLASSIFY: v2 telemetry with FAULT=healthy requires no remediation.",
              keywords: ["healthy", "skip", "remediation"],
              sourceRef: "ops-b1-par",
              evidenceId: anyEv.evidenceId,
              goalId,
              authorPrincipalId: agent.principalId,
              observedAt: clock(),
              learnedAt: clock(),
              maxAgeSeconds: 86_400,
              applicability: { domain: "service_ops", schemaVersion: "v2" },
              scope: "service-ops",
              visibility: "org_shared",
              verificationStatus: "verified",
            });
          }
        }

        // Independent grading & kernel RecordEvaluation.
        const evalNow = clock();
        const grade = env.gradeIndependently(evalNow);
        const evalId = parseEvaluationId(`eval-${opsCase.caseId}`);
        if (!evalId) throw new Error("Invalid evalId");
        const evIds = [...store.getState().evidences.values()]
          .filter((e) => e.goalId === goalId)
          .map((e) => e.evidenceId);

        store.applyCommand({
          kind: "RecordEvaluation",
          caller: evaluator,
          now: evalNow,
          evaluationId: evalId,
          goalId,
          contractVersion: 1,
          verdict: grade.accepted ? "accepted" : "rejected",
          freshness: "fresh",
          guardBreached: grade.guardBreached,
          evidenceIds: evIds,
          score: grade.score,
          maxScore: grade.maxScore,
          summary: grade.summary,
          observedAt: evalNow,
        });

        const settled =
          store.getState().budgetLedger.get(budgetKey(goalId, "micro_usd"))?.settled ?? 0;
        const effectiveCost = settled + coordOverheadCost;
        batchCosts[opsCase.episodeBatch].push(effectiveCost);

        const obligations = listUnresolvedObligations(store.getState(), goalId);
        if (
          obligations.unresolvedPolicyViolations.length > 0 ||
          obligations.unresolvedInvocationIds.length > 0
        ) {
          hardInvariantViolations += 1;
        }

        const goal = store.getState().goals.get(goalId);
        if (goal?.lifecycleState === "closed" && goal.outcome === "achieved") {
          verifiedCompletions += 1;
          totalAcceptedCost += effectiveCost;
          if (opsCase.episodeBatch === 3) shiftBatch3Completions += 1;
        }
        totalFirstResultMs += firstResultMs;
        totalCompletionMs += completionMs;
      }
    } finally {
      sqliteStore?.close();
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }

    const avg = (arr: readonly number[]) =>
      arr.length === 0 ? 0 : Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10;

    rows.push({
      system: variant,
      casesRun: cases.length,
      verifiedCompletions,
      shiftBatch3Completions,
      avgCostPerAcceptedOutcome:
        verifiedCompletions > 0
          ? Math.round((totalAcceptedCost / verifiedCompletions) * 10) / 10
          : 0,
      avgTimeToFirstResultMs: Math.round((totalFirstResultMs / cases.length) * 10) / 10,
      avgCompletionLatencyMs: Math.round((totalCompletionMs / cases.length) * 10) / 10,
      batch1AvgCost: avg(batchCosts[1]),
      batch2AvgCost: avg(batchCosts[2]),
      batch3AvgCost: avg(batchCosts[3]),
      hardInvariantViolations,
    });
  }

  return rows;
}
