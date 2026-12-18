import { createHash } from "node:crypto";
import type { EntityMailbox } from "./mailbox.js";
import type { RuntimeStore } from "./store.js";

// A write's identity survives restarts and separate crew sessions.
export function canonicalIdempotencyKey(parts: {
  readonly crewId: string;
  readonly logicalOpKey: string;
  readonly actionType: string;
  readonly args: Record<string, unknown>;
}): string {
  const { crewId, logicalOpKey, actionType, args } = parts;
  const canonical = stableStringify({ crewId, logicalOpKey, actionType, args });
  return createHash("sha256").update(canonical).digest("hex");
}

export function runDurable<T>(
  store: RuntimeStore,
  mailbox: EntityMailbox,
  spec: { readonly runId: string; readonly entityKey: string },
  workflow: (ctx: { step<U>(key: string, fn: () => Promise<U>): Promise<U> }) => Promise<T>,
): Promise<T> {
  return mailbox.enqueue(spec.entityKey, () =>
    workflow({
      async step<U>(key: string, fn: () => Promise<U>) {
        const cached = store.getStep(spec.runId, key);
        if (cached.found) return cached.value as U;
        const value = await fn();
        store.saveStep(spec.runId, key, value);
        return value;
      },
    }),
  );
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
