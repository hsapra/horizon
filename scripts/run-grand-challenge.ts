import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type HorizonCrewMode,
  type PersistedCrewMetadata,
  runHorizonCrewSegment,
} from "../bench/grand-challenge/horizon-crew-runtime.js";
import { runPersistentSingleAgentBaseline } from "../bench/grand-challenge/persistent-baseline.js";
import { calibrateRevOpsSeed } from "../bench/grand-challenge/revenue-ops/calibration.js";
import type { RevOpsSeedId } from "../bench/grand-challenge/revenue-ops/types.js";
import { createAnthropicCliModelClient } from "../bench/systems/model-clients.js";

const EMERGENCY_CEILING_USD = 100.0;
const RESULTS_DIR = resolve(process.cwd(), "bench/results/grand-challenge");
const LEDGER_PATH = resolve(RESULTS_DIR, "grand-challenge-budget-ledger.json");

type GcLedgerEntry = {
  readonly runId: string;
  readonly timestamp: string;
  readonly system: string;
  readonly seedId: RevOpsSeedId;
  readonly model: string;
  readonly totalDays: number;
  readonly status: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  readonly verifiedConversions: number;
  readonly cxScore: number;
  readonly guardrailsClean: boolean;
  readonly manifestPath: string;
};

type GcLedger = {
  readonly emergencyCeilingUsd: number;
  readonly entries: GcLedgerEntry[];
};

function loadLedger(): GcLedger {
  if (!existsSync(LEDGER_PATH)) {
    return { emergencyCeilingUsd: EMERGENCY_CEILING_USD, entries: [] };
  }
  return JSON.parse(readFileSync(LEDGER_PATH, "utf8")) as GcLedger;
}

function saveLedger(ledger: GcLedger): void {
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(LEDGER_PATH, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
}

function ledgerSpentUsd(ledger: GcLedger): number {
  return Math.round(ledger.entries.reduce((s, e) => s + e.costUsd, 0) * 1_000_000) / 1_000_000;
}

function parseArg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return fallback;
}

function spawnSegmentChild(
  args: readonly string[],
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [
        "--experimental-sqlite",
        "--no-warnings=ExperimentalWarning",
        "--import",
        "tsx",
        resolve(process.cwd(), "scripts/run-grand-challenge.ts"),
        ...args,
      ],
      { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr.on("data", (d: Buffer) => {
      const text = d.toString("utf8");
      stderr += text;
      process.stderr.write(text);
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function main(): Promise<void> {
  const cmd = parseArg("--cmd", "segment") ?? "segment";
  const seedId = (parseArg("--seed", "revops-eval-main-01") ??
    "revops-eval-main-01") as RevOpsSeedId;
  const model = parseArg("--model", "sonnet") ?? "sonnet";
  const totalDays = Number(parseArg("--days", "30"));
  const maxRunUsd = Number(parseArg("--max-run-usd", "20.0"));
  const maxTurns = Number(parseArg("--max-turns", "16"));

  mkdirSync(RESULTS_DIR, { recursive: true });
  const ledger = loadLedger();
  const spent = ledgerSpentUsd(ledger);
  const remaining = Math.max(0, EMERGENCY_CEILING_USD - spent);
  const effectiveCap = Math.min(maxRunUsd, Math.floor(remaining * 100) / 100);

  if (cmd === "calibrate") {
    const cal = calibrateRevOpsSeed(seedId, totalDays);
    const outPath = resolve(RESULTS_DIR, `calibration-${seedId}-${totalDays}d.json`);
    writeFileSync(outPath, `${JSON.stringify(cal, null, 2)}\n`, "utf8");
    console.log(
      JSON.stringify({ seedId, totalDays, calibration: cal.calibration, outPath }, null, 2),
    );
    return;
  }

  console.log(
    `[gc-budget] ceiling=$${EMERGENCY_CEILING_USD.toFixed(2)} spent=$${spent.toFixed(4)} remaining=$${remaining.toFixed(4)} runCap=$${effectiveCap.toFixed(2)}`,
  );
  if (effectiveCap < 0.5) {
    throw new Error(
      `EMERGENCY_CEILING_REACHED: remaining $${remaining.toFixed(4)} below $0.50 safe reserve.`,
    );
  }

  const cal = calibrateRevOpsSeed(seedId, totalDays);
  const clientFactory = () => createAnthropicCliModelClient({ model, timeoutMs: 180_000 });
  const turnReserveUsd = model.includes("haiku") ? 0.05 : 0.35;

  if (cmd === "baseline") {
    const runTag =
      parseArg("--tag", `baseline-${seedId}-${model}`) ?? `baseline-${seedId}-${model}`;
    const stateDir = resolve(RESULTS_DIR, runTag);
    const res = await runPersistentSingleAgentBaseline({
      stateDir,
      seedId,
      totalDays,
      clientFactory,
      maxCostUsd: effectiveCap,
      turnReserveUsd,
      maxTurnsPerActivation: maxTurns,
      calibration: cal.calibration,
    });
    const manifestPath = resolve(RESULTS_DIR, `${runTag}-manifest.json`);
    writeFileSync(manifestPath, `${JSON.stringify(res, null, 2)}\n`, "utf8");
    ledger.entries.push({
      runId: `${runTag}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      system: res.system,
      seedId,
      model,
      totalDays,
      status: res.status,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      costUsd: res.usage.costUsd,
      durationMs: res.durationMs,
      verifiedConversions: res.finalEvaluation.verifiedQualifiedConversions,
      cxScore: res.finalEvaluation.customerExperienceScore,
      guardrailsClean: res.finalEvaluation.guardrailsClean,
      manifestPath: `${runTag}-manifest.json`,
    });
    saveLedger(ledger);
    console.log(
      JSON.stringify(
        {
          system: res.system,
          seedId,
          model,
          status: res.status,
          durationMs: res.durationMs,
          activationsCompleted: res.activationsCompleted,
          usage: res.usage,
          finalEvaluation: res.finalEvaluation,
          cumulativeSpentUsd: ledgerSpentUsd(ledger),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (cmd === "full_with_restart") {
    // Runs Phase 1 (Days 0 -> splitDay) in Child Process 1, terminates Child Process 1 cleanly/cold,
    // then spawns a brand-new Child Process 2 to recover from SQLite + world.json and complete Days splitDay -> totalDays!
    const mode = (parseArg("--mode", "full_horizon") ?? "full_horizon") as HorizonCrewMode;
    const splitDay = Number(parseArg("--split-day", "14"));
    const runTag = parseArg("--tag", `${mode}-${seedId}-${model}`) ?? `${mode}-${seedId}-${model}`;
    const stateDir = resolve(RESULTS_DIR, runTag);
    const importKb = parseArg("--import-kb");

    console.log(
      `[gc-restart-orchestrator] Phase 1: spawning isolated OS process for Days 0..${splitDay} (${stateDir})`,
    );
    const p1Args = [
      "--cmd",
      "segment",
      "--mode",
      mode,
      "--seed",
      seedId,
      "--model",
      model,
      "--days",
      String(totalDays),
      "--stop-after-day",
      String(splitDay),
      "--max-run-usd",
      String(effectiveCap),
      "--max-turns",
      String(maxTurns),
      "--state-dir",
      stateDir,
      "--no-ledger",
      ...(importKb ? ["--import-kb", importKb] : []),
    ];
    const p1 = await spawnSegmentChild(p1Args);
    if (p1.code !== 0) {
      throw new Error(`Phase 1 child process failed with code ${p1.code}.`);
    }

    console.log(
      `[gc-restart-orchestrator] Process 1 terminated. Spawning fresh cold OS process for Days ${splitDay}..${totalDays}...`,
    );
    const p2Args = [
      "--cmd",
      "segment",
      "--mode",
      mode,
      "--seed",
      seedId,
      "--model",
      model,
      "--days",
      String(totalDays),
      "--stop-after-day",
      String(totalDays),
      "--max-run-usd",
      String(effectiveCap),
      "--max-turns",
      String(maxTurns),
      "--state-dir",
      stateDir,
      "--no-ledger",
    ];
    const p2 = await spawnSegmentChild(p2Args);
    if (p2.code !== 0) {
      throw new Error(`Phase 2 child process failed with code ${p2.code}.`);
    }

    const finalMeta = JSON.parse(
      readFileSync(resolve(stateDir, "crew-meta.json"), "utf8"),
    ) as PersistedCrewMetadata;
    const finalEval = finalMeta.checkpoints[finalMeta.checkpoints.length - 1]?.evaluation;
    const manifestPath = resolve(RESULTS_DIR, `${runTag}-manifest.json`);
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ metadata: finalMeta, finalEvaluation: finalEval }, null, 2)}\n`,
      "utf8",
    );

    ledger.entries.push({
      runId: `${runTag}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      system: mode,
      seedId,
      model,
      totalDays,
      status: finalMeta.status,
      inputTokens: finalMeta.totalInputTokens,
      outputTokens: finalMeta.totalOutputTokens,
      costUsd: finalMeta.totalCostUsd,
      durationMs: finalMeta.totalWallClockMs,
      verifiedConversions: finalEval?.verifiedQualifiedConversions ?? 0,
      cxScore: finalEval?.customerExperienceScore ?? 0,
      guardrailsClean: finalEval?.guardrailsClean ?? false,
      manifestPath: `${runTag}-manifest.json`,
    });
    saveLedger(ledger);
    console.log(
      `[gc-restart-orchestrator] COMPLETED ${runTag}: conv=${finalEval?.verifiedQualifiedConversions}, cx=${finalEval?.customerExperienceScore}, cost=$${finalMeta.totalCostUsd.toFixed(4)}, restarts=${finalMeta.restartRecoveryEvents.length}, cumulative=$${ledgerSpentUsd(ledger).toFixed(4)}`,
    );
    return;
  }

  // Default: single segment (either standalone run or child process invoked by full_with_restart)
  const mode = (parseArg("--mode", "full_horizon") ?? "full_horizon") as HorizonCrewMode;
  const stopAfterDay = Number(parseArg("--stop-after-day", String(totalDays)));
  const runTag = parseArg("--tag", `${mode}-${seedId}-${model}`) ?? `${mode}-${seedId}-${model}`;
  const stateDir = parseArg("--state-dir") ?? resolve(RESULTS_DIR, runTag);
  const importKb = parseArg("--import-kb");
  const noLedger = process.argv.includes("--no-ledger");

  const { metadata, finalEvaluation } = await runHorizonCrewSegment({
    stateDir,
    mode,
    seedId,
    totalDays,
    stopAfterDay,
    clientFactory,
    maxCostUsd: effectiveCap,
    turnReserveUsd,
    maxTurnsPerActivation: maxTurns,
    calibration: cal.calibration,
    ...(importKb ? { importOrgKnowledgeFromDbPath: importKb } : {}),
  });

  if (!noLedger) {
    const manifestPath = resolve(RESULTS_DIR, `${runTag}-manifest.json`);
    writeFileSync(
      manifestPath,
      `${JSON.stringify({ metadata, finalEvaluation }, null, 2)}\n`,
      "utf8",
    );
    ledger.entries.push({
      runId: `${runTag}-${Date.now()}`,
      timestamp: new Date().toISOString(),
      system: mode,
      seedId,
      model,
      totalDays,
      status: metadata.status,
      inputTokens: metadata.totalInputTokens,
      outputTokens: metadata.totalOutputTokens,
      costUsd: metadata.totalCostUsd,
      durationMs: metadata.totalWallClockMs,
      verifiedConversions: finalEvaluation.verifiedQualifiedConversions,
      cxScore: finalEvaluation.customerExperienceScore,
      guardrailsClean: finalEvaluation.guardrailsClean,
      manifestPath: `${runTag}-manifest.json`,
    });
    saveLedger(ledger);
  }

  console.log(
    JSON.stringify(
      {
        mode,
        seedId,
        stopAfterDay,
        status: metadata.status,
        activationsCompleted: metadata.activationsCompleted,
        usage: {
          inputTokens: metadata.totalInputTokens,
          outputTokens: metadata.totalOutputTokens,
          costUsd: metadata.totalCostUsd,
        },
        orgDecisionsCount: metadata.orgDecisions.length,
        knowledgePublished: metadata.knowledgePublishedCount,
        knowledgeRetrieved: metadata.knowledgeRetrievedTotal,
        softwareProposals: metadata.softwareProposals.length,
        evolutionCycles: metadata.evolutionCycles.length,
        restartsRecovered: metadata.restartRecoveryEvents.length,
        finalEvaluation,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
