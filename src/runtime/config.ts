import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export const DEPLOYMENT_MODES = ["self_hosted", "on_prem", "byoc", "dedicated_managed"] as const;

export type DeploymentMode = (typeof DEPLOYMENT_MODES)[number];

export const INFERENCE_PROVIDER_KINDS = [
  "scripted",
  "openai_compatible",
  "anthropic_messages",
  "custom",
] as const;

export type InferenceProviderKind = (typeof INFERENCE_PROVIDER_KINDS)[number];

export type PersistentStorageConfig = {
  readonly kind: "sqlite";
  readonly dbPath: string;
  readonly backupDir?: string;
};

export type InferenceEndpointConfig = {
  readonly providerKind: InferenceProviderKind;
  readonly model: string;
  /** Optional base URL for self-hosted/on-prem/BYOC inference endpoints (e.g., vLLM, Ollama, LiteLLM, gateway). */
  readonly endpointUrl?: string;
  /** Scoped secret reference name resolved via SecretProvider (never an inline raw credential). */
  readonly secretRef?: string;
  readonly timeoutMs?: number;
};

export type SandboxRuntimeConfig = {
  readonly providerId: string;
  readonly options?: Readonly<Record<string, string>>;
};

/**
 * Explicit external configuration for a single-tenant Horizon V2 intelligence appliance.
 * Zero mandatory dependency on any centralized Horizon control plane.
 */
export type HorizonRuntimeConfig = {
  readonly tenantId: string;
  readonly deploymentMode: DeploymentMode;
  readonly controlPlane: "none";
  readonly storage: PersistentStorageConfig;
  readonly inference: InferenceEndpointConfig;
  readonly sandbox: SandboxRuntimeConfig;
  readonly shutdownGracePeriodMs: number;
};

export type ConfigValidationResult =
  | { readonly ok: true; readonly config: HorizonRuntimeConfig }
  | { readonly ok: false; readonly errors: readonly string[] };

const FORBIDDEN_INLINE_SECRET_KEYS = new Set([
  "apiKey",
  "api_key",
  "token",
  "secret",
  "password",
  "authorization",
]);

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Validates untrusted external runtime configuration strictly at the trust boundary.
 * Rejects inline raw credentials (must use `secretRef` via `SecretProvider`) and forbids
 * undocumented centralized control-plane coupling.
 */
export function validateRuntimeConfig(raw: unknown): ConfigValidationResult {
  const errors: string[] = [];
  if (!isPlainObj(raw)) {
    return { ok: false, errors: ["Runtime configuration must be a JSON object."] };
  }

  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_INLINE_SECRET_KEYS.has(key)) {
      errors.push(
        `Forbidden inline secret field "${key}" in config; use scoped secretRef instead.`,
      );
    }
  }

  const tenantId = typeof raw.tenantId === "string" ? raw.tenantId.trim() : "";
  if (!tenantId || !/^[a-zA-Z0-9._-]{1,64}$/.test(tenantId)) {
    errors.push("tenantId must be 1-64 alphanumeric/._- characters.");
  }

  const deploymentMode = raw.deploymentMode;
  if (
    typeof deploymentMode !== "string" ||
    !(DEPLOYMENT_MODES as readonly string[]).includes(deploymentMode)
  ) {
    errors.push(`deploymentMode must be one of: ${DEPLOYMENT_MODES.join(", ")}.`);
  }

  if (raw.controlPlane !== undefined && raw.controlPlane !== "none") {
    errors.push(
      'controlPlane must be "none" (single-tenant appliance has no mandatory centralized control plane).',
    );
  }

  let dbPath = "";
  let backupDir: string | undefined;
  if (!isPlainObj(raw.storage)) {
    errors.push("storage configuration object is required.");
  } else {
    if (raw.storage.kind !== "sqlite") {
      errors.push('storage.kind must be "sqlite" in current runtime.');
    }
    if (typeof raw.storage.dbPath !== "string" || !raw.storage.dbPath.trim()) {
      errors.push("storage.dbPath must be a non-empty path or ':memory:'.");
    } else {
      const trimmed = raw.storage.dbPath.trim();
      dbPath = trimmed === ":memory:" ? ":memory:" : resolve(trimmed);
    }
    if (raw.storage.backupDir !== undefined) {
      if (typeof raw.storage.backupDir !== "string" || !raw.storage.backupDir.trim()) {
        errors.push("storage.backupDir, when provided, must be a non-empty path.");
      } else {
        backupDir = resolve(raw.storage.backupDir.trim());
      }
    }
  }

  let providerKind: InferenceProviderKind = "scripted";
  let model = "";
  let endpointUrl: string | undefined;
  let secretRef: string | undefined;
  let timeoutMs: number | undefined;
  if (!isPlainObj(raw.inference)) {
    errors.push("inference configuration object is required.");
  } else {
    for (const k of Object.keys(raw.inference)) {
      if (FORBIDDEN_INLINE_SECRET_KEYS.has(k)) {
        errors.push(
          `Forbidden inline secret field "inference.${k}"; use inference.secretRef instead.`,
        );
      }
    }
    if (
      typeof raw.inference.providerKind !== "string" ||
      !(INFERENCE_PROVIDER_KINDS as readonly string[]).includes(raw.inference.providerKind)
    ) {
      errors.push(`inference.providerKind must be one of: ${INFERENCE_PROVIDER_KINDS.join(", ")}.`);
    } else {
      providerKind = raw.inference.providerKind as InferenceProviderKind;
    }
    if (typeof raw.inference.model !== "string" || !raw.inference.model.trim()) {
      errors.push("inference.model must be a non-empty string.");
    } else {
      model = raw.inference.model.trim();
    }
    if (raw.inference.endpointUrl !== undefined) {
      if (
        typeof raw.inference.endpointUrl !== "string" ||
        !/^https?:\/\/\S+$/i.test(raw.inference.endpointUrl.trim())
      ) {
        errors.push("inference.endpointUrl must be an http:// or https:// URL.");
      } else {
        endpointUrl = raw.inference.endpointUrl.trim();
      }
    }
    if (raw.inference.secretRef !== undefined) {
      if (typeof raw.inference.secretRef !== "string" || !raw.inference.secretRef.trim()) {
        errors.push("inference.secretRef must be a non-empty string.");
      } else {
        secretRef = raw.inference.secretRef.trim();
      }
    }
    if (raw.inference.timeoutMs !== undefined) {
      if (
        typeof raw.inference.timeoutMs !== "number" ||
        !Number.isInteger(raw.inference.timeoutMs) ||
        raw.inference.timeoutMs < 100
      ) {
        errors.push("inference.timeoutMs must be an integer >= 100.");
      } else {
        timeoutMs = raw.inference.timeoutMs;
      }
    }
  }

  let sandboxProviderId = "fail_closed";
  let sandboxOptions: Record<string, string> | undefined;
  if (raw.sandbox !== undefined) {
    if (!isPlainObj(raw.sandbox)) {
      errors.push("sandbox configuration must be an object when provided.");
    } else {
      if (typeof raw.sandbox.providerId !== "string" || !raw.sandbox.providerId.trim()) {
        errors.push("sandbox.providerId must be a non-empty string.");
      } else {
        sandboxProviderId = raw.sandbox.providerId.trim();
      }
      if (raw.sandbox.options !== undefined) {
        if (!isPlainObj(raw.sandbox.options)) {
          errors.push("sandbox.options must be a string record.");
        } else {
          sandboxOptions = {};
          for (const [k, v] of Object.entries(raw.sandbox.options)) {
            if (FORBIDDEN_INLINE_SECRET_KEYS.has(k)) {
              errors.push(`Forbidden inline secret field "sandbox.options.${k}".`);
            } else if (typeof v === "string") {
              sandboxOptions[k] = v;
            } else {
              errors.push(`sandbox.options.${k} must be a string.`);
            }
          }
        }
      }
    }
  }

  const grace = raw.shutdownGracePeriodMs ?? 5_000;
  if (typeof grace !== "number" || !Number.isInteger(grace) || grace < 0 || grace > 300_000) {
    errors.push("shutdownGracePeriodMs must be an integer between 0 and 300000.");
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    config: {
      tenantId,
      deploymentMode: deploymentMode as DeploymentMode,
      controlPlane: "none",
      storage: {
        kind: "sqlite",
        dbPath,
        ...(backupDir ? { backupDir } : {}),
      },
      inference: {
        providerKind,
        model,
        ...(endpointUrl ? { endpointUrl } : {}),
        ...(secretRef ? { secretRef } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      sandbox: {
        providerId: sandboxProviderId,
        ...(sandboxOptions ? { options: sandboxOptions } : {}),
      },
      shutdownGracePeriodMs: grace as number,
    },
  };
}

export function loadRuntimeConfigFromFile(filePath: string): ConfigValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (err) {
    return {
      ok: false,
      errors: [
        `Failed to parse config file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      ],
    };
  }
  return validateRuntimeConfig(parsed);
}

export function buildDefaultRuntimeConfig(overrides?: {
  readonly dbPath?: string;
  readonly tenantId?: string;
  readonly deploymentMode?: DeploymentMode;
  readonly inference?: Partial<InferenceEndpointConfig>;
  readonly sandboxProviderId?: string;
  readonly shutdownGracePeriodMs?: number;
}): HorizonRuntimeConfig {
  const res = validateRuntimeConfig({
    tenantId: overrides?.tenantId ?? "local-single-tenant",
    deploymentMode: overrides?.deploymentMode ?? "self_hosted",
    controlPlane: "none",
    storage: {
      kind: "sqlite",
      dbPath: overrides?.dbPath ?? ".horizon/horizon.sqlite",
    },
    inference: {
      providerKind: overrides?.inference?.providerKind ?? "scripted",
      model: overrides?.inference?.model ?? "scripted-deterministic-v1",
      ...(overrides?.inference?.endpointUrl
        ? { endpointUrl: overrides.inference.endpointUrl }
        : {}),
      ...(overrides?.inference?.secretRef ? { secretRef: overrides.inference.secretRef } : {}),
      ...(overrides?.inference?.timeoutMs !== undefined
        ? { timeoutMs: overrides.inference.timeoutMs }
        : {}),
    },
    sandbox: {
      providerId: overrides?.sandboxProviderId ?? "fail_closed",
    },
    shutdownGracePeriodMs: overrides?.shutdownGracePeriodMs ?? 5_000,
  });
  if (!res.ok) {
    throw new Error(`Invalid default runtime config: ${res.errors.join("; ")}`);
  }
  return res.config;
}
