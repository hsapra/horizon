import { describe, expect, it } from "vitest";
import { EntityMailbox } from "./mailbox.js";

describe("@horizon/runtime mailbox", () => {
  it("registers before starting idle work, drains queued work through failures and closes admission", async () => {
    const mailbox = new EntityMailbox();
    const trace: string[] = [];
    const first = mailbox.enqueue("a", async () => {
      expect(mailbox.has("a")).toBe(true);
      trace.push("started");
      throw new Error("interrupted");
    });
    expect(trace).toEqual(["started"]);
    const second = mailbox.enqueue("a", async () => {
      await Promise.resolve();
      trace.push("finished");
    });
    const closing = mailbox.close().then(() => trace.push("closed"));
    await expect(mailbox.enqueue("b", async () => trace.push("late"))).rejects.toThrow("closed");
    await expect(first).rejects.toThrow("interrupted");
    await Promise.all([second, closing]);
    expect(trace).toEqual(["started", "finished", "closed"]);
    expect(mailbox.has("a")).toBe(false);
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
