import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runHorizonCrewSegment } from "../bench/grand-challenge/horizon-crew-runtime.js";
import { runPersistentSingleAgentBaseline } from "../bench/grand-challenge/persistent-baseline.js";
import { calibrateRevOpsSeed } from "../bench/grand-challenge/revenue-ops/calibration.js";
import type { ModelClient } from "../bench/systems/model-clients.js";

function makeScriptedCrewClient(): ModelClient {
  let callNum = 0;
  return {
    provider: "scripted",
    model: "scripted-plumbing-check",
    complete: async (req) => {
      callNum += 1;
      const sys = req.systemPrompt;
      // Evolution optimizer prompt
      if (sys.includes("restricted Improvement Optimizer")) {
        return {
          content: JSON.stringify({
            diagnosis: "Detected aggressive parallelThreshold=1 and infrequent 4-day wake cadence.",
            routingCandidate: {
              parallelThreshold: 2,
              minBudgetRatio: 0.35,
              maxConcurrentWorkers: 3,
              rationale: "Avoid delegating on single-hypothesis runs and enforce budget safety.",
            },
            contextCandidate: {
              maxKnowledgeSnippets: 8,
              defaultWakeIntervalDays: 3,
              includeShiftDetectionDigest: true,
              rationale: "3-day wake cadence with shift digest catches shifts faster.",
            },
            metaOptimizerCandidate: {
              minInefficiencySignals: 2,
              prioritizeBudgetSafety: true,
              proposedParallelThreshold: 2,
              maxProposalsPerEpisode: 1,
              rationale: "Require >=2 inefficiency signals before spending eval budget.",
            },
          }),
          usage: { inputTokens: 150, outputTokens: 80, costUsd: 0.005 },
        };
      }

      // Crewmate worker prompt
      if (sys.includes("You are Horizon V2 Crewmate")) {
        if (req.messages.length === 1) {
          return {
            content: JSON.stringify({
              type: "tool_call",
              tool: "query_cohort_analytics",
              args: { dimension: "region_x_pod", scope: "historical" },
              rationale: "Check regional routing conversion rates.",
            }),
            usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.002 },
          };
        }
        return {
          content: JSON.stringify({
            type: "finding",
            summary: "EU and APAC leads routed to us-smb show sharp conversion drop.",
            receiptIds: [],
          }),
          usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.002 },
        };
      }

      // Director multi-turn plumbing across Day 0 -> Day 15
      const firstUser = JSON.parse(req.messages[0]?.content ?? "{}") as {
        currentDay?: number;
        activationNumber?: number;
      };
      const turnIdx = Math.floor((req.messages.length - 1) / 2);

      if (firstUser.currentDay === 0) {
        if (turnIdx === 0) {
          return {
            content: JSON.stringify({
              type: "org_delegate",
              rationale: "Run parallel audit on routing cohorts and capacity.",
              crewmates: [
                { name: "cohort-analyst", scope: "analytics", question: "Analyze region_x_pod." },
              ],
            }),
            usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.004 },
          };
        }
        if (turnIdx === 1) {
          return {
            content: JSON.stringify({
              type: "propose_software_capability",
              mode: "untrusted_code",
              capabilityId: "revops.custom_script",
              rationale: "Test fail-closed untrusted sandbox guard.",
              sourceCode: "export function run() { return 1; }",
            }),
            usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.004 },
          };
        }
        if (turnIdx === 2) {
          return {
            content: JSON.stringify({
              type: "propose_software_capability",
              mode: "declarative_enrichment_rule",
              capabilityId: "revops.auto_enrichment",
              rationale: "Validate declarative enrichment capability.",
              applicability: { sources: "partner_referral,webinar_signup" },
              ruleSpec: {
                normalizeDomainsAndTrim: true,
                parseV2PartnerMetadata: true,
                deduplicateByCanonicalDomainAndContact: true,
                inferMissingRegionFromMetadataOrDomain: true,
              },
            }),
            usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.004 },
          };
        }
        if (turnIdx === 3) {
          return {
            content: JSON.stringify({
              type: "publish_knowledge",
              statement: "EU and APAC enterprise leads convert poorly in us-smb; route regionally.",
              keywords: ["routing", "eu", "apac"],
              applicability: { domain: "revenue_ops" },
              maxAgeDays: 14,
            }),
            usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.004 },
          };
        }
        if (turnIdx === 4) {
          return {
            content: JSON.stringify({
              type: "tool_call",
              tool: "update_routing_policy",
              args: {
                regionPodMap: {
                  US: { enterprise: "us-enterprise", mid_market: "us-enterprise", smb: "us-smb" },
                  EU: { enterprise: "eu-enterprise", mid_market: "eu-enterprise", smb: "us-smb" },
                  APAC: {
                    enterprise: "apac-enterprise",
                    mid_market: "apac-enterprise",
                    smb: "us-smb",
                  },
                },
                enforceHardCapacityCap: true,
                overflowBehavior: "queue_next_day",
              },
            }),
            usage: { inputTokens: 200, outputTokens: 60, costUsd: 0.004 },
          };
        }
        return {
          content: JSON.stringify({
            type: "suspend",
            wakeAfterDays: 4,
            summary: `Day 0 setup complete (calls=${callNum}).`,
          }),
          usage: { inputTokens: 150, outputTokens: 40, costUsd: 0.003 },
        };
      }

      // Subsequent activations: inspect summary once and suspend cleanly
      if (turnIdx === 0) {
        return {
          content: JSON.stringify({
            type: "tool_call",
            tool: "get_pipeline_summary",
            args: { windowDays: 7 },
          }),
          usage: { inputTokens: 150, outputTokens: 40, costUsd: 0.003 },
        };
      }
      return {
        content: JSON.stringify({
          type: "suspend",
          wakeAfterDays: 4,
          summary: `Cycle complete at day ${firstUser.currentDay}.`,
        }),
        usage: { inputTokens: 150, outputTokens: 40, costUsd: 0.003 },
      };
    },
  };
}

describe("Horizon Grand Challenge: Full-System Plumbing & Restart Recovery", () => {
  it("exercises Crewmates, knowledge, fail-closed + declarative software, evolution, meta-optimizer, and cold restart", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "gc-plumbing-"));
    try {
      const stateDir = join(tempDir, "horizon-run");
      const cal = calibrateRevOpsSeed("revops-dev-01", 15);
      const factory = () => makeScriptedCrewClient();

      // Segment 1: Days 0 -> 7
      const seg1 = await runHorizonCrewSegment({
        stateDir,
        mode: "full_horizon",
        seedId: "revops-dev-01",
        totalDays: 15,
        stopAfterDay: 7,
        clientFactory: factory,
        maxCostUsd: 5.0,
        turnReserveUsd: 0.01,
        calibration: cal.calibration,
      });
      expect(seg1.finalEvaluation.evaluatedAtDay).toBe(7);
      expect(seg1.metadata.orgDecisions.some((d) => d.kind === "delegated_crewmates")).toBe(true);
      expect(seg1.metadata.knowledgePublishedCount).toBeGreaterThanOrEqual(1);
      // Verify BOTH fail-closed untrusted code AND validated declarative capability promotion!
      expect(
        seg1.metadata.softwareProposals.some(
          (p) =>
            p.mode === "untrusted_code" && p.executionStatus === "blocked_isolation_unavailable",
        ),
      ).toBe(true);
      expect(
        seg1.metadata.softwareProposals.some(
          (p) =>
            p.mode === "declarative_enrichment_rule" &&
            p.executionStatus === "validated_and_promoted",
        ),
      ).toBe(true);
      expect(seg1.metadata.evolutionCycles.length).toBe(1);

      // Segment 2: Cold restart from persisted SQLite + world.json for Days 7 -> 15!
      const seg2 = await runHorizonCrewSegment({
        stateDir,
        mode: "full_horizon",
        seedId: "revops-dev-01",
        totalDays: 15,
        stopAfterDay: 15,
        clientFactory: factory,
        maxCostUsd: 5.0,
        turnReserveUsd: 0.01,
        calibration: cal.calibration,
      });
      expect(seg2.metadata.status).toBe("completed");
      expect(seg2.finalEvaluation.evaluatedAtDay).toBe(15);
      expect(seg2.metadata.restartRecoveryEvents.length).toBe(1);
      expect(seg2.metadata.knowledgeRetrievedTotal).toBeGreaterThanOrEqual(1);
      expect(seg2.metadata.evolutionCycles.length).toBe(2); // Day 7 + Day 14 (with meta-optimizer!)
      expect(seg2.metadata.evolutionCycles[1]?.metaOptimizer).toBeDefined();

      // Also verify persistent single-agent baseline plumbing!
      const baseDir = join(tempDir, "baseline-run");
      const baseRes = await runPersistentSingleAgentBaseline({
        stateDir: baseDir,
        seedId: "revops-dev-01",
        totalDays: 10,
        clientFactory: () => ({
          provider: "scripted",
          model: "scripted-base",
          complete: async (req) => {
            if (req.messages.length === 1) {
              return {
                content: JSON.stringify({
                  type: "tool_call",
                  tool: "get_pipeline_summary",
                  args: {},
                }),
                usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.001 },
              };
            }
            return {
              content: JSON.stringify({
                type: "suspend",
                wakeAfterDays: 5,
                note: "Checked pipeline.",
                summary: "OK",
              }),
              usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.001 },
            };
          },
        }),
        maxCostUsd: 5.0,
        turnReserveUsd: 0.01,
      });
      expect(baseRes.status).toBe("completed");
      expect(baseRes.finalEvaluation.evaluatedAtDay).toBe(10);
      expect(baseRes.persistentNotes.length).toBeGreaterThanOrEqual(2);
    } finally {
      if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
