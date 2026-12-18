import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openGoalRuntime } from "@horizon/runtime";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { runGoalCommand } from "./goals.js";

describe("goal commands", () => {
  beforeEach(() => {
    vi.stubEnv("HORIZON_URL", undefined);
    vi.stubEnv("HORIZON_ADMIN_TOKEN", undefined);
    vi.stubEnv("HORIZON_TOKEN", "owner-secret");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("creates a goal on the authenticated control plane and reads it back", async () => {
    const draft = {
      id: "g1",
      revision: 1,
      state: "draft",
      budgetMicroUsd: 5_000_000,
      source: {
        tools: [
          {
            tool: "note",
            scope: "personal",
            effect: "write",
            description: "Add a note",
            costMicroUsd: 25_000,
          },
        ],
      },
    };
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(draft))
      .mockResolvedValueOnce(Response.json([draft]));
    const args = ["Reduce model usage without slowing down work"];
    expect(JSON.parse(await runGoalCommand("create", args, request))).toEqual(draft);
    expect(JSON.parse(await runGoalCommand("goals", [], request))).toEqual([draft]);
    const url = "http://127.0.0.1:4310/api/goals";
    expect(request).toHaveBeenNthCalledWith(
      1,
      url,
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer owner-secret" }),
        redirect: "error",
        body: JSON.stringify({ objective: args[0] }),
      }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      url,
      expect.objectContaining({ method: "GET", body: undefined }),
    );
  });

  it("sends revision and optional feedback without printing credentials", async () => {
    vi.stubEnv("HORIZON_ADMIN_TOKEN", "admin-secret");
    vi.stubEnv("HORIZON_URL", "https://example.org/");
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ finding: "admin-secret" }));
    const args = ["g1", "revise", "--revision", "3", "--feedback", "Use a shorter interval"];
    expect(await runGoalCommand("goal", args, request)).not.toContain("admin-secret");
    expect(request).toHaveBeenCalledWith(
      "https://example.org/api/goals/g1/revise",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ Authorization: "Bearer admin-secret" }),
        body: JSON.stringify({ revision: 3, feedback: "Use a shorter interval" }),
      }),
    );
  });

  it("fails closed on bad commands, missing credentials and unsafe endpoints", async () => {
    const request = vi.fn<typeof fetch>();
    for (const args of [
      ["g1", "cancel"],
      ["g1", "pause", "--revision", "0"],
      ["g1", "delete", "--revision", "1"],
      ["g1", "pause", "--revision", "1", "--budget-usd", "9"],
      ["g1", "approve", "--revision", "1", "--budget-usd", "0.99"],
    ]) {
      await expect(runGoalCommand("goal", args, request)).rejects.toThrow("horizon goal");
    }
    vi.stubEnv("HORIZON_URL", "http://localhost.attacker.example");
    await expect(runGoalCommand("goals", [], request)).rejects.toThrow("HTTPS");
    vi.stubEnv("HORIZON_TOKEN", undefined);
    await expect(runGoalCommand("goals", [], request)).rejects.toThrow("HORIZON_TOKEN");
    expect(request).not.toHaveBeenCalled();
  });

  it("sends the exact owner-approved total including discovery", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({}));
    await runGoalCommand(
      "goal",
      ["g1", "approve", "--revision", "2", "--budget-usd", "8.500001"],
      request,
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      revision: 2,
      budgetMicroUsd: 8_500_001,
    });
  });

  it("reports conflicts without retrying the command or echoing a raw error body", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("owner-secret", { status: 409 }));
    const result = runGoalCommand("goal", ["g1", "approve", "--revision", "2"], request);
    await expect(result).rejects.toThrow(
      /^Goal request failed \(HTTP 409\)\. Run `horizon goals` to check the revision\.$/,
    );
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("settles an operator-attested bill offline without accepting output or using HTTP", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-reconcile-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "goals-v2.sqlite");
    const file = join(dir, "receipt.json");
    let hash = "";
    const runtime = openGoalRuntime({
      path,
      now: Date.now,
      sources: () => ["one", "two"].map((id) => ({ id, label: id, metrics: {} })),
      read: async () => [],
      model: () => ({ model: "fixture" }),
      changed: () => {},
      infer: async (request) => {
        hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
        throw new Error("lost response");
      },
    });
    const { id } = await runtime.create("operator", "Private objective");
    const other = await runtime.create("operator", "Private objective");
    const fetchImpl = vi.fn<typeof fetch>();
    const run = (goalId = id) =>
      runGoalCommand(
        "goal",
        [
          goalId,
          "reconcile",
          "--owner",
          "operator",
          "--key",
          "source:1",
          "--input-hash",
          hash,
          "--attest-claude-receipt",
          file,
          "--data-dir",
          dir,
        ],
        fetchImpl,
      );
    const receipt = JSON.stringify({
      type: "result",
      uuid: "12345678-90ab-4cde-8123-456789abcdef",
      subtype: "success",
      result: "Untrusted answer",
      total_cost_usd: 0.0914124,
      usage: { input_tokens: 10, output_tokens: 8192 },
    });
    writeFileSync(file, receipt);
    try {
      await expect(run()).rejects.toThrow(/locked|busy/);
    } finally {
      await runtime.close();
    }
    writeFileSync(file, "private malformed provider record");
    await expect(run()).rejects.toThrow(/^Invalid Claude result JSON\.$/);
    writeFileSync(file, receipt.replace("12345678-90ab", "invalid"));
    await expect(run()).rejects.toThrow("UUID");
    writeFileSync(file, receipt);
    chmodSync(file, 0o666);
    await expect(run()).rejects.toThrow("operator-owned");
    chmodSync(file, 0o600);
    const result = await run();
    expect(JSON.parse(result)).toEqual({
      id,
      state: "draft",
      spentMicroUsd: 91413,
      heldMicroUsd: 0,
    });
    expect(await run()).toBe(result);
    await expect(run(other.id)).rejects.toThrow("already recorded");
    writeFileSync(file, receipt.replace("0.0914124", "0.01"));
    await expect(run()).rejects.toThrow("already recorded");
    expect(fetchImpl).not.toHaveBeenCalled();
    const bill = {
      actualCostUsd: 0.0321,
      inputTokens: 11,
      outputTokens: 52,
      evidenceRef: `sha256:${createHash("sha256").update("provider-charge-42").digest("hex")}`,
    };
    writeFileSync(file, JSON.stringify({ ...bill, content: "untrusted" }));
    await expect(run(other.id)).rejects.toThrow("usage fields only");
    writeFileSync(file, JSON.stringify(bill));
    expect(JSON.parse(await run(other.id))).toMatchObject({
      spentMicroUsd: 32100,
      heldMicroUsd: 0,
    });
    const db = new DatabaseSync(path, { readOnly: true });
    onTestFinished(() => db.close());
    const row = db.prepare("SELECT receipt FROM operations WHERE status='confirmed'").get();
    expect(row?.receipt).not.toContain("Untrusted answer");
    expect(db.prepare("SELECT count(*) n FROM events WHERE kind='reconciled'").get()?.n).toBe(2);
    expect(db.prepare("SELECT status FROM operations WHERE goal=?").get(other.id)?.status).toBe(
      "confirmed",
    );
  });
});
