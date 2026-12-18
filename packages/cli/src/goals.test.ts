import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runGoalCommand } from "./goals.js";

describe("goal commands", () => {
  beforeEach(() => {
    vi.stubEnv("HORIZON_URL", undefined);
    vi.stubEnv("HORIZON_ADMIN_TOKEN", undefined);
    vi.stubEnv("HORIZON_TOKEN", "owner-secret");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("creates a goal on the authenticated control plane and reads it back", async () => {
    const draft = { id: "g1", revision: 1, state: "draft" };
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
    ]) {
      await expect(runGoalCommand("goal", args, request)).rejects.toThrow("horizon goal");
    }
    vi.stubEnv("HORIZON_URL", "http://localhost.attacker.example");
    await expect(runGoalCommand("goals", [], request)).rejects.toThrow("HTTPS");
    vi.stubEnv("HORIZON_TOKEN", undefined);
    await expect(runGoalCommand("goals", [], request)).rejects.toThrow("HORIZON_TOKEN");
    expect(request).not.toHaveBeenCalled();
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
});
