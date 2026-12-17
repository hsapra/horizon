import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  type ArtifactKind,
  type Crew,
  type FleetProgramTrigger,
  type HarnessArtifact,
  type HorizonWorkbenchState,
  type MetaProposal,
  type ModelRoute,
  type PatchTargetKind,
  type ResponsibilityMetric,
  type SessionRecord,
  findUniqueMetaProposal,
  metricProgress,
  parseAgentHarnessSpec,
  parseFleetTopologyJson,
  promoteMetaPatch,
  rollbackMetaPatch,
} from "@horizon/core";
import { readFleetTopology, syncCrewFleetFromTopology } from "./fleet-topology-store.js";
import { type OrgModelConfig, resolveFleetModels } from "./llm-adapter.js";

const execFileAsync = promisify(execFile);

export interface EmpiricalCrewSummary {
  readonly runsCompleted: number;
  readonly passedRuns: number;
  readonly passRatePct: number;
  readonly scriptRatioPct: number;
  readonly medianDurationSec: number;
  readonly toolObservations: number;
  readonly durationSeries: readonly number[];
  readonly passRateSeries: readonly number[];
  readonly scriptRatioSeries: readonly number[];
  readonly scriptRatioTimestamps: readonly number[];
}

export function crewSlug(crewId: string): string {
  return crewId.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "") || "crew";
}

export function bumpPatchVersion(version: string): string {
  const [major, minor, patch] = version.replace(/^v/, "").split(".").map(Number);
  return `v${major ?? 1}.${minor ?? 0}.${(patch ?? 0) + 1}`;
}

export function upsertCrewArtifact(
  artifacts: readonly HarnessArtifact[],
  artifact: HarnessArtifact,
): readonly HarnessArtifact[] {
  return [
    artifact,
    ...artifacts.filter((a) => !(a.crewId === artifact.crewId && a.path === artifact.path)),
  ];
}

export function syncAgentSpecToFleet(
  crew: Crew,
  path: string,
  content: string,
  fleetModels: { readonly lead: string; readonly specialist: string; readonly fast: string },
): Crew {
  if (!crew.fleet) {
    return crew;
  }
  const spec = parseAgentHarnessSpec(path, content);
  if (spec.isLead || spec.isVerifier) {
    return crew;
  }
  const agentId = `${crew.id}/agent_${spec.slug}`;
  const model = fleetModels[spec.tier];
  const matches = (a: { readonly id: string; readonly name: string }): boolean =>
    a.id === agentId || a.name.trim().toLowerCase() === spec.name.trim().toLowerCase();

  if (spec.status === "retired") {
    return {
      ...crew,
      fleet: {
        ...crew.fleet,
        agents: crew.fleet.agents.filter((a) => !matches(a)),
      },
    };
  }
  const existing = crew.fleet.agents.find(matches);
  const nextAgents = existing
    ? crew.fleet.agents.map((a) =>
        matches(a) ? { ...a, name: spec.name, role: spec.role, model } : a,
      )
    : [
        ...crew.fleet.agents,
        {
          id: agentId,
          name: spec.name,
          role: spec.role,
          model,
          costPerRunUsd: 0,
        },
      ];
  return {
    ...crew,
    fleet: {
      ...crew.fleet,
      agents: nextAgents,
    },
  };
}

export function attachScriptToFleet(
  crew: Crew,
  artifact: HarnessArtifact,
  scriptId: string,
  programSpec?: {
    readonly triggers?: readonly FleetProgramTrigger[];
    readonly pinnedAllowedTools?: readonly string[];
    readonly description?: string;
  },
): Crew {
  if (!crew.fleet) {
    return crew;
  }
  const versionHash = artifact.content
    ? createHash("sha256").update(artifact.content).digest("hex")
    : undefined;
  const triggers =
    programSpec?.triggers && programSpec.triggers.length > 0 ? programSpec.triggers : undefined;
  const pinnedAllowedTools = programSpec?.pinnedAllowedTools;
  const description = programSpec?.description || artifact.summary;
  const exists = crew.fleet.scripts.some((s) => s.path === artifact.path);
  return {
    ...crew,
    fleet: {
      ...crew.fleet,
      scripts: exists
        ? crew.fleet.scripts.map((s) =>
            s.path === artifact.path
              ? {
                  ...s,
                  kind: "program" as const,
                  ...(description ? { description } : {}),
                  ...(versionHash ? { versionHash } : {}),
                  ...(triggers ? { triggers } : {}),
                  ...(pinnedAllowedTools ? { pinnedAllowedTools } : {}),
                }
              : s,
          )
        : [
            ...crew.fleet.scripts,
            {
              id: scriptId,
              path: artifact.path,
              runsLast7d: artifact.runsLast7d,
              kind: "program" as const,
              ...(description ? { description } : {}),
              ...(versionHash ? { versionHash } : {}),
              ...(triggers ? { triggers } : {}),
              ...(pinnedAllowedTools ? { pinnedAllowedTools } : {}),
            },
          ],
    },
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const midVal = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) {
    return Number(midVal.toFixed(1));
  }
  const prevVal = sorted[mid - 1] ?? midVal;
  return Number(((prevVal + midVal) / 2).toFixed(1));
}

export function summarizeEmpiricalSessions(
  sessions: readonly SessionRecord[],
): EmpiricalCrewSummary {
  const runsCompleted = sessions.length;
  let passedRuns = 0;
  let scriptEvents = 0;
  let totalDecisionEvents = 0;
  let toolObservations = 0;
  const durationSeries: number[] = [];
  const passRateSeries: number[] = [];
  const scriptRatioSeries: number[] = [];
  const scriptRatioTimestamps: number[] = [];

  for (let i = 0; i < sessions.length; i += 1) {
    const s = sessions[i];
    if (!s) {
      continue;
    }
    if (s.outcome?.passed) {
      passedRuns += 1;
    }
    let lastAtMs = s.startedAtMs;
    let sessionLlmTurns = 0;
    let sessionScriptDecisions = 0;
    for (const evt of s.events) {
      if (evt.atMs > lastAtMs) {
        lastAtMs = evt.atMs;
      }
      if (evt.kind === "tool_call") {
        toolObservations += 1;
      } else if (evt.kind === "llm_turn") {
        sessionLlmTurns += 1;
      } else if (evt.kind === "decision") {
        totalDecisionEvents += 1;
        if (evt.plane === "script") {
          sessionScriptDecisions += 1;
        }
      }
    }
    if (sessionLlmTurns === 0) {
      scriptEvents += sessionScriptDecisions;
    }
    const durSec = Number((Math.max(0, lastAtMs - s.startedAtMs) / 1000).toFixed(1));
    durationSeries.push(durSec);
    passRateSeries.push(Math.round((passedRuns / (i + 1)) * 100));
    scriptRatioSeries.push(
      totalDecisionEvents > 0 ? Math.round((scriptEvents / totalDecisionEvents) * 100) : 0,
    );
    scriptRatioTimestamps.push(s.startedAtMs);
  }

  return {
    runsCompleted,
    passedRuns,
    passRatePct: runsCompleted > 0 ? Math.round((passedRuns / runsCompleted) * 100) : 0,
    scriptRatioPct:
      totalDecisionEvents > 0 ? Math.round((scriptEvents / totalDecisionEvents) * 100) : 0,
    medianDurationSec: median(durationSeries),
    toolObservations,
    durationSeries: durationSeries.slice(-28),
    passRateSeries: passRateSeries.slice(-28),
    scriptRatioSeries: scriptRatioSeries.slice(-14),
    scriptRatioTimestamps: scriptRatioTimestamps.slice(-14),
  };
}

function matchKpiReading(
  metricLabel: string,
  readings: NonNullable<NonNullable<SessionRecord["outcome"]>["kpiReadings"]>,
): { readonly value: number; readonly display?: string; readonly evidence: string } | undefined {
  const target = metricLabel.trim().toLowerCase();
  for (const [k, v] of Object.entries(readings)) {
    const norm = k.trim().toLowerCase();
    if (norm && norm === target && Number.isFinite(v.value) && v.evidence?.trim()) {
      return v;
    }
  }
  return undefined;
}

function updateMetricFromTraces(
  metric: ResponsibilityMetric,
  stats: EmpiricalCrewSummary,
  sessions: readonly SessionRecord[],
): ResponsibilityMetric {
  if (stats.runsCompleted === 0) {
    return { ...metric, current: "—", delta: "no runs yet" };
  }
  const recentSessions = sessions.slice(-28);
  const groundedPoints = sessions
    .flatMap((s) => {
      if (s.mode !== "live" || s.scope !== "service" || s.fork) return [];
      const reading = s.outcome?.kpiReadings
        ? matchKpiReading(metric.label, s.outcome.kpiReadings)
        : undefined;
      if (!reading) {
        return [];
      }
      return [
        {
          value: reading.value,
          display: reading.display,
          note: reading.evidence || s.outcome?.summary || "Measured during run.",
          sessionId: s.sessionId,
        },
      ];
    })
    .slice(-28);

  const delta = `${stats.runsCompleted} runs · ${stats.toolObservations} tool calls · ${stats.medianDurationSec}s median`;
  const { seriesStart: _s, seriesEnd: _e, ...rest } = metric;

  if (groundedPoints.length > 0) {
    const latest = groundedPoints.at(-1);
    return {
      ...rest,
      current: latest?.display ?? String(latest?.value ?? "—"),
      delta,
      status: metricProgress(metric.target, latest?.value) === 1 ? "on_track" : "watch",
      series: groundedPoints.map((p) => p.value),
      seriesNotes: groundedPoints.map((p) => p.note),
      seriesSessionIds: groundedPoints.map((p) => p.sessionId),
    };
  }

  const runNotes = recentSessions.map((s) => s.outcome?.summary ?? "Completed run.");
  const runIds = recentSessions.map((s) => s.sessionId);

  // Never fabricate domain KPI values or charts from internal run-counter/crash-rate stats.
  // A KPI stays unmeasured until the crew directly observes and reports a grounded `kpiReadings` entry.
  const { series: _oldSeries, ...withoutSeries } = rest;
  return {
    ...withoutSeries,
    current: "—",
    delta: `${stats.runsCompleted} ${stats.runsCompleted === 1 ? "run" : "runs"} · unmeasured (waiting for first grounded reading)`,
    // Unmeasured business KPIs must NEVER be marked "on_track" from execution pass rate alone.
    status: "watch",
    seriesNotes: runNotes,
    seriesSessionIds: runIds,
  };
}

/**
 * Derives live crew KPIs, script ratio, spend, and sparkline series strictly
 * from recorded `SessionRecord` traces — never synthetic per-tick stepping.
 */
export function applyEmpiricalCrewMetrics(
  crew: Crew,
  sessions: readonly SessionRecord[],
  costUsd: number,
  latestSummary: string,
  nextStep?: string,
  spentDate?: string,
  authoritativeSpentTodayUsd?: number,
): Crew {
  const baseSpent =
    spentDate && crew.spentDate && crew.spentDate !== spentDate ? 0 : (crew.spentTodayUsd ?? 0);
  const spentTodayUsd =
    typeof authoritativeSpentTodayUsd === "number" && Number.isFinite(authoritativeSpentTodayUsd)
      ? Number(authoritativeSpentTodayUsd.toFixed(4))
      : Number((baseSpent + costUsd).toFixed(4));
  const stats = summarizeEmpiricalSessions(sessions);
  const updatedResponsibilities = crew.responsibilities.map((r, idx) => ({
    ...r,
    deterministicRatio: stats.scriptRatioPct,
    ...(idx === 0 ? { latest: { headline: latestSummary, at: "just now" } } : {}),
    metrics: r.metrics.map((m) => updateMetricFromTraces(m, stats, sessions)),
  }));
  const primaryMetric = updatedResponsibilities[0]?.metrics[0];
  const primaryCurrent = primaryMetric?.current ?? "—";
  const progress = metricProgress(primaryMetric?.target ?? "", primaryMetric?.series?.at(-1));

  return {
    ...crew,
    spentTodayUsd,
    ...(spentDate ? { spentDate } : crew.spentDate ? { spentDate: crew.spentDate } : {}),
    evalPassRate: stats.runsCompleted > 0 ? stats.passRatePct : crew.evalPassRate,
    ...(stats.runsCompleted > 0
      ? {
          codeShareHistory: stats.scriptRatioSeries,
          codeShareTimestamps: stats.scriptRatioTimestamps,
        }
      : {}),
    ...(crew.goal
      ? {
          goal: {
            ...crew.goal,
            progress,
            ...(primaryMetric ? { targetLabel: primaryMetric.target } : {}),
            currentLabel: primaryCurrent,
            secondary: `${stats.runsCompleted} ${stats.runsCompleted === 1 ? "run" : "runs"} · ${stats.scriptRatioPct}% code · $${spentTodayUsd.toFixed(2)} today`,
            progressSummary: latestSummary,
            ...(nextStep !== undefined ? { nextStep } : {}),
          },
        }
      : {}),
    responsibilities: updatedResponsibilities,
  };
}

export function recordModelRouteSpend(
  routes: readonly ModelRoute[],
  orgModel: OrgModelConfig,
  costUsd: number,
): readonly ModelRoute[] {
  if (costUsd <= 0) {
    return routes;
  }
  const modelName = `${orgModel.provider}/${orgModel.model ?? "default"}`;
  if (routes.some((r) => r.model === modelName)) {
    return routes.map((r) =>
      r.model === modelName
        ? { ...r, monthlySpendUsd: Number((r.monthlySpendUsd + costUsd).toFixed(4)) }
        : r,
    );
  }
  return [
    ...routes,
    {
      id: `route_${orgModel.provider}_${orgModel.model ?? "default"}`,
      provider: orgModel.provider,
      model: modelName,
      usage: orgModel.mode === "cli" ? "Local CLI subscription" : "API pool",
      status: "active",
      monthlySpendUsd: Number(costUsd.toFixed(4)),
    },
  ];
}

export function persistCrewArtifactFile(
  dataDir: string,
  slug: string,
  targetPath: string,
  content: string,
): string {
  const crewRoot = resolve(dataDir, "crews", slug);
  const cleanRel = targetPath
    .replace(/^\/+/, "")
    .split("/")
    .map((seg) => seg.replace(/[^a-z0-9_.-]/gi, "_").replace(/^\.+/, ""))
    .filter(Boolean)
    .join("/");
  const safeRel = cleanRel || "skills/patch.md";
  const absPath = resolve(crewRoot, safeRel);
  if (absPath !== crewRoot && !absPath.startsWith(`${crewRoot}/`)) {
    throw new Error(`Invalid artifact path: ${targetPath}`);
  }
  mkdirSync(dirname(absPath), { recursive: true });
  writeFileSync(absPath, content, "utf8");
  return safeRel;
}

export async function persistAndVerifyCrewScript(
  dataDir: string,
  slug: string,
  rawFilename: string,
  code: string,
  allowSandboxExec: boolean,
): Promise<{ readonly safeName: string; readonly ranInSandbox: boolean; readonly stdout: string }> {
  const base = rawFilename.split("/").pop() ?? "check.py";
  const cleaned = base.replace(/[^a-z0-9_.-]/gi, "_").replace(/^\.+/, "");
  const safeName = cleaned.endsWith(".py") ? cleaned : `${cleaned || "check"}.py`;
  const scriptsDir = join(dataDir, "crews", slug, "scripts");
  mkdirSync(scriptsDir, { recursive: true });
  writeFileSync(join(scriptsDir, safeName), code, "utf8");

  if (!allowSandboxExec) {
    return { safeName, ranInSandbox: false, stdout: "" };
  }
  for (const image of ["horizon-sandbox:py312-node22", "python:3.12-slim", "python:3-alpine"]) {
    try {
      await execFileAsync("docker", ["image", "inspect", image], { timeout: 1_500 });
      const { stdout } = await execFileAsync(
        "docker",
        [
          "run",
          "--rm",
          "--network=none",
          "--read-only",
          "--pids-limit=64",
          "--memory=256m",
          "--cpus=0.5",
          "-v",
          `${scriptsDir}:/scripts:ro`,
          image,
          "python3",
          `/scripts/${safeName}`,
        ],
        { timeout: 10_000, maxBuffer: 256 * 1024 },
      );
      return { safeName, ranInSandbox: true, stdout: stdout.trim().slice(0, 400) };
    } catch {
      // Never execute untrusted model code outside an isolated sandbox container.
    }
  }
  return { safeName, ranInSandbox: false, stdout: "" };
}

const HARNESS_DIRS = ["agents", "skills", "routines", "scripts", "software", "evals"] as const;

/**
 * Loads the complete harness inventory for a crew by combining non-trace `state.artifacts`
 * with persisted harness files on disk under `crews/<slug>/{fleet.json,agents,skills,routines,scripts,software,evals}`.
 * State artifacts take precedence when the same path exists in both places.
 */
export function loadCrewHarnessFiles(
  dataDir: string,
  crewId: string,
  artifacts: readonly HarnessArtifact[],
): readonly { readonly path: string; readonly content: string }[] {
  const byPath = new Map<string, string>();
  for (const a of artifacts) {
    if (a.crewId === crewId && a.kind !== "trace") {
      byPath.set(a.path, a.content);
    }
  }
  const crewRoot = join(dataDir, "crews", crewSlug(crewId));
  const topologyFile = join(crewRoot, "fleet.json");
  if (!byPath.has("fleet.json") && existsSync(topologyFile)) {
    try {
      byPath.set("fleet.json", readFileSync(topologyFile, "utf8"));
    } catch {
      // Ignore unreadable fleet.json.
    }
  }
  for (const dirName of HARNESS_DIRS) {
    const absDir = join(crewRoot, dirName);
    if (!existsSync(absDir)) {
      continue;
    }
    let entries: readonly string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.startsWith(".")) {
        continue;
      }
      const relPath = `${dirName}/${entry}`;
      if (byPath.has(relPath)) {
        continue;
      }
      const fullPath = join(absDir, entry);
      try {
        const content = readFileSync(fullPath, "utf8");
        byPath.set(relPath, content);
      } catch {
        // Skip subdirectories or unreadable files.
      }
    }
  }
  return [...byPath.entries()].map(([path, content]) => ({ path, content }));
}

export function inferTargetKindFromPath(targetPath: string): PatchTargetKind {
  const norm = targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (norm === "fleet.json") {
    return "fleet_topology";
  }
  if (norm.startsWith("agents/")) {
    return "agent";
  }
  if (norm.startsWith("scripts/") || norm.startsWith("software/")) {
    return "script";
  }
  if (norm.startsWith("routines/")) {
    return "routine";
  }
  if (norm.startsWith("evals/")) {
    return "eval";
  }
  if (norm.startsWith("policies/")) {
    return "hard_policy";
  }
  return "skill";
}

function targetKindToArtifactKind(kind: PatchTargetKind): Exclude<ArtifactKind, "trace"> {
  if (kind === "agent" || kind === "strategy_arm") {
    return "agent";
  }
  if (kind === "script") {
    return "script";
  }
  if (kind === "routine") {
    return "routine";
  }
  if (kind === "eval") {
    return "eval";
  }
  return "skill";
}

/**
 * Pure state materializer: upserts a promoted Meta-Proposal artifact into `state.artifacts`,
 * graduates promoted scripts into runnable `$0` `FleetProgram`s (pinned hash + triggers +
 * pinnedAllowedTools), and syncs `fleet.json` / `agents/*.md` into `crew.fleet`.
 */
function applyMaterializedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposal: MetaProposal;
  readonly targetKind: PatchTargetKind;
  readonly content: string;
  readonly orgModel: OrgModelConfig;
}): {
  readonly nextState: HorizonWorkbenchState;
  readonly artifact: HarnessArtifact;
} {
  const { state, proposal, targetKind, content, orgModel } = options;
  const crew = state.crews.find((c) => c.id === proposal.crewId);
  const suffix = proposal.id.replace(/[^a-z0-9]+/gi, "_");
  const artifact: HarnessArtifact = {
    id: `${proposal.crewId}/art_meta_${suffix}`,
    crewId: proposal.crewId,
    kind: targetKindToArtifactKind(targetKind),
    path: proposal.targetPath,
    authoredBy: "meta-agent",
    updatedAt: "just now",
    runsLast7d: 0,
    tokenCostUsd: 0,
    summary: proposal.title,
    content,
  };
  const fleetModels = resolveFleetModels(orgModel, crew?.modelTier ?? "balanced");
  const parsedTopology = targetKind === "fleet_topology" ? parseFleetTopologyJson(content) : null;

  const nextCrews =
    targetKind === "fleet_topology" && parsedTopology?.ok
      ? state.crews.map((c) =>
          c.id === proposal.crewId
            ? syncCrewFleetFromTopology(c, parsedTopology.topology, orgModel)
            : c,
        )
      : targetKind === "script"
        ? state.crews.map((c) =>
            c.id === proposal.crewId
              ? attachScriptToFleet(c, artifact, `${proposal.crewId}/s_meta_${suffix}`, {
                  ...(proposal.programTriggers ? { triggers: proposal.programTriggers } : {}),
                  ...(proposal.pinnedAllowedTools
                    ? { pinnedAllowedTools: proposal.pinnedAllowedTools }
                    : {}),
                  description: proposal.title,
                })
              : c,
          )
        : targetKind === "agent" || targetKind === "strategy_arm"
          ? state.crews.map((c) =>
              c.id === proposal.crewId
                ? syncAgentSpecToFleet(c, proposal.targetPath, content, fleetModels)
                : c,
            )
          : state.crews;

  let nextArtifacts = upsertCrewArtifact(state.artifacts, artifact);
  for (const [idx, comp] of (proposal.companionFiles ?? []).entries()) {
    const compKind = targetKindToArtifactKind(inferTargetKindFromPath(comp.path));
    nextArtifacts = upsertCrewArtifact(nextArtifacts, {
      id: `${proposal.crewId}/art_meta_${suffix}_c${idx}`,
      crewId: proposal.crewId,
      kind: compKind,
      path: comp.path,
      authoredBy: "meta-agent",
      updatedAt: "just now",
      runsLast7d: 0,
      tokenCostUsd: 0,
      summary: `${proposal.title} (${comp.path})`,
      content: comp.content,
    });
  }

  return {
    artifact,
    nextState: {
      ...state,
      artifacts: nextArtifacts,
      crews: nextCrews,
      ...(targetKind === "script"
        ? {
            metaProposals: state.metaProposals.map((p) =>
              p.id === proposal.id
                ? {
                    ...p,
                    previousProgram:
                      crew?.fleet?.scripts.find((s) => s.path === proposal.targetPath) ?? null,
                  }
                : p,
            ),
          }
        : {}),
    },
  };
}

/**
 * Both approval paths recheck the current version, replay verdict and file snapshots.
 * No async gap between validation and install. Replay already ran the candidate;
 * activating a script must never run it again with the live workspace mounted.
 */
export function materializePromotedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposalId: string;
  readonly dataDir: string;
  readonly orgModel: OrgModelConfig;
  readonly approval: "human" | "automatic";
}) {
  const { state, proposalId, dataDir, orgModel, approval } = options;
  const promoted = promoteMetaPatch(state, proposalId, approval);
  const proposal = promoted.metaProposals.find((p) => p.id === proposalId);
  if (promoted === state || !proposal?.proposedContent?.trim() || !proposal.targetKind) {
    return null;
  }
  const crewRoot = join(dataDir, "crews", crewSlug(proposal.crewId));
  const files = [
    {
      path: proposal.targetPath,
      content: proposal.proposedContent,
      previousContent: proposal.previousContent,
    },
    ...(proposal.companionFiles ?? []),
  ];
  if (new Set(files.map((f) => f.path)).size !== files.length) return null;
  for (const f of files) {
    // Only activate a reviewed path and the exact base used for comparison.
    if (
      f.previousContent === undefined ||
      (f.path !== "fleet.json" &&
        !/^(agents|skills|scripts|software|routines|evals|policies)\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(
          f.path,
        ))
    )
      return null;
    const dest = join(crewRoot, f.path);
    if (
      lstatSync(dirname(dest), { throwIfNoEntry: false })?.isSymbolicLink() ||
      lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()
    )
      return null;
    const current = existsSync(dest) ? readFileSync(dest, "utf8") : null;
    if (current !== f.previousContent) return null;
  }
  const result = applyMaterializedHarnessPatch({
    state: promoted,
    proposal,
    targetKind: proposal.targetKind,
    content: proposal.proposedContent,
    orgModel,
  });
  const written: typeof files = [];
  try {
    for (const f of files) {
      const dest = join(crewRoot, f.path);
      mkdirSync(dirname(dest), { recursive: true });
      written.push(f);
      writeFileSync(dest, f.content, "utf8");
    }
  } catch (error) {
    for (const f of written.reverse()) {
      const dest = join(crewRoot, f.path);
      if (typeof f.previousContent === "string") writeFileSync(dest, f.previousContent, "utf8");
      else rmSync(dest, { force: true });
    }
    throw error;
  }
  return result;
}

/**
 * True disk + state rollback for a promoted `MetaProposal` (used by both the live Reality
 * Watchdog and manual rollback): reverts `state.metaProposals` & `crew.harnessVersion`,
 * restores `previousContent` (or removes newly created files) on disk for both `targetPath`
 * and `companionFiles`, updates `state.artifacts`, and re-syncs `crew.fleet`.
 */
export function rollbackMaterializedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposalId: string;
  readonly dataDir: string;
  readonly orgModel: OrgModelConfig;
}): {
  readonly nextState: HorizonWorkbenchState;
  readonly revertedPaths: readonly string[];
} {
  const proposal = findUniqueMetaProposal(options.state, options.proposalId);
  const crew = options.state.crews.find((c) => c.id === proposal?.crewId);
  if (
    proposal?.status !== "promoted" ||
    !crew ||
    !proposal.baseVersion ||
    crew.harnessVersion !== proposal.candidateVersion ||
    proposal.previousContent === undefined
  ) {
    return { nextState: options.state, revertedPaths: [] };
  }
  const crewRoot = join(options.dataDir, "crews", crewSlug(proposal.crewId));
  const revertedPaths: string[] = [];

  const revertOneFile = (relPath: string, prev: string | null | undefined): void => {
    const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel.includes("..")) {
      return;
    }
    const full = resolve(crewRoot, cleanRel);
    const rootAbs = resolve(crewRoot);
    if (!full.startsWith(`${rootAbs}/`) && full !== rootAbs) {
      return;
    }
    if (typeof prev === "string") {
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, prev, "utf8");
    } else if (existsSync(full)) {
      rmSync(full, { force: true });
    }
    revertedPaths.push(cleanRel);
  };

  revertOneFile(proposal.targetPath, proposal.previousContent);
  for (const comp of proposal.companionFiles ?? []) {
    revertOneFile(comp.path, comp.previousContent);
  }

  let nextState = rollbackMetaPatch(options.state, proposal.id);

  // Revert/remove rolled-back artifacts in state so prompts never re-inject them
  const pathsToRevert = new Map<string, string | null | undefined>([
    [proposal.targetPath, proposal.previousContent],
    ...(proposal.companionFiles ?? []).map((c) => [c.path, c.previousContent] as const),
  ]);
  const nextArtifacts = nextState.artifacts.flatMap((art) => {
    if (art.crewId !== proposal.crewId || !pathsToRevert.has(art.path)) {
      return [art];
    }
    const prev = pathsToRevert.get(art.path);
    return typeof prev === "string" ? [{ ...art, content: prev, updatedAt: "rolled back" }] : [];
  });

  // Restore the matching registration. Without a snapshot, leave the old file unscheduled.
  const restoredTopology = readFleetTopology(crewRoot);
  const nextCrews = nextState.crews.map((c) => {
    if (c.id !== proposal.crewId) {
      return c;
    }
    let updated = c;
    if (updated.fleet && proposal.targetKind === "script") {
      const prior = proposal.previousProgram;
      const scripts = updated.fleet.scripts.filter((s) => s.path !== proposal.targetPath);
      if (
        prior &&
        prior.path === proposal.targetPath &&
        typeof proposal.previousContent === "string"
      )
        scripts.push(prior);
      updated = { ...updated, fleet: { ...updated.fleet, scripts } };
    }
    if (restoredTopology) {
      updated = syncCrewFleetFromTopology(updated, restoredTopology, options.orgModel);
    }
    return updated;
  });

  nextState = {
    ...nextState,
    artifacts: nextArtifacts,
    crews: nextCrews,
  };
  return { nextState, revertedPaths };
}
