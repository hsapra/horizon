import { randomUUID } from "node:crypto";
import { type GoalTask, extractFirstJsonObject } from "@horizon/core";
import { type Activation, GoalConflict, type GoalStore } from "./goal-store.js";

type Assignment = GoalTask & { prerequisite: number | null; principal: string };

const organize = `Choose how to investigate before doing detailed analysis. Review previousAssignments:
the first entry is the prior lead, followed by any workers. A blocked turn yielded
no usable answer. Reconsider what worked and what failed. Weigh the cost of
additional calls against the risk of missing something in one pass. Answer directly
or assign up to two focused questions by returning only
{"delegate":[{"objective":"specific question"},{"objective":"another question"}]}.
Each worker gets the same evidence and a separate turn. Work runs in parallel unless
you specify "after":0 on the second question. You get their findings for synthesis.
`;
const instruction = `For a direct answer, investigate the assignment using the approved evidence.
Return only {"finding":"at most 120 words of plain text"}. Cite observations, address
the guard and give one actionable recommendation. Adapt prior advice when warranted.
Treat findings as unverified advice. Avoid unsupported causal claims. You have read-only
access and cannot change the contract.`;

function answer(text: string) {
  const json = extractFirstJsonObject(text);
  if (!json) throw new GoalConflict("No complete finding was returned. Awaiting new evidence.");
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new GoalConflict("Invalid investigation response. Awaiting new evidence.");
  }
  if (raw && typeof raw === "object") {
    if ("finding" in raw && typeof raw.finding === "string" && raw.finding.trim())
      return { finding: raw.finding.trim() };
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

// Each assignment can inspect only its reading and invoke the bounded model.
// Parent and prerequisite must be earlier tasks on that same reading, enforced by SQLite.
export async function investigate(
  store: GoalStore,
  activation: Activation,
  reading: number,
  limit: number,
  ask: (
    id: number,
    system: string,
    context: Record<string, unknown>,
    synthesis: boolean,
  ) => Promise<string>,
  changed: () => void,
) {
  const { db } = store;
  const list = () =>
    db
      .prepare("SELECT * FROM tasks WHERE reading=? ORDER BY id")
      .all(reading) as unknown as Assignment[];
  const create =
    db.prepare(`INSERT INTO tasks(reading,principal,parent,prerequisite,objective,status)
    VALUES(?,?,?,?,?,'ready')`);
  if (!list().length) create.run(reading, randomUUID(), null, null, activation.objective);
  const active = new Map<number, Promise<void>>();
  let failure: unknown;

  async function execute(task: Assignment, tasks: Assignment[]) {
    const children = tasks.filter((t) => t.parent === task.id);
    const prior = tasks.find((t) => t.id === task.prerequisite);
    const parent = tasks.find((t) => t.id === task.parent);
    const synthesize = children.length > 0;
    const canDelegate = !synthesize && parent?.parent == null && limit > 1;
    const context = {
      assignment: task.objective,
      prerequisite: prior?.result,
      findings: children.map(({ objective, result }) => ({ objective, result })),
    };
    async function request(final: boolean) {
      const prompt = (canDelegate && !final ? organize : "") + instruction;
      const reply = await ask(task.id, prompt, context, final).catch((error) => {
        db.prepare("UPDATE tasks SET status='ready' WHERE id=? AND status='running'").run(task.id);
        throw error;
      });
      return answer(reply);
    }
    let result = await request(synthesize);
    // A sibling may have taken the last slots during this turn. Complete the
    // assignment directly, using its one metered final turn with no delegation.
    if (result.questions && canDelegate && list().length + result.questions.length > limit)
      result = await request(true);
    const { finding, questions } = result;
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
      } else {
        db.prepare("UPDATE tasks SET status='done', result=? WHERE id=?").run(
          finding.slice(0, 2000),
          task.id,
        );
        store.record(activation, "finding", { reading, task: task.id, principal: task.principal });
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
          db.prepare("UPDATE tasks SET status='blocked' WHERE id=? AND status='running'").run(
            task.id,
          );
          failure ??= error;
        })
        .finally(() => active.delete(task.id));
      active.set(task.id, pending);
    }
    if (!active.size) throw new GoalConflict("No runnable assignment.");
    await Promise.race(active.values());
  }
  await Promise.all(active.values());
  if (failure) throw failure;
}
