import {
  type Goal,
  type GoalLesson,
  type GoalProposal,
  type GoalSource,
  goalHealth,
} from "@horizon/core";
import { type Activation, GoalConflict, type GoalStore, digest } from "./goal-store.js";
import { decisionJson } from "./runner.js";

export function parseLesson(
  input: unknown,
  proposal: GoalProposal,
): Pick<GoalLesson, "kind" | "text" | "forecast"> {
  const { kind, text, forecast, ...extra } = (input ?? {}) as Record<string, unknown>;
  if (
    (kind !== "hypothesis" && kind !== "procedure") ||
    typeof text !== "string" ||
    !text.trim() ||
    text.length > 600 ||
    Object.keys(extra).length
  )
    throw new GoalConflict("Invalid lesson.");
  if (forecast === undefined) return { kind, text: text.trim() };
  const { metric, value, ...rest } = (forecast ?? {}) as Record<string, unknown>;
  if (
    (metric !== proposal.metric && metric !== proposal.guard) ||
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Object.keys(rest).length
  )
    throw new GoalConflict("Invalid forecast.");
  return { kind, text: text.trim(), forecast: { metric, value } };
}

// Only a goal's owner sees its evidence links or forecast details. Resolve
// references against authenticated readings, never model-supplied citations.
export function lessons(store: GoalStore, goal: Goal): GoalLesson[] {
  const { proposal, readings, id, revision } = goal;
  if (!proposal || !readings.length) return [];
  const rows = store.db
    .prepare(`
    SELECT f.seq,f.at,json_extract(f.data,'$.reading') AS reading,s.data AS grantData,
      o.receipt,json_extract(r.data,'$.receiptHash') AS hash FROM events f
    JOIN events r ON r.seq=(
      SELECT MAX(seq) FROM events WHERE goal=f.goal AND revision=f.revision AND kind='receipt'
      AND seq BETWEEN json_extract(f.data,'$.reading') AND f.seq
      AND json_extract(data,'$.key') GLOB 'investigate:'||json_extract(f.data,'$.reading')
        ||':'||json_extract(f.data,'$.task')||':*')
    JOIN operations o ON o.goal=f.goal AND o.revision=f.revision AND o.status='confirmed'
      AND o.capability='model.inference.v1' AND o.key=json_extract(r.data,'$.key')
    LEFT JOIN events s ON s.goal=f.goal AND s.revision=f.revision AND s.kind='share'
      AND json_extract(s.data,'$.lesson')=f.seq
    WHERE f.goal=? AND f.revision=? AND f.kind='finding' AND json_extract(f.data,'$.lesson') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM events w WHERE w.goal=f.goal AND w.revision=f.revision
        AND w.kind='withdraw' AND json_extract(w.data,'$.lesson')=f.seq)
    ORDER BY f.seq DESC LIMIT 8`)
    .all(id, revision);
  return rows.flatMap((row) => {
    const reading = Number(row.reading);
    const index = readings.findIndex((r) => r.seq === reading);
    if (index < 0 || !goal.source) return [];
    // Resolve the immutable decision itself. A finding never supplies its own
    // verification, source, or text for a different assignment.
    let claim: ReturnType<typeof parseLesson>;
    try {
      const receipt = JSON.parse(String(row.receipt));
      if (digest(receipt) !== row.hash) return [];
      const decision = decisionJson(receipt.content);
      if (!decision || typeof decision !== "object" || !("lesson" in decision)) return [];
      claim = parseLesson(decision.lesson, proposal);
    } catch {
      return [];
    }
    const learnedAt = Number(row.at);
    const next = readings[index + 1];
    let checked: GoalLesson["checked"];
    const { forecast } = claim;
    if (forecast && next) {
      const first = store.db
        .prepare(
          "SELECT seq,at FROM events WHERE goal=? AND revision=? AND kind='reading' AND seq>? ORDER BY seq LIMIT 1",
        )
        .get(id, revision, reading);
      // A baseline can outlive the bounded history. Never substitute a
      // later reading for the first close or resurrect an old contradiction.
      if (next.seq !== first?.seq) return [];
      const at = Number(first.at);
      const actual = forecast.metric === proposal.metric ? next.value : next.guardValue;
      if (
        next.observedAt > learnedAt &&
        next.observedAt - learnedAt <= proposal.intervalHours * 3_600_000 &&
        actual !== null &&
        goalHealth(goal.source, proposal, next, at, at) !== "unknown"
      )
        checked = { reading: next.seq, actual };
    }
    const grant = row.grantData && JSON.parse(String(row.grantData));
    const shared =
      !!grant &&
      (goal.state === "active" || goal.state === "paused") &&
      (!checked || checked.actual === forecast?.value) &&
      grant.hash === digest([goal.source, reading, claim, learnedAt]);
    return [{ seq: Number(row.seq), reading, learnedAt, ...claim, checked, shared }];
  });
}

function contradicted(lesson: GoalLesson) {
  return lesson.checked && lesson.checked.actual !== lesson.forecast?.value;
}

export function reviewLesson(
  store: GoalStore,
  task: Activation,
  seq: number,
  action: "share" | "withdraw",
) {
  const goal = store.view(task);
  const item = lessons(store, goal).find((l) => l.seq === seq);
  if (!item || !goal.source || (action !== "share" && action !== "withdraw"))
    throw new GoalConflict("Unknown lesson.");
  if (action === "withdraw") return store.record(task, action, { lesson: seq });
  if (item.shared || contradicted(item) || !["active", "paused"].includes(task.state))
    throw new GoalConflict("This lesson cannot be shared.");
  const { kind, text, forecast, reading, learnedAt } = item;
  store.record(task, action, {
    lesson: seq,
    source: digest(goal.source),
    hash: digest([goal.source, reading, { kind, text, forecast }, learnedAt]),
  });
}

export function recall(
  store: GoalStore,
  task: Activation,
  key: string,
  source: GoalSource,
  reading: number,
  authorized: (owner: string, source: GoalSource) => unknown,
) {
  // Recovery consumes the previously confirmed operation, even if a share
  // changed meanwhile. invoke still verifies the complete input hash. This
  // context is never dispatched again or used for a new key.
  const prior = store.db
    .prepare(`
    SELECT json_extract(i.data,'$.input.messages[1].content') AS context FROM operations o
    JOIN events i ON i.goal=o.goal AND i.revision=o.revision AND i.kind='intent'
      AND json_extract(i.data,'$.key')=o.key AND json_extract(i.data,'$.hash')=o.inputHash
    WHERE o.goal=? AND o.key=? AND o.revision=? AND o.capability='model.inference.v1'
      AND o.status='confirmed'`)
    .get(task.id, key, task.revision);
  if (prior) return (JSON.parse(String(prior.context)).lessons ?? []) as unknown[];
  const current = store.view(task);
  const proposal = current.proposal;
  if (!proposal) return [];
  const records = store.db
    .prepare(`
    SELECT e.goal,e.data FROM events e JOIN goals g ON g.id=e.goal AND g.revision=e.revision
    WHERE e.kind='share' AND e.goal<>? AND g.state IN ('active','paused')
    AND json_extract(e.data,'$.source')=? ORDER BY e.seq DESC LIMIT 8`)
    .all(task.id, digest(source));
  const local = lessons(store, current).filter((l) => l.reading !== reading);
  const shared = records.flatMap((row) => {
    const peer = store.task(String(row.goal));
    try {
      if (!authorized(peer.owner, source)) return [];
    } catch (error) {
      if (error instanceof GoalConflict) return [];
      throw error;
    }
    const goal = store.view(peer);
    if (
      digest(goal.source) !== digest(source) ||
      goal.proposal?.metric !== proposal.metric ||
      goal.proposal.guard !== proposal.guard ||
      goal.proposal.sampleSize !== proposal.sampleSize ||
      goal.proposal.intervalHours !== proposal.intervalHours
    )
      return [];
    const { lesson } = JSON.parse(String(row.data));
    return lessons(store, goal).filter((l) => l.seq === lesson && l.shared);
  });
  return [...local, ...shared]
    .filter((l) => !contradicted(l) && l.learnedAt <= store.now())
    .map(({ seq, kind, text, learnedAt }) => ({ seq, kind, text, learnedAt }));
}
