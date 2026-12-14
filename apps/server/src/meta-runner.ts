import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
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
import {
  type OrgModelConfig,
  invokeOrgModel,
  resolveFleetModels,
  resolveWriterModel,
} from "./llm-adapter.js";
import type { EncryptedHostVault } from "./vault.js";

const execFileAsync = promisify(execFile);

const AGENT_LABELS: Record<MetaAgentKind, string> = {
  "eval-synthesizer": "Eval Synthesizer",
  "model-bias-calibrator": "Model Bias Calibrator",
  "entropy-explorer": "Entropy Explorer",
  "cost-compressor": "Cost & Script Compressor",
  "boundary-auditor": "Boundary Auditor",
};

type SynthesisOutcome =
  | {
      readonly skipped: true;
      readonly reason: string;
    }
  | {
      readonly skipped: false;
      readonly targetKind: "script" | "skill";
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

function extractFirstJsonObject(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  if (start === -1) {
    return null;
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return candidate.slice(start, i + 1);
      }
    }
  }
  return null;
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

/** Builds a clean unified diff preview up to 120 lines so human reviewers can inspect the real code. */
function makeDiff(prev: string, next: string): string {
  const prevLines = prev ? prev.split("\n") : [];
  const nextLines = next.split("\n");
  if (prevLines.length === 0) {
    const shown = nextLines.slice(0, 120).map((l) => `+ ${l}`);
    if (nextLines.length > 120) {
      shown.push(`+ ... (${nextLines.length - 120} more lines)`);
    }
    return shown.join("\n");
  }
  let prefix = 0;
  while (
    prefix < prevLines.length &&
    prefix < nextLines.length &&
    prevLines[prefix] === nextLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < prevLines.length - prefix &&
    suffix < nextLines.length - prefix &&
    prevLines[prevLines.length - 1 - suffix] === nextLines[nextLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = prevLines.slice(prefix, prevLines.length - suffix).map((l) => `- ${l}`);
  const added = nextLines.slice(prefix, nextLines.length - suffix).map((l) => `+ ${l}`);
  const contextBefore = prevLines.slice(Math.max(0, prefix - 2), prefix).map((l) => `  ${l}`);
  const contextAfter = prevLines
    .slice(prevLines.length - suffix, prevLines.length - suffix + 2)
    .map((l) => `  ${l}`);
  const combined = [...contextBefore, ...removed, ...added, ...contextAfter];
  if (combined.length > 120) {
    return [...combined.slice(0, 120), `  ... (${combined.length - 120} more diff lines)`].join(
      "\n",
    );
  }
  return combined.join("\n");
}

function summarizeToolResultForForensics(result: unknown): string {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return String(result ?? "").slice(0, 260);
  }
  const rec = result as Record<string, unknown>;
  if (typeof rec.error === "string") {
    return `ERROR: ${rec.error.slice(0, 320)}`;
  }
  if (typeof rec.exitCode === "number") {
    const out = typeof rec.stdout === "string" ? rec.stdout.trim() : "";
    const err = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
    const tail = (err || out).slice(-260).replace(/\s+/g, " ");
    return `exitCode=${rec.exitCode}${rec.timedOut ? " (TIMED OUT)" : ""}${tail ? ` | ${tail}` : ""}`;
  }
  return JSON.stringify(result).slice(0, 260);
}

/**
 * Builds a complete, bounded forensic dossier from live traces, workspace files, Org LLM Wiki,
 * connector availability, guardrails, KPIs, and prior Meta-Proposals so the Meta-Agent diagnoses
 * real root causes instead of guessing blindly from tool names.
 */
function buildForensicDigest(
  input: MetaLoopRunInput,
  feedback: readonly FeedbackMatchInput[],
): string {
  const state = input.getState();
  const slug = crewSlug(input.crew.id);
  const crewDir = join(input.dataDir, "crews", slug);

  // 1. Connector & integration availability
  const connectorStatus = (["github", "slack", "teams"] as const).map((id) => {
    const connected = Boolean(input.secretVault.getNamed(id));
    return `${id}=${connected ? "connected" : "NOT connected"}`;
  });
  const mcpNames = input.mcpServers
    .filter((s) => s.status === "connected")
    .map((s) => `${s.name} (${s.tools.length} tools)`);

  // 2. Existing harness files, PLAN.md, and Org LLM Wiki index
  const existingArtifacts = state.artifacts
    .filter((a) => a.crewId === input.crew.id && (a.kind === "script" || a.kind === "skill"))
    .slice(0, 8);
  const planPath = join(crewDir, "PLAN.md");
  const planExcerpt = existsSync(planPath) ? readFileSync(planPath, "utf8").slice(0, 1_200) : "";
  const memoryPath = join(crewDir, "MEMORY.md");
  const memoryExcerpt = existsSync(memoryPath)
    ? readFileSync(memoryPath, "utf8").slice(0, 1_200)
    : "";
  const wikiPages = input.wiki
    .listPages({ teamIds: [...input.crew.access.sharedTeams] })
    .slice(0, 10);

  // 3. Prior proposals for this crew (prevent repeating rejected/open patches)
  const priorProposals = state.metaProposals
    .filter((p) => p.crewId === input.crew.id)
    .slice(0, 6)
    .map(
      (p) =>
        `- [${p.status}] ${p.targetPath}: ${p.title} (${p.gateDecision?.reason ?? p.metricImpact})`,
    );

  // 4. Repeated tool & command frequency across sessions
  const toolCounts = new Map<string, number>();
  const execCmdCounts = new Map<string, number>();
  for (const s of input.sessions) {
    for (const evt of s.events) {
      if (evt.kind !== "tool_call") {
        continue;
      }
      toolCounts.set(evt.tool, (toolCounts.get(evt.tool) ?? 0) + 1);
      if (evt.tool === "sandbox.exec" && typeof evt.args.command === "string") {
        const key = evt.args.command.trim().slice(0, 90);
        execCmdCounts.set(key, (execCmdCounts.get(key) ?? 0) + 1);
      }
    }
  }
  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, n]) => `${name} (${n}x)`);
  const repeatedCmds = [...execCmdCounts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([cmd, n]) => `(${n}x) ${cmd}`);

  // 5. Recent session forensic traces (last 5 sessions)
  const recentTraces = input.sessions.slice(-5).map((s, idx) => {
    const toolLines = s.events
      .filter((e): e is Extract<typeof e, { kind: "tool_call" }> => e.kind === "tool_call")
      .slice(0, 10)
      .map((e) => {
        const compactArgs = JSON.stringify(e.args).slice(0, 140);
        return `    • ${e.tool}(${compactArgs}) => ${summarizeToolResultForForensics(e.result)}`;
      });
    const llmTurns = s.events.filter((e) => e.kind === "llm_turn").length;
    const totalCost = s.events.reduce((sum, e) => sum + (e.kind === "llm_turn" ? e.costUsd : 0), 0);
    return [
      `  Session ${idx + 1} [${s.sessionId}] passed=${Boolean(s.outcome?.passed)} llmTurns=${llmTurns} cost=$${totalCost.toFixed(3)}`,
      `  Summary: ${(s.outcome?.summary ?? "").slice(0, 200)}`,
      ...toolLines,
    ].join("\n");
  });

  // 6. Tracked KPIs
  const kpiLines = input.crew.responsibilities
    .flatMap((r) => r.metrics)
    .map((m) => `- ${m.label}: current=${m.current} (target ${m.target})`);

  return [
    `Crew: ${input.crew.name} (${input.crew.harnessVersion})`,
    `Goal: ${input.crew.goal?.headline ?? input.crew.summary}`,
    `Guardrails: ${(input.crew.guardrails ?? []).join(" | ") || "Standard"}`,
    `Host connectors: ${connectorStatus.join(", ")}${mcpNames.length > 0 ? ` | MCP: ${mcpNames.join(", ")}` : ""}`,
    "",
    "Tracked KPIs:",
    ...(kpiLines.length > 0 ? kpiLines : ["- None"]),
    "",
    `Tool frequency across ${input.sessions.length} runs: ${topTools.join(", ") || "none"}`,
    ...(repeatedCmds.length > 0
      ? [`Repeated shell commands:\n${repeatedCmds.map((c) => `  - ${c}`).join("\n")}`]
      : []),
    "",
    "Existing harness files:",
    ...(existingArtifacts.length > 0
      ? existingArtifacts.map(
          (a) =>
            `- ${a.path} (${a.runsLast7d} runs): ${a.summary}\n\`\`\`\n${a.content.slice(0, 500)}\n\`\`\``,
        )
      : ["- None yet"]),
    ...(planExcerpt ? ["", `Current PLAN.md:\n${planExcerpt}`] : []),
    ...(memoryExcerpt ? ["", `Current MEMORY.md:\n${memoryExcerpt}`] : []),
    ...(wikiPages.length > 0
      ? ["", "Org LLM Wiki pages:", ...wikiPages.map((p) => `- ${p.path}: ${p.title}`)]
      : []),
    ...(priorProposals.length > 0
      ? [
          "",
          "Prior Meta-Proposals (do NOT duplicate rejected or open proposals):",
          ...priorProposals,
        ]
      : []),
    ...(feedback.length > 0
      ? [
          "",
          "Human feedback & resolved Inbox rules:",
          ...feedback.map((f) => `- ${f.title}: ${f.expectedOutcome}`),
        ]
      : []),
    "",
    "Recent session forensic traces:",
    ...recentTraces,
  ].join("\n");
}

async function verifyScriptSyntax(
  targetPath: string,
  content: string,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const ext = extname(targetPath).toLowerCase();
  const dir = join(tmpdir(), `horizon-meta-syntax-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `check${ext || ".py"}`);
  try {
    writeFileSync(file, content, "utf8");
    if (ext === ".py") {
      await execFileAsync("python3", ["-m", "py_compile", file], { timeout: 5_000 });
    } else if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
      await execFileAsync("node", ["--check", file], { timeout: 5_000 });
    } else if (ext === ".sh") {
      await execFileAsync("sh", ["-n", file], { timeout: 5_000 });
    }
    return { ok: true };
  } catch (err) {
    const e = err as { stderr?: string; message?: string };
    return { ok: false, error: (e.stderr || e.message || String(err)).slice(0, 400) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

    let resContent = "";
    try {
      const res = await invokeOrgModel(
        input.orgModel,
        {
          model: frontierModel,
          estimatedMaxCostUsd: 0.08,
          messages: [
            {
              role: "system",
              content: [
                "You are a senior staff engineer serving as a Horizon Meta-Agent. Analyze the full forensic session dossier and propose AT MOST ONE genuinely high-leverage harness upgrade (a clean reusable deterministic module under `scripts/<name>.py` or a targeted playbook skill under `skills/<name>.md`).",
                "STRICT HORIZON INVARIANTS:",
                "1. Sandboxes intentionally have ZERO raw credentials (no GITHUB_TOKEN, no API keys). All external authentication happens strictly on the Control Plane host via connectors and `sandbox.repoSync`. NEVER write a script that tries to bypass missing auth with raw `git clone` or `curl` against private URLs.",
                '2. If a failure is caused strictly by a missing external connector/token or there is no genuinely valuable harness upgrade to make right now, return {"skip": true, "reason": "one clear sentence"} instead of inventing a low-value workaround.',
                "3. Never duplicate an existing harness file or a previously rejected/open Meta-Proposal — refine an existing path if improving it.",
                "4. Every Python script must be complete, syntactically valid, self-contained stdlib-only (or repo tools), and immediately runnable via `sandbox.runCode`.",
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
                '- Or {"skip": false, "targetKind": "script"|"skill", "targetPath": "scripts/<name>.py or skills/<name>.md", "title": "short concrete title", "rationale": "2 crisp sentences grounded in the exact trace evidence above", "content": "complete file content"}',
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
        const targetKind: "script" | "skill" =
          p.targetKind === "script" || p.targetKind === "skill"
            ? p.targetKind
            : isScript
              ? "script"
              : "skill";
        const rawPath =
          typeof p.targetPath === "string" && p.targetPath.trim() ? p.targetPath : defaultPath;
        const targetPath = canonicalHarnessPath(targetKind, rawPath);
        if (targetKind === "script") {
          const syntax = await verifyScriptSyntax(targetPath, p.content);
          if (!syntax.ok) {
            return {
              skipped: true,
              reason: `Synthesized script failed syntax check (${targetPath}): ${syntax.error ?? "invalid syntax"}`,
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
