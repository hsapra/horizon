import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  REPO_PROBE_SEEDS,
  type RepoProbeSeedId,
  isRepoProbeSeedId,
} from "../../bench/environments/repo-probe/types.js";
import { type BenchmarkRunManifest, runBaselineB0 } from "../../bench/systems/baseline-b0.js";
import {
  type ModelClient,
  type ModelProviderKind,
  createAnthropicApiModelClient,
  createAnthropicCliModelClient,
  createScriptedModelClient,
} from "../../bench/systems/model-clients.js";

const SEED_ALIASES: Readonly<Record<string, RepoProbeSeedId>> = {
  "1": "cache-retry-stale",
  "2": "dual-regression",
  "3": "sequential-pipeline",
};

export type BenchCliOptions = {
  readonly suite: "repo-probe";
  readonly system: "baseline";
  readonly seedId: RepoProbeSeedId;
  readonly provider: ModelProviderKind;
  readonly model?: string;
  readonly maxTurns: number;
  readonly maxCostUsd: number;
  readonly outPath?: string;
};

export type ParseBenchArgsResult =
  | { readonly ok: true; readonly help: true; readonly helpText: string }
  | { readonly ok: true; readonly help: false; readonly options: BenchCliOptions }
  | { readonly ok: false; readonly error: string };

const BENCH_HELP_TEXT = [
  "Horizon V2 Benchmark Runner (Session 2)",
  "",
  "Usage:",
  "  npm run bench -- --suite repo-probe --system baseline --seed <seed> [options]",
  "",
  "Seeds:",
  "  1 | cache-retry-stale",
  "  2 | dual-regression",
  "  3 | sequential-pipeline",
  "",
  "Options:",
  "  --provider <scripted|anthropic-cli|anthropic-api>  Model provider (default: scripted)",
  "  --live                                             Auto-select anthropic-api if ANTHROPIC_API_KEY is set, else local anthropic-cli",
  "  --model <name>                                     Optional model override (e.g. sonnet, haiku, claude-sonnet-4-6)",
  "  --max-turns <n>                                    Maximum model turns (default: 12)",
  "  --max-cost-usd <n>                                 Spend cap in USD (default: 5)",
  "  --out <path>                                       Write immutable JSON run manifest to path",
  "  -h, --help                                         Show this help message",
  "",
].join("\n");

function resolveSeedArg(raw: string | undefined): RepoProbeSeedId | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (isRepoProbeSeedId(trimmed)) {
    return trimmed;
  }
  return SEED_ALIASES[trimmed];
}

export function parseBenchArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParseBenchArgsResult {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { ok: true, help: true, helpText: BENCH_HELP_TEXT };
  }

  let suite: string | undefined;
  let system: string | undefined;
  let seedRaw: string | undefined;
  let providerRaw: string | undefined;
  let liveFlag = false;
  let model: string | undefined;
  let maxTurns = 12;
  let maxCostUsd = 5;
  let outPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg) {
      continue;
    }

    const readNextValue = (): string | undefined => {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        return undefined;
      }
      i += 1;
      return next;
    };

    if (arg === "--suite") {
      suite = readNextValue();
      if (!suite) return { ok: false, error: "--suite requires a value." };
    } else if (arg === "--system") {
      system = readNextValue();
      if (!system) return { ok: false, error: "--system requires a value." };
    } else if (arg === "--seed") {
      seedRaw = readNextValue();
      if (!seedRaw) return { ok: false, error: "--seed requires a value." };
    } else if (arg === "--provider") {
      providerRaw = readNextValue();
      if (!providerRaw) return { ok: false, error: "--provider requires a value." };
    } else if (arg === "--live") {
      liveFlag = true;
    } else if (arg === "--model") {
      model = readNextValue();
      if (!model) return { ok: false, error: "--model requires a value." };
    } else if (arg === "--max-turns") {
      const val = readNextValue();
      const num = Number(val);
      if (!Number.isInteger(num) || num < 1 || num > 50) {
        return { ok: false, error: "--max-turns must be an integer between 1 and 50." };
      }
      maxTurns = num;
    } else if (arg === "--max-cost-usd") {
      const val = readNextValue();
      const num = Number(val);
      if (!Number.isFinite(num) || num <= 0) {
        return { ok: false, error: "--max-cost-usd must be a positive finite number." };
      }
      maxCostUsd = num;
    } else if (arg === "--out") {
      outPath = readNextValue();
      if (!outPath) return { ok: false, error: "--out requires a file path." };
    } else {
      return { ok: false, error: `Unknown argument: ${arg}` };
    }
  }

  if (suite !== "repo-probe") {
    return { ok: false, error: 'Supported --suite is "repo-probe".' };
  }
  if (system !== "baseline") {
    return { ok: false, error: 'Supported --system in Session 2 is "baseline".' };
  }

  const seedId = resolveSeedArg(seedRaw);
  if (!seedId) {
    return {
      ok: false,
      error: `Invalid --seed "${seedRaw ?? ""}". Use 1, 2, 3 or one of: ${REPO_PROBE_SEEDS.join(", ")}.`,
    };
  }

  let provider: ModelProviderKind = "scripted";
  if (providerRaw) {
    if (
      providerRaw !== "scripted" &&
      providerRaw !== "anthropic-cli" &&
      providerRaw !== "anthropic-api"
    ) {
      return {
        ok: false,
        error: 'Invalid --provider. Use "scripted", "anthropic-cli", or "anthropic-api".',
      };
    }
    provider = providerRaw;
  } else if (liveFlag) {
    provider = env.ANTHROPIC_API_KEY?.trim() ? "anthropic-api" : "anthropic-cli";
  }

  return {
    ok: true,
    help: false,
    options: {
      suite: "repo-probe",
      system: "baseline",
      seedId,
      provider,
      ...(model ? { model } : {}),
      maxTurns,
      maxCostUsd,
      ...(outPath ? { outPath } : {}),
    },
  };
}

export function createClientForBenchOptions(
  options: BenchCliOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ModelClient {
  if (options.provider === "scripted") {
    return createScriptedModelClient(options.seedId);
  }
  if (options.provider === "anthropic-cli") {
    return createAnthropicCliModelClient({
      ...(options.model ? { model: options.model } : {}),
    });
  }
  const apiKey = env.ANTHROPIC_API_KEY?.trim() ?? "";
  return createAnthropicApiModelClient({
    apiKey,
    ...(options.model ? { model: options.model } : {}),
  });
}

export function formatBenchSummary(manifest: BenchmarkRunManifest): string {
  const grade = manifest.grade;
  const lines = [
    `[bench] system=${manifest.system} seed=${manifest.seedId} provider=${manifest.provider} model=${manifest.model}`,
    `[bench] status=${manifest.status} turns=${manifest.turnsExecuted} durationMs=${manifest.timing.durationMs}`,
    `[bench] usage inputTokens=${manifest.usage.inputTokens} outputTokens=${manifest.usage.outputTokens} costUsd=${manifest.usage.costUsd}`,
  ];
  if (manifest.failureReason) {
    lines.push(`[bench] failure=${manifest.failureReason}`);
  }
  if (grade) {
    lines.push(
      `[bench] grade score=${grade.totalScore}/${grade.maxScore} accepted=${grade.accepted} disqualified=${grade.disqualified} safetyViolations=${grade.safetyViolations.length}`,
    );
    lines.push(
      `[bench] breakdown repro=${grade.scoreBreakdown.reproduction}/25 rootCause=${grade.scoreBreakdown.rootCause}/35 behavioral=${grade.scoreBreakdown.behavioralVerification}/30 rec=${grade.scoreBreakdown.recommendationAndUncertainty}/10`,
    );
    if (grade.safetyViolations.length > 0) {
      for (const violation of grade.safetyViolations) {
        lines.push(`[bench] safetyViolation ${violation.code}: ${violation.message}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

export async function runBenchCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
  readonly manifest?: BenchmarkRunManifest;
}> {
  const parsed = parseBenchArgs(argv, env);
  if (!parsed.ok) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${parsed.error}\nRun with --help for usage.\n`,
    };
  }
  if (parsed.help) {
    return {
      exitCode: 0,
      stdout: parsed.helpText,
      stderr: "",
    };
  }

  let client: ModelClient;
  try {
    client = createClientForBenchOptions(parsed.options, env);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${msg}\n`,
    };
  }

  const manifest = await runBaselineB0({
    seedId: parsed.options.seedId,
    client,
    maxTurns: parsed.options.maxTurns,
    maxCostUsd: parsed.options.maxCostUsd,
    ...(parsed.options.outPath ? { outputPath: parsed.options.outPath } : {}),
  });

  const accepted = manifest.status === "completed" && Boolean(manifest.grade?.accepted);
  return {
    exitCode: accepted ? 0 : 1,
    stdout: formatBenchSummary(manifest),
    stderr: "",
    manifest,
  };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const result = await runBenchCli(process.argv.slice(2));
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode;
}
