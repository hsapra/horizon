import type { Rejection, Result } from "./types.js";

export const RESOURCE_UNITS = ["micro_usd", "tokens", "tool_calls"] as const;

export type ResourceUnit = (typeof RESOURCE_UNITS)[number];

export type ResourceAmount = {
  readonly unit: ResourceUnit;
  readonly value: number;
};

export const MICRO_USD_PER_USD = 1_000_000;

export function isResourceUnit(value: unknown): value is ResourceUnit {
  return typeof value === "string" && (RESOURCE_UNITS as readonly string[]).includes(value);
}

export function createResourceAmount(unit: unknown, value: unknown): Result<ResourceAmount> {
  if (!isResourceUnit(unit)) {
    return {
      ok: false,
      error: {
        code: "INVALID_UNIT",
        message: `Unsupported resource unit "${String(unit)}". Allowed units: ${RESOURCE_UNITS.join(", ")}.`,
      },
    };
  }

  if (typeof value !== "number" || Number.isNaN(value) || !Number.isFinite(value)) {
    return {
      ok: false,
      error: {
        code: "INVALID_AMOUNT",
        message: `Resource amount for ${unit} must be a finite safe integer.`,
      },
    };
  }

  if (!Number.isInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) {
    return {
      ok: false,
      error: {
        code: "INVALID_AMOUNT",
        message: `Resource amount for ${unit} must be an integer between 0 and ${Number.MAX_SAFE_INTEGER}; got ${value}.`,
      },
    };
  }

  return { ok: true, value: { unit, value } };
}

export function addAmounts(a: ResourceAmount, b: ResourceAmount): Result<ResourceAmount> {
  if (a.unit !== b.unit) {
    return {
      ok: false,
      error: {
        code: "UNIT_MISMATCH",
        message: `Cannot add amounts with different units (${a.unit} vs ${b.unit}).`,
      },
    };
  }

  if (a.value > Number.MAX_SAFE_INTEGER - b.value) {
    return {
      ok: false,
      error: {
        code: "AMOUNT_OVERFLOW",
        message: `Adding ${a.value} and ${b.value} ${a.unit} exceeds MAX_SAFE_INTEGER.`,
      },
    };
  }

  return createResourceAmount(a.unit, a.value + b.value);
}

export function subtractAmounts(
  minuend: ResourceAmount,
  subtrahend: ResourceAmount,
): Result<ResourceAmount> {
  if (minuend.unit !== subtrahend.unit) {
    return {
      ok: false,
      error: {
        code: "UNIT_MISMATCH",
        message: `Cannot subtract amounts with different units (${minuend.unit} vs ${subtrahend.unit}).`,
      },
    };
  }

  if (subtrahend.value > minuend.value) {
    return {
      ok: false,
      error: {
        code: "BUDGET_EXCEEDED",
        message: `Insufficient ${minuend.unit}: requested ${subtrahend.value}, available ${minuend.value}.`,
      },
    };
  }

  return createResourceAmount(minuend.unit, minuend.value - subtrahend.value);
}

export function formatMicroUsd(microUsd: number): string {
  return `$${(microUsd / MICRO_USD_PER_USD).toFixed(6)}`;
}

export type AmountRejection = Rejection;
