import { createHash } from "node:crypto";
import {
  AlreadyExistsError,
  ModalClient,
  type Sandbox as ModalSandbox,
  NotFoundError,
  type SandboxCreateParams,
} from "modal";
import type { ProviderHealthStatus, SandboxProviderPlugin } from "./providers.js";
import {
  DEFAULT_SANDBOX_LIMITS,
  type ExecResult,
  type SandboxDriver,
  type SandboxHandle,
  type SandboxStartOptions,
} from "./types.js";

const DEFAULT_MODAL_APP = "horizon-sandboxes";
const DEFAULT_MODAL_IMAGE = "node:22-bookworm-slim";
const MODAL_WORKDIR = "/workspace";

/** Minimal structural surface of ModalClient so native Modal lifecycle is unit-testable. */
export interface ModalSdkClientLike {
  readonly apps: {
    fromName(name: string, params?: { createIfMissing?: boolean }): Promise<unknown>;
  };
  readonly images: {
    fromRegistry(tag: string): unknown;
  };
  readonly volumes: {
    fromName(name: string, params?: { createIfMissing?: boolean }): Promise<unknown>;
  };
  readonly sandboxes: {
    fromName?(appName: string, name: string): Promise<ModalSdkSandboxLike>;
    create(
      app: unknown,
      image: unknown,
      params?: SandboxCreateParams,
    ): Promise<ModalSdkSandboxLike>;
  };
  close(): void;
}

export interface ModalSdkSandboxLike {
  readonly sandboxId: string;
  poll?(): Promise<number | null>;
  exec(
    command: string[],
    params?: {
      workdir?: string;
      timeoutMs?: number;
      stdout?: "pipe" | "ignore";
      stderr?: "pipe" | "ignore";
    },
  ): Promise<{
    readonly stdout: { readText(): Promise<string> };
    readonly stderr: { readText(): Promise<string> };
    wait(): Promise<number>;
  }>;
  terminate(): Promise<void>;
}

export type ModalClientFactory = (params: {
  readonly tokenId: string;
  readonly tokenSecret: string;
  readonly environment?: string;
  readonly endpoint?: string;
}) => ModalSdkClientLike;

const defaultModalClientFactory: ModalClientFactory = (params) =>
  new ModalClient({
    tokenId: params.tokenId,
    tokenSecret: params.tokenSecret,
    ...(params.environment ? { environment: params.environment } : {}),
    ...(params.endpoint ? { endpoint: params.endpoint } : {}),
  }) as unknown as ModalSdkClientLike;

function sanitizeModalName(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "horizon-ws"
  );
}

function resolveModalAuth(config: Record<string, string>): {
  readonly tokenId: string;
  readonly tokenSecret: string;
  readonly baseUrl: string;
} {
  const tokenId = config.tokenId?.trim() || process.env.MODAL_TOKEN_ID?.trim() || "";
  const tokenSecret =
    config.tokenSecret?.trim() ||
    config.apiKey?.trim() ||
    process.env.MODAL_TOKEN_SECRET?.trim() ||
    "";
  const baseUrl = config.baseUrl?.trim() || "";
  return { tokenId, tokenSecret, baseUrl };
}

function createModalRestDriver(
  baseUrl: string,
  tokenSecret: string,
  config: Record<string, string>,
  fetchImpl: typeof fetch,
): SandboxDriver {
  const base = baseUrl.replace(/\/$/, "");
  const expired = new WeakSet<SandboxHandle>();
  const headers = {
    authorization: `Bearer ${tokenSecret}`,
    "content-type": "application/json",
  };
  return {
    kind: "oci",
    binary: "modal",
    async start(options: SandboxStartOptions): Promise<SandboxHandle> {
      const res = await fetchImpl(`${base}/sandboxes`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          sandboxId: options.sandboxId,
          template: options.image ?? config.image ?? config.template ?? DEFAULT_MODAL_IMAGE,
          ...(config.gpu?.trim() ? { gpu: config.gpu.trim() } : {}),
          ...(config.region?.trim() ? { region: config.region.trim() } : {}),
          ...(config.appName?.trim() ? { appName: config.appName.trim() } : {}),
          limits: { ...DEFAULT_SANDBOX_LIMITS, ...options.limits },
          proxyUrl: options.proxyUrl,
          env: {
            HORIZON_ACCESS_TOKEN: options.accessToken,
            HORIZON_REFRESH_TOKEN: options.refreshToken,
            GIT_TERMINAL_PROMPT: "0",
            GCM_INTERACTIVE: "never",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        }),
      });
      if (!res.ok) {
        throw new Error(`Modal bridge start failed (HTTP ${res.status})`);
      }
      const body = (await res.json()) as { id?: string; sandboxID?: string };
      return {
        id: options.sandboxId,
        kind: "oci",
        containerName: body.id ?? body.sandboxID ?? options.sandboxId,
      };
    },
    async isAlive(handle) {
      return !expired.has(handle);
    },
    async exec(handle, command, timeoutMs = DEFAULT_SANDBOX_LIMITS.timeoutMs): Promise<ExecResult> {
      const res = await fetchImpl(
        `${base}/sandboxes/${encodeURIComponent(handle.containerName)}/exec`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ command, timeoutMs }),
          signal: AbortSignal.timeout(timeoutMs + 2_000),
        },
      );
      if (res.status === 404 || res.status === 410) {
        expired.add(handle);
        throw new Error("Modal sandbox is gone. Check the workspace before resuming work.");
      }
      if (!res.ok) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Modal bridge exec failed (HTTP ${res.status})`,
          timedOut: false,
        };
      }
      return (await res.json()) as ExecResult;
    },
    async stop(handle): Promise<void> {
      if (expired.has(handle)) return;
      const result = await fetchImpl(
        `${base}/sandboxes/${encodeURIComponent(handle.containerName)}`,
        {
          method: "DELETE",
          headers,
        },
      );
      if (!result.ok && result.status !== 404 && result.status !== 410) {
        throw new Error(`Modal bridge stop failed (HTTP ${result.status})`);
      }
    },
  };
}

/**
 * Native Modal Sandboxes provider powered by the official `modal` SDK (BYOK: each self-hoster
 * supplies their own Modal Token ID & Token Secret via Settings or MODAL_TOKEN_ID/SECRET).
 * Also supports an optional custom REST bridge when `baseUrl` is configured.
 */
export function createModalProvider(
  fetchImpl: typeof fetch = fetch,
  clientFactory: ModalClientFactory = defaultModalClientFactory,
): SandboxProviderPlugin {
  return {
    manifest: {
      id: "modal",
      displayName: "Modal",
      description:
        "Native Modal cloud sandboxes with persistent volumes, autoscaling, and optional GPUs.",
      logoId: "modal",
      isolation: "oci-container",
      outboundOnly: false,
      supportsPauseResume: false,
      configFields: [
        {
          key: "tokenId",
          label: "Modal Token ID",
          type: "string",
          required: true,
          placeholder: "ak-...",
        },
        {
          key: "tokenSecret",
          label: "Modal Token Secret",
          type: "secret",
          required: true,
          placeholder: "as-...",
        },
        {
          key: "appName",
          label: "App name (optional)",
          type: "string",
          required: false,
          placeholder: DEFAULT_MODAL_APP,
        },
        {
          key: "image",
          label: "Container image (optional)",
          type: "string",
          required: false,
          placeholder: DEFAULT_MODAL_IMAGE,
        },
        {
          key: "gpu",
          label: "GPU profile (optional)",
          type: "string",
          required: false,
          placeholder: "T4, L4, A10G, A100 (empty for CPU)",
        },
        {
          key: "region",
          label: "Region (optional)",
          type: "string",
          required: false,
          placeholder: "us-east-1",
        },
        {
          key: "environment",
          label: "Modal environment (optional)",
          type: "string",
          required: false,
          placeholder: "main",
        },
        {
          key: "volumeName",
          label: "Persistent volume prefix (optional)",
          type: "string",
          required: false,
          placeholder: "horizon-ws",
        },
        {
          key: "blockNetwork",
          label: "Block outbound internet (true/false)",
          type: "string",
          required: false,
          placeholder: "false",
        },
        {
          key: "baseUrl",
          label: "Custom REST bridge URL (optional)",
          type: "url",
          required: false,
          placeholder: "Leave blank for native Modal SDK",
        },
      ],
    },

    validateConfig(config): readonly string[] {
      const errors: string[] = [];
      const { tokenId, tokenSecret, baseUrl } = resolveModalAuth(config);
      if (baseUrl) {
        try {
          const parsed = new URL(baseUrl);
          const host = parsed.hostname;
          const isLoopback =
            host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
          if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
            errors.push("baseUrl must use https (http is allowed only for localhost)");
          }
        } catch {
          errors.push("baseUrl must be a valid URL");
        }
        if (!tokenSecret) {
          errors.push("tokenSecret is required");
        }
        return errors;
      }
      if (!tokenId) {
        errors.push("tokenId is required");
      }
      if (!tokenSecret) {
        errors.push("tokenSecret is required");
      }
      return errors;
    },

    async healthCheck(config): Promise<ProviderHealthStatus> {
      const errors = this.validateConfig(config);
      if (errors.length > 0) {
        return { healthy: false, detail: errors.join("; ") };
      }
      const start = Date.now();
      const { tokenId, tokenSecret, baseUrl } = resolveModalAuth(config);
      if (baseUrl) {
        try {
          const res = await fetchImpl(`${baseUrl.replace(/\/$/, "")}/health`, {
            headers: { authorization: `Bearer ${tokenSecret}` },
            signal: AbortSignal.timeout(5_000),
          });
          return {
            healthy: res.ok,
            detail: res.ok ? "Modal REST bridge reachable." : `HTTP ${res.status}`,
            latencyMs: Date.now() - start,
          };
        } catch (err) {
          return {
            healthy: false,
            detail: err instanceof Error ? err.message : "Modal bridge health check failed",
            latencyMs: Date.now() - start,
          };
        }
      }

      const appName = config.appName?.trim() || DEFAULT_MODAL_APP;
      const client = clientFactory({
        tokenId,
        tokenSecret,
        ...(config.environment?.trim() ? { environment: config.environment.trim() } : {}),
      });
      try {
        await client.apps.fromName(appName, { createIfMissing: true });
        return {
          healthy: true,
          detail: `Connected to Modal app "${appName}".`,
          latencyMs: Date.now() - start,
        };
      } catch (err) {
        return {
          healthy: false,
          detail: err instanceof Error ? err.message : "Modal authentication failed",
          latencyMs: Date.now() - start,
        };
      } finally {
        client.close();
      }
    },

    async createDriver(config): Promise<SandboxDriver> {
      const errors = this.validateConfig(config);
      if (errors.length > 0) {
        throw new Error(`Invalid modal config: ${errors.join("; ")}`);
      }
      const { tokenId, tokenSecret, baseUrl } = resolveModalAuth(config);
      if (baseUrl) {
        return createModalRestDriver(baseUrl, tokenSecret, config, fetchImpl);
      }

      const appName = config.appName?.trim() || DEFAULT_MODAL_APP;
      const defaultImage = config.image?.trim() || config.template?.trim() || DEFAULT_MODAL_IMAGE;
      const gpu = config.gpu?.trim() || undefined;
      const region = config.region?.trim() || undefined;
      const volumePrefix = config.volumeName?.trim() || "horizon-ws";
      const blockNetwork = config.blockNetwork?.trim().toLowerCase() === "true";

      const client = clientFactory({
        tokenId,
        tokenSecret,
        ...(config.environment?.trim() ? { environment: config.environment.trim() } : {}),
      });
      const activeSandboxes = new Map<string, ModalSdkSandboxLike>();

      return {
        kind: "oci",
        binary: "modal",

        async start(options: SandboxStartOptions): Promise<SandboxHandle> {
          const limits = { ...DEFAULT_SANDBOX_LIMITS, ...options.limits };
          const imageTag = options.image?.trim() || defaultImage;
          const digest = createHash("sha256")
            .update(JSON.stringify([volumePrefix, options.sandboxId]))
            .digest("hex")
            .slice(0, 24);
          const volName = `${sanitizeModalName(volumePrefix).slice(0, 23)}-${digest}`;
          // A run-scoped capability must never be inherited by a later run.
          const reusable = !options.accessToken && !options.refreshToken;
          const bind = (sb: ModalSdkSandboxLike): SandboxHandle => {
            activeSandboxes.set(sb.sandboxId, sb);
            return { id: options.sandboxId, kind: "oci", containerName: sb.sandboxId };
          };
          if (reusable && client.sandboxes.fromName) {
            try {
              return bind(await client.sandboxes.fromName(appName, volName));
            } catch (error) {
              if (!(error instanceof NotFoundError)) throw error;
            }
          }
          const app = await client.apps.fromName(appName, { createIfMissing: true });
          const image = client.images.fromRegistry(imageTag);
          const volume = await client.volumes.fromName(volName, { createIfMissing: true });

          const createParams: SandboxCreateParams = {
            workdir: MODAL_WORKDIR,
            cpu: limits.cpus,
            memoryMiB: limits.memoryMb,
            ...(reusable ? { name: volName } : {}),
            // Native Modal's maximum lifetime. Idle work is not a stop signal.
            timeoutMs: 24 * 60 * 60 * 1_000,
            volumes: { [MODAL_WORKDIR]: volume as unknown as never },
            ...(gpu ? { gpu } : {}),
            ...(region ? { regions: [region] } : {}),
            ...(blockNetwork ? { blockNetwork: true } : {}),
            // Strict zero-secret boundary: pass ONLY short-lived Horizon capability tokens.
            env: {
              HORIZON_ACCESS_TOKEN: options.accessToken,
              HORIZON_REFRESH_TOKEN: options.refreshToken,
              ...(options.proxyUrl ? { HORIZON_PROXY_URL: options.proxyUrl } : {}),
              CI: "true",
              GIT_TERMINAL_PROMPT: "0",
              GCM_INTERACTIVE: "never",
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
            },
          };

          try {
            return bind(await client.sandboxes.create(app, image, createParams));
          } catch (error) {
            if (reusable && error instanceof AlreadyExistsError && client.sandboxes.fromName) {
              return bind(await client.sandboxes.fromName(appName, volName));
            }
            throw error;
          }
        },

        async isAlive(handle) {
          const sb = activeSandboxes.get(handle.containerName);
          if (!sb) return false;
          if (!sb.poll) return true;
          try {
            if ((await sb.poll()) === null) return true;
          } catch (error) {
            if (!(error instanceof NotFoundError)) throw error;
          }
          activeSandboxes.delete(handle.containerName);
          return false;
        },

        async exec(
          handle,
          command,
          timeoutMs = DEFAULT_SANDBOX_LIMITS.timeoutMs,
        ): Promise<ExecResult> {
          const sb = activeSandboxes.get(handle.containerName);
          if (!sb) {
            return {
              exitCode: 1,
              stdout: "",
              stderr: `Modal sandbox "${handle.containerName}" is not active`,
              timedOut: false,
            };
          }
          try {
            const proc = await sb.exec([...command], {
              workdir: MODAL_WORKDIR,
              timeoutMs,
              stdout: "pipe",
              stderr: "pipe",
            });
            const [stdout, stderr, exitCode] = await Promise.all([
              proc.stdout.readText(),
              proc.stderr.readText(),
              proc.wait(),
            ]);
            return { exitCode, stdout, stderr, timedOut: false };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              exitCode: 1,
              stdout: "",
              stderr: msg,
              timedOut: /timeout/i.test(msg),
            };
          }
        },

        async stop(handle): Promise<void> {
          const sb = activeSandboxes.get(handle.containerName);
          if (sb) {
            try {
              await sb.terminate();
            } catch (error) {
              if (!(error instanceof NotFoundError)) throw error;
            }
          }
          activeSandboxes.delete(handle.containerName);
          if (activeSandboxes.size === 0) {
            client.close();
          }
        },
      };
    },
  };
}

export type { ModalSandbox };
