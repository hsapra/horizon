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
  type KpiReadingRecord,
  type MetaProposal,
  type ModelRoute,
  type PatchTargetKind,
  type ResponsibilityMetric,
  type SessionRecord,
  evaluateResponsibilityMetric,
  extractObservedNumbers,
  normalizeMetricValue,
  parseAgentHarnessSpec,
  parseFleetTopologyJson,
  rollbackMetaPatch,
  selectPrimaryMetric,
} from "@horizon/core";
import type { RolloutJournalRecord, RuntimeStore } from "@horizon/runtime";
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
  metric: ResponsibilityMetric,
  readings: Readonly<Record<string, KpiReadingRecord>>,
): KpiReadingRecord | undefined {
  // Priority 1: strict metric ID binding
  if (metric.id && Object.prototype.hasOwnProperty.call(readings, metric.id)) {
    return readings[metric.id];
  }
  // Priority 2: exact case-insensitive label match (legacy compatibility without substring collisions)
  const targetLabel = metric.label.trim().toLowerCase();
  for (const [k, v] of Object.entries(readings)) {
    if (k.trim().toLowerCase() === targetLabel) {
      return v;
    }
  }
  return undefined;
}

function isSuccessfulObservationToolCall(
  evt: SessionRecord["events"][number],
): evt is Extract<SessionRecord["events"][number], { readonly kind: "tool_call" }> {
  if (evt.kind !== "tool_call") {
    return false;
  }
  if (
    evt.result &&
    typeof evt.result === "object" &&
    !Array.isArray(evt.result) &&
    "error" in (evt.result as Record<string, unknown>) &&
    Boolean((evt.result as Record<string, unknown>).error)
  ) {
    return false;
  }
  return (
    evt.effect === "read" ||
    evt.tool === "sandbox.runCode" ||
    evt.tool === "sandbox.exec" ||
    evt.tool.startsWith("program:")
  );
}

function readingSupportedByObservedNumbers(
  reading: KpiReadingRecord,
  metric: ResponsibilityMetric,
  observed: ReadonlySet<number>,
): boolean {
  if (observed.size === 0) {
    return true;
  }
  const candidates = new Set<number>([reading.value]);
  const unit = reading.unit ?? metric.unit;
  for (const altUnit of ["seconds", "minutes", "hours", "days"]) {
    const converted = normalizeMetricValue(reading.value, unit, altUnit);
    if (converted !== null) {
      candidates.add(converted);
    }
  }
  for (const candidate of candidates) {
    for (const num of observed) {
      if (Math.abs(candidate - num) <= Math.max(1e-3, Math.abs(num) * 1e-4)) {
        return true;
      }
    }
  }
  return false;
}

function isReadingGroundedInSession(
  session: SessionRecord,
  reading: KpiReadingRecord,
  metric: ResponsibilityMetric,
): boolean {
  const observationCalls = session.events.filter(isSuccessfulObservationToolCall);
  // A reading reported with zero successful read/observation tools is fabricated and rejected.
  if (observationCalls.length === 0) {
    return false;
  }
  if (metric.source?.trim()) {
    const reqSource = metric.source.trim().toLowerCase();
    const matchingCalls = observationCalls.filter((evt) => {
      const toolLower = evt.tool.toLowerCase();
      return (
        toolLower === reqSource ||
        toolLower.startsWith(`${reqSource}.`) ||
        toolLower === `program:${reqSource}`
      );
    });
    if (matchingCalls.length === 0) {
      return false;
    }
    const observed = new Set<number>();
    for (const call of matchingCalls) {
      extractObservedNumbers(call.result, 0, observed);
    }
    if (!readingSupportedByObservedNumbers(reading, metric, observed)) {
      return false;
    }
  }
  return true;
}

function updateMetricFromTraces(
  metric: ResponsibilityMetric,
  stats: EmpiricalCrewSummary,
  sessions: readonly SessionRecord[],
  crewOwner: string,
  nowMs: number,
  responsibilityId: string,
): ResponsibilityMetric {
  if (stats.runsCompleted === 0) {
    const emptyEval = evaluateResponsibilityMetric(metric, undefined, nowMs);
    return {
      ...metric,
      responsibilityId,
      current: "—",
      delta: "no runs yet",
      status: emptyEval.status,
      evaluation: { ...emptyEval, owner: crewOwner },
    };
  }
  const recentSessions = sessions.slice(-28);
  const groundedPoints = recentSessions.flatMap((s) => {
    const reading = s.outcome?.kpiReadings
      ? matchKpiReading(metric, s.outcome.kpiReadings)
      : undefined;
    if (!reading || !isReadingGroundedInSession(s, reading, metric)) {
      return [];
    }
    const enrichedReading: KpiReadingRecord = {
      ...reading,
      ...(reading.measuredAtMs === undefined ? { measuredAtMs: s.startedAtMs } : {}),
    };
    return [
      {
        reading: enrichedReading,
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
    const evaluation = evaluateResponsibilityMetric(
      metric,
      latest
        ? {
            reading: latest.reading,
            owner: crewOwner,
          }
        : undefined,
      nowMs,
    );
    return {
      ...rest,
      responsibilityId,
      current: latest?.display ?? String(latest?.value ?? "—"),
      delta,
      status: evaluation.status,
      evaluation,
      ...(latest?.reading.sourceRevision ? { sourceRevision: latest.reading.sourceRevision } : {}),
      series: groundedPoints.map((p) => p.value),
      seriesNotes: groundedPoints.map((p) => p.note),
      seriesSessionIds: groundedPoints.map((p) => p.sessionId),
    };
  }

  const runNotes = recentSessions.map((s) => s.outcome?.summary ?? "Completed run.");
  const runIds = recentSessions.map((s) => s.sessionId);
  const unknownEval = evaluateResponsibilityMetric(metric, undefined, nowMs);

  // Never fabricate domain KPI values or mark unmeasured/ungrounded KPIs healthy.
  const { series: _oldSeries, ...withoutSeries } = rest;
  return {
    ...withoutSeries,
    responsibilityId,
    current: "—",
    delta: `${stats.runsCompleted} ${stats.runsCompleted === 1 ? "run" : "runs"} · unmeasured (waiting for verified source reading)`,
    status: unknownEval.status,
    evaluation: { ...unknownEval, owner: crewOwner },
    seriesNotes: runNotes,
    seriesSessionIds: runIds,
  };
}

/**
 * Derives live crew KPIs, script ratio, spend, and sparkline series strictly
 * from recorded `SessionRecord` traces — never synthetic per-tick stepping or pass-rate proxies.
 */
export function applyEmpiricalCrewMetrics(
  crew: Crew,
  sessions: readonly SessionRecord[],
  costUsd: number,
  latestSummary: string,
  nextStep?: string,
  spentDate?: string,
  authoritativeSpentTodayUsd?: number,
  nowMs?: number,
): Crew {
  const effectiveNowMs = nowMs ?? sessions.at(-1)?.startedAtMs ?? Date.now();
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
    metrics: r.metrics.map((m) =>
      updateMetricFromTraces(m, stats, sessions, crew.access.owner, effectiveNowMs, r.id),
    ),
  }));

  const crewWithMetrics: Crew = { ...crew, responsibilities: updatedResponsibilities };
  const primaryMetric = selectPrimaryMetric(crewWithMetrics);
  const primaryEval = primaryMetric?.evaluation;
  const primaryCurrent = primaryMetric?.current ?? "—";
  const progress = primaryEval?.progress ?? 0;

  const derivedNextStep =
    nextStep ??
    (primaryEval?.status === "breached"
      ? `Paused risky action — ${primaryEval.blocker ?? "guardrail breached"}`
      : primaryEval?.status === "missed"
        ? `Target missed (${primaryCurrent} vs ${primaryMetric?.target ?? ""}) — change intervention`
        : primaryEval?.status === "on_track" || primaryEval?.status === "exceeding"
          ? "Target met — schedule sustain check"
          : undefined);

  return {
    ...crewWithMetrics,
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
            ...(primaryMetric && !crew.goal.primaryMetricId
              ? { primaryMetricId: primaryMetric.id }
              : {}),
            ...(primaryMetric
              ? { kpiLabel: primaryMetric.label, targetLabel: primaryMetric.target }
              : {}),
            progress,
            currentLabel: primaryCurrent,
            ...(primaryEval
              ? { status: primaryEval.status, nextAction: primaryEval.nextAction }
              : {}),
            ...(primaryEval?.coverage !== undefined ? { coverage: primaryEval.coverage } : {}),
            ...(primaryEval?.freshnessOk !== undefined
              ? { freshnessOk: primaryEval.freshnessOk }
              : {}),
            ...(primaryEval?.evidence ? { evidence: primaryEval.evidence } : {}),
            owner: primaryEval?.owner ?? crew.access.owner,
            ...(primaryEval?.blocker ? { blocker: primaryEval.blocker } : {}),
            guardrailBreached: primaryEval?.status === "breached",
            secondary: `${stats.runsCompleted} ${stats.runsCompleted === 1 ? "run" : "runs"} · ${stats.scriptRatioPct}% code · $${spentTodayUsd.toFixed(2)} today`,
            progressSummary: latestSummary,
            ...(derivedNextStep !== undefined ? { nextStep: derivedNextStep } : {}),
          },
        }
      : {}),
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

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function computeCrewPolicyPin(crew: Crew): string {
  return sha256Hex(
    JSON.stringify({
      autonomy: crew.autonomy,
      guardrails: crew.guardrails ?? [],
      pausedGuardrails: crew.pausedGuardrails ?? [],
      dailyBudgetUsd: crew.dailyBudgetUsd ?? null,
      sharedTeams: crew.access.sharedTeams,
      personalToSharedPolicy: crew.access.personalToSharedPolicy,
    }),
  );
}

export type ProposalActivationCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "missing_proposed_content"
        | "proposed_content_mismatch"
        | "stale_base_hash"
        | "stale_policy_pin"
        | "elevated_permission_requires_review";
      readonly reason: string;
    };

const HUMAN_ONLY_TARGET_KINDS = new Set<PatchTargetKind>([
  "hard_policy",
  "budget_cap",
  "connector_scope",
]);

/**
 * Rechecks content hashes, base file hashes, policy pins, and permission boundaries right
 * before activating a `MetaProposal` on disk (both auto-promotion and Inbox approval).
 */
export function verifyProposalActivationPreconditions(options: {
  readonly proposal: MetaProposal;
  readonly crew: Crew | undefined;
  readonly dataDir: string;
  readonly requireHumanForElevated: boolean;
}): ProposalActivationCheckResult {
  const { proposal, crew, dataDir, requireHumanForElevated } = options;
  const content = proposal.proposedContent;
  if (!content || !content.trim()) {
    return {
      ok: false,
      code: "missing_proposed_content",
      reason: `Proposal "${proposal.id}" has no proposedContent to activate.`,
    };
  }
  if (proposal.proposedContentHash && sha256Hex(content) !== proposal.proposedContentHash) {
    return {
      ok: false,
      code: "proposed_content_mismatch",
      reason: `Proposal "${proposal.id}" content digest drifted since replay.`,
    };
  }
  const targetKind = proposal.targetKind ?? inferTargetKindFromPath(proposal.targetPath);
  if (
    requireHumanForElevated &&
    (proposal.expandsWritePermissions === true ||
      proposal.modifiesBudget === true ||
      HUMAN_ONLY_TARGET_KINDS.has(targetKind))
  ) {
    return {
      ok: false,
      code: "elevated_permission_requires_review",
      reason: `Proposal "${proposal.id}" modifies hard policy, budget, or write permissions and requires explicit human approval.`,
    };
  }

  const crewRoot = join(dataDir, "crews", crewSlug(proposal.crewId));
  if (proposal.baseContentHash !== undefined) {
    const cleanRel = proposal.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const targetDisk = join(crewRoot, cleanRel);
    const currentHash = existsSync(targetDisk) ? sha256Hex(readFileSync(targetDisk, "utf8")) : null;
    if (currentHash !== proposal.baseContentHash) {
      return {
        ok: false,
        code: "stale_base_hash",
        reason: `Target "${cleanRel}" changed on disk since replay (expected ${proposal.baseContentHash?.slice(0, 12) ?? "missing"}, found ${currentHash?.slice(0, 12) ?? "missing"}). Re-run replay before activating.`,
      };
    }
  }
  if (proposal.companionBaseHashes) {
    for (const [compPath, expectedHash] of Object.entries(proposal.companionBaseHashes)) {
      const cleanComp = compPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const compDisk = join(crewRoot, cleanComp);
      const currentHash = existsSync(compDisk) ? sha256Hex(readFileSync(compDisk, "utf8")) : null;
      if (currentHash !== expectedHash) {
        return {
          ok: false,
          code: "stale_base_hash",
          reason: `Companion "${cleanComp}" changed on disk since replay; re-run replay before activating.`,
        };
      }
    }
  }
  if (proposal.policyPin && crew && computeCrewPolicyPin(crew) !== proposal.policyPin) {
    return {
      ok: false,
      code: "stale_policy_pin",
      reason: `Crew policy/guardrails/budget changed since proposal "${proposal.id}" was evaluated; re-run replay before activating.`,
    };
  }
  return { ok: true };
}

function collectOutstandingOutboxKeys(
  store: RuntimeStore | undefined,
  crewId: string,
): readonly string[] {
  if (!store) {
    return [];
  }
  return store
    .listOutbox()
    .filter(
      (rec) =>
        rec.crewId === crewId && (rec.status === "pending" || rec.status === "uncertain_reconcile"),
    )
    .map((rec) => rec.idempotencyKey);
}

/**
 * Shared promotion materializer used by BOTH automatic Meta-Loop promotion and
 * Human Inbox approval (`POST /api/inbox/:id/resolve`): writes the promoted file (and any
 * companion files) to disk, journals the activation in `RuntimeStore`, upserts `state.artifacts`,
 * and syncs `crew.fleet`.
 */
export async function materializePromotedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposal: MetaProposal;
  readonly dataDir: string;
  readonly orgModel: OrgModelConfig;
  readonly allowSandboxExec: boolean;
  readonly store?: RuntimeStore;
  readonly nowMs?: number;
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
  const normTargetPath = options.proposal.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const crewRoot = join(options.dataDir, "crews", crewSlug(options.proposal.crewId));
  const targetDiskPath = join(crewRoot, normTargetPath);
  const previousContent =
    options.proposal.previousContent !== undefined
      ? options.proposal.previousContent
      : existsSync(targetDiskPath)
        ? readFileSync(targetDiskPath, "utf8")
        : null;
  const crewBefore = options.state.crews.find((c) => c.id === options.proposal.crewId);
  const existingProgram = crewBefore?.fleet?.scripts.find((s) => s.path === normTargetPath);
  const previousProgramSnapshot =
    options.proposal.previousProgramSnapshot !== undefined
      ? options.proposal.previousProgramSnapshot
      : existingProgram
        ? {
            path: existingProgram.path,
            ...(existingProgram.versionHash ? { versionHash: existingProgram.versionHash } : {}),
            ...(existingProgram.triggers ? { triggers: existingProgram.triggers } : {}),
            ...(existingProgram.pinnedAllowedTools
              ? { pinnedAllowedTools: existingProgram.pinnedAllowedTools }
              : {}),
            ...(existingProgram.description ? { description: existingProgram.description } : {}),
          }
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
    previousProgramSnapshot,
    proposedContentHash: options.proposal.proposedContentHash ?? sha256Hex(content),
    baseContentHash:
      options.proposal.baseContentHash !== undefined
        ? options.proposal.baseContentHash
        : previousContent !== null
          ? sha256Hex(previousContent)
          : null,
    ...(enrichedCompanions ? { companionFiles: enrichedCompanions } : {}),
  };

  const startedAtMs = options.nowMs ?? Date.now();
  const journalId = `rollout_activate_${proposalWithSnapshot.id}_${startedAtMs}`;
  const outstandingOutboxKeys = collectOutstandingOutboxKeys(
    options.store,
    proposalWithSnapshot.crewId,
  );
  if (options.store) {
    options.store.saveRolloutJournal({
      id: journalId,
      proposalId: proposalWithSnapshot.id,
      crewId: proposalWithSnapshot.crewId,
      action: "activate",
      status: "in_progress",
      targetPath: normTargetPath,
      ...(proposalWithSnapshot.baseContentHash !== undefined
        ? { baseContentHash: proposalWithSnapshot.baseContentHash }
        : {}),
      ...(proposalWithSnapshot.proposedContentHash
        ? { proposedContentHash: proposalWithSnapshot.proposedContentHash }
        : {}),
      previousContent,
      proposedContent: content,
      outstandingOutboxKeys,
      startedAtMs,
    });
  }

  let persisted: PersistedHarnessPatch;
  try {
    persisted = await persistHarnessPatchToDisk({
      dataDir: options.dataDir,
      crewId: proposalWithSnapshot.crewId,
      targetKind,
      targetPath: proposalWithSnapshot.targetPath,
      content,
      ...(enrichedCompanions ? { companionFiles: enrichedCompanions } : {}),
      allowSandboxExec: options.allowSandboxExec,
    });
  } catch (err) {
    if (options.store) {
      options.store.saveRolloutJournal({
        id: journalId,
        proposalId: proposalWithSnapshot.id,
        crewId: proposalWithSnapshot.crewId,
        action: "activate",
        status: "failed",
        targetPath: normTargetPath,
        previousContent,
        proposedContent: content,
        outstandingOutboxKeys,
        startedAtMs,
        completedAtMs: options.nowMs ?? Date.now(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }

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
  if (options.store) {
    options.store.saveRolloutJournal({
      id: journalId,
      proposalId: proposalWithSnapshot.id,
      crewId: proposalWithSnapshot.crewId,
      action: "activate",
      status: "completed",
      targetPath: persisted.persistedPath,
      ...(proposalWithSnapshot.baseContentHash !== undefined
        ? { baseContentHash: proposalWithSnapshot.baseContentHash }
        : {}),
      ...(proposalWithSnapshot.proposedContentHash
        ? { proposedContentHash: proposalWithSnapshot.proposedContentHash }
        : {}),
      previousContent,
      proposedContent: content,
      outstandingOutboxKeys,
      startedAtMs,
      completedAtMs: options.nowMs ?? Date.now(),
    });
  }
  return {
    nextState: applied.nextState,
    persistedPath: persisted.persistedPath,
    artifact: applied.artifact,
  };
}

/**
 * True disk + state rollback for a promoted `MetaProposal` (used by both the live Reality
 * Watchdog and manual rollback): validates `status === "promoted"` BEFORE touching disk,
 * journals the rollback alongside outstanding outbox effects, restores `previousContent`
 * and prior `FleetProgram` registration (triggers, `versionHash`, `pinnedAllowedTools`),
 * updates `state.artifacts`, and re-syncs `crew.fleet`.
 */
export function rollbackMaterializedHarnessPatch(options: {
  readonly state: HorizonWorkbenchState;
  readonly proposalId: string;
  readonly dataDir: string;
  readonly orgModel: OrgModelConfig;
  readonly store?: RuntimeStore;
  readonly nowMs?: number;
}): {
  readonly nextState: HorizonWorkbenchState;
  readonly revertedPaths: readonly string[];
  readonly skippedReason?: string;
} {
  const proposal = options.state.metaProposals.find((p) => p.id === options.proposalId);
  if (!proposal) {
    return { nextState: options.state, revertedPaths: [], skippedReason: "proposal_not_found" };
  }
  if (proposal.status !== "promoted") {
    return { nextState: options.state, revertedPaths: [], skippedReason: "not_promoted" };
  }
  const crewRoot = join(options.dataDir, "crews", crewSlug(proposal.crewId));
  const normTargetPath = proposal.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const startedAtMs = options.nowMs ?? Date.now();
  const journalId = `rollout_rollback_${proposal.id}_${startedAtMs}`;
  const outstandingOutboxKeys = collectOutstandingOutboxKeys(options.store, proposal.crewId);
  if (options.store) {
    options.store.saveRolloutJournal({
      id: journalId,
      proposalId: proposal.id,
      crewId: proposal.crewId,
      action: "rollback",
      status: "in_progress",
      targetPath: normTargetPath,
      previousContent: proposal.previousContent ?? null,
      ...(proposal.proposedContent ? { proposedContent: proposal.proposedContent } : {}),
      outstandingOutboxKeys,
      startedAtMs,
    });
  }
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

  // Restore prior FleetProgram registration (versionHash, triggers, pinnedAllowedTools) or remove new script
  const restoredTopology = readFleetTopology(crewRoot);
  const nextCrews = nextState.crews.map((c) => {
    if (c.id !== proposal.crewId) {
      return c;
    }
    let updated = c;
    if (
      updated.fleet &&
      (proposal.targetKind === "script" || proposal.targetPath.endsWith(".py"))
    ) {
      const prevSnap = proposal.previousProgramSnapshot;
      if (prevSnap) {
        const restoredHash =
          prevSnap.versionHash ??
          (typeof proposal.previousContent === "string"
            ? sha256Hex(proposal.previousContent)
            : undefined);
        updated = {
          ...updated,
          fleet: {
            ...updated.fleet,
            scripts: updated.fleet.scripts.map((s) =>
              s.path === normTargetPath
                ? {
                    ...s,
                    ...(restoredHash ? { versionHash: restoredHash } : {}),
                    ...(prevSnap.triggers ? { triggers: prevSnap.triggers } : {}),
                    ...(prevSnap.pinnedAllowedTools
                      ? { pinnedAllowedTools: prevSnap.pinnedAllowedTools }
                      : {}),
                    ...(prevSnap.description ? { description: prevSnap.description } : {}),
                  }
                : s,
            ),
          },
        };
      } else if (typeof proposal.previousContent !== "string") {
        updated = {
          ...updated,
          fleet: {
            ...updated.fleet,
            scripts: updated.fleet.scripts.filter((s) => s.path !== normTargetPath),
          },
        };
      }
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
  if (options.store) {
    options.store.saveRolloutJournal({
      id: journalId,
      proposalId: proposal.id,
      crewId: proposal.crewId,
      action: "rollback",
      status: "completed",
      targetPath: normTargetPath,
      previousContent: proposal.previousContent ?? null,
      ...(proposal.proposedContent ? { proposedContent: proposal.proposedContent } : {}),
      outstandingOutboxKeys,
      startedAtMs,
      completedAtMs: options.nowMs ?? Date.now(),
    });
  }
  return { nextState, revertedPaths };
}

/**
 * Startup crash-recovery reconciliation for interrupted rollout/rollback journal records.
 * Never loses or duplicates outstanding outbox writes while restoring disk/state consistency.
 */
export function reconcileRolloutJournal(options: {
  readonly store: RuntimeStore;
  readonly state: HorizonWorkbenchState;
  readonly dataDir: string;
  readonly orgModel: OrgModelConfig;
  readonly nowMs?: number;
}): {
  readonly nextState: HorizonWorkbenchState;
  readonly reconciledCount: number;
  readonly preservedOutboxKeys: readonly string[];
} {
  const inProgress = options.store.listRolloutJournal({ status: "in_progress" });
  if (inProgress.length === 0) {
    return { nextState: options.state, reconciledCount: 0, preservedOutboxKeys: [] };
  }
  let nextState = options.state;
  const preservedOutboxKeys = new Set<string>();
  let reconciledCount = 0;

  for (const rec of inProgress) {
    for (const k of rec.outstandingOutboxKeys) {
      if (options.store.getOutbox(k)) {
        preservedOutboxKeys.add(k);
      }
    }
    const proposal = nextState.metaProposals.find((p) => p.id === rec.proposalId);
    const crewRoot = join(options.dataDir, "crews", crewSlug(rec.crewId));
    const cleanRel = rec.targetPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const targetFull = cleanRel && !cleanRel.includes("..") ? resolve(crewRoot, cleanRel) : null;
    const rootAbs = resolve(crewRoot);
    const safeTarget =
      targetFull && (targetFull.startsWith(`${rootAbs}/`) || targetFull === rootAbs)
        ? targetFull
        : null;

    if (rec.action === "rollback") {
      if (safeTarget) {
        if (typeof rec.previousContent === "string") {
          mkdirSync(dirname(safeTarget), { recursive: true });
          writeFileSync(safeTarget, rec.previousContent, "utf8");
        } else if (existsSync(safeTarget)) {
          rmSync(safeTarget, { force: true });
        }
      }
      if (proposal?.status === "promoted") {
        nextState = rollbackMaterializedHarnessPatch({
          state: nextState,
          proposalId: proposal.id,
          dataDir: options.dataDir,
          orgModel: options.orgModel,
        }).nextState;
      }
      const done: RolloutJournalRecord = {
        ...rec,
        status: "completed",
        completedAtMs: options.nowMs ?? Date.now(),
      };
      options.store.saveRolloutJournal(done);
      reconciledCount += 1;
    } else if (rec.action === "activate") {
      if (proposal?.status === "promoted") {
        if (safeTarget && typeof rec.proposedContent === "string") {
          mkdirSync(dirname(safeTarget), { recursive: true });
          writeFileSync(safeTarget, rec.proposedContent, "utf8");
        }
        options.store.saveRolloutJournal({
          ...rec,
          status: "completed",
          completedAtMs: options.nowMs ?? Date.now(),
        });
      } else {
        // Crash occurred after touching disk but before state committed "promoted" -> roll back disk cleanly.
        if (safeTarget) {
          if (typeof rec.previousContent === "string") {
            mkdirSync(dirname(safeTarget), { recursive: true });
            writeFileSync(safeTarget, rec.previousContent, "utf8");
          } else if (existsSync(safeTarget)) {
            rmSync(safeTarget, { force: true });
          }
        }
        options.store.saveRolloutJournal({
          ...rec,
          status: "failed",
          completedAtMs: options.nowMs ?? Date.now(),
          error: "Interrupted activation rolled back cleanly on startup reconciliation",
        });
      }
      reconciledCount += 1;
    }
  }

  return {
    nextState,
    reconciledCount,
    preservedOutboxKeys: [...preservedOutboxKeys],
  };
}
