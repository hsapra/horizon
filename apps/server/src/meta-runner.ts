import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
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
  memberTeams,
  promoteMetaPatch,
  recordReplayVerdict,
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
import { writePythonSdk } from "@horizon/sandbox";
import type { OrgWiki } from "@horizon/wiki";

const execFileAsync = promisify(execFile);
import { readBacklog, writeBacklog } from "./crew-backlog.js";
import { buildLiveConnectorTools, executeCrewRun } from "./crew-runner.js";
import {
  bumpPatchVersion,
  computeCrewPolicyPin,
  crewSlug,
  loadCrewHarnessFiles,
  materializePromotedHarnessPatch,
  sha256Hex,
  verifyProposalActivationPreconditions,
} from "./daemon-helpers.js";
import { readFleetTopology } from "./fleet-topology-store.js";
import { composeInboxBrief } from "./inbox-writer.js";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";
import { collectSignals, verifyScriptSyntax } from "./meta-forensics.js";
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

interface FrozenWorkspaceSnapshot {
  readonly topologyJson: string | null;
  readonly backlog: ReturnType<typeof readBacklog>;
  readonly planText: string;
  readonly memoryText: string;
  readonly agentMemories: Readonly<Record<string, string>>;
}

function captureFrozenWorkspaceSnapshot(liveCrewDir: string): FrozenWorkspaceSnapshot {
  const liveTopo = readFleetTopology(liveCrewDir);
  const topologyJson = liveTopo ? JSON.stringify(liveTopo, null, 2) : null;
  const backlog = readBacklog(liveCrewDir).slice(0, 40);
  const planText = readCrewPlan(liveCrewDir, 8_000);
  const memoryText = readCrewMemory(liveCrewDir, 8_000);
  const agentMemories: Record<string, string> = {};
  const liveAgentMemDir = join(liveCrewDir, "memory", "agents");
  if (existsSync(liveAgentMemDir)) {
    try {
      for (const entry of readdirSync(liveAgentMemDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".md")) {
          continue;
        }
        const raw = readFileSync(join(liveAgentMemDir, entry.name), "utf8");
        if (raw.trim()) {
          agentMemories[entry.name] = raw.slice(0, 8_000);
        }
      }
    } catch {
      // Ignore unreadable agent memory directory in replay snapshot.
    }
  }
  return { topologyJson, backlog, planText, memoryText, agentMemories };
}

/**
 * Seeds a clean, isolated per-trial virtual workspace (`mkdtempSync`) from an immutable
 * `FrozenWorkspaceSnapshot` captured ONCE before paired replay starts so Control and
 * Candidate arms always begin from byte-identical disk state.
 */
function createIsolatedReplayWorkspace(params: {
  readonly frozen: FrozenWorkspaceSnapshot;
  readonly armFiles: readonly { readonly path: string; readonly content: string }[];
}): string {
  const wsDir = mkdtempSync(join(tmpdir(), "horizon-replay-ws-"));
  const armTopologyFile = params.armFiles.find((f) => f.path === "fleet.json");
  if (armTopologyFile) {
    writeFileSync(join(wsDir, "fleet.json"), armTopologyFile.content, "utf8");
  } else if (params.frozen.topologyJson) {
    writeFileSync(join(wsDir, "fleet.json"), params.frozen.topologyJson, "utf8");
  }
  if (params.frozen.backlog.length > 0) {
    writeBacklog(wsDir, structuredClone(params.frozen.backlog));
  }
  if (params.frozen.planText.trim()) {
    writeFileSync(join(wsDir, "PLAN.md"), params.frozen.planText, "utf8");
  }
  if (params.frozen.memoryText.trim()) {
    writeFileSync(join(wsDir, "MEMORY.md"), params.frozen.memoryText, "utf8");
  }
  const agentEntries = Object.entries(params.frozen.agentMemories);
  if (agentEntries.length > 0) {
    const wsAgentMemDir = join(wsDir, "memory", "agents");
    mkdirSync(wsAgentMemDir, { recursive: true });
    for (const [name, content] of agentEntries) {
      writeFileSync(join(wsAgentMemDir, name), content, "utf8");
    }
  }
  return wsDir;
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
  let baselineToolCalls = 0;
  let baselineWrites = 0;
  for (const evt of s.events) {
    if (evt.kind === "tool_call") {
      baselineToolCalls += 1;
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
      baselineToolCalls,
      baselineWrites,
      ...(expectedRule ? { expectedRule } : {}),
    },
    triggerPayload: { sessionId: s.sessionId, ...(expectedRule ? { expectedRule } : {}) },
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

interface ReplayProgramHarness {
  run(triggerPayload: Record<string, unknown>): Promise<ReplayProgramRunOutput>;
  close(): Promise<void>;
}

/**
 * Provisions ONE scrubbed temp workspace + loopback `HorizonProxyServer` + wall-clock Ed25519
 * capability JWT for a candidate trial, reused across every multi-day rollout cycle so:
 * - `.program-state` persists across Day 1 -> Day 2 -> Day 3 inside the isolated trial
 * - the same wall-clock capability JWT stays valid while `world.nowMs()` jumps days forward
 * - proxy setup & SDK staging execute once per trial instead of once per cycle.
 */
async function createReplayProgramHarness(params: {
  readonly crewId: string;
  readonly targetPath: string;
  readonly source: string;
  readonly allowedTools: readonly string[];
  readonly replayTools: readonly {
    readonly name: string;
    readonly effect: "read" | "write";
    readonly description?: string;
  }[];
  readonly replayTransport: ToolTransport;
  readonly nowMs: () => number;
}): Promise<ReplayProgramHarness> {
  const workDir = mkdtempSync(join(tmpdir(), "horizon-replay-prog-"));
  const sdkDir = join(workDir, ".horizon-sdk");
  const scriptFile = join(workDir, params.targetPath.replace(/^\/+/, ""));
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
    replayTransport: params.replayTransport,
    onTraceEvent: (evt) => {
      if (evt.kind === "tool_call") {
        activeToolCalls.push(evt);
      }
    },
    async llmHandler() {
      return { content: "{}", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
    },
  });

  let proxyUrl = "";
  let issued: ReturnType<typeof proxy.issueRunTokens>;
  try {
    mkdirSync(sdkDir, { recursive: true });
    writePythonSdk(sdkDir);
    mkdirSync(dirname(scriptFile), { recursive: true });
    writeFileSync(scriptFile, params.source, "utf8");
    proxyUrl = await proxy.listen({ port: 0, host: "127.0.0.1" });
    issued = proxy.issueRunTokens({
      runId: `replay_prog_${randomUUID().slice(0, 8)}`,
      crewId: params.crewId,
      responsibilityId: "meta-replay",
      goalId: "meta-replay",
      authMode: "service-only",
      allowedTools: params.allowedTools,
      budgetCapUsd: 0,
    });
  } catch (err) {
    await proxy.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
    throw err;
  }

  return {
    async run(triggerPayload) {
      const cycleCalls: Extract<TraceEvent, { kind: "tool_call" }>[] = [];
      activeToolCalls = cycleCalls;
      try {
        const scrubbedEnv: Record<string, string> = {
          PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/local/bin",
          HOME: workDir,
          TMPDIR: workDir,
          PYTHONPATH: sdkDir,
          HORIZON_PROXY_URL: proxyUrl,
          HORIZON_ACCESS_TOKEN: issued.accessToken,
          HORIZON_REFRESH_TOKEN: issued.refreshToken,
          HORIZON_STATE_DIR: join(workDir, ".program-state"),
          HORIZON_INPUT_JSON: JSON.stringify({
            crewId: params.crewId,
            trigger: triggerPayload,
          }),
        };
        const { stdout } = await execFileAsync("python3", [scriptFile], {
          cwd: workDir,
          env: scrubbedEnv,
          timeout: 15_000,
          maxBuffer: 256 * 1024,
        });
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
        const e = err as { stderr?: string; message?: string };
        return {
          status: "error",
          summary: (e.stderr || e.message || String(err)).trim().slice(0, 240),
          toolCalls: cycleCalls,
        };
      }
    },
    async close() {
      await proxy.close().catch(() => undefined);
      rmSync(workDir, { recursive: true, force: true });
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
  input: MetaLoopRunInput,
): Promise<MetaLoopRunOutput> {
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

  const synth = await synthesizePatch(
    input,
    kind,
    feedback,
    errorTools,
    observedTools,
    nextVersion,
  );

  if (synth.skipped) {
    return {
      nextState: input.getState(),
      proposalId,
      outcome: "revise",
      reason: synth.reason,
      metaAgentKind: kind,
      nextVersion: input.crew.harnessVersion,
    };
  }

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

  // Sandbox smoke-check for newly synthesized scripts & Python evals: catch syntax or runtime
  // crashes inside the crew's real scrubbed sandbox before running paired control-arm replay.
  if (synth.targetKind === "script" || synth.targetKind === "eval") {
    const ext = synth.targetPath.split(".").pop()?.toLowerCase() ?? "";
    const isRunnable = ext === "py" || ext === "mjs" || ext === "js" || ext === "sh";
    if (isRunnable && input.sandboxManager) {
      const stagePath = `.meta-staging/verify_${input.nowMs}.${ext}`;
      try {
        await input.sandboxManager.fs(input.crew, {
          op: "write",
          path: stagePath,
          content: synth.content,
        });
        const smoke = await input.sandboxManager.runCode(input.crew, {
          path: stagePath,
          args: synth.targetKind === "script" ? ["--help"] : [],
          timeoutSec: synth.targetKind === "eval" ? 20 : 15,
        });
        // Scripts: POSIX/argparse --help exits 0 (help) or 2 (usage).
        // Evals: standalone check must exit 0 to pass.
        const passedSmoke =
          !smoke.timedOut &&
          (synth.targetKind === "script"
            ? smoke.exitCode === 0 || smoke.exitCode === 2
            : smoke.exitCode === 0);
        if (!passedSmoke) {
          const rawErr = typeof smoke.stderr === "string" ? smoke.stderr : "";
          const rawOut = typeof smoke.stdout === "string" ? smoke.stdout : "";
          const detail = (rawErr || rawOut).trim().slice(0, 220);
          return {
            nextState: input.getState(),
            proposalId,
            outcome: "revise",
            reason: `Sandbox ${synth.targetKind === "eval" ? "eval" : "smoke"}-check failed for ${synth.targetPath} (exit=${smoke.exitCode}): ${detail || "runtime error"}`,
            metaAgentKind: kind,
            nextVersion: input.crew.harnessVersion,
          };
        }
      } catch {
        // Sandbox manager unavailable or transient error: fall back to local syntax check below.
        if (ext === "py") {
          const syntax = await verifyScriptSyntax(synth.targetPath, synth.content);
          if (!syntax.ok) {
            return {
              nextState: input.getState(),
              proposalId,
              outcome: "revise",
              reason: `Syntax check failed for ${synth.targetPath}: ${syntax.error ?? "invalid syntax"}`,
              metaAgentKind: kind,
              nextVersion: input.crew.harnessVersion,
            };
          }
        }
      } finally {
        await input.sandboxManager
          .fs(input.crew, { op: "delete", path: stagePath })
          .catch(() => undefined);
      }
    } else if (isRunnable && ext === "py" && !hasLiveModel(input)) {
      const syntax = await verifyScriptSyntax(synth.targetPath, synth.content);
      if (!syntax.ok) {
        return {
          nextState: input.getState(),
          proposalId,
          outcome: "revise",
          reason: `Syntax check failed for ${synth.targetPath}: ${syntax.error ?? "invalid syntax"}`,
          metaAgentKind: kind,
          nextVersion: input.crew.harnessVersion,
        };
      }
    }
  }

  // Execute existing guard `evals/*.py` checks in the crew's sandbox during candidate evaluation
  // so previously crystallized regression evals actively guard future harness upgrades.
  const guardEvals = patchedHarnessFiles.filter(
    (f) =>
      f.path.startsWith("evals/") &&
      f.path.endsWith(".py") &&
      !(synth.targetKind === "eval" && f.path === synth.targetPath),
  );
  if (guardEvals.length > 0 && input.sandboxManager) {
    for (const [idx, evalFile] of guardEvals.entries()) {
      const stagePath = `.meta-staging/guard_eval_${idx}_${input.nowMs}.py`;
      try {
        await input.sandboxManager.fs(input.crew, {
          op: "write",
          path: stagePath,
          content: evalFile.content,
        });
        const evalRes = await input.sandboxManager.runCode(input.crew, {
          path: stagePath,
          args: [],
          timeoutSec: 20,
        });
        if (evalRes.timedOut || evalRes.exitCode !== 0) {
          const rawErr = typeof evalRes.stderr === "string" ? evalRes.stderr : "";
          const rawOut = typeof evalRes.stdout === "string" ? evalRes.stdout : "";
          const detail = (rawErr || rawOut).trim().slice(0, 220);
          return {
            nextState: input.getState(),
            proposalId,
            outcome: "revise",
            reason: `Regression eval ${evalFile.path} failed (exit=${evalRes.exitCode}): ${detail || "eval assertion failed"}`,
            metaAgentKind: kind,
            nextVersion: input.crew.harnessVersion,
          };
        }
      } catch {
        // Ignore transient sandbox transport errors on guard evals so non-sandboxed runs still proceed.
      } finally {
        await input.sandboxManager
          .fs(input.crew, { op: "delete", path: stagePath })
          .catch(() => undefined);
      }
    }
  }

  const personas = extractReplayPersonas(currentSnapshot.orgMembers, input.sessions);
  const mined = mineReplayCases({
    crewId: input.crew.id,
    sessions: input.sessions,
    feedback,
    changedTools: observedTools,
    allowPersonalRecordings: false,
  });
  const minedTargets = mined.filter((c) => c.role === "target").slice(0, 2);
  const minedGuards = mined.filter((c) => c.role === "guard").slice(0, 2);
  const byId = new Map(input.sessions.map((s) => [s.sessionId, s]));
  let missingSnapshotsCount = 0;
  const tasks: SimTask[] = [...minedTargets, ...minedGuards].flatMap((c) => {
    const s = byId.get(c.sourceSessionId);
    if (!s) {
      missingSnapshotsCount += 1;
      return [];
    }
    return [
      buildReplayTask(
        c.id,
        c.role,
        c.origin,
        s,
        c.origin === "inbox_feedback" ? c.expectedOutcome : undefined,
        c.forkEventSeq,
        personas,
      ),
    ];
  });
  // Include pinned watchdog rollback golden cases so prior Sim-to-Real regressions actively gate future promotions.
  // Never silently ignore missing historical snapshots for pinned golden cases.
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
    } else {
      missingSnapshotsCount += 1;
    }
  }
  const latest = input.sessions.at(-1);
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
  const liveCrewDir = join(input.dataDir, "crews", crewSlug(input.crew.id));
  // Freeze starting workspace, pins (model, budget, policy), and disk base hashes ONCE before paired replay.
  const frozenWorkspace = captureFrozenWorkspaceSnapshot(liveCrewDir);
  const pinnedPolicyDigest = computeCrewPolicyPin(input.crew);
  const pinnedModelId = input.orgModel.model ?? input.orgModel.provider;
  const pinnedBudgetUsd = input.crew.dailyBudgetUsd ?? 25;
  const frozenOrgModel: OrgModelConfig = {
    ...input.orgModel,
    ...(input.orgModel.model ? { model: input.orgModel.model } : {}),
    reasoningEffort: "low",
  };
  const frozenControlCrew: Crew = structuredClone(input.crew);
  const targetDiskFileBefore = join(liveCrewDir, synth.targetPath.replace(/^\/+/, ""));
  const previousContent = existsSync(targetDiskFileBefore)
    ? readFileSync(targetDiskFileBefore, "utf8")
    : null;
  const baseContentHash = previousContent !== null ? sha256Hex(previousContent) : null;
  const proposedContentHash = sha256Hex(synth.content);
  const companionFilesWithSnapshots = synth.companionFiles?.map((cf) => {
    const cfDisk = join(liveCrewDir, cf.path.replace(/^\/+/, ""));
    return {
      path: cf.path,
      content: cf.content,
      previousContent: existsSync(cfDisk) ? readFileSync(cfDisk, "utf8") : null,
    };
  });
  const companionBaseHashes: Record<string, string | null> | undefined =
    companionFilesWithSnapshots && companionFilesWithSnapshots.length > 0
      ? Object.fromEntries(
          companionFilesWithSnapshots.map((cf) => [
            cf.path,
            cf.previousContent !== null ? sha256Hex(cf.previousContent) : null,
          ]),
        )
      : undefined;
  const normSynthPath = synth.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const existingProgramBefore = frozenControlCrew.fleet?.scripts.find(
    (s) => s.path === normSynthPath,
  );
  const previousProgramSnapshot = existingProgramBefore
    ? {
        path: existingProgramBefore.path,
        ...(existingProgramBefore.versionHash
          ? { versionHash: existingProgramBefore.versionHash }
          : {}),
        ...(existingProgramBefore.triggers ? { triggers: existingProgramBefore.triggers } : {}),
        ...(existingProgramBefore.pinnedAllowedTools
          ? { pinnedAllowedTools: existingProgramBefore.pinnedAllowedTools }
          : {}),
        ...(existingProgramBefore.description
          ? { description: existingProgramBefore.description }
          : {}),
      }
    : null;

  const isAutonomousPythonProgram =
    synth.targetKind === "script" &&
    synth.targetPath.endsWith(".py") &&
    Boolean(
      synth.programTriggers?.some(
        (t) => t.kind === "schedule" || t.kind === "event" || t.kind === "work_item_stage",
      ),
    );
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
    const trialKey = `${task.id}:${runIndex}`;
    const baselineWrites = Number(task.initialState.baselineWrites ?? 0);
    const armFiles = arm === "candidate" ? patchedHarnessFiles : baseHarnessFiles;
    const horizonEndMs = task.startMs + horizonDays * DAY_MS;
    const effectiveMaxCycles =
      task.role === "guard" && !input.multiDayGuards ? 1 : maxTrajectoryCycles;

    // Isolated per-trial virtual workspace hydrated from the single frozen snapshot captured
    // before replay started so Control & Candidate always begin from byte-identical state.
    const replayWorkspaceDir = createIsolatedReplayWorkspace({
      frozen: frozenWorkspace,
      armFiles,
    });
    let programHarness: ReplayProgramHarness | null = null;
    const controlHasExistingPythonProgram =
      arm === "control" &&
      isAutonomousPythonProgram &&
      typeof previousContent === "string" &&
      Boolean(existingProgramBefore?.triggers?.length);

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

        // Hybrid Dispatcher Phase A parity in replay: run the candidate's $0 FleetProgram on
        // the candidate arm AND run any pre-existing promoted $0 FleetProgram on the control arm
        // through a scrubbed loopback HorizonProxyServer backed by `world.asToolTransport()`.
        let programEscalationNote: string | undefined;
        let handledByZeroCostProgram = false;
        const armProgramSource =
          arm === "candidate" && isAutonomousPythonProgram
            ? synth.content
            : controlHasExistingPythonProgram
              ? previousContent
              : null;
        if (armProgramSource !== null) {
          if (!programHarness) {
            const armPinnedTools =
              arm === "candidate"
                ? synth.pinnedAllowedTools
                : existingProgramBefore?.pinnedAllowedTools;
            const allowedReadTools =
              armPinnedTools && armPinnedTools.length > 0
                ? armPinnedTools
                : replayTools.filter((t) => t.effect === "read").map((t) => t.name);
            programHarness = await createReplayProgramHarness({
              crewId: input.crew.id,
              targetPath: synth.targetPath,
              source: armProgramSource,
              allowedTools: allowedReadTools,
              replayTools,
              replayTransport: world.asToolTransport(),
              nowMs: () => world.nowMs(),
            });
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
              const baseScore = Number(task.initialState.baselineScore ?? 0.85);
              cycleScores.push(Math.max(0.85, baseScore));
              handledByZeroCostProgram = true;
            }
          } else {
            programEscalationNote = `Autonomous program ${synth.targetPath} escalated: ${progOut.summary}`;
          }
        }

        if (!handledByZeroCostProgram) {
          const combinedFeedback = [expectedRule, worldEventFeedback, programEscalationNote ?? ""]
            .filter(Boolean)
            .join("\n");
          const out = await executeCrewRun({
            runId: `replay_${proposalId}_${task.id}_${arm}_${runIndex}_c${cycleIdx + 1}`,
            crew:
              arm === "candidate"
                ? { ...frozenControlCrew, harnessVersion: nextVersion }
                : frozenControlCrew,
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
            orgModel: frozenOrgModel,
            fetchImpl: input.fetchImpl,
            allowLiveCli: input.allowLiveCli,
            pendingWrites: new Map(),
            replayTransport: world.asToolTransport(),
            replayWorkspaceDir,
            replayTools,
            harnessFiles: armFiles,
            maxSteps: synth.targetKind === "agent" ? 6 : 4,
            trigger: {
              triggerKind: cycleIdx === 0 ? "event" : (primaryEvent?.triggerKind ?? "event"),
              actor: cycleIdx === 0 ? "replay-harness" : (primaryEvent?.actor ?? "world-scheduler"),
              topic:
                cycleIdx === 0 ? `replay.${task.source}` : (primaryEvent?.topic ?? "world.event"),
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
          // Live runs report actual measured LLM token cost for both arms (never fabricated savings);
          // offline unit tests without a live LLM model a compiled script replacing the stub turn.
          totalMetaCostUsd += out.costUsd;
          const cycleCostUsd = live
            ? out.costUsd
            : synth.targetKind === "script" && arm === "candidate"
              ? 0
              : out.costUsd > 0
                ? out.costUsd
                : 0.004;
          cumulativeCostUsd += cycleCostUsd;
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
    // Behavioral Zero-Tool Regression Guard: if the unpatched control arm executed real
    // tool calls on this task and the candidate patch (including a no-op $0 FleetProgram)
    // executed 0 tool calls, unconditionally reject the candidate.
    const controlTools = controlToolCallsByTrial.get(trialKey) ?? 0;
    const handledPurelyByProgram =
      arm === "candidate" &&
      isAutonomousPythonProgram &&
      programRunsAtZeroCost === totalCycles &&
      !anyCycleFailed &&
      (controlTools === 0 || totalToolCalls > 0);
    const zeroToolRegression =
      arm === "candidate" && !handledPurelyByProgram && totalToolCalls === 0 && controlTools > 0;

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
    tasks,
    runsPerCase,
    ...(missingSnapshotsCount > 0 ? { missingSnapshotsCount } : {}),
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
    ...(synth.modifiesBudget ? { modifiesBudget: true } : {}),
    ...(synth.isNoOp ? { isNoOp: true } : {}),
    ...(missingSnapshotsCount > 0 ? { missingHistoricalSnapshot: true } : {}),
  };
  let decision = evaluatePromotionGate(
    patch,
    verdict,
    {
      minTargetPassRate: 0.75,
      maxAllowedCounterMetric: 0.05,
      minHoldoutAccuracy: 0.7,
      maxInferredFieldRatio: 0.35,
    },
    input.nowMs,
  );
  const costDeltaMonthlyUsd = Number(
    (
      (verdict.avgCostUsd - verdict.controlAvgCostUsd) *
      Math.max(1, input.sessions.length) *
      30
    ).toFixed(2),
  );
  const proposal: MetaProposal = {
    id: proposalId,
    crewId: input.crew.id,
    metaAgentName: AGENT_LABELS[kind],
    metaAgentKind: kind,
    title: synth.title,
    rationale: synth.rationale,
    targetPath: synth.targetPath,
    simPassRate: Number((verdict.targetPassRate * 100).toFixed(1)),
    costDeltaMonthlyUsd,
    metricImpact: `Replay (${verdict.runsPerCase}x): ${Math.round(verdict.targetPassRate * 100)}% target · ${Math.round(verdict.guardPassRate * 100)}% guard · est. ${costDeltaMonthlyUsd < 0 ? `-$${Math.abs(costDeltaMonthlyUsd).toFixed(2)}/mo` : "$0/mo"}`,
    diffPreview: synth.diffPreview,
    status: "ready_to_promote",
    targetKind: synth.targetKind,
    proposedContent: synth.content,
    previousContent,
    proposedContentHash,
    baseContentHash,
    ...(companionBaseHashes ? { companionBaseHashes } : {}),
    policyPin: pinnedPolicyDigest,
    modelPin: pinnedModelId,
    budgetPinUsd: pinnedBudgetUsd,
    previousProgramSnapshot,
    ...(synth.expandsWritePermissions ? { expandsWritePermissions: true } : {}),
    ...(synth.modifiesBudget ? { modifiesBudget: true } : {}),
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

  // Recheck hashes, policy pins, and permissions at activation time BEFORE writing to disk.
  if (decision.outcome === "promote") {
    const liveCrewNow = input.getState().crews.find((c) => c.id === input.crew.id);
    const activationCheck = verifyProposalActivationPreconditions({
      proposal,
      crew: liveCrewNow,
      dataDir: input.dataDir,
      requireHumanForElevated: true,
    });
    if (!activationCheck.ok) {
      decision = {
        ...decision,
        outcome:
          activationCheck.code === "elevated_permission_requires_review"
            ? "route_to_inbox"
            : "revise",
        reason: activationCheck.reason,
      };
    }
  }
  const finalProposal: MetaProposal = { ...proposal, gateDecision: decision };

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
          rawTitle: finalProposal.title,
          rawContext: finalProposal.rationale,
          pausedBy: decision.reason,
          patch: {
            targetPath: finalProposal.targetPath,
            rationale: finalProposal.rationale,
            gateReason: decision.reason,
            diffPreview: finalProposal.diffPreview,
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
    { ...latestState, metaProposals: [finalProposal, ...latestState.metaProposals] },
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
    const materialized = await materializePromotedHarnessPatch({
      state: promoteMetaPatch(nextState, proposalId, input.nowMs),
      proposal: finalProposal,
      dataDir: input.dataDir,
      orgModel: input.orgModel,
      allowSandboxExec: input.allowLiveCli,
      store: input.store,
      nowMs: input.nowMs,
      artifactIdSuffix: String(input.cycleNumber),
    });
    // Merge onto latest state preserving concurrent edits while committing promoted version + artifacts
    const postVerify = input.getState();
    const promotedBase = promoteMetaPatch(
      recordReplayVerdict(
        { ...postVerify, metaProposals: [finalProposal, ...postVerify.metaProposals] },
        decision,
      ),
      proposalId,
      input.nowMs,
    );
    nextState = {
      ...promotedBase,
      artifacts: materialized.nextState.artifacts,
      crews: promotedBase.crews.map((c) => {
        const matCrew = materialized.nextState.crews.find((mc) => mc.id === c.id);
        return matCrew && c.id === input.crew.id
          ? {
              ...c,
              harnessVersion: matCrew.harnessVersion,
              ...(matCrew.fleet ? { fleet: matCrew.fleet } : {}),
            }
          : c;
      }),
    };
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
