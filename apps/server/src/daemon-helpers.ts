import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  type Crew,
  type HarnessArtifact,
  type ModelRoute,
  type ResponsibilityMetric,
  type SessionRecord,
  parseAgentHarnessSpec,
} from "@horizon/core";
import type { OrgModelConfig } from "./llm-adapter.js";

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
  if (spec.isLead) {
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
      agents: nextAgents.slice(0, 12),
    },
  };
}

export function attachScriptToFleet(crew: Crew, artifact: HarnessArtifact, scriptId: string): Crew {
  if (!crew.fleet) {
    return crew;
  }
  const exists = crew.fleet.scripts.some((s) => s.path === artifact.path);
  return {
    ...crew,
    fleet: {
      ...crew.fleet,
      scripts: exists
        ? crew.fleet.scripts.map((s) =>
            s.path === artifact.path ? { ...s, runsLast7d: s.runsLast7d + 1 } : s,
          )
        : [
            ...crew.fleet.scripts,
            { id: scriptId, path: artifact.path, runsLast7d: artifact.runsLast7d },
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
    delta: `${stats.runsCompleted} ${stats.runsCompleted === 1 ? "run" : "runs"} · waiting for first measured reading`,
    status: stats.passRatePct >= 80 ? "on_track" : "watch",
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
): Crew {
  const spentTodayUsd = Number(((crew.spentTodayUsd ?? 0) + costUsd).toFixed(4));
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
