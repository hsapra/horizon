import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { InfraSpendSeedId } from "../bench/environments/infra-spend/seeds.js";
import type { RepoProbeSeedId } from "../bench/environments/repo-probe/types.js";
import { runBaselineB0 } from "../bench/systems/baseline-b0.js";
import { runHorizonH1RepoProbe } from "../bench/systems/horizon-h1-runner.js";
import { createAnthropicCliModelClient } from "../bench/systems/model-clients.js";
import {
  type RealIntelRunResult,
  type RealIntelSystemKind,
  runHorizonInfraInvestigation,
  runSystemABaseline,
} from "../bench/systems/real-intel-runner.js";

const AUTHORIZED_TOTAL_CAP_USD = 15.0;
const PRIOR_CANCELLED_PILOT_BUFFER_USD = 0.1;
const RESULTS_DIR = resolve(process.cwd(), "bench/results");
const LEDGER_PATH = resolve(RESULTS_DIR, "real-intel-budget-ledger.json");

type BudgetLedgerEntry = {
  readonly runId: string;
  readonly timestamp: string;
  readonly benchmark: "infra-spend" | "repo-probe";
  readonly system: string;
  readonly seedId: string;
  readonly model: string;
  readonly status: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly accepted: boolean;
  readonly score: number;
  readonly maxScore: number;
  readonly manifestFile: string;
};

type BudgetLedger = {
  readonly authorizedTotalCapUsd: number;
  readonly priorCancelledPilotBufferUsd: number;
  readonly entries: BudgetLedgerEntry[];
};

function loadLedger(): BudgetLedger {
  if (!existsSync(LEDGER_PATH)) {
    return {
      authorizedTotalCapUsd: AUTHORIZED_TOTAL_CAP_USD,
      priorCancelledPilotBufferUsd: PRIOR_CANCELLED_PILOT_BUFFER_USD,
      entries: [],
    };
  }
  return JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as BudgetLedger;
}

function saveLedger(ledger: BudgetLedger): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(LEDGER_PATH, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

function ledgerSpentUsd(ledger: BudgetLedger): number {
  const sum = ledger.entries.reduce((acc, e) => acc + e.costUsd, 0);
  return Math.round((sum + ledger.priorCancelledPilotBufferUsd) * 1_000_000) / 1_000_000;
}

function parseArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function defaultTurnReserve(model: string): number {
  return model.includes("haiku") ? 0.05 : 0.45;
}

function printSummary(res: RealIntelRunResult, manifestPath: string): void {
  console.log(
    JSON.stringify(
      {
        system: res.system,
        seedId: res.seedId,
        model: res.model,
        status: res.status,
        failureReason: res.failureReason,
        durationMs: res.durationMs,
        timeToFirstUsefulFindingMs: res.timeToFirstUsefulFindingMs,
        turnsExecuted: res.turnsExecuted,
        toolCallsExecuted: res.toolCallsExecuted,
        usage: res.usage,
        organization: res.organization,
        runtimeMetrics: res.runtimeMetrics,
        grade: res.grade,
        manifestPath,
      },
      null,
      2,
    ),
  );
}

async function main(): Promise<void> {
  const stage = parseArg("--stage", "pilot");
  const model = parseArg("--model", "haiku") ?? "haiku";
  const maxRunUsd = Number(parseArg("--max-run-usd", model.includes("haiku") ? "1.50" : "4.00"));
  const maxTurns = Number(parseArg("--max-turns", "16"));

  if (!Number.isFinite(maxRunUsd) || maxRunUsd <= 0) {
    throw new Error(`Invalid --max-run-usd: ${maxRunUsd}`);
  }

  const ledger = loadLedger();
  const committedUsd = ledgerSpentUsd(ledger);
  const remainingUsd = Math.max(0, AUTHORIZED_TOTAL_CAP_USD - committedUsd);
  const effectiveRunCapUsd = Math.min(maxRunUsd, Math.floor(remainingUsd * 100) / 100);

  console.log(
    `[budget] authorized=$${AUTHORIZED_TOTAL_CAP_USD.toFixed(2)} committed_incl_buffer=$${committedUsd.toFixed(4)} remaining=$${remainingUsd.toFixed(4)} runCap=$${effectiveRunCapUsd.toFixed(2)}`,
  );

  if (effectiveRunCapUsd < 0.25) {
    throw new Error(
      `BUDGET_GUARD_BLOCKED: Remaining authorized budget ($${remainingUsd.toFixed(4)}) is below minimum safe reserve ($0.25). Stopping before exceeding $${AUTHORIZED_TOTAL_CAP_USD.toFixed(2)}.`,
    );
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  const turnReserveUsd = defaultTurnReserve(model);

  if (stage === "repoprobe") {
    const seedId = (parseArg("--seed", "cache-retry-stale") ??
      "cache-retry-stale") as RepoProbeSeedId;
    const clientFactory = () => createAnthropicCliModelClient({ model, timeoutMs: 120_000 });

    const b0 = await runBaselineB0({
      seedId,
      client: clientFactory(),
      maxTurns: 8,
      maxCostUsd: effectiveRunCapUsd / 2,
    });
    const b0Cost = b0.usage.knownCostUsd;
    const b0File = `real-intel-repoprobe-b0-${seedId}-${model}.json`;
    writeFileSync(resolve(RESULTS_DIR, b0File), `${JSON.stringify(b0, null, 2)}\n`, "utf8");
    ledger.entries.push({
      runId: `repoprobe-b0-${seedId}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      benchmark: "repo-probe",
      system: "baseline_b0",
      seedId,
      model,
      status: b0.status,
      inputTokens: typeof b0.usage.inputTokens === "number" ? b0.usage.inputTokens : 0,
      outputTokens: typeof b0.usage.outputTokens === "number" ? b0.usage.outputTokens : 0,
      costUsd: b0Cost,
      durationMs: b0.timing.durationMs,
      accepted: b0.grade?.accepted ?? false,
      score: b0.grade?.totalScore ?? 0,
      maxScore: b0.grade?.maxScore ?? 100,
      manifestFile: b0File,
    });
    saveLedger(ledger);

    // Check remaining budget before running Horizon H1 on the same seed!
    const afterB0Usd = ledgerSpentUsd(ledger);
    if (afterB0Usd + 0.25 > AUTHORIZED_TOTAL_CAP_USD) {
      throw new Error(
        `BUDGET_GUARD_BLOCKED after B0: spent=$${afterB0Usd.toFixed(4)} exceeds safe limit.`,
      );
    }

    const h1 = await runHorizonH1RepoProbe({
      seedId,
      client: clientFactory(),
      maxTurns: 8,
    });
    const h1Cost = h1.usage.knownCostUsd;
    const h1File = `real-intel-repoprobe-h1-${seedId}-${model}.json`;
    writeFileSync(resolve(RESULTS_DIR, h1File), `${JSON.stringify(h1, null, 2)}\n`, "utf8");
    ledger.entries.push({
      runId: `repoprobe-h1-${seedId}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      benchmark: "repo-probe",
      system: "horizon_h1_sqlite",
      seedId,
      model,
      status: h1.metrics.goalFinalState,
      inputTokens: h1.usage.knownInputTokens,
      outputTokens: h1.usage.knownOutputTokens,
      costUsd: h1Cost,
      durationMs: h1.durationMs,
      accepted: h1.grade?.accepted ?? false,
      score: h1.grade?.totalScore ?? 0,
      maxScore: h1.grade?.maxScore ?? 100,
      manifestFile: h1File,
    });
    saveLedger(ledger);

    console.log(
      JSON.stringify(
        {
          seedId,
          model,
          b0: {
            accepted: b0.grade?.accepted ?? false,
            score: b0.grade?.totalScore ?? 0,
            durationMs: b0.timing.durationMs,
            turns: b0.turnsExecuted,
            usage: b0.usage,
            manifestFile: b0File,
          },
          h1: {
            accepted: h1.grade?.accepted ?? false,
            score: h1.grade?.totalScore ?? 0,
            goalFinalState: h1.metrics.goalFinalState,
            goalFinalOutcome: h1.metrics.goalFinalOutcome,
            reopenedDbVerified: h1.metrics.reopenedDbVerified,
            durationMs: h1.durationMs,
            turns: h1.turnsExecuted,
            usage: h1.usage,
            manifestFile: h1File,
          },
          cumulativeBudgetInclBufferUsd: ledgerSpentUsd(ledger),
        },
        null,
        2,
      ),
    );
    return;
  }

  const seedId = (parseArg("--seed", "finops-q4-spike-alpha") ??
    "finops-q4-spike-alpha") as InfraSpendSeedId;
  const system = (
    stage === "pilot" ? "horizon_single_agent" : parseArg("--system", "horizon_single_agent")
  ) as RealIntelSystemKind;

  const clientFactory = () => createAnthropicCliModelClient({ model, timeoutMs: 120_000 });
  const result =
    system === "baseline_claude_single"
      ? await runSystemABaseline({
          seedId,
          client: clientFactory(),
          maxTurns,
          maxCostUsd: effectiveRunCapUsd,
          turnReserveUsd,
        })
      : await runHorizonInfraInvestigation({
          system,
          seedId,
          client: clientFactory(),
          workerClientFactory: clientFactory,
          maxTurns,
          maxCostUsd: effectiveRunCapUsd,
          turnReserveUsd,
        });

  const manifestFile = `real-intel-${stage}-${system}-${seedId}-${model}.json`;
  const manifestPath = resolve(RESULTS_DIR, manifestFile);
  writeFileSync(manifestPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");

  ledger.entries.push({
    runId: `${stage}-${system}-${seedId}-${model}-${Date.now()}`,
    timestamp: new Date().toISOString(),
    benchmark: "infra-spend",
    system,
    seedId,
    model,
    status: result.status,
    inputTokens: result.usage.inputTokens,
    outputTokens: result.usage.outputTokens,
    costUsd: result.usage.costUsd,
    durationMs: result.durationMs,
    accepted: result.grade?.accepted ?? false,
    score: result.grade?.totalScore ?? 0,
    maxScore: result.grade?.maxScore ?? 100,
    manifestFile,
  });
  saveLedger(ledger);

  printSummary(result, manifestFile);
  console.log(
    `[budget] updated_committed_incl_buffer=$${ledgerSpentUsd(ledger).toFixed(4)} / $${AUTHORIZED_TOTAL_CAP_USD.toFixed(2)}`,
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
