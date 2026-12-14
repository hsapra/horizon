import { describe, expect, it } from "vitest";
import { FleetPolicyError, createFleetKernel } from "./fleet.js";

describe("@horizon/runtime FleetKernel dynamic spawn physics", () => {
  it("enforces privilege attenuation, max depth, max total spawns, and atomic budget carving", async () => {
    const kernel = createFleetKernel({
      totalBudgetUsd: 0.5,
      limits: { maxConcurrent: 2, maxTotalSpawns: 2, maxDepth: 1 },
    });

    const root = { runId: "run_root", allowedTools: ["repo.read", "repo.write"], depth: 0 };

    // 1. Privilege escalation blocked (child requests tool parent doesn't own)
    await expect(
      kernel.spawn(
        root,
        { role: "rogue", task: "refund", requestedTools: ["stripe.refund"], budgetUsd: 0.1 },
        async () => ({ output: "nope", actualCostUsd: 0 }),
      ),
    ).rejects.toMatchObject({ code: "privilege_escalation" });

    // 2. Budget overrun blocked atomically
    await expect(
      kernel.spawn(
        root,
        { role: "expensive", task: "all", requestedTools: ["repo.read"], budgetUsd: 0.9 },
        async () => ({ output: "nope", actualCostUsd: 0 }),
      ),
    ).rejects.toMatchObject({ code: "budget_exceeded" });

    // 3. Valid child succeeds, refunds unused budget, and is blocked from spawning depth 2
    const rec = await kernel.spawn(
      root,
      { role: "builder", task: "code", requestedTools: ["repo.write"], budgetUsd: 0.3 },
      async (child) => {
        await expect(
          kernel.spawn(
            child,
            {
              role: "grandchild",
              task: "recurse",
              requestedTools: ["repo.write"],
              budgetUsd: 0.05,
            },
            async () => ({ output: "nope", actualCostUsd: 0 }),
          ),
        ).rejects.toBeInstanceOf(FleetPolicyError);
        return { output: "built", actualCostUsd: 0.12 };
      },
    );

    expect(rec.output).toBe("built");
    expect(kernel.remainingBudgetUsd()).toBeCloseTo(0.38, 6);

    // 4. Second spawn succeeds, third hits maxTotalSpawns ceiling
    await kernel.spawn(
      root,
      { role: "verifier", task: "check", requestedTools: ["repo.read"], budgetUsd: 0.1 },
      async () => ({ output: "ok", actualCostUsd: 0.04 }),
    );
    await expect(
      kernel.spawn(
        root,
        { role: "extra", task: "forkbomb", requestedTools: ["repo.read"], budgetUsd: 0.05 },
        async () => ({ output: "nope", actualCostUsd: 0 }),
      ),
    ).rejects.toMatchObject({ code: "max_spawns_exceeded" });
  });

  it("caps parallel in-flight crewmates to maxConcurrent while completing all requested tasks", async () => {
    const kernel = createFleetKernel({
      totalBudgetUsd: 1.0,
      limits: { maxConcurrent: 2, maxTotalSpawns: 4, maxDepth: 1 },
    });
    const root = { runId: "run_par", allowedTools: ["repo.read"], depth: 0 };

    let inFlight = 0;
    let peak = 0;

    const records = await Promise.all(
      ["spec-a", "spec-b", "spec-c", "spec-d"].map((role) =>
        kernel.spawn(
          root,
          { role, task: `work:${role}`, requestedTools: ["repo.read"], budgetUsd: 0.2 },
          async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise((r) => setTimeout(r, 20));
            inFlight -= 1;
            return { output: role, actualCostUsd: 0.05 };
          },
        ),
      ),
    );

    expect(records).toHaveLength(4);
    expect(peak).toBe(2);
    expect(kernel.remainingBudgetUsd()).toBeCloseTo(0.8, 6);
  });
});
