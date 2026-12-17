import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  type ArtifactKind,
  type Crew,
  type FleetProgramTrigger,
  type HarnessArtifact,
  type HorizonWorkbenchState,
  type InboxItem,
  type MetaProposal,
  type ModelRoute,
  type PatchTargetKind,
  type ResponsibilityMetric,
  type SessionRecord,
  type WorkItem,
  parseAgentHarnessSpec,
  parseFleetTopologyJson,
  rollbackMetaPatch,
  selectActionableWorkItems,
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
                  runsLast7d: s.runsLast7d + 1,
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
    if (norm === target || norm.includes(target) || target.includes(norm)) {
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
  const groundedPoints = recentSessions.flatMap((s) => {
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
  });

  const delta = `${stats.runsCompleted} runs · ${stats.toolObservations} tool calls · ${stats.medianDurationSec}s median`;
  const { seriesStart: _s, seriesEnd: _e, ...rest } = metric;

  if (groundedPoints.length > 0) {
    const latest = groundedPoints.at(-1);
    return {
      ...rest,
      current: latest?.display ?? String(latest?.value ?? "—"),
      delta,
      status: stats.passRatePct >= 80 ? "on_track" : "watch",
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

function computePrimaryGoalProgress(metric: ResponsibilityMetric | undefined): number {
  const latestVal = metric?.series?.at(-1);
  if (latestVal === undefined || !metric) {
    return 0;
  }
  const targetMatch = metric.target.match(/[\d.]+/);
  const targetNum = targetMatch ? Number(targetMatch[0]) : Number.NaN;
  if (!Number.isFinite(targetNum) || targetNum <= 0) {
    return latestVal > 0 ? 1 : 0;
  }
  const lowerIsBetter = metric.target.trim().startsWith("<");
  const ratio = lowerIsBetter
    ? latestVal <= targetNum
      ? 1
      : targetNum / Math.max(latestVal, 1e-6)
    : latestVal / targetNum;
  return Number(Math.max(0, Math.min(1, ratio)).toFixed(2));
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
  const progress = computePrimaryGoalProgress(primaryMetric);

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

export interface PersistedHarnessPatch {
  readonly persistedPath: string;
  readonly targetKind: PatchTargetKind;
  readonly ranInSandbox: boolean;
}

/**
 * Persists a promoted Meta-Proposal file to `crews/<slug>/<targetPath>`, running optional
 * sandbox script verification for `scripts/*.py` patches.
 */
export async function persistHarnessPatchToDisk(options: {
  readonly dataDir: string;
  readonly crewId: string;
  readonly targetKind: PatchTargetKind;
  readonly targetPath: string;
  readonly content: string;
  readonly companionFiles?: readonly { readonly path: string; readonly content: string }[];
  readonly allowSandboxExec: boolean;
}): Promise<PersistedHarnessPatch> {
  const slug = crewSlug(options.crewId);
  const normPath = options.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (options.companionFiles) {
    for (const comp of options.companionFiles) {
      const compNorm = comp.path.replace(/\\/g, "/").replace(/^\/+/, "");
      if (compNorm && !compNorm.includes("..")) {
        persistCrewArtifactFile(options.dataDir, slug, compNorm, comp.content);
      }
    }
  }
  if (options.targetKind === "script" && !normPath.startsWith("software/")) {
    const scriptRes = await persistAndVerifyCrewScript(
      options.dataDir,
      slug,
      normPath,
      options.content,
      options.allowSandboxExec,
    );
    return {
      persistedPath: `scripts/${scriptRes.safeName}`,
      targetKind: options.targetKind,
      ranInSandbox: scriptRes.ranInSandbox,
    };
  }
  const persistedPath = persistCrewArtifactFile(options.dataDir, slug, normPath, options.content);
  return {
    persistedPath,
    targetKind: options.targetKind,
    ranInSandbox: false,
  };
}

/**
 * Pure state materializer: upserts a promoted Meta-Proposal artifact into `state.artifacts`,
 * graduates promoted scripts into runnable `$0` `FleetProgram`s (pinned hash + triggers +
 * pinnedAllowedTools), and syncs `fleet.json` / `agents/*.md` into `crew.fleet`.
 */
export function applyMaterializedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposal: MetaProposal;
  readonly persisted: PersistedHarnessPatch;
  readonly content: string;
  readonly orgModel: OrgModelConfig;
  readonly artifactIdSuffix?: string;
}): {
  readonly nextState: HorizonWorkbenchState;
  readonly artifact: HarnessArtifact;
} {
  const { state, proposal, persisted, content, orgModel } = options;
  const crew = state.crews.find((c) => c.id === proposal.crewId);
  const suffix = options.artifactIdSuffix ?? proposal.id.replace(/[^a-z0-9]+/gi, "_");
  const artifact: HarnessArtifact = {
    id: `${proposal.crewId}/art_meta_${suffix}`,
    crewId: proposal.crewId,
    kind: targetKindToArtifactKind(persisted.targetKind),
    path: persisted.persistedPath,
    authoredBy: "meta-agent",
    updatedAt: "just now",
    runsLast7d: persisted.ranInSandbox ? 1 : 0,
    tokenCostUsd: 0,
    summary: proposal.title,
    content,
  };
  const fleetModels = resolveFleetModels(orgModel, crew?.modelTier ?? "balanced");
  const parsedTopology =
    persisted.targetKind === "fleet_topology" ? parseFleetTopologyJson(content) : null;

  const nextCrews =
    persisted.targetKind === "fleet_topology" && parsedTopology?.ok
      ? state.crews.map((c) =>
          c.id === proposal.crewId
            ? syncCrewFleetFromTopology(c, parsedTopology.topology, orgModel)
            : c,
        )
      : persisted.targetKind === "script"
        ? state.crews.map((c) =>
            c.id === proposal.crewId
              ? attachScriptToFleet(c, artifact, `${proposal.crewId}/s_meta_${suffix}`, {
                  triggers: proposal.programTriggers ?? [{ kind: "schedule", intervalSec: 300 }],
                  ...(proposal.pinnedAllowedTools
                    ? { pinnedAllowedTools: proposal.pinnedAllowedTools }
                    : {}),
                  description: proposal.title,
                })
              : c,
          )
        : persisted.targetKind === "agent" || persisted.targetKind === "strategy_arm"
          ? state.crews.map((c) =>
              c.id === proposal.crewId
                ? syncAgentSpecToFleet(c, persisted.persistedPath, content, fleetModels)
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
    },
  };
}

/**
 * Shared promotion materializer used by BOTH automatic Meta-Loop promotion and
 * Human Inbox approval (`POST /api/inbox/:id/resolve`): writes the promoted file (and any
 * companion files) to disk, upserts `state.artifacts`, and syncs `crew.fleet`.
 */
export async function materializePromotedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposal: MetaProposal;
  readonly dataDir: string;
  readonly orgModel: OrgModelConfig;
  readonly allowSandboxExec: boolean;
  readonly content?: string;
  readonly artifactIdSuffix?: string;
}): Promise<{
  readonly nextState: HorizonWorkbenchState;
  readonly persistedPath: string;
  readonly artifact: HarnessArtifact | null;
}> {
  const content = options.content ?? options.proposal.proposedContent;
  if (!content || !content.trim()) {
    return {
      nextState: options.state,
      persistedPath: options.proposal.targetPath,
      artifact: null,
    };
  }
  const targetKind =
    options.proposal.targetKind ?? inferTargetKindFromPath(options.proposal.targetPath);
  const crewRoot = join(options.dataDir, "crews", crewSlug(options.proposal.crewId));
  const targetDiskPath = join(crewRoot, options.proposal.targetPath.replace(/^\/+/, ""));
  const previousContent =
    options.proposal.previousContent !== undefined
      ? options.proposal.previousContent
      : existsSync(targetDiskPath)
        ? readFileSync(targetDiskPath, "utf8")
        : null;
  const enrichedCompanions = options.proposal.companionFiles?.map((c) => {
    const p = join(crewRoot, c.path.replace(/^\/+/, ""));
    return {
      ...c,
      previousContent:
        c.previousContent !== undefined
          ? c.previousContent
          : existsSync(p)
            ? readFileSync(p, "utf8")
            : null,
    };
  });
  const proposalWithSnapshot: MetaProposal = {
    ...options.proposal,
    previousContent,
    ...(enrichedCompanions ? { companionFiles: enrichedCompanions } : {}),
  };

  const persisted = await persistHarnessPatchToDisk({
    dataDir: options.dataDir,
    crewId: proposalWithSnapshot.crewId,
    targetKind,
    targetPath: proposalWithSnapshot.targetPath,
    content,
    ...(enrichedCompanions ? { companionFiles: enrichedCompanions } : {}),
    allowSandboxExec: options.allowSandboxExec,
  });
  const stateWithSnapshot: HorizonWorkbenchState = {
    ...options.state,
    metaProposals: options.state.metaProposals.map((p) =>
      p.id === proposalWithSnapshot.id ? proposalWithSnapshot : p,
    ),
  };
  const applied = applyMaterializedHarnessPatch({
    state: stateWithSnapshot,
    proposal: proposalWithSnapshot,
    persisted,
    content,
    orgModel: options.orgModel,
    ...(options.artifactIdSuffix ? { artifactIdSuffix: options.artifactIdSuffix } : {}),
  });
  return {
    nextState: applied.nextState,
    persistedPath: persisted.persistedPath,
    artifact: applied.artifact,
  };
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
  const proposal = options.state.metaProposals.find((p) => p.id === options.proposalId);
  if (!proposal) {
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

  // Remove newly promoted scripts/programs from crew.fleet.scripts and resync fleet.json
  const restoredTopology = readFleetTopology(crewRoot);
  const nextCrews = nextState.crews.map((c) => {
    if (c.id !== proposal.crewId) {
      return c;
    }
    let updated = c;
    if (
      updated.fleet &&
      (proposal.targetKind === "script" || proposal.targetPath.endsWith(".py")) &&
      typeof proposal.previousContent !== "string"
    ) {
      updated = {
        ...updated,
        fleet: {
          ...updated.fleet,
          scripts: updated.fleet.scripts.filter((s) => s.path !== proposal.targetPath),
        },
      };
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

export type CrewParkReason = "blocked" | "waiting" | "needs_human_input";

export type CrewParkResumeReason =
  | "inbox_answered"
  | "new_nudge"
  | "new_actionable_work"
  | "retry_due"
  | "inbound_trigger";

export interface ParkedScopeRecord {
  readonly reason: CrewParkReason;
  readonly parkedAtMs: number;
  /** Epoch ms when automatic retry is due, or null when waiting purely on an event (e.g. open Inbox item). */
  readonly retryAtMs: number | null;
  /** Open Inbox item IDs that this parked run is waiting on. */
  readonly waitingInboxItemIds: readonly string[];
  /** Backlog WorkItem IDs that were blocked or waiting when parked. */
  readonly parkedWorkItemIds: readonly string[];
  /** Typed entity keys associated with the parked work. */
  readonly parkedEntityKeys: readonly string[];
  /** Snapshot of actionable backlog item revisions already seen when parked. */
  readonly knownActionableRevisions: Readonly<Record<string, number>>;
  /** Exact trimmed nudge strings already seen by the run that parked. */
  readonly seenNudges: readonly string[];
  readonly sourceSessionId: string;
  readonly detail?: string;
}

export interface CrewParkState {
  /** Crew-wide park when the crew has no other unblocked work for its scheduled loop. */
  readonly crew?: ParkedScopeRecord;
  /** Entity-scoped parks when a triggered entity blocked while unrelated crew work stayed active. */
  readonly entities?: Readonly<Record<string, ParkedScopeRecord>>;
}

export type ParkEvaluationResult =
  | {
      readonly parked: true;
      readonly retryAtMs: number | null;
    }
  | {
      readonly parked: false;
      readonly resumeReason: Exclude<CrewParkResumeReason, "inbound_trigger">;
    };

export function isParkingStatus(status: string): status is CrewParkReason {
  return status === "blocked" || status === "waiting" || status === "needs_human_input";
}

export function normalizeCrewNudges(nudges: readonly string[] | undefined): readonly string[] {
  if (!nudges || nudges.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of nudges) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function uniqueStrings(values: readonly (string | undefined)[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const clean = typeof val === "string" ? val.trim() : "";
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function computeParkRetryDelayMs(reason: CrewParkReason, nextCheckSeconds: number): number {
  const fallbackSec = reason === "waiting" ? 180 : 300;
  const sec =
    typeof nextCheckSeconds === "number" &&
    Number.isFinite(nextCheckSeconds) &&
    nextCheckSeconds > 0
      ? nextCheckSeconds
      : fallbackSec;
  return Math.max(30_000, Math.round(sec * 1_000));
}

function parseStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return uniqueStrings(raw.filter((v): v is string => typeof v === "string"));
}

function parseRevisionMap(raw: unknown): Readonly<Record<string, number>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.trim() && typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out[k] = v;
    }
  }
  return out;
}

function parseParkedScopeRecord(raw: unknown): ParkedScopeRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.reason !== "string" || !isParkingStatus(rec.reason)) {
    return null;
  }
  if (typeof rec.parkedAtMs !== "number" || !Number.isFinite(rec.parkedAtMs)) {
    return null;
  }
  const retryAtMs =
    rec.retryAtMs === null
      ? null
      : typeof rec.retryAtMs === "number" && Number.isFinite(rec.retryAtMs)
        ? rec.retryAtMs
        : null;
  const sourceSessionId =
    typeof rec.sourceSessionId === "string" && rec.sourceSessionId.trim()
      ? rec.sourceSessionId.trim()
      : "unknown";
  const detail =
    typeof rec.detail === "string" && rec.detail.trim() ? rec.detail.trim() : undefined;
  return {
    reason: rec.reason,
    parkedAtMs: rec.parkedAtMs,
    retryAtMs,
    waitingInboxItemIds: parseStringList(rec.waitingInboxItemIds),
    parkedWorkItemIds: parseStringList(rec.parkedWorkItemIds),
    parkedEntityKeys: parseStringList(rec.parkedEntityKeys),
    knownActionableRevisions: parseRevisionMap(rec.knownActionableRevisions),
    seenNudges: parseStringList(rec.seenNudges),
    sourceSessionId,
    ...(detail ? { detail } : {}),
  };
}

export function parseCrewParkState(raw: unknown): CrewParkState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const crew = parseParkedScopeRecord(rec.crew) ?? undefined;
  let entities: Record<string, ParkedScopeRecord> | undefined;
  if (rec.entities && typeof rec.entities === "object" && !Array.isArray(rec.entities)) {
    const parsedEntities: Record<string, ParkedScopeRecord> = {};
    for (const [key, val] of Object.entries(rec.entities as Record<string, unknown>)) {
      const cleanKey = key.trim();
      const parsed = cleanKey ? parseParkedScopeRecord(val) : null;
      if (cleanKey && parsed) {
        parsedEntities[cleanKey] = parsed;
      }
    }
    if (Object.keys(parsedEntities).length > 0) {
      entities = parsedEntities;
    }
  }
  if (!crew && !entities) {
    return null;
  }
  return {
    ...(crew ? { crew } : {}),
    ...(entities ? { entities } : {}),
  };
}

export function buildParkedScopeRecord(input: {
  readonly reason: CrewParkReason;
  readonly parkedAtMs: number;
  readonly nextCheckSeconds: number;
  readonly waitingInboxItemIds: readonly string[];
  readonly backlogItems: readonly WorkItem[];
  readonly triggerEntityKey?: string;
  readonly focusEntityKey?: string;
  readonly seenNudges: readonly string[];
  readonly sourceSessionId: string;
  readonly detail?: string;
}): ParkedScopeRecord {
  const waitingInboxItemIds = uniqueStrings(input.waitingInboxItemIds);
  const blockedOrWaiting = input.backlogItems.filter(
    (item) => item.status === "blocked" || item.status === "waiting",
  );
  const parkedWorkItemIds = uniqueStrings(blockedOrWaiting.map((item) => item.id));
  const parkedEntityKeys = uniqueStrings([
    input.triggerEntityKey,
    input.focusEntityKey,
    ...blockedOrWaiting.map((item) => item.entityKey),
  ]);
  const actionable = selectActionableWorkItems(input.backlogItems, 50);
  const knownActionableRevisions: Record<string, number> = {};
  for (const item of actionable) {
    knownActionableRevisions[item.id] = item.revision;
  }
  const isWaitingOnOpenInbox =
    input.reason === "needs_human_input" && waitingInboxItemIds.length > 0;
  const retryAtMs = isWaitingOnOpenInbox
    ? null
    : input.parkedAtMs + computeParkRetryDelayMs(input.reason, input.nextCheckSeconds);
  const cleanDetail = input.detail?.trim();
  return {
    reason: input.reason,
    parkedAtMs: input.parkedAtMs,
    retryAtMs,
    waitingInboxItemIds,
    parkedWorkItemIds,
    parkedEntityKeys,
    knownActionableRevisions,
    seenNudges: normalizeCrewNudges(input.seenNudges),
    sourceSessionId: input.sourceSessionId,
    ...(cleanDetail ? { detail: cleanDetail.slice(0, 300) } : {}),
  };
}

export function evaluateParkedScope(input: {
  readonly record: ParkedScopeRecord;
  readonly crew: Crew;
  readonly inbox: readonly InboxItem[];
  readonly backlogItems: readonly WorkItem[];
  readonly nowMs: number;
}): ParkEvaluationResult {
  const { record, crew, inbox, backlogItems, nowMs } = input;
  if (record.waitingInboxItemIds.length > 0) {
    const openInboxIds = new Set(
      inbox
        .filter((item) => item.crewId === crew.id && item.status === "open")
        .map((item) => item.id),
    );
    if (record.waitingInboxItemIds.some((id) => !openInboxIds.has(id))) {
      return { parked: false, resumeReason: "inbox_answered" };
    }
  }

  const seenNudges = new Set(record.seenNudges);
  const currentNudges = normalizeCrewNudges(crew.nudges);
  if (currentNudges.some((nudge) => !seenNudges.has(nudge))) {
    return { parked: false, resumeReason: "new_nudge" };
  }

  const actionable = selectActionableWorkItems(backlogItems, 50);
  const hasNewOrUpdatedActionable = actionable.some((item) => {
    const prevRev = record.knownActionableRevisions[item.id];
    return prevRev === undefined || item.revision > prevRev;
  });
  if (hasNewOrUpdatedActionable) {
    return { parked: false, resumeReason: "new_actionable_work" };
  }

  if (record.retryAtMs !== null && nowMs >= record.retryAtMs) {
    return { parked: false, resumeReason: "retry_due" };
  }

  return { parked: true, retryAtMs: record.retryAtMs };
}

export function isTriggerRelevantToPark(
  record: ParkedScopeRecord,
  triggerEntityKey?: string,
): boolean {
  const cleanKey = triggerEntityKey?.trim();
  if (!cleanKey || record.parkedEntityKeys.length === 0) {
    return true;
  }
  return record.parkedEntityKeys.includes(cleanKey);
}

/**
 * Pure Inbox merger with deduplication by crew + open status + category + same context
 * (normalized contextEntity or title). Preserves existing open item IDs on match so
 * parked runs never pile up duplicate Inbox questions or duplicate notifications.
 */
export function mergeInboxItemsForCrew(
  existingInbox: readonly InboxItem[],
  crewId: string,
  candidates: readonly InboxItem[],
): {
  readonly mergedInbox: readonly InboxItem[];
  readonly freshInboxItems: readonly InboxItem[];
  readonly touchedOpenItemIds: readonly string[];
  readonly reboundPendingWriteIds: readonly { readonly fromId: string; readonly toId: string }[];
} {
  let mergedInbox = [...existingInbox];
  const freshInboxItems: InboxItem[] = [];
  const touchedOpenItemIds: string[] = [];
  const reboundPendingWriteIds: { readonly fromId: string; readonly toId: string }[] = [];

  for (const candidate of candidates) {
    const normEntity = candidate.contextEntity.trim().toLowerCase();
    const normTitle = candidate.title.trim().toLowerCase();
    const matchIdx = mergedInbox.findIndex((existing) => {
      if (existing.crewId !== crewId || existing.status !== "open") {
        return false;
      }
      if (existing.category !== candidate.category) {
        return false;
      }
      const existingEntity = existing.contextEntity.trim().toLowerCase();
      if (normEntity && existingEntity === normEntity) {
        return true;
      }
      const existingTitle = existing.title.trim().toLowerCase();
      if (normTitle && existingTitle === normTitle) {
        return true;
      }
      return !normEntity && !existingEntity;
    });

    if (matchIdx >= 0) {
      const existing = mergedInbox[matchIdx];
      if (existing) {
        mergedInbox = mergedInbox.map((item, idx) =>
          idx === matchIdx
            ? {
                ...existing,
                title: candidate.title,
                summary: candidate.summary,
                proposedAction: candidate.proposedAction,
                createdAt: candidate.createdAt,
                ...(candidate.pausedBy ? { pausedBy: candidate.pausedBy } : {}),
                ...(candidate.sourceSessionId
                  ? { sourceSessionId: candidate.sourceSessionId }
                  : {}),
                ...(candidate.sourceEventSeq !== undefined
                  ? { sourceEventSeq: candidate.sourceEventSeq }
                  : {}),
                ...(candidate.previewDiff ? { previewDiff: candidate.previewDiff } : {}),
              }
            : item,
        );
        touchedOpenItemIds.push(existing.id);
        reboundPendingWriteIds.push({ fromId: candidate.id, toId: existing.id });
      }
      continue;
    }

    freshInboxItems.push(candidate);
    touchedOpenItemIds.push(candidate.id);
    mergedInbox = [candidate, ...mergedInbox];
  }

  return {
    mergedInbox,
    freshInboxItems,
    touchedOpenItemIds: uniqueStrings(touchedOpenItemIds),
    reboundPendingWriteIds,
  };
}
