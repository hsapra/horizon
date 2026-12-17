import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  DEFAULT_SANDBOX_IMAGE,
  DEFAULT_SANDBOX_LIMITS,
  type ExecResult,
  type LocalSandboxKind,
  type SandboxDriver,
  type SandboxHandle,
  type SandboxStartOptions,
} from "./types.js";

const execFileAsync = promisify(execFile);
const CONTAINER_SOCKET_PATH = "/run/horizon/proxy.sock";
const CONTAINER_SDK_PATH = "/horizon-sdk";

/**
 * Pure, auditable container argument builder enforcing ADR 0002 invariants:
 * - Zero outbound network (--network=none)
 * - Read-only rootfs + bounded /tmp
 * - Zero host env inheritance (strict 4-var allowlist only)
 * - Only crew /workspace, read-only /horizon-sdk, and Unix RPC socket mounted
 */
export function buildContainerRunArgs(
  kind: LocalSandboxKind,
  options: SandboxStartOptions,
): readonly string[] {
  const limits = { ...DEFAULT_SANDBOX_LIMITS, ...options.limits };
  const image = options.image ?? DEFAULT_SANDBOX_IMAGE;
  const containerName = `horizon-sb-${options.sandboxId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const useSocket = Boolean(options.proxySocketPath);
  const envFlags = [
    "-e",
    useSocket
      ? `HORIZON_PROXY_SOCKET=${CONTAINER_SOCKET_PATH}`
      : `HORIZON_PROXY_URL=${options.proxyUrl ?? ""}`,
    // Pass tokens by name only; values are supplied via the docker CLI's own env
    // (see containerLaunchEnv) so they never appear in process argv.
    "-e",
    "HORIZON_ACCESS_TOKEN",
    "-e",
    "HORIZON_REFRESH_TOKEN",
    "-e",
    `PYTHONPATH=${CONTAINER_SDK_PATH}`,
  ];

  const mountFlags = [
    "-v",
    `${options.workspaceDir}:/workspace:rw`,
    "-v",
    `${options.sdkDir}:${CONTAINER_SDK_PATH}:ro`,
    ...(options.proxySocketPath
      ? ["-v", `${options.proxySocketPath}:${CONTAINER_SOCKET_PATH}`]
      : []),
  ];

  if (kind === "apple-container") {
    return [
      "run",
      "-d",
      "--rm",
      "--name",
      containerName,
      "--network",
      "none",
      "--read-only",
      "--memory",
      `${limits.memoryMb}m`,
      "--cpus",
      String(limits.cpus),
      "-w",
      "/workspace",
      ...mountFlags,
      ...envFlags,
      image,
      "sleep",
      "infinity",
    ];
  }

  // Standard OCI container flags (Docker / Podman / Colima / OrbStack).
  // Unix socket mode locks --network=none; macOS Docker Desktop bridge mode routes strictly to host.docker.internal.
  const networkFlags = useSocket
    ? ["--network=none"]
    : ["--add-host=host.docker.internal:host-gateway"];

  return [
    "run",
    "-d",
    "--rm",
    "--name",
    containerName,
    ...networkFlags,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--shm-size",
    `${limits.shmSizeMb ?? 256}m`,
    "--memory",
    `${limits.memoryMb}m`,
    "--cpus",
    String(limits.cpus),
    "--pids-limit",
    String(limits.pidsLimit),
    "-w",
    "/workspace",
    ...mountFlags,
    ...envFlags,
    image,
    "sleep",
    "infinity",
  ];
}

/**
 * Environment for the container CLI child process. Token values are supplied here
 * so `-e NAME` (by-name forwarding) can pick them up without exposing them in argv.
 */
export function containerLaunchEnv(options: SandboxStartOptions): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HORIZON_ACCESS_TOKEN: options.accessToken,
    HORIZON_REFRESH_TOKEN: options.refreshToken,
  };
}

export function createContainerDriver(kind: LocalSandboxKind, binary: string): SandboxDriver {
  const stale = new WeakSet<SandboxHandle>();
  return {
    kind,
    binary,

    async start(options): Promise<SandboxHandle> {
      const args = [...buildContainerRunArgs(kind, options)];
      const containerName = args[args.indexOf("--name") + 1] ?? `horizon-sb-${options.sandboxId}`;
      // Reattach only an exact launch match (including bind mounts, image and
      // isolation flags), never a container carrying another run's credentials.
      if (kind === "oci" && !options.accessToken && !options.refreshToken) {
        const label = `io.horizon.launch=${createHash("sha256").update(JSON.stringify(args)).digest("hex")}`;
        const { stdout } = await execFileAsync(
          binary,
          ["ps", "--filter", `label=${label}`, "--format", "{{.Names}}"],
          { timeout: 5_000 },
        );
        if (stdout.trim() === containerName) return { id: options.sandboxId, kind, containerName };
        args.splice(1, 0, "--label", label);
      }
      await execFileAsync(binary, args, {
        timeout: 15_000,
        env: containerLaunchEnv(options),
      });
      return { id: options.sandboxId, kind, containerName };
    },

    async isAlive(handle) {
      return !stale.has(handle);
    },

    async exec(
      handle,
      command,
      timeoutMs = DEFAULT_SANDBOX_LIMITS.timeoutMs,
      extraEnv?: Readonly<Record<string, string>>,
    ): Promise<ExecResult> {
      if (command.length === 0) {
        throw new Error("Sandbox exec requires a non-empty command");
      }
      const safeEnvEntries = Object.entries(extraEnv ?? {}).filter(
        ([k]) => k === "PYTHONPATH" || k.startsWith("HORIZON_"),
      );
      const envFlags = safeEnvEntries.flatMap(([k]) => ["-e", k]);
      const childEnv =
        safeEnvEntries.length > 0
          ? { ...process.env, ...Object.fromEntries(safeEnvEntries) }
          : process.env;
      try {
        const { stdout, stderr } = await execFileAsync(
          binary,
          ["exec", ...envFlags, handle.containerName, ...command],
          { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: childEnv },
        );
        return { exitCode: 0, stdout, stderr, timedOut: false };
      } catch (err) {
        const e = err as {
          code?: number | string;
          killed?: boolean;
          stdout?: string;
          stderr?: string;
        };
        if (kind === "oci" && !e.killed) {
          // A failed user command alone does not imply expiry.
          const list = await execFileAsync(binary, ["ps", "--format", "{{.Names}}"], {
            timeout: 5_000,
          }).catch(() => undefined);
          if (list && !list.stdout.trim().split("\n").includes(handle.containerName))
            stale.add(handle);
        }
        return {
          exitCode: typeof e.code === "number" ? e.code : 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)),
          timedOut: Boolean(e.killed),
        };
      }
    },

    async stop(handle): Promise<void> {
      if (stale.has(handle)) return;
      try {
        await execFileAsync(binary, ["rm", "-f", handle.containerName], { timeout: 10_000 });
      } catch {
        // Container may already be stopped/removed via --rm.
      }
    },
  };
}

/**
 * Auto-detects the strongest local sandbox driver per ADR 0002 priority:
 * 1. Apple native `container` (dedicated microVM on Apple Silicon macOS)
 * 2. Podman / Docker (OCI containers on macOS or Linux)
 */
export async function detectLocalSandboxDriver(
  probeBinary: (binary: string) => Promise<boolean> = defaultProbeBinary,
): Promise<SandboxDriver | null> {
  const candidates: readonly { readonly kind: LocalSandboxKind; readonly binary: string }[] = [
    { kind: "apple-container", binary: "container" },
    { kind: "oci", binary: "podman" },
    { kind: "oci", binary: "docker" },
  ];

  for (const candidate of candidates) {
    if (await probeBinary(candidate.binary)) {
      return createContainerDriver(candidate.kind, candidate.binary);
    }
  }
  return null;
}

async function defaultProbeBinary(binary: string): Promise<boolean> {
  try {
    if (binary === "docker") {
      await execFileAsync(binary, ["info", "--format", "{{.ServerVersion}}"], { timeout: 3_000 });
      return true;
    }
    if (binary === "podman") {
      await execFileAsync(binary, ["info"], { timeout: 3_000 });
      return true;
    }
    await execFileAsync(binary, ["--version"], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}
