export type LocalSandboxKind = "apple-container" | "oci" | "scoped-host";

export interface SandboxLimits {
  readonly memoryMb: number;
  readonly cpus: number;
  readonly pidsLimit: number;
  readonly timeoutMs: number;
  readonly shmSizeMb?: number;
}

export interface SandboxStartOptions {
  readonly sandboxId: string;
  readonly workspaceDir: string;
  readonly sdkDir: string;
  /** Unix socket path (Linux / Apple Container) OR host HTTP URL (macOS Docker Desktop). */
  readonly proxySocketPath?: string;
  readonly proxyUrl?: string;
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly image?: string;
  readonly limits?: Partial<SandboxLimits>;
}

export interface SandboxHandle {
  readonly id: string;
  readonly kind: LocalSandboxKind;
  readonly containerName: string;
}

export interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export interface SandboxDriver {
  readonly kind: LocalSandboxKind;
  readonly binary: string;
  start(options: SandboxStartOptions): Promise<SandboxHandle>;
  exec(
    handle: SandboxHandle,
    command: readonly string[],
    timeoutMs?: number,
    extraEnv?: Readonly<Record<string, string>>,
  ): Promise<ExecResult>;
  /** False only on confirmed expiry. Transport uncertainty must never retry a command. */
  isAlive?(handle: SandboxHandle): Promise<boolean>;
  pause?(handle: SandboxHandle): Promise<void>;
  resume?(handle: SandboxHandle): Promise<void>;
  stop(handle: SandboxHandle): Promise<void>;
}

export const DEFAULT_SANDBOX_IMAGE = "horizon-sandbox:py312-node22";

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  memoryMb: 1024,
  cpus: 2,
  pidsLimit: 256,
  timeoutMs: 60_000,
  shmSizeMb: 256,
};
