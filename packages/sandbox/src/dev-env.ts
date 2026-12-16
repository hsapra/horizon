import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { join, relative } from "node:path";
import {
  type BrowserRuntimeInfo,
  boundOutput,
  buildScrubbedEnv,
  detectBrowserRuntimes,
  detectSystemBrowserBinary,
  safeWorkspacePath,
} from "./environment.js";
import type { SandboxDriver, SandboxHandle } from "./types.js";

export interface DevServiceSpec {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly cwd?: string;
  readonly port?: number;
  readonly healthUrl?: string;
  readonly readinessTimeoutSec?: number;
}

export interface DevEnvironmentConfig {
  readonly repoDir?: string;
  readonly setupCommand?: string;
  readonly seedCommand?: string;
  readonly testCommand?: string;
  readonly services?: readonly DevServiceSpec[];
  readonly previewCommand?: string;
  readonly previewUrlPattern?: string;
}

export interface DevServiceRecord {
  readonly id: string;
  readonly name: string;
  readonly pid: number;
  readonly command: string;
  readonly cwd: string;
  readonly port?: number;
  readonly healthUrl?: string;
  readonly logPath: string;
  readonly startedAtMs: number;
}

export interface DevServiceStatus {
  readonly id: string;
  readonly name: string;
  readonly pid: number;
  readonly running: boolean;
  readonly ready: boolean;
  readonly port?: number;
  readonly healthUrl?: string;
  readonly logPath: string;
  readonly startedAtMs: number;
  readonly logTail?: string;
}

export interface DevEnvironmentInspection {
  readonly repoDir: string;
  readonly frontend: {
    readonly packageManager: "pnpm" | "npm" | "yarn" | "bun" | null;
    readonly dir: string | null;
    readonly nodeModulesInstalled: boolean;
  };
  readonly backend: {
    readonly runtime: "uv" | "poetry" | "pip" | "go" | "cargo" | null;
    readonly dir: string | null;
    readonly venvInstalled: boolean;
  };
  readonly infra: {
    readonly composeFiles: readonly string[];
    readonly hasMakefile: boolean;
    readonly workerHints: readonly string[];
    readonly previewScripts: readonly string[];
  };
  readonly browser: BrowserRuntimeInfo;
  readonly activeServices: readonly DevServiceStatus[];
  readonly repoConfig: DevEnvironmentConfig | null;
  readonly mergedConfig: DevEnvironmentConfig;
}

export interface DevEnvBootstrapOptions {
  readonly repoDir?: string;
  readonly setupCommand?: string;
  readonly seedCommand?: string;
  readonly runSeed?: boolean;
  readonly installBrowser?: boolean;
  readonly timeoutSec?: number;
}

export interface DevEnvBootstrapStep {
  readonly name: string;
  readonly command: string;
  readonly ok: boolean;
  readonly exitCode: number;
  readonly durationMs: number;
  readonly output: string;
}

export interface DevEnvBootstrapResult {
  readonly ok: boolean;
  readonly repoDir: string;
  readonly steps: readonly DevEnvBootstrapStep[];
  readonly browser: BrowserRuntimeInfo;
}

export interface PreviewDiscoveryRequest {
  readonly repoDir?: string;
  readonly repo?: string;
  readonly prNumber?: number;
  readonly branch?: string;
  readonly previewCommand?: string;
  readonly previewUrlPattern?: string;
  readonly timeoutSec?: number;
}

export interface PreviewDiscoveryResult {
  readonly ok: boolean;
  readonly previewUrl?: string;
  readonly healthy: boolean;
  readonly statusCode?: number;
  readonly source:
    | "preview-command"
    | "github-deployment"
    | "github-pr-comment"
    | "github-check"
    | "none";
  readonly detail: string;
}

export interface SandboxDevEnvRequest {
  readonly op: "inspect" | "bootstrap" | "start" | "status" | "logs" | "stop" | "preview";
  readonly repoDir?: string;
  readonly setupCommand?: string;
  readonly seedCommand?: string;
  readonly runSeed?: boolean;
  readonly installBrowser?: boolean;
  readonly services?: readonly DevServiceSpec[];
  readonly serviceIds?: readonly string[];
  readonly serviceId?: string;
  readonly tailLines?: number;
  readonly repo?: string;
  readonly prNumber?: number;
  readonly branch?: string;
  readonly previewCommand?: string;
  readonly previewUrlPattern?: string;
  readonly timeoutSec?: number;
}

const SERVICES_REGISTRY_REL = join(".sandbox-env", "services.json");
const LOGS_DIR_REL = join(".sandbox-env", "logs");
const FRONTEND_SUBDIRS = [".", "frontend", "web", "app", "client", "apps/web", "apps/frontend"];
const BACKEND_SUBDIRS = [
  ".",
  "backend",
  "api",
  "server",
  "apps/api",
  "apps/server",
  "services/api",
];

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sanitizeServiceId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!clean || clean.includes("..")) {
    throw new Error(`Invalid dev service id "${raw}"`);
  }
  return clean;
}

function sanitizeDevServiceSpec(raw: unknown): DevServiceSpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : "";
  const command = typeof rec.command === "string" && rec.command.trim() ? rec.command.trim() : "";
  if (!id || !command) {
    return null;
  }
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
  const cwd = typeof rec.cwd === "string" && rec.cwd.trim() ? rec.cwd.trim() : undefined;
  const port =
    typeof rec.port === "number" && Number.isInteger(rec.port) && rec.port > 0 && rec.port <= 65535
      ? rec.port
      : undefined;
  const healthUrl =
    typeof rec.healthUrl === "string" && rec.healthUrl.trim() ? rec.healthUrl.trim() : undefined;
  const readinessTimeoutSec =
    typeof rec.readinessTimeoutSec === "number" &&
    Number.isFinite(rec.readinessTimeoutSec) &&
    rec.readinessTimeoutSec > 0
      ? Math.min(180, Math.max(1, Math.floor(rec.readinessTimeoutSec)))
      : undefined;
  return {
    id: sanitizeServiceId(id),
    name,
    command,
    ...(cwd ? { cwd } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(healthUrl ? { healthUrl } : {}),
    ...(readinessTimeoutSec !== undefined ? { readinessTimeoutSec } : {}),
  };
}

export function sanitizeDevEnvironmentConfig(raw: unknown): DevEnvironmentConfig | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const str = (key: string): string | undefined => {
    const val = rec[key];
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  };
  const services = Array.isArray(rec.services)
    ? rec.services
        .map(sanitizeDevServiceSpec)
        .filter((s): s is DevServiceSpec => s !== null)
        .slice(0, 12)
    : undefined;
  const repoDir = str("repoDir");
  const setupCommand = str("setupCommand");
  const seedCommand = str("seedCommand");
  const testCommand = str("testCommand");
  const previewCommand = str("previewCommand");
  const previewUrlPattern = str("previewUrlPattern");
  return {
    ...(repoDir ? { repoDir } : {}),
    ...(setupCommand ? { setupCommand } : {}),
    ...(seedCommand ? { seedCommand } : {}),
    ...(testCommand ? { testCommand } : {}),
    ...(services && services.length > 0 ? { services } : {}),
    ...(previewCommand ? { previewCommand } : {}),
    ...(previewUrlPattern ? { previewUrlPattern } : {}),
  };
}

function resolveDefaultRepoRelDir(
  workspaceRoot: string,
  explicitRepoDir?: string,
  crewConfig?: DevEnvironmentConfig,
): string {
  if (explicitRepoDir?.trim()) {
    return explicitRepoDir.trim();
  }
  if (crewConfig?.repoDir?.trim()) {
    return crewConfig.repoDir.trim();
  }
  const reposDir = join(workspaceRoot, "repos");
  if (existsSync(reposDir)) {
    try {
      const dirs = readdirSync(reposDir, { withFileTypes: true }).filter((e) => e.isDirectory());
      const withConfig = dirs.find((d) =>
        existsSync(join(reposDir, d.name, ".horizon", "dev-env.json")),
      );
      if (withConfig) {
        return join("repos", withConfig.name);
      }
      if (dirs.length === 1 && dirs[0]) {
        return join("repos", dirs[0].name);
      }
    } catch {
      // Ignore unreadable repos directory.
    }
  }
  return ".";
}

/**
 * Loads optional `.horizon/dev-env.json` from the repo (or workspace root) and merges it
 * with crew-level `devEnvironment` settings (crew settings override repo defaults).
 */
export function loadRepoDevEnvConfig(
  workspaceRoot: string,
  repoDir?: string,
  crewConfig?: DevEnvironmentConfig,
): {
  readonly repoRelDir: string;
  readonly repoConfig: DevEnvironmentConfig | null;
  readonly mergedConfig: DevEnvironmentConfig;
} {
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const repoRelDir = resolveDefaultRepoRelDir(root, repoDir, crewConfig);
  const repoAbsDir = safeWorkspacePath(root, repoRelDir);

  let repoConfig: DevEnvironmentConfig | null = null;
  for (const candidate of [
    join(repoAbsDir, ".horizon", "dev-env.json"),
    join(root, ".horizon", "dev-env.json"),
  ]) {
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as unknown;
        repoConfig = sanitizeDevEnvironmentConfig(parsed);
        if (repoConfig) {
          break;
        }
      } catch {
        // Ignore malformed .horizon/dev-env.json.
      }
    }
  }

  const mergedConfig: DevEnvironmentConfig = {
    ...(repoConfig ?? {}),
    ...(crewConfig ?? {}),
    ...(crewConfig?.services && crewConfig.services.length > 0
      ? { services: crewConfig.services }
      : repoConfig?.services && repoConfig.services.length > 0
        ? { services: repoConfig.services }
        : {}),
    repoDir: crewConfig?.repoDir ?? repoConfig?.repoDir ?? repoRelDir,
  };

  return { repoRelDir, repoConfig, mergedConfig };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readServicesRegistry(workspaceRoot: string): DevServiceRecord[] {
  const regPath = safeWorkspacePath(workspaceRoot, SERVICES_REGISTRY_REL);
  if (!existsSync(regPath)) {
    return [];
  }
  try {
    const raw = JSON.parse(readFileSync(regPath, "utf8")) as unknown;
    if (!Array.isArray(raw)) {
      return [];
    }
    return raw.filter(
      (item): item is DevServiceRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).id === "string" &&
        typeof (item as Record<string, unknown>).pid === "number",
    );
  } catch {
    return [];
  }
}

function writeServicesRegistry(workspaceRoot: string, records: readonly DevServiceRecord[]): void {
  const regPath = safeWorkspacePath(workspaceRoot, SERVICES_REGISTRY_REL);
  mkdirSync(join(realpathSync(safeWorkspacePath(workspaceRoot, ".")), ".sandbox-env"), {
    recursive: true,
  });
  writeFileSync(regPath, JSON.stringify(records, null, 2), "utf8");
}

function checkTcpPort(port: number, timeoutMs = 450): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(false);
    }, timeoutMs);
    sock.once("connect", () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      sock.destroy();
      resolve(false);
    });
  });
}

async function checkHttpHealth(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1_500,
): Promise<{ readonly ok: boolean; readonly statusCode?: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);
    return { ok: res.status >= 200 && res.status < 400, statusCode: res.status };
  } catch {
    clearTimeout(timer);
    return { ok: false };
  }
}

export function readDevServiceLogs(
  workspaceRoot: string,
  serviceId: string,
  tailLines = 80,
): {
  readonly serviceId: string;
  readonly logPath: string;
  readonly exists: boolean;
  readonly output: string;
} {
  const cleanId = sanitizeServiceId(serviceId);
  const relPath = join(LOGS_DIR_REL, `${cleanId}.log`);
  const absPath = safeWorkspacePath(workspaceRoot, relPath);
  if (!existsSync(absPath)) {
    return { serviceId: cleanId, logPath: relPath, exists: false, output: "" };
  }
  const content = readFileSync(absPath, "utf8");
  const lines = content.split("\n");
  const boundedLines = Math.max(1, Math.min(400, Math.floor(tailLines)));
  const tail = lines.slice(-boundedLines).join("\n");
  return {
    serviceId: cleanId,
    logPath: relPath,
    exists: true,
    output: boundOutput(tail, 8_000),
  };
}

export async function getDevServicesStatus(
  workspaceRoot: string,
  fetchImpl: typeof fetch = fetch,
): Promise<readonly DevServiceStatus[]> {
  const records = readServicesRegistry(workspaceRoot);
  const statuses: DevServiceStatus[] = [];
  for (const rec of records) {
    const running = isPidAlive(rec.pid);
    let ready = running;
    if (running) {
      if (rec.healthUrl) {
        const health = await checkHttpHealth(rec.healthUrl, fetchImpl, 800);
        ready = health.ok;
      } else if (rec.port) {
        ready = await checkTcpPort(rec.port, 400);
      }
    }
    const logTail =
      !running || !ready ? readDevServiceLogs(workspaceRoot, rec.id, 30).output : undefined;
    statuses.push({
      id: rec.id,
      name: rec.name,
      pid: rec.pid,
      running,
      ready,
      ...(rec.port !== undefined ? { port: rec.port } : {}),
      ...(rec.healthUrl ? { healthUrl: rec.healthUrl } : {}),
      logPath: rec.logPath,
      startedAtMs: rec.startedAtMs,
      ...(logTail ? { logTail } : {}),
    });
  }
  return statuses;
}

async function terminateProcessGroup(pid: number): Promise<void> {
  if (!isPidAlive(pid)) {
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }
  }
}

export async function stopDevServices(
  workspaceRoot: string,
  serviceIds?: readonly string[],
): Promise<{ readonly ok: true; readonly stopped: readonly string[]; readonly remaining: number }> {
  const records = readServicesRegistry(workspaceRoot);
  const filter =
    serviceIds && serviceIds.length > 0
      ? new Set(serviceIds.map((id) => sanitizeServiceId(id)))
      : null;
  const toStop = records.filter((r) => !filter || filter.has(r.id));
  const kept = records.filter((r) => filter !== null && !filter.has(r.id));
  const stopped: string[] = [];

  for (const rec of toStop) {
    await terminateProcessGroup(rec.pid);
    stopped.push(rec.id);
  }
  writeServicesRegistry(workspaceRoot, kept);
  return { ok: true, stopped, remaining: kept.length };
}

export async function startDevServices(
  workspaceRoot: string,
  services: readonly DevServiceSpec[],
  options?: { readonly defaultCwd?: string; readonly fetchImpl?: typeof fetch },
): Promise<{
  readonly ok: boolean;
  readonly services: readonly DevServiceStatus[];
  readonly error?: string;
}> {
  if (services.length === 0) {
    return {
      ok: false,
      services: [],
      error:
        "No dev services specified. Pass services[] or configure them in crew devEnvironment / .horizon/dev-env.json.",
    };
  }
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const logsDirAbs = safeWorkspacePath(root, LOGS_DIR_REL);
  mkdirSync(logsDirAbs, { recursive: true });
  const fetchImpl = options?.fetchImpl ?? fetch;

  const cleanSpecs = services
    .map(sanitizeDevServiceSpec)
    .filter((s): s is DevServiceSpec => s !== null);
  if (cleanSpecs.length === 0) {
    return { ok: false, services: [], error: "No valid dev service definitions provided" };
  }

  // Idempotently replace existing services with the same IDs.
  await stopDevServices(
    root,
    cleanSpecs.map((s) => s.id),
  );

  const registry = readServicesRegistry(root);
  const results: DevServiceStatus[] = [];

  for (const svc of cleanSpecs) {
    const cwdRel = svc.cwd ?? options?.defaultCwd ?? ".";
    const cwdAbs = safeWorkspacePath(root, cwdRel);
    const logRel = join(LOGS_DIR_REL, `${svc.id}.log`);
    const logAbs = safeWorkspacePath(root, logRel);
    const fd = openSync(logAbs, "w");
    let pid = 0;
    try {
      const child = spawn("sh", ["-c", svc.command], {
        cwd: cwdAbs,
        env: buildScrubbedEnv(root),
        detached: true,
        stdio: ["ignore", fd, fd],
      });
      pid = child.pid ?? 0;
      child.unref();
    } finally {
      closeSync(fd);
    }

    const record: DevServiceRecord = {
      id: svc.id,
      name: svc.name,
      pid,
      command: svc.command,
      cwd: relative(root, cwdAbs) || ".",
      ...(svc.port !== undefined ? { port: svc.port } : {}),
      ...(svc.healthUrl ? { healthUrl: svc.healthUrl } : {}),
      logPath: logRel,
      startedAtMs: Date.now(),
    };
    registry.push(record);
    writeServicesRegistry(root, registry);

    const timeoutMs = (svc.readinessTimeoutSec ?? 30) * 1000;
    const deadline = Date.now() + timeoutMs;
    let ready = false;
    let running = isPidAlive(pid);

    if (svc.healthUrl || svc.port) {
      while (Date.now() < deadline) {
        running = isPidAlive(pid);
        if (!running) {
          break;
        }
        if (svc.healthUrl) {
          const check = await checkHttpHealth(svc.healthUrl, fetchImpl, 1_000);
          if (check.ok) {
            ready = true;
            break;
          }
        } else if (svc.port) {
          if (await checkTcpPort(svc.port, 400)) {
            ready = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 200));
      }
    } else {
      await new Promise((r) => setTimeout(r, 250));
      running = isPidAlive(pid);
      ready = running;
    }

    const logTail = !ready || !running ? readDevServiceLogs(root, svc.id, 40).output : undefined;
    results.push({
      id: svc.id,
      name: svc.name,
      pid,
      running,
      ready,
      ...(svc.port !== undefined ? { port: svc.port } : {}),
      ...(svc.healthUrl ? { healthUrl: svc.healthUrl } : {}),
      logPath: logRel,
      startedAtMs: record.startedAtMs,
      ...(logTail ? { logTail } : {}),
    });
  }

  return {
    ok: results.every((r) => r.running && r.ready),
    services: results,
  };
}

function detectFrontendStack(
  workspaceRoot: string,
  repoAbsDir: string,
): DevEnvironmentInspection["frontend"] {
  for (const sub of FRONTEND_SUBDIRS) {
    const dir = sub === "." ? repoAbsDir : join(repoAbsDir, sub);
    if (!existsSync(join(dir, "package.json"))) {
      continue;
    }
    const pm: DevEnvironmentInspection["frontend"]["packageManager"] = existsSync(
      join(dir, "pnpm-lock.yaml"),
    )
      ? "pnpm"
      : existsSync(join(dir, "yarn.lock"))
        ? "yarn"
        : existsSync(join(dir, "bun.lockb")) || existsSync(join(dir, "bun.lock"))
          ? "bun"
          : "npm";
    const nodeModulesInstalled =
      existsSync(join(dir, "node_modules")) || existsSync(join(repoAbsDir, "node_modules"));
    return {
      packageManager: pm,
      dir: relative(workspaceRoot, dir) || ".",
      nodeModulesInstalled,
    };
  }
  return { packageManager: null, dir: null, nodeModulesInstalled: false };
}

function detectBackendStack(
  workspaceRoot: string,
  repoAbsDir: string,
): DevEnvironmentInspection["backend"] {
  for (const sub of BACKEND_SUBDIRS) {
    const dir = sub === "." ? repoAbsDir : join(repoAbsDir, sub);
    if (!existsSync(dir)) {
      continue;
    }
    const hasUv = existsSync(join(dir, "uv.lock"));
    const hasPoetry = existsSync(join(dir, "poetry.lock"));
    const hasPyproject = existsSync(join(dir, "pyproject.toml"));
    const hasReqs = existsSync(join(dir, "requirements.txt"));
    const hasGo = existsSync(join(dir, "go.mod"));
    const hasCargo = existsSync(join(dir, "Cargo.toml"));

    if (hasUv || hasPoetry || hasPyproject || hasReqs) {
      const runtime: DevEnvironmentInspection["backend"]["runtime"] = hasUv
        ? "uv"
        : hasPoetry
          ? "poetry"
          : "pip";
      const venvInstalled =
        existsSync(join(dir, ".venv")) ||
        existsSync(join(dir, "venv")) ||
        existsSync(join(repoAbsDir, ".venv")) ||
        existsSync(join(repoAbsDir, "venv"));
      return {
        runtime,
        dir: relative(workspaceRoot, dir) || ".",
        venvInstalled,
      };
    }
    if (hasGo) {
      return { runtime: "go", dir: relative(workspaceRoot, dir) || ".", venvInstalled: true };
    }
    if (hasCargo) {
      return { runtime: "cargo", dir: relative(workspaceRoot, dir) || ".", venvInstalled: true };
    }
  }
  return { runtime: null, dir: null, venvInstalled: false };
}

function detectInfraHints(
  workspaceRoot: string,
  repoAbsDir: string,
): DevEnvironmentInspection["infra"] {
  const composeFiles: string[] = [];
  for (const name of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
    const full = join(repoAbsDir, name);
    if (existsSync(full)) {
      composeFiles.push(relative(workspaceRoot, full));
    }
  }
  const hasMakefile = existsSync(join(repoAbsDir, "Makefile"));

  const workerHints = new Set<string>();
  const probeFiles = [
    join(repoAbsDir, "package.json"),
    join(repoAbsDir, "pyproject.toml"),
    join(repoAbsDir, "requirements.txt"),
    ...composeFiles.map((rel) => join(workspaceRoot, rel)),
  ];
  for (const file of probeFiles) {
    if (!existsSync(file)) {
      continue;
    }
    try {
      const content = readFileSync(file, "utf8").slice(0, 32_000).toLowerCase();
      for (const keyword of ["temporal", "celery", "bullmq", "dramatiq", "sidekiq"]) {
        if (content.includes(keyword)) {
          workerHints.add(keyword);
        }
      }
    } catch {
      // Ignore unreadable files.
    }
  }
  if (existsSync(join(repoAbsDir, "workers")) || existsSync(join(repoAbsDir, "worker"))) {
    workerHints.add("worker-dir");
  }

  const previewScripts: string[] = [];
  for (const relDir of ["scripts", ".github/workflows", "bin"]) {
    const fullDir = join(repoAbsDir, relDir);
    if (!existsSync(fullDir)) {
      continue;
    }
    try {
      for (const entry of readdirSync(fullDir, { withFileTypes: true })) {
        if (entry.isFile() && /pr[_-]?preview|preview/i.test(entry.name)) {
          previewScripts.push(relative(workspaceRoot, join(fullDir, entry.name)));
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }

  return {
    composeFiles,
    hasMakefile,
    workerHints: [...workerHints],
    previewScripts,
  };
}

/**
 * Inspects stack readiness, browser automation runtimes, orchestration files,
 * `.horizon/dev-env.json`, and currently active background dev services without mutating anything.
 */
export async function inspectDevEnvironment(
  workspaceRoot: string,
  repoDir?: string,
  crewConfig?: DevEnvironmentConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<DevEnvironmentInspection> {
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const { repoRelDir, repoConfig, mergedConfig } = loadRepoDevEnvConfig(root, repoDir, crewConfig);
  const repoAbsDir = safeWorkspacePath(root, repoRelDir);

  return {
    repoDir: repoRelDir,
    frontend: detectFrontendStack(root, repoAbsDir),
    backend: detectBackendStack(root, repoAbsDir),
    infra: detectInfraHints(root, repoAbsDir),
    browser: detectBrowserRuntimes(root),
    activeServices: await getDevServicesStatus(root, fetchImpl),
    repoConfig,
    mergedConfig,
  };
}

/**
 * Bootstraps dependencies, optional synthetic data seed, and optional sandbox-local Playwright runtime.
 */
export async function bootstrapDevEnvironment(
  driver: SandboxDriver,
  handle: SandboxHandle,
  workspaceRoot: string,
  crewConfig: DevEnvironmentConfig | undefined,
  options: DevEnvBootstrapOptions = {},
  isContainer = false,
): Promise<DevEnvBootstrapResult> {
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const inspection = await inspectDevEnvironment(root, options.repoDir, crewConfig);
  const merged = inspection.mergedConfig;
  const timeoutMs = Math.min(300_000, Math.max(15_000, (options.timeoutSec ?? 180) * 1000));
  const containerRoot = isContainer ? "/workspace" : root;
  const steps: DevEnvBootstrapStep[] = [];

  const runCmd = async (name: string, cwdRel: string, command: string): Promise<boolean> => {
    const absCwd = safeWorkspacePath(root, cwdRel);
    const rel = relative(root, absCwd);
    const execCwd = rel && rel !== "." ? join(containerRoot, rel) : containerRoot;
    const t0 = Date.now();
    const res = await driver.exec(
      handle,
      ["sh", "-c", `cd ${shellQuote(execCwd)} && ${command}`],
      timeoutMs,
    );
    const ok = res.exitCode === 0 && !res.timedOut;
    steps.push({
      name,
      command,
      ok,
      exitCode: res.exitCode,
      durationMs: Date.now() - t0,
      output: boundOutput(`${res.stdout}\n${res.stderr}`.trim(), 3_000),
    });
    return ok;
  };

  const setupCmd = options.setupCommand?.trim() || merged.setupCommand?.trim();
  if (setupCmd) {
    await runCmd("setup", inspection.repoDir, setupCmd);
  } else {
    if (
      inspection.frontend.packageManager &&
      inspection.frontend.dir &&
      !inspection.frontend.nodeModulesInstalled
    ) {
      const pm = inspection.frontend.packageManager;
      const installCmd =
        pm === "pnpm"
          ? "pnpm install --frozen-lockfile || pnpm install"
          : pm === "yarn"
            ? "yarn install --frozen-lockfile || yarn install"
            : pm === "bun"
              ? "bun install"
              : "npm ci --prefer-offline || npm install";
      await runCmd(`frontend-${pm}-install`, inspection.frontend.dir, installCmd);
    }
    if (inspection.backend.runtime && inspection.backend.dir && !inspection.backend.venvInstalled) {
      if (inspection.backend.runtime === "uv") {
        await runCmd("backend-uv-sync", inspection.backend.dir, "uv sync");
      } else if (inspection.backend.runtime === "poetry") {
        await runCmd("backend-poetry-install", inspection.backend.dir, "poetry install");
      } else if (inspection.backend.runtime === "pip") {
        const backendAbs = safeWorkspacePath(root, inspection.backend.dir);
        const pipInstall = existsSync(join(backendAbs, "requirements.txt"))
          ? "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"
          : "python3 -m venv .venv && .venv/bin/pip install -e .";
        await runCmd("backend-pip-venv", inspection.backend.dir, pipInstall);
      }
    }
  }

  const seedCmd = options.seedCommand?.trim() || merged.seedCommand?.trim();
  const shouldSeed = options.runSeed === true || (options.runSeed !== false && Boolean(seedCmd));
  if (seedCmd && shouldSeed) {
    await runCmd("seed", inspection.repoDir, seedCmd);
  }

  if (options.installBrowser) {
    const currentBrowser = detectBrowserRuntimes(root);
    if (!currentBrowser.ready) {
      const sysChrome = detectSystemBrowserBinary();
      const pwDir = join(containerRoot, ".sandbox-env", "pw-node");
      const installBrowserCmd = sysChrome
        ? `mkdir -p ${shellQuote(pwDir)} && cd ${shellQuote(pwDir)} && { [ -f package.json ] || npm init -y >/dev/null 2>&1; } && npm install --no-audit --no-fund playwright-core`
        : `mkdir -p ${shellQuote(pwDir)} && cd ${shellQuote(pwDir)} && { [ -f package.json ] || npm init -y >/dev/null 2>&1; } && npm install --no-audit --no-fund playwright && npx playwright install chromium`;
      await runCmd("install-browser-runtime", ".", installBrowserCmd);
    }
  }

  const browser = detectBrowserRuntimes(root);
  return {
    ok: steps.every((s) => s.ok) && (!options.installBrowser || browser.ready),
    repoDir: inspection.repoDir,
    steps,
    browser,
  };
}

const NON_PREVIEW_HOST_RE =
  /^https?:\/\/([^/]*\.)?(github\.com|githubusercontent\.com|shields\.io|gravatar\.com|w3\.org|schema\.org|npmjs\.com|pypi\.org)(\/|$)/i;
const LIKELY_PREVIEW_URL_RE =
  /(preview|pr[-_]?\d+|staging|vercel\.app|netlify\.app|fly\.dev|onrender\.com|pages\.dev|railway\.app|ngrok|cloudflarepages|herokuapp\.com)/i;

export function extractPreviewUrl(
  text: string,
  pattern?: string,
  allowGenericHttp = false,
): string | null {
  if (!text) {
    return null;
  }
  if (pattern?.trim()) {
    try {
      const re = new RegExp(pattern.trim(), "i");
      const m = text.match(re);
      if (m?.[0] && /^https?:\/\//i.test(m[0])) {
        return m[0].replace(/[.,;)\]]+$/, "");
      }
    } catch {
      // Invalid user regex; fall back to standard URL scan.
    }
  }
  const matches = text.match(/https?:\/\/[^\s"'<>)\]]+/gi) ?? [];
  const cleaned = matches
    .map((u) => u.replace(/[.,;)\]]+$/, ""))
    .filter((u) => !NON_PREVIEW_HOST_RE.test(u));

  const preferred = cleaned.find((u) => LIKELY_PREVIEW_URL_RE.test(u));
  if (preferred) {
    return preferred;
  }
  return allowGenericHttp ? (cleaned[0] ?? null) : null;
}

async function fetchJsonSafe(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  try {
    const res = await fetchImpl(url, { headers });
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * Discovers or launches a full-stack PR preview environment via:
 * 1. Configured `previewCommand` inside the sandbox (substituting `{pr}` / `{branch}` + env vars)
 * 2. Host-side GitHub API discovery across Deployments, PR comments, commit statuses, and check runs
 * Followed by an HTTP healthcheck so `sandbox.browser` can verify immediately.
 */
export async function discoverOrLaunchPreviewEnv(params: {
  readonly driver: SandboxDriver;
  readonly handle: SandboxHandle;
  readonly workspaceRoot: string;
  readonly crewConfig?: DevEnvironmentConfig;
  readonly request: PreviewDiscoveryRequest;
  readonly githubToken?: string;
  readonly fetchImpl?: typeof fetch;
  readonly isContainer?: boolean;
}): Promise<PreviewDiscoveryResult> {
  const root = realpathSync(safeWorkspacePath(params.workspaceRoot, "."));
  const fetchImpl = params.fetchImpl ?? fetch;
  const { repoRelDir, mergedConfig } = loadRepoDevEnvConfig(
    root,
    params.request.repoDir,
    params.crewConfig,
  );
  const previewCommand =
    params.request.previewCommand?.trim() || mergedConfig.previewCommand?.trim();
  const previewUrlPattern =
    params.request.previewUrlPattern?.trim() || mergedConfig.previewUrlPattern?.trim();

  let previewUrl: string | null = null;
  let source: PreviewDiscoveryResult["source"] = "none";
  let detail = "";

  // 1. Custom repo/crew previewCommand
  if (previewCommand) {
    const prNum =
      typeof params.request.prNumber === "number" && Number.isInteger(params.request.prNumber)
        ? String(params.request.prNumber)
        : "";
    const branch =
      typeof params.request.branch === "string"
        ? params.request.branch.trim().replace(/[^a-zA-Z0-9._/-]+/g, "")
        : "";
    const substituted = previewCommand.replaceAll("{pr}", prNum).replaceAll("{branch}", branch);
    const envPrefix = [
      prNum ? `HORIZON_PR_NUMBER=${shellQuote(prNum)}` : "",
      branch ? `HORIZON_BRANCH=${shellQuote(branch)}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    const containerRoot = params.isContainer ? "/workspace" : root;
    const repoAbs = safeWorkspacePath(root, repoRelDir);
    const rel = relative(root, repoAbs);
    const execCwd = rel && rel !== "." ? join(containerRoot, rel) : containerRoot;
    const timeoutMs = Math.min(
      300_000,
      Math.max(15_000, (params.request.timeoutSec ?? 120) * 1000),
    );
    const res = await params.driver.exec(
      params.handle,
      [
        "sh",
        "-c",
        `cd ${shellQuote(execCwd)} && ${envPrefix ? `${envPrefix} ` : ""}${substituted}`,
      ],
      timeoutMs,
    );
    const combined = `${res.stdout}\n${res.stderr}`;
    previewUrl = extractPreviewUrl(combined, previewUrlPattern, true);
    if (previewUrl) {
      source = "preview-command";
      detail = `Launched/discovered preview via previewCommand (exit ${res.exitCode})`;
    } else {
      detail = `previewCommand exited ${res.exitCode} without outputting a preview URL: ${boundOutput(combined.trim(), 500)}`;
    }
  }

  // 2. Host-side GitHub API discovery (Deployments -> PR comments -> Commit statuses / Check runs)
  const repoSlug = params.request.repo?.trim() ?? "";
  const prNumber = params.request.prNumber;
  if (!previewUrl && params.githubToken && repoSlug.includes("/") && typeof prNumber === "number") {
    const [owner, repo] = repoSlug.split("/", 2);
    if (owner && repo) {
      const ghHeaders = {
        authorization: `Bearer ${params.githubToken}`,
        accept: "application/vnd.github+json",
        "user-agent": "horizon-control-plane",
      };
      const prData = (await fetchJsonSafe(
        `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
        ghHeaders,
        fetchImpl,
      )) as { head?: { sha?: string } } | null;
      const headSha = prData?.head?.sha;

      // 2a. GitHub Deployments
      if (headSha) {
        const deployments = (await fetchJsonSafe(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments?sha=${encodeURIComponent(headSha)}&per_page=8`,
          ghHeaders,
          fetchImpl,
        )) as { id?: number; environment?: string }[] | null;
        if (Array.isArray(deployments)) {
          for (const dep of deployments) {
            if (!dep.id) {
              continue;
            }
            const statuses = (await fetchJsonSafe(
              `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments/${dep.id}/statuses?per_page=5`,
              ghHeaders,
              fetchImpl,
            )) as { environment_url?: string; target_url?: string; state?: string }[] | null;
            if (!Array.isArray(statuses)) {
              continue;
            }
            for (const st of statuses) {
              const candidate = st.environment_url || st.target_url || "";
              const extracted = extractPreviewUrl(candidate, previewUrlPattern, true);
              if (extracted) {
                previewUrl = extracted;
                source = "github-deployment";
                detail = `Discovered from GitHub deployment "${dep.environment ?? "preview"}" (${st.state ?? "unknown"})`;
                break;
              }
            }
            if (previewUrl) {
              break;
            }
          }
        }
      }

      // 2b. PR comments (scan newest first)
      if (!previewUrl) {
        const comments = (await fetchJsonSafe(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments?per_page=30`,
          ghHeaders,
          fetchImpl,
        )) as { body?: string; user?: { login?: string } }[] | null;
        if (Array.isArray(comments)) {
          for (const comment of [...comments].reverse()) {
            const extracted = extractPreviewUrl(comment.body ?? "", previewUrlPattern, false);
            if (extracted) {
              previewUrl = extracted;
              source = "github-pr-comment";
              detail = `Discovered from PR #${prNumber} comment by ${comment.user?.login ?? "bot"}`;
              break;
            }
          }
        }
      }

      // 2c. Commit statuses & Check runs
      if (!previewUrl && headSha) {
        const commitStatuses = (await fetchJsonSafe(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/statuses`,
          ghHeaders,
          fetchImpl,
        )) as { target_url?: string; context?: string }[] | null;
        if (Array.isArray(commitStatuses)) {
          for (const st of commitStatuses) {
            const extracted = extractPreviewUrl(st.target_url ?? "", previewUrlPattern, false);
            if (extracted) {
              previewUrl = extracted;
              source = "github-check";
              detail = `Discovered from commit status "${st.context ?? "preview"}"`;
              break;
            }
          }
        }
      }
      if (!previewUrl && headSha) {
        const checkRuns = (await fetchJsonSafe(
          `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(headSha)}/check-runs`,
          ghHeaders,
          fetchImpl,
        )) as {
          check_runs?: { name?: string; details_url?: string; output?: { summary?: string } }[];
        } | null;
        for (const cr of checkRuns?.check_runs ?? []) {
          const text = `${cr.details_url ?? ""}\n${cr.output?.summary ?? ""}`;
          const extracted = extractPreviewUrl(text, previewUrlPattern, false);
          if (extracted) {
            previewUrl = extracted;
            source = "github-check";
            detail = `Discovered from check run "${cr.name ?? "preview"}"`;
            break;
          }
        }
      }
    }
  }

  if (!previewUrl) {
    return {
      ok: false,
      healthy: false,
      source: "none",
      detail:
        detail ||
        "No PR preview environment URL found. Configure previewCommand / previewUrlPattern in .horizon/dev-env.json or pass repo + prNumber with GitHub connected.",
    };
  }

  const health = await checkHttpHealth(previewUrl, fetchImpl, 8_000);
  return {
    ok: true,
    previewUrl,
    healthy: health.ok,
    ...(health.statusCode !== undefined ? { statusCode: health.statusCode } : {}),
    source,
    detail: health.ok
      ? `${detail} · HTTP ${health.statusCode}`
      : `${detail} · healthcheck ${health.statusCode ? `returned HTTP ${health.statusCode}` : "unreachable"}`,
  };
}
