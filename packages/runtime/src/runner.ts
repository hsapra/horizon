import { createHash } from "node:crypto";
import type { ToolEffect, ToolScope, TraceEvent } from "@horizon/core";
import type { EntityMailbox } from "./mailbox.js";
import type { OutboxRecord, OutboxStatus, RuntimeStore } from "./store.js";

export interface OutboxActionInput<TResult = unknown> {
  readonly stepKey: string;
  /**
   * Stable cross-session logical operation identity (e.g. "pr:owner/repo:branch" or "work:wi_123:deliver").
   * When provided, deduplication spans across distinct `runId` sessions so crew restarts never
   * repeat an already-sent external side effect.
   */
  readonly logicalOpKey?: string;
  readonly actionType: string;
  readonly args: Record<string, unknown>;
  /** True if upstream supports safe retry with the idempotency key (e.g. Stripe/CRM upsert). */
  readonly idempotent: boolean;
  readonly effect?: ToolEffect;
  readonly scope?: ToolScope;
  readonly execute: (idempotencyKey: string) => Promise<TResult>;
}

export interface OutboxReceipt<TResult = unknown> {
  readonly idempotencyKey: string;
  readonly status: OutboxStatus;
  readonly deduped: boolean;
  readonly result?: TResult;
  readonly error?: string;
}

export interface DurableStepContext {
  readonly runId: string;
  readonly crewId: string;
  readonly entityKey: string;
  step<T>(stepKey: string, fn: () => Promise<T>): Promise<T>;
  outboxAction<T>(input: OutboxActionInput<T>): Promise<OutboxReceipt<T>>;
}

export interface DurableRunSpec {
  readonly runId: string;
  readonly crewId: string;
  readonly entityKey: string;
  readonly nowMs?: () => number;
  readonly onUncertainAction?: (receipt: OutboxReceipt) => void;
  readonly onTraceEvent?: (event: TraceEvent) => void;
}

export function canonicalIdempotencyKey(parts: {
  readonly crewId: string;
  readonly runId?: string;
  readonly stepKey?: string;
  readonly logicalOpKey?: string;
  readonly actionType: string;
  readonly args: Record<string, unknown>;
}): string {
  // When logicalOpKey is present, omit ephemeral runId/stepKey so deduplication
  // survives across crew restarts and separate sessions.
  const payload = parts.logicalOpKey
    ? {
        crewId: parts.crewId,
        logicalOpKey: parts.logicalOpKey,
        actionType: parts.actionType,
        args: parts.args,
      }
    : {
        crewId: parts.crewId,
        runId: parts.runId ?? "",
        stepKey: parts.stepKey ?? "",
        actionType: parts.actionType,
        args: parts.args,
      };
  const canonical = stableStringify(payload);
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * A pending send may already have reached the provider. Replaying it is safe only
 * when both attempts use a provider-backed idempotency key. Older connector
 * records incorrectly stamped transport failures retryable and idempotent.
 */
export function priorOutboxReceipt<T = unknown>(
  record: OutboxRecord | undefined,
  idempotent: boolean,
): OutboxReceipt<T> | undefined {
  if (!record) return undefined;
  const { idempotencyKey, status } = record;
  if (status === "sent") {
    return { idempotencyKey, status, deduped: true, result: record.result as T };
  }
  if (
    status === "uncertain_reconcile" ||
    (status === "pending" && !(idempotent && record.idempotent)) ||
    (status === "retryable" && record.idempotent && !idempotent)
  ) {
    return {
      idempotencyKey,
      status: "uncertain_reconcile",
      deduped: true,
      error:
        record.error ??
        "Delivery may already have occurred. Check the destination before retrying.",
    };
  }
  return undefined;
}

/**
 * Executes a crew workflow inside its per-entity serialized mailbox with
 * persisted step checkpoints and a crash-safe transactional outbox.
 */
export function runDurable<T>(
  store: RuntimeStore,
  mailbox: EntityMailbox,
  spec: DurableRunSpec,
  workflow: (ctx: DurableStepContext) => Promise<T>,
): Promise<T> {
  const nowMs = spec.nowMs ?? (() => Date.now());
  let traceSeq = 0;

  return mailbox.enqueue(spec.entityKey, async () => {
    const ctx: DurableStepContext = {
      runId: spec.runId,
      crewId: spec.crewId,
      entityKey: spec.entityKey,

      async step<TOut>(stepKey: string, fn: () => Promise<TOut>): Promise<TOut> {
        const cached = store.getStep(spec.runId, stepKey);
        if (cached.found) {
          return cached.value as TOut;
        }
        const value = await fn();
        store.saveStep(spec.runId, stepKey, value);
        return value;
      },

      async outboxAction<TOut>(input: OutboxActionInput<TOut>): Promise<OutboxReceipt<TOut>> {
        const idempotencyKey = canonicalIdempotencyKey({
          crewId: spec.crewId,
          runId: spec.runId,
          stepKey: input.stepKey,
          ...(input.logicalOpKey ? { logicalOpKey: input.logicalOpKey } : {}),
          actionType: input.actionType,
          args: input.args,
        });

        const prior = priorOutboxReceipt<TOut>(store.getOutbox(idempotencyKey), input.idempotent);
        if (prior) return prior;

        // Commit intent BEFORE touching the external API.
        store.saveOutbox({
          idempotencyKey,
          runId: spec.runId,
          stepKey: input.stepKey,
          actionType: input.actionType,
          idempotent: input.idempotent,
          status: "pending",
          updatedAt: nowMs(),
        });

        try {
          const result = await input.execute(idempotencyKey);
          const sentAt = nowMs();
          store.saveOutbox({
            idempotencyKey,
            runId: spec.runId,
            stepKey: input.stepKey,
            actionType: input.actionType,
            idempotent: input.idempotent,
            status: "sent",
            result,
            updatedAt: sentAt,
          });
          traceSeq += 1;
          spec.onTraceEvent?.({
            seq: traceSeq,
            atMs: sentAt,
            kind: "tool_call",
            tool: input.actionType,
            effect: input.effect ?? "write",
            scope: input.scope ?? "service",
            args: input.args,
            result,
            provenance: [{ path: "/", kind: "recorded" }],
          });
          return { idempotencyKey, status: "sent", deduped: false, result };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const nextStatus: OutboxStatus = input.idempotent ? "retryable" : "uncertain_reconcile";
          store.saveOutbox({
            idempotencyKey,
            runId: spec.runId,
            stepKey: input.stepKey,
            actionType: input.actionType,
            idempotent: input.idempotent,
            status: nextStatus,
            error: message,
            updatedAt: nowMs(),
          });
          const receipt: OutboxReceipt<TOut> = {
            idempotencyKey,
            status: nextStatus,
            deduped: false,
            error: message,
          };
          if (nextStatus === "uncertain_reconcile") {
            spec.onUncertainAction?.(receipt);
          }
          return receipt;
        }
      },
    };

    return workflow(ctx);
  });
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
