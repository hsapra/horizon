export type IsolationProbeResult = {
  readonly certified: boolean;
  readonly backendName: string;
  readonly guarantees: {
    readonly filesystemRestricted: boolean;
    readonly networkDenied: boolean;
    readonly credentialsScrubbed: boolean;
    readonly runtimeTablesInaccessible: boolean;
    readonly hiddenTruthInaccessible: boolean;
  };
  readonly reason: string;
};

export type UntrustedCodeExecutionRequest = {
  readonly sourceCode: string;
  readonly language: "typescript" | "javascript";
  readonly input: unknown;
};

export type UntrustedCodeExecutionResult =
  | { readonly ok: true; readonly output: unknown }
  | {
      readonly ok: false;
      readonly code: "ISOLATION_UNAVAILABLE" | "ISOLATION_VIOLATION";
      readonly message: string;
      readonly probe: IsolationProbeResult;
    };

/**
 * Default isolation probe for the current local macOS environment where:
 * - `sandbox-exec` cannot apply nested Seatbelt profiles (`Operation not permitted`, exit 71),
 * - no container runtime daemon (`docker`/`podman`) is running, and
 * - Node.js `vm` / `--experimental-permission` does not enforce full network & resource isolation.
 */
export const UNAVAILABLE_OS_ISOLATION_PROBE: IsolationProbeResult = {
  certified: false,
  backendName: "none (fail-closed)",
  guarantees: {
    filesystemRestricted: false,
    networkDenied: false,
    credentialsScrubbed: false,
    runtimeTablesInaccessible: false,
    hiddenTruthInaccessible: false,
  },
  reason:
    "No certified OS/container isolation backend (container/microVM/sandbox) is active in this environment. Host-process execution of untrusted generated code is strictly forbidden.",
};

/**
 * Fail-closed gate for untrusted generated code execution (Charter §12, I09).
 * Refuses to run arbitrary source code unless an explicit certified isolation backend
 * proves all 5 isolation guarantees. Never falls back to host `eval`, `vm`, or unscoped child processes.
 */
export function executeUntrustedGeneratedCode(
  _request: UntrustedCodeExecutionRequest,
  probe: IsolationProbeResult = UNAVAILABLE_OS_ISOLATION_PROBE,
): UntrustedCodeExecutionResult {
  const allGuaranteed =
    probe.certified &&
    probe.guarantees.filesystemRestricted &&
    probe.guarantees.networkDenied &&
    probe.guarantees.credentialsScrubbed &&
    probe.guarantees.runtimeTablesInaccessible &&
    probe.guarantees.hiddenTruthInaccessible;

  if (!allGuaranteed) {
    return {
      ok: false,
      code: "ISOLATION_UNAVAILABLE",
      message: `Untrusted code-mode execution blocked (fail-closed): ${probe.reason}`,
      probe,
    };
  }

  return {
    ok: false,
    code: "ISOLATION_UNAVAILABLE",
    message:
      "No runtime executor attached for certified isolation backend; refusing host-process execution.",
    probe,
  };
}
