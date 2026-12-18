export type SecretScope = "inference" | "sandbox" | `connector:${string}`;

export type SecretProvider = {
  readonly kind: string;
  readonly getScopedSecret: (scope: SecretScope, secretRef: string) => string | undefined;
  readonly hasScopedSecret: (scope: SecretScope, secretRef: string) => boolean;
  /** Lists configured secret reference names (NEVER returns raw values). */
  readonly listScopedRefs: (scope: SecretScope) => readonly string[];
};

/**
 * In-memory scoped secret provider for tests and programmatic single-tenant embedding.
 * Enforces strict scope isolation so a secret bound to `sandbox` cannot be read by `inference`.
 */
export function createInMemorySecretProvider(
  entries: Readonly<Record<string, Readonly<Record<string, string>>>> = {},
): SecretProvider {
  const byScope = new Map<string, Map<string, string>>();
  for (const [scope, map] of Object.entries(entries)) {
    byScope.set(scope, new Map(Object.entries(map)));
  }

  return {
    kind: "in_memory_scoped",
    getScopedSecret: (scope, secretRef) => {
      const val = byScope.get(scope)?.get(secretRef);
      return val && val.trim().length > 0 ? val : undefined;
    },
    hasScopedSecret: (scope, secretRef) => {
      const val = byScope.get(scope)?.get(secretRef);
      return Boolean(val && val.trim().length > 0);
    },
    listScopedRefs: (scope) => [...(byScope.get(scope)?.keys() ?? [])].sort(),
  };
}

/**
 * Environment-backed scoped secret provider with explicit allowlist mapping per scope.
 * Never scans or dumps arbitrary `process.env` variables.
 */
export function createEnvSecretProvider(
  allowlistByScope: Readonly<Record<string, Readonly<Record<string, string>>>>,
  envSource: Readonly<Record<string, string | undefined>> = process.env,
): SecretProvider {
  return {
    kind: "env_allowlisted",
    getScopedSecret: (scope, secretRef) => {
      const envVar = allowlistByScope[scope]?.[secretRef];
      if (!envVar) return undefined;
      const val = envSource[envVar];
      return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
    },
    hasScopedSecret: (scope, secretRef) => {
      const envVar = allowlistByScope[scope]?.[secretRef];
      if (!envVar) return false;
      const val = envSource[envVar];
      return typeof val === "string" && val.trim().length > 0;
    },
    listScopedRefs: (scope) => {
      const mapping = allowlistByScope[scope];
      if (!mapping) return [];
      return Object.entries(mapping)
        .filter(([, envVar]) => {
          const val = envSource[envVar];
          return typeof val === "string" && val.trim().length > 0;
        })
        .map(([ref]) => ref)
        .sort();
    },
  };
}

/**
 * Redacts any known secret values from diagnostic strings, logs, or error messages.
 */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  return out;
}
