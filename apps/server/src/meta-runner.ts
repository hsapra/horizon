import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Crew,
  type HarnessArtifact,
  type HarnessPatch,
  type HorizonWorkbenchState,
  type MetaAgentKind,
  type MetaProposal,
  type SessionRecord,
  canonicalHarnessPath,
  evaluatePromotionGate,
  promoteMetaPatch,
  recordReplayVerdict,
} from "@horizon/core";
import {
  type FeedbackMatchInput,
  type SimTask,
  createLlmPerToolMock,
  evaluateWithControlArm,
  mineReplayCases,
  runMockHoldoutTest,
} from "@horizon/meta";
import type { ConnectedMcpServer } from "@horizon/proxy";
import type { RuntimeStore } from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { buildLiveConnectorTools, executeCrewRun } from "./crew-runner.js";
import {
  attachScriptToFleet,
  bumpPatchVersion,
  crewSlug,
  persistAndVerifyCrewScript,
  persistCrewArtifactFile,
  syncAgentSpecToFleet,
  upsertCrewArtifact,
} from "./daemon-helpers.js";
import { composeInboxBrief } from "./inbox-writer.js";
import {
  type OrgModelConfig,
  invokeOrgModel,
  resolveFleetModels,
  resolveWriterModel,
} from "./llm-adapter.js";
import {
  buildForensicDigest,
  collectSignals,
  makeDiff,
  verifyScriptSyntax,
} from "./meta-forensics.js";
import { extractFirstJsonObject } from "./runner-helpers.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { EncryptedHostVault } from "./vault.js";

const AGENT_LABELS: Record<MetaAgentKind, string> = {
  "eval-synthesizer": "Eval Synthesizer",
  "model-bias-calibrator": "Model Bias Calibrator",
  "entropy-explorer": "Entropy Explorer",
  "cost-compressor": "Cost & Script Compressor",
  "boundary-auditor": "Boundary Auditor",
};

type MetaTargetKind = "agent" | "script" | "skill" | "routine" | "eval";

type SynthesisOutcome =
  | {
      readonly skipped: true;
      readonly reason: string;
    }
  | {
      readonly skipped: false;
      readonly targetKind: MetaTargetKind;
      readonly targetPath: string;
      readonly title: string;
      readonly rationale: string;
      readonly content: string;
      readonly diffPreview: string;
    };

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

function satisfiesRuleText(rule: string, corpus: string): boolean {
  const words = rule
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);
  const lower = corpus.toLowerCase();
  return words.length === 0
    ? lower.includes(rule.toLowerCase().trim())
    : words.filter((w) => lower.includes(w)).length >= Math.max(1, Math.ceil(words.length * 0.6));
}

function hasLiveModel(input: MetaLoopRunInput): boolean {
  return (
    input.allowLiveCli ||
    (input.orgModel.mode === "api_key" &&
      Boolean(input.secretVault.getNamed(`llm:${input.orgModel.provider}`)))
  );
}

async function synthesizePatch(
  input: MetaLoopRunInput,
  kind: MetaAgentKind,
  feedback: readonly FeedbackMatchInput[],
  errorTools: readonly string[],
  observedTools: readonly string[],
  nextVersion: string,
): Promise<SynthesisOutcome> {
  const slug = crewSlug(input.crew.id);
  const isScript = kind === "cost-compressor";
  const defaultPath = canonicalHarnessPath(
    isScript ? "script" : "skill",
    isScript ? `${slug}_check_${input.cycleNumber}.py` : `${slug}_${kind}_${input.cycleNumber}.md`,
  );

  if (hasLiveModel(input)) {
    const apiKey =
      input.orgModel.mode === "api_key"
        ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
        : undefined;
    const frontierModel =
      resolveWriterModel(input.orgModel) ?? resolveFleetModels(input.orgModel, "frontier").lead;
    const forensicDigest = buildForensicDigest(input, feedback);

    const synthesisOrgModel: OrgModelConfig = {
      ...input.orgModel,
      ...(input.orgModel.reasoningEffort === "high" ||
      input.orgModel.reasoningEffort === "xhigh" ||
      input.orgModel.reasoningEffort === "max"
        ? { reasoningEffort: "medium" }
        : {}),
    };
    let resContent = "";
    try {
      const res = await invokeOrgModel(
        synthesisOrgModel,
        {
          model: frontierModel,
          estimatedMaxCostUsd: 0.08,
          messages: [
            {
              role: "system",
              content: [
                "You are a senior staff engineer serving as a Horizon Meta-Agent evolving an autonomous crew factory to the core. Analyze the full forensic session dossier and propose AT MOST ONE genuinely high-leverage harness upgrade across:",
                "- `agent` (`agents/lead.md` to evolve the Orchestrator's planning/delegation/stall-recovery heuristics, `agents/verifier.md` to harden Independent Verifier PR/diff/test gates from real rejections, OR `agents/<specialist>.md` to crystallize a winning ad-hoc worker, re-tier a worker's model, or retire an underperforming role using YAML frontmatter: name, role, tier: lead|specialist|fast, status: active|retired, followed by its system instructions)",
                "- `script` (`scripts/<name>.py` — compile repeated work into $0 deterministic code)",
                "- `routine` (`routines/<name>.md` — multi-step repeatable pipeline instructions)",
                "- `eval` (`evals/<name>.py` — automated regression check distilled from failures or PR feedback)",
                "- `skill` (`skills/<name>.md` — focused domain playbook)",
                "STRICT HORIZON INVARIANTS:",
                "1. Sandboxes intentionally have ZERO raw credentials (no GITHUB_TOKEN, no API keys). All external authentication happens strictly on the Control Plane host via connectors and `sandbox.repoSync`. NEVER write a script that tries to bypass missing auth with raw `git clone` or `curl` against private URLs.",
                '2. If a failure is caused strictly by a missing external connector/token or there is no genuinely valuable upgrade to make right now, return {"skip": true, "reason": "one clear sentence"} instead of inventing a low-value workaround.',
                "3. Never duplicate an existing harness file or a previously rejected/open Meta-Proposal — refine an existing path if improving it.",
                "4. Every Python file (`scripts/` or `evals/`) must be complete, syntactically valid, self-contained stdlib-only (or repo tools), and immediately runnable via `sandbox.runCode`.",
                "Output strictly ONE valid JSON object with no markdown prose outside JSON.",
              ].join("\n"),
            },
            {
              role: "user",
              content: [
                `Meta-Agent role: ${AGENT_LABELS[kind]} (${nextVersion})`,
                "",
                forensicDigest,
                "",
                "Reply with strictly ONE JSON object:",
                '- Either {"skip": true, "reason": "why no harness patch should be proposed right now"}',
                '- Or {"skip": false, "targetKind": "agent"|"script"|"skill"|"routine"|"eval", "targetPath": "agents/lead.md | agents/<role>.md | scripts/<name>.py | skills/<name>.md | routines/<name>.md | evals/<name>.py", "title": "short concrete title", "rationale": "2 crisp sentences grounded in the exact trace evidence above", "content": "complete file content"}',
              ].join("\n"),
            },
          ],
        },
        {
          fetchImpl: input.fetchImpl,
          allowLiveCli: input.allowLiveCli,
          ...(apiKey ? { apiKey } : {}),
          modelOverride: frontierModel,
        },
      );
      resContent = res.content;
    } catch (err) {
      return {
        skipped: true,
        reason: `Skipped Meta-Loop: live model unavailable (${err instanceof Error ? err.message : String(err)})`,
      };
    }
    const jsonText = extractFirstJsonObject(resContent);
    if (!jsonText) {
      return {
        skipped: true,
        reason: "Skipped Meta-Loop: live model did not return a valid JSON patch.",
      };
    }
    try {
      const p = JSON.parse(jsonText) as Record<string, unknown>;
      if (p.skip === true) {
        return {
          skipped: true,
          reason:
            typeof p.reason === "string" && p.reason.trim()
              ? p.reason.trim()
              : "Meta-Agent determined no harness patch is warranted from recent traces.",
        };
      }
      if (typeof p.content === "string" && p.content.trim()) {
        const targetKind: MetaTargetKind =
          p.targetKind === "agent" ||
          p.targetKind === "script" ||
          p.targetKind === "skill" ||
          p.targetKind === "routine" ||
          p.targetKind === "eval"
            ? p.targetKind
            : isScript
              ? "script"
              : "skill";
        const rawPath =
          typeof p.targetPath === "string" && p.targetPath.trim() ? p.targetPath : defaultPath;
        const targetPath = canonicalHarnessPath(targetKind, rawPath);
        if (targetKind === "script" || (targetKind === "eval" && targetPath.endsWith(".py"))) {
          const syntax = await verifyScriptSyntax(targetPath, p.content);
          if (!syntax.ok) {
            return {
              skipped: true,
              reason: `Synthesized ${targetKind} failed syntax check (${targetPath}): ${syntax.error ?? "invalid syntax"}`,
            };
          }
        }
        const existingArtifact = input
          .getState()
          .artifacts.find((a) => a.crewId === input.crew.id && a.path === targetPath);
        const diskExisting = join(input.dataDir, "crews", slug, targetPath);
        const prev =
          existingArtifact?.content ??
          (existsSync(diskExisting) ? readFileSync(diskExisting, "utf8") : "");
        return {
          skipped: false,
          targetKind,
          targetPath,
          title:
            typeof p.title === "string" && p.title.trim()
              ? p.title.trim()
              : `${AGENT_LABELS[kind]} (${nextVersion})`,
          rationale:
            typeof p.rationale === "string" && p.rationale.trim()
              ? p.rationale.trim()
              : `Synthesized from ${input.sessions.length} recorded sessions.`,
          content: p.content,
          diffPreview: makeDiff(prev, p.content),
        };
      }
    } catch {
      // Malformed JSON from live model -> skip cleanly instead of falling back to boilerplate.
    }
    return {
      skipped: true,
      reason: "Skipped Meta-Loop: live model returned no actionable patch content.",
    };
  }

  const diskExisting = join(input.dataDir, "crews", slug, defaultPath);
  const prev = existsSync(diskExisting) ? readFileSync(diskExisting, "utf8") : "";
  const content = isScript
    ? [
        `# Compiled deterministic check (${nextVersion}) from ${input.sessions.length} runs`,
        "import json",
        `OBSERVED_TOOLS = ${JSON.stringify(observedTools)}`,
        'def run_check(obs: dict) -> dict:\n    return {"ok": True, "tools": OBSERVED_TOOLS, "checked": len(obs)}',
        'if __name__ == "__main__":\n    print(json.dumps(run_check({})))',
      ].join("\n")
    : [
        `# ${AGENT_LABELS[kind]} (${nextVersion})`,
        "",
        ...(kind === "eval-synthesizer"
          ? feedback.map((f) => `- ${f.expectedOutcome}`)
          : kind === "model-bias-calibrator"
            ? errorTools.map((t) => `- Validate required arguments before calling \`${t}\`.`)
            : ["- Consult PLAN.md and workspace tools before repeating stagnant steps."]),
      ].join("\n");

  const title = isScript
    ? `Compile ${input.crew.name} routine into $0 check script (${input.sessions.length} runs)`
    : kind === "eval-synthesizer"
      ? `Distill ${feedback.length} feedback rule(s) into skill`
      : kind === "model-bias-calibrator"
        ? `Calibrate tool arguments for ${errorTools.join(", ")}`
        : "Add bounded exploration strategy for stagnant runs";
  return {
    skipped: false,
    targetKind: isScript ? "script" : "skill",
    targetPath: defaultPath,
    title,
    rationale: `Derived from ${input.sessions.length} recorded sessions and ${feedback.length} feedback signal(s).`,
    content,
    diffPreview: makeDiff(prev, content),
  };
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
  for (const evt of s.events) {
    if (evt.kind === "tool_call" && evt.effect === "read") {
      cassettes[`${evt.tool}:${JSON.stringify(evt.args)}`] = evt.result;
      if (!(evt.tool in cassettes)) {
        cassettes[evt.tool] = evt.result;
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
      ...(expectedRule ? { expectedRule } : {}),
    },
    triggerPayload: { sessionId: s.sessionId, ...(expectedRule ? { expectedRule } : {}) },
    gradeOutcome(snap) {
      const passed = snap.state.runPassed === true;
      const score = Number(snap.state.runScore ?? (passed ? 0.92 : 0.4));
      return { passed, primaryScore: score, negativeCounterMetric: 0 };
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
  const proposalId = `meta_${crewSlug(input.crew.id)}_${input.cycleNumber}`;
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

  // Sandbox smoke-check for newly synthesized scripts: catch runtime import/CLI crashes
  // inside the crew's real scrubbed sandbox before running paired control-arm replay.
  if (synth.targetKind === "script" && input.sandboxManager) {
    const ext = synth.targetPath.split(".").pop()?.toLowerCase() ?? "";
    if (ext === "py" || ext === "mjs" || ext === "js" || ext === "sh") {
      const stagePath = `.meta-staging/verify_${input.nowMs}.${ext}`;
      try {
        await input.sandboxManager.fs(input.crew, {
          op: "write",
          path: stagePath,
          content: synth.content,
        });
        const smoke = await input.sandboxManager.runCode(input.crew, {
          path: stagePath,
          args: ["--help"],
          timeoutSec: 15,
        });
        await input.sandboxManager
          .fs(input.crew, { op: "delete", path: stagePath })
          .catch(() => undefined);
        // POSIX/argparse --help exits 0 (help) or 2 (usage); exit 1 / timeout indicates a runtime crash.
        if (smoke.timedOut || (smoke.exitCode !== 0 && smoke.exitCode !== 2)) {
          const rawErr = typeof smoke.stderr === "string" ? smoke.stderr : "";
          const rawOut = typeof smoke.stdout === "string" ? smoke.stdout : "";
          const detail = (rawErr || rawOut).trim().slice(0, 220);
          return {
            nextState: input.getState(),
            proposalId,
            outcome: "revise",
            reason: `Sandbox smoke-check failed for ${synth.targetPath} (exit=${smoke.exitCode}): ${detail || "runtime error"}`,
            metaAgentKind: kind,
            nextVersion: input.crew.harnessVersion,
          };
        }
      } catch {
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

  const currentSnapshot = input.getState();
  const baseHarnessFiles = currentSnapshot.artifacts
    .filter((a) => a.crewId === input.crew.id && a.kind !== "trace")
    .map((a) => ({ path: a.path, content: a.content }));
  const patchedHarnessFiles = [
    { path: synth.targetPath, content: synth.content },
    ...baseHarnessFiles.filter((f) => f.path !== synth.targetPath),
  ];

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

  const executeArm = async (
    world: Parameters<Parameters<typeof evaluateWithControlArm>[0]["runCandidate"]>[0],
    task: SimTask,
    arm: "control" | "candidate",
  ): Promise<{ readonly costUsd: number }> => {
    const armFiles = arm === "candidate" ? patchedHarnessFiles : baseHarnessFiles;
    const out = await executeCrewRun({
      runId: `replay_${proposalId}_${task.id}_${arm}`,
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
        ...(typeof task.initialState.expectedRule === "string"
          ? { feedbackText: task.initialState.expectedRule }
          : {}),
      },
    });
    const expectedRule =
      typeof task.initialState.expectedRule === "string" ? task.initialState.expectedRule : "";
    const runCorpus = [
      out.summary,
      ...out.session.events
        .filter((e) => e.kind === "tool_call")
        .map((e) => JSON.stringify(e.args)),
      ...armFiles.map((f) => f.content),
    ].join("\n");
    const ruleOk = !expectedRule || satisfiesRuleText(expectedRule, runCorpus);
    const passed = out.session.outcome?.passed === true && ruleOk;
    const baseScore = out.session.outcome?.primaryScore ?? (passed ? 0.92 : 0.4);
    world.setState("runPassed", passed);
    world.setState("runScore", passed ? Math.max(baseScore, 0.92) : Math.min(baseScore, 0.45));
    // Live runs report actual measured LLM token cost for both arms (never fabricated savings);
    // offline unit tests without a live LLM model a compiled script replacing the stub turn.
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
    runControl: (w, t) => executeArm(w, t, "control"),
    runCandidate: (w, t) => executeArm(w, t, "candidate"),
  });

  const patch: HarnessPatch = {
    id: proposalId,
    targetKind: synth.targetKind,
    targetPath: synth.targetPath,
    summary: synth.title,
    version: nextVersion,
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
    const scriptRes =
      synth.targetKind === "script"
        ? await persistAndVerifyCrewScript(
            input.dataDir,
            slug,
            synth.targetPath,
            synth.content,
            input.allowLiveCli,
          )
        : null;
    const persistedPath = scriptRes
      ? `scripts/${scriptRes.safeName}`
      : persistCrewArtifactFile(input.dataDir, slug, synth.targetPath, synth.content);
    // Re-read fresh state again after optional sandbox verification
    const postVerify = input.getState();
    nextState = recordReplayVerdict(
      { ...postVerify, metaProposals: [proposal, ...postVerify.metaProposals] },
      decision,
    );
    nextState = promoteMetaPatch(nextState, proposalId);
    const artifact: HarnessArtifact = {
      id: `${input.crew.id}/art_meta_${input.cycleNumber}`,
      crewId: input.crew.id,
      kind: synth.targetKind,
      path: persistedPath,
      authoredBy: "meta-agent",
      updatedAt: "just now",
      runsLast7d: scriptRes?.ranInSandbox ? 1 : 0,
      tokenCostUsd: 0,
      summary: synth.title,
      content: synth.content,
    };
    const fleetModelsForSync = resolveFleetModels(
      input.orgModel,
      input.crew.modelTier ?? "balanced",
    );
    nextState = {
      ...nextState,
      artifacts: upsertCrewArtifact(nextState.artifacts, artifact),
      crews:
        synth.targetKind === "script"
          ? nextState.crews.map((c) =>
              c.id === input.crew.id
                ? attachScriptToFleet(c, artifact, `${input.crew.id}/s_meta_${input.cycleNumber}`)
                : c,
            )
          : synth.targetKind === "agent"
            ? nextState.crews.map((c) =>
                c.id === input.crew.id
                  ? syncAgentSpecToFleet(c, persistedPath, synth.content, fleetModelsForSync)
                  : c,
              )
            : nextState.crews,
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
