import { TURN_BUDGET_MICRO_USD } from "@horizon/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { GoalConflict, GoalStore, digest } from "./goal-store.js";

const usage = { content: "", actualCostUsd: 0.0914124, inputTokens: 5, outputTokens: 8192 };
const ref = `sha256:${digest("charge")}`;
const hash = digest("request");

function fixture() {
  const store = new GoalStore(":memory:", () => 42);
  onTestFinished(() => store.db.close());
  store.db.exec(
    "INSERT INTO goals(id,owner,objective,state,pending) VALUES('g','a','test','draft','')",
  );
  const dispatch = vi.fn(async () => {
    throw new Error("lost receipt");
  });
  const invoke = (key: string) =>
    store.invoke(store.task("g"), key, "model.inference.v1", "request", dispatch);
  return { store, dispatch, invoke };
}

it("settles only usage, rejects conflicting evidence and never redispatches the lost turn", async () => {
  const { store, dispatch, invoke } = fixture();
  await expect(invoke("call")).rejects.toThrow(GoalConflict);
  await expect(invoke("call")).rejects.toThrow(GoalConflict);
  const settle = () => store.reconcile("a", "g", "call", usage, ref, hash);
  const settled = settle();
  expect(settled).toMatchObject({
    spentMicroUsd: 91413,
    heldMicroUsd: 0,
    readings: [],
    proposal: null,
  });
  expect(settle()).toEqual(settled);
  expect(store.db.prepare("SELECT data FROM events WHERE kind='reconciled'").all()).toEqual([
    { data: JSON.stringify({ key: "call", cost: 91413, evidenceRef: ref }) },
  ]);
  expect(() => store.reconcile("a", "g", "call", { ...usage, inputTokens: 6 }, ref, hash)).toThrow(
    GoalConflict,
  );
  expect(() => store.reconcile("a", "g", "call", usage, `sha256:${hash}`, hash)).toThrow(
    GoalConflict,
  );
  await expect(invoke("call")).resolves.toMatchObject({
    content: "",
    toolError: expect.any(String),
  });
  store.db.exec(
    "UPDATE operations SET receipt=json_set(receipt,'$.content','fabricated answer') WHERE key='call'",
  );
  await expect(invoke("call")).rejects.toThrow("receipt mismatch");
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("rejects active dispatch, other owners, wrong intent, invalid charges and model claims", async () => {
  const { store, invoke } = fixture();
  const captured = `sha256:${digest("recorded by adapter")}`;
  await store.invoke(
    store.task("g"),
    "paid",
    "model.inference.v1",
    "request",
    async () => ({ ...usage, actualCostUsd: 0, evidenceRef: captured }),
    (receipt) => receipt.actualCostUsd,
  );
  const live = invoke("call");
  const settle = () => store.reconcile("a", "g", "call", usage, ref, hash);
  expect(settle).toThrow(GoalConflict);
  await expect(live).rejects.toThrow(GoalConflict);
  expect(() => store.reconcile("a", "g", "call", usage, captured, hash)).toThrow(GoalConflict);
  expect(() => store.reconcile("b", "g", "call", usage, ref, hash)).toThrow(GoalConflict);
  expect(() => store.reconcile("a", "g", "other", usage, ref, hash)).toThrow(GoalConflict);
  expect(() => store.reconcile("a", "g", "call", usage, ref, digest("other"))).toThrow(
    GoalConflict,
  );
  expect(() => store.reconcile("a", "g", "call", usage, "unverified", hash)).toThrow(GoalConflict);
  for (const bad of [
    { content: "I succeeded" },
    { toolError: "timeout" },
    { inputTokens: -1 },
    { outputTokens: 2.4 },
    { actualCostUsd: -1e-9 },
    { actualCostUsd: Number.NaN },
    { actualCostUsd: Number.MAX_SAFE_INTEGER },
  ])
    expect(() => store.reconcile("a", "g", "call", { ...usage, ...bad }, ref, hash)).toThrow(
      GoalConflict,
    );
  store.db.exec("UPDATE operations SET capability='tool.write.v1' WHERE key='call'");
  expect(settle).toThrow(GoalConflict);
  expect(store.balance("g")).toMatchObject({
    heldMicroUsd: TURN_BUDGET_MICRO_USD,
    spentMicroUsd: 0,
  });
});

it("keeps cancellation pending while a zero-cost write remains uncertain", async () => {
  const { store, invoke } = fixture();
  await Promise.allSettled([invoke("bill"), invoke("effect")]);
  store.db.exec(`UPDATE operations SET capability='tool.write.v1',reserved=0 WHERE key='effect';
    UPDATE goals SET state='cancelling',generation=2,pending=NULL`);
  expect(store.reconcile("a", "g", "bill", usage, ref, hash)).toMatchObject({
    state: "cancelling",
    heldMicroUsd: 0,
  });
  expect(store.balance("g").pending).toBe(true);
});

it("settles late bills once under their original generation and atomically closes the last hold", async () => {
  const { store, invoke } = fixture();
  await Promise.allSettled([invoke("first"), invoke("last")]);
  store.db.exec("UPDATE goals SET state='cancelling',generation=2,pending=NULL");
  expect(store.reconcile("a", "g", "first", usage, ref, hash)).toMatchObject({
    state: "cancelling",
    heldMicroUsd: TURN_BUDGET_MICRO_USD,
  });
  expect(() => store.reconcile("a", "g", "last", usage, ref, hash)).toThrow(GoalConflict);
  const overrun = { ...usage, actualCostUsd: 9.999999 };
  const settle = () => store.reconcile("a", "g", "last", overrun, `sha256:${hash}`, hash);
  store.db.exec(`CREATE TRIGGER fail_close BEFORE INSERT ON events WHEN NEW.kind='closed'
    BEGIN SELECT RAISE(ABORT,'journal failure'); END`);
  expect(settle).toThrow("journal failure");
  expect(store.balance("g").heldMicroUsd).toBe(TURN_BUDGET_MICRO_USD);
  store.db.exec("DROP TRIGGER fail_close");
  expect(settle()).toMatchObject({ state: "closed", spentMicroUsd: 10_091_412, heldMicroUsd: 0 });
  expect(store.balance("g").overrun).toBe(true);
  expect(
    store.db
      .prepare(
        "SELECT kind,generation FROM events WHERE kind IN ('reconciled','closed') ORDER BY seq",
      )
      .all(),
  ).toEqual([
    { kind: "reconciled", generation: 1 },
    { kind: "reconciled", generation: 1 },
    { kind: "closed", generation: 2 },
  ]);
});
