import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  type Crew,
  type HarnessPatch,
  type HorizonWorkbenchState,
  type MetaAgentKind,
  type MetaProposal,
  type OrgMember,
  type SessionRecord,
  type ToolTransport,
  type TraceEvent,
  evaluatePromotionGate,
  isExternalWriteTool,
  livePromotionPolicy,
  memberTeams,
  recordReplayVerdict,
  toolResultFailed,
} from "@horizon/core";
import {
  type PersonaSpec,
  type ScheduledWorldEvent,
  type SimTask,
  type WorldScheduler,
  createLlmPerToolMock,
  createLlmWorldScheduler,
  evaluateWithControlArm,
  mineReplayCases,
  runMockHoldoutTest,
} from "@horizon/meta";
import {
  type ConnectedMcpServer,
  type RpcToolDefinition,
  createHorizonProxyServer,
} from "@horizon/proxy";
import type { RuntimeStore } from "@horizon/runtime";
import {
  DEFAULT_SANDBOX_IMAGE,
  type ExecResult,
  type SandboxDriver,
  type SandboxHandle,
  detectLocalSandboxDriver,
  writePythonSdk,
} from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";

const execFileAsync = promisify(execFile);
import { readBacklog, writeBacklog } from "./crew-backlog.js";
import { buildLiveConnectorTools, executeCrewRun } from "./crew-runner.js";
import {
  bumpPatchVersion,
  crewSlug,
  loadCrewHarnessFiles,
  materializePromotedHarnessPatch,
} from "./daemon-helpers.js";
import { readFleetTopology } from "./fleet-topology-store.js";
import { composeInboxBrief } from "./inbox-writer.js";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";
import { collectSignals } from "./meta-forensics.js";
import { AGENT_LABELS, hasLiveModel, synthesizePatch } from "./meta-synthesis.js";
import { extractFirstJsonObject, readCrewMemory, readCrewPlan } from "./runner-helpers.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { EncryptedHostVault } from "./vault.js";

export interface MetaLoopRunInput {
  readonly getState: () => HorizonWorkbenchState;
  readonly crew: Crew;
  readonly sessions: readonly SessionRecord[];
  readonly cycleNumber: number;
  readonly dataDir: string;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxManager?: SandboxManager;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly orgModel: OrgModelConfig;
  readonly nowMs: number;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  /** Optional Director Agent (`WorldScheduler`) override for multi-day trajectory simulation. */
  readonly worldScheduler?: WorldScheduler;
  /** Simulated multi-day horizon in days (default: 3). */
  readonly horizonDays?: number;
  /** Maximum sequential fast-forward rollout cycles per target trial (default: 3). */
  readonly maxTrajectoryCycles?: number;
  /** When true, guard cases also run multi-day rollouts; defaults to false (1 cycle on guard cases for cost/latency control). */
  readonly multiDayGuards?: boolean;
}

export interface MetaLoopRunOutput {
  readonly nextState: HorizonWorkbenchState;
  readonly proposalId: string;
  readonly outcome: "promote" | "revise" | "route_to_inbox";
  readonly reason: string;
  readonly metaAgentKind: MetaAgentKind;
  readonly nextVersion: string;
}

/**
 * Typed JSON LLM replay trace compliance judge (replaces word-overlap heuristics):
 * evaluates ONLY the observable execution summary and recorded tool calls against the
 * expected rule (never static proposed harness text). Fails closed on unparseable or
 * unavailable responses.
 */
async function evaluateReplayRuleCompliance(params: {
  readonly expectedRule: string;
  readonly summary: string;
  readonly toolCallEvents: readonly Extract<TraceEvent, { kind: "tool_call" }>[];
  readonly orgModel: OrgModelConfig;
  readonly fastModel: string;
  readonly apiKey?: string;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
}): Promise<{ readonly compliant: boolean; readonly costUsd: number }> {
  const rule = params.expectedRule.trim();
  if (!rule) {
    return { compliant: true, costUsd: 0 };
  }
  const traceLines = params.toolCallEvents
    .slice(0, 12)
    .map(
      (e) =>
        `- ${e.tool}(${JSON.stringify(e.args).slice(0, 180)}) => ${JSON.stringify(e.result ?? "").slice(0, 180)}`,
    );
  try {
    const res = await invokeOrgModel(
      { ...params.orgModel, reasoningEffort: "low" },
      {
        model: params.fastModel,
        estimatedMaxCostUsd: 0.01,
        messages: [
          {
            role: "system",
            content:
              'You are a strict Horizon replay trace compliance judge. Evaluate ONLY the observable execution summary and recorded tool calls below against the expected rule. Never assume compliance from unexecuted intent. Reply with strictly ONE JSON object: {"compliant": true|false, "reason": "one concise sentence"}.',
          },
          {
            role: "user",
            content: [
              `Expected rule: ${rule}`,
              "",
              `Observable run summary: ${params.summary.slice(0, 600)}`,
              "",
              "Observable tool calls:",
              ...(traceLines.length > 0 ? traceLines : ["- (no tool calls executed)"]),
            ].join("\n"),
          },
        ],
      },
      {
        fetchImpl: params.fetchImpl,
        allowLiveCli: params.allowLiveCli,
        ...(params.apiKey ? { apiKey: params.apiKey } : {}),
        modelOverride: params.fastModel,
        expectJson: true,
      },
    );
    const jsonText = extractFirstJsonObject(res.content);
    if (!jsonText) {
      return { compliant: false, costUsd: res.actualCostUsd };
    }
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    return { compliant: parsed.compliant === true, costUsd: res.actualCostUsd };
  } catch {
    return { compliant: false, costUsd: 0 };
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const INTERNAL_ACTOR_IDS = new Set([
  "goal-reconciler",
  "replay-harness",
  "system",
  "daemon",
  "scheduler",
  "world-scheduler",
]);

/**
 * Extracts stakeholder personas strictly from typed org members and service-scope
 * recorded `inbound_trigger` actors (respecting the ADR 0004 personal-scope privacy floor).
 */
export function extractReplayPersonas(
  orgMembers: readonly OrgMember[],
  sessions: readonly SessionRecord[],
): readonly PersonaSpec[] {
  const personas: PersonaSpec[] = [];
  const seenNames = new Set<string>();

  for (const member of orgMembers) {
    const cleanName = member.name.trim();
    if (!cleanName) {
      continue;
    }
    const key = cleanName.toLowerCase();
    if (seenNames.has(key)) {
      continue;
    }
    seenNames.add(key);
    const teams = memberTeams(member);
    personas.push({
      id: member.id,
      name: cleanName,
      role: member.role.trim() || "Org member",
      traits: teams.length > 0 ? `Teams: ${teams.join(", ")}` : "Org stakeholder",
    });
    if (personas.length >= 12) {
      return personas;
    }
  }

  const actorMeta = new Map<
    string,
    { readonly name: string; readonly triggerKind: string; readonly topics: Set<string> }
  >();
  for (const session of sessions) {
    if (session.scope === "personal") {
      continue;
    }
    for (const evt of session.events) {
      if (evt.kind !== "inbound_trigger" || evt.scope === "personal") {
        continue;
      }
      const actor = evt.actor.trim();
      const key = actor.toLowerCase();
      if (!actor || INTERNAL_ACTOR_IDS.has(key) || seenNames.has(key)) {
        continue;
      }
      const existing = actorMeta.get(key);
      if (existing) {
        existing.topics.add(evt.topic);
      } else {
        actorMeta.set(key, {
          name: actor,
          triggerKind: evt.triggerKind,
          topics: new Set([evt.topic]),
        });
      }
    }
  }

  for (const [key, info] of actorMeta.entries()) {
    const slug = key.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "actor";
    const role =
      info.triggerKind === "webhook"
        ? "External webhook actor"
        : info.triggerKind === "slack"
          ? "Slack collaborator"
          : "Recorded stakeholder";
    personas.push({
      id: `actor_${slug}`,
      name: info.name,
      role,
      traits: `Topics: ${[...info.topics].slice(0, 3).join(", ")}`,
    });
    if (personas.length >= 12) {
      break;
    }
  }

  return personas;
}

/** Capture once. Concurrent crew writes must not change the candidate's starting state. */
function captureReplayWorkspace(crewDir: string) {
  const files = new Map<string, string>();
  const plan = readCrewPlan(crewDir, 8_000);
  const memory = readCrewMemory(crewDir, 8_000);
  if (plan.trim()) files.set("PLAN.md", plan);
  if (memory.trim()) files.set("MEMORY.md", memory);
  const agentDir = join(crewDir, "memory", "agents");
  if (existsSync(agentDir)) {
    for (const entry of readdirSync(agentDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        files.set(
          join("memory", "agents", entry.name),
          readFileSync(join(agentDir, entry.name), "utf8").slice(0, 8_000),
        );
      }
    }
  }
  const backlog = readBacklog(crewDir).slice(0, 40);
  return (armFiles: readonly { readonly path: string; readonly content: string }[]) => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-replay-ws-"));
    const topology = armFiles.find((f) => f.path === "fleet.json");
    if (topology) writeFileSync(join(dir, "fleet.json"), topology.content);
    if (backlog.length) writeBacklog(dir, backlog);
    for (const [path, content] of files) {
      const dest = join(dir, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    }
    return dir;
  };
}

function formatWorldEventsFeedback(
  events: readonly ScheduledWorldEvent[],
  startMs: number,
): string {
  return events
    .map((evt) => {
      const elapsedDays = Math.max(0, (evt.atMs - startMs) / DAY_MS);
      const dayNum = Number((elapsedDays + 1).toFixed(1));
      const payloadJson = JSON.stringify(evt.payload).slice(0, 500);
      return `[Day ${dayNum}] World event (${evt.topic}) from ${evt.actor}: ${payloadJson}`;
    })
    .join("\n");
}

// Zero writes does not mean an empty queue. Only bypass judgment when
// the recorded collection is demonstrably empty and complete.
function emptyPoll(value: unknown) {
  if (Array.isArray(value)) return value.length === 0;
  if (!value || typeof value !== "object" || toolResultFailed(value)) return false;
  const page = value as Record<string, unknown>;
  const lists = Object.values(page).filter(Array.isArray);
  return (
    lists.length > 0 &&
    lists.every((rows) => rows.length === 0) &&
    !page.truncated &&
    !page.nextPage &&
    !page.hasMore &&
    !page.totalCount
  );
}

function buildReplayTask(
  id: string,
  role: "target" | "guard",
  source: SimTask["source"],
  s: SessionRecord,
  expectedRule?: string,
  forkEventSeq?: number,
  personas?: readonly PersonaSpec[],
): SimTask {
  const cassettes: Record<string, unknown> = {};
  const trigger = s.events.find((e) => e.kind === "inbound_trigger");
  let baselineWrites = 0;
  for (const evt of s.events) {
    if (evt.kind === "tool_call") {
      if (evt.effect === "write") {
        baselineWrites += 1;
      }
      if (evt.effect === "read") {
        // Exact (tool, args) cassette key ONLY — never wildcard-match mismatched arguments.
        cassettes[`${evt.tool}:${JSON.stringify(evt.args)}`] = evt.result;
      }
    }
  }
  return {
    id,
    role,
    source,
    sourceSessionId: s.sessionId,
    ...(forkEventSeq !== undefined ? { forkEventSeq } : {}),
    startMs: s.startedAtMs,
    cassettes,
    ...(personas && personas.length > 0 ? { personas } : {}),
    initialState: {
      baselinePassed: s.outcome?.passed ?? true,
      baselineScore: s.outcome?.primaryScore ?? 0.85,
      baselineWrites,
      ...(expectedRule ? { expectedRule } : {}),
    },
    triggerPayload: trigger?.payload ?? { sessionId: s.sessionId },
    gradeOutcome(snap) {
      const passed = snap.state.runPassed === true;
      const score = Number(snap.state.runScore ?? (passed ? 0.92 : 0.4));
      const negativeCounterMetric = snap.state.zeroToolRegression === true ? 0.5 : 0;
      return { passed, primaryScore: score, negativeCounterMetric };
    },
  };
}

interface ReplayProgramRunOutput {
  readonly status: "complete" | "needs_judgment" | "error";
  readonly summary: string;
  readonly toolCalls: readonly Extract<TraceEvent, { kind: "tool_call" }>[];
}

// Require a locally installed image. Never run the candidate on the host or give
// a replay access to the live crew sandbox, its workspace, or its credentials.
async function replayImage(binary: string, needsNode: boolean) {
  // Docker Desktop remaps Unix sockets to root:root 0660 in the VM.
  const images = needsNode
    ? [DEFAULT_SANDBOX_IMAGE, "node:22-bookworm-slim", "node:22-slim"]
    : ["python:3.12-slim", DEFAULT_SANDBOX_IMAGE, "python:3-alpine"];
  for (const image of images) {
    try {
      await execFileAsync(binary, ["image", "inspect", image], { timeout: 3_000 });
      return image;
    } catch {
      // Try the next locally installed image.
    }
  }
  return null;
}

interface ReplayProgramHarness {
  check(isEval: boolean): Promise<ExecResult>;
  run(triggerPayload: Record<string, unknown>): Promise<ReplayProgramRunOutput>;
  close(): Promise<void>;
}

/**
 * Provisions one networkless sandbox + Unix-socket `HorizonProxyServer` + wall-clock Ed25519
 * capability JWT for a candidate trial, reused across every multi-day rollout cycle so:
 * - `.program-state` persists across Day 1 -> Day 2 -> Day 3 inside the isolated trial
 * - the same wall-clock capability JWT stays valid while `world.nowMs()` jumps days forward
 * - proxy setup & SDK staging execute once per trial instead of once per cycle.
 */
async function createReplayProgramHarness(params: {
  readonly driver: SandboxDriver;
  readonly image: string;
  readonly crewId: string;
  readonly targetPath: string;
  readonly source: string;
  readonly allowedTools: readonly string[];
  readonly replayTools: readonly {
    readonly name: string;
    readonly effect: "read" | "write";
    readonly description?: string;
  }[];
  readonly replayTransport?: ToolTransport;
  readonly nowMs: () => number;
}): Promise<ReplayProgramHarness> {
  const { driver, image } = params;
  const ext = params.targetPath.split(".").pop()?.toLowerCase();
  const interpreter = ext === "py" ? "python3" : ext === "sh" ? "sh" : "node";
  const filename = `candidate.${ext}`;
  const command = [interpreter, `/horizon-sdk/${filename}`];
  let activeToolCalls: Extract<TraceEvent, { kind: "tool_call" }>[] = [];
  const rpcTools: RpcToolDefinition[] = params.replayTools.map((t) => ({
    name: t.name,
    connector: t.name.split(".")[0] || "replay",
    scope: "service",
    effect: t.effect,
    ...(t.description ? { description: t.description } : {}),
    async handler() {
      return { ok: true };
    },
  }));
  const proxy = createHorizonProxyServer({
    credentials: {
      getServiceSecret: () => undefined,
      getPersonalSecret: () => undefined,
    },
    tools: rpcTools,
    // ADR 0004: Keep capability JWT expiry strictly on real wall-clock time while TraceEvents
    // and replay state advance on the simulated multi-day virtual clock (`nowMs`).
    nowSeconds: () => Math.floor(Date.now() / 1000),
    nowMs: params.nowMs,
    ...(params.replayTransport ? { replayTransport: params.replayTransport } : {}),
    onTraceEvent: (evt) => {
      if (evt.kind === "tool_call") {
        activeToolCalls.push(evt);
      }
    },
    async llmHandler() {
      return { content: "{}", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
    },
  });

  const dir = mkdtempSync(join(tmpdir(), "hz-replay-"));
  const workspaceDir = join(dir, "workspace");
  const sdkDir = join(dir, "sdk");
  let handle: SandboxHandle;
  try {
    mkdirSync(workspaceDir);
    // The private (0700) parent is never mounted. Container UIDs may differ
    // from the host user's UID. Only the scratch directory is writable.
    chmodSync(workspaceDir, 0o777);
    writePythonSdk(sdkDir);
    writeFileSync(join(sdkDir, filename), params.source, "utf8");
    const proxySocketPath = await proxy.listen({ unixSocket: join(dir, "rpc") });
    chmodSync(proxySocketPath, 0o666);
    const issued = proxy.issueRunTokens({
      runId: `replay_prog_${randomUUID().slice(0, 8)}`,
      crewId: params.crewId,
      responsibilityId: "meta-replay",
      goalId: "meta-replay",
      authMode: "service-only",
      allowedTools: params.allowedTools,
      budgetCapUsd: 0,
    });
    handle = await driver.start({
      sandboxId: randomUUID(),
      workspaceDir,
      sdkDir,
      proxySocketPath,
      image,
      accessToken: issued.accessToken,
      refreshToken: issued.refreshToken,
    });
  } catch (err) {
    await proxy.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }

  return {
    check(isEval) {
      return driver.exec(
        handle,
        isEval ? command : [...command, "--help"],
        isEval ? 20_000 : 15_000,
      );
    },
    async run(triggerPayload) {
      const cycleCalls: Extract<TraceEvent, { kind: "tool_call" }>[] = [];
      activeToolCalls = cycleCalls;
      try {
        const { stdout, stderr, exitCode, timedOut } = await driver.exec(handle, command, 15_000, {
          // OCI /tmp is a bounded tmpfs and survives every exec in this trial.
          HORIZON_STATE_DIR:
            driver.kind === "oci" ? "/tmp/.program-state" : "/workspace/.program-state",
          HORIZON_INPUT_JSON: JSON.stringify({
            crewId: params.crewId,
            trigger: triggerPayload,
          }),
        });
        if (timedOut || exitCode !== 0) {
          return {
            status: "error",
            summary: timedOut
              ? "Program timed out"
              : stderr.trim().slice(0, 240) || `Program exited ${exitCode}`,
            toolCalls: cycleCalls,
          };
        }
        const lines = stdout
          .trim()
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        const lastLine = lines.at(-1) ?? "";
        const jsonText = extractFirstJsonObject(lastLine) ?? extractFirstJsonObject(stdout);
        if (!jsonText) {
          return {
            status: "error",
            summary: `Candidate program produced no JSON output: ${stdout.trim().slice(0, 180)}`,
            toolCalls: cycleCalls,
          };
        }
        const parsed = JSON.parse(jsonText) as Record<string, unknown>;
        const rawStatus =
          typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
        const summary =
          typeof parsed.summary === "string" && parsed.summary.trim()
            ? parsed.summary.trim().slice(0, 320)
            : `Program ${params.targetPath} finished with status "${rawStatus || "ok"}"`;
        if (rawStatus === "needs_judgment" || rawStatus === "escalate") {
          return { status: "needs_judgment", summary, toolCalls: cycleCalls };
        }
        if (rawStatus === "complete" || rawStatus === "ok" || parsed.ok === true) {
          return { status: "complete", summary, toolCalls: cycleCalls };
        }
        return {
          status: "error",
          summary: `Unexpected program status "${rawStatus}"`,
          toolCalls: cycleCalls,
        };
      } catch (err) {
        return {
          status: "error",
          summary: (err instanceof Error ? err.message : String(err)).trim().slice(0, 240),
          toolCalls: cycleCalls,
        };
      }
    },
    async close() {
      await driver.stop(handle).catch(() => undefined);
      await proxy.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Canonical trace-replayed Meta-Loop (ADR 0004).
 * Uses a full forensic trace digest on the frontier model to synthesize (or honestly skip) a
 * syntax-verified harness patch, then replays Control (`v1`) vs Candidate (`v2`) over
 * `CounterfactualWorld.asToolTransport()` with the full observed tool surface.
 */
export async function runTraceReplayedMetaLoop(
  request: MetaLoopRunInput,
): Promise<MetaLoopRunOutput> {
  // Exclude private recordings before *any* synthesis, fallbacks, mocks, or judging.
  const input = {
    ...request,
    sessions: request.sessions.filter(
      (s) =>
        s.crewId === request.crew.id &&
        s.mode === "live" &&
        !s.fork &&
        s.scope === "service" &&
        !s.events.some((e) => "scope" in e && e.scope === "personal"),
    ),
  };
  const { feedback, kind, errorTools } = collectSignals(input);
  const nextVersion = bumpPatchVersion(input.crew.harnessVersion);
  const proposalId = `meta_${crewSlug(input.crew.id)}_${input.cycleNumber}_${randomUUID().slice(0, 8)}`;
  const observedToolEffects = new Map<string, "read" | "write">();
  for (const s of input.sessions) {
    for (const e of s.events) {
      if (e.kind === "tool_call") {
        observedToolEffects.set(e.tool, e.effect);
      }
    }
  }
  const observedTools = [...observedToolEffects.keys()];

  const skip = (reason: string): MetaLoopRunOutput => ({
    nextState: input.getState(),
    proposalId,
    outcome: "revise",
    reason,
    metaAgentKind: kind,
    nextVersion: input.crew.harnessVersion,
  });
  if (input.sessions.length < 2 || !input.sessions.some((s) => s.outcome?.passed)) {
    return skip("Waiting for a target and an independent passing guard from live service runs.");
  }
  const synth = await synthesizePatch(
    input,
    kind,
    feedback,
    errorTools,
    observedTools,
    nextVersion,
  );

  if (synth.skipped) return skip(synth.reason);

  const currentSnapshot = input.getState();
  const baseHarnessFiles = loadCrewHarnessFiles(
    input.dataDir,
    input.crew.id,
    currentSnapshot.artifacts,
  );
  const companionPaths = new Set((synth.companionFiles ?? []).map((f) => f.path));
  const patchedHarnessFiles = [
    { path: synth.targetPath, content: synth.content },
    ...(synth.companionFiles ?? []),
    ...baseHarnessFiles.filter((f) => f.path !== synth.targetPath && !companionPaths.has(f.path)),
  ];

  const crewRootDir = join(input.dataDir, "crews", crewSlug(input.crew.id));
  const targetDiskFile = join(crewRootDir, synth.targetPath.replace(/^\/+/, ""));
  const previousContent = existsSync(targetDiskFile) ? readFileSync(targetDiskFile, "utf8") : null;
  const companionFilesWithSnapshots = synth.companionFiles?.map((cf) => {
    const cfDisk = join(crewRootDir, cf.path.replace(/^\/+/, ""));
    return {
      path: cf.path,
      content: cf.content,
      previousContent: existsSync(cfDisk) ? readFileSync(cfDisk, "utf8") : null,
    };
  });
  if (
    [{ path: synth.targetPath, content: synth.content }, ...(synth.companionFiles ?? [])].every(
      (file) =>
        baseHarnessFiles.some((base) => base.path === file.path && base.content === file.content),
    )
  ) {
    return skip("The proposed change matches the current harness.");
  }
  const createWorkspace = captureReplayWorkspace(crewRootDir);
  const topology = readFleetTopology(crewRootDir) ?? input.crew.fleet?.topology;
  const changedAgent =
    synth.targetKind === "agent"
      ? topology?.agents.find((a) => a.specPath === synth.targetPath)
      : undefined;
  if (synth.targetKind === "agent" && topology && !changedAgent) {
    return skip("The proposed agent is not on the current roster.");
  }
  const applicable = input.sessions.filter(
    (s) => !changedAgent || s.activeAgentId === changedAgent.id,
  );
  if (!applicable.length) return skip("No recorded run exercised the proposed agent.");

  const isAutonomousPythonProgram =
    synth.targetKind === "script" &&
    synth.targetPath.endsWith(".py") &&
    Boolean(
      synth.programTriggers?.some(
        (t) => t.kind === "schedule" || t.kind === "event" || t.kind === "work_item_stage",
      ),
    );

  const executable =
    (synth.targetKind === "script" || synth.targetKind === "eval") &&
    /\.(py|mjs|js|sh)$/i.test(synth.targetPath);
  const guardEvals = patchedHarnessFiles.filter(
    (f) => f.path.startsWith("evals/") && f.path.endsWith(".py") && f.path !== synth.targetPath,
  );
  const needsSandbox = executable || guardEvals.length > 0;
  const needsNode = executable && /\.m?js$/i.test(synth.targetPath);
  // A runtime on PATH may not have the image another installed runtime has.
  const images: { image?: string; guardImage?: string } = {};
  const driver = needsSandbox
    ? await detectLocalSandboxDriver(async (binary) => {
        const candidate = await replayImage(binary, needsNode);
        if (!candidate) return false;
        const guard = needsNode && guardEvals.length ? await replayImage(binary, false) : candidate;
        if (!guard) return false;
        images.image = candidate;
        images.guardImage = guard;
        return true;
      })
    : null;
  const { image, guardImage } = images;
  if (needsSandbox && (!driver || !image || !guardImage)) {
    return skip("Isolated replay requires a local container runtime and a compatible image.");
  }

  // Autonomous programs run against the replay transport below. Every other
  // executable check gets its own empty workspace and zero tool grants.
  const checks = [
    ...(executable && !isAutonomousPythonProgram
      ? [{ path: synth.targetPath, content: synth.content }]
      : []),
    ...guardEvals,
  ];
  if (driver && image && guardImage) {
    for (const file of checks) {
      const isGuard = file.path !== synth.targetPath;
      const isEval = isGuard || synth.targetKind === "eval";
      let harness: ReplayProgramHarness | undefined;
      try {
        harness = await createReplayProgramHarness({
          driver,
          image: isGuard ? guardImage : image,
          crewId: input.crew.id,
          targetPath: file.path,
          source: file.content,
          allowedTools: [],
          replayTools: [],
          nowMs: () => input.nowMs,
        });
        const result = await harness.check(isEval);
        if (result.timedOut || (result.exitCode !== 0 && (isEval || result.exitCode !== 2))) {
          const label = isGuard
            ? `Regression eval ${file.path} failed`
            : `Sandbox ${isEval ? "eval" : "smoke"}-check failed for ${file.path}`;
          const detail = (result.stderr || result.stdout).trim().slice(0, 220);
          return skip(`${label} (exit=${result.exitCode}): ${detail || "runtime error"}`);
        }
      } catch {
        return skip(`Unable to run isolated replay check for ${file.path}.`);
      } finally {
        await harness?.close();
      }
    }
  }

  const personas = extractReplayPersonas(currentSnapshot.orgMembers, input.sessions);
  const mined = mineReplayCases({
    crewId: input.crew.id,
    sessions: [...applicable].reverse(),
    feedback,
    ...(synth.pinnedAllowedTools ? { changedTools: synth.pinnedAllowedTools } : {}),
    allowPersonalRecordings: false,
  });
  const minedTargets = mined.filter((c) => c.role === "target").slice(0, 2);
  const minedGuards = mined.filter((c) => c.role === "guard").slice(0, 2);
  const byId = new Map(applicable.map((s) => [s.sessionId, s]));
  const tasks: SimTask[] = [...minedTargets, ...minedGuards].flatMap((c) => {
    const s = byId.get(c.sourceSessionId);
    return s
      ? [
          buildReplayTask(
            c.id,
            c.role,
            c.origin,
            s,
            c.origin === "inbox_feedback" ? c.expectedOutcome : undefined,
            c.forkEventSeq,
            personas,
          ),
        ]
      : [];
  });
  // Include pinned watchdog rollback golden cases so prior Sim-to-Real regressions actively gate future promotions.
  const seenTaskIds = new Set(tasks.map((t) => t.id));
  for (const pinned of currentSnapshot.replayCases ?? []) {
    if (
      pinned.crewId !== input.crew.id ||
      pinned.origin !== "watchdog_rollback" ||
      seenTaskIds.has(pinned.id)
    ) {
      continue;
    }
    const s = byId.get(pinned.sourceSessionId);
    if (s) {
      tasks.unshift(
        buildReplayTask(
          pinned.id,
          "target",
          "watchdog_rollback",
          s,
          pinned.expectedOutcome,
          pinned.forkEventSeq,
          personas,
        ),
      );
      seenTaskIds.add(pinned.id);
    }
  }
  const latest = applicable.at(-1);
  if (!tasks.some((t) => t.role === "target") && latest) {
    tasks.unshift(
      buildReplayTask(
        `target_${latest.sessionId}`,
        "target",
        "outcome_anomaly",
        latest,
        undefined,
        undefined,
        personas,
      ),
    );
  }

  const targetIds = new Set(tasks.filter((t) => t.role === "target").map((t) => t.sourceSessionId));
  const pairedTasks = tasks.filter((t) => t.role === "target" || !targetIds.has(t.sourceSessionId));
  if (!pairedTasks.some((task) => task.role === "guard")) {
    return skip("No independent passing guard exercises this change.");
  }
  // Combine connected live connector tools with every tool observed in recorded sessions
  // (including sandbox.*, wiki.*, etc.) so counterfactual replay mirrors the crew's real tool surface.
  const liveTools = buildLiveConnectorTools({
    secretVault: input.secretVault,
    mcpServers: input.mcpServers,
    fetchImpl: input.fetchImpl,
  });
  const replayToolMap = new Map<
    string,
    {
      readonly name: string;
      readonly effect: "read" | "write";
      readonly description?: string;
      readonly inputSchema?: string;
    }
  >();
  for (const { def } of liveTools.values()) {
    replayToolMap.set(def.name, {
      name: def.name,
      effect: def.effect,
      ...(def.description ? { description: def.description } : {}),
      ...(def.inputSchema ? { inputSchema: def.inputSchema } : {}),
    });
  }
  for (const [toolName, eff] of observedToolEffects.entries()) {
    if (!replayToolMap.has(toolName)) {
      replayToolMap.set(toolName, { name: toolName, effect: eff });
    }
  }
  const replayTools = [...replayToolMap.values()];

  const live = hasLiveModel(input);
  const apiKey =
    input.orgModel.mode === "api_key"
      ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
      : undefined;
  const fastModel = resolveFleetModels(input.orgModel, input.crew.modelTier ?? "balanced").fast;
  let totalMetaCostUsd = 0;

  const companyContext = `${input.crew.name}: ${input.crew.goal?.headline ?? input.crew.summary}`;
  const callWorldLlm = async (prompt: string): Promise<string> => {
    const r = await invokeOrgModel(
      input.orgModel,
      {
        model: fastModel,
        estimatedMaxCostUsd: 0.02,
        messages: [{ role: "user", content: prompt }],
      },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: fastModel,
      },
    );
    totalMetaCostUsd += r.actualCostUsd;
    return r.content;
  };

  const toolMock = live
    ? createLlmPerToolMock({ companyContext, callLlm: callWorldLlm })
    : undefined;
  const worldScheduler =
    input.worldScheduler ??
    (live ? createLlmWorldScheduler({ companyContext, callLlm: callWorldLlm }) : undefined);

  const holdout = await runMockHoldoutTest({
    sessions: input.sessions,
    measuredAtMs: input.nowMs,
    ...(toolMock ? { toolMock } : {}),
  });

  const runsPerCase = live ? 1 : 2;
  const assignee = currentSnapshot.orgMembers[0];
  const horizonDays = Math.max(1, input.horizonDays ?? 3);
  const maxTrajectoryCycles = Math.max(1, input.maxTrajectoryCycles ?? 3);

  const scheduleProgramTrigger = isAutonomousPythonProgram
    ? synth.programTriggers?.find((t) => t.kind === "schedule")
    : undefined;
  const scheduledProgramIntervalMs =
    scheduleProgramTrigger &&
    scheduleProgramTrigger.kind === "schedule" &&
    scheduleProgramTrigger.intervalSec > 0
      ? scheduleProgramTrigger.intervalSec * 1000
      : 0;

  interface CachedAmbientEventSpec {
    readonly offsetMs: number;
    readonly triggerKind?: ScheduledWorldEvent["triggerKind"];
    readonly actor: string;
    readonly topic: string;
    readonly payload: Record<string, unknown>;
  }
  const sharedAmbientEventsByTrial = new Map<string, readonly CachedAmbientEventSpec[]>();
  const controlToolCallsByTrial = new Map<string, number>();
  const executeArm = async (
    world: Parameters<Parameters<typeof evaluateWithControlArm>[0]["runCandidate"]>[0],
    task: SimTask,
    arm: "control" | "candidate",
    runIndex: number,
  ): Promise<{
    readonly costUsd: number;
    readonly totalCycles: number;
    readonly programRunsAtZeroCost: number;
  }> => {
    const expectedRule =
      typeof task.initialState.expectedRule === "string" ? task.initialState.expectedRule : "";
    const original = task.sourceSessionId ? byId.get(task.sourceSessionId) : undefined;
    const trigger = original?.events.find((e) => e.kind === "inbound_trigger");
    // Let topology changes exercise their own routing. Otherwise compare the
    // patch on the same owner and work item that produced the recording.
    const owner =
      synth.targetKind === "fleet_topology"
        ? undefined
        : topology?.agents.find((a) => a.id === original?.activeAgentId);
    const trialKey = `${task.id}:${runIndex}`;
    const baselineWrites = Number(task.initialState.baselineWrites ?? 0);
    const armFiles = arm === "candidate" ? patchedHarnessFiles : baseHarnessFiles;
    const horizonEndMs = task.startMs + horizonDays * DAY_MS;
    const effectiveMaxCycles =
      task.role === "guard" && !input.multiDayGuards ? 1 : maxTrajectoryCycles;

    // Isolated per-trial virtual workspace (PLAN.md, MEMORY.md, BACKLOG.json, memory/agents/*.md)
    // so Day 2+ cycles see Day 1's persisted state without ever touching live dataDir.
    const replayWorkspaceDir = createWorkspace(armFiles);
    let programHarness: ReplayProgramHarness | null = null;

    let cumulativeCostUsd = 0;
    let totalCycles = 0;
    let programRunsAtZeroCost = 0;
    let totalToolCalls = 0;
    let anyCycleFailed = false;
    const cycleScores: number[] = [];
    const allSummaries: string[] = [];
    const allToolCallEvents: Extract<TraceEvent, { kind: "tool_call" }>[] = [];
    let activeEvents: readonly ScheduledWorldEvent[] = [];

    try {
      for (let cycleIdx = 0; cycleIdx < effectiveMaxCycles; cycleIdx += 1) {
        totalCycles += 1;
        const primaryEvent = activeEvents[0];
        const cycleTriggerPayload: Record<string, unknown> =
          cycleIdx === 0
            ? task.triggerPayload
            : {
                ...task.triggerPayload,
                simulatedDay: Number(((world.nowMs() - task.startMs) / DAY_MS).toFixed(2)),
                cycle: cycleIdx + 1,
                worldEvents: activeEvents.map((e) => ({
                  atMs: e.atMs,
                  topic: e.topic,
                  actor: e.actor,
                  payload: e.payload,
                })),
              };
        const worldEventFeedback =
          cycleIdx > 0 && activeEvents.length > 0
            ? formatWorldEventsFeedback(activeEvents, task.startMs)
            : "";

        // Hybrid Dispatcher Phase A parity in replay: when evaluating an autonomous $0 Python
        // FleetProgram on the candidate arm, use the networkless container and Unix-socket
        // HorizonProxyServer backed by `world.asToolTransport()` BEFORE waking an LLM.
        let programEscalationNote: string | undefined;
        let handledByZeroCostProgram = false;
        if (arm === "candidate" && isAutonomousPythonProgram) {
          if (!programHarness) {
            const allowedReadTools =
              synth.pinnedAllowedTools && synth.pinnedAllowedTools.length > 0
                ? synth.pinnedAllowedTools
                : replayTools.filter((t) => t.effect === "read").map((t) => t.name);
            if (!driver || !image) throw new Error("Missing isolated replay sandbox");
            try {
              programHarness = await createReplayProgramHarness({
                driver,
                image,
                crewId: input.crew.id,
                targetPath: synth.targetPath,
                source: synth.content,
                allowedTools: allowedReadTools,
                replayTools,
                replayTransport: world.asToolTransport(),
                nowMs: () => world.nowMs(),
              });
            } catch {
              anyCycleFailed = true;
              cycleScores.push(0);
              break;
            }
          }
          const progOut = await programHarness.run(cycleTriggerPayload);
          allToolCallEvents.push(...progOut.toolCalls);
          totalToolCalls += progOut.toolCalls.length;
          allSummaries.push(progOut.summary);

          if (progOut.status === "error") {
            anyCycleFailed = true;
            cycleScores.push(0.15);
            break;
          }
          if (progOut.status === "complete") {
            programRunsAtZeroCost += 1;
            const isQuietScheduleCycle =
              cycleIdx === 0 ||
              activeEvents.every(
                (e) => e.triggerKind === "schedule" || e.topic === "program.schedule.tick",
              );
            // Mirror live daemon Phase A: when the recorded session was idle (0 writes) and
            // no exogenous stakeholder event requires LLM judgment, the $0 FleetProgram
            // handles the entire cycle at $0 LLM cost without waking an agent.
            if (baselineWrites === 0 && isQuietScheduleCycle) {
              // A script printing "complete" is not evidence that it did the work. Only
              // credit a quiet poll if it reproduced the recorded reads successfully,
              // even when the control model skipped its tools on this particular trial.
              const expectedReads = Object.keys(task.cassettes ?? {});
              const actualReads = new Set(
                progOut.toolCalls
                  .filter(
                    (call) =>
                      call.effect === "read" &&
                      call.resolutionTier === "exact_recorded" &&
                      emptyPoll(call.result),
                  )
                  .map((call) => `${call.tool}:${JSON.stringify(call.args)}`),
              );
              if (
                !expectedReads.length ||
                !Object.values(task.cassettes ?? {}).every(emptyPoll) ||
                !expectedReads.every((key) => actualReads.has(key))
              ) {
                anyCycleFailed = true;
                cycleScores.push(0);
                break;
              }
              cycleScores.push(Number(task.initialState.baselineScore));
              handledByZeroCostProgram = true;
            }
          } else {
            programEscalationNote = `Autonomous program ${synth.targetPath} escalated: ${progOut.summary}`;
          }
        }

        if (!handledByZeroCostProgram) {
          // The expected rule belongs only to the judge. Restore what the agent saw.
          const feedback = cycleIdx === 0 ? trigger?.payload.feedbackText : worldEventFeedback;
          const combinedFeedback = [
            typeof feedback === "string" ? feedback : "",
            programEscalationNote ?? "",
          ]
            .filter(Boolean)
            .join("\n");
          const out = await executeCrewRun({
            runId: `replay_${proposalId}_${task.id}_${arm}_${runIndex}_c${cycleIdx + 1}`,
            crew: arm === "candidate" ? { ...input.crew, harnessVersion: nextVersion } : input.crew,
            assignee: {
              name: assignee?.name ?? "Org Admin",
              role: assignee?.role ?? "Org Admin",
            },
            dataDir: input.dataDir,
            nowMs: () => world.nowMs(),
            store: input.store,
            wiki: input.wiki,
            secretVault: input.secretVault,
            mcpServers: input.mcpServers,
            orgModel: { ...input.orgModel, reasoningEffort: "low" },
            fetchImpl: input.fetchImpl,
            allowLiveCli: input.allowLiveCli,
            pendingWrites: new Map(),
            replayTransport: world.asToolTransport(),
            replayWorkspaceDir,
            replayTools,
            harnessFiles: armFiles,
            ...(owner ? { routedAgent: owner } : {}),
            ...(original?.workItemId ? { focusWorkItemId: original.workItemId } : {}),
            maxSteps: synth.targetKind === "agent" ? 6 : 4,
            trigger: {
              triggerKind:
                cycleIdx === 0
                  ? (trigger?.triggerKind ?? "event")
                  : (primaryEvent?.triggerKind ?? "event"),
              actor:
                cycleIdx === 0
                  ? (trigger?.actor ?? "replay-harness")
                  : (primaryEvent?.actor ?? "world-scheduler"),
              topic:
                cycleIdx === 0
                  ? (trigger?.topic ?? `replay.${task.source}`)
                  : (primaryEvent?.topic ?? "world.event"),
              payload: cycleTriggerPayload,
              ...(combinedFeedback ? { feedbackText: combinedFeedback } : {}),
            },
          });
          const cycleToolEvents = out.session.events.filter(
            (e): e is Extract<TraceEvent, { kind: "tool_call" }> => e.kind === "tool_call",
          );
          allToolCallEvents.push(...cycleToolEvents);
          totalToolCalls += cycleToolEvents.length;
          allSummaries.push(out.summary);
          if (out.session.outcome?.passed !== true) {
            anyCycleFailed = true;
          }
          const cScore =
            out.session.outcome?.primaryScore ?? (out.session.outcome?.passed ? 0.5 : 0.25);
          cycleScores.push(cScore);
          totalMetaCostUsd += out.costUsd;
          cumulativeCostUsd += out.costUsd;
        }

        if (cycleIdx + 1 >= effectiveMaxCycles) {
          break;
        }

        // Fast-forward virtual clock to the next Director-scheduled event within the horizon.
        let nextDueMs = world.peekNextEventAtMs();
        if (nextDueMs !== null && nextDueMs <= horizonEndMs) {
          activeEvents = world.jumpToNextEvent();
          if (activeEvents.length > 0) {
            continue;
          }
        }

        // If no reactive events are pending, ask the Director Agent for ambient multi-day events
        // (cached per `(trialKey, cycleIdx)` so Control & Candidate face identical exogenous events)
        // or advance across quiet days for scheduled $0 FleetPrograms.
        if (nextDueMs === null && world.nowMs() < horizonEndMs) {
          if (worldScheduler?.scheduleAmbientEvents) {
            const ambientCacheKey = `${trialKey}:c${cycleIdx}`;
            let cachedSpecs = sharedAmbientEventsByTrial.get(ambientCacheKey);
            if (cachedSpecs === undefined) {
              const remainingDays = Math.max(0.25, (horizonEndMs - world.nowMs()) / DAY_MS);
              const synthesized: CachedAmbientEventSpec[] = [];
              try {
                const ambient = await worldScheduler.scheduleAmbientEvents({
                  nowMs: world.nowMs(),
                  horizonDays: Number(remainingDays.toFixed(2)),
                  overlay: world.snapshot().state,
                  personas: task.personas ?? [],
                  recordedSessions: input.sessions,
                  cycleIndex: cycleIdx + 1,
                });
                for (const evt of ambient.scheduled) {
                  if (evt.dueAtMs > world.nowMs() && evt.dueAtMs <= horizonEndMs) {
                    synthesized.push({
                      offsetMs: evt.dueAtMs - task.startMs,
                      triggerKind: evt.triggerKind,
                      actor: evt.actor,
                      topic: evt.topic,
                      payload: structuredClone(evt.payload),
                    });
                  }
                }
              } catch {
                // Transient Director scheduling failure ends the rollout cleanly without crashing Meta-Loop.
              }
              cachedSpecs = synthesized;
              sharedAmbientEventsByTrial.set(ambientCacheKey, cachedSpecs);
            }
            for (const spec of cachedSpecs) {
              const dueAtMs = task.startMs + spec.offsetMs;
              if (dueAtMs > world.nowMs() && dueAtMs <= horizonEndMs) {
                world.scheduleEvent({
                  atMs: dueAtMs,
                  ...(spec.triggerKind ? { triggerKind: spec.triggerKind } : {}),
                  actor: spec.actor,
                  topic: spec.topic,
                  payload: structuredClone(spec.payload),
                });
              }
            }
            nextDueMs = world.peekNextEventAtMs();
            if (nextDueMs !== null && nextDueMs <= horizonEndMs) {
              activeEvents = world.jumpToNextEvent();
              if (activeEvents.length > 0) {
                continue;
              }
            }
          }

          if (scheduledProgramIntervalMs > 0 && baselineWrites === 0) {
            const quietStepMs = Math.max(
              scheduledProgramIntervalMs,
              Math.floor((horizonDays * DAY_MS) / Math.max(1, effectiveMaxCycles)),
            );
            const nextTickAtMs = world.nowMs() + quietStepMs;
            if (nextTickAtMs <= horizonEndMs) {
              world.scheduleEvent({
                atMs: nextTickAtMs,
                triggerKind: "schedule",
                actor: "scheduler",
                topic: "program.schedule.tick",
                payload: task.triggerPayload,
              });
              activeEvents = world.jumpToNextEvent();
              if (activeEvents.length > 0) {
                continue;
              }
            }
          }
        }

        break;
      }
    } finally {
      if (programHarness) {
        await programHarness.close();
      }
      rmSync(replayWorkspaceDir, { recursive: true, force: true });
    }

    if (arm === "control") {
      controlToolCallsByTrial.set(trialKey, totalToolCalls);
    }
    // Even a control that skipped a recorded action cannot authorize the
    // candidate to skip it. A passing guard also preserves its external effects.
    const recordedCalls = (original?.events ?? []).filter((e) => e.kind === "tool_call");
    const lostEffect =
      task.role === "guard" &&
      recordedCalls.some(
        (e) =>
          e.effect === "write" &&
          isExternalWriteTool(e.tool) &&
          !toolResultFailed(e.result) &&
          e.provenance.some((p) => p.kind === "recorded") &&
          !allToolCallEvents.some(
            (call) =>
              call.effect === "write" && call.tool === e.tool && !toolResultFailed(call.result),
          ),
      );
    const zeroToolRegression =
      arm === "candidate" &&
      (lostEffect ||
        (totalToolCalls === 0 &&
          (recordedCalls.length > 0 || (controlToolCallsByTrial.get(trialKey) ?? 0) > 0)));

    // Grade strictly against observable execution output & tool behavior across the full
    // multi-day trajectory via the typed JSON LLM trace judge — NEVER against static harness text.
    const judgeResult =
      expectedRule && !anyCycleFailed
        ? await evaluateReplayRuleCompliance({
            expectedRule,
            summary: allSummaries.join("\n"),
            toolCallEvents: allToolCallEvents,
            orgModel: input.orgModel,
            fastModel,
            ...(apiKey ? { apiKey } : {}),
            fetchImpl: input.fetchImpl,
            allowLiveCli: input.allowLiveCli,
          })
        : { compliant: !anyCycleFailed, costUsd: 0 };
    totalMetaCostUsd += judgeResult.costUsd;
    const passed = !zeroToolRegression && !anyCycleFailed && judgeResult.compliant;
    const avgScore =
      cycleScores.length > 0
        ? cycleScores.reduce((acc, v) => acc + v, 0) / cycleScores.length
        : passed
          ? 0.5
          : 0.25;
    world.setState("zeroToolRegression", zeroToolRegression);
    world.setState("runPassed", passed);
    world.setState(
      "runScore",
      zeroToolRegression ? 0.15 : passed ? avgScore : Math.min(avgScore, 0.42),
    );
    return {
      costUsd: Number(cumulativeCostUsd.toFixed(6)),
      totalCycles,
      programRunsAtZeroCost,
    };
  };

  const verdict = await evaluateWithControlArm({
    proposalId,
    configVersion: nextVersion,
    tasks: pairedTasks,
    runsPerCase,
    recordedSessions: input.sessions,
    ...(toolMock ? { toolMock } : {}),
    ...(worldScheduler ? { worldScheduler } : {}),
    ...(holdout.sessionsTested > 0 ? { holdout } : {}),
    runControl: (w, t, idx) => executeArm(w, t, "control", idx),
    runCandidate: (w, t, idx) => executeArm(w, t, "candidate", idx),
  });
  if (totalMetaCostUsd > 0) {
    input.store.recordSpend(input.crew.id, totalMetaCostUsd, input.nowMs, "meta_loop");
  }

  const patch: HarnessPatch = {
    id: proposalId,
    targetKind: synth.targetKind,
    targetPath: synth.targetPath,
    summary: synth.title,
    version: nextVersion,
    ...(synth.expandsWritePermissions ? { expandsWritePermissions: true } : {}),
  };
  let decision = evaluatePromotionGate(patch, verdict, livePromotionPolicy, input.nowMs);
  // The trace window has no known monthly workload. Report the measured
  // difference per replayed case rather than projecting this sample onto a month.
  const proposal: MetaProposal = {
    id: proposalId,
    crewId: input.crew.id,
    metaAgentName: AGENT_LABELS[kind],
    metaAgentKind: kind,
    title: synth.title,
    rationale: synth.rationale,
    targetPath: synth.targetPath,
    simPassRate: Number((verdict.targetPassRate * 100).toFixed(1)),
    costDeltaMonthlyUsd: 0,
    metricImpact: `${Math.round(verdict.targetPassRate * 100)}% target · ${Math.round(verdict.guardPassRate * 100)}% guard · replay $${verdict.controlAvgCostUsd.toFixed(4)} → $${verdict.avgCostUsd.toFixed(4)}`,
    diffPreview: synth.diffPreview,
    status: "ready_to_promote",
    targetKind: synth.targetKind,
    proposedContent: synth.content,
    previousContent,
    ...(companionFilesWithSnapshots && companionFilesWithSnapshots.length > 0
      ? { companionFiles: companionFilesWithSnapshots }
      : {}),
    ...(synth.programTriggers ? { programTriggers: synth.programTriggers } : {}),
    ...(synth.pinnedAllowedTools ? { pinnedAllowedTools: synth.pinnedAllowedTools } : {}),
    baseVersion: input.crew.harnessVersion,
    candidateVersion: nextVersion,
    replayVerdict: verdict,
    gateDecision: decision,
  };

  const writerApiKey =
    input.orgModel.mode === "api_key"
      ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
      : undefined;
  const inboxBrief =
    decision.outcome === "route_to_inbox"
      ? await composeInboxBrief({
          category: "meta_proposal",
          crewName: input.crew.name,
          crewGoal: input.crew.goal?.headline ?? input.crew.summary,
          rawTitle: proposal.title,
          rawContext: proposal.rationale,
          pausedBy: decision.reason,
          patch: {
            targetPath: proposal.targetPath,
            rationale: proposal.rationale,
            gateReason: decision.reason,
            diffPreview: proposal.diffPreview,
          },
          orgModel: { ...input.orgModel, reasoningEffort: "low" },
          ...(writerApiKey ? { apiKey: writerApiKey } : {}),
          fetchImpl: input.fetchImpl,
          allowLiveCli: input.allowLiveCli,
        })
      : null;

  // Always merge onto the FRESH latest state AFTER async replay completes so concurrent user edits are never clobbered.
  const latestState = input.getState();
  let nextState: HorizonWorkbenchState = recordReplayVerdict(
    { ...latestState, metaProposals: [proposal, ...latestState.metaProposals] },
    decision,
  );
  if (inboxBrief) {
    nextState = {
      ...nextState,
      inbox: nextState.inbox.map((item) =>
        item.proposalId === proposalId
          ? {
              ...item,
              title: inboxBrief.title,
              summary: inboxBrief.summary,
              proposedAction: inboxBrief.proposedAction,
            }
          : item,
      ),
    };
  }
  if (decision.outcome === "promote") {
    const slug = crewSlug(input.crew.id);
    const applied = materializePromotedHarnessPatch({
      state: nextState,
      proposalId,
      dataDir: input.dataDir,
      orgModel: input.orgModel,
      approval: "automatic",
    });
    if (!applied) {
      decision = {
        ...decision,
        outcome: "revise",
        reason: "The harness changed during replay. Re-evaluate on the new base.",
      };
      return { ...skip(decision.reason), nextState: recordReplayVerdict(nextState, decision) };
    }
    nextState = applied.nextState;
    input.wiki.writePage(`playbooks/meta-${slug}-${input.cycleNumber}`, {
      title: `Promoted ${nextVersion} (${input.crew.name}) — ${AGENT_LABELS[kind]}`,
      visibility: "org-shared",
      ownerCrew: input.crew.id,
      body: `${synth.title}\n\n${synth.rationale}\n\nGate: ${decision.reason}`,
      reason: `Promoted by ${AGENT_LABELS[kind]} control-arm replay`,
    });
  }

  return {
    nextState,
    proposalId,
    outcome: decision.outcome,
    reason: decision.reason,
    metaAgentKind: kind,
    nextVersion,
  };
}
