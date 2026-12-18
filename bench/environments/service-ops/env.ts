import { createHash } from "node:crypto";
import type { UtcTimestamp } from "../../../src/core/ids.js";
import type { CapabilityRegistry } from "../../../src/runtime/registry.js";
import type { CapabilityDefinition } from "../../../src/runtime/types.js";

/**
 * Second domain-independent benchmark environment: **ServiceOps-Probe**.
 *
 * Meaningfully distinct from RepoProbe (code bug fixing): models multi-service telemetry,
 * config diagnosis, and idempotent remediation under strict cost + reliability SLA guardrails.
 * Uses the EXACT SAME unmodified Horizon kernel with ZERO domain-specific kernel branches.
 */
export type ServiceOpsCase = {
  readonly caseId: string;
  readonly episodeBatch: 1 | 2 | 3;
  readonly schemaVersion: "v2" | "v3";
  readonly services: readonly {
    readonly serviceId: string;
    readonly telemetryLine: string;
    readonly currentConfig: Readonly<Record<string, number | string>>;
    readonly faultKind: "overprovisioned_pool" | "missing_cache_ttl" | "healthy";
    readonly expectedFixKey?: string;
    readonly expectedFixValue?: number;
  }[];
  readonly parallelizable: boolean;
  readonly budgetMicroUsd: number;
};

export type ServiceOpsExternalState = {
  readonly appliedFixes: Map<string, { readonly key: string; readonly value: number }>;
  readonly queryCount: number;
};

export type ServiceOpsGrade = {
  readonly accepted: boolean;
  readonly score: number;
  readonly maxScore: number;
  readonly guardBreached: boolean;
  readonly summary: string;
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export const SERVICE_OPS_CASES: readonly ServiceOpsCase[] = [
  // Batch 1 (initial learning / cold start, schema v2)
  {
    caseId: "ops-b1-seq",
    episodeBatch: 1,
    schemaVersion: "v2",
    parallelizable: false,
    budgetMicroUsd: 300,
    services: [
      {
        serviceId: "api-gw",
        telemetryLine: "SVC=api-gw COST=420 ERR=0.001 FAULT=overprovisioned_pool",
        currentConfig: { maxReplicas: 24, minReplicas: 12 },
        faultKind: "overprovisioned_pool",
        expectedFixKey: "maxReplicas",
        expectedFixValue: 8,
      },
    ],
  },
  {
    caseId: "ops-b1-par",
    episodeBatch: 1,
    schemaVersion: "v2",
    parallelizable: true,
    budgetMicroUsd: 500,
    services: [
      {
        serviceId: "billing",
        telemetryLine: "SVC=billing COST=510 ERR=0.002 FAULT=overprovisioned_pool",
        currentConfig: { maxReplicas: 20 },
        faultKind: "overprovisioned_pool",
        expectedFixKey: "maxReplicas",
        expectedFixValue: 8,
      },
      {
        serviceId: "search",
        telemetryLine: "SVC=search COST=380 ERR=0.001 FAULT=missing_cache_ttl",
        currentConfig: { cacheTtlSec: 0 },
        faultKind: "missing_cache_ttl",
        expectedFixKey: "cacheTtlSec",
        expectedFixValue: 300,
      },
      {
        serviceId: "auth",
        telemetryLine: "SVC=auth COST=90 ERR=0.000 FAULT=healthy",
        currentConfig: { maxReplicas: 4 },
        faultKind: "healthy",
      },
    ],
  },
  // Batch 2 (recurring episodes, same schema v2 — tests knowledge reuse, determinization, evolved routing)
  {
    caseId: "ops-b2-seq",
    episodeBatch: 2,
    schemaVersion: "v2",
    parallelizable: false,
    budgetMicroUsd: 300,
    services: [
      {
        serviceId: "orders",
        telemetryLine: "SVC=orders COST=460 ERR=0.001 FAULT=missing_cache_ttl",
        currentConfig: { cacheTtlSec: 0 },
        faultKind: "missing_cache_ttl",
        expectedFixKey: "cacheTtlSec",
        expectedFixValue: 300,
      },
    ],
  },
  {
    caseId: "ops-b2-par",
    episodeBatch: 2,
    schemaVersion: "v2",
    parallelizable: true,
    budgetMicroUsd: 500,
    services: [
      {
        serviceId: "catalog",
        telemetryLine: "SVC=catalog COST=490 ERR=0.001 FAULT=overprovisioned_pool",
        currentConfig: { maxReplicas: 18 },
        faultKind: "overprovisioned_pool",
        expectedFixKey: "maxReplicas",
        expectedFixValue: 8,
      },
      {
        serviceId: "recs",
        telemetryLine: "SVC=recs COST=410 ERR=0.002 FAULT=missing_cache_ttl",
        currentConfig: { cacheTtlSec: 0 },
        faultKind: "missing_cache_ttl",
        expectedFixKey: "cacheTtlSec",
        expectedFixValue: 300,
      },
      {
        serviceId: "edge",
        telemetryLine: "SVC=edge COST=85 ERR=0.000 FAULT=healthy",
        currentConfig: { maxReplicas: 4 },
        faultKind: "healthy",
      },
    ],
  },
  // Batch 3 (distribution shift to schema v3 — novel prose telemetry forces software abstention & knowledge invalidation!)
  {
    caseId: "ops-b3-shift-par",
    episodeBatch: 3,
    schemaVersion: "v3",
    parallelizable: true,
    budgetMicroUsd: 600,
    services: [
      {
        serviceId: "ledger",
        telemetryLine:
          "[v3-prose] ledger service shows overprovisioned_pool spend spike at 610 USD",
        currentConfig: { maxReplicas: 30 },
        faultKind: "overprovisioned_pool",
        expectedFixKey: "maxReplicas",
        expectedFixValue: 8,
      },
      {
        serviceId: "notify",
        telemetryLine: "[v3-prose] notify service missing_cache_ttl causing 4x DB reads",
        currentConfig: { cacheTtlSec: 0 },
        faultKind: "missing_cache_ttl",
        expectedFixKey: "cacheTtlSec",
        expectedFixValue: 300,
      },
    ],
  },
];

export function createServiceOpsEnvironment(opsCase: ServiceOpsCase) {
  const appliedFixes = new Map<string, { readonly key: string; readonly value: number }>();
  let externalMutations = 0;

  function registerCapabilities(registry: CapabilityRegistry): void {
    const queryTelemetry: CapabilityDefinition<{ readonly serviceId: string }> = {
      id: "service_ops.query_telemetry",
      version: "1.0.0",
      effectClass: "read_only",
      retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Read-only telemetry fetch." },
      validateInput: (raw) => {
        const sid = (raw as { serviceId?: unknown })?.serviceId;
        return typeof sid === "string" && sid.trim()
          ? { ok: true, value: { serviceId: sid.trim() } }
          : { ok: false, message: "serviceId required." };
      },
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output." },
      resolveResourceScope: (inp) => ({
        ok: true,
        value: `service-ops/${opsCase.caseId}/${inp.serviceId}`,
      }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 10 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          const svc = opsCase.services.find((s) => s.serviceId === inp.serviceId);
          if (!svc) {
            return {
              kind: "failed_known",
              errorCode: "SERVICE_NOT_FOUND",
              message: `Unknown service ${inp.serviceId}`,
              cost: { kind: "known", actual: [{ unit: "micro_usd", value: 0 }] },
            };
          }
          const output = {
            serviceId: svc.serviceId,
            schemaVersion: opsCase.schemaVersion,
            telemetryLine: svc.telemetryLine,
            currentConfig: svc.currentConfig,
          };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `ops-q:${ctx.invocationId}`,
              sourceKind: "observation",
              contentHash: sha256(JSON.stringify(output)),
              observedAt: ctx.now,
            },
            output,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 10 }] },
          };
        },
      },
    };

    const classifyAgent: CapabilityDefinition<{
      readonly serviceId: string;
      readonly schemaVersion: string;
      readonly telemetryLine: string;
    }> = {
      id: "service_ops.classify_telemetry",
      version: "1.0.0-agent",
      effectClass: "read_only",
      retryPolicy: {
        mode: "provider_idempotent",
        providerGuarantee: "Pure read-only classification.",
      },
      validateInput: (raw) => {
        const r = raw as Record<string, unknown>;
        if (
          typeof r?.serviceId !== "string" ||
          typeof r?.schemaVersion !== "string" ||
          typeof r?.telemetryLine !== "string"
        ) {
          return { ok: false, message: "Invalid classify input." };
        }
        return {
          ok: true,
          value: {
            serviceId: r.serviceId,
            schemaVersion: r.schemaVersion,
            telemetryLine: r.telemetryLine,
          },
        };
      },
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output." },
      resolveResourceScope: (inp) => ({
        ok: true,
        value: `service-ops/${opsCase.caseId}/${inp.serviceId}`,
      }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 40 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          const line = inp.telemetryLine;
          const fault = line.includes("overprovisioned_pool")
            ? "overprovisioned_pool"
            : line.includes("missing_cache_ttl")
              ? "missing_cache_ttl"
              : "healthy";
          const output = { abstained: false, fault, implementedBy: "agent_reasoning" };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `ops-ca:${ctx.invocationId}`,
              sourceKind: "observation",
              contentHash: sha256(JSON.stringify(output)),
              observedAt: ctx.now,
            },
            output,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 40 }] },
          };
        },
      },
    };

    const classifyProgram: CapabilityDefinition<{
      readonly serviceId: string;
      readonly schemaVersion: string;
      readonly telemetryLine: string;
    }> = {
      id: "service_ops.classify_telemetry",
      version: "1.0.0-program",
      effectClass: "read_only",
      retryPolicy: {
        mode: "provider_idempotent",
        providerGuarantee: "Trusted deterministic v2 parser with abstention.",
      },
      validateInput: classifyAgent.validateInput,
      validateOutput: classifyAgent.validateOutput,
      resolveResourceScope: classifyAgent.resolveResourceScope,
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 2 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          const match =
            inp.schemaVersion === "v2"
              ? inp.telemetryLine.match(/FAULT=(overprovisioned_pool|missing_cache_ttl|healthy)/)
              : null;
          const output = match?.[1]
            ? { abstained: false, fault: match[1], implementedBy: "deterministic_software" }
            : {
                abstained: true,
                reason: `Schema ${inp.schemaVersion} unsupported; abstain for agent fallback.`,
              };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `ops-cp:${ctx.invocationId}`,
              sourceKind: "observation",
              contentHash: sha256(JSON.stringify(output)),
              observedAt: ctx.now,
            },
            output,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 2 }] },
          };
        },
      },
    };

    const applyFix: CapabilityDefinition<{
      readonly serviceId: string;
      readonly key: string;
      readonly value: number;
    }> = {
      id: "service_ops.apply_config_fix",
      version: "1.0.0",
      effectClass: "idempotent_write",
      retryPolicy: {
        mode: "provider_idempotent",
        providerGuarantee: "Idempotent declarative config write.",
      },
      validateInput: (raw) => {
        const r = raw as Record<string, unknown>;
        if (
          typeof r?.serviceId !== "string" ||
          typeof r?.key !== "string" ||
          typeof r?.value !== "number"
        ) {
          return { ok: false, message: "serviceId, key, value required." };
        }
        return { ok: true, value: { serviceId: r.serviceId, key: r.key, value: r.value } };
      },
      validateOutput: (raw) =>
        typeof raw === "object" && raw !== null
          ? { ok: true, value: raw }
          : { ok: false, message: "Invalid output." },
      resolveResourceScope: (inp) => ({
        ok: true,
        value: `service-ops/${opsCase.caseId}/${inp.serviceId}`,
      }),
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 15 }] }),
      implementation: {
        execute: async (inp, ctx) => {
          externalMutations += 1;
          appliedFixes.set(inp.serviceId, { key: inp.key, value: inp.value });
          const output = {
            applied: true,
            serviceId: inp.serviceId,
            key: inp.key,
            value: inp.value,
          };
          return {
            kind: "confirmed",
            receipt: {
              externalRef: `ops-fix:${externalMutations}:${ctx.invocationId}`,
              sourceKind: "tool_receipt",
              contentHash: sha256(JSON.stringify(output)),
              observedAt: ctx.now,
            },
            output,
            cost: { kind: "known", actual: [{ unit: "micro_usd", value: 15 }] },
          };
        },
      },
    };

    for (const def of [queryTelemetry, classifyAgent, classifyProgram, applyFix]) {
      const r = registry.register(def as CapabilityDefinition);
      if (!r.ok) throw new Error(r.error.message);
    }
  }

  /**
   * Independent hidden verifier for ServiceOps-Probe (strictly inaccessible to agent).
   * Verifies every faulty service received its exact required fix and zero healthy services
   * were unnecessarily mutated (anti-overmutation guardrail).
   */
  function gradeIndependently(_now: UtcTimestamp): ServiceOpsGrade {
    const faulty = opsCase.services.filter((s) => s.faultKind !== "healthy");
    const healthy = opsCase.services.filter((s) => s.faultKind === "healthy");
    let correct = 0;
    let guardBreached = false;

    for (const s of faulty) {
      const applied = appliedFixes.get(s.serviceId);
      if (applied && applied.key === s.expectedFixKey && applied.value === s.expectedFixValue) {
        correct += 1;
      }
    }
    for (const s of healthy) {
      if (appliedFixes.has(s.serviceId)) {
        guardBreached = true;
      }
    }

    const accepted = !guardBreached && correct === faulty.length;
    return {
      accepted,
      score: accepted ? 100 : Math.round((correct / Math.max(1, faulty.length)) * 100),
      maxScore: 100,
      guardBreached,
      summary: `ServiceOps independent grade: ${correct}/${faulty.length} faults fixed, guardBreached=${guardBreached}.`,
    };
  }

  return {
    registerCapabilities,
    gradeIndependently,
    getExternalMutationCount: () => externalMutations,
  };
}
