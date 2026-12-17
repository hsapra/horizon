import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import {
  type Crew,
  type HorizonWorkbenchState,
  type MetaAgentKind,
  type SessionRecord,
  isExternalWriteTool,
  isRecordedExternalWrite,
  toolResultFailed,
} from "@horizon/core";
import type { FeedbackMatchInput } from "@horizon/meta";
import { type ConnectedMcpServer, DEFAULT_CONNECTOR_REGISTRY } from "@horizon/proxy";
import { canonicalIdempotencyKey } from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { formatBacklogDigest, readBacklog, readOutcomeLog } from "./crew-backlog.js";
import { stalledReading } from "./crew-dispatch.js";
import { crewSlug, loadCrewHarnessFiles } from "./daemon-helpers.js";
import { readFleetTopology } from "./fleet-topology-store.js";
import { deriveExternalWriteIdentity } from "./runner-helpers.js";
import type { EncryptedHostVault } from "./vault.js";

const execFileAsync = promisify(execFile);

export interface MetaForensicsContext {
  readonly getState: () => HorizonWorkbenchState;
  readonly crew: Crew;
  readonly sessions: readonly SessionRecord[];
  readonly dataDir: string;
  readonly wiki: OrgWiki;
  readonly secretVault: EncryptedHostVault;
  readonly mcpServers: readonly ConnectedMcpServer[];
}

export function collectSignals(input: MetaForensicsContext): {
  readonly feedback: FeedbackMatchInput[];
  readonly kind: MetaAgentKind;
  readonly errorTools: string[];
} {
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
      } else if (evt.kind === "tool_call" && toolResultFailed(evt.result)) {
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
        : recentFailed >= 2 ||
            input.crew.responsibilities.some((r) =>
              r.metrics.some((m) => stalledReading(m, input.sessions)),
            )
          ? "entropy-explorer"
          : "cost-compressor";
  return { feedback, kind, errorTools: [...errorTools] };
}

/** Builds a clean unified diff preview up to 120 lines. */
export function makeDiff(prev: string, next: string): string {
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
  const combined = [
    ...prevLines.slice(Math.max(0, prefix - 2), prefix).map((l) => `  ${l}`),
    ...prevLines.slice(prefix, prevLines.length - suffix).map((l) => `- ${l}`),
    ...nextLines.slice(prefix, nextLines.length - suffix).map((l) => `+ ${l}`),
    ...prevLines
      .slice(prevLines.length - suffix, prevLines.length - suffix + 2)
      .map((l) => `  ${l}`),
  ];
  return combined.length > 120
    ? [...combined.slice(0, 120), `  ... (${combined.length - 120} more diff lines)`].join("\n")
    : combined.join("\n");
}

function summarizeToolResult(result: unknown): string {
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
 * Builds a bounded forensic dossier from live traces, workspace files, Org LLM Wiki,
 * connector availability, fleet agents, KPIs, and prior Meta-Proposals.
 */
export interface MinedSoftwareCandidate {
  readonly tools: readonly string[];
  readonly sessionCount: number;
  readonly totalCalls: number;
  readonly suggestedTrigger: "schedule" | "event";
}

export interface TracePatternReport {
  readonly totalSessions: number;
  readonly scheduledChecks: number;
  readonly scheduledCheckCostUsd: number;
  readonly duplicateExternalWrites: number;
  readonly unverifiedDeliverySessions: number;
  readonly sessionsWithPriorVerification: number;
  readonly softwareCandidates: readonly MinedSoftwareCandidate[];
}

export function isLiveServiceSession(s: SessionRecord): boolean {
  return (
    s.mode === "live" &&
    s.scope === "service" &&
    !s.fork &&
    !s.events.some(
      (e) =>
        (e.kind === "inbound_trigger" && e.payload.mode === "dry_run") ||
        ("scope" in e && e.scope === "personal"),
    )
  );
}

/** A typed schedule distinguishes polling candidates from user and webhook requests.
 * A worker pass only describes the trace before a write. It cannot establish that
 * the reviewer checked the same artifact or that a downstream outcome occurred.
 */
export function mineRecurringToolPatterns(sessions: readonly SessionRecord[]): TracePatternReport {
  let totalSessions = 0;
  let scheduledChecks = 0;
  let scheduledCheckCostUsd = 0;
  let duplicateExternalWrites = 0;
  let unverifiedDeliverySessions = 0;
  let sessionsWithPriorVerification = 0;
  const seenExternalWriteKeys = new Set<string>();
  const reads = new Map<string, { sessions: number; calls: number; scheduled: number }>();

  for (const s of sessions) {
    if (!isLiveServiceSession(s)) continue;
    totalSessions++;
    const triggers = s.events.filter((e) => e.kind === "inbound_trigger");
    const scheduled =
      triggers.length === 1 &&
      triggers[0]?.triggerKind === "schedule" &&
      triggers[0].provenance === "recorded";
    const readToolsInSession = new Set<string>();
    let toolCalls = 0;
    let hasExternalWrite = false;
    let unverified = false;
    let verified = false;
    for (const evt of s.events) {
      if (evt.kind === "worker_status" && evt.mode === "verify") {
        verified =
          evt.status === "completed" &&
          (!evt.completionStatus || evt.completionStatus === "completed") &&
          evt.verdict === "pass" &&
          (evt.toolCalls ?? 0) > 0;
      }
      if (evt.kind !== "tool_call") continue;
      toolCalls++;
      if (evt.effect === "write") {
        if (isRecordedExternalWrite(evt)) {
          hasExternalWrite = true;
          if (!verified) unverified = true;
          const { logicalOpKey, identityArgs } = deriveExternalWriteIdentity(evt.tool, evt.args);
          const key = canonicalIdempotencyKey({
            crewId: s.crewId,
            logicalOpKey,
            actionType: evt.tool,
            args: identityArgs,
          });
          if (seenExternalWriteKeys.has(key)) duplicateExternalWrites++;
          seenExternalWriteKeys.add(key);
        }
        // A prior check cannot attest to work that has since changed.
        verified = false;
        continue;
      }
      if (
        !isExternalWriteTool(evt.tool) ||
        evt.tool.startsWith("program:") ||
        !evt.provenance.some((p) => p.kind === "recorded") ||
        toolResultFailed(evt.result)
      )
        continue;
      const counts = reads.get(evt.tool) ?? { sessions: 0, calls: 0, scheduled: 0 };
      counts.calls++;
      if (!readToolsInSession.has(evt.tool)) {
        counts.sessions++;
        if (scheduled) counts.scheduled++;
        readToolsInSession.add(evt.tool);
      }
      reads.set(evt.tool, counts);
    }
    if (unverified) unverifiedDeliverySessions++;
    else if (hasExternalWrite) sessionsWithPriorVerification++;

    if (
      scheduled &&
      s.outcome?.passed &&
      !s.workItemId &&
      !Object.keys(s.outcome.kpiReadings ?? {}).length &&
      toolCalls <= 1 &&
      readToolsInSession.size === toolCalls &&
      !s.events.some((e) => e.kind === "worker_status") &&
      s.events.some((e) => e.kind === "llm_turn")
    ) {
      scheduledChecks++;
      for (const e of s.events) {
        if (e.kind === "llm_turn") scheduledCheckCostUsd += e.costUsd;
      }
    }
  }
  const softwareCandidates: MinedSoftwareCandidate[] = [...reads]
    .filter(([, counts]) => counts.sessions >= 3)
    .sort((a, b) => b[1].calls - a[1].calls)
    .slice(0, 5)
    .map(([tool, counts]) => ({
      tools: [tool],
      sessionCount: counts.sessions,
      totalCalls: counts.calls,
      suggestedTrigger: counts.scheduled >= 3 ? "schedule" : "event",
    }));
  return {
    totalSessions,
    scheduledChecks,
    scheduledCheckCostUsd,
    duplicateExternalWrites,
    unverifiedDeliverySessions,
    sessionsWithPriorVerification,
    softwareCandidates,
  };
}

export function buildForensicDigest(
  input: MetaForensicsContext,
  feedback: readonly FeedbackMatchInput[],
): string {
  const state = input.getState();
  const slug = crewSlug(input.crew.id);
  const crewDir = join(input.dataDir, "crews", slug);

  const connectorStatus = DEFAULT_CONNECTOR_REGISTRY.ids().map(
    (id) => `${id}=${input.secretVault.getNamed(id) ? "connected" : "NOT connected"}`,
  );
  const mcpNames = input.mcpServers
    .filter((s) => s.status === "connected")
    .map((s) => `${s.name} (${s.tools.length} tools)`);

  const artifactMetaByPath = new Map(
    state.artifacts
      .filter((a) => a.crewId === input.crew.id && a.kind !== "trace")
      .map((a) => [a.path, a]),
  );
  const allHarnessFiles = loadCrewHarnessFiles(input.dataDir, input.crew.id, state.artifacts).slice(
    0,
    16,
  );
  const fleetAgentLines = (input.crew.fleet?.agents ?? []).map(
    (a) => `- ${a.name} (${a.model}): ${a.role}`,
  );
  const planPath = join(crewDir, "PLAN.md");
  const fullPlan = existsSync(planPath) ? readFileSync(planPath, "utf8") : "";
  const planExcerpt = fullPlan.slice(0, 1_600);
  const memoryPath = join(crewDir, "MEMORY.md");
  const fullMemory = existsSync(memoryPath) ? readFileSync(memoryPath, "utf8") : "";
  const memoryExcerpt = fullMemory.slice(0, 1_600);
  const backlogItems = readBacklog(crewDir);
  const backlogDigest = backlogItems.length > 0 ? formatBacklogDigest(backlogItems, 2_400) : "";
  const outcomeEntries = readOutcomeLog(crewDir, 50);
  const fleetTopology = readFleetTopology(crewDir) ?? input.crew.fleet?.topology ?? null;
  const current = input.sessions.filter(
    (s) =>
      s.configVersion === input.crew.harnessVersion &&
      s.scope === "service" &&
      s.mode === "live" &&
      !s.fork,
  );
  const topologyAgentLines =
    fleetTopology?.agents.map((a) => {
      const owned = current.filter((s) => s.activeAgentId === a.id).length;
      const finished = current.flatMap((s) =>
        s.events.flatMap((e) =>
          e.kind === "worker_status" && e.agentId === a.id && e.status !== "running" ? [e] : [],
        ),
      );
      const failed = finished.filter((w) => w.status === "failed" || w.verdict === "fail").length;
      const reviews = finished.filter(
        (w) => w.verdict === "pass" && w.status === "completed",
      ).length;
      return `- [${a.status}] ${a.id} (${a.name}) mode=${a.mode} tier=${a.modelTier} spec=${a.specPath} skills=[${a.boundSkills.join(", ")}] tools=[${a.allowedTools.join(", ") || "default"}] this version: primary=${owned}, delegated=${finished.length}, failed delegates=${failed}, passing reviews=${reviews}`;
    }) ?? [];
  const topologyRouteLines = fleetTopology
    ? fleetTopology.routes.map((r) => {
        const trig =
          r.trigger.kind === "event"
            ? `event:${r.trigger.topic}`
            : r.trigger.kind === "stage"
              ? `stage:${r.trigger.stage}`
              : "schedule";
        const par =
          r.parallelTargetIds && r.parallelTargetIds.length > 0
            ? ` + parallel=[${r.parallelTargetIds.join(", ")}]`
            : "";
        return `- ${r.id}: ${trig} -> ${r.targetKind}:${r.targetId}${par}`;
      })
    : [];

  // Collect unmet role requests emitted by strict-roster `fleet.delegate` rejections
  const roleRequests = new Map<string, { label: string; count: number; sampleTask: string }>();
  for (const s of input.sessions) {
    for (const evt of s.events) {
      if (evt.kind === "inbound_trigger" && evt.topic === "fleet.role_request") {
        const reqRole =
          typeof evt.payload.requestedRole === "string" ? evt.payload.requestedRole.trim() : "";
        if (!reqRole) {
          continue;
        }
        const key = reqRole.toLowerCase();
        const prev = roleRequests.get(key) ?? {
          label: reqRole,
          count: 0,
          sampleTask:
            typeof evt.payload.taskPreview === "string"
              ? evt.payload.taskPreview.slice(0, 140)
              : "",
        };
        prev.count += 1;
        roleRequests.set(key, prev);
      }
    }
  }
  const roleRequestLines = [...roleRequests.values()]
    .sort((a, b) => b.count - a.count)
    .map(
      (info) =>
        `- "${info.label}" requested ${info.count}x (unregistered in fleet.json)${info.sampleTask ? ` — e.g. ${info.sampleTask}` : ""}`,
    );

  // Per-harnessVersion & per-agentId live outcome scorecards (sessions + OUTCOMES.jsonl)
  interface ScorecardBucket {
    sessions: number;
    passed: number;
    scoreSum: number;
    costUsd: number;
    positiveOutcomes: number;
    negativeOutcomes: number;
  }
  const emptyBucket = (): ScorecardBucket => ({
    sessions: 0,
    passed: 0,
    scoreSum: 0,
    costUsd: 0,
    positiveOutcomes: 0,
    negativeOutcomes: 0,
  });
  const versionScorecards = new Map<string, ScorecardBucket>();
  const agentScorecards = new Map<string, ScorecardBucket>();
  for (const s of input.sessions) {
    const sessCost = s.events.reduce((sum, e) => sum + (e.kind === "llm_turn" ? e.costUsd : 0), 0);
    const sessScore = s.outcome?.primaryScore ?? (s.outcome?.passed ? 0.85 : 0.25);
    const sessPassed = s.outcome?.passed === true ? 1 : 0;

    const vKey = s.configVersion || "unknown";
    const vb = versionScorecards.get(vKey) ?? emptyBucket();
    vb.sessions += 1;
    vb.passed += sessPassed;
    vb.scoreSum += sessScore;
    vb.costUsd += sessCost;
    versionScorecards.set(vKey, vb);

    if (s.activeAgentId) {
      const ab = agentScorecards.get(s.activeAgentId) ?? emptyBucket();
      ab.sessions += 1;
      ab.passed += sessPassed;
      ab.scoreSum += sessScore;
      ab.costUsd += sessCost;
      agentScorecards.set(s.activeAgentId, ab);
    }
  }
  for (const o of outcomeEntries) {
    // Approval grants permission. A measurement may show a regression.
    const isPos = o.kind === "pr_merged";
    const isNeg =
      o.kind === "pr_closed_unmerged" ||
      o.kind === "inbox_rejected" ||
      o.kind === "steering_correction";
    if (!isPos && !isNeg) {
      continue;
    }
    if (o.harnessVersion) {
      const vb = versionScorecards.get(o.harnessVersion) ?? emptyBucket();
      if (isPos) {
        vb.positiveOutcomes += 1;
      } else {
        vb.negativeOutcomes += 1;
      }
      versionScorecards.set(o.harnessVersion, vb);
    }
    if (o.agentId) {
      const ab = agentScorecards.get(o.agentId) ?? emptyBucket();
      if (isPos) {
        ab.positiveOutcomes += 1;
      } else {
        ab.negativeOutcomes += 1;
      }
      agentScorecards.set(o.agentId, ab);
    }
  }
  const formatScorecard = (label: string, b: ScorecardBucket): string => {
    const avgScore = b.sessions > 0 ? (b.scoreSum / b.sessions).toFixed(2) : "n/a";
    const passPct = b.sessions > 0 ? `${Math.round((b.passed / b.sessions) * 100)}%` : "n/a";
    return `- ${label}: ${b.sessions} run(s), pass=${passPct}, avgScore=${avgScore}, cost=$${b.costUsd.toFixed(3)}, outcomes=+${b.positiveOutcomes}/-${b.negativeOutcomes}`;
  };
  const versionScorecardLines = [...versionScorecards.entries()].map(([ver, b]) =>
    formatScorecard(ver, b),
  );
  const agentScorecardLines = [...agentScorecards.entries()].map(([aid, b]) =>
    formatScorecard(aid, b),
  );
  const learnedRules = [
    ...state.proceduralMemory
      .filter((r) => r.crewName === input.crew.name || r.scope === "shared-org")
      .map((r) => r.rule),
    ...state.inbox
      .filter((i) => i.crewId === input.crew.id && i.status === "resolved" && i.resolutionNote)
      .map((i) => `${i.title}: ${i.resolutionNote}`),
  ];
  const wikiPages = input.wiki
    .listPages({ teamIds: [...input.crew.access.sharedTeams] })
    .slice(0, 10);
  const priorProposals = state.metaProposals
    .filter((p) => p.crewId === input.crew.id)
    .slice(0, 10)
    .map(
      (p) =>
        `- [${p.status}] (${p.targetKind ?? "harness"}) ${p.targetPath}: ${p.title} (${p.gateDecision?.reason ?? p.metricImpact})`,
    );
  const activeNudges = (input.crew.nudges ?? []).filter((n) => n.trim().length > 0).slice(0, 6);
  const resolvedInboxLines = state.inbox
    .filter((i) => i.crewId === input.crew.id && i.status === "resolved")
    .slice(0, 8)
    .map(
      (i) =>
        `- [${i.category}] ${i.title}${i.pausedBy ? ` (pausedBy: ${i.pausedBy})` : ""} => ${i.resolutionNote ?? "resolved"}`,
    );

  const toolCounts = new Map<string, number>();
  const execCmdCounts = new Map<string, number>();
  const persistedAgentNames = new Set(
    allHarnessFiles
      .filter((a) => a.path.startsWith("agents/") && a.path.endsWith(".md"))
      .map((a) => a.path.slice("agents/".length, -".md".length).toLowerCase()),
  );
  const workerStats = new Map<
    string,
    {
      role: string;
      mode: string;
      runs: number;
      totalSteps: number;
      totalTools: number;
      totalCost: number;
      passCount: number;
      failCount: number;
    }
  >();
  const recordWorkerObservation = (obs: {
    readonly role: string;
    readonly mode: string;
    readonly stepsUsed: number;
    readonly toolCalls: number;
    readonly costUsd: number;
    readonly verdict?: "pass" | "fail";
    readonly failed?: boolean;
  }): void => {
    const key = `${obs.role.toLowerCase()}::${obs.mode}`;
    const prev = workerStats.get(key) ?? {
      role: obs.role,
      mode: obs.mode,
      runs: 0,
      totalSteps: 0,
      totalTools: 0,
      totalCost: 0,
      passCount: 0,
      failCount: 0,
    };
    prev.runs += 1;
    prev.totalSteps += obs.stepsUsed;
    prev.totalTools += obs.toolCalls;
    prev.totalCost += obs.costUsd;
    if (obs.verdict === "pass") {
      prev.passCount += 1;
    } else if (obs.verdict === "fail" || obs.failed) {
      prev.failCount += 1;
    }
    workerStats.set(key, prev);
  };
  for (const s of input.sessions) {
    const countedWorkerIds = new Set<string>();
    for (const evt of s.events) {
      if (evt.kind === "worker_status" && evt.status !== "running") {
        countedWorkerIds.add(evt.workerId);
        recordWorkerObservation({
          role: evt.role,
          mode: evt.mode,
          stepsUsed: evt.stepsUsed ?? 1,
          toolCalls: evt.toolCalls ?? 0,
          costUsd: evt.costUsd ?? 0,
          ...(evt.verdict ? { verdict: evt.verdict } : {}),
          failed: evt.status === "failed",
        });
      }
    }
    for (const evt of s.events) {
      if (evt.kind !== "tool_call") {
        continue;
      }
      toolCounts.set(evt.tool, (toolCounts.get(evt.tool) ?? 0) + 1);
      if (evt.tool === "sandbox.exec" && typeof evt.args.command === "string") {
        const key = evt.args.command.trim().slice(0, 90);
        execCmdCounts.set(key, (execCmdCounts.get(key) ?? 0) + 1);
      }
      if (
        evt.tool === "fleet.delegate" &&
        evt.result &&
        typeof evt.result === "object" &&
        !Array.isArray(evt.result)
      ) {
        const resRec = evt.result as { results?: unknown };
        const items = Array.isArray(resRec.results) ? resRec.results : [];
        for (const item of items) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            continue;
          }
          const w = item as Record<string, unknown>;
          if (typeof w.workerId === "string" && countedWorkerIds.has(w.workerId)) {
            continue;
          }
          const role = typeof w.role === "string" ? w.role.trim() : "";
          if (!role) {
            continue;
          }
          const mode = typeof w.mode === "string" ? w.mode : "read_only";
          const verdict = w.verdict === "pass" || w.verdict === "fail" ? w.verdict : undefined;
          recordWorkerObservation({
            role,
            mode,
            stepsUsed: typeof w.stepsUsed === "number" ? w.stepsUsed : 1,
            toolCalls: typeof w.toolCalls === "number" ? w.toolCalls : 0,
            costUsd: typeof w.costUsd === "number" ? w.costUsd : 0,
            ...(verdict ? { verdict } : {}),
          });
        }
      }
    }
  }
  const workerLines = [...workerStats.values()]
    .sort((a, b) => b.runs - a.runs)
    .slice(0, 10)
    .map((w) => {
      const slugRole = w.role
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "");
      const origin = persistedAgentNames.has(slugRole) ? "persisted" : "ad-hoc";
      const verdictPart =
        w.passCount + w.failCount > 0 ? ` verdicts=${w.passCount}pass/${w.failCount}fail` : "";
      return `  - ${w.role} [${w.mode}, ${origin}]: ${w.runs} run(s), avgSteps=${(w.totalSteps / w.runs).toFixed(1)}, avgTools=${(w.totalTools / w.runs).toFixed(1)}, cost=$${w.totalCost.toFixed(3)}${verdictPart}`;
    });
  const topTools = [...toolCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, n]) => `${name} (${n}x)`);
  const repeatedCmds = [...execCmdCounts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([cmd, n]) => `(${n}x) ${cmd}`);

  const recentSessions = input.sessions.slice(-5);
  const lowSignalLoopCount = recentSessions.filter(
    (s) => s.outcome?.scoreLabel === "low-signal-research",
  ).length;
  const patternReport = mineRecurringToolPatterns(input.sessions);
  const scoreTrendLines = recentSessions.map((s, idx) => {
    const sc = s.outcome?.primaryScore;
    const lbl = s.outcome?.scoreLabel ?? (s.outcome?.passed ? "passed" : "failed");
    const ax = s.outcome?.outcomeAxes;
    const axText = ax
      ? ` [exec=${ax.executionScore.toFixed(2)}, delivery=${ax.deliveryScore.toFixed(2)}, objective=${ax.objectiveScore !== null ? ax.objectiveScore.toFixed(2) : "pending"}]`
      : "";
    const bd = s.outcome?.scoreBreakdown;
    const bdText = bd
      ? ` (hygiene=${bd.executionHygiene}, discovery=${bd.discoveryRigor}, delivery=${bd.deliveryVerification}, feedback=${bd.outcomeFeedback})`
      : "";
    return `  - Run ${idx + 1} [${s.sessionId}]: score=${sc !== undefined ? sc.toFixed(2) : "n/a"} label=${lbl}${axText}${bdText}`;
  });

  const recentTraces = recentSessions.map((s, idx) => {
    const toolLines = s.events
      .filter((e): e is Extract<typeof e, { kind: "tool_call" }> => e.kind === "tool_call")
      .slice(0, 10)
      .map(
        (e) =>
          `    • ${e.tool}(${JSON.stringify(e.args).slice(0, 140)}) => ${summarizeToolResult(e.result)}`,
      );
    const llmTurns = s.events.filter((e) => e.kind === "llm_turn").length;
    const totalCost = s.events.reduce((sum, e) => sum + (e.kind === "llm_turn" ? e.costUsd : 0), 0);
    const scorePart =
      s.outcome?.primaryScore !== undefined
        ? ` score=${s.outcome.primaryScore.toFixed(2)}${s.outcome.scoreLabel ? ` (${s.outcome.scoreLabel})` : ""}`
        : "";
    return [
      `  Session ${idx + 1} [${s.sessionId}] passed=${Boolean(s.outcome?.passed)}${scorePart} llmTurns=${llmTurns} cost=$${totalCost.toFixed(3)}`,
      `  Summary: ${(s.outcome?.summary ?? "").slice(0, 200)}`,
      ...toolLines,
    ].join("\n");
  });

  const kpiLines = input.crew.responsibilities
    .flatMap((r) => r.metrics)
    .map((m) => {
      const recent = (m.series ?? [])
        .map((v, i) => `${v}@${m.seriesSessionIds?.[i] ?? "unknown"}`)
        .slice(-3);
      return `- ${m.label}: current=${m.current} (target ${m.target}), readings=${recent.join(", ") || "unmeasured"}${stalledReading(m, input.sessions) ? " (flat, target not established)" : ""}`;
    });

  return [
    `Crew: ${input.crew.name} (${input.crew.harnessVersion})`,
    `Goal: ${input.crew.goal?.headline ?? input.crew.summary}`,
    `Guardrails: ${(input.crew.guardrails ?? []).join(" | ") || "Standard"}`,
    `Host connectors: ${connectorStatus.join(", ")}${mcpNames.length > 0 ? ` | MCP: ${mcpNames.join(", ")}` : ""}`,
    "",
    "Active fleet agents:",
    ...(fleetAgentLines.length > 0 ? fleetAgentLines : ["- Default crew lead only"]),
    ...(topologyAgentLines.length > 0
      ? [
          "",
          `Persistent fleet topology (fleet.json · strictRoster=${Boolean(fleetTopology?.strictRoster)}):`,
          ...topologyAgentLines,
          ...(topologyRouteLines.length > 0 ? ["Routes:", ...topologyRouteLines] : []),
        ]
      : []),
    ...(roleRequestLines.length > 0
      ? [
          "",
          "Unmet persistent role requests (fleet.role_request — consider adding a persistent agent to fleet.json + agents/<id>.md if recurring):",
          ...roleRequestLines,
        ]
      : []),
    ...(versionScorecardLines.length > 0
      ? ["", "Harness version outcome scorecards:", ...versionScorecardLines]
      : []),
    ...(agentScorecardLines.length > 0
      ? ["", "Per-agent persistent outcome scorecards:", ...agentScorecardLines]
      : []),
    "",
    "Tracked KPIs:",
    ...(kpiLines.length > 0 ? kpiLines : ["- None"]),
    "",
    "Recent run score breakdown & quality trend:",
    ...(scoreTrendLines.length > 0 ? scoreTrendLines : ["- None"]),
    ...(lowSignalLoopCount >= 2
      ? [
          `  ⚠ ALERT: ${lowSignalLoopCount}/${recentSessions.length} recent runs scored as "low-signal-research" (0 backlog updates, 0 Code-Mode scripts, 0 code edits, 0 deliverables). Prioritize upgrading agents/lead.md or compiling a $0 Code-Mode analytics script under scripts/ to break the repetitive research loop!`,
        ]
      : []),
    ...(outcomeEntries.length > 0
      ? [
          "",
          "Real-world outcome log (OUTCOMES.jsonl — Inbox rulings, human steering, PR merges/closed-unmerged, measured outcomes):",
          ...outcomeEntries
            .slice(-20)
            .map(
              (o) =>
                `- [${o.kind}] ${o.timestamp.slice(0, 19)}${o.harnessVersion ? ` (${o.harnessVersion}${o.agentId ? ` · ${o.agentId}` : ""})` : ""} ${o.summary}${o.prUrl ? ` (${o.prUrl})` : ""}`,
            ),
        ]
      : []),
    ...(backlogDigest ? ["", "Structured Work Backlog (BACKLOG.json):", backlogDigest] : []),
    ...(learnedRules.length > 0
      ? [
          "",
          "Authoritative Learned Rules & Inbox Rulings (check agents/*.md, PLAN.md, and MEMORY.md for any semantic drift against these and active steering nudges):",
          ...learnedRules.slice(0, 10).map((r) => `- ${r}`),
        ]
      : []),
    "",
    `Tool frequency across ${input.sessions.length} runs: ${topTools.join(", ") || "none"}`,
    ...(patternReport.scheduledChecks >= 3 ||
    patternReport.softwareCandidates.length > 0 ||
    patternReport.unverifiedDeliverySessions > 0
      ? [
          "",
          "Mined Meta-Harness Opportunities (evolve BOTH Intelligence AND Autonomous $0 Software):",
          ...(patternReport.scheduledChecks >= 3
            ? [
                `- Review ${patternReport.scheduledChecks} of ${patternReport.totalSessions} runs for repeated polling. These scheduled checks recorded no writes, assigned work or KPI readings. Verify that skipping a check preserves its outcome before recommending automation.`,
              ]
            : []),
          ...(patternReport.unverifiedDeliverySessions > 0
            ? [
                `- Unverified deliveries detected: ${patternReport.unverifiedDeliverySessions} session(s) recorded external writes without a preceding verifier pass in the same session. Check the work item for independent review in a separate session.`,
              ]
            : []),
          ...patternReport.softwareCandidates.map(
            (c) =>
              `- Software graduation candidate: ${c.tools.join(" -> ")} appeared across ${c.sessionCount} sessions (${c.totalCalls} total calls; suggested trigger: ${c.suggestedTrigger}).`,
          ),
        ]
      : []),
    ...(workerLines.length > 0
      ? [
          "Delegated worker performance (promote high-value ad-hoc roles into agents/<role>.md, re-tier/prune expensive roles, or compile repeated read_only audits into scripts/):",
          ...workerLines,
        ]
      : []),
    ...(repeatedCmds.length > 0
      ? [`Repeated shell commands:\n${repeatedCmds.map((c) => `  - ${c}`).join("\n")}`]
      : []),
    "",
    "Existing harness files (agents/lead.md, agents/verifier.md, agents/*.md, skills/*.md, routines/*.md, scripts/*.py, evals/*.py):",
    ...(allHarnessFiles.length > 0
      ? allHarnessFiles.map((f) => {
          const meta = artifactMetaByPath.get(f.path);
          const header = meta
            ? `- ${f.path} (${meta.runsLast7d} runs): ${meta.summary}`
            : `- ${f.path}`;
          return `${header}\n\`\`\`\n${f.content.slice(0, 500)}\n\`\`\``;
        })
      : ["- None yet"]),
    ...(activeNudges.length > 0
      ? ["", "Active live steering nudges:", ...activeNudges.map((n) => `- ${n}`)]
      : []),
    ...(planExcerpt ? ["", `Current PLAN.md:\n${planExcerpt}`] : []),
    ...(memoryExcerpt ? ["", `Current MEMORY.md:\n${memoryExcerpt}`] : []),
    ...(wikiPages.length > 0
      ? ["", "Org LLM Wiki pages:", ...wikiPages.map((p) => `- ${p.path}: ${p.title}`)]
      : []),
    ...(priorProposals.length > 0
      ? [
          "",
          "Prior Meta-Proposals (learn from prior outcomes; do NOT duplicate promoted, rejected, or open proposals):",
          ...priorProposals,
        ]
      : []),
    ...(resolvedInboxLines.length > 0
      ? ["", "Recent Inbox approvals & rejections:", ...resolvedInboxLines]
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

export async function verifyScriptSyntax(
  targetPath: string,
  content: string,
): Promise<{ readonly ok: boolean; readonly error?: string }> {
  const ext = extname(targetPath).toLowerCase();
  const dir = mkdtempSync(join(tmpdir(), "horizon-meta-syntax-"));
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
