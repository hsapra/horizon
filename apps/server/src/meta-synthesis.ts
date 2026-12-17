import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FleetProgramTrigger,
  type MetaAgentKind,
  canonicalHarnessPath,
  diffFleetTopologyWritePermissions,
  isExternalWriteTool,
  parseFleetTopologyJson,
  serializeFleetTopology,
} from "@horizon/core";
import type { FeedbackMatchInput } from "@horizon/meta";
import { type ConnectedMcpServer, DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import { crewSlug } from "./daemon-helpers.js";
import { readFleetTopology } from "./fleet-topology-store.js";
import {
  type OrgModelConfig,
  invokeOrgModel,
  resolveFleetModels,
  resolveWriterModel,
} from "./llm-adapter.js";
import { buildForensicDigest, makeDiff, verifyScriptSyntax } from "./meta-forensics.js";
import type { MetaLoopRunInput } from "./meta-runner.js";
import { normalizeProgramTriggers } from "./program-runner.js";
import { extractFirstJsonObject } from "./runner-helpers.js";

export const AGENT_LABELS: Record<MetaAgentKind, string> = {
  "eval-synthesizer": "Eval Synthesizer",
  "model-bias-calibrator": "Model Bias Calibrator",
  "entropy-explorer": "Entropy Explorer",
  "cost-compressor": "Cost & Script Compressor",
  "boundary-auditor": "Boundary Auditor",
};

export type MetaTargetKind = "agent" | "script" | "skill" | "routine" | "eval" | "fleet_topology";

export interface SynthesizedCompanionFile {
  readonly path: string;
  readonly content: string;
}

export type SynthesisOutcome =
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
      readonly companionFiles?: readonly SynthesizedCompanionFile[];
      readonly programTriggers?: readonly FleetProgramTrigger[];
      readonly pinnedAllowedTools?: readonly string[];
      readonly expandsWritePermissions?: boolean;
      readonly modifiesBudget?: boolean;
      readonly isNoOp?: boolean;
    };

/**
 * Deterministic, fail-closed classifier built strictly from real registered connector tool
 * definitions (`DEFAULT_CONNECTOR_REGISTRY`) and connected MCP server metadata.
 * Returns `true` for wildcards, registered external write tools, and unknown external tools.
 */
export function createExternalWriteToolClassifier(
  mcpServers: readonly ConnectedMcpServer[],
): (tool: string) => boolean {
  const knownEffects = new Map<string, "read" | "write">();
  for (const plugin of DEFAULT_CONNECTOR_REGISTRY.list()) {
    for (const def of plugin.createTools()) {
      knownEffects.set(def.name, def.effect);
    }
  }
  for (const srv of mcpServers) {
    for (const tool of srv.tools) {
      knownEffects.set(`mcp:${srv.id}:${tool.name}`, tool.effect);
      knownEffects.set(`mcp.${srv.id}.${tool.name}`, tool.effect);
      if (!knownEffects.has(tool.name)) {
        knownEffects.set(tool.name, tool.effect);
      }
    }
  }
  return (tool: string): boolean => {
    const trimmed = tool.trim();
    if (!trimmed || trimmed === "*" || trimmed.endsWith(".*")) {
      return true;
    }
    if (
      !isExternalWriteTool(trimmed) ||
      trimmed.startsWith("fleet.") ||
      trimmed.startsWith("agent.") ||
      trimmed.startsWith("browser.")
    ) {
      return false;
    }
    return knownEffects.get(trimmed) !== "read";
  };
}

const ALLOWED_COMPANION_PREFIXES = [
  "agents/",
  "skills/",
  "routines/",
  "scripts/",
  "software/",
  "evals/",
] as const;

async function parseCompanionFiles(
  raw: unknown,
): Promise<
  | { readonly ok: true; readonly files: readonly SynthesizedCompanionFile[] }
  | { readonly ok: false; readonly error: string }
> {
  if (!Array.isArray(raw)) {
    return { ok: true, files: [] };
  }
  const files: SynthesizedCompanionFile[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const rawPath =
      typeof rec.path === "string" ? rec.path.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
    const content = typeof rec.content === "string" ? rec.content : "";
    if (!rawPath || !content.trim() || rawPath.includes("..")) {
      continue;
    }
    if (!ALLOWED_COMPANION_PREFIXES.some((prefix) => rawPath.startsWith(prefix))) {
      continue;
    }
    if (rawPath.endsWith(".py")) {
      const syntax = await verifyScriptSyntax(rawPath, content);
      if (!syntax.ok) {
        return {
          ok: false,
          error: `Companion script ${rawPath} failed syntax check: ${syntax.error ?? "invalid syntax"}`,
        };
      }
    }
    files.push({ path: rawPath, content });
  }
  return { ok: true, files };
}

export function hasLiveModel(input: MetaLoopRunInput): boolean {
  return (
    input.allowLiveCli ||
    (input.orgModel.mode === "api_key" &&
      Boolean(input.secretVault.getNamed(`llm:${input.orgModel.provider}`)))
  );
}

export async function synthesizePatch(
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
                "You are a senior staff engineer serving as a Horizon Meta-Agent evolving BOTH the crew's persistent fleet architecture, its intelligence, AND its autonomous software (full Meta-Harness). Analyze the full forensic session dossier (3-axis Execution/Delivery/Objective score trends, per-version & per-agent outcome scorecards, persistent fleet.json topology & routes, unmet fleet.role_request signals, low-signal-research alerts, mined recurring tool patterns, idle LLM wakeup counts, OUTCOMES.jsonl real-world human/downstream feedback, BACKLOG.json durable WorkItems, and active human steering / learned rules vs harness specs) and freely choose the single highest-leverage harness upgrade across ALL six surfaces:",
                "- FLEET ARCHITECTURE — `fleet_topology` (`fleet.json` — add a new persistent specialist agent when unmet role requests or workload bottlenecks justify it, split an overloaded generalist, merge redundant roles, re-tier an agent's model (`lead`|`specialist`|`fast`), rebind `boundSkills` or read-only `allowedTools`, update deterministic `routes`, or retire an underperforming agent (`status: \"retired\"`). Size the persistent fleet organically to the crew's real workload — never artificially clamp or pad agent count. When adding a new persistent agent, you may include its `agents/<id>.md` spec in `companionFiles`.)",
                "- INTELLIGENCE — `agent` (`agents/<id>.md` — evolve a persistent agent's spec, planning/delegation/reconciliation heuristics, or verifier gates using YAML frontmatter: name, role, tier: lead|specialist|fast, status: active|retired, followed by its instructions)",
                "- INTELLIGENCE — `skill` (`skills/<name>.md` — focused domain playbook distilled from human corrections, real-world outcomes, and prior-art findings)",
                "- INTELLIGENCE — `routine` (`routines/<name>.md` — multi-step repeatable pipeline instructions distilled from human steering & winning flows)",
                "- INTELLIGENCE — `eval` (`evals/<name>.py` — standalone runnable Python regression check distilled from real mistakes, Inbox rejections, review feedback, or repeated low-signal loops; must take no required CLI args and exit 0 on pass or non-zero with a diagnostic on failure)",
                '- AUTONOMOUS SOFTWARE — `script` (`scripts/<name>.py` or `software/<name>.py` — convert recurring polling, data collection, monitoring, or validation loops into independently executable $0-LLM FleetPrograms that `import horizon_rpc; resp = horizon_rpc.call(tool, args); data = resp.get("result", resp)` (note: `horizon_rpc.call` returns `{"ok": True, "result": <tool output>}`) and emit JSON `{"status": "complete", "summary": "..."}` when quiet or `{"status": "needs_judgment", "summary": "...", "workItem": {"title": "...", "priority": 4}}` to wake an agent only when judgment is needed; specify `triggers` and read-only `pinnedAllowedTools`)',
                "STRICT HORIZON INVARIANTS:",
                "1. Sandboxes intentionally have ZERO raw credentials (no GITHUB_TOKEN, no API keys). All external authentication happens strictly on the Control Plane host via connectors, `horizon_rpc.call(...)` inside `sandbox.runCode`, and `sandbox.repoSync`. NEVER write a script that tries to bypass missing auth with raw `git clone` or `curl` against private URLs.",
                '2. If a failure is caused strictly by a missing external connector/token or there is no genuinely valuable upgrade to make right now, return {"skip": true, "reason": "one clear sentence"} instead of inventing a low-value workaround.',
                "3. Never duplicate an existing harness file or a previously rejected/open Meta-Proposal — refine an existing path if improving it, or target the next highest-leverage harness surface.",
                "4. Every Python file (`scripts/` or `evals/`) must be complete, syntactically valid, self-contained stdlib-only (plus `horizon_rpc` for Code-Mode connector scripts), and immediately runnable via `sandbox.runCode`.",
                "5. NEVER encode temporary runtime conditions — specific calendar dates/days, temporary stop-work windows, daily or monthly budget-cap pauses, or transient outages — into permanent `routines/`, `skills/`, or `agents/` files. Permanent operating instructions must remain valid across future dates and normal operating cycles.",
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
                '- Or {"skip": false, "targetKind": "fleet_topology"|"agent"|"script"|"skill"|"routine"|"eval", "targetPath": "fleet.json | agents/<id>.md | scripts/<name>.py | software/<name>.py | skills/<name>.md | routines/<name>.md | evals/<name>.py", "title": "short concrete title", "rationale": "2 crisp sentences grounded in the exact trace evidence above", "content": "complete file content", "companionFiles": [{"path": "agents/<id>.md", "content": "..."}], "triggers": [{"kind": "schedule", "intervalSec": 300}], "pinnedAllowedTools": ["connector.readTool"]}',
              ].join("\n"),
            },
          ],
        },
        {
          fetchImpl: input.fetchImpl,
          allowLiveCli: input.allowLiveCli,
          ...(apiKey ? { apiKey } : {}),
          modelOverride: frontierModel,
          expectJson: true,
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
          p.targetKind === "fleet_topology" ||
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
        let finalContent = p.content;
        const isExternalWrite = createExternalWriteToolClassifier(input.mcpServers);
        let expandsWritePermissions = false;

        if (targetKind === "fleet_topology") {
          const parsedTopo = parseFleetTopologyJson(p.content);
          if (!parsedTopo.ok) {
            return {
              skipped: true,
              reason: `Synthesized fleet.json failed validation: ${parsedTopo.error}`,
            };
          }
          const prevTopology =
            readFleetTopology(join(input.dataDir, "crews", slug)) ??
            input.crew.fleet?.topology ??
            null;
          const writeExpansions = diffFleetTopologyWritePermissions(
            prevTopology,
            parsedTopo.topology,
            isExternalWrite,
          );
          expandsWritePermissions = writeExpansions.length > 0;
          finalContent = serializeFleetTopology(parsedTopo.topology);
        }

        if (targetKind === "script" || (targetKind === "eval" && targetPath.endsWith(".py"))) {
          const syntax = await verifyScriptSyntax(targetPath, finalContent);
          if (!syntax.ok) {
            return {
              skipped: true,
              reason: `Synthesized ${targetKind} failed syntax check (${targetPath}): ${syntax.error ?? "invalid syntax"}`,
            };
          }
        }

        const companionParsed = await parseCompanionFiles(p.companionFiles);
        if (!companionParsed.ok) {
          return {
            skipped: true,
            reason: companionParsed.error,
          };
        }

        const programTriggers =
          targetKind === "script" && Array.isArray(p.triggers)
            ? normalizeProgramTriggers(p.triggers)
            : undefined;
        const pinnedAllowedTools =
          targetKind === "script" && Array.isArray(p.pinnedAllowedTools)
            ? p.pinnedAllowedTools
                .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
                .map((t) => t.trim())
            : undefined;
        if (targetKind === "script" && pinnedAllowedTools && pinnedAllowedTools.length > 0) {
          if (pinnedAllowedTools.some((t) => isExternalWrite(t))) {
            expandsWritePermissions = true;
          }
        }

        const existingArtifact = input
          .getState()
          .artifacts.find((a) => a.crewId === input.crew.id && a.path === targetPath);
        const crewDirRoot = join(input.dataDir, "crews", slug);
        const diskExisting = join(crewDirRoot, targetPath);
        const prev =
          existingArtifact?.content ??
          (existsSync(diskExisting) ? readFileSync(diskExisting, "utf8") : "");
        const prevDiskExact = existsSync(diskExisting) ? readFileSync(diskExisting, "utf8") : null;
        let allCompanionsUnchanged = true;
        for (const cf of companionParsed.files) {
          const cfPath = join(crewDirRoot, cf.path);
          const cfPrev = existsSync(cfPath) ? readFileSync(cfPath, "utf8") : null;
          if (cfPrev !== cf.content) {
            allCompanionsUnchanged = false;
          }
          if (cf.path === "fleet.json") {
            const cfTopo = parseFleetTopologyJson(cf.content);
            if (cfTopo.ok) {
              const prevTopo = readFleetTopology(crewDirRoot) ?? input.crew.fleet?.topology ?? null;
              if (
                diffFleetTopologyWritePermissions(prevTopo, cfTopo.topology, isExternalWrite)
                  .length > 0
              ) {
                expandsWritePermissions = true;
              }
            }
          }
        }
        const isNoOp = prevDiskExact === finalContent && allCompanionsUnchanged;
        const modifiesBudget =
          p.modifiesBudget === true ||
          targetPath.toLowerCase().includes("budget") ||
          targetPath.toLowerCase().includes("policy");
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
          content: finalContent,
          diffPreview: makeDiff(prev, finalContent),
          ...(companionParsed.files.length > 0 ? { companionFiles: companionParsed.files } : {}),
          ...(programTriggers ? { programTriggers } : {}),
          ...(pinnedAllowedTools && pinnedAllowedTools.length > 0 ? { pinnedAllowedTools } : {}),
          ...(expandsWritePermissions ? { expandsWritePermissions: true } : {}),
          ...(modifiesBudget ? { modifiesBudget: true } : {}),
          ...(isNoOp ? { isNoOp: true } : {}),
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
