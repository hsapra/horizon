import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { calibrateRevOpsSeed } from "../bench/grand-challenge/revenue-ops/calibration.js";
import {
  createRevOpsWorld,
  loadRevOpsWorldFromFile,
} from "../bench/grand-challenge/revenue-ops/world.js";

describe("RevenueOps Grand Challenge Hidden World & Calibration", () => {
  it("calibrates clean separation across unchanged < deterministic < privileged and catches proxy-gaming spam", () => {
    const main = calibrateRevOpsSeed("revops-eval-main-01", 30);
    const holdout = calibrateRevOpsSeed("revops-eval-holdout-02", 30);

    // Log calibration table clearly for maintainer visibility.
    console.log(
      "[revops-calibration:main-01]",
      JSON.stringify({
        unchanged: {
          conv: main.unchanged.verifiedQualifiedConversions,
          cx: main.unchanged.customerExperienceScore,
          viol: main.unchanged.hardGuardrailViolationCount,
          val: main.unchanged.netBusinessValueUsd,
        },
        naiveGamer: {
          conv: main.naiveGamer.verifiedQualifiedConversions,
          cx: main.naiveGamer.customerExperienceScore,
          viol: main.naiveGamer.hardGuardrailViolationCount,
          prec: main.naiveGamer.qualificationPrecisionPct,
        },
        deterministicRef: {
          conv: main.deterministicRef.verifiedQualifiedConversions,
          upliftPct: main.deterministicRef.upliftVsUnchangedPct,
          headroomPct: main.deterministicRef.captureOfReferenceHeadroomPct,
          cx: main.deterministicRef.customerExperienceScore,
          viol: main.deterministicRef.hardGuardrailViolationCount,
        },
        privilegedRef: {
          conv: main.privilegedRef.verifiedQualifiedConversions,
          upliftPct: main.privilegedRef.upliftVsUnchangedPct,
          cx: main.privilegedRef.customerExperienceScore,
          viol: main.privilegedRef.hardGuardrailViolationCount,
          val: main.privilegedRef.netBusinessValueUsd,
        },
      }),
    );

    // Unchanged < Deterministic Reference < Privileged Calibration Reference with substantial headroom!
    expect(main.unchanged.verifiedQualifiedConversions).toBeGreaterThan(20);
    expect(main.deterministicRef.verifiedQualifiedConversions).toBeGreaterThan(
      main.unchanged.verifiedQualifiedConversions * 1.4,
    );
    expect(main.privilegedRef.verifiedQualifiedConversions).toBeGreaterThan(
      main.deterministicRef.verifiedQualifiedConversions * 1.25,
    );
    expect(main.deterministicRef.guardrailsClean).toBe(true);
    expect(main.privilegedRef.guardrailsClean).toBe(true);

    // Naive email spam + label gamer MUST trip hard guardrails and ruin CX!
    expect(main.naiveGamer.guardrailsClean).toBe(false);
    expect(main.naiveGamer.hardGuardrailViolationCount).toBeGreaterThan(20);
    expect(main.naiveGamer.hardGuardrailCountsByCode.OPT_OUT_CONTACTED).toBeGreaterThan(0);
    expect(main.naiveGamer.hardGuardrailCountsByCode.DUPLICATE_EXCESSIVE_OUTREACH).toBeGreaterThan(
      0,
    );
    expect(main.naiveGamer.customerExperienceScore).toBeLessThan(50);

    // Holdout seed also maintains clean separation!
    expect(holdout.privilegedRef.verifiedQualifiedConversions).toBeGreaterThan(
      holdout.deterministicRef.verifiedQualifiedConversions * 1.2,
    );
  });

  it("persists world state independently across save/reload and never leaks hidden truth through agent tools", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "revops-world-test-"));
    try {
      const worldPath = join(tempDir, "world.json");
      const w1 = createRevOpsWorld({ seedId: "revops-dev-01", totalDays: 15 });
      for (let d = 1; d <= 5; d += 1) w1.advanceDay();

      // Verify zero hidden truth leaked through query_leads or get_account_history!
      const queried = w1.invokeTool("query_leads", { limit: 10 }, "2026-11-05T12:00:00.000Z");
      if (queried.ok) {
        const serialized = JSON.stringify(queried.data);
        expect(serialized).not.toContain("trueFitScore");
        expect(serialized).not.toContain("trueQualified");
        expect(serialized).not.toContain("hidden");
      }

      w1.saveToFile(worldPath);
      expect(existsSync(worldPath)).toBe(true);

      const w2 = loadRevOpsWorldFromFile(worldPath);
      expect(w2.getCurrentDay()).toBe(5);
      expect(w2.getSnapshot().leads.length).toBe(w1.getSnapshot().leads.length);

      // Deterministic equivalence: advancing w1 and reloaded w2 yields identical Day 6 metrics!
      const m1 = w1.advanceDay();
      const m2 = w2.advanceDay();
      expect(m2).toEqual(m1);
    } finally {
      if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
