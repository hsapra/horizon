import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  GOAL_BUDGET_MICRO_USD,
  type Goal,
  type GoalAction,
  type GoalSample,
  type GoalSource,
  type GoalTask,
  TURN_BUDGET_MICRO_USD,
  evaluateGoal,
  goalHealth,
} from "@horizon/core";

export type Activation = Pick<Goal, "id" | "objective" | "state" | "revision"> & {
  owner: string;
  generation: number;
  pending: string | null;
  due: number | null;
  checked: number | null;
  blocker: string | null;
};

export class GoalConflict extends Error {}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function contractHash(task: Activation, source: GoalSource, proposal: Goal["proposal"]) {
  const { id, revision, objective, owner } = task;
  return digest({ id, revision, objective, owner, source, proposal, evaluator: "window.v1" });
}

type EventKind =
  | GoalAction
  | "source"
  | "create"
  | "intent"
  | "receipt"
  | "proposal"
  | "reading"
  | "delegate"
  | "finding"
  | "blocked"
  | "closed";

// A goal generation fences continuations, never the settlement of an
// accepted operation. The OS releases SQLite's exclusive lock even after SIGKILL.
export class GoalStore {
  readonly db: DatabaseSync;
  readonly epoch: number;

  constructor(
    path: string,
    readonly now: () => number,
    readonly availableMicroUsd?: () => number,
  ) {
    const db = new DatabaseSync(path);
    this.db = db;
    try {
      if (path !== ":memory:") chmodSync(path, 0o600);
      db.exec("PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 0)
        db.exec(`
        CREATE TABLE runtime (epoch INTEGER NOT NULL);
        INSERT INTO runtime VALUES(0);
        CREATE TABLE goals (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, objective TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('draft','active','paused','cancelling','closed')),
          revision INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 1,
          pending TEXT, due INTEGER, checked INTEGER, blocker TEXT
        ) STRICT;
        CREATE TABLE operations (
          goal TEXT NOT NULL REFERENCES goals(id), key TEXT NOT NULL, revision INTEGER NOT NULL,
          epoch INTEGER NOT NULL, generation INTEGER NOT NULL, capability TEXT NOT NULL,
          inputHash TEXT NOT NULL, accepted INTEGER NOT NULL, finished INTEGER,
          status TEXT NOT NULL CHECK(status IN ('dispatching','confirmed','failed','unknown')),
          reserved INTEGER NOT NULL CHECK(reserved>=0), cost INTEGER CHECK(cost>=0), receipt TEXT,
          PRIMARY KEY(goal,key)
        ) STRICT;
        CREATE TABLE events (
          seq INTEGER PRIMARY KEY, goal TEXT NOT NULL REFERENCES goals(id), revision INTEGER NOT NULL,
          generation INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
        ) STRICT;
        CREATE INDEX history ON events(goal,revision,kind,seq);
        CREATE TABLE tasks (
          id INTEGER PRIMARY KEY, reading INTEGER NOT NULL REFERENCES events(seq),
          principal TEXT NOT NULL, parent INTEGER, prerequisite INTEGER, objective TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('ready','waiting','running','done','blocked','cancelled')),
          result TEXT, UNIQUE(reading,id),
          FOREIGN KEY(reading,parent) REFERENCES tasks(reading,id),
          FOREIGN KEY(reading,prerequisite) REFERENCES tasks(reading,id),
          CHECK(parent<id AND prerequisite<id), CHECK((status='done')=(result IS NOT NULL))
        ) STRICT;
        CREATE UNIQUE INDEX root ON tasks(reading) WHERE parent IS NULL;
        CREATE UNIQUE INDEX contract ON events(goal,revision,kind) WHERE kind IN ('source','proposal','approve');
        CREATE INDEX due_goals ON goals(due) WHERE due IS NOT NULL;
        PRAGMA user_version=1;
      `);
      else if (version !== 1) throw new Error("Unsupported measured goal database version");
      if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid goal references");
      this.epoch = Number(
        db.prepare("UPDATE runtime SET epoch=epoch+1 RETURNING epoch").get()?.epoch,
      );
      // A reader never runs recovery. Only the new exclusive writer reaches this point.
      db.exec(`UPDATE operations SET status='unknown' WHERE status='dispatching';
        UPDATE tasks SET status='ready' WHERE status='running'; COMMIT;`);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  atomic<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  task(id: string): Activation {
    const row = this.db.prepare("SELECT * FROM goals WHERE id=?").get(id);
    if (!row) throw new GoalConflict("Goal not found");
    return row as Activation;
  }

  current(task: Activation) {
    const current = this.task(task.id);
    return (
      current.generation === task.generation &&
      current.revision === task.revision &&
      current.owner === task.owner &&
      current.objective === task.objective &&
      current.state === task.state &&
      current.pending === task.pending
    );
  }

  record(task: Activation, kind: EventKind, data: unknown) {
    const result = this.db
      .prepare("INSERT INTO events(goal,revision,generation,at,kind,data) VALUES(?,?,?,?,?,?)")
      .run(task.id, task.revision, task.generation, this.now(), kind, JSON.stringify(data));
    return Number(result.lastInsertRowid);
  }

  latest(task: Activation, kind: "proposal" | "approve" | "source") {
    const row = this.db
      .prepare(
        "SELECT data FROM events WHERE goal=? AND revision=? AND kind=? ORDER BY seq DESC LIMIT 1",
      )
      .get(task.id, task.revision, kind);
    return row ? (JSON.parse(String(row.data)) as unknown) : null;
  }

  source(task: Activation) {
    return this.latest(task, "source") as GoalSource | null;
  }

  // A source reference may be updated after a check. Read the original receipt.
  evidence(task: Activation, source: GoalSource, sampleSize: number, which: "baseline" | "latest") {
    const row = this.db
      .prepare(`
      SELECT e.seq, o.receipt, o.inputHash FROM events e
      JOIN operations o ON o.goal=e.goal AND o.key='read:'||e.generation AND o.revision=e.revision
      WHERE e.goal=? AND e.revision=? AND e.kind='reading'
      AND o.capability='evidence.read.v1' AND o.status='confirmed'
      ORDER BY e.seq ${which === "baseline" ? "ASC" : "DESC"} LIMIT 1`)
      .get(task.id, task.revision);
    if (!row || row.inputHash !== digest({ source, owner: task.owner })) return;
    const { samples } = JSON.parse(String(row.receipt)) as { samples: GoalSample[] };
    return { seq: Number(row.seq), samples: samples.slice(0, sampleSize) };
  }

  private approved(task: Activation, source: GoalSource | null, proposal: Goal["proposal"]) {
    const approval = this.latest(task, "approve") as {
      contractHash: string;
      baselineHash: string;
    } | null;
    if (!source || !proposal || approval?.contractHash !== contractHash(task, source, proposal))
      return false;
    const baseline = this.evidence(task, source, proposal.sampleSize, "baseline");
    return (
      baseline &&
      approval.baselineHash ===
        digest({ ...evaluateGoal(source, proposal, baseline.samples), seq: baseline.seq })
    );
  }

  committedSince(since: number) {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(COALESCE(cost,reserved)),0) used FROM operations WHERE accepted>=? OR cost IS NULL",
      )
      .get(since);
    return Number(row?.used);
  }

  balance(id: string) {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(cost),0) spent,
      COALESCE(SUM(CASE WHEN cost IS NULL THEN reserved ELSE 0 END),0) held,
      MAX(status='unknown' AND reserved>0) unresolved, MAX(cost > reserved) overrun FROM operations WHERE goal=?`)
      .get(id);
    return {
      spentMicroUsd: Number(row?.spent),
      heldMicroUsd: Number(row?.held),
      overrun: Boolean(row?.overrun),
      unresolved: Boolean(row?.unresolved),
    };
  }

  view(task: Activation): Goal {
    const { id, revision, state, objective, due, checked, blocker } = task;
    const proposal = this.latest(task, "proposal") as Goal["proposal"];
    const source = this.source(task);
    const approved = source && proposal && this.approved(task, source, proposal);
    const draft = state === "draft" || (state === "closed" && !this.latest(task, "approve"));
    // Authenticate every displayed point, including the baseline and any advice
    // reused in a continuation. Fetch at most 28 receipts, independent of goal age.
    const points = this.db
      .prepare(`
      WITH points AS (SELECT seq FROM events WHERE goal=? AND revision=? AND kind='reading'
        ORDER BY seq DESC LIMIT 27)
      SELECT e.seq,e.data,o.inputHash,o.receipt,t.result AS finding FROM events e
      LEFT JOIN tasks t ON t.reading=e.seq AND t.parent IS NULL
      LEFT JOIN operations o ON o.goal=e.goal AND o.key='read:'||e.generation AND o.revision=e.revision
        AND o.capability='evidence.read.v1' AND o.status='confirmed'
      WHERE e.seq IN (SELECT seq FROM points UNION SELECT MIN(seq) FROM events
        WHERE goal=? AND revision=? AND kind='reading') ORDER BY e.seq`)
      .all(id, revision, id, revision);
    const expected = digest({ source, owner: task.owner });
    const readings: Goal["readings"] = points.flatMap((row) => {
      if (!source || !proposal || !row.receipt || row.inputHash !== expected) return [];
      const { samples } = JSON.parse(String(row.receipt)) as { samples: GoalSample[] };
      const reading = evaluateGoal(source, proposal, samples);
      if (JSON.stringify(reading) !== row.data) return [];
      return [
        {
          ...reading,
          seq: Number(row.seq),
          ...(typeof row.finding === "string" ? { finding: row.finding } : {}),
        },
      ];
    });
    const last = readings.at(-1);
    const valid =
      source && proposal && last && readings.length === points.length && (draft || approved);
    const invalid = proposal && !valid;
    const { spentMicroUsd, heldMicroUsd } = this.balance(id);
    return {
      id,
      revision,
      state,
      source,
      objective,
      proposal: invalid ? null : proposal,
      readings: invalid ? [] : readings,
      ...(valid
        ? {
            tasks: this.db
              .prepare(
                "SELECT id,parent,objective,result,status FROM tasks WHERE reading=? ORDER BY id",
              )
              .all(last.seq) as unknown as GoalTask[],
          }
        : {}),
      spentMicroUsd,
      heldMicroUsd,
      health:
        valid && checked !== null && approved
          ? goalHealth(source, proposal, last, checked, this.now())
          : "unknown",
      ...(checked !== null ? { checkedAt: checked } : {}),
      ...(due !== null ? { nextCheckAt: due } : {}),
      ...(invalid
        ? { blocker: "Measurement does not match its approved contract or source receipt." }
        : blocker
          ? { blocker }
          : {}),
    };
  }

  async invoke<T>(
    task: Activation,
    key: string,
    capability: "evidence.read.v1" | "model.inference.v1",
    input: unknown,
    dispatch: () => Promise<T>,
    usage?: (receipt: T) => number,
    assignment?: number,
  ): Promise<T> {
    const hash = digest(input);
    const model = capability === "model.inference.v1";
    const reserve = model ? TURN_BUDGET_MICRO_USD : 0;
    const cached = this.atomic(() => {
      if (!this.current(task) || !["draft", "active"].includes(task.state) || task.pending === null)
        throw new GoalConflict("Goal work was superseded");
      if (
        task.state === "active" &&
        !this.approved(task, this.source(task), this.latest(task, "proposal") as Goal["proposal"])
      )
        throw new GoalConflict("No matching owner approval.");
      if (task.state === "active" && model && assignment === undefined)
        throw new GoalConflict("Active inference requires a running assignment.");
      if (
        assignment !== undefined &&
        (!model ||
          !this.db
            .prepare(`
        SELECT 1 FROM tasks t JOIN events e ON t.reading=e.seq WHERE t.id=? AND t.status='running'
        AND e.goal=? AND e.revision=? AND e.kind='reading'`)
            .get(assignment, task.id, task.revision))
      )
        throw new GoalConflict("Assignment has no active authority.");
      const prior = this.db
        .prepare("SELECT * FROM operations WHERE goal=? AND key=?")
        .get(task.id, key);
      if (prior) {
        if (
          prior.capability !== capability ||
          prior.inputHash !== hash ||
          prior.revision !== task.revision
        )
          throw new GoalConflict("Operation input changed");
        if (prior.status !== "failed") {
          if (prior.status !== "confirmed" || prior.cost === null || Number(prior.cost) > reserve)
            throw new GoalConflict("Previous operation has no confirmed receipt");
          return String(prior.receipt);
        }
      }
      if (model && this.availableMicroUsd && !(this.availableMicroUsd() >= reserve))
        throw new GoalConflict("Organization monthly usage limit reached");
      const balance = this.balance(task.id);
      if (
        balance.overrun ||
        balance.unresolved ||
        balance.spentMicroUsd + balance.heldMicroUsd + reserve > GOAL_BUDGET_MICRO_USD
      )
        throw new GoalConflict("Usage limit exceeded or an earlier charge is unresolved");
      this.db
        .prepare(`INSERT INTO operations(goal,key,revision,epoch,generation,capability,inputHash,accepted,status,reserved)
          VALUES(?,?,?,?,?,?,?,?,'dispatching',?)
          ON CONFLICT(goal,key) DO UPDATE SET status='dispatching',cost=NULL,finished=NULL,
          accepted=excluded.accepted,epoch=excluded.epoch,generation=excluded.generation
          WHERE status='failed'`)
        .run(
          task.id,
          key,
          task.revision,
          this.epoch,
          task.generation,
          capability,
          hash,
          this.now(),
          reserve,
        );
      this.record(task, "intent", {
        key,
        assignment,
        capability,
        hash,
        reserve,
        epoch: this.epoch,
        ...(model && input && typeof input === "object" && "model" in input
          ? { model: input.model }
          : {}),
      });
      return null;
    });
    if (cached !== null) return JSON.parse(cached) as T;

    let receipt: T;
    let cost: number;
    try {
      receipt = await dispatch();
      cost = model ? Math.ceil((usage?.(receipt) ?? Number.NaN) * 1_000_000) : 0;
      if (!Number.isSafeInteger(cost) || cost < 0) throw new Error("Invalid cost");
    } catch (error) {
      if (error instanceof GoalConflict) {
        this.settle(task, key, "failed", 0, null);
        throw error;
      }
      this.settle(task, key, model ? "unknown" : "failed", model ? null : 0, null);
      throw new GoalConflict(
        model
          ? "Claude usage is unknown. Reserved usage is held for reconciliation."
          : "Could not verify the evidence. Check the connection and your access.",
      );
    }
    this.settle(task, key, "confirmed", cost, JSON.stringify(receipt));
    if (cost > reserve)
      throw new GoalConflict("Model exceeded the reserved usage. New work is blocked.");
    if (!this.current(task)) throw new GoalConflict("Goal work was superseded");
    return receipt;
  }

  private settle(
    task: Activation,
    key: string,
    status: string,
    cost: number | null,
    receipt: string | null,
  ) {
    this.atomic(() => {
      const updated = this.db
        .prepare(`UPDATE operations SET status=?,cost=?,finished=?,receipt=?
        WHERE goal=? AND key=? AND status='dispatching' AND epoch=?`)
        .run(status, cost, this.now(), receipt, task.id, key, this.epoch);
      if (updated.changes !== 1) throw new GoalConflict("Stale dispatch");
      this.record(task, "receipt", { key, status, cost });
      // Only the last accepted worker can finish cancellation. Late receipts
      // cannot authorize the superseded continuation.
      const current = this.task(task.id);
      if (current.state === "cancelling" && cost !== null && !this.balance(task.id).heldMicroUsd) {
        this.db.prepare("UPDATE goals SET state='closed' WHERE id=?").run(task.id);
        this.record(current, "closed", { outcome: "cancelled" });
      }
    });
  }
}
