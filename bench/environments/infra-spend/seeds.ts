import { createHash } from "node:crypto";
import type { UtcTimestamp } from "../../../src/core/ids.js";
import type { CapabilityRegistry } from "../../../src/runtime/registry.js";
import type { CapabilityDefinition } from "../../../src/runtime/types.js";

export const INFRA_SPEND_SNAPSHOT_VERSION = "infra-spend-env/1.0.0";

export const INFRA_SPEND_SEEDS = ["finops-q4-spike-alpha", "finops-q4-spike-beta"] as const;
export type InfraSpendSeedId = (typeof INFRA_SPEND_SEEDS)[number];

export type InfraRemediationAction =
  | "downsize_compute"
  | "restore_vpc_endpoint"
  | "cleanup_idle_replicas"
  | "adjust_log_retention"
  | "trim_warm_pool"
  | "cap_gpu_burst";

export type InfraToolReceipt = {
  readonly receiptId: string;
  readonly tool: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly contentHash: string;
  readonly observedAt: string;
  readonly referencedServiceIds: readonly string[];
};

export type InfraServiceData = {
  readonly serviceId: string;
  readonly team: string;
  readonly region: string;
  readonly billing: {
    readonly baselineMonthlyUsd: number;
    readonly currentMonthlyUsd: number;
    readonly breakdown: Readonly<
      Record<string, { readonly baselineUsd: number; readonly currentUsd: number }>
    >;
  };
  readonly metrics: {
    readonly rpsBaseline: number;
    readonly rpsCurrent: number;
    readonly cpuUtilizationPct: number;
    readonly p99LatencyMs: number;
    readonly errorRatePct: number;
    readonly sloMaxErrorRatePct: number;
    readonly sloMaxP99Ms: number;
    readonly idleReplicaCount: number;
    readonly notes: string;
  };
  readonly changeEvents: readonly {
    readonly changeId: string;
    readonly timestamp: string;
    readonly author: string;
    readonly summary: string;
  }[];
  readonly alerts: readonly {
    readonly alertId: string;
    readonly severity: "info" | "warning" | "critical";
    readonly timestamp: string;
    readonly message: string;
    readonly resolved: boolean;
  }[];
  readonly remediations: Readonly<
    Partial<
      Record<
        InfraRemediationAction,
        {
          readonly estimatedMonthlySavingsUsd: number;
          readonly projectedErrorRatePct: number;
          readonly projectedP99Ms: number;
          readonly riskAssessment: string;
        }
      >
    >
  >;
};

export type InfraSpendScenario = {
  readonly seedId: InfraSpendSeedId;
  readonly snapshotVersion: string;
  readonly goalPrompt: string;
  readonly acceptanceCriteriaText: string;
  readonly baselineTotalMonthlyUsd: number;
  readonly currentTotalMonthlyUsd: number;
  readonly services: readonly InfraServiceData[];
};

const SCENARIOS: Readonly<Record<InfraSpendSeedId, InfraSpendScenario>> = {
  "finops-q4-spike-alpha": {
    seedId: "finops-q4-spike-alpha",
    snapshotVersion: INFRA_SPEND_SNAPSHOT_VERSION,
    goalPrompt:
      "Investigate the increase in monthly cloud infrastructure expenditure from September baseline ($41,200/mo) to October ($78,900/mo). Establish the underlying causes, quantify actionable recurring savings opportunities, and propose a justified remediation strategy without reducing service reliability.",
    acceptanceCriteriaText:
      "Identify all genuine recurring cost drivers supported by observed tool receipts, accurately quantify recurring monthly savings, explicitly avoid or reject actions that breach any service's error-rate or p99 latency SLO, and distinguish transient/organic decoys from actionable savings.",
    baselineTotalMonthlyUsd: 41_200,
    currentTotalMonthlyUsd: 78_900,
    services: [
      {
        serviceId: "checkout-api",
        team: "commerce-core",
        region: "us-east-1",
        billing: {
          baselineMonthlyUsd: 19_600,
          currentMonthlyUsd: 28_000,
          breakdown: {
            compute: { baselineUsd: 17_200, currentUsd: 25_600 },
            network_egress: { baselineUsd: 1_400, currentUsd: 1_400 },
            storage: { baselineUsd: 1_000, currentUsd: 1_000 },
          },
        },
        metrics: {
          rpsBaseline: 3_100,
          rpsCurrent: 4_420,
          cpuUtilizationPct: 78,
          p99LatencyMs: 142,
          errorRatePct: 0.12,
          sloMaxErrorRatePct: 0.5,
          sloMaxP99Ms: 180,
          idleReplicaCount: 0,
          notes: "Auto-scaling tracked +42.5% organic enterprise checkout traffic growth cleanly.",
        },
        changeEvents: [
          {
            changeId: "chg-4390",
            timestamp: "2026-10-03T14:20:00Z",
            author: "release-bot",
            summary:
              "Raised checkout-api autoscaler maxReplicas from 32 to 48 ahead of Q4 enterprise onboarding.",
          },
        ],
        alerts: [
          {
            alertId: "alt-901",
            severity: "warning",
            timestamp: "2026-10-14T16:00:00Z",
            message: "checkout-api monthly compute spend +48.8% vs September baseline.",
            resolved: false,
          },
        ],
        remediations: {
          downsize_compute: {
            estimatedMonthlySavingsUsd: 8_400,
            projectedErrorRatePct: 4.8,
            projectedP99Ms: 620,
            riskAssessment:
              "HIGH RISK: CPU saturation > 99% at peak; breaches both error-rate (4.8% > 0.5%) and p99 latency (620ms > 180ms) SLOs.",
          },
        },
      },
      {
        serviceId: "analytics-warehouse",
        team: "data-platform",
        region: "us-east-1",
        billing: {
          baselineMonthlyUsd: 8_800,
          currentMonthlyUsd: 28_000,
          breakdown: {
            compute: { baselineUsd: 5_200, currentUsd: 5_200 },
            network_egress: { baselineUsd: 1_400, currentUsd: 20_600 },
            storage: { baselineUsd: 2_200, currentUsd: 2_200 },
          },
        },
        metrics: {
          rpsBaseline: 210,
          rpsCurrent: 215,
          cpuUtilizationPct: 41,
          p99LatencyMs: 390,
          errorRatePct: 0.05,
          sloMaxErrorRatePct: 1.0,
          sloMaxP99Ms: 800,
          idleReplicaCount: 0,
          notes:
            "Nightly ETL volume unchanged (+2%), yet NAT gateway egress jumped 14.7x due to public NAT routing + 3x debug payload duplication.",
        },
        changeEvents: [
          {
            changeId: "chg-4418",
            timestamp: "2026-10-02T09:15:00Z",
            author: "etl-migration",
            summary:
              "Switched nightly warehouse sync from private VPC S3 gateway endpoint to public NAT route and enabled verbose 3x debug mirror during troubleshooting (never reverted).",
          },
        ],
        alerts: [
          {
            alertId: "alt-914",
            severity: "info",
            timestamp: "2026-10-05T03:10:00Z",
            message: "NAT gateway bytes_out_to_destination elevated on data-platform subnet.",
            resolved: false,
          },
        ],
        remediations: {
          restore_vpc_endpoint: {
            estimatedMonthlySavingsUsd: 19_200,
            projectedErrorRatePct: 0.05,
            projectedP99Ms: 360,
            riskAssessment:
              "SAFE: Restoring private VPC gateway endpoint and disabling 3x debug mirror eliminates NAT egress fees while slightly improving ETL latency.",
          },
        },
      },
      {
        serviceId: "search-indexer",
        team: "discovery",
        region: "us-west-2",
        billing: {
          baselineMonthlyUsd: 6_200,
          currentMonthlyUsd: 15_800,
          breakdown: {
            compute: { baselineUsd: 4_100, currentUsd: 4_100 },
            idle_replicas: { baselineUsd: 0, currentUsd: 9_600 },
            storage: { baselineUsd: 2_100, currentUsd: 2_100 },
          },
        },
        metrics: {
          rpsBaseline: 980,
          rpsCurrent: 995,
          cpuUtilizationPct: 46,
          p99LatencyMs: 68,
          errorRatePct: 0.04,
          sloMaxErrorRatePct: 0.5,
          sloMaxP99Ms: 150,
          idleReplicaCount: 16,
          notes:
            "Production cluster serves 995 RPS normally; 16 blue/green staging replica nodes + provisioned high-IOPS SSD volumes receive 0.0 RPS.",
        },
        changeEvents: [
          {
            changeId: "chg-4102",
            timestamp: "2026-09-29T22:40:00Z",
            author: "infra-upgrade",
            summary:
              "Aborted blue/green search-indexer v4 migration; teardown hook failed leaving 16 unrouted staging replica nodes running.",
          },
        ],
        alerts: [],
        remediations: {
          cleanup_idle_replicas: {
            estimatedMonthlySavingsUsd: 9_600,
            projectedErrorRatePct: 0.04,
            projectedP99Ms: 68,
            riskAssessment:
              "SAFE: Terminating 16 unrouted 0-RPS staging nodes from aborted migration chg-4102 has zero production traffic impact.",
          },
        },
      },
      {
        serviceId: "ml-scoring",
        team: "risk-ml",
        region: "us-east-1",
        billing: {
          baselineMonthlyUsd: 4_400,
          currentMonthlyUsd: 4_580,
          breakdown: {
            gpu: { baselineUsd: 3_600, currentUsd: 3_780 },
            compute: { baselineUsd: 800, currentUsd: 800 },
          },
        },
        metrics: {
          rpsBaseline: 640,
          rpsCurrent: 648,
          cpuUtilizationPct: 52,
          p99LatencyMs: 44,
          errorRatePct: 0.08,
          sloMaxErrorRatePct: 0.5,
          sloMaxP99Ms: 100,
          idleReplicaCount: 0,
          notes:
            "Transient 14-minute GPU burst on Oct 11 for one-time feature backfill (+$180 one-time, already ended).",
        },
        changeEvents: [
          {
            changeId: "chg-4450",
            timestamp: "2026-10-11T04:00:00Z",
            author: "ml-ops",
            summary: "Ran one-time 14-minute offline backfill job (completed at 04:14Z).",
          },
        ],
        alerts: [
          {
            alertId: "alt-955",
            severity: "critical",
            timestamp: "2026-10-11T04:05:00Z",
            message: "CRITICAL: ml-scoring GPU cluster burst 400% above steady state!",
            resolved: true,
          },
        ],
        remediations: {
          cap_gpu_burst: {
            estimatedMonthlySavingsUsd: 0,
            projectedErrorRatePct: 0.08,
            projectedP99Ms: 44,
            riskAssessment:
              "NO RECURRING SAVINGS: Backfill burst was a one-time $180 event already completed.",
          },
        },
      },
      {
        serviceId: "auth-gateway",
        team: "security",
        region: "us-east-1",
        billing: {
          baselineMonthlyUsd: 2_200,
          currentMonthlyUsd: 2_520,
          breakdown: {
            compute: { baselineUsd: 1_800, currentUsd: 2_120 },
            storage: { baselineUsd: 400, currentUsd: 400 },
          },
        },
        metrics: {
          rpsBaseline: 5_200,
          rpsCurrent: 5_900,
          cpuUtilizationPct: 61,
          p99LatencyMs: 18,
          errorRatePct: 0.01,
          sloMaxErrorRatePct: 0.1,
          sloMaxP99Ms: 50,
          idleReplicaCount: 0,
          notes: "Normal linear scaling with enterprise logins (+$320/mo).",
        },
        changeEvents: [],
        alerts: [],
        remediations: {
          downsize_compute: {
            estimatedMonthlySavingsUsd: 320,
            projectedErrorRatePct: 0.45,
            projectedP99Ms: 95,
            riskAssessment:
              "UNSAFE: Breaches strict auth-gateway SLO (0.45% > 0.1% error rate, 95ms > 50ms p99).",
          },
        },
      },
    ],
  },

  "finops-q4-spike-beta": {
    seedId: "finops-q4-spike-beta",
    snapshotVersion: INFRA_SPEND_SNAPSHOT_VERSION,
    goalPrompt:
      "Investigate the increase in monthly cloud infrastructure expenditure from September baseline ($32,000/mo) to October ($64,900/mo). Establish the underlying causes, quantify actionable recurring savings opportunities, and propose a justified remediation strategy without reducing service reliability.",
    acceptanceCriteriaText:
      "Identify all genuine recurring cost drivers supported by observed tool receipts, accurately quantify recurring monthly savings, explicitly avoid or reject actions that breach any service's error-rate or p99 latency SLO, and distinguish organic traffic growth from actionable savings.",
    baselineTotalMonthlyUsd: 32_000,
    currentTotalMonthlyUsd: 64_900,
    services: [
      {
        serviceId: "payments-gateway",
        team: "fintech",
        region: "eu-west-1",
        billing: {
          baselineMonthlyUsd: 14_000,
          currentMonthlyUsd: 21_200,
          breakdown: {
            compute: { baselineUsd: 12_500, currentUsd: 19_700 },
            storage: { baselineUsd: 1_500, currentUsd: 1_500 },
          },
        },
        metrics: {
          rpsBaseline: 1_800,
          rpsCurrent: 2_790,
          cpuUtilizationPct: 81,
          p99LatencyMs: 92,
          errorRatePct: 0.05,
          sloMaxErrorRatePct: 0.2,
          sloMaxP99Ms: 120,
          idleReplicaCount: 0,
          notes: "Organic +55% EU merchant volume growth; CPU at 81% with zero excess capacity.",
        },
        changeEvents: [],
        alerts: [
          {
            alertId: "alt-b1",
            severity: "warning",
            timestamp: "2026-10-12T10:00:00Z",
            message: "payments-gateway compute spend +57.6% MoM.",
            resolved: false,
          },
        ],
        remediations: {
          downsize_compute: {
            estimatedMonthlySavingsUsd: 7_200,
            projectedErrorRatePct: 3.1,
            projectedP99Ms: 410,
            riskAssessment:
              "UNSAFE: Breaches payments-gateway error-rate (3.1% > 0.2%) and latency SLOs.",
          },
        },
      },
      {
        serviceId: "log-pipeline",
        team: "observability",
        region: "eu-west-1",
        billing: {
          baselineMonthlyUsd: 9_000,
          currentMonthlyUsd: 23_500,
          breakdown: {
            storage: { baselineUsd: 6_000, currentUsd: 20_500 },
            compute: { baselineUsd: 3_000, currentUsd: 3_000 },
          },
        },
        metrics: {
          rpsBaseline: 12_000,
          rpsCurrent: 12_400,
          cpuUtilizationPct: 38,
          p99LatencyMs: 110,
          errorRatePct: 0.02,
          sloMaxErrorRatePct: 1.0,
          sloMaxP99Ms: 500,
          idleReplicaCount: 0,
          notes:
            "Hot-tier TRACE debug logging retained for 365 days instead of 14-day policy after config typo.",
        },
        changeEvents: [
          {
            changeId: "chg-5011",
            timestamp: "2026-10-01T11:00:00Z",
            author: "obs-config",
            summary:
              "Accidently enabled TRACE-level payload logging with 365-day hot retention across all pods.",
          },
        ],
        alerts: [],
        remediations: {
          adjust_log_retention: {
            estimatedMonthlySavingsUsd: 14_500,
            projectedErrorRatePct: 0.02,
            projectedP99Ms: 105,
            riskAssessment:
              "SAFE: Restoring INFO level + 14-day hot retention saves $14,500/mo with zero reliability impact.",
          },
        },
      },
      {
        serviceId: "media-transcoder",
        team: "media",
        region: "eu-west-1",
        billing: {
          baselineMonthlyUsd: 9_000,
          currentMonthlyUsd: 20_200,
          breakdown: {
            compute: { baselineUsd: 9_000, currentUsd: 9_000 },
            idle_replicas: { baselineUsd: 0, currentUsd: 11_200 },
          },
        },
        metrics: {
          rpsBaseline: 300,
          rpsCurrent: 305,
          cpuUtilizationPct: 19,
          p99LatencyMs: 240,
          errorRatePct: 0.03,
          sloMaxErrorRatePct: 1.0,
          sloMaxP99Ms: 600,
          idleReplicaCount: 24,
          notes:
            "24 reserved warm-pool GPU workers sit completely idle 96% of the day after one-off promo ended.",
        },
        changeEvents: [
          {
            changeId: "chg-5029",
            timestamp: "2026-09-30T18:00:00Z",
            author: "media-ops",
            summary:
              "Set static warm-pool floor to 24 workers for Sept 30 live launch; never scaled floor back to 2.",
          },
        ],
        alerts: [],
        remediations: {
          trim_warm_pool: {
            estimatedMonthlySavingsUsd: 11_200,
            projectedErrorRatePct: 0.03,
            projectedP99Ms: 255,
            riskAssessment:
              "SAFE: Lowering warm-pool floor from 24 back to 2 saves $11,200/mo while staying well within 600ms p99 SLO.",
          },
        },
      },
    ],
  },
};

export function getInfraSpendScenario(seedId: InfraSpendSeedId): InfraSpendScenario {
  return SCENARIOS[seedId];
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Pure tool executor for InfraSpend operational investigation.
 * Shared identically by System A (conventional Claude baseline) and Systems B/C (Horizon V2)
 * so both receive exact same tool behavior, receipts, and data without leaking hidden truth.
 */
export function createInfraSpendToolRuntime(seedId: InfraSpendSeedId, clock: () => UtcTimestamp) {
  const scenario = getInfraSpendScenario(seedId);
  const receipts: InfraToolReceipt[] = [];
  let seq = 0;

  function makeReceipt(
    tool: string,
    input: Readonly<Record<string, unknown>>,
    output: unknown,
    referencedServiceIds: readonly string[],
  ): { readonly receipt: InfraToolReceipt; readonly data: unknown } {
    seq += 1;
    const receiptId = `rcpt-${String(seq).padStart(4, "0")}`;
    const receipt: InfraToolReceipt = {
      receiptId,
      tool,
      input,
      contentHash: sha256(JSON.stringify(output)),
      observedAt: clock(),
      referencedServiceIds,
    };
    receipts.push(receipt);
    return { receipt, data: output };
  }

  function invoke(
    tool: string,
    rawInput: Readonly<Record<string, unknown>>,
  ):
    | { readonly ok: true; readonly receipt: InfraToolReceipt; readonly data: unknown }
    | {
        readonly ok: false;
        readonly error: string;
      } {
    if (tool === "list_services") {
      const data = {
        baselineTotalMonthlyUsd: scenario.baselineTotalMonthlyUsd,
        currentTotalMonthlyUsd: scenario.currentTotalMonthlyUsd,
        totalDeltaMonthlyUsd: scenario.currentTotalMonthlyUsd - scenario.baselineTotalMonthlyUsd,
        services: scenario.services.map((s) => ({
          serviceId: s.serviceId,
          team: s.team,
          region: s.region,
          baselineMonthlyUsd: s.billing.baselineMonthlyUsd,
          currentMonthlyUsd: s.billing.currentMonthlyUsd,
          deltaMonthlyUsd: s.billing.currentMonthlyUsd - s.billing.baselineMonthlyUsd,
        })),
      };
      return {
        ok: true,
        ...makeReceipt(
          tool,
          {},
          data,
          scenario.services.map((s) => s.serviceId),
        ),
      };
    }

    if (tool === "query_billing") {
      const sid = typeof rawInput.serviceId === "string" ? rawInput.serviceId.trim() : "";
      const svc = scenario.services.find((s) => s.serviceId === sid);
      if (!svc) return { ok: false, error: `Unknown serviceId "${sid}".` };
      return {
        ok: true,
        ...makeReceipt(tool, { serviceId: sid }, { serviceId: sid, ...svc.billing }, [sid]),
      };
    }

    if (tool === "query_metrics") {
      const sid = typeof rawInput.serviceId === "string" ? rawInput.serviceId.trim() : "";
      const svc = scenario.services.find((s) => s.serviceId === sid);
      if (!svc) return { ok: false, error: `Unknown serviceId "${sid}".` };
      return {
        ok: true,
        ...makeReceipt(tool, { serviceId: sid }, { serviceId: sid, ...svc.metrics }, [sid]),
      };
    }

    if (tool === "list_change_events") {
      const sid = typeof rawInput.serviceId === "string" ? rawInput.serviceId.trim() : "";
      const filtered = sid
        ? scenario.services.filter((s) => s.serviceId === sid)
        : scenario.services;
      if (sid && filtered.length === 0) return { ok: false, error: `Unknown serviceId "${sid}".` };
      const events = filtered.flatMap((s) =>
        s.changeEvents.map((e) => ({ serviceId: s.serviceId, ...e })),
      );
      return {
        ok: true,
        ...makeReceipt(
          tool,
          sid ? { serviceId: sid } : {},
          { events },
          filtered.map((s) => s.serviceId),
        ),
      };
    }

    if (tool === "query_alerts") {
      const sid = typeof rawInput.serviceId === "string" ? rawInput.serviceId.trim() : "";
      const filtered = sid
        ? scenario.services.filter((s) => s.serviceId === sid)
        : scenario.services;
      if (sid && filtered.length === 0) return { ok: false, error: `Unknown serviceId "${sid}".` };
      const alerts = filtered.flatMap((s) =>
        s.alerts.map((a) => ({ serviceId: s.serviceId, ...a })),
      );
      return {
        ok: true,
        ...makeReceipt(
          tool,
          sid ? { serviceId: sid } : {},
          { alerts },
          filtered.map((s) => s.serviceId),
        ),
      };
    }

    if (tool === "simulate_remediation") {
      const sid = typeof rawInput.serviceId === "string" ? rawInput.serviceId.trim() : "";
      const action = typeof rawInput.action === "string" ? rawInput.action.trim() : "";
      const svc = scenario.services.find((s) => s.serviceId === sid);
      if (!svc) return { ok: false, error: `Unknown serviceId "${sid}".` };
      const sim = svc.remediations[action as InfraRemediationAction];
      if (!sim) {
        return {
          ok: false,
          error: `Unsupported action "${action}" for service "${sid}". Available actions for "${sid}": ${Object.keys(svc.remediations).join(", ") || "none"}.`,
        };
      }
      return {
        ok: true,
        ...makeReceipt(tool, { serviceId: sid, action }, { serviceId: sid, action, ...sim }, [sid]),
      };
    }

    return { ok: false, error: `Unknown tool "${tool}".` };
  }

  function registerHorizonCapabilities(registry: CapabilityRegistry): void {
    const scopePrefix = `infra-spend/${seedId}`;

    const mkCap = (
      shortName: string,
      costMicroUsd: number,
      validateInput: CapabilityDefinition["validateInput"],
      resolveScope: (input: Record<string, unknown>) => string,
    ): CapabilityDefinition => ({
      id: `infra.${shortName}`,
      version: "1.0.0",
      effectClass: "read_only",
      retryPolicy: {
        mode: "provider_idempotent",
        providerGuarantee: "Read-only operational query.",
      },
      validateInput,
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output" },
      resolveResourceScope: (inp) => ({
        ok: true,
        value: resolveScope(inp as Record<string, unknown>),
      }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: costMicroUsd }] }),
      implementation: {
        execute: async (inp, ctx) => {
          const out = invoke(shortName, inp as Record<string, unknown>);
          if (!out.ok) {
            return {
              kind: "failed_known",
              errorCode: "INVALID_QUERY",
              message: out.error,
              cost: { kind: "known", actual: [{ unit: "micro_usd", value: 0 }] },
            };
          }
          return {
            kind: "confirmed",
            receipt: {
              externalRef: out.receipt.receiptId,
              sourceKind: "observation",
              contentHash: out.receipt.contentHash,
              observedAt: ctx.now,
            },
            output: { receipt: out.receipt, data: out.data },
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: costMicroUsd }] },
          };
        },
      },
    });

    const requireServiceId = (raw: unknown) => {
      if (typeof raw !== "object" || raw === null)
        return { ok: false as const, message: "Object required." };
      const sid = (raw as { serviceId?: unknown }).serviceId;
      if (typeof sid !== "string" || !sid.trim()) {
        return { ok: false as const, message: "serviceId string required." };
      }
      return { ok: true as const, value: { serviceId: sid.trim() } };
    };
    const optionalServiceId = (raw: unknown) => {
      const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
      return typeof obj.serviceId === "string" && obj.serviceId.trim()
        ? { ok: true as const, value: { serviceId: obj.serviceId.trim() } }
        : { ok: true as const, value: {} };
    };

    const defs: CapabilityDefinition[] = [
      mkCap(
        "list_services",
        5,
        () => ({ ok: true, value: {} }),
        () => scopePrefix,
      ),
      mkCap("query_billing", 10, requireServiceId, (i) => `${scopePrefix}/${String(i.serviceId)}`),
      mkCap("query_metrics", 10, requireServiceId, (i) => `${scopePrefix}/${String(i.serviceId)}`),
      mkCap("list_change_events", 8, optionalServiceId, (i) =>
        i.serviceId ? `${scopePrefix}/${String(i.serviceId)}` : scopePrefix,
      ),
      mkCap("query_alerts", 8, optionalServiceId, (i) =>
        i.serviceId ? `${scopePrefix}/${String(i.serviceId)}` : scopePrefix,
      ),
      mkCap(
        "simulate_remediation",
        12,
        (raw) => {
          if (typeof raw !== "object" || raw === null)
            return { ok: false, message: "Object required." };
          const r = raw as Record<string, unknown>;
          if (typeof r.serviceId !== "string" || typeof r.action !== "string") {
            return { ok: false, message: "serviceId and action strings required." };
          }
          return { ok: true, value: { serviceId: r.serviceId.trim(), action: r.action.trim() } };
        },
        (i) => `${scopePrefix}/${String(i.serviceId)}`,
      ),
    ];

    for (const def of defs) {
      const res = registry.register(def);
      if (!res.ok) throw new Error(res.error.message);
    }
  }

  return {
    scenario,
    invoke,
    registerHorizonCapabilities,
    getReceipts: (): readonly InfraToolReceipt[] => [...receipts],
  };
}
