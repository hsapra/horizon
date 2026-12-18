import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResourceAmount } from "../core/amounts.js";
import { type UtcTimestamp, parseGoalId, parseUtcTimestamp } from "../core/ids.js";
import type { CompletionPolicy } from "../core/types.js";
import {
  type HorizonRuntimeConfig,
  buildDefaultRuntimeConfig,
  loadRuntimeConfigFromFile,
} from "../runtime/config.js";
import {
  type ModelActionDecision,
  createScriptedRuntimeModelProvider,
} from "../runtime/model-provider.js";
import { registerReadOnlyRepoCapabilities } from "../runtime/repo-inspect-capabilities.js";
import { createHorizonRuntimeService } from "../runtime/service.js";

export const CLI_VERSION = "0.0.1-v2.0";

export type CliResult = {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
};

const HELP_TEXT = [
  `Horizon V2 (${CLI_VERSION}) — general-purpose goal-native runtime`,
  "",
  "Usage:",
  "  npm run horizon -- [--help | --version]",
  "  npm run horizon -- goal create --id <goalId> --objective <text> [--scope <scope>] [--db <path>] [--config <file>] [--draft] [--policy close_on_accept|keep_active] [--budget-calls <n>] [--budget-usd <micro_usd>] [--json]",
  "  npm run horizon -- goal run --id <goalId> --workspace <dir> [--db <path>] [--config <file>] [--max-turns <n>] [--json]",
  "  npm run horizon -- goal inspect --id <goalId> [--db <path>] [--config <file>] [--json]",
  "  npm run horizon -- goal pause --id <goalId> [--reason <text>] [--db <path>] [--config <file>] [--json]",
  "  npm run horizon -- goal resume --id <goalId> [--reason <text>] [--db <path>] [--config <file>] [--json]",
  "  npm run horizon -- goal cancel --id <goalId> [--reason <text>] [--db <path>] [--config <file>] [--json]",
  "  npm run horizon -- runtime health [--db <path>] [--config <file>] [--json]",
  "  npm run horizon -- runtime diagnostics [--db <path>] [--config <file>] [--json]",
  "  npm run horizon -- runtime backup --dest <path> [--db <path>] [--config <file>] [--json]",
  "  npm run bench -- --suite repo-probe --system baseline --seed <1|2|3> [--live]",
  "",
  "Options:",
  "  -h, --help     Show this help message",
  "  -v, --version  Show the CLI version",
  "",
].join("\n");

function nowUtc(): UtcTimestamp {
  const ts = parseUtcTimestamp(new Date().toISOString());
  if (!ts) throw new Error("System clock produced invalid UTC timestamp.");
  return ts;
}

function parseFlags(args: readonly string[]): {
  readonly flags: ReadonlyMap<string, string | boolean>;
  readonly positionals: readonly string[];
} {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { flags, positionals };
}

function getStringFlag(
  flags: ReadonlyMap<string, string | boolean>,
  key: string,
): string | undefined {
  const v = flags.get(key);
  return typeof v === "string" ? v : undefined;
}

function hasBoolFlag(flags: ReadonlyMap<string, string | boolean>, key: string): boolean {
  return flags.get(key) === true;
}

function formatOut(asJson: boolean, payload: unknown, humanLines: readonly string[]): string {
  return asJson ? `${JSON.stringify(payload, null, 2)}\n` : `${humanLines.join("\n")}\n`;
}

function resolveConfigFromFlags(
  flags: ReadonlyMap<string, string | boolean>,
):
  | { readonly ok: true; readonly config: HorizonRuntimeConfig }
  | { readonly ok: false; readonly stderr: string } {
  const configPath = getStringFlag(flags, "config");
  const dbOverride = getStringFlag(flags, "db");
  if (configPath) {
    const loaded = loadRuntimeConfigFromFile(resolve(configPath));
    if (!loaded.ok) {
      return { ok: false, stderr: `Invalid config file: ${loaded.errors.join("; ")}\n` };
    }
    if (dbOverride) {
      return {
        ok: true,
        config: {
          ...loaded.config,
          storage: { ...loaded.config.storage, dbPath: resolve(dbOverride) },
        },
      };
    }
    return { ok: true, config: loaded.config };
  }
  return {
    ok: true,
    config: buildDefaultRuntimeConfig({
      dbPath: resolve(dbOverride ?? ".horizon/horizon.sqlite"),
    }),
  };
}

/**
 * Synchronous CLI entrypoint preserved for Session 1 compatibility (`--help`, `--version`).
 */
export function runCli(argv: readonly string[]): CliResult {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    if (argv.length > 1) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unexpected extra argument: ${argv[1]}\nRun with --help for usage.\n`,
      };
    }
    return { exitCode: 0, stdout: HELP_TEXT, stderr: "" };
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return { exitCode: 0, stdout: `horizon ${CLI_VERSION}\n`, stderr: "" };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown argument: ${argv[0]}\nRun with --help for usage.\n`,
  };
}

/**
 * Thin CLI client delegating all operational commands to the standalone `HorizonRuntimeService`.
 */
export async function runCliAsync(
  argv: readonly string[],
  options?: { readonly clock?: () => UtcTimestamp },
): Promise<CliResult> {
  if (
    argv.length === 0 ||
    argv[0] === "--help" ||
    argv[0] === "-h" ||
    argv[0] === "--version" ||
    argv[0] === "-v"
  ) {
    return runCli(argv);
  }

  const commandGroup = argv[0];
  if (commandGroup !== "goal" && commandGroup !== "runtime") {
    return runCli(argv);
  }

  const sub = argv[1];
  const { flags } = parseFlags(argv.slice(2));
  const asJson = hasBoolFlag(flags, "json");
  const clock = options?.clock ?? nowUtc;

  const resolvedCfg = resolveConfigFromFlags(flags);
  if (!resolvedCfg.ok) {
    return { exitCode: 1, stdout: "", stderr: resolvedCfg.stderr };
  }

  const service = createHorizonRuntimeService({
    config: resolvedCfg.config,
    clock,
  });

  const started = await service.start();
  try {
    if (commandGroup === "runtime") {
      if (sub === "health") {
        const health = await service.getHealth();
        return {
          exitCode: 0,
          stdout: formatOut(asJson, health, [
            `Status: ${health.status} | Tenant: ${health.tenantId} (${health.deploymentMode})`,
            `DB readable: ${health.dbReadable} | Migrations: [${health.schemaMigrations.join(", ")}]`,
            `Goals active: ${health.activeGoals} | Unknown invocations: ${health.unresolvedUnknownInvocations} | Held unknown: ${health.heldUnknownReservations}`,
            `Inference: ${health.inferenceProviderKind} (${health.inferenceModel}) | Sandbox: ${health.sandboxProviderId} (certified=${health.sandboxCertified})`,
          ]),
          stderr: "",
        };
      }
      if (sub === "diagnostics") {
        const diag = await service.getDiagnostics();
        return {
          exitCode: 0,
          stdout: formatOut(asJson, diag, [
            `Diagnostics (${diag.health.tenantId}): status=${diag.health.status}, db=${diag.storage.dbPath}`,
            `Secrets provider: ${diag.secretProviderKind} | Inference refs: [${diag.configuredSecretRefs.inference.join(", ")}]`,
            `Capabilities registered: ${diag.registeredCapabilities.length}`,
          ]),
          stderr: "",
        };
      }
      if (sub === "backup") {
        const dest = getStringFlag(flags, "dest");
        if (!dest) {
          return { exitCode: 1, stdout: "", stderr: "Missing required --dest <backupPath>.\n" };
        }
        const resolvedDest = resolve(dest);
        await service.backupStorage(resolvedDest);
        return {
          exitCode: 0,
          stdout: formatOut(asJson, { backedUpTo: resolvedDest }, [
            `Backed up Horizon SQLite storage to ${resolvedDest}`,
          ]),
          stderr: "",
        };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: `Unknown runtime subcommand: ${String(sub)}\nRun with --help for usage.\n`,
      };
    }

    // `goal` command group
    const rawGoalId = getStringFlag(flags, "id");
    const goalId = rawGoalId ? parseGoalId(rawGoalId) : undefined;
    if (!goalId) {
      return { exitCode: 1, stdout: "", stderr: "Missing or invalid --id <goalId>.\n" };
    }

    if (sub === "create") {
      const objective = getStringFlag(flags, "objective");
      if (!objective || !objective.trim()) {
        return { exitCode: 1, stdout: "", stderr: "Missing required --objective <text>.\n" };
      }
      const scope = getStringFlag(flags, "scope") ?? "repo";
      const startAsDraft = hasBoolFlag(flags, "draft");
      const policyRaw = getStringFlag(flags, "policy") ?? "close_on_accept";
      if (policyRaw !== "close_on_accept" && policyRaw !== "keep_active") {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Invalid --policy "${policyRaw}". Expected close_on_accept or keep_active.\n`,
        };
      }
      const completionPolicy: CompletionPolicy = policyRaw;

      const budgetCalls = Number.parseInt(getStringFlag(flags, "budget-calls") ?? "20", 10);
      const budgetUsd = Number.parseInt(getStringFlag(flags, "budget-usd") ?? "10000", 10);
      if (
        !Number.isInteger(budgetCalls) ||
        budgetCalls <= 0 ||
        !Number.isInteger(budgetUsd) ||
        budgetUsd <= 0
      ) {
        return { exitCode: 1, stdout: "", stderr: "Budgets must be positive integers.\n" };
      }
      const budgets: ResourceAmount[] = [
        { unit: "tool_calls", value: budgetCalls },
        { unit: "micro_usd", value: budgetUsd },
      ];

      const capFlag = getStringFlag(flags, "grant-caps");
      const allowedCapabilities = capFlag
        ? capFlag
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : ["repo.list_files", "repo.read_file", "repo.search_text"];

      const res = service.createGoal({
        goalId,
        objective: objective.trim(),
        workspaceScope: scope,
        acceptanceRef: getStringFlag(flags, "acceptance-ref") ?? `acceptance:${goalId}`,
        completionPolicy,
        budgets,
        startAsDraft,
        defaultGrant: {
          allowedCapabilities,
          allowedScopes: [scope],
          allowedEffectClasses: ["read_only"],
        },
      });
      if (!res.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `CreateGoal rejected (${res.error.code}): ${res.error.message}\n`,
        };
      }
      return {
        exitCode: 0,
        stdout: formatOut(
          asJson,
          {
            goal: res.value.goal,
            grantId: res.value.grantId,
            dbPath: resolvedCfg.config.storage.dbPath,
          },
          [
            `Created goal ${goalId} (${res.value.goal.lifecycleState}, policy=${completionPolicy})`,
            `Issued default grant ${res.value.grantId ?? "(none)"} (${allowedCapabilities.join(", ")})`,
            `Database: ${resolvedCfg.config.storage.dbPath}`,
          ],
        ),
        stderr: "",
      };
    }

    if (sub === "inspect") {
      const inspected = service.inspectGoal(goalId);
      if (!inspected.ok) {
        return { exitCode: 1, stdout: "", stderr: `${inspected.error.message}\n` };
      }
      const info = inspected.value;
      return {
        exitCode: 0,
        stdout: formatOut(asJson, info, [
          `Goal: ${info.goal.goalId} [state=${info.goal.lifecycleState}, version=${info.goal.version}${info.goal.outcome ? `, outcome=${info.goal.outcome}` : ""}]`,
          `Objective: ${info.contract?.objective ?? "(none)"}`,
          `Health: ${info.health.status} (source=${info.health.source}) | Availability: ${info.workAvailability}`,
          `Unresolved: invocations=${info.unresolvedObligations.unresolvedInvocationIds.length}, held_unknown=${info.unresolvedObligations.heldUnknownReservations.length}, violations=${info.unresolvedObligations.unresolvedPolicyViolations.length}`,
          `Activations: ${info.activationsCount} | Invocations: ${info.invocationsCount} | Pending wakes: ${info.wakeConditions.filter((w) => w.status === "pending").length}`,
        ]),
        stderr: "",
      };
    }

    if (sub === "pause" || sub === "resume") {
      const res = service.transitionGoal({
        goalId,
        toState: sub === "pause" ? "paused" : "active",
        reason: getStringFlag(flags, "reason") ?? `CLI ${sub}`,
      });
      if (!res.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `TransitionGoal rejected (${res.error.code}): ${res.error.message}\n`,
        };
      }
      return {
        exitCode: 0,
        stdout: formatOut(asJson, { goal: res.value }, [
          `Goal ${goalId} transitioned to ${res.value.lifecycleState} (version=${res.value.version}).`,
        ]),
        stderr: "",
      };
    }

    if (sub === "cancel") {
      const res = service.cancelGoal({
        goalId,
        reason: getStringFlag(flags, "reason") ?? "CLI cancel",
      });
      if (!res.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `CancelGoal rejected (${res.error.code}): ${res.error.message}\n`,
        };
      }
      return {
        exitCode: 0,
        stdout: formatOut(asJson, res.value, [
          `Goal ${goalId} is now ${res.value.goal.lifecycleState}${res.value.goal.outcome ? ` (outcome=${res.value.goal.outcome})` : ""} (cancelledWakes=${res.value.cancelledWakes}).`,
        ]),
        stderr: "",
      };
    }

    if (sub === "run") {
      const workspace = getStringFlag(flags, "workspace");
      if (!workspace || !existsSync(resolve(workspace))) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Missing or non-existent --workspace <dir> for local workspace inspection run.\n",
        };
      }
      const infoRes = service.inspectGoal(goalId);
      if (!infoRes.ok || !infoRes.value.contract) {
        return { exitCode: 1, stdout: "", stderr: `Goal "${goalId}" or contract not found.\n` };
      }
      const scopePrefix = infoRes.value.contract.workspaceScope;
      service.registerCapabilities((reg) => {
        registerReadOnlyRepoCapabilities(reg, {
          workspaceRoot: resolve(workspace),
          scopePrefix,
          costUnit: "tool_calls",
        });
      });

      const maxTurns = Number.parseInt(getStringFlag(flags, "max-turns") ?? "6", 10);
      const modelProvider = createScriptedRuntimeModelProvider((ctx): ModelActionDecision => {
        if (ctx.turn === 1) {
          return {
            kind: "invoke_capability",
            capability: { id: "repo.list_files", version: "1.0.0" },
            input: { subdir: "", maxFiles: 50 },
            operationSuffix: "list-files",
          };
        }
        const firstList = ctx.priorTurns[0]?.output as
          | { readonly files?: readonly string[] }
          | undefined;
        const firstFile = firstList?.files?.[0];
        if (ctx.turn === 2 && firstFile) {
          return {
            kind: "invoke_capability",
            capability: { id: "repo.read_file", version: "1.0.0" },
            input: { path: firstFile, startLine: 1, endLine: 40 },
            operationSuffix: "read-first-file",
          };
        }
        if (ctx.turn === 3 && ctx.knownEvidenceIds.length > 0 && ctx.lifecycleState === "active") {
          return {
            kind: "publish_deliverable",
            artifact: {
              objective: ctx.objective,
              filesDiscovered: firstList?.files ?? [],
              inspectedFile: firstFile ?? null,
            },
            evidenceIds: [...ctx.knownEvidenceIds],
            summary: `Inspected ${firstList?.files?.length ?? 0} file(s) in ${ctx.workspaceScope}.`,
          };
        }
        return {
          kind: "stop",
          summary: `Completed read-only inspection (${firstList?.files?.length ?? 0} files discovered).`,
          output: {
            filesDiscovered: firstList?.files ?? [],
            inspectedFile: firstFile ?? null,
          },
        };
      });

      const result = await service.runGoalActivation({
        goalId,
        modelProvider,
        maxTurns: Number.isInteger(maxTurns) && maxTurns > 0 ? maxTurns : 6,
      });
      if (!result.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Activation rejected (${result.code}): ${result.message}\n`,
        };
      }
      return {
        exitCode: 0,
        stdout: formatOut(
          asJson,
          {
            recovery: started.recovery,
            activation: result.activation,
            deliverableIds: result.deliverableIds,
          },
          [
            `Activation ${result.activation.activationId}: status=${result.activation.status}, turns=${result.activation.turnsExecuted}`,
            `Deliverables published: ${result.deliverableIds.length} | Recovered unknown: ${started.recovery.recoveredUnknownIds.length}`,
            `Final output: ${JSON.stringify(result.activation.finalOutput ?? null)}`,
          ],
        ),
        stderr: "",
      };
    }

    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unknown goal subcommand: ${String(sub)}\nRun with --help for usage.\n`,
    };
  } finally {
    await service.shutdown();
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  runCliAsync(process.argv.slice(2))
    .then((result) => {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
