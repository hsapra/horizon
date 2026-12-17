import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
  AgentHarnessSpec,
  ArtifactKind,
  Crew,
  FleetProgram,
  FleetTopology,
  HarnessArtifact,
  PersistentAgentNode,
  ToolTransport,
  TraceEvent,
} from "@horizon/core";
import {
  canonicalHarnessPath,
  evaluateVerificationFreshness,
  parseAgentHarnessSpec,
  resolveStrictRosterHandoff,
} from "@horizon/core";
import type {
  DevServiceSpec,
  SandboxBrowserRequest,
  SandboxDevEnvRequest,
  SandboxFsRequest,
} from "@horizon/sandbox";
import { safeWorkspacePath } from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";
import {
  isValidBacklogStatus,
  readBacklog,
  recordBacklogOutcome,
  recordOutcomeEntry,
  recordWorkAttempt,
  upsertBacklogItem,
} from "./crew-backlog.js";
import { persistAndVerifyCrewScript, persistCrewArtifactFile } from "./daemon-helpers.js";
import {
  computeWorkspaceFingerprint,
  currentReviewRevision,
  findReusableCheckReceipt,
  readEvidenceLedger,
  recordCheckReceipt,
} from "./evidence-ledger.js";
import { writeAgentCraftMemory } from "./fleet-topology-store.js";
import {
  type BackgroundWorkerPool,
  DEFAULT_WORKER_STEPS,
  MAX_DELEGATION_DEPTH,
  MAX_PARALLEL_WORKERS,
  MAX_WORKER_STEPS,
  type WorkerMode,
  createBackgroundWorkerPool,
  parseWorkerMode,
  runDelegatedWorker,
  validateWorkerAssignment,
} from "./fleet-worker.js";
import { type OrgModelConfig, boundJsonValue } from "./llm-adapter.js";
import type { ToolDescription } from "./native-tools.js";
import { readPersistentOwnerState } from "./owner-continuity.js";
import {
  isProgramPath,
  normalizeProgramTriggers,
  readProgramVersionHash,
} from "./program-runner.js";
import {
  type RepoSkillDescriptor,
  boundHeadTail,
  listWorkspaceFiles,
  writeCrewMemory,
} from "./runner-helpers.js";
import type { SandboxManager } from "./sandbox-manager.js";
import { passesRosterAllowlist } from "./tool-descriptions.js";
import { runWebFetch, runWebSearch } from "./web-research.js";
import type { WikiLibrarian } from "./wiki-librarian.js";

export interface DeliveryTelemetry {
  readOnlyWorkers: number;
  coderWorkers: number;
  verifyWorkers: number;
  managerWorkers: number;
  codeEdits: number;
  browserChecks: number;
  backlogUpdates: number;
  priorArtAudits: number;
  codeModeRuns: number;
  workItemsExecuted: number;
  externalDeliveries: number;
  programsAuthored: number;
  lastCheckpointReadOnlyCount: number;
}

export interface DeliveryCheckpoint {
  readonly status: "research_heavy_warning";
  readonly readOnlyWorkers: number;
  readonly coderWorkers: number;
  readonly verifyWorkers: number;
  readonly managerWorkers: number;
  readonly codeEdits: number;
  readonly browserChecks: number;
  readonly guidance: string;
}

export function createDeliveryTelemetry(): DeliveryTelemetry {
  return {
    readOnlyWorkers: 0,
    coderWorkers: 0,
    verifyWorkers: 0,
    managerWorkers: 0,
    codeEdits: 0,
    browserChecks: 0,
    backlogUpdates: 0,
    priorArtAudits: 0,
    codeModeRuns: 0,
    workItemsExecuted: 0,
    externalDeliveries: 0,
    programsAuthored: 0,
    lastCheckpointReadOnlyCount: 0,
  };
}

export function recordWorkerSpawnTelemetry(telemetry: DeliveryTelemetry, mode: WorkerMode): void {
  if (mode === "read_only") {
    telemetry.readOnlyWorkers += 1;
  } else if (mode === "coder") {
    telemetry.coderWorkers += 1;
  } else if (mode === "verify") {
    telemetry.verifyWorkers += 1;
  } else if (mode === "manager") {
    telemetry.managerWorkers += 1;
  }
}

export function evaluateDeliveryCheckpoint(
  telemetry: DeliveryTelemetry | undefined,
): DeliveryCheckpoint | undefined {
  if (!telemetry) {
    return undefined;
  }
  const hasConcreteExecution =
    telemetry.coderWorkers > 0 ||
    telemetry.workItemsExecuted > 0 ||
    telemetry.externalDeliveries > 0 ||
    telemetry.programsAuthored > 0;
  if (telemetry.readOnlyWorkers < 4 || hasConcreteExecution) {
    return undefined;
  }
  if (
    telemetry.lastCheckpointReadOnlyCount > 0 &&
    telemetry.readOnlyWorkers - telemetry.lastCheckpointReadOnlyCount < 3
  ) {
    return undefined;
  }
  telemetry.lastCheckpointReadOnlyCount = telemetry.readOnlyWorkers;
  return {
    status: "research_heavy_warning",
    readOnlyWorkers: telemetry.readOnlyWorkers,
    coderWorkers: telemetry.coderWorkers,
    verifyWorkers: telemetry.verifyWorkers,
    managerWorkers: telemetry.managerWorkers,
    codeEdits: telemetry.codeEdits,
    browserChecks: telemetry.browserChecks,
    guidance:
      'Action-balance checkpoint: 4+ read_only workers have run with 0 concrete execution, program authoring, or delivery steps. Stop expanding read-only discovery. Select the highest-priority WorkItem (`work.list`), advance it into "executing" using your ready capabilities or by authoring a reusable program under software/, independently verify the result via a fresh "verify" worker, and deliver it.',
  };
}

export interface LiveBudgetStatus {
  readonly dailyCapUsd: number;
  readonly spentTodayUsd: number;
  readonly remainingUsd: number;
}

export interface BuiltInToolContext {
  readonly runId: string;
  readonly crew: Crew;
  readonly slug: string;
  readonly crewDir: string;
  readonly dataDir: string;
  readonly goalHeadline: string;
  readonly isReplay: boolean;
  /** True when replay runs inside an isolated per-trial temp workspace (`crewDir` is a temp dir, never live `dataDir`). */
  readonly hasReplayWorkspace?: boolean;
  readonly currentPlan: string;
  readonly currentMemory: string;
  readonly learnedRules?: readonly string[];
  readonly backlogSummary?: string;
  readonly repoSkills?: readonly RepoSkillDescriptor[];
  readonly harnessFiles: readonly { readonly path: string; readonly content: string }[];
  readonly specialistSpecs: readonly AgentHarnessSpec[];
  readonly verifierAgentSpec?: AgentHarnessSpec;
  /** Authoritative persistent fleet topology (`fleet.json`) when present. */
  readonly fleetTopology?: FleetTopology;
  /** Currently executing persistent agent node (for `agent.updateMemory` craft memory). */
  readonly activeAgentNode?: PersistentAgentNode;
  readonly fleetModels: {
    readonly lead: string;
    readonly specialist: string;
    readonly fast: string;
  };
  readonly wiki: OrgWiki;
  readonly wikiCaller: { readonly teamIds: string[] };
  readonly wikiLibrarian?: WikiLibrarian;
  readonly sandboxManager?: SandboxManager;
  readonly hasRepoTools?: boolean;
  readonly replayTransport?: ToolTransport;
  readonly readOnlyConnectors?: {
    readonly tools: readonly ToolDescription[];
    readonly has: (tool: string) => boolean;
    readonly invoke: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  };
  readonly orgModel: OrgModelConfig;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly nowMs: () => number;
  readonly nextSeq: () => number;
  readonly addCostUsd: (usd: number) => void;
  readonly delegationDepth?: number;
  readonly parentWorkerId?: string;
  readonly activeEntityKey?: string;
  readonly activeActor?: string;
  readonly workerPool?: BackgroundWorkerPool;
  readonly deliveryTelemetry?: DeliveryTelemetry;
  readonly isBudgetExhausted?: () => boolean;
  readonly getLiveBudgetStatus?: () => LiveBudgetStatus;
  readonly isCrewPaused?: () => boolean;
  readonly getLiveNudges?: () => readonly string[];
  readonly onProgress?: (label: string) => void;
  readonly recordEvent: (evt: TraceEvent) => void;
  readonly recordArtifact: (art: HarnessArtifact) => void;
  readonly recordProgram?: (program: FleetProgram) => void;
  readonly recordSpecialist: (entry: {
    readonly role: string;
    readonly mode?: WorkerMode;
    readonly depth?: number;
    readonly model: string;
    readonly stepsUsed?: number;
    readonly toolCalls?: number;
    readonly verdict?: "pass" | "fail";
    readonly costUsd: number;
  }) => void;
}

export type BuiltInToolOutcome =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly effect: "read" | "write";
      readonly observation: unknown;
    };

function findSpecialistSpec(
  specs: readonly AgentHarnessSpec[],
  role: string,
): AgentHarnessSpec | undefined {
  const target = role.trim().toLowerCase();
  const targetSlug = target.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return specs.find(
    (s) => s.name.toLowerCase() === target || s.slug === targetSlug || s.slug === target,
  );
}

function workspaceFileName(raw: string): string {
  const parts = raw
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".");
  const path = parts.join("/");
  return parts.includes("..") || raw.includes("\0") || path !== path.trim() ? "" : path;
}

// Keep mutations of control-plane state on their typed tools. Check the eventual
// write target too, including dangling symlinks and aliases to existing records.
function canWriteWorkspaceFile(root: string, rel: string): boolean {
  const key = rel.toLowerCase();
  if (
    !key ||
    [
      "backlog.json",
      "backlog.md",
      "outcomes.jsonl",
      "checks_ledger.json",
      "fleet.json",
      "entities",
      "memory",
    ].includes(key) ||
    /^entities\/[^/]+\.(?:checks|owner)\.json$/.test(key) ||
    /^(?:memory\/agents|\.sandbox-env)(?:\/|$)/.test(key)
  )
    return false;
  let full = root;
  for (const part of rel.split("/")) {
    full = join(full, part);
    const stat = lstatSync(full, { throwIfNoEntry: false });
    if (!stat) break;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink > 1)))
      return false;
  }
  return true;
}

function buildSandboxFsRequest(args: Record<string, unknown>): SandboxFsRequest | null {
  const op = args.op;
  const reqPath = typeof args.path === "string" ? args.path : undefined;
  if (op === "list") {
    return {
      op: "list",
      ...(reqPath ? { path: reqPath } : {}),
      ...(typeof args.maxDepth === "number" ? { maxDepth: args.maxDepth } : {}),
    };
  }
  if (op === "read") {
    return {
      op: "read",
      path: reqPath ?? "",
      ...(typeof args.startLine === "number" ? { startLine: args.startLine } : {}),
      ...(typeof args.endLine === "number" ? { endLine: args.endLine } : {}),
    };
  }
  if (op === "write") {
    return {
      op: "write",
      path: reqPath ?? "",
      content: typeof args.content === "string" ? args.content : "",
    };
  }
  if (op === "patch") {
    return {
      op: "patch",
      path: reqPath ?? "",
      find: typeof args.find === "string" ? args.find : "",
      replace: typeof args.replace === "string" ? args.replace : "",
      ...(typeof args.replaceAll === "boolean" ? { replaceAll: args.replaceAll } : {}),
    };
  }
  if (op === "search") {
    return {
      op: "search",
      query: typeof args.query === "string" ? args.query : "",
      ...(reqPath ? { path: reqPath } : {}),
      ...(typeof args.caseSensitive === "boolean" ? { caseSensitive: args.caseSensitive } : {}),
    };
  }
  if (op === "delete") {
    return { op: "delete", path: reqPath ?? "" };
  }
  return null;
}

function buildSandboxDevEnvRequest(args: Record<string, unknown>): SandboxDevEnvRequest | null {
  const op = args.op;
  if (
    op !== "inspect" &&
    op !== "bootstrap" &&
    op !== "start" &&
    op !== "status" &&
    op !== "logs" &&
    op !== "stop" &&
    op !== "preview"
  ) {
    return null;
  }
  const services = Array.isArray(args.services)
    ? (args.services as readonly DevServiceSpec[])
    : undefined;
  const serviceIds = Array.isArray(args.serviceIds)
    ? args.serviceIds.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : undefined;
  return {
    op,
    ...(typeof args.repoDir === "string" ? { repoDir: args.repoDir } : {}),
    ...(typeof args.setupCommand === "string" ? { setupCommand: args.setupCommand } : {}),
    ...(typeof args.seedCommand === "string" ? { seedCommand: args.seedCommand } : {}),
    ...(typeof args.runSeed === "boolean" ? { runSeed: args.runSeed } : {}),
    ...(typeof args.installBrowser === "boolean" ? { installBrowser: args.installBrowser } : {}),
    ...(services && services.length > 0 ? { services } : {}),
    ...(serviceIds && serviceIds.length > 0 ? { serviceIds } : {}),
    ...(typeof args.serviceId === "string" ? { serviceId: args.serviceId } : {}),
    ...(typeof args.tailLines === "number" ? { tailLines: args.tailLines } : {}),
    ...(typeof args.repo === "string" ? { repo: args.repo } : {}),
    ...(typeof args.prNumber === "number" ? { prNumber: args.prNumber } : {}),
    ...(typeof args.branch === "string" ? { branch: args.branch } : {}),
    ...(typeof args.previewCommand === "string" ? { previewCommand: args.previewCommand } : {}),
    ...(typeof args.previewUrlPattern === "string"
      ? { previewUrlPattern: args.previewUrlPattern }
      : {}),
    ...(typeof args.timeoutSec === "number" ? { timeoutSec: args.timeoutSec } : {}),
  };
}

// Nested code receives at most the connector rights of the caller. A worker
// must never recover primary-only writes through a promoted script.
function codeModeTools(ctx: BuiltInToolContext): readonly string[] | undefined {
  const agent = ctx.activeAgentNode;
  if (ctx.delegationDepth || agent?.mode === "verify") {
    return (ctx.readOnlyConnectors?.tools ?? [])
      .map(({ name }) => name)
      .filter((name) => passesRosterAllowlist(name, agent));
  }
  return agent?.allowedTools.length ? agent.allowedTools : undefined;
}

export async function executeBuiltInTool(
  ctx: BuiltInToolContext,
  step: { readonly tool: string; readonly args: Record<string, unknown>; readonly reason: string },
): Promise<BuiltInToolOutcome> {
  const { tool, args } = step;
  const canUseWorkspaceDisk = !ctx.isReplay || Boolean(ctx.hasReplayWorkspace);

  // --- Sandbox workstation tools (live only; replay routes via replayTransport) ---
  if (!ctx.isReplay && ctx.sandboxManager) {
    if (tool === "sandbox.status") {
      return {
        handled: true,
        effect: "read",
        observation: boundJsonValue(await ctx.sandboxManager.status(ctx.crew), 60, 6_000),
      };
    }
    if (tool === "sandbox.repoSync") {
      const owner = typeof args.owner === "string" ? args.owner : "";
      const repo = typeof args.repo === "string" ? args.repo : "";
      const branch = typeof args.branch === "string" ? args.branch : undefined;
      const dir = typeof args.dir === "string" ? args.dir : undefined;
      return {
        handled: true,
        effect: "read",
        observation: boundJsonValue(
          await ctx.sandboxManager.repoSync(ctx.crew, {
            owner,
            repo,
            ...(branch ? { branch } : {}),
            ...(dir ? { dir } : {}),
          }),
          60,
          6_000,
        ),
      };
    }
    if (tool === "sandbox.fs") {
      const op = args.op;
      const effect: "read" | "write" =
        op === "write" || op === "patch" || op === "delete" ? "write" : "read";
      let fsReq = buildSandboxFsRequest(args);
      if (!fsReq) {
        return {
          handled: true,
          effect,
          observation: {
            error: "Unsupported sandbox.fs op (use list, read, write, patch, search, or delete)",
          },
        };
      }
      try {
        if (fsReq.op === "write" || fsReq.op === "patch" || fsReq.op === "delete") {
          const path = workspaceFileName(fsReq.path);
          if (!canWriteWorkspaceFile(ctx.sandboxManager.workspaceDirFor(ctx.crew.id), path)) {
            return { handled: true, effect, observation: { error: "invalid_or_protected_path" } };
          }
          fsReq = { ...fsReq, path };
        }
        const observation = boundJsonValue(
          await ctx.sandboxManager.fs(ctx.crew, fsReq),
          200,
          12_000,
        );
        if (
          effect === "write" &&
          ctx.deliveryTelemetry &&
          !(
            typeof observation === "object" &&
            observation !== null &&
            "error" in (observation as Record<string, unknown>)
          )
        ) {
          ctx.deliveryTelemetry.codeEdits += 1;
        }
        return { handled: true, effect, observation };
      } catch (err) {
        return {
          handled: true,
          effect,
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.exec") {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (!command) {
        return {
          handled: true,
          effect: "read",
          observation: { error: "sandbox.exec requires a non-empty command" },
        };
      }
      const cwdRel = typeof args.cwd === "string" ? args.cwd.trim() : "";
      const forceRerun = args.forceRerun === true;
      const wsRoot = ctx.sandboxManager.workspaceDirFor(ctx.crew.id);
      const targetFsDir = cwdRel ? join(wsRoot, cwdRel) : wsRoot;
      const fingerprintBefore = computeWorkspaceFingerprint(targetFsDir);
      if (!forceRerun) {
        const cached = findReusableCheckReceipt(ctx.crewDir, {
          command,
          cwd: cwdRel || ".",
          revisionFingerprint: fingerprintBefore,
          ...(ctx.activeEntityKey ? { entityKey: ctx.activeEntityKey } : {}),
        });
        if (cached) {
          return {
            handled: true,
            effect: "read",
            observation: boundJsonValue(
              {
                exitCode: cached.exitCode,
                stdout: cached.outputTail,
                stderr: "",
                timedOut: false,
                durationMs: 0,
                reusedFromEvidenceLedger: true,
                receiptId: cached.id,
                revisionFingerprint: cached.revisionFingerprint,
                originalActor: cached.actor,
                recordedAt: cached.recordedAt,
              },
              60,
              10_000,
            ),
          };
        }
      }
      try {
        const execOut = await ctx.sandboxManager.exec(
          ctx.crew,
          {
            command,
            ...(cwdRel ? { cwd: cwdRel } : {}),
            ...(typeof args.timeoutSec === "number" ? { timeoutSec: args.timeoutSec } : {}),
          },
          ctx.activeAgentNode?.id,
        );
        const fingerprintAfter = computeWorkspaceFingerprint(targetFsDir);
        const pureReadOnly =
          fingerprintBefore !== "missing" && fingerprintBefore === fingerprintAfter;
        const combinedOutput = [execOut.stdout, execOut.stderr].filter(Boolean).join("\n").trim();
        const tailSummary =
          combinedOutput
            .split("\n")
            .filter((l) => l.trim().length > 0)
            .slice(-3)
            .join(" | ") || `exitCode=${execOut.exitCode}`;
        const receipt = recordCheckReceipt(ctx.crewDir, {
          ...(ctx.activeEntityKey ? { entityKey: ctx.activeEntityKey } : {}),
          command,
          cwd: cwdRel || ".",
          revisionFingerprint: fingerprintAfter,
          exitCode: execOut.exitCode,
          passed: execOut.exitCode === 0 && !execOut.timedOut,
          pureReadOnly,
          summary: tailSummary,
          rawOutput: combinedOutput,
          durationMs: execOut.durationMs,
          actor: ctx.activeActor ?? "Lead",
          recordedAt: new Date(ctx.nowMs()).toISOString(),
        });
        const observation = boundJsonValue(
          {
            ...execOut,
            receiptId: receipt.id,
            revisionFingerprint: receipt.revisionFingerprint,
          },
          60,
          10_000,
        );
        return { handled: true, effect: "read", observation };
      } catch (err) {
        return {
          handled: true,
          effect: "read",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.browser") {
      const url = typeof args.url === "string" ? args.url.trim() : "";
      if (!url) {
        return {
          handled: true,
          effect: "read",
          observation: { error: "sandbox.browser requires a url" },
        };
      }
      const rawViewport =
        args.viewport && typeof args.viewport === "object" && !Array.isArray(args.viewport)
          ? (args.viewport as Record<string, unknown>)
          : null;
      const viewport =
        rawViewport &&
        typeof rawViewport.width === "number" &&
        typeof rawViewport.height === "number"
          ? { width: rawViewport.width, height: rawViewport.height }
          : undefined;
      const rawHeaders =
        args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)
          ? Object.fromEntries(
              Object.entries(args.headers as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === "string",
              ),
            )
          : undefined;
      const req: SandboxBrowserRequest = {
        url,
        ...(typeof args.startCommand === "string" ? { startCommand: args.startCommand } : {}),
        ...(typeof args.cwd === "string" ? { cwd: args.cwd } : {}),
        ...(typeof args.port === "number" ? { port: args.port } : {}),
        ...(typeof args.waitMs === "number" ? { waitMs: args.waitMs } : {}),
        ...(typeof args.screenshotName === "string" ? { screenshotName: args.screenshotName } : {}),
        ...(typeof args.captureNetwork === "boolean"
          ? { captureNetwork: args.captureNetwork }
          : {}),
        ...(typeof args.storageStateName === "string"
          ? { storageStateName: args.storageStateName }
          : {}),
        ...(rawHeaders && Object.keys(rawHeaders).length > 0 ? { headers: rawHeaders } : {}),
        ...(viewport ? { viewport } : {}),
        ...(Array.isArray(args.steps)
          ? { steps: args.steps as SandboxBrowserRequest["steps"] }
          : {}),
      };
      try {
        if (ctx.deliveryTelemetry) {
          ctx.deliveryTelemetry.browserChecks += 1;
        }
        return {
          handled: true,
          effect: "read",
          observation: boundJsonValue(
            await ctx.sandboxManager.browser(ctx.crew, req, ctx.activeAgentNode?.id),
            60,
            10_000,
          ),
        };
      } catch (err) {
        return {
          handled: true,
          effect: "read",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.devEnv") {
      const devReq = buildSandboxDevEnvRequest(args);
      if (!devReq) {
        return {
          handled: true,
          effect: "read",
          observation: {
            error:
              'sandbox.devEnv requires op ("inspect"|"bootstrap"|"start"|"status"|"logs"|"stop"|"preview")',
          },
        };
      }
      const effect: "read" | "write" =
        devReq.op === "bootstrap" || devReq.op === "start" || devReq.op === "stop"
          ? "write"
          : "read";
      try {
        const result = await ctx.sandboxManager.devEnv(ctx.crew, devReq);
        return {
          handled: true,
          effect,
          observation: boundJsonValue(result, 60, 10_000),
        };
      } catch (err) {
        return {
          handled: true,
          effect,
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.runCode") {
      const codePath = typeof args.path === "string" ? args.path.trim() : "";
      if (!codePath) {
        return {
          handled: true,
          effect: "read",
          observation: { error: "sandbox.runCode requires a path" },
        };
      }
      try {
        const rawCodeResult = await ctx.sandboxManager.runCode(ctx.crew, {
          path: codePath,
          pinnedAllowedTools: codeModeTools(ctx),
          ...(Array.isArray(args.args)
            ? { args: args.args.filter((a): a is string => typeof a === "string") }
            : {}),
          ...(args.input && typeof args.input === "object" && !Array.isArray(args.input)
            ? { input: args.input as Record<string, unknown> }
            : {}),
          ...(typeof args.timeoutSec === "number" ? { timeoutSec: args.timeoutSec } : {}),
        });
        if (ctx.deliveryTelemetry && rawCodeResult.exitCode === 0) {
          ctx.deliveryTelemetry.codeModeRuns += 1;
        }
        const observation = boundJsonValue(rawCodeResult, 30, 8_000);
        return { handled: true, effect: "read", observation };
      } catch (err) {
        return {
          handled: true,
          effect: "read",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
    if (tool === "sandbox.worktree") {
      const op =
        args.op === "create" || args.op === "remove" || args.op === "list" ? args.op : null;
      const repoDir = typeof args.repoDir === "string" ? args.repoDir.trim() : "";
      if (!op || !repoDir) {
        return {
          handled: true,
          effect: "read",
          observation: {
            error: 'sandbox.worktree requires op ("create"|"remove"|"list") and repoDir',
          },
        };
      }
      try {
        const observation = boundJsonValue(
          await ctx.sandboxManager.worktree(ctx.crew, {
            op,
            repoDir,
            ...(typeof args.name === "string" ? { name: args.name } : {}),
            ...(typeof args.branch === "string" ? { branch: args.branch } : {}),
            ...(typeof args.base === "string" ? { base: args.base } : {}),
            ...(Array.isArray(args.linkDirs)
              ? { linkDirs: args.linkDirs.filter((d): d is string => typeof d === "string") }
              : {}),
          }),
          60,
          6_000,
        );
        return { handled: true, effect: op === "list" ? "read" : "write", observation };
      } catch (err) {
        return {
          handled: true,
          effect: op === "list" ? "read" : "write",
          observation: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    }
  }

  // --- Host-proxied read-only web research ---
  if (!ctx.isReplay && tool === "web.search") {
    const query = typeof args.query === "string" ? args.query : "";
    const maxResults = typeof args.maxResults === "number" ? args.maxResults : undefined;
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(await runWebSearch(query, ctx.fetchImpl, maxResults), 40, 8_000),
    };
  }
  if (!ctx.isReplay && tool === "web.fetch") {
    const url = typeof args.url === "string" ? args.url : "";
    const maxChars = typeof args.maxChars === "number" ? args.maxChars : undefined;
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(await runWebFetch(url, ctx.fetchImpl, maxChars), 40, 10_000),
    };
  }

  // --- Parallel tool-using worker fleet delegation ---
  if (tool === "fleet.delegate") {
    const parentDepth = ctx.delegationDepth ?? 0;
    const childDepth = parentDepth + 1;
    if (childDepth > MAX_DELEGATION_DEPTH) {
      return {
        handled: true,
        effect: "read",
        observation: { error: "max_delegation_depth_exceeded", maxDepth: MAX_DELEGATION_DEPTH },
      };
    }
    const rawList = Array.isArray(args.specialists) ? args.specialists : [];
    // Reject the entire batch before saving assignments or starting any worker.
    const active = ctx.workerPool?.activeHandles("run") ?? [];
    if (active.length + rawList.length > MAX_PARALLEL_WORKERS) {
      return {
        handled: true,
        effect: "read",
        observation: {
          ok: false,
          error: "worker_limit_exceeded",
          maxWorkers: MAX_PARALLEL_WORKERS,
          available: MAX_PARALLEL_WORKERS - active.length,
        },
      };
    }
    const MAX_INLINE_TASK_CHARS = 32_000;
    const unregisteredRejections: {
      readonly requestedRole: string;
      readonly message: string;
      readonly registeredAgents: readonly string[];
    }[] = [];
    const specs = rawList.flatMap((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return [];
      }
      const rec = entry as Record<string, unknown>;
      const rawRole = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : "";
      const rawTask = typeof rec.task === "string" && rec.task.trim() ? rec.task.trim() : "";
      const entityKey =
        typeof rec.entityKey === "string" && rec.entityKey.trim()
          ? rec.entityKey.trim().slice(0, 96)
          : undefined;
      const resumeOwner = rec.resumeOwner === true;
      const savedOwner =
        canUseWorkspaceDisk && entityKey ? readPersistentOwnerState(ctx.crewDir, entityKey) : null;
      const requestedRole =
        rawRole || (resumeOwner && savedOwner?.ownerRole ? savedOwner.ownerRole : "");
      if (!requestedRole || !rawTask) {
        return [];
      }

      // Strict Persistent Roster enforcement when fleet.json has strictRoster enabled:
      // agents hand off ONLY to registered persistent agents; unmet role gaps emit
      // `fleet.role_request` for Meta-Loop fleet evolution instead of spawning throwaway workers.
      let persistentAgent: PersistentAgentNode | undefined;
      if (ctx.fleetTopology?.strictRoster) {
        const resolved = resolveStrictRosterHandoff(ctx.fleetTopology, requestedRole);
        if (!resolved.ok) {
          unregisteredRejections.push({
            requestedRole,
            message: resolved.message,
            registeredAgents: resolved.registeredAgents,
          });
          ctx.recordEvent({
            seq: ctx.nextSeq(),
            atMs: ctx.nowMs(),
            kind: "inbound_trigger",
            triggerKind: "event",
            actor: ctx.activeActor ?? "fleet",
            topic: "fleet.role_request",
            payload: {
              requestedRole,
              taskPreview: rawTask.slice(0, 300),
            },
            scope: "service",
            provenance: "recorded",
          });
          return [];
        }
        persistentAgent = resolved.agent;
      } else if (ctx.fleetTopology) {
        const resolved = resolveStrictRosterHandoff(ctx.fleetTopology, requestedRole);
        if (resolved.ok) {
          persistentAgent = resolved.agent;
        }
      }

      const role = persistentAgent?.name ?? requestedRole;
      const topologyMode: WorkerMode | undefined = persistentAgent
        ? persistentAgent.mode === "coordinator"
          ? "manager"
          : persistentAgent.mode
        : undefined;
      const mode = parseWorkerMode(
        topologyMode ?? rec.mode ?? (resumeOwner && savedOwner ? savedOwner.ownerMode : undefined),
        childDepth,
      );
      const requiredTools = Array.isArray(rec.requiredTools)
        ? rec.requiredTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : undefined;
      const changedScopes = Array.isArray(rec.changedScopes)
        ? rec.changedScopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        : undefined;

      // Never silently chop assignment instructions mid-sentence: allow up to 32,000 chars inline,
      // and if a massive specification exceeds even that bound, persist the complete text to disk
      // and append an explicit pointer rather than discarding the tail.
      let task = rawTask;
      if (rawTask.length > MAX_INLINE_TASK_CHARS) {
        if (canUseWorkspaceDisk) {
          const specDir = join(ctx.crewDir, "entities");
          mkdirSync(specDir, { recursive: true });
          const specName = `${(entityKey ?? role)
            .toLowerCase()
            .replace(/[^a-z0-9._-]+/g, "_")
            .slice(0, 60)}_${ctx.nowMs()}.task.md`;
          const relSpecPath = `entities/${specName}`;
          writeFileSync(join(specDir, specName), rawTask, "utf8");
          task = `${rawTask.slice(0, MAX_INLINE_TASK_CHARS - 200)}\n\n[Full untruncated assignment saved at ${relSpecPath} — read via workspace.readFile before finishing.]`;
        } else {
          task = rawTask.slice(0, MAX_INLINE_TASK_CHARS);
        }
      }

      const roleSlug = (persistentAgent?.id ?? role)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      const diskAgentPath = !ctx.isReplay
        ? persistentAgent
          ? join(ctx.crewDir, persistentAgent.specPath)
          : roleSlug
            ? join(ctx.crewDir, "agents", `${roleSlug}.md`)
            : ""
        : "";
      const harnessMatch = persistentAgent
        ? ctx.harnessFiles.find((f) => f.path === persistentAgent.specPath)
        : undefined;
      const matchedSpec =
        (harnessMatch
          ? parseAgentHarnessSpec(harnessMatch.path, harnessMatch.content)
          : undefined) ??
        (role ? findSpecialistSpec(ctx.specialistSpecs, role) : undefined) ??
        (diskAgentPath && existsSync(diskAgentPath)
          ? parseAgentHarnessSpec(
              persistentAgent?.specPath ?? `agents/${roleSlug}.md`,
              readFileSync(diskAgentPath, "utf8"),
            )
          : undefined);
      const tier: "lead" | "specialist" | "fast" =
        persistentAgent?.modelTier ??
        (rec.tier === "lead" || rec.tier === "fast" || rec.tier === "specialist"
          ? rec.tier
          : (matchedSpec?.tier ??
            (mode === "verify" ? ctx.verifierAgentSpec?.tier : undefined) ??
            "specialist"));
      const maxSteps =
        typeof rec.maxSteps === "number" && Number.isFinite(rec.maxSteps)
          ? Math.max(1, Math.min(MAX_WORKER_STEPS, Math.floor(rec.maxSteps)))
          : (persistentAgent?.maxSteps ?? DEFAULT_WORKER_STEPS);
      return [
        {
          role: (matchedSpec?.name ?? role).slice(0, 48),
          mode,
          tier,
          task,
          maxSteps,
          ...(entityKey ? { entityKey } : {}),
          ...(resumeOwner ? { resumeOwner: true } : {}),
          ...(requiredTools && requiredTools.length > 0 ? { requiredTools } : {}),
          ...(changedScopes && changedScopes.length > 0 ? { changedScopes } : {}),
          ...(matchedSpec ? { agentSpec: matchedSpec } : {}),
          ...(persistentAgent ? { persistentAgent } : {}),
        },
      ];
    });

    if (unregisteredRejections.length > 0) {
      return {
        handled: true,
        effect: "read",
        observation: {
          ok: false,
          error: "unregistered_fleet_agent",
          rejections: unregisteredRejections,
          message: unregisteredRejections.map((r) => r.message).join(" | "),
        },
      };
    }

    if (specs.length === 0) {
      return { handled: true, effect: "read", observation: { error: "specialists_required" } };
    }

    // Claim the whole batch before starting any writers. Readers can share an entity.
    const writers = new Set(
      ctx.workerPool
        ?.activeHandles()
        .filter((w) => w.mode === "coder" || w.mode === "manager")
        .map((w) => w.entityKey),
    );
    for (const spec of specs) {
      if (!spec.entityKey || (spec.mode !== "coder" && spec.mode !== "manager")) continue;
      if (writers.has(spec.entityKey)) {
        return {
          handled: true,
          effect: "read",
          observation: { ok: false, error: "duplicate_writer", entityKey: spec.entityKey },
        };
      }
      writers.add(spec.entityKey);
    }

    // Pre-dispatch capability validation: fail fast BEFORE spawning any worker whose assignment
    // requires tools unavailable or disallowed for its requested mode.
    const hasSandbox = !ctx.isReplay && Boolean(ctx.sandboxManager);
    const readOnlyNames = new Set(ctx.readOnlyConnectors?.tools.map(({ name }) => name));
    const capabilityErrors = specs
      .map((spec) => ({
        role: spec.role,
        mode: spec.mode,
        validation: validateWorkerAssignment({
          spec,
          depth: childDepth,
          hasSandbox,
          hasRepoTools: ctx.hasRepoTools ?? true,
          readOnlyConnectorNames: readOnlyNames,
        }),
      }))
      .filter((entry) => !entry.validation.ok);
    if (capabilityErrors.length > 0) {
      return {
        handled: true,
        effect: "read",
        observation: {
          ok: false,
          error: "worker_capability_mismatch",
          mismatches: capabilityErrors.map((e) => ({
            role: e.role,
            mode: e.mode,
            disallowedTools: e.validation.disallowedTools,
            suggestedMode: e.validation.suggestedMode,
            message: e.validation.message,
          })),
        },
      };
    }
    if (ctx.deliveryTelemetry) {
      for (const spec of specs) {
        recordWorkerSpawnTelemetry(ctx.deliveryTelemetry, spec.mode);
      }
    }
    const background = args.async === true && !ctx.isReplay ? ctx.workerPool : undefined;
    // A synchronous batch uses the same failure handling as background workers,
    // without consuming or re-delivering completions from other batches.
    const pool = background ?? ctx.workerPool?.fork() ?? createBackgroundWorkerPool();
    const launched = specs.map((spec) => {
      const spawnSeq = ctx.nextSeq();
      const workerId = `w_${childDepth}_${spawnSeq}`;
      const handle = {
        workerId,
        role: spec.role,
        mode: spec.mode,
        depth: childDepth,
        ...(spec.entityKey ? { entityKey: spec.entityKey } : {}),
      };
      const children = spec.mode === "manager" ? pool.fork() : undefined;
      const promise = runDelegatedWorker(
        { ...ctx, workerPool: children },
        spec,
        childDepth,
        executeBuiltInTool,
        { workerId, spawnSeq },
      ).catch(async (err) => {
        // A manager may have launched children before a later model turn failed.
        if (children) await children.awaitWorkers({ mode: "all" });
        ctx.recordEvent({
          seq: ctx.nextSeq(),
          atMs: ctx.nowMs(),
          kind: "worker_status",
          ...handle,
          parentId: ctx.parentWorkerId ?? "lead",
          model: ctx.fleetModels[spec.tier],
          status: "failed",
          completionStatus: "failed",
        });
        throw err;
      });
      return { handle, result: pool.register(handle, promise) };
    });
    if (background) {
      const checkpoint = evaluateDeliveryCheckpoint(ctx.deliveryTelemetry);
      return {
        handled: true,
        effect: "read",
        observation: boundJsonValue({
          delegatedCount: launched.length,
          depth: childDepth,
          async: true,
          launched: launched.map(({ handle }) => handle),
          activeCount: background.activeHandles().length,
          ...(checkpoint ? { _deliveryCheckpoint: checkpoint } : {}),
        }),
      };
    }
    const results = await Promise.all(launched.map(({ result }) => result));
    const checkpoint = evaluateDeliveryCheckpoint(ctx.deliveryTelemetry);
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(
        {
          delegatedCount: results.length,
          depth: childDepth,
          results,
          ...(checkpoint ? { _deliveryCheckpoint: checkpoint } : {}),
        },
        30,
        6_000,
      ),
    };
  }

  if (tool === "fleet.await") {
    if (!ctx.workerPool) {
      return { handled: true, effect: "read", observation: { completed: [], active: [] } };
    }
    const mode = args.mode === "all" ? "all" : "any";
    const workerIds = Array.isArray(args.workerIds)
      ? args.workerIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0)
      : undefined;
    const awaited = await ctx.workerPool.awaitWorkers({
      mode,
      ...(workerIds && workerIds.length > 0 ? { workerIds } : {}),
    });
    const checkpoint = evaluateDeliveryCheckpoint(ctx.deliveryTelemetry);
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(
        {
          ...awaited,
          ...(checkpoint ? { _deliveryCheckpoint: checkpoint } : {}),
        },
        30,
        6_000,
      ),
    };
  }

  // --- Authoritative Durable Work Queue (domain-agnostic; supports `work.*` and legacy `backlog.*`) ---
  if (tool === "work.list" || tool === "backlog.list") {
    const items = canUseWorkspaceDisk ? readBacklog(ctx.crewDir) : [];
    const statusFilter =
      typeof args.status === "string" && isValidBacklogStatus(args.status)
        ? args.status
        : undefined;
    const filtered = statusFilter ? items.filter((i) => i.status === statusFilter) : items;
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(
        {
          count: filtered.length,
          items: filtered,
          ...(ctx.isReplay ? { replaySimulated: true } : {}),
        },
        40,
        4_000,
      ),
    };
  }

  if (tool === "work.upsert" || tool === "backlog.upsert") {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const status = args.status;
    if (!title || !isValidBacklogStatus(status)) {
      return {
        handled: true,
        effect: "write",
        observation: {
          ok: false,
          error: "invalid_input",
          message:
            'work.upsert requires title and valid status ("discovered"|"investigating"|"ready"|"executing"|"verifying"|"delivered"|"measuring"|"completed"|"blocked"|"waiting"|"rejected"|"already_covered")',
        },
      };
    }
    const strArr = (v: unknown): readonly string[] | undefined =>
      Array.isArray(v)
        ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;
    const newEv =
      typeof args.newEvidence === "string"
        ? args.newEvidence
        : Array.isArray(args.newEvidence)
          ? strArr(args.newEvidence)
          : undefined;
    const hasPriorArt =
      typeof args.existingPriorArt === "string" && args.existingPriorArt.trim().length > 0;
    if (!canUseWorkspaceDisk) {
      if (ctx.deliveryTelemetry) {
        ctx.deliveryTelemetry.backlogUpdates += 1;
        if (hasPriorArt) {
          ctx.deliveryTelemetry.priorArtAudits += 1;
        }
      }
      return {
        handled: true,
        effect: "write",
        observation: { ok: true, title, status, replaySimulated: true },
      };
    }
    const priority =
      typeof args.priority === "number" && Number.isFinite(args.priority)
        ? args.priority
        : undefined;
    const result = upsertBacklogItem(
      ctx.crewDir,
      {
        ...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
        title,
        status,
        ...(typeof args.objective === "string" ? { objective: args.objective } : {}),
        ...(typeof args.hypothesis === "string" ? { hypothesis: args.hypothesis } : {}),
        ...(typeof args.observedBehavior === "string"
          ? { observedBehavior: args.observedBehavior }
          : {}),
        ...(typeof args.existingPriorArt === "string"
          ? { existingPriorArt: args.existingPriorArt }
          : {}),
        ...(strArr(args.evidence) ? { evidence: strArr(args.evidence) } : {}),
        ...(strArr(args.unresolvedQuestions)
          ? { unresolvedQuestions: strArr(args.unresolvedQuestions) }
          : {}),
        ...(strArr(args.successCriteria) ? { successCriteria: strArr(args.successCriteria) } : {}),
        ...(typeof args.blocker === "string" ? { blocker: args.blocker } : {}),
        ...(typeof args.waitingOn === "string" ? { waitingOn: args.waitingOn } : {}),
        ...(typeof args.waitingDependency === "string"
          ? { waitingDependency: args.waitingDependency }
          : {}),
        ...(typeof args.wakeAtMs === "number" ? { wakeAtMs: args.wakeAtMs } : {}),
        ...(typeof args.nextAction === "string" ? { nextAction: args.nextAction } : {}),
        ...(typeof args.decision === "string" ? { decision: args.decision } : {}),
        ...(typeof args.decisionReason === "string" ? { decisionReason: args.decisionReason } : {}),
        ...(typeof args.reopenRequires === "string" ? { reopenRequires: args.reopenRequires } : {}),
        ...(typeof args.estimatedImpact === "string"
          ? { estimatedImpact: args.estimatedImpact }
          : {}),
        ...(typeof args.measuredOutcome === "string"
          ? { measuredOutcome: args.measuredOutcome }
          : {}),
        ...(typeof args.prUrl === "string" ? { prUrl: args.prUrl } : {}),
        ...(strArr(args.humanFeedback) ? { humanFeedback: strArr(args.humanFeedback) } : {}),
        ...(typeof args.entityKey === "string" ? { entityKey: args.entityKey } : {}),
        ...(typeof args.ownerRole === "string" ? { ownerRole: args.ownerRole } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(newEv !== undefined ? { newEvidence: newEv } : {}),
        ...(typeof args.newHypothesis === "string" ? { newHypothesis: args.newHypothesis } : {}),
      },
      ctx.nowMs(),
    );
    if (result.ok && ctx.deliveryTelemetry) {
      ctx.deliveryTelemetry.backlogUpdates += 1;
      if (hasPriorArt) {
        ctx.deliveryTelemetry.priorArtAudits += 1;
      }
      if (
        result.item.status === "executing" ||
        result.item.status === "verifying" ||
        result.item.status === "delivered"
      ) {
        ctx.deliveryTelemetry.workItemsExecuted += 1;
      }
    }
    return {
      handled: true,
      effect: "write",
      observation: boundJsonValue(result, 30, 4_000),
    };
  }

  if (tool === "work.recordAttempt") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    const summary = typeof args.summary === "string" ? args.summary.trim() : "";
    const outcome =
      args.outcome === "succeeded" || args.outcome === "failed" || args.outcome === "inconclusive"
        ? args.outcome
        : "inconclusive";
    if (!id || !summary) {
      return {
        handled: true,
        effect: "write",
        observation: { ok: false, error: "work.recordAttempt requires id and summary" },
      };
    }
    if (!canUseWorkspaceDisk) {
      return {
        handled: true,
        effect: "write",
        observation: { ok: true, id, outcome, replaySimulated: true },
      };
    }
    const recorded = recordWorkAttempt(
      ctx.crewDir,
      {
        id,
        summary,
        outcome,
        ...(typeof args.actor === "string" ? { actor: args.actor } : {}),
      },
      ctx.nowMs(),
    );
    if (recorded.ok && ctx.deliveryTelemetry) {
      ctx.deliveryTelemetry.workItemsExecuted += 1;
    }
    return {
      handled: true,
      effect: "write",
      observation: boundJsonValue(recorded, 30, 4_000),
    };
  }

  if (tool === "work.recordDelivery") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (ctx.isReplay) {
      return {
        handled: true,
        effect: "write",
        observation: {
          ok: false,
          error: "simulated_delivery_rejected",
          message: "Simulated/replayed runs cannot establish live delivery receipts.",
          replaySimulated: true,
        },
      };
    }
    // The model can acknowledge a host receipt but cannot manufacture one.
    const item = readBacklog(ctx.crewDir).find((i) => i.id === id);
    if (!item?.deliveryReceipts.some((r) => r.provenance === "recorded" && r.confirmedBy)) {
      return {
        handled: true,
        effect: "write",
        observation: { ok: false, error: "delivery_receipt_required" },
      };
    }
    const recorded =
      args.markDelivered === false || item.status === "completed"
        ? { ok: true, item }
        : recordBacklogOutcome(ctx.crewDir, { id, status: "delivered" }, ctx.nowMs());
    return { handled: true, effect: "write", observation: boundJsonValue(recorded, 30, 4_000) };
  }

  if (tool === "work.recordOutcome" || tool === "backlog.recordOutcome") {
    const id = typeof args.id === "string" ? args.id.trim() : "";
    if (!id) {
      return {
        handled: true,
        effect: "write",
        observation: { ok: false, error: "backlog.recordOutcome requires id" },
      };
    }
    const status =
      typeof args.status === "string" && isValidBacklogStatus(args.status)
        ? args.status
        : undefined;
    const prUrl = typeof args.prUrl === "string" ? args.prUrl.trim() : undefined;
    const measuredOutcome =
      typeof args.measuredOutcome === "string" ? args.measuredOutcome.trim() : undefined;
    const humanFeedback =
      typeof args.humanFeedback === "string"
        ? args.humanFeedback
        : Array.isArray(args.humanFeedback)
          ? args.humanFeedback.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : undefined;
    if (!canUseWorkspaceDisk) {
      return {
        handled: true,
        effect: "write",
        observation: { ok: true, id, replaySimulated: true },
      };
    }
    const outcome = recordBacklogOutcome(
      ctx.crewDir,
      {
        id,
        ...(status ? { status } : {}),
        ...(prUrl ? { prUrl } : {}),
        ...(measuredOutcome ? { measuredOutcome } : {}),
        ...(humanFeedback !== undefined ? { humanFeedback } : {}),
      },
      ctx.nowMs(),
    );
    if (!ctx.isReplay && outcome.ok && measuredOutcome) {
      recordOutcomeEntry(ctx.crewDir, {
        atMs: ctx.nowMs(),
        kind: "measured_outcome",
        summary: `${outcome.item.title}: ${measuredOutcome}`,
        actor: ctx.crew.name,
        backlogItemId: outcome.item.id,
        ...(prUrl ? { prUrl } : {}),
      });
    }
    return {
      handled: true,
      effect: "write",
      observation: boundJsonValue(outcome, 30, 4_000),
    };
  }

  if (tool === "work.getEvidence") {
    const entityKey =
      typeof args.entityKey === "string" && args.entityKey.trim()
        ? args.entityKey.trim()
        : typeof args.workItemId === "string" && args.workItemId.trim()
          ? args.workItemId.trim()
          : ctx.activeEntityKey;
    const changedScopes = Array.isArray(args.changedScopes)
      ? args.changedScopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : undefined;
    if (!canUseWorkspaceDisk) {
      return {
        handled: true,
        effect: "read",
        observation: { receipts: [], replaySimulated: true },
      };
    }
    const receipts = readEvidenceLedger(ctx.crewDir, entityKey).slice(-15);
    const matchedItem = entityKey
      ? readBacklog(ctx.crewDir).find((i) => i.id === entityKey || i.entityKey === entityKey)
      : undefined;
    const currentRevisionFingerprint = currentReviewRevision(
      ctx.crewDir,
      matchedItem?.verificationReceipts.at(-1),
    );
    const verificationFreshness = matchedItem
      ? evaluateVerificationFreshness(matchedItem.verificationReceipts, {
          currentRevisionFingerprint,
          ...(changedScopes && changedScopes.length > 0 ? { changedScopes } : {}),
        })
      : undefined;
    const ownerState = entityKey ? readPersistentOwnerState(ctx.crewDir, entityKey) : null;
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue(
        {
          ...(entityKey ? { entityKey } : {}),
          currentRevisionFingerprint,
          ...(ownerState
            ? {
                persistentOwner: {
                  ownerRole: ownerState.ownerRole,
                  ownerMode: ownerState.ownerMode,
                  pendingVerificationFindings: ownerState.pendingVerificationFindings,
                  updatedAt: ownerState.updatedAt,
                },
              }
            : {}),
          ...(verificationFreshness ? { verificationFreshness } : {}),
          receipts,
        },
        40,
        8_000,
      ),
    };
  }

  // --- Autonomous Crew-Authored Software (`FleetProgram`) registration ---
  if (tool === "program.register") {
    const rawPath = typeof args.path === "string" ? args.path.trim().replace(/\\/g, "/") : "";
    if (!isProgramPath(rawPath)) {
      return {
        handled: true,
        effect: "write",
        observation: {
          ok: false,
          error: "invalid_program_path",
          message: "program.register requires a workspace file path under software/ or scripts/",
        },
      };
    }
    if (ctx.isReplay) {
      if (ctx.deliveryTelemetry) {
        ctx.deliveryTelemetry.programsAuthored += 1;
      }
      return {
        handled: true,
        effect: "write",
        observation: { ok: true, path: rawPath, replaySimulated: true },
      };
    }
    const versionHash = readProgramVersionHash(ctx.crewDir, rawPath);
    if (!versionHash) {
      return {
        handled: true,
        effect: "write",
        observation: {
          ok: false,
          error: "program_file_not_found",
          message: `Save ${rawPath} as a regular file without links via workspace.writeFile or sandbox.fs before calling program.register.`,
        },
      };
    }
    const triggers = normalizeProgramTriggers(args.triggers);
    const requestedTools = Array.isArray(args.pinnedAllowedTools)
      ? args.pinnedAllowedTools.filter(
          (t): t is string => typeof t === "string" && t.trim().length > 0,
        )
      : undefined;
    const permitted = codeModeTools(ctx);
    if (permitted && requestedTools?.some((name) => !permitted.includes(name))) {
      return {
        handled: true,
        effect: "write",
        observation: { ok: false, error: "program_tool_outside_agent_scope" },
      };
    }
    const pinnedAllowedTools = requestedTools ?? permitted;
    const description =
      typeof args.description === "string" && args.description.trim()
        ? args.description.trim().slice(0, 240)
        : undefined;
    const inputsSchema =
      typeof args.inputsSchema === "string" && args.inputsSchema.trim()
        ? args.inputsSchema.trim().slice(0, 400)
        : undefined;
    const outputsSchema =
      typeof args.outputsSchema === "string" && args.outputsSchema.trim()
        ? args.outputsSchema.trim().slice(0, 400)
        : undefined;
    const programId =
      typeof args.id === "string" && args.id.trim()
        ? args.id.trim()
        : `${ctx.crew.id}/prog_${rawPath.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;

    const program: FleetProgram = {
      id: programId,
      path: rawPath,
      runsLast7d: 0,
      kind: "program",
      versionHash,
      triggers,
      ...(description ? { description } : {}),
      ...(pinnedAllowedTools ? { pinnedAllowedTools } : {}),
      ...(inputsSchema ? { inputsSchema } : {}),
      ...(outputsSchema ? { outputsSchema } : {}),
    };
    ctx.recordProgram?.(program);
    if (ctx.deliveryTelemetry) {
      ctx.deliveryTelemetry.programsAuthored += 1;
    }
    return {
      handled: true,
      effect: "write",
      observation: boundJsonValue({
        ok: true,
        program,
        message: `Registered autonomous FleetProgram ${rawPath} pinned to versionHash ${versionHash.slice(0, 12)}.`,
      }),
    };
  }

  // --- Org LLM Wiki tools ---
  if (tool === "wiki.list") {
    const pages = ctx.wiki
      .listPages(ctx.wikiCaller)
      .slice(0, 30)
      .map((p) => ({ path: p.path, title: p.title, visibility: p.visibility, snippet: p.snippet }));
    return {
      handled: true,
      effect: "read",
      observation: boundJsonValue({ count: pages.length, pages }),
    };
  }
  if (tool === "wiki.search") {
    const query = typeof args.query === "string" ? args.query : "";
    const hits = ctx.wiki
      .search(query, ctx.wikiCaller)
      .slice(0, 8)
      .map((h) => ({ path: h.path, title: h.title, snippet: h.snippet }));
    return { handled: true, effect: "read", observation: boundJsonValue({ query, hits }) };
  }
  if (tool === "wiki.read") {
    const reqPath = typeof args.path === "string" ? args.path.trim() : "";
    try {
      const page = reqPath ? ctx.wiki.readPage(reqPath, ctx.wikiCaller) : null;
      return {
        handled: true,
        effect: "read",
        observation: page
          ? boundJsonValue(
              {
                path: page.path,
                title: page.title,
                visibility: page.visibility,
                updatedAt: page.updatedAt,
                summary: page.summary,
                tags: page.tags,
                sources: page.sources,
                links: page.links,
                backlinks: page.backlinks,
                body: page.body,
              },
              30,
              6_000,
            )
          : { error: "not_found_or_forbidden", path: reqPath },
      };
    } catch (err) {
      return {
        handled: true,
        effect: "read",
        observation: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  if (tool === "wiki.write") {
    const reqPath = typeof args.path === "string" ? args.path.trim() : "";
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const body = typeof args.body === "string" ? args.body.trim() : "";
    const reason = typeof args.reason === "string" ? args.reason.trim() : step.reason;
    const scope = args.scope === "team" ? "team" : "org";
    const primaryTeam = ctx.crew.access.sharedTeams[0];
    const visibility =
      scope === "team" && primaryTeam ? (`team:${primaryTeam}` as const) : "org-shared";
    if (!reqPath || !title || !body) {
      return {
        handled: true,
        effect: "write",
        observation: { error: "wiki.write requires path, title, and body" },
      };
    }
    if (ctx.isReplay) {
      return {
        handled: true,
        effect: "write",
        observation: { saved: true, path: reqPath, replaySimulated: true },
      };
    }
    try {
      const saved = ctx.wiki.writePage(reqPath, {
        title,
        visibility,
        ownerCrew: ctx.crew.name,
        body,
        reason,
      });
      return {
        handled: true,
        effect: "write",
        observation: { saved: true, path: saved.path, title: saved.title, visibility },
      };
    } catch (err) {
      return {
        handled: true,
        effect: "write",
        observation: { error: err instanceof Error ? err.message : String(err) },
      };
    }
  }
  if (tool === "wiki.ingest") {
    const title = typeof args.title === "string" ? args.title.trim() : "";
    const content = typeof args.content === "string" ? args.content.trim() : "";
    const source =
      typeof args.source === "string" && args.source.trim() ? args.source.trim() : ctx.crew.name;
    const namespaceHint =
      typeof args.namespaceHint === "string" && args.namespaceHint.trim()
        ? args.namespaceHint.trim()
        : undefined;
    if (!title || !content) {
      return {
        handled: true,
        effect: "write",
        observation: { error: "wiki.ingest requires title and content" },
      };
    }
    if (ctx.isReplay || !ctx.wikiLibrarian) {
      return {
        handled: true,
        effect: "write",
        observation: { queued: true, title, replaySimulated: ctx.isReplay },
      };
    }
    const result = await ctx.wikiLibrarian.ingest({
      title,
      source,
      content,
      ownerCrew: ctx.crew.name,
      ...(namespaceHint ? { namespaceHint } : {}),
    });
    return { handled: true, effect: "write", observation: boundJsonValue(result, 40, 6_000) };
  }

  // --- Persistent workspace plan, memory, and harness files ---
  if (tool === "crew.updatePlan") {
    const planText = typeof args.plan === "string" ? args.plan.trim() : "";
    if (canUseWorkspaceDisk && planText) {
      mkdirSync(ctx.crewDir, { recursive: true });
      writeFileSync(join(ctx.crewDir, "PLAN.md"), planText, "utf8");
    }
    return {
      handled: true,
      effect: "write",
      observation: { saved: Boolean(planText), path: "PLAN.md" },
    };
  }
  if (tool === "agent.updateMemory") {
    const content = typeof args.content === "string" ? args.content.trim() : "";
    const modeArg = args.mode === "replace" ? "replace" : "append";
    if (!content) {
      return {
        handled: true,
        effect: "write",
        observation: { saved: false, error: "agent.updateMemory requires non-empty content" },
      };
    }
    const fallbackSlug =
      (ctx.activeActor ?? "lead")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "lead";
    const targetAgent = ctx.activeAgentNode ?? {
      id: fallbackSlug,
      memoryPath: `memory/agents/${fallbackSlug}.md`,
    };
    const chars = canUseWorkspaceDisk
      ? writeAgentCraftMemory(ctx.crewDir, targetAgent, content, modeArg)
      : content.length;
    return {
      handled: true,
      effect: "write",
      observation: {
        saved: true,
        agentId: targetAgent.id,
        path: targetAgent.memoryPath,
        mode: modeArg,
        chars,
      },
    };
  }
  if (tool === "crew.updateMemory") {
    const content = typeof args.content === "string" ? args.content.trim() : "";
    const modeArg = args.mode === "append" ? "append" : "replace";
    if (!content) {
      return {
        handled: true,
        effect: "write",
        observation: { saved: false, error: "crew.updateMemory requires non-empty content" },
      };
    }
    const chars = canUseWorkspaceDisk
      ? writeCrewMemory(ctx.crewDir, content, modeArg)
      : content.length;
    return {
      handled: true,
      effect: "write",
      observation: { saved: true, path: "MEMORY.md", mode: modeArg, chars },
    };
  }
  if (tool === "workspace.listFiles") {
    const files = ctx.isReplay
      ? ctx.hasReplayWorkspace
        ? [...new Set([...ctx.harnessFiles.map((f) => f.path), ...listWorkspaceFiles(ctx.crewDir)])]
        : ctx.harnessFiles.map((f) => f.path)
      : listWorkspaceFiles(ctx.crewDir);
    return {
      handled: true,
      effect: "read",
      observation: { files },
    };
  }
  if (tool === "workspace.readFile") {
    const path = workspaceFileName(typeof args.path === "string" ? args.path : "");
    if (!path) return { handled: true, effect: "read", observation: { error: "invalid_path" } };
    try {
      let content = ctx.isReplay
        ? ctx.harnessFiles.find((f) => f.path === path)?.content
        : undefined;
      if (content === undefined && canUseWorkspaceDisk) {
        const full = safeWorkspacePath(ctx.crewDir, path);
        if (statSync(full, { throwIfNoEntry: false })?.isFile())
          content = readFileSync(full, "utf8");
      }
      return {
        handled: true,
        effect: "read",
        observation:
          content === undefined
            ? { error: "not_found" }
            : { path, content: boundHeadTail(content, 16_000, path) },
      };
    } catch {
      return { handled: true, effect: "read", observation: { error: "invalid_path" } };
    }
  }
  if (tool === "workspace.writeFile" || tool === "crew.writeScript") {
    const rawPath =
      typeof args.path === "string"
        ? args.path
        : typeof args.filename === "string"
          ? args.filename
          : "scripts/tool.py";
    const content =
      typeof args.content === "string"
        ? args.content
        : typeof args.code === "string"
          ? args.code
          : "";
    const summary = typeof args.summary === "string" ? args.summary : step.reason;
    const safeRel = workspaceFileName(rawPath);
    if (!safeRel) {
      return { handled: true, effect: "write", observation: { error: "invalid_path" } };
    }
    const explicitHarnessKind: Exclude<ArtifactKind, "trace"> | null =
      tool === "crew.writeScript"
        ? "script"
        : safeRel.startsWith("agents/")
          ? "agent"
          : safeRel.startsWith("routines/")
            ? "routine"
            : safeRel.startsWith("evals/")
              ? "eval"
              : safeRel.startsWith("skills/")
                ? "skill"
                : safeRel.startsWith("scripts/") || safeRel.startsWith("software/")
                  ? "script"
                  : null;
    const canonical = explicitHarnessKind
      ? canonicalHarnessPath(explicitHarnessKind, safeRel)
      : safeRel;
    // persistAndVerifyCrewScript always executes from scripts/, including Python evals.
    const target =
      canonical.startsWith("evals/") && canonical.endsWith(".py")
        ? canonical.replace(/^evals\//, "scripts/")
        : canonical;
    if (canUseWorkspaceDisk && !canWriteWorkspaceFile(ctx.crewDir, target)) {
      return {
        handled: true,
        effect: "write",
        observation: { error: "invalid_or_protected_path" },
      };
    }
    if (!explicitHarnessKind) {
      // Ordinary workspace file (notes/, drafts/, reports/, data/, etc.): write directly
      // without silently redirecting into skills/ or promoting into permanent harness prompts.
      if (canUseWorkspaceDisk) {
        const full = join(ctx.crewDir, safeRel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, "utf8");
      }
      return {
        handled: true,
        effect: "write",
        observation: { path: safeRel, kind: "workspace_file", promotedToHarness: false },
      };
    }
    const artifactKind = explicitHarnessKind;
    let ranInSandbox = false;
    let stdout = "";
    if (!ctx.isReplay) {
      if (
        (canonical.startsWith("scripts/") || canonical.startsWith("evals/")) &&
        canonical.endsWith(".py")
      ) {
        const res = await persistAndVerifyCrewScript(
          ctx.dataDir,
          ctx.slug,
          canonical,
          content,
          ctx.allowLiveCli,
        );
        ranInSandbox = res.ranInSandbox;
        stdout = res.stdout;
      } else {
        persistCrewArtifactFile(ctx.dataDir, ctx.slug, canonical, content);
      }
    }
    if (ctx.deliveryTelemetry) {
      ctx.deliveryTelemetry.codeEdits += 1;
      if (artifactKind === "script") {
        ctx.deliveryTelemetry.programsAuthored += 1;
      }
    }
    ctx.recordArtifact({
      id: `${ctx.crew.id}/art_${canonical.replace(/[^a-z0-9]+/gi, "_")}`,
      crewId: ctx.crew.id,
      kind: artifactKind,
      path: canonical,
      authoredBy: "crew",
      updatedAt: "just now",
      runsLast7d: ranInSandbox ? 1 : 0,
      tokenCostUsd: 0,
      summary,
      content,
      sessionId: ctx.runId,
    });
    return {
      handled: true,
      effect: "write",
      observation: { path: canonical, ranInSandbox, stdout },
    };
  }

  return { handled: false };
}
