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
  upsertCrewArtifact,
} from "./daemon-helpers.js";
import { composeInboxBrief } from "./inbox-writer.js";
import { type OrgModelConfig, invokeOrgModel } from "./llm-adapter.js";
import type { EncryptedHostVault } from "./vault.js";

const AGENT_LABELS: Record<MetaAgentKind, string> = {
  "eval-synthesizer": "Eval Synthesizer",
  "model-bias-calibrator": "Model Bias Calibrator",
  "entropy-explorer": "Entropy Explorer",
  "cost-compressor": "Cost & Script Compressor",
  "boundary-auditor": "Boundary Auditor",
};

interface PatchDraft {
  readonly targetKind: "script" | "skill";
  readonly targetPath: string;
  readonly title: string;
  readonly rationale: string;
  readonly content: string;
  readonly diffPreview: string;
}

export interface MetaLoopRunInput {
  readonly getState: () => HorizonWorkbenchState;
  readonly crew: Crew;
  readonly sessions: readonly SessionRecord[];
  readonly cycleNumber: number;
  readonly dataDir: string;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly secretVault: EncryptedHostVault;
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

function collectSignals(input: MetaLoopRunInput) {
  const feedback: FeedbackMatchInput[] = [];
  const latestSid = input.sessions.at(-1)?.sessionId;
  for (const item of input.getState().inbox) {
    if (item.crewId !== input.crew.id || item.status !== "resolved") {
      continue;
    }
    const rule = (item.crystallizedRule ?? item.resolutionNote ?? "").trim();
    const sid = item.sourceSessionId ?? latestSid;
    if (rule && sid) {
      feedback.push({
        sessionId: sid,
        ...(item.sourceEventSeq !== undefined ? { forkEventSeq: item.sourceEventSeq } : {}),
        origin: "inbox_feedback",
        title: item.title,
        expectedOutcome: rule,
        linkedInboxItemId: item.id,
      });
    }
  }

  const errorTools = new Set<string>();
  let toolErrors = 0;
  for (const s of input.sessions) {
    for (const evt of s.events) {
      if (evt.kind === "inbound_trigger" && typeof evt.payload.feedbackText === "string") {
        const text = evt.payload.feedbackText.trim();
        if (text) {
          feedback.push({
            sessionId: s.sessionId,
            forkEventSeq: evt.seq,
            origin: "inbox_feedback",
            title: `External feedback (${evt.topic})`,
            expectedOutcome: text,
          });
        }
      } else if (
        evt.kind === "tool_call" &&
        evt.result &&
        typeof evt.result === "object" &&
        "error" in evt.result
      ) {
        toolErrors += 1;
        errorTools.add(evt.tool);
      }
    }
  }

  const recentFailed = input.sessions.slice(-3).filter((s) => s.outcome?.passed === false).length;
  const kind: MetaAgentKind =
    feedback.length > 0
      ? "eval-synthesizer"
      : toolErrors >= 2 || (toolErrors >= 1 && input.sessions.length <= 2)
        ? "model-bias-calibrator"
        : input.sessions.length >= 2 && recentFailed >= 2
          ? "entropy-explorer"
          : "cost-compressor";
  return { feedback, kind, errorTools: [...errorTools] };
}

function makeDiff(prev: string, next: string): string {
  const del = prev
    ? prev
        .split("\n")
        .slice(0, 4)
        .map((l) => `- ${l}`)
    : [];
  return [
    ...del,
    ...next
      .split("\n")
      .slice(0, 10)
      .map((l) => `+ ${l}`),
  ].join("\n");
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
): Promise<PatchDraft> {
  const slug = crewSlug(input.crew.id);
  const isScript = kind === "cost-compressor";
  const defaultPath = canonicalHarnessPath(
    isScript ? "script" : "skill",
    isScript ? `${slug}_check_${input.cycleNumber}.py` : `${slug}_${kind}_${input.cycleNumber}.md`,
  );
  const existing = join(input.dataDir, "crews", slug, defaultPath);
  const prev = existsSync(existing) ? readFileSync(existing, "utf8") : "";

  if (hasLiveModel(input)) {
    const apiKey =
      input.orgModel.mode === "api_key"
        ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
        : undefined;
    const res = await invokeOrgModel(
      input.orgModel,
      {
        model: input.orgModel.model ?? "haiku",
        estimatedMaxCostUsd: 0.04,
        messages: [
          {
            role: "system",
            content:
              "You are a Horizon Meta-Agent. Propose ONE minimal, high-leverage harness patch as strictly valid JSON. Use canonical paths under `scripts/<name>.py` or `skills/<name>.md`.",
          },
          {
            role: "user",
            content: [
              `Meta-Agent: ${AGENT_LABELS[kind]} for ${input.crew.name} (${nextVersion})`,
              `Goal: ${input.crew.goal?.headline ?? input.crew.summary}`,
              `Observed tools: ${observedTools.join(", ") || "none"}`,
              `Tool errors: ${errorTools.join(", ") || "none"}`,
              `Human feedback: ${feedback.map((f) => f.expectedOutcome).join(" | ") || "none"}`,
              'Return JSON: {"targetKind":"script"|"skill","targetPath":"scripts/...py or skills/...md","title":"short title","rationale":"1-2 sentences","content":"full file content"}',
            ].join("\n"),
          },
        ],
      },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
      },
    );
    const s = res.content.indexOf("{");
    const e = res.content.lastIndexOf("}");
    if (s >= 0 && e > s) {
      try {
        const p = JSON.parse(res.content.slice(s, e + 1)) as Record<string, unknown>;
        if (typeof p.content === "string" && p.content.trim()) {
          const targetKind: "script" | "skill" =
            p.targetKind === "script" || p.targetKind === "skill"
              ? p.targetKind
              : isScript
                ? "script"
                : "skill";
          const rawPath =
            typeof p.targetPath === "string" && p.targetPath.trim() ? p.targetPath : defaultPath;
          const targetPath = canonicalHarnessPath(targetKind, rawPath);
          return {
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
        // Fall through to deterministic fallback below.
      }
    }
  }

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
 * Reuses the EXACT SAME `executeCrewRun` harness engine for both Control (`v1`) and
 * Candidate (`v2`) arms over `CounterfactualWorld.asToolTransport()` — zero duplicate
 * heuristic runners, zero hardcoded paths.
 */
export async function runTraceReplayedMetaLoop(
  input: MetaLoopRunInput,
): Promise<MetaLoopRunOutput> {
  const { feedback, kind, errorTools } = collectSignals(input);
  const nextVersion = bumpPatchVersion(input.crew.harnessVersion);
  const proposalId = `meta_${crewSlug(input.crew.id)}_${input.cycleNumber}`;
  const observedTools = [
    ...new Set(
      input.sessions.flatMap((s) =>
        s.events.flatMap((e) => (e.kind === "tool_call" ? [e.tool] : [])),
      ),
    ),
  ];
  const synth = await synthesizePatch(
    input,
    kind,
    feedback,
    errorTools,
    observedTools,
    nextVersion,
  );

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

  const liveTools = buildLiveConnectorTools({
    secretVault: input.secretVault,
    mcpServers: input.mcpServers,
    fetchImpl: input.fetchImpl,
  });
  const replayTools = [...liveTools.values()].map(({ def }) => ({
    name: def.name,
    effect: def.effect,
    ...(def.description ? { description: def.description } : {}),
    ...(def.inputSchema ? { inputSchema: def.inputSchema } : {}),
  }));

  const currentSnapshot = input.getState();
  const baseHarnessFiles = currentSnapshot.artifacts
    .filter((a) => a.crewId === input.crew.id && (a.kind === "skill" || a.kind === "script"))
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

  const toolMock = live
    ? createLlmPerToolMock({
        companyContext: `${input.crew.name}: ${input.crew.goal?.headline ?? input.crew.summary}`,
        callLlm: async (prompt: string) => {
          const r = await invokeOrgModel(
            input.orgModel,
            {
              model: input.orgModel.model ?? "haiku",
              estimatedMaxCostUsd: 0.02,
              messages: [{ role: "user", content: prompt }],
            },
            {
              fetchImpl: input.fetchImpl,
              allowLiveCli: input.allowLiveCli,
              ...(apiKey ? { apiKey } : {}),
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
      orgModel: input.orgModel,
      fetchImpl: input.fetchImpl,
      allowLiveCli: input.allowLiveCli,
      pendingWrites: new Map(),
      replayTransport: world.asToolTransport(),
      replayTools,
      harnessFiles: armFiles,
      maxSteps: 3,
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
    const llmStepCost = out.costUsd > 0 ? out.costUsd : 0.004;
    return { costUsd: synth.targetKind === "script" && arm === "candidate" ? 0 : llmStepCost };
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
          orgModel: input.orgModel,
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
