import { createHash } from "node:crypto";
import {
  type Crew,
  type FleetTopology,
  type InboxItem,
  type ResponsibilityMetric,
  type SessionRecord,
  type WorkItem,
  isExternalWriteTool as isExternalTool,
  metricProgress,
  resolveFleetRoute,
  selectActionableWorkItems,
} from "@horizon/core";
import type { RuntimeStore } from "@horizon/runtime";
import {
  readBacklog,
  recordBacklogOutcome,
  recordWorkDelivery,
  upsertBacklogItem,
} from "./crew-backlog.js";
import type { CrewRunOutput, InboundCrewTrigger } from "./crew-runner.js";

// Work belongs in the backlog. This small checkpoint remembers only which inputs
// a paid turn has consumed, including when no work item exists yet.
interface Cursor {
  steering: string;
  nextAt: number | null;
  lastFocus?: string;
  lastStage?: WorkItem["status"];
  lastOwner?: string;
  approval?: string;
  stalled?: string;
}

function steeringKey(crew: Crew) {
  return createHash("sha256")
    .update(JSON.stringify([crew.goal?.headline, crew.goal?.targetLabel, crew.nudges ?? []]))
    .digest("hex");
}

function isParked(item: WorkItem) {
  return item.status === "waiting" || item.status === "blocked";
}

export function planDispatch(
  store: RuntimeStore,
  crew: Crew,
  items: readonly WorkItem[],
  inbox: readonly InboxItem[],
  now: number,
  trigger?: InboundCrewTrigger,
  wake: "timer" | "tick" | "force" = "tick",
) {
  const previous = store.getStep("dispatch", crew.id).value as Cursor | undefined;
  const steering = steeringKey(crew);
  const fresh = previous ? previous.steering !== steering : Boolean(crew.nudges?.length);
  const resolved = new Set(
    inbox.filter((i) => i.crewId === crew.id && i.status === "resolved").map((i) => i.id),
  );
  const decision = previous?.approval && resolved.has(previous.approval);
  const explicit = fresh || decision || wake === "force" || trigger?.topic === "crew.run.triggered";
  const actionable = selectActionableWorkItems(items, items.length);
  const pending = items.filter(isParked);
  const target = trigger?.entityKey;
  const matched = trigger
    ? (pending.find(
        (item) =>
          target &&
          (item.id === target || item.entityKey === target || item.waitingDependency === target) &&
          (!item.waitingDependency ||
            item.waitingDependency === trigger.topic ||
            item.waitingDependency === target),
      ) ?? pending.find((item) => !target && item.waitingDependency === trigger.topic))
    : pending.find(
        (item) =>
          (item.waitingDependency && resolved.has(item.waitingDependency)) ||
          (item.wakeAtMs !== undefined && item.wakeAtMs <= now) ||
          (!previous && !item.waitingDependency && !item.wakeAtMs && item.status === "waiting"),
      );
  const addressed = target
    ? actionable.find((i) => i.id === target || i.entityKey === target)
    : undefined;
  const resumed =
    matched ?? (explicit ? pending.find((i) => i.id === previous?.lastFocus) : undefined);
  const deferred = wake === "timer" && previous?.nextAt != null && previous.nextAt > now;
  const next = actionable.find(
    (i) => !deferred || i.id !== previous?.lastFocus || i.status !== previous?.lastStage,
  );
  const focus = addressed ?? resumed ?? (!trigger || explicit ? next : undefined);
  const canDiscover =
    !pending.length && (crew.goal?.progress ?? 0) < 1 && previous?.nextAt !== null;
  const ready = Boolean(explicit || trigger || matched || focus || (canDiscover && !deferred));
  return { ready, focus, actionable, steering, previous, fresh, explicit };
}

export function routeDispatch(
  topology: FleetTopology,
  focus: WorkItem | undefined,
  trigger?: InboundCrewTrigger,
  resumeOwner?: string,
) {
  // An independent verifier gets a fresh context. Changing stages does not
  // replace the accountable owner on the item.
  const owner = focus?.status === "verifying" ? undefined : (focus?.ownerRole ?? resumeOwner);
  const active = focus && isParked(focus) ? { ...focus, status: "ready" as const } : focus;
  const route = resolveFleetRoute(topology, {
    activeWorkItems: active ? [active] : [],
    ...(owner ? { preferredAgentId: owner } : {}),
    ...(trigger && active?.status !== "verifying" ? { trigger } : {}),
  });
  if (!focus || !route) return route;
  return { ...route, focusWorkItem: focus };
}

// Only declared, successfully saved deliverables enter review. An existing work
// item uses its own completion policy. Verifying a file cannot establish a KPI.
function reviewOutput(
  crewDir: string,
  topology: FleetTopology | undefined,
  plan: ReturnType<typeof planDispatch>,
  run: CrewRunOutput,
  now: number,
) {
  const { session } = run;
  const focus = plan.focus;
  if (!session.activeAgentId || !session.outcome?.passed || run.createdInboxItems.length) return;
  const prior = focus?.deliveryReceipts.filter((r) => r.kind === "workspace_file") ?? [];
  if (focus?.status === "verifying") {
    if (!prior.length) return;
    const reviewed = readBacklog(crewDir).find((i) => i.id === focus.id);
    const last = reviewed?.verificationReceipts.at(-1);
    if (
      last?.verdict === "pass" &&
      last.verifier === session.activeAgentId &&
      last.provenance === "recorded" &&
      reviewed &&
      reviewed.revision > focus.revision &&
      prior.every((r) => last.verifiedScopes?.includes(r.target))
    ) {
      recordBacklogOutcome(crewDir, { id: focus.id, status: "completed" }, now);
    }
    return;
  }
  if (
    !topology?.agents.some(
      (a) => a.mode === "verify" && a.status === "active" && a.id !== session.activeAgentId,
    )
  )
    return;
  const outputs = [
    ...new Set(
      session.events.flatMap((e) => {
        if (e.kind !== "tool_call" || e.tool !== "workspace.writeFile") return [];
        const saved = e.result as { kind?: string; path?: string } | null;
        if (saved?.kind !== "workspace_file" || !saved.path || saved.path.length > 200) return [];
        return e.args.deliverable === true || prior.some((r) => r.target === saved.path)
          ? [saved.path]
          : [];
      }),
    ),
  ];
  if (!outputs.length) return;
  // A report attached to an existing external task gets its own review. The
  // original task keeps its delivery and measurement requirements.
  const submission = prior.length ? focus : undefined;
  const saved = upsertBacklogItem(
    crewDir,
    {
      ...(submission ? { id: submission.id } : {}),
      title: submission?.title ?? `Review ${outputs.join(", ")}`,
      status: "verifying",
      ownerRole: session.activeAgentId,
      evidence: outputs,
      successCriteria: ["Check each submitted file and its claims against the original inputs."],
      nextAction: "Independently check the saved deliverables against their sources.",
    },
    now,
  );
  if (!saved.ok) return;
  for (const target of outputs.filter((path) => !prior.some((r) => r.target === path))) {
    recordWorkDelivery(
      crewDir,
      {
        id: saved.item.id,
        kind: "workspace_file",
        target,
        summary: "Saved in the crew workspace",
        confirmedBy: session.sessionId,
        provenance: "recorded",
        markDelivered: false,
      },
      now,
    );
  }
}

export function checkpointDispatch(
  store: RuntimeStore,
  crew: Crew,
  crewDir: string,
  plan: ReturnType<typeof planDispatch>,
  run: CrewRunOutput,
  now: number,
  approval?: string,
) {
  const { session, status } = run;
  reviewOutput(crewDir, crew.fleet?.topology, plan, run, now);
  const focus = plan.focus;
  const items = readBacklog(crewDir);
  const item = focus ? items.find((i) => i.id === focus.id) : undefined;
  for (const waiting of items) {
    if (
      waiting.status === "waiting" &&
      !waiting.waitingDependency &&
      waiting.wakeAtMs === undefined
    ) {
      upsertBacklogItem(
        crewDir,
        {
          id: waiting.id,
          title: waiting.title,
          status: "waiting",
          ...(approval && waiting.id === focus?.id
            ? { waitingDependency: approval }
            : { wakeAtMs: now + run.nextCheckSeconds * 1000 }),
        },
        now,
      );
    }
  }
  const active = item && selectActionableWorkItems([item]).length > 0;
  const blocked = status === "blocked" || status === "needs_human_input" || Boolean(approval);
  const waiting = status === "waiting";
  const retryAt = now + run.nextCheckSeconds * 1000;
  // Two different failures are not a loop. A new observation, artifact or receipt
  // also breaks the cycle, even if a tool failed earlier in the turn.
  const advanced =
    item &&
    focus &&
    (item.status !== focus.status ||
      item.hypothesis !== focus.hypothesis ||
      item.evidence.length !== focus.evidence.length ||
      item.deliveryReceipts.length !== focus.deliveryReceipts.length ||
      item.verificationReceipts.length !== focus.verificationReceipts.length);
  const stalled =
    !advanced &&
    !waiting &&
    !blocked &&
    (!session.outcome?.passed ||
      session.outcome.scoreLabel === "low-signal-research" ||
      (item &&
        focus &&
        item.triedApproaches.length > focus.triedApproaches.length &&
        item.triedApproaches.at(-1)?.outcome !== "succeeded"));
  const signature = stalled
    ? createHash("sha256")
        .update(
          JSON.stringify(
            session.events.flatMap((e) =>
              e.kind === "tool_call" ? [[e.tool, e.args, e.result]] : [],
            ),
          ),
        )
        .digest("hex")
    : undefined;
  const last = item?.verificationReceipts.at(-1);
  const prior = item?.verificationReceipts.at(-2);
  const repeatedReview =
    focus?.status === "verifying" &&
    last?.verdict === "fail" &&
    prior?.verdict === "fail" &&
    last.revisionFingerprint &&
    last.revisionFingerprint === prior.revisionFingerprint;
  const repeated =
    repeatedReview ||
    (signature &&
      signature === plan.previous?.stalled &&
      !plan.explicit &&
      plan.previous.lastFocus === focus?.id);
  if (item && active && (blocked || waiting || repeated)) {
    upsertBacklogItem(
      crewDir,
      {
        id: item.id,
        title: item.title,
        status: blocked || repeated ? "blocked" : "waiting",
        blocker: repeatedReview ? `Same revision failed review again. ${run.summary}` : run.summary,
        ...(approval ? { waitingDependency: approval } : {}),
        ...(waiting && !blocked && !repeated ? { wakeAtMs: retryAt } : {}),
      },
      now,
    );
  }
  const settled =
    item?.status === "completed" &&
    item.deliveryReceipts.some((r) => r.kind === "workspace_file" && r.provenance === "recorded");
  const cursor: Cursor = {
    steering: plan.steering,
    ...(approval && !focus ? { approval } : {}),
    nextAt: settled || blocked || repeated || (item && isParked(item)) ? null : retryAt,
    ...(focus ? { lastFocus: focus.id, lastStage: focus.status } : {}),
    ...(item?.ownerRole || session.activeAgentId
      ? { lastOwner: item?.ownerRole ?? session.activeAgentId }
      : {}),
    ...(signature ? { stalled: signature } : {}),
  };
  store.saveStep("dispatch", crew.id, cursor);
}

// The third independent reading at a new level is one learning opportunity.
// Subsequent identical readings must not keep waking the reviewer.
export function stalledReading(metric: ResponsibilityMetric, sessions: readonly SessionRecord[]) {
  const values = metric.series ?? [];
  const sources = metric.seriesSessionIds ?? [];
  const value = values.at(-1);
  if (
    values.length < 3 ||
    sources.length !== values.length ||
    value === undefined ||
    !Number.isFinite(value) ||
    metricProgress(metric.target, value) === 1
  )
    return;
  const start = values.findLastIndex((v) => v !== value) + 1;
  if (values.length - start < 3) return;
  const ids = sources.slice(start, start + 3);
  if (new Set(ids).size !== 3) return;
  const samples = ids.map((id) => sessions.find((s) => s.sessionId === id));
  if (
    !samples.every(
      (s) =>
        s &&
        s.mode === "live" &&
        !s.fork &&
        s.scope === "service" &&
        s.configVersion === samples[0]?.configVersion &&
        !s.events.some((e) => "scope" in e && e.scope === "personal"),
    )
  )
    return;
  return samples[2];
}

// Spend on replay once per new failure or repeated model-driven connector
// read. Scheduled programs and private runs cannot supply a learning signal.
export function hasNewLearningSignal(
  sessions: readonly SessionRecord[],
  since: number,
  metrics: readonly ResponsibilityMetric[] = [],
) {
  const live = (s: SessionRecord) =>
    s.mode === "live" &&
    s.scope === "service" &&
    !s.fork &&
    !s.events.some((e) => "scope" in e && e.scope === "personal");
  if (
    !sessions.some(
      (s) => live(s) && s.outcome?.passed && s.events.some((e) => e.kind === "tool_call"),
    )
  )
    return false;
  if (
    metrics.some((metric) => {
      const sample = stalledReading(metric, sessions);
      return sample && sessions.indexOf(sample) >= since;
    })
  )
    return true;
  const seen = new Set<string>();
  const reads = new Map<string, number>();
  for (const [index, session] of sessions.entries()) {
    if (!live(session)) continue;
    if (session.outcome?.passed) {
      if (!session.events.some((e) => e.kind === "llm_turn")) continue;
      const distinct = new Set(
        session.events.flatMap((e) =>
          e.kind === "tool_call" && e.effect === "read" && isExternalTool(e.tool)
            ? [JSON.stringify([session.configVersion, session.activeAgentId, e.tool, e.args])]
            : [],
        ),
      );
      for (const key of distinct) {
        const n = reads.get(key) ?? 0;
        if (n === 1 && index >= since) return true;
        reads.set(key, n + 1);
      }
      continue;
    }
    const tools = session.events.flatMap((e) => (e.kind === "tool_call" ? [e.tool] : []));
    if (!tools.length) continue;
    const key = JSON.stringify([
      session.configVersion,
      session.activeAgentId,
      session.outcome?.scoreLabel,
      tools,
    ]);
    if (index >= since && !seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}
