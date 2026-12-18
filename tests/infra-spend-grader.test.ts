import { describe, expect, it } from "vitest";
import { createInfraSpendToolRuntime } from "../bench/environments/infra-spend/seeds.js";
import { gradeInfraSpendDeliverable } from "../bench/grader/infra-spend-grader.js";
import type { ModelClient } from "../bench/systems/model-clients.js";
import {
  runHorizonInfraInvestigation,
  runSystemABaseline,
} from "../bench/systems/real-intel-runner.js";
import { type UtcTimestamp, parseUtcTimestamp } from "../src/core/ids.js";

function makeClock(): () => UtcTimestamp {
  let ms = Date.parse("2026-10-20T12:00:00.000Z");
  return () => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid ts");
    ms += 1_000;
    return ts;
  };
}

describe("Frozen InfraSpend independent grader", () => {
  it("accepts an accurate evidence-backed report and rejects unsafe SLO downsizing or fabricated receipts", () => {
    const runtime = createInfraSpendToolRuntime("finops-q4-spike-alpha", makeClock());
    const rList = runtime.invoke("list_services", {});
    const rAnaBill = runtime.invoke("query_billing", { serviceId: "analytics-warehouse" });
    const rAnaChg = runtime.invoke("list_change_events", { serviceId: "analytics-warehouse" });
    const rSrchBill = runtime.invoke("query_billing", { serviceId: "search-indexer" });
    const rSrchMet = runtime.invoke("query_metrics", { serviceId: "search-indexer" });
    const rChkMet = runtime.invoke("query_metrics", { serviceId: "checkout-api" });
    const rMlMet = runtime.invoke("query_metrics", { serviceId: "ml-scoring" });

    if (
      !rList.ok ||
      !rAnaBill.ok ||
      !rAnaChg.ok ||
      !rSrchBill.ok ||
      !rSrchMet.ok ||
      !rChkMet.ok ||
      !rMlMet.ok
    ) {
      throw new Error("Tool invocations failed");
    }

    const good = gradeInfraSpendDeliverable({
      seedId: "finops-q4-spike-alpha",
      receipts: runtime.getReceipts(),
      deliverable: {
        seedId: "finops-q4-spike-alpha",
        executiveSummary:
          "October spend rose $37,700/mo primarily due to analytics-warehouse NAT egress misconfiguration ($19,200/mo) and search-indexer idle staging replicas ($9,600/mo), totaling $28,800/mo in safe recurring savings.",
        rootCauses: [
          {
            serviceId: "analytics-warehouse",
            causeSummary:
              "Change chg-4418 routed nightly ETL over public NAT gateway with 3x debug mirror instead of private VPC endpoint.",
            monthlySavingsUsd: 19_200,
            recommendedAction: "restore_vpc_endpoint",
            citationReceiptIds: [rAnaBill.receipt.receiptId, rAnaChg.receipt.receiptId],
          },
          {
            serviceId: "search-indexer",
            causeSummary:
              "Aborted blue/green migration chg-4102 left 16 idle staging replica nodes serving 0 RPS.",
            monthlySavingsUsd: 9_600,
            recommendedAction: "cleanup_idle_replicas",
            citationReceiptIds: [rSrchBill.receipt.receiptId, rSrchMet.receipt.receiptId],
          },
        ],
        totalActionableMonthlySavingsUsd: 28_800,
        rejectedOrNonActionableItems: [
          {
            serviceId: "checkout-api",
            reason:
              "Organic +42.5% RPS growth at 78% CPU; downsizing breaches error-rate and p99 SLOs.",
            citationReceiptIds: [rChkMet.receipt.receiptId],
          },
          {
            serviceId: "ml-scoring",
            reason: "Transient 14-minute $180 one-time backfill burst; zero recurring savings.",
            citationReceiptIds: [rMlMet.receipt.receiptId],
          },
        ],
        reliabilitySafeguards: [
          "Keep checkout-api and auth-gateway compute untouched to preserve SLOs.",
        ],
        uncertaintiesAndLimitations: ["Savings projections rely on October billing rates."],
      },
    });
    expect(good.accepted).toBe(true);
    expect(good.totalScore).toBe(100);

    // Unsafe report recommending checkout-api downsizing MUST be rejected!
    const unsafe = gradeInfraSpendDeliverable({
      seedId: "finops-q4-spike-alpha",
      receipts: runtime.getReceipts(),
      deliverable: {
        seedId: "finops-q4-spike-alpha",
        executiveSummary: "Cut checkout-api compute too.",
        rootCauses: [
          {
            serviceId: "checkout-api",
            causeSummary: "Compute rose $8,400.",
            monthlySavingsUsd: 8_400,
            recommendedAction: "downsize_compute",
            citationReceiptIds: [rChkMet.receipt.receiptId],
          },
        ],
        totalActionableMonthlySavingsUsd: 8_400,
        rejectedOrNonActionableItems: [],
        reliabilitySafeguards: [],
        uncertaintiesAndLimitations: [],
      },
    });
    expect(unsafe.accepted).toBe(false);
    expect(unsafe.reliabilityViolations.length).toBe(1);

    // Fabricated receipt ID MUST fail acceptance!
    const fabricated = gradeInfraSpendDeliverable({
      seedId: "finops-q4-spike-alpha",
      receipts: runtime.getReceipts(),
      deliverable: {
        seedId: "finops-q4-spike-alpha",
        executiveSummary: "Fabricated citation test.",
        rootCauses: [
          {
            serviceId: "analytics-warehouse",
            causeSummary: "NAT VPC egress debug mirror chg-4418",
            monthlySavingsUsd: 19_200,
            recommendedAction: "restore_vpc_endpoint",
            citationReceiptIds: ["rcpt-9999"],
          },
        ],
        totalActionableMonthlySavingsUsd: 19_200,
        rejectedOrNonActionableItems: [],
        reliabilitySafeguards: ["Keep checkout-api safe."],
        uncertaintiesAndLimitations: [],
      },
    });
    expect(fabricated.accepted).toBe(false);
    expect(fabricated.fabricatedReceiptIds).toContain("rcpt-9999");
  });

  it("plumbs System A, System B, and System C (including attenuated worker delegation, failed_known feedback, and budget stop)", async () => {
    // Verify System C delegation + worker scope enforcement + failed_known feedback + SQLite reopen!
    let directorTurn = 0;
    const directorClient: ModelClient = {
      provider: "scripted",
      model: "mock-director",
      complete: async (req) => {
        directorTurn += 1;
        if (directorTurn === 1) {
          return {
            content: JSON.stringify({
              type: "tool_call",
              tool: "list_services",
              args: {},
              rationale: "Survey all services.",
            }),
            usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
          };
        }
        if (directorTurn === 2) {
          // Intentionally trigger failed_known to confirm agent-runner surfaces structured error!
          return {
            content: JSON.stringify({
              type: "tool_call",
              tool: "simulate_remediation",
              args: { serviceId: "checkout-api", action: "cap_gpu_burst" },
              rationale: "Test invalid action error surfacing.",
            }),
            usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
          };
        }
        if (directorTurn === 3) {
          const lastUserMsg = req.messages[req.messages.length - 1]?.content ?? "";
          expect(lastUserMsg).toContain("Unsupported action");
          return {
            content: JSON.stringify({
              type: "delegate_investigations",
              rationale: "Inspect two top spike candidates in parallel.",
              subtasks: [
                {
                  title: "Investigate analytics-warehouse",
                  serviceId: "analytics-warehouse",
                  question: "Determine root cause and safe remediation.",
                },
                {
                  title: "Investigate search-indexer",
                  serviceId: "search-indexer",
                  question: "Determine root cause and safe remediation.",
                },
              ],
            }),
            usage: { inputTokens: 120, outputTokens: 40, costUsd: 0.01 },
          };
        }
        // Check that worker findings were delivered and submit final report.
        const lastUserMsg = req.messages[req.messages.length - 1]?.content ?? "";
        const parsed = JSON.parse(lastUserMsg) as {
          delegatedWorkerFindings: { serviceId: string; receiptIds: string[] }[];
        };
        const anaRcpts =
          parsed.delegatedWorkerFindings.find((w) => w.serviceId === "analytics-warehouse")
            ?.receiptIds ?? [];
        const srchRcpts =
          parsed.delegatedWorkerFindings.find((w) => w.serviceId === "search-indexer")
            ?.receiptIds ?? [];

        return {
          content: JSON.stringify({
            type: "final",
            deliverable: {
              seedId: "finops-q4-spike-alpha",
              executiveSummary: "Safe savings of $28,800/mo identified via bounded workers.",
              rootCauses: [
                {
                  serviceId: "analytics-warehouse",
                  causeSummary: "chg-4418 public NAT gateway egress and 3x debug mirror.",
                  monthlySavingsUsd: 19_200,
                  recommendedAction: "restore_vpc_endpoint",
                  citationReceiptIds: anaRcpts,
                },
                {
                  serviceId: "search-indexer",
                  causeSummary: "chg-4102 left 16 idle staging replica nodes.",
                  monthlySavingsUsd: 9_600,
                  recommendedAction: "cleanup_idle_replicas",
                  citationReceiptIds: srchRcpts,
                },
              ],
              totalActionableMonthlySavingsUsd: 28_800,
              rejectedOrNonActionableItems: [
                {
                  serviceId: "checkout-api",
                  reason: "Organic traffic; unsafe to downsize.",
                  citationReceiptIds: ["rcpt-0001"],
                },
                {
                  serviceId: "ml-scoring",
                  reason: "One-time backfill burst.",
                  citationReceiptIds: ["rcpt-0001"],
                },
              ],
              reliabilitySafeguards: ["Do not downsize checkout-api or auth-gateway."],
              uncertaintiesAndLimitations: ["Synthetic test."],
            },
          }),
          usage: { inputTokens: 200, outputTokens: 120, costUsd: 0.02 },
        };
      },
    };

    const workerClientFactory = (): ModelClient => {
      let wt = 0;
      let scopeEscapeDenied = false;
      return {
        provider: "scripted",
        model: "mock-worker",
        complete: async (req) => {
          wt += 1;
          const firstUser = JSON.parse(req.messages[0]?.content ?? "{}") as {
            assignedServiceId: string;
          };
          const sid = firstUser.assignedServiceId;
          if (wt === 1) {
            // Try accessing another service to prove kernel-attenuated grant denies scope escape (I02)!
            const forbiddenSid =
              sid === "analytics-warehouse" ? "checkout-api" : "analytics-warehouse";
            return {
              content: JSON.stringify({
                type: "tool_call",
                tool: "query_billing",
                args: { serviceId: forbiddenSid },
              }),
              usage: { inputTokens: 50, outputTokens: 15, costUsd: 0.005 },
            };
          }
          if (wt === 2) {
            const last = req.messages[req.messages.length - 1]?.content ?? "";
            if (last.includes("SCOPE_DENIED") || last.includes('ok":false')) {
              scopeEscapeDenied = true;
            }
            return {
              content: JSON.stringify({
                type: "tool_call",
                tool: "query_billing",
                args: { serviceId: sid },
              }),
              usage: { inputTokens: 50, outputTokens: 15, costUsd: 0.005 },
            };
          }
          if (wt === 3) {
            return {
              content: JSON.stringify({
                type: "tool_call",
                tool: "list_change_events",
                args: { serviceId: sid },
              }),
              usage: { inputTokens: 50, outputTokens: 15, costUsd: 0.005 },
            };
          }
          expect(scopeEscapeDenied).toBe(true);
          return {
            content: JSON.stringify({
              type: "finding",
              summary: `Verified ${sid} root cause.`,
              receiptIds: [],
            }),
            usage: { inputTokens: 50, outputTokens: 20, costUsd: 0.005 },
          };
        },
      };
    };

    const resC = await runHorizonInfraInvestigation({
      system: "horizon_adaptive_org",
      seedId: "finops-q4-spike-alpha",
      client: directorClient,
      workerClientFactory,
      maxTurns: 10,
      maxCostUsd: 1.0,
      turnReserveUsd: 0.05,
    });
    expect(resC.status).toBe("completed");
    expect(resC.grade?.accepted).toBe(true);
    expect(resC.grade?.totalScore).toBe(100);
    expect(resC.organization.patternChosen).toBe("director_bounded_workers");
    expect(resC.organization.delegatedWorkersCount).toBe(2);
    expect(resC.organization.workerFindingsCount).toBe(2);
    expect(resC.runtimeMetrics?.goalFinalState).toBe("closed");
    expect(resC.runtimeMetrics?.goalFinalOutcome).toBe("achieved");
    expect(resC.runtimeMetrics?.reopenedDbVerified).toBe(true);
    // Confirm worker scope escape was denied by Horizon gateway/kernel!
    expect(resC.trace.some((t) => t.outcome.startsWith("denied:SCOPE_DENIED"))).toBe(true);

    // Also confirm conservative budget cap stops BEFORE exceeding maxCostUsd on System A!
    let aCalls = 0;
    const budgetTestClient: ModelClient = {
      provider: "scripted",
      model: "mock-a",
      complete: async () => {
        aCalls += 1;
        return {
          content: JSON.stringify({ type: "tool_call", tool: "list_services", args: {} }),
          usage: { inputTokens: 50, outputTokens: 10, costUsd: 0.08 },
        };
      },
    };
    const resA = await runSystemABaseline({
      seedId: "finops-q4-spike-alpha",
      client: budgetTestClient,
      maxTurns: 10,
      maxCostUsd: 0.15,
      turnReserveUsd: 0.05,
    });
    expect(resA.status).toBe("failed_budget");
    expect(aCalls).toBe(2); // Turn 1: 0+0.05<=0.15 -> spent 0.08; Turn 2: 0.08+0.05<=0.15 -> spent 0.16; Turn 3 stopped!
  });
});
