import { createHash } from "node:crypto";
import { createResourceAmount } from "../core/amounts.js";
import {
  type GoalId,
  type GrantId,
  type InvocationId,
  type OperationId,
  type PrincipalId,
  type ReservationId,
  type UtcTimestamp,
  parseInvocationId,
  parseOperationId,
  parseReservationId,
} from "../core/ids.js";
import { RESERVED_AUTHORITY_FIELDS, validateNoSpoofedAuthorityFields } from "../core/validators.js";
import { operationKey } from "../kernel/state.js";
import type { CapabilityRegistry } from "./registry.js";
import type { InMemoryKernelStore } from "./store.js";
import type {
  CapabilityMetadata,
  CapabilityRef,
  DeniedRequestRecord,
  GatewayErrorCode,
  GatewayResult,
  InvocationTraceRecord,
  SubmitInvocationSuccess,
  TrustedExecutionContext,
} from "./types.js";

const ALLOWED_REQUEST_KEYS = new Set(["capability", "input", "operationId"]);
const ALLOWED_CAPABILITY_REF_KEYS = new Set(["id", "version"]);

const PROTECTED_REQUEST_FIELDS = new Set<string>([
  ...RESERVED_AUTHORITY_FIELDS,
  "caller",
  "principalId",
  "goalId",
  "grantId",
  "effectClass",
  "resourceScope",
  "estimatedCost",
  "reservedCost",
  "now",
  "clock",
  "executorId",
  "credentials",
  "apiKey",
  "secret",
  "token",
  "headers",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function fingerprintNormalizedInput(normalized: unknown): string {
  return createHash("sha256").update(canonicalJson(normalized), "utf8").digest("hex");
}

export type SemanticOperationBinding = {
  readonly goalId: GoalId;
  readonly principalId: PrincipalId;
  readonly grantId: GrantId;
  readonly operationId: OperationId;
  readonly invocationId: InvocationId;
  readonly capabilityId: string;
  readonly capabilityVersion: string;
  readonly normalizedInput: unknown;
  readonly inputFingerprint: string;
  readonly resourceScope: string;
};

export type GatewayInternalHandle = {
  readonly getBindingByInvocationId: (
    invocationId: InvocationId,
  ) => SemanticOperationBinding | undefined;
  readonly getTraceRecord: (invocationId: InvocationId) => InvocationTraceRecord | undefined;
  readonly updateTraceRecord: (
    invocationId: InvocationId,
    updater: (current: InvocationTraceRecord) => InvocationTraceRecord,
  ) => InvocationTraceRecord | undefined;
};

export type ScopedCallerGateway = {
  readonly submitInvocation: (
    rawRequest: unknown,
  ) => Promise<GatewayResult<SubmitInvocationSuccess>>;
  readonly getInvocationTrace: (invocationId: InvocationId) => GatewayResult<InvocationTraceRecord>;
  readonly getDeniedRequests: () => readonly DeniedRequestRecord[];
  readonly listCapabilities: () => readonly CapabilityMetadata[];
};

export type CapabilityGateway = {
  readonly submitInvocation: (
    ctx: TrustedExecutionContext,
    rawRequest: unknown,
  ) => Promise<GatewayResult<SubmitInvocationSuccess>>;
  readonly getInvocationTrace: (
    ctx: TrustedExecutionContext,
    invocationId: InvocationId,
  ) => GatewayResult<InvocationTraceRecord>;
  readonly getDeniedRequests: (ctx: TrustedExecutionContext) => readonly DeniedRequestRecord[];
  readonly listCapabilities: () => readonly CapabilityMetadata[];
  readonly bindCaller: (ctx: TrustedExecutionContext) => ScopedCallerGateway;
  readonly internal: GatewayInternalHandle;
};

export type CreateCapabilityGatewayOptions = {
  readonly store: InMemoryKernelStore;
  readonly registry: CapabilityRegistry;
  readonly clock: () => UtcTimestamp;
  readonly nextIds?: () => {
    readonly invocationId: InvocationId;
    readonly reservationId: ReservationId;
  };
};

export function createCapabilityGateway(
  options: CreateCapabilityGatewayOptions,
): CapabilityGateway {
  const { store, registry, clock } = options;
  let seq = 0;
  const nextIds =
    options.nextIds ??
    (() => {
      seq += 1;
      const invocationId = parseInvocationId(`inv-gw-${seq}`);
      const reservationId = parseReservationId(`res-gw-${seq}`);
      if (!invocationId || !reservationId) {
        throw new Error("Failed to generate valid invocation/reservation IDs.");
      }
      return { invocationId, reservationId };
    });

  const bindingsByOpKey = new Map<string, SemanticOperationBinding>();
  const bindingsByInvocationId = new Map<InvocationId, SemanticOperationBinding>();
  const traces = new Map<InvocationId, InvocationTraceRecord>();
  const deniedRequests: DeniedRequestRecord[] = [];

  function deny(
    ctx: TrustedExecutionContext,
    code: GatewayErrorCode,
    message: string,
    meta?: { readonly operationId?: string; readonly capability?: CapabilityRef },
  ): GatewayResult<never> {
    deniedRequests.push({
      goalId: ctx.goalId,
      principalId: ctx.caller.principalId,
      ...(meta?.operationId ? { operationId: meta.operationId } : {}),
      ...(meta?.capability ? { capability: meta.capability } : {}),
      code,
      message,
      at: clock(),
    });
    return { ok: false, error: { code, message } };
  }

  function validateEnvelope(rawRequest: unknown): GatewayResult<{
    readonly capability: CapabilityRef;
    readonly input: unknown;
    readonly operationId: OperationId;
  }> {
    if (!isPlainRecord(rawRequest)) {
      return {
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: "Invocation request must be a plain JSON object.",
        },
      };
    }

    for (const key of Object.keys(rawRequest)) {
      if (!ALLOWED_REQUEST_KEYS.has(key)) {
        const isProtected = PROTECTED_REQUEST_FIELDS.has(key);
        return {
          ok: false,
          error: {
            code: isProtected ? "SPOOFED_AUTHORITY_FIELD" : "INVALID_INPUT",
            message: isProtected
              ? `Untrusted invocation request may not specify protected field "${key}".`
              : `Unexpected field "${key}" on invocation request.`,
          },
        };
      }
    }

    if (!isPlainRecord(rawRequest.capability)) {
      return {
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: "capability must be an object with id and version.",
        },
      };
    }
    for (const key of Object.keys(rawRequest.capability)) {
      if (!ALLOWED_CAPABILITY_REF_KEYS.has(key)) {
        return {
          ok: false,
          error: {
            code: PROTECTED_REQUEST_FIELDS.has(key) ? "SPOOFED_AUTHORITY_FIELD" : "INVALID_INPUT",
            message: `Unexpected field "${key}" on capability reference.`,
          },
        };
      }
    }
    const rawId = rawRequest.capability.id;
    const rawVersion = rawRequest.capability.version;
    if (
      typeof rawId !== "string" ||
      !rawId.trim() ||
      typeof rawVersion !== "string" ||
      !rawVersion.trim()
    ) {
      return {
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: "capability.id and capability.version must be non-empty strings.",
        },
      };
    }

    const operationId = parseOperationId(rawRequest.operationId);
    if (!operationId) {
      return {
        ok: false,
        error: { code: "INVALID_ID", message: "Invalid or missing semantic operationId." },
      };
    }

    if (isPlainRecord(rawRequest.input)) {
      const spoofInInput = validateNoSpoofedAuthorityFields(rawRequest.input);
      if (!spoofInInput.ok) {
        return { ok: false, error: spoofInInput.error };
      }
    }

    return {
      ok: true,
      value: {
        capability: { id: rawId.trim(), version: rawVersion.trim() },
        input: rawRequest.input,
        operationId,
      },
    };
  }

  async function submitInvocation(
    ctx: TrustedExecutionContext,
    rawRequest: unknown,
  ): Promise<GatewayResult<SubmitInvocationSuccess>> {
    // Steps 1-2: Validate untrusted request envelope (deterministic, side-effect-free).
    const envelope = validateEnvelope(rawRequest);
    if (!envelope.ok) {
      return deny(ctx, envelope.error.code, envelope.error.message);
    }
    const { capability, input, operationId } = envelope.value;
    const meta = { operationId, capability };

    // Step 3: Resolve exact pinned capability definition from registry.
    const resolvedDef = registry.resolve(capability.id, capability.version);
    if (!resolvedDef.ok) {
      return deny(ctx, resolvedDef.error.code, resolvedDef.error.message, meta);
    }
    const def = resolvedDef.value;

    // Step 4: Validate and normalize capability input.
    const validatedInput = def.validateInput(input);
    if (!validatedInput.ok) {
      return deny(ctx, "INVALID_INPUT", validatedInput.message, meta);
    }
    const normalizedInput = validatedInput.value;
    const inputFingerprint = fingerprintNormalizedInput(normalizedInput);

    // Step 5: Derive required resource scope from normalized input (never caller-controlled).
    const derivedScope = def.resolveResourceScope(normalizedInput);
    if (!derivedScope.ok) {
      return deny(ctx, "SCOPE_DENIED", derivedScope.message, meta);
    }
    const resourceScope = derivedScope.value;

    // Step 6: Effect classification is strictly registry-controlled.
    const effectClass = def.effectClass;

    // Step 7: Determine defensible upper-bound reservation from trusted capability config.
    const costBoundResult = def.upperBoundCost(normalizedInput);
    if (!costBoundResult.ok || costBoundResult.value.length === 0) {
      return deny(
        ctx,
        "COST_BOUND_MISSING",
        costBoundResult.ok
          ? `Capability "${def.id}@${def.version}" declared no upper-bound cost.`
          : costBoundResult.message,
        meta,
      );
    }
    if (costBoundResult.value.length > 1) {
      return deny(
        ctx,
        "INVALID_INPUT",
        `Capability "${def.id}@${def.version}" declared ${costBoundResult.value.length} cost units; Phase 1 kernel supports 1 primary reservation unit per invocation.`,
        meta,
      );
    }
    const primaryCostRaw = costBoundResult.value[0];
    if (!primaryCostRaw) {
      return deny(ctx, "COST_BOUND_MISSING", "Missing upper-bound cost entry.", meta);
    }
    const checkedCost = createResourceAmount(primaryCostRaw.unit, primaryCostRaw.value);
    if (!checkedCost.ok) {
      return deny(ctx, checkedCost.error.code, checkedCost.error.message, meta);
    }
    const estimatedCost = checkedCost.value;

    // Steps 8-11: Check semantic operation deduplication & submit RequestInvocation atomically.
    const opKey = operationKey(ctx.goalId, operationId);
    return store.runSerialized<GatewayResult<SubmitInvocationSuccess>>(() => {
      const existing = bindingsByOpKey.get(opKey);
      if (existing) {
        if (
          ctx.caller.principalKind !== "human_owner" &&
          existing.principalId !== ctx.caller.principalId
        ) {
          return deny(
            ctx,
            "UNAUTHORIZED_PRINCIPAL",
            `Operation "${operationId}" belongs to a different principal.`,
            meta,
          );
        }
        const equivalent =
          existing.capabilityId === def.id &&
          existing.capabilityVersion === def.version &&
          existing.inputFingerprint === inputFingerprint &&
          existing.resourceScope === resourceScope &&
          existing.grantId === ctx.grantId;
        if (!equivalent) {
          return deny(
            ctx,
            "OPERATION_CONFLICT",
            `Operation "${operationId}" conflicts with previously bound capability, version, input, scope, or grant.`,
            meta,
          );
        }
        const intent = store.getAcceptedIntent(existing.invocationId);
        const trace = traces.get(existing.invocationId);
        if (!intent || !trace) {
          return deny(
            ctx,
            "NOT_FOUND",
            `Bound invocation "${existing.invocationId}" is missing accepted intent or trace.`,
            meta,
          );
        }
        return {
          ok: true,
          value: {
            invocationId: existing.invocationId,
            deduplicated: true,
            intent,
            trace,
          },
        };
      }

      const now = clock();
      const { invocationId, reservationId } = nextIds();
      const kernelResult = store.applyCommand({
        kind: "RequestInvocation",
        caller: ctx.caller,
        now,
        invocationId,
        reservationId,
        operationId,
        goalId: ctx.goalId,
        grantId: ctx.grantId,
        capabilityName: def.id,
        capabilityVersion: def.version,
        resourceScope,
        effectClass,
        estimatedCost,
      });

      if (!kernelResult.ok) {
        return deny(ctx, kernelResult.error.code, kernelResult.error.message, meta);
      }

      const intent = kernelResult.value.intents[0];
      if (!intent) {
        return deny(
          ctx,
          "INVALID_TRANSITION",
          "Kernel accepted invocation without emitting intent.",
          meta,
        );
      }

      const binding: SemanticOperationBinding = {
        goalId: ctx.goalId,
        principalId: ctx.caller.principalId,
        grantId: ctx.grantId,
        operationId,
        invocationId,
        capabilityId: def.id,
        capabilityVersion: def.version,
        normalizedInput,
        inputFingerprint,
        resourceScope,
      };
      const trace: InvocationTraceRecord = {
        invocationId,
        operationId,
        goalId: ctx.goalId,
        principalId: ctx.caller.principalId,
        grantId: ctx.grantId,
        reservationId,
        capabilityId: def.id,
        capabilityVersion: def.version,
        inputFingerprint,
        resourceScope,
        effectClass,
        reservedCost: estimatedCost,
        authorizedAt: now,
        outputValidation: { status: "not_applicable" },
        reconciliationHistory: [],
      };

      bindingsByOpKey.set(opKey, binding);
      bindingsByInvocationId.set(invocationId, binding);
      traces.set(invocationId, trace);

      return {
        ok: true,
        value: {
          invocationId,
          deduplicated: false,
          intent,
          trace,
        },
      };
    });
  }

  function getInvocationTrace(
    ctx: TrustedExecutionContext,
    invocationId: InvocationId,
  ): GatewayResult<InvocationTraceRecord> {
    const trace = traces.get(invocationId);
    if (!trace) {
      return {
        ok: false,
        error: { code: "NOT_FOUND", message: `Invocation "${invocationId}" not found.` },
      };
    }
    if (trace.goalId !== ctx.goalId) {
      return {
        ok: false,
        error: {
          code: "UNAUTHORIZED_PRINCIPAL",
          message: `Invocation "${invocationId}" does not belong to goal "${ctx.goalId}".`,
        },
      };
    }
    if (
      ctx.caller.principalKind !== "human_owner" &&
      trace.principalId !== ctx.caller.principalId
    ) {
      return {
        ok: false,
        error: {
          code: "UNAUTHORIZED_PRINCIPAL",
          message: `Principal "${ctx.caller.principalId}" is not authorized to read invocation "${invocationId}".`,
        },
      };
    }
    return { ok: true, value: trace };
  }

  function getDeniedRequests(ctx: TrustedExecutionContext): readonly DeniedRequestRecord[] {
    return deniedRequests.filter(
      (entry) =>
        entry.goalId === ctx.goalId &&
        (ctx.caller.principalKind === "human_owner" ||
          entry.principalId === ctx.caller.principalId),
    );
  }

  function bindCaller(ctx: TrustedExecutionContext): ScopedCallerGateway {
    return {
      submitInvocation: (rawRequest) => submitInvocation(ctx, rawRequest),
      getInvocationTrace: (invocationId) => getInvocationTrace(ctx, invocationId),
      getDeniedRequests: () => getDeniedRequests(ctx),
      listCapabilities: () => registry.listMetadata(),
    };
  }

  const internal: GatewayInternalHandle = {
    getBindingByInvocationId: (invocationId) => bindingsByInvocationId.get(invocationId),
    getTraceRecord: (invocationId) => traces.get(invocationId),
    updateTraceRecord: (invocationId, updater) => {
      const current = traces.get(invocationId);
      if (!current) return undefined;
      const next = updater(current);
      traces.set(invocationId, next);
      return next;
    },
  };

  return {
    submitInvocation,
    getInvocationTrace,
    getDeniedRequests,
    listCapabilities: () => registry.listMetadata(),
    bindCaller,
    internal,
  };
}
