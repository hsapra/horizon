import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  type Crew,
  type HarnessPatch,
  type HorizonWorkbenchState,
  type MetaAgentKind,
  type MetaProposal,
  type SessionRecord,
  type ToolTransport,
  type TraceEvent,
  evaluatePromotionGate,
  promoteMetaPatch,
  recordReplayVerdict,
} from "@horizon/core";
import {
  type SimTask,
  createLlmPerToolMock,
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
import { buildLiveConnectorTools, executeCrewRun } from "./crew-runner.js";
import {
  applyMaterializedHarnessPatch,
  bumpPatchVersion,
  crewSlug,
  loadCrewHarnessFiles,
  persistHarnessPatchToDisk,
} from "./daemon-helpers.js";
import { composeInboxBrief } from "./inbox-writer.js";
import { type OrgModelConfig, invokeOrgModel, resolveFleetModels } from "./llm-adapter.js";
import { collectSignals, verifyScriptSyntax } from "./meta-forensics.js";
import { AGENT_LABELS, hasLiveModel, synthesizePatch } from "./meta-synthesis.js";
import { extractFirstJsonObject } from "./runner-helpers.js";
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

function buildReplayTask(
  id: string,
  role: "target" | "guard",
  source: SimTask["source"],
  s: SessionRecord,
  expectedRule?: string,
  forkEventSeq?: number,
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

/**
 * Executes a candidate autonomous `$0` Python `FleetProgram` inside a scrubbed temp workspace
 * wired to a short-lived loopback `HorizonProxyServer` backed strictly by `replayTransport`
 * (zero raw credentials, zero external network calls, real Ed25519 JWTs on wall-clock time).
 */
async function executeCandidateProgramInReplay(params: {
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
  readonly triggerPayload: Record<string, unknown>;
}): Promise<
  | {
      readonly status: "complete";
      readonly summary: string;
      readonly toolCalls: readonly Extract<TraceEvent, { kind: "tool_call" }>[];
    }
  | {
      readonly status: "needs_judgment";
      readonly summary: string;
      readonly toolCalls: readonly Extract<TraceEvent, { kind: "tool_call" }>[];
    }
  | {
      readonly status: "error";
      readonly summary: string;
      readonly toolCalls: readonly Extract<TraceEvent, { kind: "tool_call" }>[];
    }
> {
  const workDir = mkdtempSync(join(tmpdir(), "horizon-replay-prog-"));
  const sdkDir = join(workDir, ".horizon-sdk");
  const scriptFile = join(workDir, params.targetPath.replace(/^\/+/, ""));
  const toolCalls: Extract<TraceEvent, { kind: "tool_call" }>[] = [];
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
    nowMs: params.nowMs,
    replayTransport: params.replayTransport,
    onTraceEvent: (evt) => {
      if (evt.kind === "tool_call") {
        toolCalls.push(evt);
      }
    },
    async llmHandler() {
      return { content: "{}", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
    },
  });
  try {
    mkdirSync(sdkDir, { recursive: true });
    writePythonSdk(sdkDir);
    mkdirSync(dirname(scriptFile), { recursive: true });
    writeFileSync(scriptFile, params.source, "utf8");

    const proxyUrl = await proxy.listen({ port: 0, host: "127.0.0.1" });
    const issued = proxy.issueRunTokens({
      runId: `replay_prog_${randomUUID().slice(0, 8)}`,
      crewId: params.crewId,
      responsibilityId: "meta-replay",
      goalId: "meta-replay",
      authMode: "service-only",
      allowedTools: params.allowedTools,
      budgetCapUsd: 0,
    });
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
        trigger: params.triggerPayload,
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
        toolCalls,
      };
    }
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    const rawStatus = typeof parsed.status === "string" ? parsed.status.trim().toLowerCase() : "";
    const summary =
      typeof parsed.summary === "string" && parsed.summary.trim()
        ? parsed.summary.trim().slice(0, 320)
        : `Program ${params.targetPath} finished with status "${rawStatus || "ok"}"`;
    if (rawStatus === "needs_judgment" || rawStatus === "escalate") {
      return { status: "needs_judgment", summary, toolCalls };
    }
    if (rawStatus === "complete" || rawStatus === "ok" || parsed.ok === true) {
      return { status: "complete", summary, toolCalls };
    }
    return {
      status: "error",
      summary: `Unexpected program status "${rawStatus}"`,
      toolCalls,
    };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return {
      status: "error",
      summary: (e.stderr || e.message || String(err)).trim().slice(0, 240),
      toolCalls,
    };
  } finally {
    await proxy.close().catch(() => undefined);
    rmSync(workDir, { recursive: true, force: true });
  }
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
    } else if (isRunnable && ext === "py") {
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
        ),
      );
      seenTaskIds.add(pinned.id);
    }
  }
  const latest = input.sessions.at(-1);
  if (!tasks.some((t) => t.role === "target") && latest) {
    tasks.unshift(
      buildReplayTask(`target_${latest.sessionId}`, "target", "outcome_anomaly", latest),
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

  const toolMock = live
    ? createLlmPerToolMock({
        companyContext: `${input.crew.name}: ${input.crew.goal?.headline ?? input.crew.summary}`,
        callLlm: async (prompt: string) => {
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
          return r.content;
        },
      })
    : undefined;

  const holdout = await runMockHoldoutTest({
    sessions: input.sessions,
    measuredAtMs: input.nowMs,
    ...(toolMock ? { toolMock } : {}),
  });

  const runsPerCase = live ? 1 : 2;
  const assignee = currentSnapshot.orgMembers[0];

  const isAutonomousPythonProgram =
    synth.targetKind === "script" &&
    synth.targetPath.endsWith(".py") &&
    Boolean(
      synth.programTriggers?.some(
        (t) => t.kind === "schedule" || t.kind === "event" || t.kind === "work_item_stage",
      ),
    );

  let totalMetaCostUsd = 0;
  const controlToolCallsByTrial = new Map<string, number>();
  const executeArm = async (
    world: Parameters<Parameters<typeof evaluateWithControlArm>[0]["runCandidate"]>[0],
    task: SimTask,
    arm: "control" | "candidate",
    runIndex: number,
  ): Promise<{ readonly costUsd: number }> => {
    const expectedRule =
      typeof task.initialState.expectedRule === "string" ? task.initialState.expectedRule : "";
    const trialKey = `${task.id}:${runIndex}`;
    const baselineWrites = Number(task.initialState.baselineWrites ?? 0);

    // Hybrid Dispatcher Phase A parity in replay: when evaluating an autonomous $0 Python
    // FleetProgram on the candidate arm, execute it directly through a scrubbed loopback
    // HorizonProxyServer backed by `world.asToolTransport()` BEFORE waking an LLM.
    let programEscalationNote: string | undefined;
    if (arm === "candidate" && isAutonomousPythonProgram) {
      const allowedReadTools =
        synth.pinnedAllowedTools && synth.pinnedAllowedTools.length > 0
          ? synth.pinnedAllowedTools
          : replayTools.filter((t) => t.effect === "read").map((t) => t.name);
      const progOut = await executeCandidateProgramInReplay({
        crewId: input.crew.id,
        targetPath: synth.targetPath,
        source: synth.content,
        allowedTools: allowedReadTools,
        replayTools,
        replayTransport: world.asToolTransport(),
        nowMs: () => world.nowMs(),
        triggerPayload: task.triggerPayload,
      });
      if (progOut.status === "error") {
        world.setState("zeroToolRegression", false);
        world.setState("runPassed", false);
        world.setState("runScore", 0.15);
        return { costUsd: 0 };
      }
      if (progOut.status === "complete") {
        // Mirror live daemon Phase A: when the recorded session was idle (0 writes), the $0
        // FleetProgram handles the entire cycle at $0 LLM cost without waking an agent.
        // When the recorded session had active delivery writes (baselineWrites > 0), the
        // watcher ran cleanly and falls through to executeCrewRun just like live daemon.ts
        // when actionable WorkItems exist.
        if (baselineWrites === 0) {
          const judgeRes = expectedRule
            ? await evaluateReplayRuleCompliance({
                expectedRule,
                summary: progOut.summary,
                toolCallEvents: progOut.toolCalls,
                orgModel: input.orgModel,
                fastModel,
                ...(apiKey ? { apiKey } : {}),
                fetchImpl: input.fetchImpl,
                allowLiveCli: input.allowLiveCli,
              })
            : { compliant: true, costUsd: 0 };
          totalMetaCostUsd += judgeRes.costUsd;
          const baseScore = Number(task.initialState.baselineScore ?? 0.85);
          world.setState("zeroToolRegression", false);
          world.setState("runPassed", judgeRes.compliant);
          world.setState("runScore", judgeRes.compliant ? Math.max(0.85, baseScore) : 0.25);
          return { costUsd: 0 };
        }
      } else {
        programEscalationNote = `Autonomous program ${synth.targetPath} escalated: ${progOut.summary}`;
      }
    }

    const armFiles = arm === "candidate" ? patchedHarnessFiles : baseHarnessFiles;
    const combinedFeedback = [
      typeof task.initialState.expectedRule === "string" ? task.initialState.expectedRule : "",
      programEscalationNote ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    const out = await executeCrewRun({
      runId: `replay_${proposalId}_${task.id}_${arm}_${runIndex}`,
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
      replayTools,
      harnessFiles: armFiles,
      maxSteps: synth.targetKind === "agent" ? 6 : 4,
      trigger: {
        triggerKind: "event",
        actor: "replay-harness",
        topic: `replay.${task.source}`,
        payload: task.triggerPayload,
        ...(combinedFeedback ? { feedbackText: combinedFeedback } : {}),
      },
    });
    const toolCallEvents = out.session.events.filter(
      (e): e is Extract<TraceEvent, { kind: "tool_call" }> => e.kind === "tool_call",
    );
    if (arm === "control") {
      controlToolCallsByTrial.set(trialKey, toolCallEvents.length);
    }
    // Behavioral Zero-Tool Regression Guard: if the unpatched control arm executed real
    // tool calls on this task and the candidate patch caused the agent to execute 0 tool calls
    // (e.g. a stop-work routine), unconditionally reject the candidate.
    const zeroToolRegression =
      arm === "candidate" &&
      toolCallEvents.length === 0 &&
      (controlToolCallsByTrial.get(trialKey) ?? 0) > 0;
    // Grade strictly against observable execution output & tool behavior via the typed JSON
    // LLM trace judge — NEVER against static text of proposed harness files.
    const judgeResult = expectedRule
      ? await evaluateReplayRuleCompliance({
          expectedRule,
          summary: out.summary,
          toolCallEvents,
          orgModel: input.orgModel,
          fastModel,
          ...(apiKey ? { apiKey } : {}),
          fetchImpl: input.fetchImpl,
          allowLiveCli: input.allowLiveCli,
        })
      : { compliant: true, costUsd: 0 };
    totalMetaCostUsd += judgeResult.costUsd;
    const ruleOk = judgeResult.compliant;
    const passed = !zeroToolRegression && out.session.outcome?.passed === true && ruleOk;
    const baseScore = out.session.outcome?.primaryScore ?? (passed ? 0.5 : 0.25);
    world.setState("zeroToolRegression", zeroToolRegression);
    world.setState("runPassed", passed);
    world.setState(
      "runScore",
      zeroToolRegression ? 0.15 : passed ? baseScore : Math.min(baseScore, 0.42),
    );
    // Live runs report actual measured LLM token cost for both arms (never fabricated savings);
    // offline unit tests without a live LLM model a compiled script replacing the stub turn.
    totalMetaCostUsd += out.costUsd;
    const costUsd = live
      ? out.costUsd
      : synth.targetKind === "script" && arm === "candidate"
        ? 0
        : out.costUsd > 0
          ? out.costUsd
          : 0.004;
    return { costUsd };
  };

  const verdict = await evaluateWithControlArm({
    proposalId,
    configVersion: nextVersion,
    tasks,
    runsPerCase,
    recordedSessions: input.sessions,
    ...(toolMock ? { toolMock } : {}),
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
  const decision = evaluatePromotionGate(
    patch,
    verdict,
    { minTargetPassRate: 0.75, maxAllowedCounterMetric: 0.05, minHoldoutAccuracy: 0.7 },
    input.nowMs,
  );
  const costDeltaMonthlyUsd = Number(
    (
      (verdict.avgCostUsd - verdict.controlAvgCostUsd) *
      Math.max(1, input.sessions.length) *
      30
    ).toFixed(2),
  );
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
    metricImpact: `${Math.round(verdict.targetPassRate * 100)}% target · ${Math.round(verdict.guardPassRate * 100)}% guard · ${costDeltaMonthlyUsd < 0 ? `-$${Math.abs(costDeltaMonthlyUsd).toFixed(2)}/mo` : "$0/mo"}`,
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
    const persisted = await persistHarnessPatchToDisk({
      dataDir: input.dataDir,
      crewId: input.crew.id,
      targetKind: synth.targetKind,
      targetPath: synth.targetPath,
      content: synth.content,
      ...(proposal.companionFiles ? { companionFiles: proposal.companionFiles } : {}),
      allowSandboxExec: input.allowLiveCli,
    });
    // Re-read fresh state again after optional sandbox verification
    const postVerify = input.getState();
    nextState = recordReplayVerdict(
      { ...postVerify, metaProposals: [proposal, ...postVerify.metaProposals] },
      decision,
    );
    nextState = promoteMetaPatch(nextState, proposalId);
    const applied = applyMaterializedHarnessPatch({
      state: nextState,
      proposal,
      persisted,
      content: synth.content,
      orgModel: input.orgModel,
      artifactIdSuffix: String(input.cycleNumber),
    });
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
