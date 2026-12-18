import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ResourceAmount } from "../core/amounts.js";
import {
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGoalId,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../core/ids.js";
import type { CallerContext, CompletionPolicy } from "../core/types.js";
import {
  contractKey,
  deriveGoalHealth,
  deriveGoalWorkAvailability,
  listUnresolvedObligations,
} from "../kernel/state.js";
import { createSqliteActivationStore } from "../runtime/activation-store.js";
import { findActiveAgentGrant, runBoundedActivation } from "../runtime/agent-runner.js";
import { createTrustedDispatcher } from "../runtime/dispatcher.js";
import { createCapabilityGateway } from "../runtime/gateway.js";
import {
  type ModelActionDecision,
  createScriptedRuntimeModelProvider,
} from "../runtime/model-provider.js";
import { recoverOutstandingWork } from "../runtime/recovery.js";
import { createCapabilityRegistry } from "../runtime/registry.js";
import { registerReadOnlyRepoCapabilities } from "../runtime/repo-inspect-capabilities.js";
import { openSqliteOperationalStore } from "../runtime/sqlite-store.js";

export const CLI_VERSION = "0.0.1-v2.0";

export type CliResult = {
  readonly exitCode: 0 | 1;
  readonly stdout: string;
  readonly stderr: string;
};

const HELP_TEXT = [
  `Horizon V2 (${CLI_VERSION}) — goal-native runtime`,
  "",
  "Usage:",
  "  npm run horizon -- [--help | --version]",
  "  npm run horizon -- goal create --id <goalId> --objective <text> [--scope <scope>] [--db <path>] [--draft] [--policy close_on_accept|keep_active] [--budget-calls <n>] [--budget-usd <micro_usd>] [--json]",
  "  npm run horizon -- goal run --id <goalId> --workspace <dir> [--db <path>] [--max-turns <n>] [--json]",
  "  npm run horizon -- goal inspect --id <goalId> [--db <path>] [--json]",
  "  npm run horizon -- goal pause --id <goalId> [--reason <text>] [--db <path>] [--json]",
  "  npm run horizon -- goal resume --id <goalId> [--reason <text>] [--db <path>] [--json]",
  "  npm run horizon -- goal cancel --id <goalId> [--reason <text>] [--db <path>] [--json]",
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

function defaultOwnerCaller(): CallerContext {
  return {
    principalId: parsePrincipalId("cli-owner") as PrincipalId,
    principalKind: "human_owner",
  };
}

function defaultExecutorCaller(): CallerContext {
  return {
    principalId: parsePrincipalId("cli-executor") as PrincipalId,
    principalKind: "executor",
  };
}

function formatOut(asJson: boolean, payload: unknown, humanLines: readonly string[]): string {
  return asJson ? `${JSON.stringify(payload, null, 2)}\n` : `${humanLines.join("\n")}\n`;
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
    return {
      exitCode: 0,
      stdout: HELP_TEXT,
      stderr: "",
    };
  }

  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return {
      exitCode: 0,
      stdout: `horizon ${CLI_VERSION}\n`,
      stderr: "",
    };
  }

  return {
    exitCode: 1,
    stdout: "",
    stderr: `Unknown argument: ${argv[0]}\nRun with --help for usage.\n`,
  };
}

/**
 * Full async CLI supporting persistent SQLite goal management and bounded execution.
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

  if (argv[0] !== "goal") {
    return runCli(argv);
  }

  const sub = argv[1];
  const { flags } = parseFlags(argv.slice(2));
  const dbPath = resolve(getStringFlag(flags, "db") ?? ".horizon/horizon.sqlite");
  const asJson = hasBoolFlag(flags, "json");
  const clock = options?.clock ?? nowUtc;
  const owner = defaultOwnerCaller();
  const executor = defaultExecutorCaller();

  const rawGoalId = getStringFlag(flags, "id");
  const goalId = rawGoalId ? parseGoalId(rawGoalId) : undefined;
  if (!goalId) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "Missing or invalid --id <goalId>.\n",
    };
  }

  const store = openSqliteOperationalStore({ dbPath, nowIso: clock });
  const activationStore = createSqliteActivationStore(store.db);

  try {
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

      const createRes = store.applyCommand({
        kind: "CreateGoal",
        caller: owner,
        now: clock(),
        goalId,
        objective: objective.trim(),
        workspaceScope: scope,
        acceptanceRef: getStringFlag(flags, "acceptance-ref") ?? `acceptance:${goalId}`,
        completionPolicy,
        budgets,
        startAsDraft,
      });
      if (!createRes.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `CreateGoal rejected (${createRes.error.code}): ${createRes.error.message}\n`,
        };
      }

      // Issue default read-only repository investigation grant for the local single-agent worker.
      const grantId = parseGrantId(`grant-${goalId}-agent`) as GrantId;
      const agentPrincipalId = parsePrincipalId("agent-default") as PrincipalId;
      const capFlag = getStringFlag(flags, "grant-caps");
      const allowedCapabilities = capFlag
        ? capFlag
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : ["repo.list_files", "repo.read_file", "repo.search_text"];
      const grantRes = store.applyCommand({
        kind: "IssueGrant",
        caller: owner,
        now: clock(),
        grantId,
        goalId,
        principalId: agentPrincipalId,
        allowedCapabilities,
        allowedScopes: [scope],
        allowedEffectClasses: ["read_only"],
      });
      if (!grantRes.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `IssueGrant rejected (${grantRes.error.code}): ${grantRes.error.message}\n`,
        };
      }

      const goal = store.getState().goals.get(goalId);
      return {
        exitCode: 0,
        stdout: formatOut(asJson, { goal, grantId, dbPath }, [
          `Created goal ${goalId} (${goal?.lifecycleState ?? "unknown"}, policy=${completionPolicy})`,
          `Issued default grant ${grantId} for ${agentPrincipalId} (${allowedCapabilities.join(", ")})`,
          `Database: ${dbPath}`,
        ]),
        stderr: "",
      };
    }

    if (sub === "inspect") {
      const state = store.getState();
      const goal = state.goals.get(goalId);
      if (!goal) {
        return { exitCode: 1, stdout: "", stderr: `Goal "${goalId}" not found.\n` };
      }
      const now = clock();
      const contract = state.contracts.get(contractKey(goalId, goal.contractVersion));
      const health = deriveGoalHealth(state, goalId);
      const availability = deriveGoalWorkAvailability(state, goalId, now);
      const obligations = listUnresolvedObligations(state, goalId);
      const activations = activationStore.listActivations(goalId);
      const wakes = activationStore.listWakeConditions(goalId);
      const traces = store.listInvocationTraces(goalId);
      const budgets = [...state.budgetLedger.values()].filter((b) => b.goalId === goalId);

      const summary = {
        goal,
        contract,
        health,
        workAvailability: availability,
        unresolvedObligations: obligations,
        budgets,
        invocationsCount: traces.length,
        activationsCount: activations.length,
        wakeConditions: wakes,
        eventsCount: store.getEvents().filter((e) => e.goalId === goalId).length,
      };
      return {
        exitCode: 0,
        stdout: formatOut(asJson, summary, [
          `Goal: ${goal.goalId} [state=${goal.lifecycleState}, version=${goal.version}${goal.outcome ? `, outcome=${goal.outcome}` : ""}]`,
          `Objective: ${contract?.objective ?? "(none)"}`,
          `Health: ${health.status} (source=${health.source}) | Availability: ${availability}`,
          `Unresolved: invocations=${obligations.unresolvedInvocationIds.length}, held_unknown=${obligations.heldUnknownReservations.length}, violations=${obligations.unresolvedPolicyViolations.length}`,
          `Activations: ${activations.length} | Invocations: ${traces.length} | Pending wakes: ${wakes.filter((w) => w.status === "pending").length}`,
        ]),
        stderr: "",
      };
    }

    if (sub === "pause" || sub === "resume") {
      const goal = store.getState().goals.get(goalId);
      if (!goal) {
        return { exitCode: 1, stdout: "", stderr: `Goal "${goalId}" not found.\n` };
      }
      const toState = sub === "pause" ? "paused" : "active";
      const reason = getStringFlag(flags, "reason") ?? `CLI ${sub}`;
      const res = store.applyCommand({
        kind: "TransitionGoal",
        caller: owner,
        now: clock(),
        goalId,
        expectedVersion: goal.version,
        toState,
        reason,
      });
      if (!res.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `TransitionGoal rejected (${res.error.code}): ${res.error.message}\n`,
        };
      }
      const updated = store.getState().goals.get(goalId);
      return {
        exitCode: 0,
        stdout: formatOut(asJson, { goal: updated }, [
          `Goal ${goalId} transitioned to ${updated?.lifecycleState} (version=${updated?.version}).`,
        ]),
        stderr: "",
      };
    }

    if (sub === "cancel") {
      const goal = store.getState().goals.get(goalId);
      if (!goal) {
        return { exitCode: 1, stdout: "", stderr: `Goal "${goalId}" not found.\n` };
      }
      const reason = getStringFlag(flags, "reason") ?? "CLI cancel";
      const res = store.applyCommand({
        kind: "CancelGoal",
        caller: owner,
        now: clock(),
        goalId,
        expectedVersion: goal.version,
        reason,
      });
      if (!res.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `CancelGoal rejected (${res.error.code}): ${res.error.message}\n`,
        };
      }
      const cancelledWakes = activationStore.cancelGoalWakeConditions(goalId);
      const updated = store.getState().goals.get(goalId);
      return {
        exitCode: 0,
        stdout: formatOut(asJson, { goal: updated, cancelledWakes }, [
          `Goal ${goalId} is now ${updated?.lifecycleState}${updated?.outcome ? ` (outcome=${updated.outcome})` : ""} (cancelledWakes=${cancelledWakes}).`,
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
          stderr: "Missing or non-existent --workspace <dir> for safe read-only repository run.\n",
        };
      }
      const goal = store.getState().goals.get(goalId);
      if (!goal) {
        return { exitCode: 1, stdout: "", stderr: `Goal "${goalId}" not found.\n` };
      }
      const contract = store.getState().contracts.get(contractKey(goalId, goal.contractVersion));
      if (!contract) {
        return { exitCode: 1, stdout: "", stderr: `Contract missing for goal "${goalId}".\n` };
      }

      // Always run crash recovery and trigger any due timer wakes before dispatching new work.
      const recovery = await recoverOutstandingWork({ store, executorCaller: executor, clock });
      const triggeredWakes = activationStore.triggerDueWakeConditions({ now: clock(), goalId });

      const activeGrant = findActiveAgentGrant(store, goalId, clock());
      if (!activeGrant) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `No active grant available for goal "${goalId}".\n`,
        };
      }

      const registry = createCapabilityRegistry();
      registerReadOnlyRepoCapabilities(registry, {
        workspaceRoot: resolve(workspace),
        scopePrefix: contract.workspaceScope,
        costUnit: "tool_calls",
      });
      const gateway = createCapabilityGateway({ store, registry, clock });
      const dispatcher = createTrustedDispatcher({
        store,
        registry,
        gateway,
        executorCaller: executor,
        clock,
      });

      const maxTurns = Number.parseInt(getStringFlag(flags, "max-turns") ?? "6", 10);
      // Built-in deterministic local repository investigator for $0 immediate CLI dogfooding.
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

      const result = await runBoundedActivation({
        store,
        activationStore,
        gateway,
        dispatcher,
        modelProvider,
        ctx: {
          goalId,
          grantId: activeGrant.grantId,
          caller: { principalId: activeGrant.principalId, principalKind: "agent_worker" },
        },
        clock,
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
            recovery,
            triggeredWakes,
            activation: result.activation,
            deliverableIds: result.deliverableIds,
          },
          [
            `Activation ${result.activation.activationId}: status=${result.activation.status}, turns=${result.activation.turnsExecuted}`,
            `Deliverables published: ${result.deliverableIds.length} | Recovered unknown: ${recovery.recoveredUnknownIds.length}`,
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
    store.close();
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  runCliAsync(process.argv.slice(2))
    .then((result) => {
      if (result.stdout) {
        process.stdout.write(result.stdout);
      }
      if (result.stderr) {
        process.stderr.write(result.stderr);
      }
      process.exitCode = result.exitCode;
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
