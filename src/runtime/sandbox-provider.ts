import {
  type IsolationProbeResult,
  UNAVAILABLE_OS_ISOLATION_PROBE,
  type UntrustedCodeExecutionRequest,
  type UntrustedCodeExecutionResult,
  executeUntrustedGeneratedCode,
} from "./code-mode-guard.js";
import type { SecretProvider } from "./secrets.js";

export type SandboxIsolationClass =
  | "none_fail_closed"
  | "oci_container"
  | "apple_container"
  | "microvm"
  | "remote_managed";

export type SandboxHealthCheckResult = {
  readonly healthy: boolean;
  readonly certified: boolean;
  readonly detail: string;
};

/**
 * Replaceable sandbox provider contract for single-tenant appliance portability
 * (self-hosted OCI/Apple Container, on-prem air-gapped runner, customer-cloud/BYOC,
 * or Horizon-managed remote microVM).
 *
 * Session 16 may register V1-derived OCI/Apple-Container/Modal plugins against this
 * exact interface without modifying core runtime or kernel modules.
 */
export type SandboxProvider = {
  readonly id: string;
  readonly isolationClass: SandboxIsolationClass;
  readonly probeIsolation: () => Promise<IsolationProbeResult>;
  readonly healthCheck: (secrets: SecretProvider) => Promise<SandboxHealthCheckResult>;
  readonly executeUntrustedCode: (
    request: UntrustedCodeExecutionRequest,
    secrets: SecretProvider,
  ) => Promise<UntrustedCodeExecutionResult>;
};

export const FAIL_CLOSED_SANDBOX_PROVIDER: SandboxProvider = {
  id: "fail_closed",
  isolationClass: "none_fail_closed",
  probeIsolation: async () => UNAVAILABLE_OS_ISOLATION_PROBE,
  healthCheck: async () => ({
    healthy: true,
    certified: false,
    detail:
      "Fail-closed default sandbox provider active: untrusted code execution is blocked until a certified OS/container backend is configured (Session 16).",
  }),
  executeUntrustedCode: async (request) =>
    executeUntrustedGeneratedCode(request, UNAVAILABLE_OS_ISOLATION_PROBE),
};

export type SandboxProviderRegistry = {
  readonly register: (provider: SandboxProvider) => void;
  readonly get: (id: string) => SandboxProvider | undefined;
  readonly list: () => readonly {
    readonly id: string;
    readonly isolationClass: SandboxIsolationClass;
  }[];
};

export function createSandboxProviderRegistry(
  initial: readonly SandboxProvider[] = [FAIL_CLOSED_SANDBOX_PROVIDER],
): SandboxProviderRegistry {
  const providers = new Map<string, SandboxProvider>();
  for (const p of initial) {
    providers.set(p.id, p);
  }
  return {
    register: (provider) => {
      if (providers.has(provider.id)) {
        throw new Error(`SandboxProvider "${provider.id}" is already registered.`);
      }
      providers.set(provider.id, provider);
    },
    get: (id) => providers.get(id),
    list: () =>
      [...providers.values()].map((p) => ({ id: p.id, isolationClass: p.isolationClass })),
  };
}
