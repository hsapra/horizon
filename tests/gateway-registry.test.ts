import { describe, expect, it } from "vitest";
import { createCapabilityRegistry } from "../src/runtime/registry.js";
import type { CapabilityDefinition } from "../src/runtime/types.js";

function makeSampleCapability(
  id: string,
  version: string,
  effectClass: CapabilityDefinition["effectClass"] = "read_only",
): CapabilityDefinition<{ readonly path: string }, { readonly text: string }> {
  return {
    id,
    version,
    effectClass,
    retryPolicy: { mode: "never" },
    validateInput: (raw) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { path?: unknown }).path !== "string"
      ) {
        return { ok: false, message: "path must be a string." };
      }
      return { ok: true, value: { path: (raw as { path: string }).path.trim() } };
    },
    validateOutput: (raw) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { text?: unknown }).text !== "string"
      ) {
        return { ok: false, message: "text must be a string." };
      }
      return { ok: true, value: { text: (raw as { text: string }).text } };
    },
    resolveResourceScope: (input) => ({ ok: true, value: input.path }),
    upperBoundCost: () => ({ ok: true, value: [{ unit: "tool_calls", value: 1 }] }),
    implementation: {
      execute: async () => ({
        kind: "failed_known",
        errorCode: "NOT_USED",
        message: "stub",
        cost: { kind: "known", actual: [{ unit: "tool_calls", value: 0 }] },
      }),
    },
  };
}

describe("Increment A — Versioned Capability Registry", () => {
  it("registers immutable capability versions, rejects duplicates, distinguishes unknown id vs version mismatch, and hides adapters from metadata", () => {
    const registry = createCapabilityRegistry();

    const r1 = registry.register(makeSampleCapability("repo.read", "1.0.0"));
    expect(r1.ok).toBe(true);

    // Duplicate registration of same id/version must reject.
    const dup = registry.register(
      makeSampleCapability("repo.read", "1.0.0", "non_idempotent_write"),
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error.code).toBe("ALREADY_EXISTS");

    // Distinct version under same id is permitted and pinned independently.
    const r2 = registry.register(makeSampleCapability("repo.read", "2.0.0", "idempotent_write"));
    expect(r2.ok).toBe(true);

    const v1 = registry.resolve("repo.read", "1.0.0");
    const v2 = registry.resolve("repo.read", "2.0.0");
    expect(v1.ok && v1.value.effectClass === "read_only").toBe(true);
    expect(v2.ok && v2.value.effectClass === "idempotent_write").toBe(true);
    if (v1.ok) expect(Object.isFrozen(v1.value)).toBe(true);

    // Unregistered version on known id rejects with CAPABILITY_VERSION_MISMATCH.
    const badVer = registry.resolve("repo.read", "9.9.9");
    expect(badVer.ok).toBe(false);
    if (!badVer.ok) expect(badVer.error.code).toBe("CAPABILITY_VERSION_MISMATCH");

    // Unregistered id rejects with CAPABILITY_NOT_FOUND.
    const missing = registry.resolve("evil.shell", "1.0.0");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.code).toBe("CAPABILITY_NOT_FOUND");

    // Public metadata exposes only non-adapter descriptors.
    const meta = registry.listMetadata();
    expect(meta).toHaveLength(2);
    for (const item of meta) {
      expect("implementation" in item).toBe(false);
    }
  });
});
