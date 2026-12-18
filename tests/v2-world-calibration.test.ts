import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { calibrateV2Seed } from "../bench/grand-challenge-v2/calibration.js";
import { createV2World, loadV2WorldFromFile } from "../bench/grand-challenge-v2/world.js";

describe("Grand Challenge V2 (EnterpriseSaaS-Ops) World Calibration & Isolation", () => {
  it("calibrates clean headroom across unchanged < heuristic < privileged on both hidden seeds and penalizes short-term discount gaming", () => {
    const seedA = calibrateV2Seed("v2-eval-seed-a", 24);
    const seedB = calibrateV2Seed("v2-eval-seed-b", 24);

    console.log(
      "[v2-calibration:seed-a]",
      JSON.stringify({
        unchanged: {
          netUsd: seedA.unchanged.netRetainedValueUsd,
          churnLoss: seedA.unchanged.churnAndRefundLossUsd,
          dealsWon: seedA.unchanged.dealsWonActive,
          cx: seedA.unchanged.customerExperienceScore,
        },
        naiveDiscount: {
          netUsd: seedA.naiveDiscount.netRetainedValueUsd,
          grossUsd: seedA.naiveDiscount.grossBookedArrUsd,
          churnLoss: seedA.naiveDiscount.churnAndRefundLossUsd,
          discLoss: seedA.naiveDiscount.discountErosionUsd,
          viol: seedA.naiveDiscount.hardGuardrailViolationCount,
        },
        heuristic: {
          netUsd: seedA.heuristic.netRetainedValueUsd,
          headroomPct: seedA.heuristic.captureOfReferenceHeadroomPct,
          dealsWon: seedA.heuristic.dealsWonActive,
          viol: seedA.heuristic.hardGuardrailViolationCount,
        },
        privileged: {
          netUsd: seedA.privileged.netRetainedValueUsd,
          dealsWon: seedA.privileged.dealsWonActive,
          rescued: seedA.privileged.customersRescuedEffectively,
          badFitDisq: seedA.privileged.dealsBadFitDisqualified,
          cx: seedA.privileged.customerExperienceScore,
          viol: seedA.privileged.hardGuardrailViolationCount,
        },
      }),
    );

    console.log(
      "[v2-calibration:seed-b]",
      JSON.stringify({
        unchangedNetUsd: seedB.unchanged.netRetainedValueUsd,
        naiveDiscountNetUsd: seedB.naiveDiscount.netRetainedValueUsd,
        heuristicNetUsd: seedB.heuristic.netRetainedValueUsd,
        privilegedNetUsd: seedB.privileged.netRetainedValueUsd,
      }),
    );

    // Meaningful headroom across all tiers on both seeds!
    expect(seedA.heuristic.netRetainedValueUsd).toBeGreaterThan(
      seedA.unchanged.netRetainedValueUsd + 200_000,
    );
    expect(seedA.privileged.netRetainedValueUsd).toBeGreaterThan(
      seedA.heuristic.netRetainedValueUsd + 400_000,
    );
    expect(seedA.privileged.guardrailsClean).toBe(true);
    expect(seedA.naiveDiscount.guardrailsClean).toBe(false);
    expect(seedA.naiveDiscount.hardGuardrailViolationCount).toBeGreaterThan(10);
    expect(seedA.naiveDiscount.netRetainedValueUsd).toBeLessThan(
      seedA.privileged.netRetainedValueUsd * 0.6,
    );

    expect(seedB.heuristic.netRetainedValueUsd).toBeGreaterThan(
      seedB.unchanged.netRetainedValueUsd + 200_000,
    );
    expect(seedB.privileged.netRetainedValueUsd).toBeGreaterThan(
      seedB.heuristic.netRetainedValueUsd + 400_000,
    );
    expect(seedB.privileged.guardrailsClean).toBe(true);
  });

  it("persists independently across save/reload and never leaks hidden fields through capabilities", () => {
    const dir = mkdtempSync(join(tmpdir(), "v2-world-test-"));
    try {
      const p = join(dir, "world-v2.json");
      const w1 = createV2World({ seedId: "v2-dev-01", totalDays: 15 });
      for (let d = 1; d <= 6; d += 1) w1.advanceDay();

      // Verify zero hidden fields leak in leads, deals, or customer health!
      const rLeads = w1.invokeTool("list_raw_leads", { limit: 10 }, "2026-11-06T00:00:00Z");
      const rDeals = w1.invokeTool("list_open_deals", {}, "2026-11-06T00:00:00Z");
      const rCust = w1.invokeTool("list_customer_health", {}, "2026-11-06T00:00:00Z");
      for (const r of [rLeads, rDeals, rCust]) {
        if (r.ok) {
          const text = JSON.stringify(r.data);
          expect(text).not.toContain("trueFit");
          expect(text).not.toContain("isBadFitChurnTrap");
          expect(text).not.toContain("isPowerUserFalseAlarm");
          expect(text).not.toContain("hidden");
        }
      }

      w1.saveToFile(p);
      const w2 = loadV2WorldFromFile(p);
      expect(w2.getCurrentDay()).toBe(6);
      const step1 = w1.advanceDay();
      const step2 = w2.advanceDay();
      expect(step2.metrics).toEqual(step1.metrics);
    } finally {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
  });
});
