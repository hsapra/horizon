import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { UtcTimestamp } from "../core/ids.js";
import type { CapabilityRegistry } from "./registry.js";
import type {
  CapabilityDefinition,
  CostObservation,
  EffectObservation,
  ReconciliationObservation,
} from "./types.js";

export type SyntheticExecutionFault =
  | { readonly kind: "success"; readonly actualCostMicroUsd?: number }
  | { readonly kind: "known_pre_effect_failure" }
  | { readonly kind: "known_failure_with_cost"; readonly actualCostMicroUsd: number }
  | { readonly kind: "timeout_after_effect"; readonly actualCostMicroUsd?: number }
  | { readonly kind: "malformed_output"; readonly actualCostMicroUsd?: number }
  | { readonly kind: "cost_overrun"; readonly actualCostMicroUsd: number }
  | { readonly kind: "unknown_cost"; readonly actualCostMicroUsd?: number };

export type SyntheticReconcileFault =
  | { readonly kind: "normal"; readonly revealCostMicroUsd?: number }
  | { readonly kind: "temporarily_unavailable" }
  | { readonly kind: "still_unknown_cost" }
  | { readonly kind: "not_executed_with_cost"; readonly actualCostMicroUsd: number };

export type SyntheticLedgerEntry = {
  readonly ledgerSeq: number;
  readonly capabilityId: string;
  readonly idempotencyKey: string;
  readonly externalRef: string;
  readonly account: string;
  readonly amount: number;
  readonly actualCostMicroUsd: number;
  readonly appliedAt: UtcTimestamp;
  readonly deduplicatedHits: number;
};

export type SyntheticExternalEnvironment = {
  readonly setExecutionFault: (operationId: string, fault: SyntheticExecutionFault) => void;
  readonly queueReconcileFault: (operationId: string, fault: SyntheticReconcileFault) => void;
  readonly getLedger: () => readonly SyntheticLedgerEntry[];
  readonly getStats: () => {
    readonly mutationCalls: number;
    readonly readCalls: number;
    readonly reconcileProbes: number;
    readonly providerDeduplicatedCalls: number;
  };
  readonly applyIdempotentWrite: (params: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly account: string;
    readonly amount: number;
    readonly defaultCostMicroUsd: number;
    readonly now: UtcTimestamp;
  }) => EffectObservation;
  readonly applyNonIdempotentCharge: (params: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly account: string;
    readonly amount: number;
    readonly defaultCostMicroUsd: number;
    readonly now: UtcTimestamp;
  }) => EffectObservation;
  readonly readAccountStatus: (account: string, now: UtcTimestamp) => EffectObservation;
  readonly observeForReconciliation: (params: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly now: UtcTimestamp;
  }) => ReconciliationObservation;
};

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export type CreateSyntheticEnvOptions = {
  /**
   * Optional JSON file path storing the independent external ledger on disk.
   * Survives real SIGKILL termination of Horizon processes so crash-recovery tests
   * can independently verify actual external mutations and reconcile against them.
   */
  readonly ledgerFilePath?: string;
};

type PersistedLedgerFile = {
  readonly ledger: SyntheticLedgerEntry[];
  readonly mutationCalls: number;
  readonly readCalls: number;
  readonly reconcileProbes: number;
  readonly providerDeduplicatedCalls: number;
};

export function createSyntheticExternalEnvironment(
  options?: CreateSyntheticEnvOptions,
): SyntheticExternalEnvironment {
  const ledgerFilePath = options?.ledgerFilePath;
  const ledger: SyntheticLedgerEntry[] = [];
  const ledgerByKey = new Map<string, number>();
  const execFaults = new Map<string, SyntheticExecutionFault>();
  const reconcileFaultQueues = new Map<string, SyntheticReconcileFault[]>();

  let mutationCalls = 0;
  let readCalls = 0;
  let reconcileProbes = 0;
  let providerDeduplicatedCalls = 0;

  function syncFromDisk(): void {
    if (!ledgerFilePath || !existsSync(ledgerFilePath)) return;
    const parsed = JSON.parse(readFileSync(ledgerFilePath, "utf8")) as PersistedLedgerFile;
    ledger.length = 0;
    ledgerByKey.clear();
    for (const entry of parsed.ledger) {
      ledger.push(entry);
      if (!ledgerByKey.has(entry.idempotencyKey)) {
        ledgerByKey.set(entry.idempotencyKey, ledger.length - 1);
      }
    }
    mutationCalls = parsed.mutationCalls;
    readCalls = parsed.readCalls;
    reconcileProbes = parsed.reconcileProbes;
    providerDeduplicatedCalls = parsed.providerDeduplicatedCalls;
  }

  function flushToDisk(): void {
    if (!ledgerFilePath) return;
    mkdirSync(dirname(ledgerFilePath), { recursive: true });
    const tmpPath = `${ledgerFilePath}.tmp.${process.pid}`;
    const payload: PersistedLedgerFile = {
      ledger: [...ledger],
      mutationCalls,
      readCalls,
      reconcileProbes,
      providerDeduplicatedCalls,
    };
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), "utf8");
    renameSync(tmpPath, ledgerFilePath);
  }

  syncFromDisk();

  function setExecutionFault(operationId: string, fault: SyntheticExecutionFault): void {
    execFaults.set(operationId, fault);
  }

  function queueReconcileFault(operationId: string, fault: SyntheticReconcileFault): void {
    const queue = reconcileFaultQueues.get(operationId) ?? [];
    queue.push(fault);
    reconcileFaultQueues.set(operationId, queue);
  }

  function commitExternalEffect(params: {
    readonly capabilityId: string;
    readonly idempotencyKey: string;
    readonly account: string;
    readonly amount: number;
    readonly actualCostMicroUsd: number;
    readonly now: UtcTimestamp;
    readonly deduplicateByKey: boolean;
  }): SyntheticLedgerEntry {
    syncFromDisk();
    if (params.deduplicateByKey) {
      const existingIdx = ledgerByKey.get(params.idempotencyKey);
      if (existingIdx !== undefined) {
        const existing = ledger[existingIdx];
        if (existing) {
          providerDeduplicatedCalls += 1;
          const updated: SyntheticLedgerEntry = {
            ...existing,
            deduplicatedHits: existing.deduplicatedHits + 1,
          };
          ledger[existingIdx] = updated;
          flushToDisk();
          return updated;
        }
      }
    }

    const ledgerSeq = ledger.length + 1;
    const entry: SyntheticLedgerEntry = {
      ledgerSeq,
      capabilityId: params.capabilityId,
      idempotencyKey: params.idempotencyKey,
      externalRef: `ext-ref-${ledgerSeq}`,
      account: params.account,
      amount: params.amount,
      actualCostMicroUsd: params.actualCostMicroUsd,
      appliedAt: params.now,
      deduplicatedHits: 0,
    };
    ledger.push(entry);
    if (!ledgerByKey.has(params.idempotencyKey)) {
      ledgerByKey.set(params.idempotencyKey, ledger.length - 1);
    }
    flushToDisk();
    return entry;
  }

  function runMutation(params: {
    readonly capabilityId: string;
    readonly deduplicateByKey: boolean;
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly account: string;
    readonly amount: number;
    readonly defaultCostMicroUsd: number;
    readonly now: UtcTimestamp;
  }): EffectObservation {
    syncFromDisk();
    mutationCalls += 1;
    const fault = execFaults.get(params.operationId) ?? { kind: "success" };

    if (fault.kind === "known_pre_effect_failure") {
      flushToDisk();
      return {
        kind: "failed_known",
        errorCode: "PRECONDITION_REJECTED",
        message: "Provider rejected request before executing external mutation.",
        cost: { kind: "known", actual: [{ unit: "micro_usd", value: 0 }] },
      };
    }

    if (fault.kind === "known_failure_with_cost") {
      flushToDisk();
      return {
        kind: "failed_known",
        errorCode: "PROVIDER_EXECUTION_ABORTED",
        message: "Provider aborted operation before commit after incurring metering cost.",
        cost: {
          kind: "known",
          actual: [{ unit: "micro_usd", value: fault.actualCostMicroUsd }],
        },
      };
    }

    const actualCost =
      fault.kind === "cost_overrun"
        ? fault.actualCostMicroUsd
        : (fault.actualCostMicroUsd ?? params.defaultCostMicroUsd);

    const entry = commitExternalEffect({
      capabilityId: params.capabilityId,
      idempotencyKey: params.idempotencyKey,
      account: params.account,
      amount: params.amount,
      actualCostMicroUsd: actualCost,
      now: params.now,
      deduplicateByKey: params.deduplicateByKey,
    });

    if (fault.kind === "timeout_after_effect") {
      return {
        kind: "unknown",
        reason: "PROVIDER_TIMEOUT_AFTER_COMMIT",
        externalRef: entry.externalRef,
        cost: { kind: "unknown" },
      };
    }

    const receipt = {
      externalRef: entry.externalRef,
      sourceKind: "tool_receipt" as const,
      contentHash: sha256(JSON.stringify(entry)),
      observedAt: params.now,
    };

    if (fault.kind === "malformed_output") {
      return {
        kind: "confirmed",
        receipt,
        output: { brokenPayload: true, missingExpectedFields: "yes" },
        cost: { kind: "known", actual: [{ unit: "micro_usd", value: actualCost }] },
      };
    }

    const cost: CostObservation =
      fault.kind === "unknown_cost"
        ? { kind: "unknown" }
        : { kind: "known", actual: [{ unit: "micro_usd", value: actualCost }] };

    return {
      kind: "confirmed",
      receipt,
      output: {
        externalRef: entry.externalRef,
        account: entry.account,
        amount: entry.amount,
        applied: true,
      },
      cost,
    };
  }

  function applyIdempotentWrite(params: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly account: string;
    readonly amount: number;
    readonly defaultCostMicroUsd: number;
    readonly now: UtcTimestamp;
  }): EffectObservation {
    return runMutation({
      ...params,
      capabilityId: "synthetic.idempotent_write",
      deduplicateByKey: true,
    });
  }

  function applyNonIdempotentCharge(params: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly account: string;
    readonly amount: number;
    readonly defaultCostMicroUsd: number;
    readonly now: UtcTimestamp;
  }): EffectObservation {
    return runMutation({
      ...params,
      capabilityId: "synthetic.non_idempotent_charge",
      deduplicateByKey: false,
    });
  }

  function readAccountStatus(account: string, now: UtcTimestamp): EffectObservation {
    syncFromDisk();
    readCalls += 1;
    flushToDisk();
    const entries = ledger.filter((e) => e.account === account);
    const totalAmount = entries.reduce((sum, e) => sum + e.amount, 0);
    const payload = { account, entryCount: entries.length, totalAmount };
    return {
      kind: "confirmed",
      receipt: {
        externalRef: `read-${readCalls}`,
        sourceKind: "observation",
        contentHash: sha256(JSON.stringify(payload)),
        observedAt: now,
      },
      output: payload,
      cost: { kind: "known", actual: [{ unit: "micro_usd", value: 5 }] },
    };
  }

  function observeForReconciliation(params: {
    readonly operationId: string;
    readonly idempotencyKey: string;
    readonly now: UtcTimestamp;
  }): ReconciliationObservation {
    syncFromDisk();
    reconcileProbes += 1;
    flushToDisk();
    const queue = reconcileFaultQueues.get(params.operationId);
    const fault: SyntheticReconcileFault = queue?.shift() ?? { kind: "normal" };

    if (fault.kind === "temporarily_unavailable") {
      return {
        kind: "still_unknown",
        reason: "PROVIDER_STATUS_API_UNAVAILABLE",
      };
    }

    const idx = ledgerByKey.get(params.idempotencyKey);
    const entry = idx !== undefined ? ledger[idx] : undefined;

    if (entry) {
      const revealedCost =
        fault.kind === "normal" && fault.revealCostMicroUsd !== undefined
          ? fault.revealCostMicroUsd
          : entry.actualCostMicroUsd;
      const cost: CostObservation =
        fault.kind === "still_unknown_cost"
          ? { kind: "unknown" }
          : { kind: "known", actual: [{ unit: "micro_usd", value: revealedCost }] };

      return {
        kind: "executed",
        receipt: {
          externalRef: entry.externalRef,
          sourceKind: "tool_receipt",
          contentHash: sha256(JSON.stringify(entry)),
          observedAt: params.now,
        },
        cost,
      };
    }

    if (fault.kind === "not_executed_with_cost") {
      return {
        kind: "not_executed",
        reason: "PROVIDER_CONFIRMED_NOT_COMMITTED",
        cost: { kind: "known", actual: [{ unit: "micro_usd", value: fault.actualCostMicroUsd }] },
      };
    }

    return {
      kind: "not_executed",
      reason: "PROVIDER_CONFIRMED_NOT_COMMITTED",
      cost:
        fault.kind === "still_unknown_cost"
          ? { kind: "unknown" }
          : { kind: "known", actual: [{ unit: "micro_usd", value: 0 }] },
    };
  }

  return {
    setExecutionFault,
    queueReconcileFault,
    getLedger: () => {
      syncFromDisk();
      return [...ledger];
    },
    getStats: () => {
      syncFromDisk();
      return {
        mutationCalls,
        readCalls,
        reconcileProbes,
        providerDeduplicatedCalls,
      };
    },
    applyIdempotentWrite,
    applyNonIdempotentCharge,
    readAccountStatus,
    observeForReconciliation,
  };
}

type AccountWriteInput = { readonly account: string; readonly amount: number };
type AccountWriteOutput = {
  readonly externalRef: string;
  readonly account: string;
  readonly amount: number;
  readonly applied: true;
};

function validateAccountWriteInput(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false as const, message: "Input must be an object with account and amount." };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.account !== "string" || !r.account.trim()) {
    return { ok: false as const, message: "account must be a non-empty string." };
  }
  if (typeof r.amount !== "number" || !Number.isInteger(r.amount) || r.amount <= 0) {
    return { ok: false as const, message: "amount must be a positive integer." };
  }
  return { ok: true as const, value: { account: r.account.trim(), amount: r.amount } };
}

function validateAccountWriteOutput(raw: unknown) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false as const, message: "Output must be an object." };
  }
  const r = raw as Record<string, unknown>;
  if (
    typeof r.externalRef !== "string" ||
    typeof r.account !== "string" ||
    typeof r.amount !== "number" ||
    r.applied !== true
  ) {
    return {
      ok: false as const,
      message: "Output missing externalRef, account, amount, or applied=true.",
    };
  }
  return {
    ok: true as const,
    value: {
      externalRef: r.externalRef,
      account: r.account,
      amount: r.amount,
      applied: true as const,
    },
  };
}

export function registerSyntheticCapabilities(
  registry: CapabilityRegistry,
  env: SyntheticExternalEnvironment,
): void {
  const idempotentWrite: CapabilityDefinition<AccountWriteInput, AccountWriteOutput> = {
    id: "synthetic.idempotent_write",
    version: "1.0.0",
    effectClass: "idempotent_write",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee:
        "Synthetic ledger deduplicates identical idempotencyKey within process lifetime.",
    },
    validateInput: validateAccountWriteInput,
    validateOutput: validateAccountWriteOutput,
    resolveResourceScope: (input) =>
      input.account.includes("..")
        ? { ok: false, message: `Invalid account scope: ${input.account}` }
        : { ok: true, value: `accounts/${input.account}` },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 40 }] }),
    implementation: {
      execute: async (input, ctx) =>
        env.applyIdempotentWrite({
          operationId: ctx.operationId,
          idempotencyKey: ctx.idempotencyKey,
          account: input.account,
          amount: input.amount,
          defaultCostMicroUsd: 25,
          now: ctx.now,
        }),
      reconcile: async (ctx) =>
        env.observeForReconciliation({
          operationId: ctx.operationId,
          idempotencyKey: ctx.idempotencyKey,
          now: ctx.now,
        }),
    },
  };

  const nonIdempotentCharge: CapabilityDefinition<AccountWriteInput, AccountWriteOutput> = {
    id: "synthetic.non_idempotent_charge",
    version: "1.0.0",
    effectClass: "non_idempotent_write",
    retryPolicy: { mode: "never" },
    validateInput: validateAccountWriteInput,
    validateOutput: validateAccountWriteOutput,
    resolveResourceScope: (input) =>
      input.account.includes("..")
        ? { ok: false, message: `Invalid account scope: ${input.account}` }
        : { ok: true, value: `accounts/${input.account}` },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 50 }] }),
    implementation: {
      execute: async (input, ctx) =>
        env.applyNonIdempotentCharge({
          operationId: ctx.operationId,
          idempotencyKey: ctx.idempotencyKey,
          account: input.account,
          amount: input.amount,
          defaultCostMicroUsd: 35,
          now: ctx.now,
        }),
      reconcile: async (ctx) =>
        env.observeForReconciliation({
          operationId: ctx.operationId,
          idempotencyKey: ctx.idempotencyKey,
          now: ctx.now,
        }),
    },
  };

  const readStatus: CapabilityDefinition<
    { readonly account: string },
    { readonly account: string; readonly entryCount: number; readonly totalAmount: number }
  > = {
    id: "synthetic.read_status",
    version: "1.0.0",
    effectClass: "read_only",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee: "Pure read-only account ledger observation.",
    },
    validateInput: (raw) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { account?: unknown }).account !== "string"
      ) {
        return { ok: false, message: "account must be a string." };
      }
      const acct = (raw as { account: string }).account.trim();
      return acct
        ? { ok: true, value: { account: acct } }
        : { ok: false, message: "account must be non-empty." };
    },
    validateOutput: (raw) => {
      if (typeof raw !== "object" || raw === null)
        return { ok: false, message: "Output object required." };
      const r = raw as Record<string, unknown>;
      if (
        typeof r.account !== "string" ||
        typeof r.entryCount !== "number" ||
        typeof r.totalAmount !== "number"
      ) {
        return { ok: false, message: "Invalid account status output." };
      }
      return {
        ok: true,
        value: { account: r.account, entryCount: r.entryCount, totalAmount: r.totalAmount },
      };
    },
    resolveResourceScope: (input) =>
      input.account.includes("..")
        ? { ok: false, message: `Invalid account scope: ${input.account}` }
        : { ok: true, value: `accounts/${input.account}` },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "micro_usd", value: 10 }] }),
    implementation: {
      execute: async (input, ctx) => env.readAccountStatus(input.account, ctx.now),
    },
  };

  for (const res of [
    registry.register(idempotentWrite),
    registry.register(nonIdempotentCharge),
    registry.register(readStatus),
  ]) {
    if (!res.ok) throw new Error(`Failed to register synthetic capability: ${res.error.message}`);
  }
}
