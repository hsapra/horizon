import { randomBytes } from "node:crypto";
import { createContainerDriver, detectLocalSandboxDriver } from "./drivers.js";
import { createModalProvider } from "./modal-provider.js";
import {
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_LIMITS,
  type ExecResult,
  type SandboxDriver,
  type SandboxHandle,
  type SandboxStartOptions,
} from "./types.js";

export type SandboxIsolationKind = "microvm" | "oci-container" | "remote-host";

export type SandboxLogoId =
  | "local-container"
  | "e2b"
  | "modal"
  | "daytona"
  | "http-microvm"
  | "remote-runner";

export interface ProviderConfigField {
  readonly key: string;
  readonly label: string;
  readonly type: "string" | "secret" | "url" | "number";
  readonly required: boolean;
  readonly placeholder?: string;
}

export interface SandboxProviderManifest {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly logoId: SandboxLogoId;
  readonly isolation: SandboxIsolationKind;
  readonly outboundOnly: boolean;
  readonly supportsPauseResume: boolean;
  readonly configFields: readonly ProviderConfigField[];
}

export interface ProviderHealthStatus {
  readonly healthy: boolean;
  readonly detail: string;
  readonly latencyMs?: number;
}

/**
 * Clean-room plug-and-play Sandbox Provider Plugin contract.
 * Any local, cloud microVM, or outbound remote-runner backend implements this interface
 * and registers with `SandboxProviderRegistry` without modifying core runtime or UI code.
 */
export interface SandboxProviderPlugin {
  readonly manifest: SandboxProviderManifest;
  validateConfig(config: Record<string, string>): readonly string[];
  healthCheck(config: Record<string, string>): Promise<ProviderHealthStatus>;
  createDriver(config: Record<string, string>): Promise<SandboxDriver>;
}

export interface SandboxProviderRegistry {
  register(plugin: SandboxProviderPlugin): void;
  get(id: string): SandboxProviderPlugin | undefined;
  list(): readonly SandboxProviderManifest[];
  createDriver(id: string, config: Record<string, string>): Promise<SandboxDriver>;
}

/** Built-in local host container provider (Apple native container -> Podman -> Docker). */
export const localContainerProvider: SandboxProviderPlugin = {
  manifest: {
    id: "local-container",
    displayName: "Local Host Container",
    description: "Zero-network isolated container on this host ($0, Apple Container or OCI).",
    logoId: "local-container",
    isolation: "oci-container",
    outboundOnly: false,
    supportsPauseResume: false,
    configFields: [
      {
        key: "binary",
        label: "Runtime binary (optional)",
        type: "string",
        required: false,
        placeholder: "auto-detect (container, podman, docker)",
      },
      {
        key: "image",
        label: "Default image",
        type: "string",
        required: false,
        placeholder: DEFAULT_SANDBOX_IMAGE,
      },
    ],
  },

  validateConfig() {
    return [];
  },

  async healthCheck(config) {
    const start = Date.now();
    if (config.binary?.trim()) {
      return {
        healthy: true,
        detail: `Configured local runtime binary "${config.binary.trim()}".`,
        latencyMs: Date.now() - start,
      };
    }
    const driver = await detectLocalSandboxDriver();
    return driver
      ? {
          healthy: true,
          detail: `Detected ${driver.kind} (${driver.binary}).`,
          latencyMs: Date.now() - start,
        }
      : {
          healthy: false,
          detail:
            "No local container runtime detected (install Apple Container, Podman, or Docker).",
          latencyMs: Date.now() - start,
        };
  },

  async createDriver(config) {
    if (config.binary?.trim()) {
      const bin = config.binary.trim();
      return createContainerDriver(bin === "container" ? "apple-container" : "oci", bin);
    }
    const detected = await detectLocalSandboxDriver();
    if (!detected) {
      throw new Error("No local sandbox container runtime available");
    }
    return detected;
  },
};

interface RestSandboxSpec {
  readonly manifest: SandboxProviderManifest;
  readonly defaultBaseUrl?: string;
  readonly authHeader: (apiKey: string) => Record<string, string>;
  readonly healthPath: string;
  readonly createPath: string;
  readonly execPath: (id: string) => string;
  readonly pausePath: (id: string) => string;
  readonly resumePath: (id: string) => string;
  readonly deletePath: (id: string) => string;
}

function createRestSandboxProvider(
  spec: RestSandboxSpec,
  fetchImpl: typeof fetch = fetch,
): SandboxProviderPlugin {
  return {
    manifest: spec.manifest,

    validateConfig(config) {
      const errors: string[] = [];
      const resolvedUrl = config.baseUrl?.trim() || spec.defaultBaseUrl;
      if (!resolvedUrl) {
        errors.push("baseUrl is required");
      } else {
        try {
          const parsed = new URL(resolvedUrl);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            errors.push("baseUrl must use http or https");
          }
        } catch {
          errors.push("baseUrl must be a valid URL");
        }
      }
      if (!config.apiKey?.trim()) {
        errors.push("apiKey is required");
      }
      return errors;
    },

    async healthCheck(config) {
      const errors = this.validateConfig(config);
      if (errors.length > 0) {
        return { healthy: false, detail: errors.join("; ") };
      }
      const start = Date.now();
      const base = (config.baseUrl?.trim() || spec.defaultBaseUrl || "").replace(/\/$/, "");
      try {
        const res = await fetchImpl(`${base}${spec.healthPath}`, {
          headers: spec.authHeader(config.apiKey ?? ""),
          signal: AbortSignal.timeout(4_000),
        });
        return {
          healthy: res.ok,
          detail: res.ok ? `${spec.manifest.displayName} API reachable.` : `HTTP ${res.status}`,
          latencyMs: Date.now() - start,
        };
      } catch (err) {
        return {
          healthy: false,
          detail: err instanceof Error ? err.message : "Health check failed",
          latencyMs: Date.now() - start,
        };
      }
    },

    async createDriver(config): Promise<SandboxDriver> {
      const errors = this.validateConfig(config);
      if (errors.length > 0) {
        throw new Error(`Invalid ${spec.manifest.id} config: ${errors.join("; ")}`);
      }
      const expired = new WeakSet<SandboxHandle>();
      const base = (config.baseUrl?.trim() || spec.defaultBaseUrl || "").replace(/\/$/, "");
      const headers = {
        ...spec.authHeader(config.apiKey ?? ""),
        "content-type": "application/json",
      };

      return {
        kind: "oci",
        binary: spec.manifest.id,

        async start(options: SandboxStartOptions): Promise<SandboxHandle> {
          const parsedCpu = config.cpu ? Number(config.cpu) : Number.NaN;
          const parsedMem = config.memoryMb ? Number(config.memoryMb) : Number.NaN;
          const limits = {
            ...DEFAULT_SANDBOX_LIMITS,
            ...options.limits,
            ...(Number.isFinite(parsedCpu) && parsedCpu > 0 ? { cpus: parsedCpu } : {}),
            ...(Number.isFinite(parsedMem) && parsedMem > 0 ? { memoryMb: parsedMem } : {}),
          };
          const res = await fetchImpl(`${base}${spec.createPath}`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              sandboxId: options.sandboxId,
              template: options.image ?? config.template ?? config.image ?? DEFAULT_SANDBOX_IMAGE,
              ...(config.region?.trim() ? { region: config.region.trim() } : {}),
              limits,
              proxyUrl: options.proxyUrl,
              env: {
                HORIZON_ACCESS_TOKEN: options.accessToken,
                HORIZON_REFRESH_TOKEN: options.refreshToken,
                CI: "true",
                GIT_TERMINAL_PROMPT: "0",
                GCM_INTERACTIVE: "never",
                GIT_CONFIG_NOSYSTEM: "1",
              },
            }),
          });
          if (!res.ok) {
            throw new Error(`${spec.manifest.displayName} start failed (HTTP ${res.status})`);
          }
          const body = (await res.json()) as { id?: string; sandboxID?: string };
          const remoteId = body.id ?? body.sandboxID ?? options.sandboxId;
          return { id: options.sandboxId, kind: "oci", containerName: remoteId };
        },

        async isAlive(handle) {
          return !expired.has(handle);
        },

        async exec(
          handle,
          command,
          timeoutMs = DEFAULT_SANDBOX_LIMITS.timeoutMs,
        ): Promise<ExecResult> {
          const res = await fetchImpl(
            `${base}${spec.execPath(encodeURIComponent(handle.containerName))}`,
            {
              method: "POST",
              headers,
              body: JSON.stringify({ command, timeoutMs }),
              signal: AbortSignal.timeout(timeoutMs + 2_000),
            },
          );
          if (res.status === 404 || res.status === 410) {
            expired.add(handle);
            throw new Error(
              `${spec.manifest.displayName} sandbox is gone. Check the workspace before resuming work.`,
            );
          }
          if (!res.ok) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: `${spec.manifest.displayName} exec failed (HTTP ${res.status})`,
              timedOut: false,
            };
          }
          return (await res.json()) as ExecResult;
        },

        async pause(handle): Promise<void> {
          const res = await fetchImpl(
            `${base}${spec.pausePath(encodeURIComponent(handle.containerName))}`,
            { method: "POST", headers },
          );
          if (!res.ok) {
            throw new Error(`${spec.manifest.displayName} pause failed (HTTP ${res.status})`);
          }
        },

        async resume(handle): Promise<void> {
          const res = await fetchImpl(
            `${base}${spec.resumePath(encodeURIComponent(handle.containerName))}`,
            { method: "POST", headers },
          );
          if (res.status === 404 || res.status === 410) expired.add(handle);
          if (!res.ok) {
            throw new Error(`${spec.manifest.displayName} resume failed (HTTP ${res.status})`);
          }
        },

        async stop(handle): Promise<void> {
          if (expired.has(handle)) return;
          const result = await fetchImpl(
            `${base}${spec.deletePath(encodeURIComponent(handle.containerName))}`,
            {
              method: "DELETE",
              headers,
            },
          );
          if (!result.ok && result.status !== 404 && result.status !== 410) {
            throw new Error(`${spec.manifest.displayName} stop failed (HTTP ${result.status})`);
          }
        },
      };
    },
  };
}

export function createE2bProvider(fetchImpl: typeof fetch = fetch): SandboxProviderPlugin {
  return createRestSandboxProvider(
    {
      manifest: {
        id: "e2b",
        displayName: "E2B MicroVMs",
        description: "Hardware-isolated cloud Firecracker microVMs with pause and resume.",
        logoId: "e2b",
        isolation: "microvm",
        outboundOnly: false,
        supportsPauseResume: true,
        configFields: [
          {
            key: "apiKey",
            label: "E2B API Key",
            type: "secret",
            required: true,
            placeholder: "e2b_...",
          },
          {
            key: "template",
            label: "Template ID (optional)",
            type: "string",
            required: false,
            placeholder: "base",
          },
          {
            key: "baseUrl",
            label: "API URL (optional)",
            type: "url",
            required: false,
            placeholder: "https://api.e2b.dev",
          },
          {
            key: "region",
            label: "Region (optional)",
            type: "string",
            required: false,
            placeholder: "us-east-1",
          },
        ],
      },
      defaultBaseUrl: "https://api.e2b.dev",
      authHeader: (k) => ({ "x-api-key": k }),
      healthPath: "/sandboxes",
      createPath: "/sandboxes",
      execPath: (id) => `/sandboxes/${id}/exec`,
      pausePath: (id) => `/sandboxes/${id}/pause`,
      resumePath: (id) => `/sandboxes/${id}/resume`,
      deletePath: (id) => `/sandboxes/${id}`,
    },
    fetchImpl,
  );
}

export function createDaytonaProvider(fetchImpl: typeof fetch = fetch): SandboxProviderPlugin {
  return createRestSandboxProvider(
    {
      manifest: {
        id: "daytona",
        displayName: "Daytona",
        description: "Fast stateful cloud workspaces with sleep/wake lifecycle.",
        logoId: "daytona",
        isolation: "microvm",
        outboundOnly: false,
        supportsPauseResume: true,
        configFields: [
          {
            key: "apiKey",
            label: "Daytona API Key",
            type: "secret",
            required: true,
            placeholder: "dtn_...",
          },
          {
            key: "baseUrl",
            label: "API URL (optional)",
            type: "url",
            required: false,
            placeholder: "https://app.daytona.io/api",
          },
          {
            key: "template",
            label: "Container image / snapshot (optional)",
            type: "string",
            required: false,
            placeholder: "node:22-bookworm-slim",
          },
          {
            key: "region",
            label: "Target region (optional)",
            type: "string",
            required: false,
            placeholder: "us",
          },
        ],
      },
      defaultBaseUrl: "https://app.daytona.io/api",
      authHeader: (k) => ({ authorization: `Bearer ${k}` }),
      healthPath: "/workspace",
      createPath: "/workspace",
      execPath: (id) => `/workspace/${id}/exec`,
      pausePath: (id) => `/workspace/${id}/stop`,
      resumePath: (id) => `/workspace/${id}/start`,
      deletePath: (id) => `/workspace/${id}`,
    },
    fetchImpl,
  );
}

export function createHttpMicroVmProvider(fetchImpl: typeof fetch = fetch): SandboxProviderPlugin {
  return createRestSandboxProvider(
    {
      manifest: {
        id: "http-microvm",
        displayName: "Custom MicroVM API",
        description: "Connect any self-hosted or custom cloud sandbox REST endpoint.",
        logoId: "http-microvm",
        isolation: "microvm",
        outboundOnly: false,
        supportsPauseResume: true,
        configFields: [
          {
            key: "baseUrl",
            label: "Sandbox API Base URL",
            type: "url",
            required: true,
            placeholder: "https://sandboxes.internal.example.com",
          },
          {
            key: "apiKey",
            label: "Org API Key",
            type: "secret",
            required: true,
            placeholder: "sb_live_...",
          },
          {
            key: "template",
            label: "Template / Image ID (optional)",
            type: "string",
            required: false,
            placeholder: DEFAULT_SANDBOX_IMAGE,
          },
          {
            key: "region",
            label: "Region (optional)",
            type: "string",
            required: false,
            placeholder: "us-east-1",
          },
          {
            key: "cpu",
            label: "vCPUs (optional)",
            type: "number",
            required: false,
            placeholder: "2",
          },
          {
            key: "memoryMb",
            label: "Memory MiB (optional)",
            type: "number",
            required: false,
            placeholder: "2048",
          },
        ],
      },
      authHeader: (k) => ({ authorization: `Bearer ${k}` }),
      healthPath: "/health",
      createPath: "/sandboxes",
      execPath: (id) => `/sandboxes/${id}/exec`,
      pausePath: (id) => `/sandboxes/${id}/pause`,
      resumePath: (id) => `/sandboxes/${id}/resume`,
      deletePath: (id) => `/sandboxes/${id}`,
    },
    fetchImpl,
  );
}

export const remoteRunnerProvider: SandboxProviderPlugin = {
  manifest: {
    id: "remote-runner",
    displayName: "Private Remote Runner",
    description: "Outbound-only runner on a private VPC or spare machine with zero open ports.",
    logoId: "remote-runner",
    isolation: "remote-host",
    outboundOnly: true,
    supportsPauseResume: false,
    configFields: [],
  },
  validateConfig: () => [],
  async healthCheck() {
    return {
      healthy: true,
      detail: "Generate a pairing token and run the outbound runner command on your target host.",
    };
  },
  async createDriver() {
    throw new Error(
      "Remote runner drivers attach inbound via pairing token; use generateRemoteRunnerPairing()",
    );
  },
};

/**
 * Generates an outbound-only runner pairing command for private VPC / on-prem machines
 * (zero inbound firewall ports; runner connects out to the Horizon Control Plane).
 */
export function generateRemoteRunnerPairing(controlPlaneUrl: string): {
  readonly pairingToken: string;
  readonly command: string;
} {
  const pairingToken = `hrz_pair_${randomBytes(16).toString("hex")}`;
  const cleanUrl = controlPlaneUrl.replace(/\/$/, "");
  return {
    pairingToken,
    command: `npx @horizon/cli runner --control-plane ${cleanUrl} --token ${pairingToken}`,
  };
}

export function createSandboxProviderRegistry(
  fetchImpl: typeof fetch = fetch,
): SandboxProviderRegistry {
  const plugins = new Map<string, SandboxProviderPlugin>();
  for (const plugin of [
    localContainerProvider,
    createE2bProvider(fetchImpl),
    createModalProvider(fetchImpl),
    createDaytonaProvider(fetchImpl),
    createHttpMicroVmProvider(fetchImpl),
    remoteRunnerProvider,
  ]) {
    plugins.set(plugin.manifest.id, plugin);
  }

  return {
    register(plugin) {
      plugins.set(plugin.manifest.id, plugin);
    },
    get(id) {
      return plugins.get(id);
    },
    list() {
      return [...plugins.values()].map((p) => p.manifest);
    },
    async createDriver(id, config) {
      const plugin = plugins.get(id);
      if (!plugin) {
        throw new Error(`Unknown sandbox provider "${id}"`);
      }
      return plugin.createDriver(config);
    },
  };
}
