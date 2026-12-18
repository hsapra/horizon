import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EntityMailbox } from "./mailbox.js";
import { runDurable } from "./runner.js";
import { createRuntimeStore } from "./store.js";

describe("@horizon/runtime durability and mailbox", () => {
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
          { runId: "run_reboot_1", entityKey: "account:acme.com" },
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
        { runId: "run_reboot_1", entityKey: "account:acme.com" },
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
});
