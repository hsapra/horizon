import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createHorizonControlPlane } from "./server.js";

async function boot(autonomy: "propose" | "autonomous", send: () => Promise<Response>) {
  const dataDir = mkdtempSync(join(tmpdir(), "horizon-outbox-"));
  let firstTurn = true;
  let duringModel: (() => Promise<unknown>) | undefined;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/repos/acme/app/issues/42/comments") && init?.method === "POST") {
      return send();
    }
    if (!String(url).endsWith("/api/chat")) return new Response(null, { status: 404 });
    const reply = (content: unknown) =>
      Response.json({ message: { content: JSON.stringify(content) } });
    if (String(init?.body).includes("Inbox category:")) {
      return reply({
        title: "Comment on issue 42",
        summary: "Send a triage update",
        proposedAction: "Post comment",
      });
    }
    if (firstTurn) {
      firstTurn = false;
      await duringModel?.();
      return reply({
        type: "tool_call",
        tool: "github.commentIssue",
        args: { repo: "acme/app", issueNumber: 42, body: "Triaged." },
        reason: "Post triage update",
      });
    }
    return reply({
      type: "final",
      status: "progressed",
      action: "Triage issue",
      summary: "Reviewed issue 42.",
    });
  };
  const start = () =>
    createHorizonControlPlane({ dataDir, fetchImpl, skipCliProbes: true, allowLiveCli: false });
  let cp = start();
  onTestFinished(async () => {
    await cp.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  let url = await cp.listen(0);
  const request = (path: string, data: unknown, method = "POST") =>
    fetch(url + path, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  cp.secretVault.setNamed("github", "test-token");
  expect(
    (
      await request("/api/models/config", {
        provider: "ollama",
        mode: "local",
        model: "qwen2.5-coder:14b",
      })
    ).ok,
  ).toBe(true);
  expect(
    (await request("/api/crews/crew%2Frevenue", { status: "active", autonomy }, "PATCH")).ok,
  ).toBe(true);
  return {
    switchMode: (status: string) => request("/api/crews/crew%2Frevenue", { status }, "PATCH"),
    async tick(onTurn?: () => Promise<unknown>) {
      duringModel = onTurn;
      firstTurn = true;
      return cp.daemon.tickCrew("crew/revenue", {
        triggerKind: "event",
        actor: "fixture",
        topic: "issue.updated",
        payload: {},
      });
    },
    item: () =>
      cp
        .getState()
        .inbox.find(
          (i) =>
            i.crewId === "crew/revenue" &&
            i.category === "approval" &&
            i.sourceEventSeq !== undefined,
        ),
    decide: (id: string, decision = "approve") =>
      request(`/api/inbox/${encodeURIComponent(id)}/resolve`, { decision }),
    async restart() {
      await cp.close();
      cp = start();
      url = await cp.listen(0);
    },
  };
}

it.each(["paused", "dry_run"])(
  "honors %s while the model is deciding and before Inbox approval",
  async (status) => {
    const send = vi.fn(async () => Response.json({ id: 1 }));
    const active = await boot("autonomous", send);
    await active.tick(() => active.switchMode(status));
    const proposed = await boot("propose", send);
    await proposed.tick();
    const id = proposed.item()?.id;
    if (!id) throw new Error("missing proposal");
    expect((await proposed.switchMode(status)).ok).toBe(true);
    expect((await proposed.decide(id)).status).toBe(409);
    expect(send).not.toHaveBeenCalled();
  },
);

it("blocks concurrent approval and rejection, then refuses to resend after a lost provider response", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const send = vi.fn(async () => {
    await gate;
    throw new Error("connection reset after POST");
  });
  const app = await boot("propose", send);
  await app.tick();
  await app.tick();
  const id = app.item()?.id;
  expect(id).toBeDefined();
  if (!id) return;
  expect(send).not.toHaveBeenCalled();
  const first = app.decide(id);
  try {
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect((await app.decide(id)).status).toBe(409);
    expect((await app.decide(id, "reject")).status).toBe(409);
  } finally {
    release();
  }
  expect((await first).status).toBe(422);
  const retry = await app.decide(id);
  expect(retry.status).toBe(422);
  expect(await retry.json()).toMatchObject({
    message: expect.stringContaining("Check the destination"),
  });
  expect(app.item()?.status).toBe("open");
  expect(send).toHaveBeenCalledOnce();
});

it("keeps an approval open after reboot when the original write cannot be recovered", async () => {
  const send = vi.fn(async () => Response.json({ id: 1 }));
  const app = await boot("propose", send);
  await app.tick();
  const id = app.item()?.id;
  expect(id).toBeDefined();
  if (!id) return;
  await app.restart();
  const response = await app.decide(id);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: "write_approval_unavailable",
    message: expect.stringContaining("fresh proposal"),
  });
  expect(app.item()?.status).toBe("open");
  expect((await app.decide(id, "reject")).status).toBe(200);
  expect(send).not.toHaveBeenCalled();
});

it("does not replay an autonomous write after an ambiguous HTTP error and reboot", async () => {
  const send = vi.fn(async () => new Response(null, { status: 503 }));
  const app = await boot("autonomous", send);
  await app.tick();
  expect(send).toHaveBeenCalledOnce();
  await app.restart();
  const retry = await app.tick();
  expect(retry?.events).toContainEqual(
    expect.objectContaining({
      kind: "tool_call",
      tool: "github.commentIssue",
      result: expect.objectContaining({ status: "uncertain_reconcile" }),
    }),
  );
  expect(send).toHaveBeenCalledOnce();
});
