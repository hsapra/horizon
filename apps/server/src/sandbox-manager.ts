import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { Crew, SandboxPool } from "@horizon/core";
import { EntityMailbox } from "@horizon/runtime";
import {
  DEFAULT_SANDBOX_IMAGE,
  type SandboxBrowserRequest,
  type SandboxBrowserResult,
  type SandboxCapabilities,
  type SandboxDevEnvRequest,
  type SandboxDriver,
  type SandboxFsRequest,
  type SandboxHandle,
  type SandboxProviderRegistry,
  bootstrapDevEnvironment,
  boundOutput,
  createScopedWorkspaceDriver,
  detectBrowserRuntimes,
  detectLocalSandboxDriver,
  discoverOrLaunchPreviewEnv,
  executeFsOperation,
  getDevServicesStatus,
  inspectDevEnvironment,
  loadRepoDevEnvConfig,
  probeSandboxCapabilities,
  readDevServiceLogs,
  runSandboxBrowser,
  safeWorkspacePath,
  startDevServices,
  stopDevServices,
  writePythonSdk,
} from "@horizon/sandbox";
import type { AgentDesktops } from "./agent-desktop.js";
import type { CodeModeBridge } from "./code-mode-bridge.js";
import { crewSlug } from "./daemon-helpers.js";
import {
  buildCodeCommand,
  runRemoteCode,
  runRemoteFs,
  runRemoteStatus,
  runRemoteWorktree,
} from "./sandbox-remote-ops.js";
import { syncGitHubRepo } from "./sandbox-repo-sync.js";
import type { EncryptedHostVault } from "./vault.js";

const execFileAsync = promisify(execFile);

interface SandboxLease {
  readonly crewId: string;
  readonly poolId: string;
  readonly workspaceDir: string;
  readonly driver: SandboxDriver;
  readonly handle: SandboxHandle;
  readonly isolation: SandboxCapabilities["isolation"];
  readonly capabilities: SandboxCapabilities;
  paused: boolean;
}

export interface SandboxManagerOptions {
  readonly desktops?: AgentDesktops;
  readonly dataDir: string;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxRegistry: SandboxProviderRegistry;
  readonly getPools: () => readonly SandboxPool[];
  readonly getPoolConfig?: (poolId: string, providerId: string) => Record<string, string>;
  readonly getControlPlaneUrl: () => string;
  readonly fetchImpl?: typeof fetch;
  /** Optional fail-closed Code-Mode loopback proxy bridge for `sandbox.runCode`. */
  readonly codeModeBridge?: CodeModeBridge;
  /** Disables container daemon probing in unit tests for deterministic fast execution. */
  readonly skipContainerProbes?: boolean;
}

export interface SandboxExecInput {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutSec?: number;
  /** Optional stdout character cap (default 8,000; up to 512,000 for raw file hydration). */
  readonly maxStdoutChars?: number;
}

export interface SandboxExecOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly isolation: SandboxCapabilities["isolation"];
}

export interface SandboxRepoSyncInput {
  readonly owner: string;
  readonly repo: string;
  readonly branch?: string;
  readonly dir?: string;
}

export interface SandboxRunCodeInput {
  readonly path: string;
  readonly args?: readonly string[];
  readonly input?: Record<string, unknown>;
  readonly timeoutSec?: number;
  /** Optional explicit tool allowlist pinned to this program version. */
  readonly pinnedAllowedTools?: readonly string[];
  /** Optional SHA-256 digest checked fail-closed before granting pinned Code-Mode tokens. */
  readonly expectedVersionHash?: string;
}

export interface SandboxWorktreeInput {
  readonly op: "create" | "remove" | "list";
  readonly repoDir: string;
  readonly name?: string;
  readonly branch?: string;
  readonly base?: string;
  readonly linkDirs?: readonly string[];
}

async function hasLocalImage(binary: string, image: string): Promise<boolean> {
  try {
    await execFileAsync(binary, ["image", "inspect", image], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

async function resolveLocalImage(binary: string): Promise<string | null> {
  for (const candidate of [DEFAULT_SANDBOX_IMAGE, "node:22-bookworm-slim", "node:22-slim"]) {
    if (await hasLocalImage(binary, candidate)) {
      return candidate;
    }
  }
  return null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export interface SandboxManager {
  workspaceDirFor(crewId: string): string;
  desktopFor?(crew: Crew): AgentDesktops | undefined;
  exec(crew: Crew, input: SandboxExecInput, agentId?: string): Promise<SandboxExecOutput>;
  fs(crew: Crew, req: SandboxFsRequest): Promise<Record<string, unknown>>;
  repoSync(crew: Crew, input: SandboxRepoSyncInput): Promise<Record<string, unknown>>;
  worktree(crew: Crew, input: SandboxWorktreeInput): Promise<Record<string, unknown>>;
  browser(crew: Crew, req: SandboxBrowserRequest, agentId?: string): Promise<SandboxBrowserResult>;
  devEnv(crew: Crew, req: SandboxDevEnvRequest): Promise<Record<string, unknown>>;
  runCode(crew: Crew, input: SandboxRunCodeInput): Promise<Record<string, unknown>>;
  status(crew: Crew): Promise<Record<string, unknown>>;
  pauseIdle(crewId: string): Promise<void>;
  disposeAll(): Promise<void>;
}

/**
 * Manages persistent, pool-aware per-crew sandbox leases decoupled from crew session logs:
 * - Assigned cloud pools stay on their chosen provider, including during outages.
 * - Local OCI / Apple Container when daemon + image are available (zero host secrets, read-only rootfs)
 * - Strictly scoped local workspace fallback with positive env allowlist when no container daemon is running
 */
export function createSandboxManager(options: SandboxManagerOptions): SandboxManager {
  const leases = new Map<string, SandboxLease>();
  // Serialize lease transitions only. Commands on a healthy lease can run concurrently.
  const transitions = new EntityMailbox();
  const pending = new Set<Promise<SandboxLease>>();
  let disposed = false;
  const sdkDir = resolve(options.dataDir, "sandbox-sdk");
  mkdirSync(sdkDir, { recursive: true });
  writePythonSdk(sdkDir);

  function workspaceDirFor(crewId: string): string {
    const dir = resolve(options.dataDir, "crews", crewSlug(crewId));
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function resolveProviderId(pool?: SandboxPool): string | null {
    if (!pool) {
      return null;
    }
    if (pool.providerId?.trim()) {
      return pool.providerId.trim();
    }
    if (pool.provider === "horizond-remote") return "remote-runner";
    if (pool.provider === "mac-mini-local") {
      return null;
    }
    return pool.provider;
  }

  function buildFullProviderConfig(pool: SandboxPool, providerId: string): Record<string, string> {
    const merged: Record<string, string> = {
      ...(options.getPoolConfig?.(pool.id, providerId) ?? {}),
    };
    const plugin = options.sandboxRegistry.get(providerId);
    for (const field of plugin?.manifest.configFields ?? []) {
      if (field.type === "secret") {
        const secretVal =
          options.secretVault.getNamed(`sandbox:${pool.id}:${field.key}`) ??
          options.secretVault.getNamed(`sandbox:${providerId}:${field.key}`) ??
          (field.key === "apiKey" || field.key === "tokenSecret"
            ? options.secretVault.getNamed(`sandbox:${providerId}`)
            : undefined);
        if (secretVal && !merged[field.key]) {
          merged[field.key] = secretVal;
        }
      }
    }
    const legacyApiKey = options.secretVault.getNamed(`sandbox:${providerId}`);
    if (legacyApiKey && !merged.apiKey && !merged.tokenSecret) {
      merged.apiKey = legacyApiKey;
    }
    // Environment variable fallbacks for 12-factor / AWS / Docker deployments (BYOK).
    if (providerId === "modal") {
      if (!merged.tokenId && process.env.MODAL_TOKEN_ID?.trim()) {
        merged.tokenId = process.env.MODAL_TOKEN_ID.trim();
      }
      if (!merged.tokenSecret && process.env.MODAL_TOKEN_SECRET?.trim()) {
        merged.tokenSecret = process.env.MODAL_TOKEN_SECRET.trim();
      }
    } else if (providerId === "e2b" && !merged.apiKey && process.env.E2B_API_KEY?.trim()) {
      merged.apiKey = process.env.E2B_API_KEY.trim();
    } else if (providerId === "daytona" && !merged.apiKey && process.env.DAYTONA_API_KEY?.trim()) {
      merged.apiKey = process.env.DAYTONA_API_KEY.trim();
    }
    return merged;
  }

  function sandboxIdentity(crew: Crew, poolId: string): string {
    // Two installations may use identical paths and crew IDs on a shared cloud account.
    const path = join(options.dataDir, "sandbox-namespace");
    if (!existsSync(path)) writeFileSync(path, randomUUID(), { flag: "wx", mode: 0o600 });
    const namespace = readFileSync(path, "utf8").trim();
    if (!namespace) throw new Error("Empty sandbox namespace");
    return `crew-${createHash("sha256")
      .update(JSON.stringify([namespace, poolId, crew.id]))
      .digest("hex")
      .slice(0, 24)}`;
  }

  async function createLease(crew: Crew, pool?: SandboxPool): Promise<SandboxLease> {
    const workspaceDir = workspaceDirFor(crew.id);
    const poolId = pool?.id ?? "local";
    const providerId = resolveProviderId(pool);
    const sandboxId = sandboxIdentity(crew, poolId);

    async function launch(
      driver: SandboxDriver,
      isolation: SandboxLease["isolation"],
      image?: string,
    ): Promise<SandboxLease> {
      const url = options.getControlPlaneUrl();
      const handle = await driver.start({
        sandboxId:
          driver.kind === "apple-container" ? `${sandboxId}-${Date.now().toString(36)}` : sandboxId,
        workspaceDir,
        sdkDir,
        image,
        proxyUrl:
          isolation === "container" ? url.replace("127.0.0.1", "host.docker.internal") : url,
        accessToken: "",
        refreshToken: "",
      });
      try {
        const capabilities = await probeSandboxCapabilities(driver, handle, isolation);
        return {
          crewId: crew.id,
          poolId,
          workspaceDir,
          driver,
          handle,
          isolation,
          capabilities,
          paused: false,
        };
      } catch (error) {
        await driver.stop(handle).catch(() => undefined);
        throw error;
      }
    }

    // A cloud API outage or expired handle must never move a command onto the host.
    if (pool && providerId && providerId !== "local-container") {
      const config = buildFullProviderConfig(pool, providerId);
      const driver = await options.sandboxRegistry.createDriver(providerId, config);
      return launch(driver, "cloud-microvm", config.image || config.template);
    }

    if (!options.skipContainerProbes) {
      const driver = await detectLocalSandboxDriver();
      if (driver) {
        const config = pool ? options.getPoolConfig?.(pool.id, "local-container") : undefined;
        const image = config?.image?.trim() || (await resolveLocalImage(driver.binary));
        if (image) return launch(driver, "container", image);
      }
    }
    return launch(createScopedWorkspaceDriver(workspaceDir), "scoped-host");
  }

  async function release(lease: SandboxLease): Promise<void> {
    if (lease.isolation === "scoped-host")
      await stopDevServices(lease.workspaceDir).catch(() => undefined);
    await lease.driver.stop(lease.handle);
    leases.delete(lease.crewId);
  }

  async function acquire(crew: Crew): Promise<SandboxLease> {
    if (disposed) throw new Error("Sandbox manager is closed");
    const transition = transitions.enqueue(crew.id, async () => {
      if (disposed) throw new Error("Sandbox manager is closed");
      const pools = options.getPools();
      const pool = pools.find((p) => p.id === crew.sandboxPoolId);
      const existing = leases.get(crew.id);
      if (!pool && (pools.length || existing?.isolation === "cloud-microvm")) {
        throw new Error("Assigned sandbox pool is unavailable");
      }
      if (existing) {
        if (existing.poolId === (pool?.id ?? "local")) {
          if (existing.paused && existing.driver.resume) {
            try {
              await existing.driver.resume(existing.handle);
              existing.paused = false;
              return existing;
            } catch (error) {
              // A transient outage does not prove that the original VM is gone.
              if ((await existing.driver.isAlive?.(existing.handle)) !== false) throw error;
            }
          } else if ((await existing.driver.isAlive?.(existing.handle)) !== false) return existing;
        }
        await release(existing);
      }
      const lease = await createLease(crew, pool);
      leases.set(crew.id, lease);
      if (disposed) throw new Error("Sandbox manager closed during startup");
      return lease;
    });
    pending.add(transition);
    try {
      return await transition;
    } finally {
      pending.delete(transition);
    }
  }

  function desktopFor(crew: Crew) {
    const pools = options.getPools();
    const pool = pools.find((p) => p.id === crew.sandboxPoolId);
    const provider = resolveProviderId(pool);
    if (disposed || (!pool && pools.length) || (provider && provider !== "local-container"))
      return undefined;
    return options.desktops;
  }
  return {
    workspaceDirFor,
    desktopFor,

    async exec(crew, input, agentId): Promise<SandboxExecOutput> {
      const desktop = desktopFor(crew);
      if (agentId && desktop) return desktop.exec(crew.id, agentId, input);
      const lease = await acquire(crew);
      const timeoutMs = Math.min(180_000, Math.max(5_000, (input.timeoutSec ?? 60) * 1000));
      const root = safeWorkspacePath(lease.workspaceDir, ".");
      const relCwd = input.cwd ? relative(root, safeWorkspacePath(root, input.cwd)) : ".";
      const baseDir =
        lease.isolation === "container" || lease.isolation === "cloud-microvm"
          ? "/workspace"
          : root;
      const targetCwd = relCwd && relCwd !== "." ? join(baseDir, relCwd) : baseDir;
      const wrapped = `cd ${shellQuote(targetCwd)} && ${input.command}`;

      const t0 = Date.now();
      const res = await lease.driver.exec(lease.handle, ["sh", "-c", wrapped], timeoutMs);
      const stdoutLimit =
        typeof input.maxStdoutChars === "number" && Number.isFinite(input.maxStdoutChars)
          ? Math.min(512_000, Math.max(1_000, Math.floor(input.maxStdoutChars)))
          : 8_000;
      return {
        exitCode: res.exitCode,
        stdout: boundOutput(res.stdout, stdoutLimit),
        stderr: boundOutput(res.stderr, 4_000),
        timedOut: res.timedOut,
        durationMs: Date.now() - t0,
        isolation: lease.isolation,
      };
    },

    async fs(crew, req): Promise<Record<string, unknown>> {
      const lease = await acquire(crew);
      if (lease.isolation === "cloud-microvm") {
        return runRemoteFs(lease.driver, lease.handle, req);
      }
      return executeFsOperation(lease.workspaceDir, req);
    },

    async repoSync(crew, input): Promise<Record<string, unknown>> {
      const lease = await acquire(crew);
      return syncGitHubRepo(
        lease.workspaceDir,
        input,
        options.secretVault.getNamed("github"),
        lease.isolation === "cloud-microvm" ? lease : undefined,
      );
    },

    async browser(crew, req, agentId): Promise<SandboxBrowserResult> {
      const desktop = desktopFor(crew);
      if (agentId && desktop) return desktop.browser(crew.id, agentId, req);
      const lease = await acquire(crew);
      return runSandboxBrowser(
        lease.driver,
        lease.handle,
        lease.workspaceDir,
        agentId
          ? {
              ...req,
              storageStateName: createHash("sha256")
                .update(JSON.stringify([crew.id, agentId, req.storageStateName]))
                .digest("hex")
                .slice(0, 32),
            }
          : req,
        lease.isolation === "container",
      );
    },

    async devEnv(crew, req): Promise<Record<string, unknown>> {
      const lease = await acquire(crew);
      const fetchImpl = options.fetchImpl ?? fetch;
      const isContainer = lease.isolation === "container";
      if (req.op === "inspect") {
        const inspected = await inspectDevEnvironment(
          lease.workspaceDir,
          req.repoDir,
          crew.devEnvironment,
          fetchImpl,
        );
        return inspected as unknown as Record<string, unknown>;
      }
      if (req.op === "bootstrap") {
        const result = await bootstrapDevEnvironment(
          lease.driver,
          lease.handle,
          lease.workspaceDir,
          crew.devEnvironment,
          {
            ...(req.repoDir ? { repoDir: req.repoDir } : {}),
            ...(req.setupCommand ? { setupCommand: req.setupCommand } : {}),
            ...(req.seedCommand ? { seedCommand: req.seedCommand } : {}),
            ...(req.runSeed !== undefined ? { runSeed: req.runSeed } : {}),
            ...(req.installBrowser !== undefined ? { installBrowser: req.installBrowser } : {}),
            ...(req.timeoutSec !== undefined ? { timeoutSec: req.timeoutSec } : {}),
          },
          isContainer,
        );
        return result as unknown as Record<string, unknown>;
      }
      // startDevServices spawns host processes. An isolated lease must never run
      // repository commands or manage process IDs on the control plane.
      if ((req.op === "start" || req.op === "stop") && lease.isolation !== "scoped-host") {
        return {
          error: "service_management_unavailable",
          message: "Run development services inside this sandbox using sandbox.exec.",
        };
      }
      if (req.op === "start") {
        const { repoRelDir, mergedConfig } = loadRepoDevEnvConfig(
          lease.workspaceDir,
          req.repoDir,
          crew.devEnvironment,
        );
        const services =
          req.services && req.services.length > 0 ? req.services : (mergedConfig.services ?? []);
        const started = await startDevServices(lease.workspaceDir, services, {
          defaultCwd: repoRelDir,
          fetchImpl,
        });
        return started as unknown as Record<string, unknown>;
      }
      if (req.op === "status") {
        return {
          services: await getDevServicesStatus(lease.workspaceDir, fetchImpl),
          browser: detectBrowserRuntimes(lease.workspaceDir),
        };
      }
      if (req.op === "logs") {
        if (!req.serviceId?.trim()) {
          return { error: "sandbox.devEnv logs requires a serviceId" };
        }
        return readDevServiceLogs(
          lease.workspaceDir,
          req.serviceId,
          req.tailLines ?? 80,
        ) as unknown as Record<string, unknown>;
      }
      if (req.op === "stop") {
        return (await stopDevServices(lease.workspaceDir, req.serviceIds)) as unknown as Record<
          string,
          unknown
        >;
      }
      if (req.op === "preview") {
        const ghToken = options.secretVault.getNamed("github");
        const discovered = await discoverOrLaunchPreviewEnv({
          driver: lease.driver,
          handle: lease.handle,
          workspaceRoot: lease.workspaceDir,
          ...(crew.devEnvironment ? { crewConfig: crew.devEnvironment } : {}),
          request: {
            ...(req.repoDir ? { repoDir: req.repoDir } : {}),
            ...(req.repo ? { repo: req.repo } : {}),
            ...(req.prNumber !== undefined ? { prNumber: req.prNumber } : {}),
            ...(req.branch ? { branch: req.branch } : {}),
            ...(req.previewCommand ? { previewCommand: req.previewCommand } : {}),
            ...(req.previewUrlPattern ? { previewUrlPattern: req.previewUrlPattern } : {}),
            ...(req.timeoutSec !== undefined ? { timeoutSec: req.timeoutSec } : {}),
          },
          ...(ghToken ? { githubToken: ghToken } : {}),
          fetchImpl,
          isContainer,
        });
        return discovered as unknown as Record<string, unknown>;
      }
      return { error: `Unsupported sandbox.devEnv op "${String(req.op)}"` };
    },

    async runCode(crew, input): Promise<Record<string, unknown>> {
      const lease = await acquire(crew);
      if (lease.isolation === "cloud-microvm") {
        return runRemoteCode(lease.driver, lease.handle, input);
      }
      const root = safeWorkspacePath(lease.workspaceDir, ".");
      const hostTarget = safeWorkspacePath(root, input.path);
      if (!existsSync(hostTarget)) {
        return { error: `Code file not found: ${input.path}` };
      }
      const deterministic = input.expectedVersionHash !== undefined;
      if (deterministic) {
        const actualHash = createHash("sha256").update(readFileSync(hostTarget)).digest("hex");
        if (actualHash !== input.expectedVersionHash) {
          return {
            error: "program_version_hash_mismatch",
            expectedVersionHash: input.expectedVersionHash,
            actualVersionHash: actualHash,
            path: input.path,
          };
        }
        if (input.pinnedAllowedTools?.length && !options.codeModeBridge) {
          return { error: "program_requires_code_mode_bridge", path: input.path };
        }
      }
      const rel = relative(root, hostTarget);
      const baseDir = lease.isolation === "container" ? "/workspace" : root;
      const execTarget = join(baseDir, rel);
      const ext = extname(hostTarget).toLowerCase();
      const runner =
        ext === ".py"
          ? "python3"
          : ext === ".js" || ext === ".mjs" || ext === ".cjs"
            ? "node"
            : ext === ".sh"
              ? "sh"
              : null;
      if (!runner) {
        return {
          error: `Unsupported runnable file extension "${ext}" (use .py, .js, .mjs, or .sh)`,
        };
      }

      const inputFile = input.input === undefined ? "" : `code-input-${randomUUID()}.json`;
      const stdin = inputFile ? ` < ${shellQuote(join(baseDir, ".sandbox-env", inputFile))}` : "";
      const cmd = `cd ${shellQuote(baseDir)} && ${buildCodeCommand(execTarget, runner, input, stdin)}`;
      const timeoutSec = Math.min(180, Math.max(5, Math.round(input.timeoutSec ?? 60)));
      const timeoutMs = timeoutSec * 1000;
      const t0 = Date.now();
      const codeModeSession = options.codeModeBridge
        ? await options.codeModeBridge.prepareRun(crew, {
            relPath: rel,
            timeoutSec,
            deterministic,
            ...(input.pinnedAllowedTools ? { pinnedAllowedTools: input.pinnedAllowedTools } : {}),
          })
        : null;
      const codeModeEnv = codeModeSession
        ? {
            PYTHONPATH: lease.isolation === "container" ? "/horizon-sdk" : sdkDir,
            HORIZON_PROXY_URL:
              lease.isolation === "container"
                ? codeModeSession.proxyUrl.replace("127.0.0.1", "host.docker.internal")
                : codeModeSession.proxyUrl,
            HORIZON_ACCESS_TOKEN: codeModeSession.accessToken,
            HORIZON_REFRESH_TOKEN: codeModeSession.refreshToken,
          }
        : undefined;
      let res: Awaited<ReturnType<typeof lease.driver.exec>>;
      try {
        if (inputFile) {
          const envDir = safeWorkspacePath(root, ".sandbox-env");
          mkdirSync(envDir, { recursive: true });
          writeFileSync(join(envDir, inputFile), JSON.stringify(input.input), { flag: "wx" });
        }
        res = await lease.driver.exec(lease.handle, ["sh", "-c", cmd], timeoutMs, codeModeEnv);
      } finally {
        codeModeSession?.revoke();
        if (inputFile)
          rmSync(safeWorkspacePath(root, join(".sandbox-env", inputFile)), { force: true });
      }
      let parsedJson: unknown;
      try {
        const trimmed = res.stdout.trim();
        if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
          parsedJson = JSON.parse(trimmed);
        }
      } catch {
        // Plain text stdout is fine.
      }
      return {
        exitCode: res.exitCode,
        stdout: boundOutput(res.stdout, 8_000),
        stderr: boundOutput(res.stderr, 4_000),
        ...(parsedJson !== undefined ? { json: parsedJson } : {}),
        ...(codeModeSession
          ? {
              codeMode: {
                enabled: true,
                runId: codeModeSession.runId,
                promotedScript: codeModeSession.isPromotedScript,
                allowedToolCount: codeModeSession.allowedTools.length,
              },
            }
          : {}),
        timedOut: res.timedOut,
        durationMs: Date.now() - t0,
        isolation: lease.isolation,
        path: rel,
      };
    },

    async worktree(crew, input): Promise<Record<string, unknown>> {
      const lease = await acquire(crew);
      if (lease.isolation === "cloud-microvm") {
        return runRemoteWorktree(lease.driver, lease.handle, input);
      }
      const root = safeWorkspacePath(lease.workspaceDir, ".");
      const repoHost = safeWorkspacePath(root, input.repoDir);
      if (!existsSync(join(repoHost, ".git"))) {
        return { error: `Git repository not found at ${input.repoDir}` };
      }
      if (input.op === "list") {
        const { stdout } = await execFileAsync("git", ["worktree", "list", "--porcelain"], {
          cwd: repoHost,
          timeout: 10_000,
        });
        const worktrees = stdout
          .split(/\n\n+/)
          .map((block) => {
            const wt = block.match(/^worktree (.+)$/m)?.[1];
            const br = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
            return wt ? { path: relative(root, wt) || ".", ...(br ? { branch: br } : {}) } : null;
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);
        return { repoDir: input.repoDir, worktrees };
      }
      const slug = (input.name ?? input.branch ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64);
      if (!slug) {
        return { error: "sandbox.worktree requires a non-empty name or branch" };
      }
      const worktreesRoot = join(root, "worktrees");
      mkdirSync(worktreesRoot, { recursive: true });
      const targetHost = safeWorkspacePath(root, join("worktrees", slug));
      const relTarget = relative(root, targetHost);

      if (input.op === "remove") {
        await execFileAsync("git", ["worktree", "remove", "--force", targetHost], {
          cwd: repoHost,
          timeout: 15_000,
        });
        return { ok: true, removed: relTarget };
      }

      const branch = input.branch?.trim();
      const base = input.base?.trim() || "HEAD";
      if (!existsSync(targetHost)) {
        if (branch) {
          let branchExists = false;
          try {
            await execFileAsync(
              "git",
              ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
              {
                cwd: repoHost,
                timeout: 5_000,
              },
            );
            branchExists = true;
          } catch {
            branchExists = false;
          }
          const addArgs = branchExists
            ? ["worktree", "add", targetHost, branch]
            : ["worktree", "add", "-b", branch, targetHost, base];
          await execFileAsync("git", addArgs, { cwd: repoHost, timeout: 30_000 });
        } else {
          await execFileAsync("git", ["worktree", "add", "--detach", targetHost, base], {
            cwd: repoHost,
            timeout: 30_000,
          });
        }
      }

      const linked: string[] = [];
      for (const rawDir of input.linkDirs ?? []) {
        const clean = rawDir.trim().replace(/^\/+/, "");
        if (!clean || clean.includes("..")) {
          continue;
        }
        const src = safeWorkspacePath(repoHost, clean);
        const dst = safeWorkspacePath(targetHost, clean);
        if (existsSync(src) && !existsSync(dst)) {
          symlinkSync(src, dst, "dir");
          linked.push(clean);
        }
      }
      return {
        ok: true,
        path: relTarget,
        ...(branch ? { branch } : {}),
        ...(linked.length > 0 ? { linkedDirs: linked } : {}),
      };
    },

    async status(crew): Promise<Record<string, unknown>> {
      const lease = await acquire(crew);
      if (lease.isolation === "cloud-microvm") {
        const remote = await runRemoteStatus(lease.driver, lease.handle);
        return {
          isolation: lease.isolation,
          capabilities: lease.capabilities,
          repos: remote.repos,
          screenshots: remote.screenshots,
        };
      }
      const reposDir = join(lease.workspaceDir, "repos");
      const screenshotsDir = join(lease.workspaceDir, ".artifacts", "screenshots");
      const browser = detectBrowserRuntimes(lease.workspaceDir);
      const devServices = await getDevServicesStatus(
        lease.workspaceDir,
        options.fetchImpl ?? fetch,
      );
      return {
        isolation: lease.isolation,
        capabilities: {
          ...lease.capabilities,
          playwright: lease.capabilities.playwright || browser.ready,
        },
        browser,
        devServices,
        repos: existsSync(reposDir) ? readdirSync(reposDir) : [],
        screenshots: existsSync(screenshotsDir)
          ? readdirSync(screenshotsDir).map((f) => `.artifacts/screenshots/${f}`)
          : [],
      };
    },

    async pauseIdle(crewId): Promise<void> {
      await options.desktops?.stop(crewId);
      await transitions.enqueue(crewId, async () => {
        const lease = leases.get(crewId);
        if (!lease || lease.paused) return;
        if (lease.driver.pause && lease.driver.resume) {
          await lease.driver.pause(lease.handle);
          lease.paused = true;
        } else if (lease.isolation === "cloud-microvm") {
          await release(lease);
        }
      });
    },

    async disposeAll(): Promise<void> {
      disposed = true;
      await options.desktops?.stop();
      await Promise.allSettled(pending);
      await Promise.allSettled(
        Array.from(leases.keys(), (id) =>
          transitions.enqueue(id, async () => {
            const lease = leases.get(id);
            if (lease) await release(lease);
          }),
        ),
      );
    },
  };
}
