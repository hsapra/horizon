import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  type CrewAudience,
  GOAL_BUDGET_MICRO_USD,
  type Goal,
  type GoalAccessTarget,
  type GoalAction,
  type GoalSample,
  type GoalSource,
  type GoalTask,
  TURN_BUDGET_MICRO_USD,
  type ToolCallRequest,
  evaluateGoal,
  goalHealth,
  isGoalBudget,
  normalizeCrewAudience,
} from "@horizon/core";
import type { LlmChatResponse } from "@horizon/proxy";
import { decisionJson } from "./runner.js";

export type Activation = Pick<Goal, "id" | "objective" | "state" | "revision"> & {
  owner: string;
  generation: number;
  pending: string | null;
  due: number | null;
  checked: number | null;
  blocker: string | null;
  viewers: string | null;
  editors: string | null;
};

export class GoalConflict extends Error {}
export class GoalForbidden extends GoalConflict {}

export function parseAudience(
  raw: string | null | undefined,
  owner: string,
): CrewAudience | undefined {
  if (!raw) return undefined;
  return normalizeCrewAudience(JSON.parse(raw) as CrewAudience, owner);
}

export function goalAccessOf(
  task: Pick<Activation, "owner" | "viewers" | "editors">,
): GoalAccessTarget {
  const viewers = parseAudience(task.viewers, task.owner);
  const editors = parseAudience(task.editors, task.owner);
  return {
    owner: task.owner,
    ...(viewers ? { viewers } : {}),
    ...(editors ? { editors } : {}),
  };
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

// A matching aggregate cannot authenticate the underlying sample values.
// Use the receipt event immediately preceding this reading, even after retries.
const evidenceHash = `(SELECT json_extract(r.data,'$.receiptHash') FROM events r
  WHERE r.goal=e.goal AND r.revision=e.revision AND r.kind='receipt' AND r.seq<e.seq
    AND json_extract(r.data,'$.key')=o.key ORDER BY r.seq DESC LIMIT 1)`;

export function contractHash(
  task: Activation,
  source: GoalSource,
  proposal: Goal["proposal"],
  budgetMicroUsd?: number,
) {
  const { id, revision, objective, owner } = task;
  return digest({
    id,
    revision,
    objective,
    owner,
    source,
    proposal,
    evaluator: "window.v1",
    budgetMicroUsd,
  });
}

type EventKind =
  | GoalAction
  | "access"
  | "source"
  | "create"
  | "intent"
  | "receipt"
  | "reconciled"
  | "proposal"
  | "reading"
  | "delegate"
  | "responsibilities"
  | "suspend"
  | "finding"
  | "share"
  | "withdraw"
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
          pending TEXT, due INTEGER, checked INTEGER, blocker TEXT,
          viewers TEXT, editors TEXT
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
        PRAGMA user_version=2;
      `);
      else if (version === 1)
        db.exec(`
        ALTER TABLE goals ADD COLUMN viewers TEXT;
        ALTER TABLE goals ADD COLUMN editors TEXT;
        PRAGMA user_version=2;
      `);
      else if (version !== 2) throw new Error("Unsupported measured goal database version");
      if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid goal references");
      this.epoch = Number(
        db.prepare("UPDATE runtime SET epoch=epoch+1 RETURNING epoch").get()?.epoch,
      );
      // A reader never runs recovery. Only the new exclusive writer reaches this point.
      db.exec(`UPDATE operations SET status='failed',cost=0 WHERE status='dispatching' AND capability='evidence.read.v1' AND reserved=0;
        UPDATE operations SET status='unknown' WHERE status='dispatching';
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

  latest(task: Activation, kind: "proposal" | "approve" | "source" | "responsibilities") {
    const row = this.db
      .prepare(
        "SELECT data FROM events WHERE goal=? AND revision=? AND kind=? ORDER BY seq DESC LIMIT 1",
      )
      .get(task.id, task.revision, kind);
    return row ? (JSON.parse(String(row.data)) as unknown) : null;
  }

  responsibilities(task: Activation) {
    if (task.state !== "active" && task.state !== "paused") return [];
    return (this.latest(task, "responsibilities") as Goal["responsibilities"]) ?? [];
  }

  source(task: Activation) {
    return this.latest(task, "source") as GoalSource | null;
  }

  // A source reference may be updated after a check. Read the original receipt.
  evidence(task: Activation, source: GoalSource, sampleSize: number, which: "baseline" | "latest") {
    const row = this.db
      .prepare(`
      SELECT e.seq, o.receipt, o.inputHash, ${evidenceHash} AS hash FROM events e
      JOIN operations o ON o.goal=e.goal AND o.key='read:'||e.generation AND o.revision=e.revision
      WHERE e.goal=? AND e.revision=? AND e.kind='reading'
      AND o.capability='evidence.read.v1' AND o.status='confirmed'
      ORDER BY e.seq ${which === "baseline" ? "ASC" : "DESC"} LIMIT 1`)
      .get(task.id, task.revision);
    if (!row || row.inputHash !== digest({ source, owner: task.owner })) return;
    const receipt = JSON.parse(String(row.receipt)) as { samples: GoalSample[] };
    if (digest(receipt) !== row.hash) return;
    return { seq: Number(row.seq), samples: receipt.samples.slice(0, sampleSize) };
  }

  private budget(task: Activation) {
    const approval = this.latest(task, "approve") as { budgetMicroUsd?: number } | null;
    return approval?.budgetMicroUsd ?? GOAL_BUDGET_MICRO_USD;
  }

  inferenceReserve(task: Activation, key: string) {
    const prior = this.db
      .prepare("SELECT reserved FROM operations WHERE goal=? AND key=?")
      .get(task.id, key);
    if (prior) return Number(prior.reserved);
    const { spentMicroUsd, heldMicroUsd } = this.balance(task.id);
    return Math.min(TURN_BUDGET_MICRO_USD, this.budget(task) - spentMicroUsd - heldMicroUsd);
  }

  private approved(task: Activation, source: GoalSource | null, proposal: Goal["proposal"]) {
    const approval = this.latest(task, "approve") as {
      budgetMicroUsd?: number;
      contractHash: string;
      baselineHash: string;
    } | null;
    if (
      !source ||
      !proposal ||
      !approval ||
      (approval.budgetMicroUsd !== undefined && !isGoalBudget(approval.budgetMicroUsd)) ||
      approval.contractHash !== contractHash(task, source, proposal, approval.budgetMicroUsd)
    )
      return false;
    const baseline = this.evidence(task, source, proposal.sampleSize, "baseline");
    return (
      baseline &&
      approval.baselineHash ===
        digest({ ...evaluateGoal(source, proposal, baseline.samples), seq: baseline.seq })
    );
  }

  // Task rows move on resume. The finding event always identifies the
  // original reading, task and confirmed decision, even after reactivation.
  decision(goal: Pick<Goal, "id" | "revision">, seq: number) {
    const row = this.db
      .prepare(`
    SELECT o.receipt,json_extract(r.data,'$.receiptHash') AS hash FROM events f
    JOIN events r ON r.seq=(
      SELECT MAX(seq) FROM events WHERE goal=f.goal AND revision=f.revision AND kind='receipt'
      AND seq BETWEEN json_extract(f.data,'$.reading') AND f.seq
      AND json_extract(data,'$.key') GLOB 'investigate:'||json_extract(f.data,'$.reading')
        ||':'||json_extract(f.data,'$.task')||':*')
    JOIN operations o ON o.goal=f.goal AND o.revision=f.revision AND o.status='confirmed'
      AND o.capability='model.inference.v1' AND o.key=json_extract(r.data,'$.key')
    WHERE f.goal=? AND f.revision=? AND f.seq=? AND f.kind='finding'`)
      .get(goal.id, goal.revision, seq);
    if (!row) return;
    const receipt = JSON.parse(String(row.receipt));
    if (digest(receipt) !== row.hash) throw new GoalConflict("Finding receipt mismatch.");
    return decisionJson(receipt.content);
  }

  priorFinding(task: Activation, principal: string, reading: number) {
    const row = this.db
      .prepare(`
      SELECT f.seq,t.objective,json_extract(f.data,'$.reading') AS reading FROM events f
      JOIN tasks t ON t.id=json_extract(f.data,'$.task') AND t.principal=?
      WHERE f.goal=? AND f.revision=? AND f.kind='finding' AND f.seq<?
      ORDER BY f.seq DESC LIMIT 1`)
      .get(principal, task.id, task.revision, reading);
    if (!row) return;
    const answer = this.decision(task, Number(row.seq));
    if (
      answer &&
      typeof answer === "object" &&
      "finding" in answer &&
      typeof answer.finding === "string"
    )
      return {
        result: answer.finding.slice(0, 2000),
        objective: row.objective,
        reading: row.reading,
      };
  }

  // Read the exact artifacts already delivered for this task, in dispatch order.
  // A confirmed write can change the world so its preconditions may no longer hold.
  observations(task: Activation, reading: number, assignment?: number, child = false) {
    const rows = this.db
      .prepare(`SELECT o.receipt, json_extract(e.data,'$.receiptHash') hash
      FROM events e JOIN operations o ON o.goal=e.goal AND o.key=json_extract(e.data,'$.key')
      WHERE e.goal=? AND e.revision=? AND e.kind='receipt' AND e.seq>?
      AND json_extract(e.data,'$.status')='confirmed' AND o.status='confirmed'
      AND e.seq < COALESCE((SELECT MIN(seq) FROM events WHERE goal=e.goal AND revision=e.revision
        AND kind='reading' AND seq>?),9223372036854775807)
      AND (o.key LIKE ? OR (?=1 AND o.capability='tool.write.v1')) ORDER BY e.seq`)
      .all(
        task.id,
        task.revision,
        reading,
        reading,
        assignment ? `tool:${reading}:${assignment}:%` : "",
        Number(!child),
      );
    return rows.map((row) => {
      const observation = JSON.parse(String(row.receipt)) as Pick<
        ToolCallRequest,
        "tool" | "args"
      > & { operationId: string; result: unknown };
      if (digest(observation) !== row.hash)
        throw new GoalConflict("Tool receipt does not match its recorded artifact.");
      return observation;
    });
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
      MAX(status='unknown' AND (reserved>0 OR capability='tool.write.v1')) unresolved,
      MAX(status='unknown' AND (capability='tool.write.v1' OR (capability='tool.read.v1' AND reserved>0))) effectPending,
      MAX(cost IS NULL AND (reserved>0 OR capability='tool.write.v1')) pending, MAX(cost > reserved) overrun FROM operations WHERE goal=?`)
      .get(id);
    return {
      spentMicroUsd: Number(row?.spent),
      heldMicroUsd: Number(row?.held),
      overrun: Boolean(row?.overrun),
      unresolved: Boolean(row?.unresolved),
      pending: Boolean(row?.pending),
      effectPending: Boolean(row?.effectPending),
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
      SELECT e.seq,e.data,o.inputHash,o.receipt,${evidenceHash} AS hash,t.result AS finding FROM events e
      LEFT JOIN tasks t ON t.reading=e.seq AND t.parent IS NULL
      LEFT JOIN operations o ON o.goal=e.goal AND o.key='read:'||e.generation AND o.revision=e.revision
        AND o.capability='evidence.read.v1' AND o.status='confirmed'
      WHERE e.seq IN (SELECT seq FROM points UNION SELECT MIN(seq) FROM events
        WHERE goal=? AND revision=? AND kind='reading') ORDER BY e.seq`)
      .all(id, revision, id, revision);
    const expected = digest({ source, owner: task.owner });
    const readings: Goal["readings"] = points.flatMap((row) => {
      if (!source || !proposal || !row.receipt || row.inputHash !== expected) return [];
      const receipt = JSON.parse(String(row.receipt)) as { samples: GoalSample[] };
      if (digest(receipt) !== row.hash) return [];
      const reading = evaluateGoal(source, proposal, receipt.samples);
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
    const roles = this.responsibilities(task);
    const access = goalAccessOf(task);
    return {
      ...(valid && roles.length ? { responsibilities: roles } : {}),
      id,
      owner: task.owner,
      ...(access.viewers ? { viewers: access.viewers } : {}),
      ...(access.editors ? { editors: access.editors } : {}),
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
      budgetMicroUsd: this.budget(task),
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
    capability: "evidence.read.v1" | "tool.read.v1" | "tool.write.v1" | "model.inference.v1",
    input: unknown,
    dispatch: () => Promise<T>,
    usage?: (receipt: T) => number,
    assignment?: number,
    toolCost = 0,
  ): Promise<T> {
    const hash = digest(input);
    const model = capability === "model.inference.v1";
    const write = capability === "tool.write.v1";
    const tool = write || capability === "tool.read.v1";
    const reserve = model ? this.inferenceReserve(task, key) : toolCost;
    if (model && reserve <= 0) throw new GoalConflict("Goal budget exhausted.");
    if (!Number.isSafeInteger(reserve) || reserve < 0)
      throw new GoalConflict("Invalid operation cost.");
    const cached = this.atomic(() => {
      if (!this.current(task) || !["draft", "active"].includes(task.state) || task.pending === null)
        throw new GoalConflict("Goal work was superseded");
      if (
        task.state === "active" &&
        !this.approved(task, this.source(task), this.latest(task, "proposal") as Goal["proposal"])
      )
        throw new GoalConflict("No matching owner approval.");
      if (((task.state === "active" && model) || tool) && assignment === undefined)
        throw new GoalConflict("Active investigation requires a running assignment.");
      if (
        assignment !== undefined &&
        (task.state !== "active" ||
          capability === "evidence.read.v1" ||
          !this.db
            .prepare(`
        SELECT 1 FROM tasks t JOIN events e ON t.reading=e.seq WHERE t.id=? AND t.status='running'
        AND e.goal=? AND e.revision=? AND e.kind='reading' AND (?=0 OR t.parent IS NULL)
        AND t.reading=(SELECT max(seq) FROM events WHERE goal=e.goal AND revision=e.revision AND kind='reading')`)
            .get(assignment, task.id, task.revision, Number(write)))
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
          const settlement = this.db
            .prepare(`
            SELECT kind,data FROM events
            WHERE goal=? AND revision=? AND kind IN ('receipt','reconciled') AND json_extract(data,'$.key')=?
            ORDER BY seq DESC LIMIT 1`)
            .get(task.id, task.revision, key);
          const recorded = JSON.parse(String(settlement?.data ?? "{}"));
          const receipt = JSON.parse(String(prior.receipt));
          // A charge-only reconciliation can never supply a missing answer.
          const valid =
            settlement?.kind === "reconciled"
              ? model &&
                receipt.content === "" &&
                !!receipt.toolError &&
                receipt.evidenceRef === recorded.evidenceRef
              : digest(receipt) === recorded.receiptHash;
          if (!valid || prior.cost !== recorded.cost)
            throw new GoalConflict("Confirmed operation receipt mismatch.");
          return String(prior.receipt);
        }
      }
      if (write) {
        const goal = this.view(this.task(task.id));
        if (goal.health === "unknown")
          throw new GoalConflict("A write requires fresh, verified evidence.");
      }
      if (reserve && this.availableMicroUsd && !(this.availableMicroUsd() >= reserve))
        throw new GoalConflict("Organization monthly usage limit reached");
      const balance = this.balance(task.id);
      // Existing monitor authority covers independent, zero-cost source reads.
      // It never authorizes inference, another action or a retry of an unknown write.
      const monitor = capability === "evidence.read.v1" && reserve === 0 && task.state === "active";
      if (
        balance.effectPending ||
        (!monitor &&
          (balance.overrun ||
            balance.unresolved ||
            balance.spentMicroUsd + balance.heldMicroUsd + reserve > this.budget(task)))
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
        input,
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
    let serialized: string;
    try {
      receipt = await dispatch();
      serialized = JSON.stringify(receipt);
      if (!serialized || (tool && serialized.length > 32000))
        throw new Error("Invalid tool receipt");
      cost = model ? Math.ceil((usage?.(receipt) ?? Number.NaN) * 1_000_000) : toolCost;
      if (!Number.isSafeInteger(cost) || cost < 0) throw new Error("Invalid cost");
    } catch (error) {
      if (error instanceof GoalConflict && !tool) {
        this.settle(task, key, "failed", 0, null);
        throw error;
      }
      const uncertain = model || write || reserve > 0;
      this.settle(task, key, uncertain ? "unknown" : "failed", uncertain ? null : 0, null);
      if (!model && uncertain)
        throw new GoalConflict("Operation outcome unknown. Further work is blocked.");
      throw new GoalConflict(
        model
          ? "Claude usage is unknown. Reserved usage is held for reconciliation."
          : "Could not verify the evidence. Check the connection and your access.",
      );
    }
    this.settle(task, key, "confirmed", cost, serialized);
    if (cost > reserve)
      throw new GoalConflict("Model exceeded the reserved usage. New work is blocked.");
    if (!this.current(task)) throw new GoalConflict("Goal work was superseded");
    return receipt;
  }

  // The host operator attests the provider charge and the original intent.
  // Recovering a bill confers no authority to supply a missing model answer.
  reconcile(
    owner: string,
    id: string,
    key: string,
    receipt: LlmChatResponse,
    evidenceRef: string,
    inputHash: string,
  ): Goal {
    const { actualCostUsd, inputTokens, outputTokens } = receipt;
    const cost = Math.ceil(actualCostUsd * 1_000_000);
    if (
      receipt.content !== "" ||
      receipt.toolError !== undefined ||
      !Number.isFinite(actualCostUsd) ||
      actualCostUsd < 0 ||
      ![cost, inputTokens, outputTokens].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      typeof evidenceRef !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(evidenceRef) ||
      typeof inputHash !== "string" ||
      !/^[a-f0-9]{64}$/.test(inputHash)
    )
      throw new GoalConflict("Invalid provider usage receipt");

    const usage = JSON.stringify({
      actualCostUsd,
      inputTokens,
      outputTokens,
      evidenceRef,
      content: "",
      toolError: "Only the model charge was recovered.",
    });
    return this.atomic(() => {
      const task = this.task(id);
      if (task.owner !== owner) throw new GoalConflict("Goal not found");
      const prior = this.db
        .prepare(`SELECT goal,key,inputHash,status,cost,receipt FROM operations
        WHERE capability='model.inference.v1' AND json_extract(receipt,'$.evidenceRef')=?`)
        .get(evidenceRef);
      if (prior) {
        if (
          prior.goal === id &&
          prior.key === key &&
          prior.inputHash === inputHash &&
          prior.status === "confirmed" &&
          prior.cost === cost &&
          prior.receipt === usage
        )
          return this.view(task);
        throw new GoalConflict("Provider charge already recorded");
      }
      const op = this.db
        .prepare(`UPDATE operations SET status='confirmed',cost=?,finished=?,receipt=?
        WHERE goal=? AND key=? AND inputHash=? AND capability='model.inference.v1'
        AND status='unknown' AND reserved>0 AND cost IS NULL AND receipt IS NULL
        RETURNING revision,generation`)
        .get(cost, this.now(), usage, id, key, inputHash);
      if (!op) throw new GoalConflict("No matching unresolved model charge");
      this.record(
        { ...task, revision: Number(op.revision), generation: Number(op.generation) },
        "reconciled",
        { key, cost, evidenceRef },
      );
      this.finishCancellation(task);
      return this.view(this.task(id));
    });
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
      this.record(task, "receipt", {
        key,
        status,
        cost,
        receiptHash: receipt ? digest(JSON.parse(receipt)) : undefined,
      });
      if (cost !== null) this.finishCancellation(this.task(task.id));
    });
  }

  private finishCancellation(task: Activation) {
    if (task.state === "cancelling" && !this.balance(task.id).pending) {
      this.db.prepare("UPDATE goals SET state='closed' WHERE id=?").run(task.id);
      this.record(task, "closed", { outcome: "cancelled" });
    }
  }
}

export function reconcileGoalCharge(path: string, ...args: Parameters<GoalStore["reconcile"]>) {
  const store = new GoalStore(path, Date.now);
  try {
    return store.reconcile(...args);
  } finally {
    store.db.close();
  }
}
