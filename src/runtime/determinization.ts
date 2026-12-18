import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { GoalId, PrincipalId, UtcTimestamp } from "../core/ids.js";
import type { CallerContext } from "../core/types.js";
import type { CapabilityRegistry } from "./registry.js";
import type { OperationalStore } from "./store.js";
import type { CapabilityDefinition } from "./types.js";

export type ProgressiveCapabilityStage =
  | "ephemeral_utility"
  | "validated_goal_local"
  | "institutional_capability";

export type ImplementationKind = "agent_reasoning" | "trusted_deterministic_software";

export type ProgressiveCapabilityRecord = {
  readonly capabilityId: string;
  readonly version: string;
  readonly stage: ProgressiveCapabilityStage;
  readonly implementationKind: ImplementationKind;
  readonly goalId?: GoalId;
  readonly applicability: Readonly<Record<string, string>>;
  readonly promotedBy?: PrincipalId;
  readonly createdAt: UtcTimestamp;
  readonly updatedAt: UtcTimestamp;
};

export type ActiveCapabilityPointer = {
  readonly capabilityId: string;
  readonly activeVersion: string;
  readonly previousVersion?: string;
  readonly switchedBy: PrincipalId;
  readonly switchedAt: UtcTimestamp;
  readonly reason: string;
};

export type ProgressiveLifecycleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function rowToRecord(row: Record<string, unknown>): ProgressiveCapabilityRecord {
  return {
    capabilityId: String(row.capability_id),
    version: String(row.version),
    stage: row.stage as ProgressiveCapabilityStage,
    implementationKind: row.implementation_kind as ImplementationKind,
    ...(row.goal_id !== null ? { goalId: row.goal_id as GoalId } : {}),
    applicability: JSON.parse(String(row.applicability_json)) as Record<string, string>,
    ...(row.promoted_by !== null ? { promotedBy: row.promoted_by as PrincipalId } : {}),
    createdAt: row.created_at as UtcTimestamp,
    updatedAt: row.updated_at as UtcTimestamp,
  };
}

export type ProgressiveCapabilityCatalog = {
  readonly registerEphemeralUtility: (params: {
    readonly capabilityId: string;
    readonly version: string;
    readonly implementationKind: ImplementationKind;
    readonly goalId: GoalId;
    readonly applicability: Readonly<Record<string, string>>;
    readonly now: UtcTimestamp;
  }) => Promise<ProgressiveLifecycleResult<ProgressiveCapabilityRecord>>;
  readonly promoteToValidatedGoalLocal: (params: {
    readonly capabilityId: string;
    readonly version: string;
    readonly devPassRate: number;
    readonly now: UtcTimestamp;
  }) => Promise<ProgressiveLifecycleResult<ProgressiveCapabilityRecord>>;
  readonly promoteToInstitutional: (params: {
    readonly caller: CallerContext;
    readonly capabilityId: string;
    readonly version: string;
    readonly heldOutPassRate: number;
    readonly minHeldOutPassRate?: number;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<
    ProgressiveLifecycleResult<{
      readonly record: ProgressiveCapabilityRecord;
      readonly pointer: ActiveCapabilityPointer;
    }>
  >;
  readonly rollbackActiveVersion: (params: {
    readonly caller: CallerContext;
    readonly capabilityId: string;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<ProgressiveLifecycleResult<ActiveCapabilityPointer>>;
  readonly getActivePointer: (capabilityId: string) => ActiveCapabilityPointer | undefined;
  readonly getRecord: (
    capabilityId: string,
    version: string,
  ) => ProgressiveCapabilityRecord | undefined;
};

/**
 * Manages the 3-stage progressive capability lifecycle in SQLite:
 *   1. ephemeral_utility -> 2. validated_goal_local -> 3. institutional_capability
 * with protected evaluator/owner promotion (I14) and atomic active-pointer rollback.
 */
export function createSqliteProgressiveCatalog(params: {
  readonly store: OperationalStore;
  readonly db: DatabaseSync;
}): ProgressiveCapabilityCatalog {
  const { store, db } = params;

  function getRecord(
    capabilityId: string,
    version: string,
  ): ProgressiveCapabilityRecord | undefined {
    const row = db
      .prepare("SELECT * FROM progressive_capabilities WHERE capability_id = ? AND version = ?")
      .get(capabilityId, version) as Record<string, unknown> | undefined;
    return row ? rowToRecord(row) : undefined;
  }

  function getActivePointer(capabilityId: string): ActiveCapabilityPointer | undefined {
    const row = db
      .prepare("SELECT * FROM capability_active_pointers WHERE capability_id = ?")
      .get(capabilityId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      capabilityId: String(row.capability_id),
      activeVersion: String(row.active_version),
      ...(row.previous_version !== null ? { previousVersion: String(row.previous_version) } : {}),
      switchedBy: row.switched_by as PrincipalId,
      switchedAt: row.switched_at as UtcTimestamp,
      reason: String(row.reason),
    };
  }

  return {
    registerEphemeralUtility: (p) =>
      store.runSerialized<ProgressiveLifecycleResult<ProgressiveCapabilityRecord>>(() => {
        if (getRecord(p.capabilityId, p.version)) {
          return {
            ok: false,
            code: "ALREADY_EXISTS",
            message: `Capability "${p.capabilityId}@${p.version}" is already registered.`,
          };
        }
        db.prepare(`
          INSERT INTO progressive_capabilities (
            capability_id, version, stage, implementation_kind, goal_id, applicability_json, created_at, updated_at
          ) VALUES (?, ?, 'ephemeral_utility', ?, ?, ?, ?, ?)
        `).run(
          p.capabilityId,
          p.version,
          p.implementationKind,
          p.goalId,
          JSON.stringify(p.applicability),
          p.now,
          p.now,
        );
        const rec = getRecord(p.capabilityId, p.version);
        if (!rec) return { ok: false, code: "NOT_FOUND", message: "Inserted record missing." };
        return { ok: true, value: rec };
      }),

    promoteToValidatedGoalLocal: (p) =>
      store.runSerialized<ProgressiveLifecycleResult<ProgressiveCapabilityRecord>>(() => {
        const rec = getRecord(p.capabilityId, p.version);
        if (!rec) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Capability "${p.capabilityId}@${p.version}" not found.`,
          };
        }
        if (rec.stage !== "ephemeral_utility") {
          return {
            ok: false,
            code: "INVALID_TRANSITION",
            message: `Expected ephemeral_utility before validated_goal_local; got "${rec.stage}".`,
          };
        }
        if (p.devPassRate < 1.0) {
          return {
            ok: false,
            code: "VALIDATION_FAILED",
            message: `Development validation pass rate ${p.devPassRate} below required 1.0.`,
          };
        }
        db.prepare(
          "UPDATE progressive_capabilities SET stage = 'validated_goal_local', updated_at = ? WHERE capability_id = ? AND version = ?",
        ).run(p.now, p.capabilityId, p.version);
        const updated = getRecord(p.capabilityId, p.version);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Record missing." };
        return { ok: true, value: updated };
      }),

    promoteToInstitutional: (p) =>
      store.runSerialized(() => {
        if (p.caller.principalKind !== "evaluator" && p.caller.principalKind !== "human_owner") {
          return {
            ok: false,
            code: "UNAUTHORIZED_PRINCIPAL",
            message: `Principal kind "${p.caller.principalKind}" cannot promote an institutional capability.`,
          };
        }
        const rec = getRecord(p.capabilityId, p.version);
        if (!rec) {
          return {
            ok: false,
            code: "NOT_FOUND",
            message: `Capability "${p.capabilityId}@${p.version}" not found.`,
          };
        }
        if (rec.stage !== "validated_goal_local") {
          return {
            ok: false,
            code: "INVALID_TRANSITION",
            message: `Must be validated_goal_local before institutional promotion; got "${rec.stage}".`,
          };
        }
        const threshold = p.minHeldOutPassRate ?? 0.95;
        if (p.heldOutPassRate < threshold) {
          return {
            ok: false,
            code: "PROMOTION_GATE_REJECTED",
            message: `Held-out pass rate ${p.heldOutPassRate} below required threshold ${threshold}.`,
          };
        }

        const currentPointer = getActivePointer(p.capabilityId);
        db.prepare(
          "UPDATE progressive_capabilities SET stage = 'institutional_capability', promoted_by = ?, updated_at = ? WHERE capability_id = ? AND version = ?",
        ).run(p.caller.principalId, p.now, p.capabilityId, p.version);

        db.prepare(`
          INSERT INTO capability_active_pointers (
            capability_id, active_version, previous_version, switched_by, switched_at, reason
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(capability_id) DO UPDATE SET
            previous_version = capability_active_pointers.active_version,
            active_version = excluded.active_version,
            switched_by = excluded.switched_by,
            switched_at = excluded.switched_at,
            reason = excluded.reason
        `).run(
          p.capabilityId,
          p.version,
          currentPointer?.activeVersion ?? null,
          p.caller.principalId,
          p.now,
          p.reason,
        );

        const updated = getRecord(p.capabilityId, p.version);
        const pointer = getActivePointer(p.capabilityId);
        if (!updated || !pointer) {
          return { ok: false, code: "NOT_FOUND", message: "Promoted record or pointer missing." };
        }
        return { ok: true, value: { record: updated, pointer } };
      }),

    rollbackActiveVersion: (p) =>
      store.runSerialized<ProgressiveLifecycleResult<ActiveCapabilityPointer>>(() => {
        if (p.caller.principalKind !== "evaluator" && p.caller.principalKind !== "human_owner") {
          return {
            ok: false,
            code: "UNAUTHORIZED_PRINCIPAL",
            message: `Principal kind "${p.caller.principalKind}" cannot roll back capability pointers.`,
          };
        }
        const ptr = getActivePointer(p.capabilityId);
        if (!ptr || !ptr.previousVersion) {
          return {
            ok: false,
            code: "INVALID_TRANSITION",
            message: `No previous active version recorded for "${p.capabilityId}".`,
          };
        }
        db.prepare(`
          UPDATE capability_active_pointers
          SET active_version = ?, previous_version = ?, switched_by = ?, switched_at = ?, reason = ?
          WHERE capability_id = ?
        `).run(
          ptr.previousVersion,
          ptr.activeVersion,
          p.caller.principalId,
          p.now,
          p.reason,
          p.capabilityId,
        );
        const rolled = getActivePointer(p.capabilityId);
        if (!rolled) return { ok: false, code: "NOT_FOUND", message: "Pointer missing." };
        return { ok: true, value: rolled };
      }),

    getActivePointer,
    getRecord,
  };
}

export type LogClassifyInput = {
  readonly service: string;
  readonly formatVersion: string;
  readonly logLine: string;
};

export type LogClassifyOutput =
  | {
      readonly abstained: false;
      readonly category: "timeout" | "auth_error" | "ok";
      readonly latencyMs: number;
      readonly implementedBy: "deterministic_software" | "agent_reasoning";
    }
  | {
      readonly abstained: true;
      readonly reason: string;
      readonly implementedBy: "deterministic_software";
    };

function validateLogClassifyInput(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false as const, message: "Input must be an object." };
  }
  const r = raw as Record<string, unknown>;
  if (
    typeof r.service !== "string" ||
    !r.service.trim() ||
    typeof r.formatVersion !== "string" ||
    !r.formatVersion.trim() ||
    typeof r.logLine !== "string" ||
    !r.logLine.trim()
  ) {
    return {
      ok: false as const,
      message: "service, formatVersion, and logLine must be non-empty strings.",
    };
  }
  return {
    ok: true as const,
    value: {
      service: r.service.trim(),
      formatVersion: r.formatVersion.trim(),
      logLine: r.logLine.trim(),
    },
  };
}

function validateLogClassifyOutput(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false as const, message: "Output must be an object." };
  }
  const r = raw as Record<string, unknown>;
  if (r.abstained === true && typeof r.reason === "string") {
    return { ok: true as const, value: raw as LogClassifyOutput };
  }
  if (
    r.abstained === false &&
    (r.category === "timeout" || r.category === "auth_error" || r.category === "ok") &&
    typeof r.latencyMs === "number" &&
    Number.isFinite(r.latencyMs)
  ) {
    return { ok: true as const, value: raw as LogClassifyOutput };
  }
  return { ok: false as const, message: "Malformed LogClassifyOutput payload." };
}

/**
 * Registers interchangeable implementations of the SAME logical capability
 * (`diagnostics.classify_log`) under one protected capability contract:
 *  - `1.0.0-agent`: Agent-reasoning implementation (higher per-call cost: 50 micro_usd, handles novel formats).
 *  - `1.0.0-program`: Trusted deterministic software adapter (low cost: 2 micro_usd, strict applicability
 *    predicate for `formatVersion=v2`, abstains cleanly on unfamiliar inputs for agent fallback).
 *  - `2.0.0-program-bad` (optional): Regression version producing malformed output for rollback testing.
 *
 * NOTE: The trusted software adapter demonstrates capability interchangeability under unavailable
 * OS isolation; it is NOT untrusted generated-code sandboxing (which fails closed in `code-mode-guard.ts`).
 */
export function registerInterchangeableClassifyCapabilities(
  registry: CapabilityRegistry,
  options?: { readonly includeFaultyV2?: boolean },
): void {
  const resolveScope = (input: LogClassifyInput) =>
    input.service.includes("..") || input.service.includes("/")
      ? { ok: false as const, message: `Invalid service scope: ${input.service}` }
      : { ok: true as const, value: `diagnostics/${input.service}` };

  const agentCap: CapabilityDefinition<LogClassifyInput, LogClassifyOutput> = {
    id: "diagnostics.classify_log",
    version: "1.0.0-agent",
    effectClass: "read_only",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee: "Pure read-only classification.",
    },
    validateInput: validateLogClassifyInput,
    validateOutput: validateLogClassifyOutput,
    resolveResourceScope: resolveScope,
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 50 }] }),
    implementation: {
      execute: async (input, ctx) => {
        const lower = input.logLine.toLowerCase();
        const category =
          lower.includes("timeout") || lower.includes("504") || lower.includes("deadline")
            ? "timeout"
            : lower.includes("401") ||
                lower.includes("403") ||
                lower.includes("sig_fail") ||
                lower.includes("unauthorized")
              ? "auth_error"
              : "ok";
        const latMatch = input.logLine.match(/(\d+)\s*ms/i) ?? input.logLine.match(/LAT=(\d+)/);
        const latencyMs = latMatch?.[1] ? Number.parseInt(latMatch[1], 10) : 0;
        const output: LogClassifyOutput = {
          abstained: false,
          category,
          latencyMs,
          implementedBy: "agent_reasoning",
        };
        return {
          kind: "confirmed",
          receipt: {
            externalRef: `classify-agent:${ctx.invocationId}`,
            sourceKind: "observation",
            contentHash: sha256(JSON.stringify(output)),
            observedAt: ctx.now,
          },
          output,
          cost: { kind: "known", actual: [{ unit: "micro_usd", value: 50 }] },
        };
      },
    },
  };

  const programCap: CapabilityDefinition<LogClassifyInput, LogClassifyOutput> = {
    id: "diagnostics.classify_log",
    version: "1.0.0-program",
    effectClass: "read_only",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee: "Deterministic pure trusted software parser with explicit abstention.",
    },
    validateInput: validateLogClassifyInput,
    validateOutput: validateLogClassifyOutput,
    resolveResourceScope: resolveScope,
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 2 }] }),
    implementation: {
      execute: async (input, ctx) => {
        // Explicit applicability check: ONLY handles structured formatVersion === "v2"!
        const match =
          input.formatVersion === "v2" ? input.logLine.match(/^CODE=(\d+)\s+LAT=(\d+)$/) : null;
        const output: LogClassifyOutput = !match
          ? {
              abstained: true,
              reason: `Unfamiliar input format (version=${input.formatVersion}); abstain for agent fallback.`,
              implementedBy: "deterministic_software",
            }
          : {
              abstained: false,
              category:
                match[1] === "504"
                  ? "timeout"
                  : match[1] === "401" || match[1] === "403"
                    ? "auth_error"
                    : "ok",
              latencyMs: Number.parseInt(match[2] ?? "0", 10),
              implementedBy: "deterministic_software",
            };
        return {
          kind: "confirmed",
          receipt: {
            externalRef: `classify-prog:${ctx.invocationId}`,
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

  const defs: CapabilityDefinition<LogClassifyInput, LogClassifyOutput>[] = [agentCap, programCap];

  if (options?.includeFaultyV2) {
    defs.push({
      id: "diagnostics.classify_log",
      version: "2.0.0-program-bad",
      effectClass: "read_only",
      retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Faulty test version." },
      validateInput: validateLogClassifyInput,
      validateOutput: validateLogClassifyOutput,
      resolveResourceScope: resolveScope,
      upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 2 }] }),
      implementation: {
        execute: async (_input, ctx) => ({
          kind: "confirmed",
          receipt: {
            externalRef: `classify-bad:${ctx.invocationId}`,
            sourceKind: "observation",
            contentHash: sha256("malformed"),
            observedAt: ctx.now,
          },
          output: { corrupted: true },
          cost: { kind: "known", actual: [{ unit: "micro_usd", value: 2 }] },
        }),
      },
    });
  }

  for (const def of defs) {
    const res = registry.register(def);
    if (!res.ok) throw new Error(res.error.message);
  }
}
