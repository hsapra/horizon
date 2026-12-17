import { createHash } from "node:crypto";
import type { ToolEffect, ToolScope, TraceEvent } from "@horizon/core";
import type { EntityMailbox } from "./mailbox.js";
import type { OutboxStatus, RuntimeStore } from "./store.js";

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
  /**
   * Optional reconciliation lookup invoked before retrying a crashed `pending` or
   * `uncertain_reconcile` outbox entry. If `found: true`, transitions to `sent` without a second write.
   */
  readonly reconcile?: (
    idempotencyKey: string,
  ) => Promise<
    | { readonly found: true; readonly result: TResult }
    | { readonly found: false; readonly definitive?: boolean }
  >;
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

        const existing = store.getOutbox(idempotencyKey);
        if (existing?.status === "sent") {
          return {
            idempotencyKey,
            status: "sent",
            deduped: true,
            result: existing.result as TOut,
          };
        }
        // Reconcile ambiguous prior attempts (`pending` after crash or `uncertain_reconcile`) BEFORE retrying!
        if (existing?.status === "uncertain_reconcile" || existing?.status === "pending") {
          if (input.reconcile) {
            try {
              const lookup = await input.reconcile(idempotencyKey);
              if (lookup.found) {
                const reconciledAt = nowMs();
                store.saveOutbox({
                  idempotencyKey,
                  runId: spec.runId,
                  stepKey: input.stepKey,
                  crewId: spec.crewId,
                  actionType: input.actionType,
                  idempotent: input.idempotent,
                  status: "sent",
                  hostAttested: true,
                  reconciledAtMs: reconciledAt,
                  result: lookup.result,
                  updatedAt: reconciledAt,
                });
                return {
                  idempotencyKey,
                  status: "sent",
                  deduped: true,
                  result: lookup.result,
                };
              }
              if (lookup.definitive && existing.status === "pending") {
                // Proven externally absent — safe to fall through and execute once.
              } else if (!input.idempotent || existing.status === "uncertain_reconcile") {
                const msg =
                  existing.error ??
                  "Prior attempt had uncertain external outcome and reconciliation could not confirm absence";
                store.saveOutbox({
                  ...existing,
                  status: "uncertain_reconcile",
                  error: msg,
                  updatedAt: nowMs(),
                });
                const receipt: OutboxReceipt<TOut> = {
                  idempotencyKey,
                  status: "uncertain_reconcile",
                  deduped: true,
                  error: msg,
                };
                spec.onUncertainAction?.(receipt);
                return receipt;
              }
            } catch (reconcileErr) {
              const msg = `Reconciliation lookup failed: ${reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr)}`;
              store.saveOutbox({
                ...existing,
                status: "uncertain_reconcile",
                error: msg,
                updatedAt: nowMs(),
              });
              const receipt: OutboxReceipt<TOut> = {
                idempotencyKey,
                status: "uncertain_reconcile",
                deduped: true,
                error: msg,
              };
              spec.onUncertainAction?.(receipt);
              return receipt;
            }
          } else if (!input.idempotent || existing.status === "uncertain_reconcile") {
            const msg =
              existing.error ??
              "Prior non-idempotent attempt crashed before local receipt; reconciliation unavailable";
            if (existing.status === "pending") {
              store.saveOutbox({
                ...existing,
                status: "uncertain_reconcile",
                error: msg,
                updatedAt: nowMs(),
              });
            }
            const receipt: OutboxReceipt<TOut> = {
              idempotencyKey,
              status: "uncertain_reconcile",
              deduped: true,
              error: msg,
            };
            spec.onUncertainAction?.(receipt);
            return receipt;
          }
        }

        // Commit intent BEFORE touching the external API.
        const startedAt = nowMs();
        store.saveOutbox({
          idempotencyKey,
          runId: spec.runId,
          stepKey: input.stepKey,
          crewId: spec.crewId,
          actionType: input.actionType,
          idempotent: input.idempotent,
          status: "pending",
          executionStartedAtMs: startedAt,
          updatedAt: startedAt,
        });

        try {
          const result = await input.execute(idempotencyKey);
          const sentAt = nowMs();
          store.saveOutbox({
            idempotencyKey,
            runId: spec.runId,
            stepKey: input.stepKey,
            crewId: spec.crewId,
            actionType: input.actionType,
            idempotent: input.idempotent,
            status: "sent",
            hostAttested: true,
            executionStartedAtMs: startedAt,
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
