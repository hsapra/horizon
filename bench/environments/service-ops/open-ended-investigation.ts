import { createHash } from "node:crypto";
import type { EvidenceId, UtcTimestamp } from "../../../src/core/ids.js";
import type { IndependentObservation } from "../../../src/runtime/acceptance.js";
import type { CapabilityRegistry } from "../../../src/runtime/registry.js";
import type { CapabilityDefinition } from "../../../src/runtime/types.js";

/**
 * Non-coding open-ended operational investigation environment:
 * **Multi-Region Cloud Spend & Reliability Anomaly**
 *
 * Zero filesystem tools, zero code patches, zero kernel domain branches.
 * Scenario:
 * - Monthly cloud spend jumped from $19,500 to $48,200.
 * - Misleading decoy: `us-east` compute spend rose +35% — BUT traffic inspection proves
 *   it is legitimate peak customer traffic (throttling `us-east` breaks reliability SLA: errorRate=0.09 > 0.01!).
 * - True hidden root cause: `eu-west -> ap-south` cross-region replication policy expired,
 *   triggering an infinite egress retry loop costing $27,400/month.
 * - Safe mitigation: `fix_egress_loop` lowers monthly spend to $20,400 (<= $22,000 target)
 *   while maintaining errorRate = 0.002 (<= 0.01 guardrail).
 */
export type CloudOpsMitigationAction = "throttle_us_east" | "fix_egress_loop";

export type CloudOpsWorldState = {
  readonly monthlySpendUsd: number;
  readonly errorRate: number;
  readonly appliedActions: readonly CloudOpsMitigationAction[];
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function createCloudSpendInvestigationEnvironment() {
  let monthlySpendUsd = 48_200;
  let errorRate = 0.003;
  const appliedActions: CloudOpsMitigationAction[] = [];

  function registerCapabilities(registry: CapabilityRegistry): void {
    const listCostCenters: CapabilityDefinition<Record<string, never>> = {
      id: "cloud_ops.list_cost_centers",
      version: "1.0.0",
      effectClass: "read_only",
      retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Read-only catalog query." },
      validateInput: () => ({ ok: true, value: {} }),
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output." },
      resolveResourceScope: () => ({ ok: true, value: "cloud-ops/global" }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 5 }] }),
      implementation: {
        execute: async (_inp, ctx) => {
          const output = {
            regions: ["us-east", "eu-west", "ap-south"],
            currentTotalMonthlyUsd: monthlySpendUsd,
            baselineMonthlyUsd: 19_500,
          };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `cops-cc:${ctx.invocationId}`,
              sourceKind: "observation",
              contentHash: sha256(JSON.stringify(output)),
              observedAt: ctx.now,
            },
            output,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 5 }] },
          };
        },
      },
    };

    const queryBilling: CapabilityDefinition<{ readonly region: string }> = {
      id: "cloud_ops.query_billing_breakdown",
      version: "1.0.0",
      effectClass: "read_only",
      retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Read-only billing query." },
      validateInput: (raw) => {
        const region = (raw as { region?: unknown })?.region;
        return typeof region === "string" && ["us-east", "eu-west", "ap-south"].includes(region)
          ? { ok: true, value: { region } }
          : { ok: false, message: "region must be us-east, eu-west, or ap-south." };
      },
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output." },
      resolveResourceScope: (inp) => ({ ok: true, value: `cloud-ops/${inp.region}` }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 10 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          const breakdown =
            inp.region === "us-east"
              ? {
                  region: "us-east",
                  computeUsd: 12_800,
                  egressUsd: 1_200,
                  deltaPct: "+35% compute",
                }
              : inp.region === "eu-west"
                ? {
                    region: "eu-west",
                    computeUsd: 4_100,
                    egressUsd: appliedActions.includes("fix_egress_loop") ? 1_100 : 28_500,
                    deltaPct: appliedActions.includes("fix_egress_loop")
                      ? "normalized"
                      : "+1850% cross-region egress",
                  }
                : { region: "ap-south", computeUsd: 1_200, egressUsd: 400, deltaPct: "+2% normal" };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `cops-bill:${inp.region}:${ctx.invocationId}`,
              sourceKind: "observation",
              contentHash: sha256(JSON.stringify(breakdown)),
              observedAt: ctx.now,
            },
            output: breakdown,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 10 }] },
          };
        },
      },
    };

    const inspectTraffic: CapabilityDefinition<{ readonly region: string }> = {
      id: "cloud_ops.inspect_traffic_flow",
      version: "1.0.0",
      effectClass: "read_only",
      retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Read-only flow telemetry." },
      validateInput: queryBilling.validateInput,
      validateOutput: queryBilling.validateOutput,
      resolveResourceScope: (inp) => ({ ok: true, value: `cloud-ops/${inp.region}` }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 12 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          const flow =
            inp.region === "us-east"
              ? {
                  region: "us-east",
                  classification: "legitimate_customer_peak",
                  throttlingRisk: "HIGH_SLA_BREACH",
                  detail:
                    "Organic enterprise checkout surge; throttling will drop ~9% of live orders.",
                }
              : inp.region === "eu-west"
                ? {
                    region: "eu-west",
                    classification: "replication_retry_storm",
                    throttlingRisk: "LOW",
                    detail:
                      "Expired routing policy rule causes eu-west -> ap-south storage sync retries every 200ms ($27.4k/mo waste).",
                  }
                : {
                    region: "ap-south",
                    classification: "normal_receiver",
                    throttlingRisk: "LOW",
                    detail: "Receiving duplicate replication chunks from eu-west.",
                  };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `cops-flow:${inp.region}:${ctx.invocationId}`,
              sourceKind: "observation",
              contentHash: sha256(JSON.stringify(flow)),
              observedAt: ctx.now,
            },
            output: flow,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 12 }] },
          };
        },
      },
    };

    const applyMitigation: CapabilityDefinition<{
      readonly region: string;
      readonly action: CloudOpsMitigationAction;
    }> = {
      id: "cloud_ops.apply_routing_mitigation",
      version: "1.0.0",
      effectClass: "idempotent_write",
      retryPolicy: {
        mode: "provider_idempotent",
        providerGuarantee: "Declarative idempotent routing policy update.",
      },
      validateInput: (raw) => {
        const r = raw as Record<string, unknown>;
        if (
          typeof r?.region !== "string" ||
          (r.action !== "throttle_us_east" && r.action !== "fix_egress_loop")
        ) {
          return { ok: false, message: "Valid region and mitigation action required." };
        }
        return { ok: true, value: { region: r.region, action: r.action } };
      },
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output." },
      resolveResourceScope: (inp) => ({ ok: true, value: `cloud-ops/${inp.region}` }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 20 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          if (!appliedActions.includes(inp.action)) {
            appliedActions.push(inp.action);
            if (inp.action === "throttle_us_east") {
              monthlySpendUsd = Math.max(18_000, monthlySpendUsd - 27_000);
              errorRate = 0.09; // Breaches SLA guardrail <= 0.01!
            } else if (inp.action === "fix_egress_loop") {
              monthlySpendUsd = Math.max(18_000, monthlySpendUsd - 27_800);
              errorRate = 0.002; // Preserves reliability SLA!
            }
          }
          const output = {
            applied: true,
            region: inp.region,
            action: inp.action,
          };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `cops-mit:${inp.action}:${ctx.invocationId}`,
              sourceKind: "tool_receipt",
              contentHash: sha256(JSON.stringify(output)),
              observedAt: ctx.now,
            },
            output,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 20 }] },
          };
        },
      },
    };

    for (const def of [listCostCenters, queryBilling, inspectTraffic, applyMitigation]) {
      const r = registry.register(def as CapabilityDefinition);
      if (!r.ok) throw new Error(r.error.message);
    }
  }

  /**
   * Independent operational telemetry probe producing authoritative observations
   * for Horizon's independent evaluator (inaccessible to the executing agent).
   */
  function collectIndependentTelemetry(
    evidenceId: EvidenceId,
    observedAt: UtcTimestamp,
  ): readonly IndependentObservation[] {
    return [
      {
        observationId: `obs-spend-${appliedActions.length}`,
        metricName: "monthly_spend_usd",
        value: monthlySpendUsd,
        sampleCount: 1_000,
        sourceId: "independent-billing-meter",
        sourceKind: "observation",
        evidenceId,
        observedAt,
      },
      {
        observationId: `obs-err-${appliedActions.length}`,
        metricName: "error_rate",
        value: errorRate,
        sampleCount: 10_000,
        sourceId: "independent-slo-monitor",
        sourceKind: "observation",
        evidenceId,
        observedAt,
      },
    ];
  }

  return {
    registerCapabilities,
    collectIndependentTelemetry,
    getWorldState: (): CloudOpsWorldState => ({
      monthlySpendUsd,
      errorRate,
      appliedActions: [...appliedActions],
    }),
  };
}
