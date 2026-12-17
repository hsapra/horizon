import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EntityMailbox } from "./mailbox.js";
import { createGoalReconciler } from "./reconciler.js";
import { canonicalIdempotencyKey, runDurable } from "./runner.js";
import { createRuntimeStore } from "./store.js";

describe("@horizon/runtime durability, outbox, mailbox & goal loop", () => {
  it("resumes from disk after a mid-run crash without re-executing completed steps", async () => {
    const filePath = join(tmpdir(), `horizon-rt-${randomUUID().slice(0, 8)}.json`);
    let step1Calls = 0;
    let step2Calls = 0;

    try {
      // Attempt 1: Step 1 commits to disk, then process crashes before Step 2 finishes.
      const store1 = createRuntimeStore(filePath);
      await expect(
        runDurable(
          store1,
          new EntityMailbox(),
          { runId: "run_reboot_1", crewId: "crew/revenue", entityKey: "account:acme.com" },
          async (ctx) => {
            await ctx.step("enrich", async () => {
              step1Calls += 1;
              return { employees: 640 };
            });
            await ctx.step("qualify", async () => {
              step2Calls += 1;
              throw new Error("Simulated Mac mini power loss");
            });
          },
        ),
      ).rejects.toThrow("Simulated Mac mini power loss");

      // Attempt 2: Fresh store reloaded from disk skips Step 1 and completes Step 2.
      const store2 = createRuntimeStore(filePath);
      const output = await runDurable(
        store2,
        new EntityMailbox(),
        { runId: "run_reboot_1", crewId: "crew/revenue", entityKey: "account:acme.com" },
        async (ctx) => {
          const enriched = await ctx.step("enrich", async () => {
            step1Calls += 1;
            return { employees: 9999 };
          });
          const qualified = await ctx.step("qualify", async () => {
            step2Calls += 1;
            return { tier: enriched.employees >= 500 ? "A" : "B" };
          });
          return qualified;
        },
      );

      expect(output).toEqual({ tier: "A" });
      expect(step1Calls).toBe(1);
      expect(step2Calls).toBe(2);
    } finally {
      rmSync(filePath, { force: true });
    }
  });

  it("dedupes duplicate webhook actions via deterministic sha256 outbox key regardless of arg key order", async () => {
    const store = createRuntimeStore();
    const mailbox = new EntityMailbox();
    let apiCalls = 0;

    const first = await runDurable(
      store,
      mailbox,
      { runId: "run_wh_1", crewId: "crew/revenue", entityKey: "lead:meridian" },
      (ctx) =>
        ctx.outboxAction({
          stepKey: "route",
          actionType: "hubspot.routeLead",
          args: { tier: "A", leadId: "ld_1" },
          idempotent: true,
          async execute() {
            apiCalls += 1;
            return { owner: "ae-east" };
          },
        }),
    );

    // Same action with reversed argument key order must produce identical idempotencyKey and skip API call.
    const second = await runDurable(
      store,
      mailbox,
      { runId: "run_wh_1", crewId: "crew/revenue", entityKey: "lead:meridian" },
      (ctx) =>
        ctx.outboxAction({
          stepKey: "route",
          actionType: "hubspot.routeLead",
          args: { leadId: "ld_1", tier: "A" },
          idempotent: true,
          async execute() {
            apiCalls += 1;
            return { owner: "should-not-run" };
          },
        }),
    );

    expect(apiCalls).toBe(1);
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.result).toEqual({ owner: "ae-east" });
  });

  it("does not repeat an interrupted non-idempotent send after restarting from disk", async () => {
    const filePath = join(tmpdir(), `horizon-rt-${randomUUID()}.json`);
    const action = {
      stepKey: "send",
      logicalOpKey: "notify/42",
      actionType: "slack.postMessage",
      args: { channel: "team", text: "Ready" },
      idempotent: false,
    };
    const crewId = "crew/revenue";
    try {
      const idempotencyKey = canonicalIdempotencyKey({ crewId, ...action });
      createRuntimeStore(filePath).saveOutbox({
        idempotencyKey,
        runId: "before",
        stepKey: action.stepKey,
        actionType: action.actionType,
        idempotent: false,
        status: "pending",
        updatedAt: 1,
      });
      let sends = 0;
      const receipt = await runDurable(
        createRuntimeStore(filePath),
        new EntityMailbox(),
        { crewId, runId: "after", entityKey: "team" },
        (ctx) =>
          ctx.outboxAction({
            ...action,
            async execute() {
              sends += 1;
            },
          }),
      );
      expect(receipt).toMatchObject({ status: "uncertain_reconcile", deduped: true });
      expect(sends).toBe(0);
    } finally {
      rmSync(filePath, { force: true });
    }
  });

  it("marks failed non-idempotent sends as uncertain_reconcile and refuses to double-send on retry", async () => {
    const store = createRuntimeStore();
    const mailbox = new EntityMailbox();
    let emailCalls = 0;
    const alerts: string[] = [];

    const first = await runDurable(
      store,
      mailbox,
      {
        runId: "run_email_1",
        crewId: "crew/account-mgmt",
        entityKey: "account:lattice",
        onUncertainAction: (r) => alerts.push(r.idempotencyKey),
      },
      (ctx) =>
        ctx.outboxAction({
          stepKey: "send-note",
          actionType: "gmail.send",
          args: { to: "cfo@lattice.io" },
          idempotent: false,
          async execute() {
            emailCalls += 1;
            throw new Error("Socket hang up after request bytes sent");
          },
        }),
    );

    // Retrying the same non-idempotent email must NOT call gmail.send a second time.
    const retry = await runDurable(
      store,
      mailbox,
      { runId: "run_email_1", crewId: "crew/account-mgmt", entityKey: "account:lattice" },
      (ctx) =>
        ctx.outboxAction({
          stepKey: "send-note",
          actionType: "gmail.send",
          args: { to: "cfo@lattice.io" },
          idempotent: false,
          async execute() {
            emailCalls += 1;
            return { messageId: "duplicate" };
          },
        }),
    );

    expect(first.status).toBe("uncertain_reconcile");
    expect(retry.status).toBe("uncertain_reconcile");
    expect(retry.deduped).toBe(true);
    expect(emailCalls).toBe(1);
    expect(alerts).toEqual([first.idempotencyKey]);
  });

  it("serializes concurrent events per entity FIFO while letting different entities run in parallel", async () => {
    const mailbox = new EntityMailbox();
    const trace: string[] = [];

    const acme1 = mailbox.enqueue("account:acme", async () => {
      trace.push("acme-1:start");
      await new Promise((r) => setTimeout(r, 30));
      trace.push("acme-1:end");
    });

    const acme2 = mailbox.enqueue("account:acme", async () => {
      trace.push("acme-2:start");
      trace.push("acme-2:end");
    });

    const beta1 = mailbox.enqueue("account:beta", async () => {
      trace.push("beta-1:start");
      await new Promise((r) => setTimeout(r, 5));
      trace.push("beta-1:end");
    });

    await Promise.all([acme1, acme2, beta1]);

    // acme-2 must NEVER start before acme-1 ends; beta-1 finishes while acme-1 is still running.
    expect(trace.indexOf("acme-1:end")).toBeLessThan(trace.indexOf("acme-2:start"));
    expect(trace.indexOf("beta-1:end")).toBeLessThan(trace.indexOf("acme-1:end"));
    expect(mailbox.activeKeys()).toBe(0);
  });

  it("proactively dispatches work to close KPI gaps and pauses when rolling 24h crew spend hits cap", async () => {
    let now = 1_750_000_000_000;
    const store = createRuntimeStore();
    const dispatched: string[] = [];
    let pausedAlerts = 0;

    const reconciler = createGoalReconciler({
      crewId: "crew/revenue",
      dailyBudgetUsd: 5.0,
      maxDispatchesPerTick: 2,
      store,
      nowMs: () => now,
      async observeGoals() {
        return [
          { goalId: "weekly-accounts", current: 210, target: 350 }, // gap 140
          { goalId: "stale-leads", current: 10, target: 10 }, // on target
          { goalId: "renewal-checks", current: 4, target: 9 }, // gap 5
        ];
      },
      async dispatchWork(item) {
        dispatched.push(`${item.goalId}:${item.gap}`);
      },
      onBudgetPaused() {
        pausedAlerts += 1;
      },
    });

    // Tick 1: Dispatches largest gaps first
    const r1 = await reconciler.tick();
    expect(r1.status).toBe("dispatched");
    expect(dispatched).toEqual(["weekly-accounts:140", "renewal-checks:5"]);

    // Exhaust rolling 24h budget ($5.20 >= $5.00)
    store.recordSpend("crew/revenue", 5.2, now);
    const r2 = await reconciler.tick();
    expect(r2.status).toBe("budget_paused");
    expect(pausedAlerts).toBe(1);
    expect(dispatched).toHaveLength(2);

    // Advance 25 hours -> rolling window clears -> crew resumes working automatically
    now += 25 * 60 * 60 * 1000;
    const r3 = await reconciler.tick();
    expect(r3.status).toBe("dispatched");
    expect(dispatched).toHaveLength(4);
  });

  it("deduplicates external writes across separate runId sessions when logicalOpKey is provided", async () => {
    const store = createRuntimeStore();
    const mailbox = new EntityMailbox();
    let prCreates = 0;

    const first = await runDurable(
      store,
      mailbox,
      { runId: "sess_cycle_1", crewId: "crew/oss", entityKey: "crew/oss" },
      (ctx) =>
        ctx.outboxAction({
          stepKey: "step_4",
          logicalOpKey: "pr:hsapra/horizon:docs/gmail-oauth->main",
          actionType: "github.createPullRequest",
          args: { head: "docs/gmail-oauth", base: "main", title: "Docs: Gmail OAuth" },
          idempotent: true,
          async execute() {
            prCreates += 1;
            return { number: 42, url: "https://github.com/hsapra/horizon/pull/42" };
          },
        }),
    );

    // Next session with a DIFFERENT runId & stepKey attempting the same logical external write
    const second = await runDurable(
      store,
      mailbox,
      { runId: "sess_cycle_2", crewId: "crew/oss", entityKey: "crew/oss" },
      (ctx) =>
        ctx.outboxAction({
          stepKey: "step_1",
          logicalOpKey: "pr:hsapra/horizon:docs/gmail-oauth->main",
          actionType: "github.createPullRequest",
          args: { title: "Docs: Gmail OAuth", base: "main", head: "docs/gmail-oauth" },
          idempotent: true,
          async execute() {
            prCreates += 1;
            return { number: 99, url: "https://github.com/hsapra/horizon/pull/99" };
          },
        }),
    );

    expect(prCreates).toBe(1);
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.idempotencyKey).toBe(first.idempotencyKey);
    expect(second.result).toEqual({
      number: 42,
      url: "https://github.com/hsapra/horizon/pull/42",
    });
  });
});
