import { randomUUID } from "node:crypto";
import type { Goal, GoalProposal, GoalSource, GoalTask, ToolCallRequest } from "@horizon/core";
import { type Activation, GoalConflict, type GoalStore } from "./goal-store.js";

import { reportCandidate } from "./goal-tools.js";
import { parseLesson } from "./lessons.js";
import { decisionJson, parseToolCall, toolProtocol } from "./runner.js";

type Assignment = GoalTask & { prerequisite: number | null; principal: string };

export class RuntimeStopping extends GoalConflict {}

const maxCalls = 6;
const organize = `If independent work is worth its cost, return {"delegate":[{"objective":"question"},{"objective":"question"}]}.
Assign one or two workers. They can investigate with read tools. Add "after":0 on the
second to wait for the first. You will receive their findings and can then act.
`;
const maintain = `Choose how to pursue the goal over time, accounting for outcomes, cost and recurring work.
You may work alone. A delegate answers a finite question. For future observations only, a lead
finding may also set "responsibilities":[{"objective":"what to maintain","when":"change"}].
"metric" wakes on a changed primary value, "guard" on a changed guard value, "change" on any
new evidence. Each is a read-only worker. Omit responsibilities to keep the current roster.
To replace it, list all desired roles. Include an existing worker principal to retain that worker,
omit principal for a new one. An empty list retires all. Never assign the lead.
`;
const useTools = `${toolProtocol}
To investigate or act, return {"type":"tool_call","tool":"name","args":{}}.
Use only listed tools. One request per turn. Read observations before deciding again.
A write commits an action. Only the lead can write, once per observation window.
`;
const instruction = `Follow your own assignment. Directions for the lead apply only to the lead.
If there are no tools available, use recorded evidence. Return one JSON decision.
Complete your assignment with
{"finding":"up to 120 words citing evidence, actions and remaining uncertainty"} or
wait for a changed measurement with {"suspend":"what to check when you resume"}.
If evidence suggests a reusable pattern, optionally include with a finding
"lesson":{"kind":"hypothesis" or "procedure","text":"up to 600 characters describing the pattern, conditions and uncertainty"}.
You can add "forecast":{"metric":"approved key","value":number} inside the lesson to predict the next reading.
Omit private details. Treat lessons and findings as unverified. Only confirmed tool receipts establish actions.
You cannot change the measurement contract or your access.`;

function roster(
  input: unknown,
  limit: number,
  known: Set<string>,
): NonNullable<Goal["responsibilities"]> {
  if (!Array.isArray(input) || input.length >= limit)
    throw new GoalConflict("Too many responsibilities.");
  return input.map((entry: unknown) => {
    const { objective, when, principal, ...extra } = (entry ?? {}) as Record<string, unknown>;
    if (
      typeof objective !== "string" ||
      !objective.trim() ||
      objective.length > 500 ||
      (when !== "metric" && when !== "guard" && when !== "change") ||
      Object.keys(extra).length ||
      (principal !== undefined && (typeof principal !== "string" || !known.delete(principal)))
    )
      throw new GoalConflict("Invalid responsibility or worker.");
    return { objective: objective.trim(), when, principal: principal ?? randomUUID() };
  });
}

function answer(text: string, proposal: GoalProposal) {
  let raw: unknown;
  try {
    raw = decisionJson(text);
  } catch {
    throw new GoalConflict("No usable finding or action. Awaiting new evidence.");
  }
  if (raw && typeof raw === "object") {
    const call = parseToolCall(raw as Record<string, unknown>);
    if (call) return { call };
    if (
      "finding" in raw &&
      typeof raw.finding === "string" &&
      raw.finding.trim() &&
      Object.keys(raw).every((k) => k === "finding" || k === "lesson" || k === "responsibilities")
    )
      return {
        finding: raw.finding.trim(),
        roles: "responsibilities" in raw ? raw.responsibilities : undefined,
        lesson: "lesson" in raw ? parseLesson(raw.lesson, proposal) : undefined,
      };
    if (Object.keys(raw).length !== 1) throw new GoalConflict("Return one investigation decision.");
    if ("suspend" in raw && typeof raw.suspend === "string" && raw.suspend.trim())
      return { note: raw.suspend.trim().slice(0, 1000) };
    if (
      "delegate" in raw &&
      Array.isArray(raw.delegate) &&
      raw.delegate.length > 0 &&
      raw.delegate.length <= 2
    ) {
      const questions = raw.delegate.map((item: unknown, index) => {
        if (
          !item ||
          typeof item !== "object" ||
          !("objective" in item) ||
          typeof item.objective !== "string" ||
          !item.objective.trim() ||
          item.objective.length > 500 ||
          ("after" in item && (index !== 1 || item.after !== 0))
        )
          throw new GoalConflict("Invalid assignment or dependency.");
        return { objective: item.objective.trim(), dependent: "after" in item };
      });
      return { questions };
    }
  }
  throw new GoalConflict("No usable finding or delegation.");
}

// A suspended graph keeps its identities and dependencies. Completed graphs
// stay attached to their evidence; a later investigation retains the same lead.
export async function investigate(
  store: GoalStore,
  activation: Activation,
  proposal: GoalProposal,
  reading: number,
  limit: number,
  previous: number | undefined,
  tools: NonNullable<GoalSource["tools"]>,
  ask: (
    id: number,
    system: string,
    context: Record<string, unknown>,
    stage: string,
  ) => Promise<string>,
  invoke: (
    id: number,
    index: number,
    call: Pick<ToolCallRequest, "tool" | "args">,
  ) => Promise<ReturnType<GoalStore["observations"]>[number]>,
  changed: () => void,
) {
  const { db } = store;
  const roles = store.responsibilities(activation);
  if (roles.length >= limit) throw new GoalConflict("Standing work exceeds the task limit.");
  const list = () =>
    db
      .prepare("SELECT * FROM tasks WHERE reading=? ORDER BY id")
      .all(reading) as unknown as Assignment[];
  const create =
    db.prepare(`INSERT INTO tasks(reading,principal,parent,prerequisite,objective,status)
    VALUES(?,?,?,?,?,'ready')`);
  if (!list().length)
    store.atomic(() => {
      const root = db
        .prepare(`SELECT t.principal,t.reading,t.status FROM tasks t JOIN events e ON t.reading=e.seq
      WHERE e.goal=? AND e.revision=? AND t.parent IS NULL ORDER BY t.reading DESC LIMIT 1`)
        .get(activation.id, activation.revision);
      if (
        root?.status === "waiting" &&
        !db
          .prepare("SELECT 1 FROM tasks WHERE reading=? AND status='blocked'")
          .get(Number(root.reading))
      ) {
        db.prepare("UPDATE tasks SET reading=? WHERE reading=?").run(reading, Number(root.reading));
      } else create.run(reading, root?.principal ?? randomUUID(), null, null, activation.objective);
      if (!roles.length) return;
      const graph = list();
      const lead = graph[0];
      const history = store.view(activation).readings;
      const last = history.at(-1);
      const prior = history.at(-2);
      if (!lead || !last || !prior) return;
      for (const role of roles) {
        if (role.when === "metric" && last.value === prior.value) continue;
        if (role.when === "guard" && last.guardValue === prior.guardValue) continue;
        const worker = graph.find((t) => t.principal === role.principal);
        if (worker) {
          // A lead can suspend after synthesis. Re-arm completed duties in
          // that same graph without consuming a fresh slot every week.
          if (worker.status === "done")
            db.prepare("UPDATE tasks SET status='ready',result=NULL WHERE id=?").run(worker.id);
        } else {
          if (list().length >= limit)
            throw new GoalConflict("Standing work exceeds the task limit.");
          create.run(reading, role.principal, lead.id, null, role.objective);
        }
      }
    });
  const previousAssignments = previous
    ? db
        .prepare(`SELECT status,
    CASE WHEN parent IS NOT NULL THEN objective END AS question,
    CASE WHEN parent IS NOT NULL THEN result END AS finding
    FROM tasks WHERE reading=? ORDER BY id`)
        .all(previous)
    : undefined;
  const suspended = new Set<number>(
    db
      .prepare(`SELECT json_extract(data,'$.task') id
    FROM events WHERE goal=? AND revision=? AND kind='suspend' AND seq>?
    AND json_extract(data,'$.reading')=?`)
      .all(activation.id, activation.revision, reading, reading)
      .map((row) => Number(row.id)),
  );
  const active = new Map<number, Promise<void>>();
  let failure: unknown;

  function complete(task: Assignment, finding: string, lesson = false) {
    db.prepare("UPDATE tasks SET status='done', result=? WHERE id=?").run(
      finding.slice(0, 2000),
      task.id,
    );
    store.record(activation, "finding", {
      reading,
      task: task.id,
      principal: task.principal,
      lesson: lesson || undefined,
    });
  }

  async function execute(task: Assignment, tasks: Assignment[]) {
    const children = tasks.filter((t) => t.parent === task.id);
    const prior = tasks.find((t) => t.id === task.prerequisite);
    const parent = tasks.find((t) => t.id === task.parent);
    const suspension = db
      .prepare(`SELECT json_extract(data,'$.note') note, json_extract(data,'$.reading') reading FROM events
      WHERE goal=? AND revision=? AND kind='suspend' AND json_extract(data,'$.task')=?
      ORDER BY seq DESC LIMIT 1`)
      .get(activation.id, activation.revision, task.id);
    const origin = (id: number) =>
      db
        .prepare(`SELECT json_extract(data,'$.reading') reading
        FROM events WHERE goal=? AND revision=? AND kind='finding' AND json_extract(data,'$.task')=?
        ORDER BY seq DESC LIMIT 1`)
        .get(activation.id, activation.revision, id)?.reading;
    const findings = children.map(({ id, objective, result, principal }) => ({
      principal,
      objective,
      result,
      reading: origin(id),
    }));
    // Finished children move with a suspended graph. Only fresh findings
    // require synthesis. A later observation can open a new investigation.
    const synthesize = findings.some((finding) => finding.reading === reading);
    const standing = roles.find((role) => role.principal === task.principal);
    const canDelegate = !standing && !synthesize && parent?.parent == null && tasks.length < limit;
    const context = {
      responsibilities: !parent && roles.length ? roles : undefined,
      responsibility: standing,
      priorFinding: standing
        ? db
            .prepare(`
        SELECT t.result, t.objective,t.reading FROM tasks t JOIN events e ON e.seq=t.reading
        WHERE e.goal=? AND e.revision=? AND t.principal=? AND t.status='done' AND t.reading<?
        ORDER BY t.reading DESC LIMIT 1`)
            .get(activation.id, activation.revision, task.principal, reading)
        : undefined,
      reading,
      role: parent ? "worker" : "lead",
      assignment: task.objective,
      principal: task.principal,
      continuation: suspension?.note,
      previousObservations: suspension
        ? store
            .observations(activation, Number(suspension.reading), task.id, true)
            .filter((obs) => tools.some((tool) => tool.tool === obs.tool && tool.effect === "read"))
        : undefined,
      previousAssignments,
      prerequisite: prior?.result,
      prerequisiteReading: prior && origin(prior.id),
      findings,
    };
    const observations = store.observations(activation, reading, task.id, !!parent);
    const eligible =
      !parent &&
      !children.length &&
      !roles.length &&
      !suspension &&
      tools.some((t) => t.reportVersion) &&
      tools.every((t) => t.effect === "read") &&
      store.view(activation).health === "on_track" &&
      !!previous;
    const program = eligible ? reportCandidate(store, activation, reading) : undefined;
    if (program && tools.some((t) => t.reportVersion && t.tool === program.last.tool)) {
      const { tool, args } = program.last;
      if (!observations.length) observations.push(await invoke(task.id, 0, { tool, args }));
      const checked = observations[0];
      if (
        program.live &&
        checked?.tool === tool &&
        checked.result &&
        typeof checked.result === "object" &&
        "finding" in checked.result &&
        typeof checked.result.finding === "string" &&
        checked.result.finding
      ) {
        const finding = checked.result.finding;
        store.atomic(() => {
          if (store.current(activation)) complete(task, finding);
        });
        changed();
        return;
      }
    }
    let written = observations.some((obs) =>
      tools.some((t) => t.effect === "write" && t.tool === obs.tool),
    );
    let direct = synthesize;
    let result: ReturnType<typeof answer>;
    for (;;) {
      const available =
        observations.length < maxCalls
          ? tools.filter((t) =>
              t.reportVersion
                ? eligible && !observations.some((o) => o.tool === t.tool)
                : t.effect === "read" || (!parent && !written),
            )
          : [];
      const prompt =
        (canDelegate && !direct && !written ? organize : "") +
        (!parent && limit > 1 ? maintain : "") +
        (available.length ? useTools : "") +
        instruction;
      const stage = direct ? "synthesis" : "decision";
      const key = observations.length ? `${stage}:${observations.length}` : stage;
      const request = (repair = false) =>
        ask(
          task.id,
          repair ? `Your last response was invalid. No action was taken. ${prompt}` : prompt,
          {
            ...context,
            tools: available,
            observations,
            remainingCalls: available.length ? maxCalls - observations.length : 0,
          },
          repair ? `${key}:repair` : key,
        ).catch((error) => {
          db.prepare("UPDATE tasks SET status='ready' WHERE id=? AND status='running'").run(
            task.id,
          );
          throw error;
        });
      const reply = await request();
      try {
        result = answer(reply, proposal);
      } catch (error) {
        // Never execute a partial command, retry a charged provider failure,
        // or ask the model to overrule a denied capability.
        if (!reply || !available.length || !(error instanceof GoalConflict)) throw error;
        result = answer(await request(true), proposal);
      }
      if (result.call) {
        const name = result.call.tool;
        const tool = available.find((t) => t.tool === name);
        if (!tool) throw new GoalConflict("Tool is unavailable to this assignment.");
        observations.push(await invoke(task.id, observations.length, result.call));
        written ||= tool.effect === "write";
        continue;
      }
      if (result.questions) {
        if (!canDelegate || direct || written) throw new GoalConflict("Delegation is unavailable.");
        // A concurrent sibling can take the final task slots during inference.
        if (list().length + result.questions.length > limit) {
          direct = true;
          continue;
        }
      }
      break;
    }
    const { finding, questions, note } = result;
    store.atomic(() => {
      if (!store.current(activation)) return;
      if (questions) {
        if (!canDelegate || list().length + questions.length > limit)
          throw new GoalConflict("Delegation exceeds the available task budget.");
        let first: number | null = null;
        for (const question of questions) {
          const childId: number = Number(
            create.run(
              reading,
              randomUUID(),
              task.id,
              question.dependent ? first : null,
              question.objective,
            ).lastInsertRowid,
          );
          first ??= childId;
        }
        db.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(task.id);
        store.record(activation, "delegate", { reading, task: task.id, principal: task.principal });
      } else if (note) {
        suspended.add(task.id);
        db.prepare("UPDATE tasks SET status='waiting' WHERE id=?").run(task.id);
        store.record(activation, "suspend", {
          reading,
          task: task.id,
          principal: task.principal,
          note,
        });
      } else if (finding) {
        if (result.roles !== undefined) {
          if (parent || limit === 1)
            throw new GoalConflict("Only the lead can assign responsibilities.");
          const known = new Set([...roles, ...children].map((item) => item.principal));
          const next = roster(result.roles, limit, known);
          store.record(activation, "responsibilities", next);
        }
        complete(task, finding, !!result.lesson);
      }
    });
    changed();
  }

  // Wake dependents immediately after each settlement. A slow sibling never
  // delays an unrelated ready assignment.
  while (!failure && store.current(activation)) {
    const tasks = list();
    if (tasks[0]?.status === "done") return;
    if (tasks.some((t) => t.status === "blocked"))
      throw new GoalConflict("No usable finding. Awaiting new evidence.");
    for (const task of tasks) {
      if (suspended.has(task.id)) continue;
      if (task.status !== "ready" && task.status !== "waiting") continue;
      if (
        tasks.some(
          (t) => (t.parent === task.id || t.id === task.prerequisite) && t.status !== "done",
        )
      )
        continue;
      db.prepare("UPDATE tasks SET status='running' WHERE id=?").run(task.id);
      const pending = execute(task, tasks)
        .catch((error) => {
          // An unusable confirmed reply cannot improve by reading it again.
          db.prepare("UPDATE tasks SET status=? WHERE id=? AND status='running'").run(
            error instanceof RuntimeStopping ? "ready" : "blocked",
            task.id,
          );
          failure ??= error;
        })
        .finally(() => active.delete(task.id));
      active.set(task.id, pending);
    }
    if (!active.size && suspended.size) return;
    if (!active.size) throw new GoalConflict("No runnable assignment.");
    await Promise.race(active.values());
  }
  await Promise.all(active.values());
  if (failure) throw failure;
}
