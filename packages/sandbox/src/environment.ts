import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_SANDBOX_LIMITS,
  type ExecResult,
  type SandboxDriver,
  type SandboxHandle,
} from "./types.js";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([".git", "node_modules", ".sandbox-env", ".venv", "__pycache__"]);

/**
 * Resolves a relative workspace path strictly inside `workspaceRoot`.
 * Rejects `..` escapes, absolute host paths outside root, and symlink escapes.
 */
export function safeWorkspacePath(workspaceRoot: string, relPath = "."): string {
  const root = resolve(workspaceRoot);
  mkdirSync(root, { recursive: true });
  const realRoot = realpathSync(root);
  const cleaned = relPath.trim().replace(/^\/+/, "") || ".";
  const candidate = resolve(realRoot, cleaned);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Path "${relPath}" escapes the sandbox workspace`);
  }
  // Check nearest existing ancestor for symlink escape
  let check = candidate;
  while (!existsSync(check) && check !== realRoot) {
    check = dirname(check);
  }
  if (existsSync(check)) {
    const realExisting = realpathSync(check);
    if (realExisting !== realRoot && !realExisting.startsWith(`${realRoot}${sep}`)) {
      throw new Error(`Path "${relPath}" resolves outside the sandbox workspace`);
    }
  }
  return candidate;
}

/**
 * Strict positive allowlist environment for sandboxed local processes.
 * Zero host secrets (API keys, GitHub/Slack/AWS tokens) are ever inherited.
 */
export function buildScrubbedEnv(
  workspaceRoot: string,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const envDir = join(resolve(workspaceRoot), ".sandbox-env");
  const homeDir = join(envDir, "home");
  const tmpDir = join(envDir, "tmp");
  const cacheDir = join(envDir, "cache");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const defaultPwPath =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : join(homedir(), ".cache", "ms-playwright"));

  const safePath =
    process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

  const env: Record<string, string> = {
    PATH: safePath,
    HOME: homeDir,
    TMPDIR: tmpDir,
    XDG_CACHE_HOME: cacheDir,
    XDG_CONFIG_HOME: join(envDir, "config"),
    npm_config_cache: join(cacheDir, "npm"),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    TERM: "xterm-256color",
    CI: "true",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    ...(existsSync(defaultPwPath) ? { PLAYWRIGHT_BROWSERS_PATH: defaultPwPath } : {}),
    ...(extraEnv ?? {}),
  };
  return env;
}

/** Caps command output while keeping both the beginning and the tail (test failure summaries). */
export function boundOutput(text: string, maxChars = 8_000): string {
  if (text.length <= maxChars) {
    return text;
  }
  const headChars = Math.floor(maxChars * 0.42);
  const tailChars = Math.floor(maxChars * 0.52);
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n... [truncated ${omitted} chars] ...\n${text.slice(-tailChars)}`;
}

/**
 * Strict allowlist for per-exec Code-Mode environment injection.
 * Only `PYTHONPATH` and `HORIZON_*` runtime bridge variables are permitted;
 * arbitrary host secrets or provider API keys are always dropped.
 */
export function filterCodeModeEnv(
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  if (!extraEnv) {
    return {};
  }
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(extraEnv)) {
    if (key === "PYTHONPATH" || key.startsWith("HORIZON_")) {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * Fallback SandboxDriver rooted strictly inside a crew workspace with a scrubbed env allowlist.
 * Used when no local OCI/Apple Container daemon or cloud MicroVM is available.
 */
export function createScopedWorkspaceDriver(workspaceRoot: string): SandboxDriver {
  const root = resolve(workspaceRoot);
  return {
    kind: "scoped-host",
    binary: "scoped-host",

    async start(options): Promise<SandboxHandle> {
      mkdirSync(resolve(options.workspaceDir), { recursive: true });
      return {
        id: options.sandboxId,
        kind: "scoped-host",
        containerName: resolve(options.workspaceDir),
      };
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
      const [bin, ...args] = command;
      if (!bin) {
        throw new Error("Sandbox exec requires an executable");
      }
      const cwd = handle.containerName || root;
      mkdirSync(cwd, { recursive: true });
      try {
        const { stdout, stderr } = await execFileAsync(bin, args, {
          cwd,
          env: buildScrubbedEnv(cwd, filterCodeModeEnv(extraEnv)),
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
        });
        return { exitCode: 0, stdout, stderr, timedOut: false };
      } catch (err) {
        const e = err as {
          code?: number | string;
          killed?: boolean;
          signal?: string;
          stdout?: string;
          stderr?: string;
        };
        return {
          exitCode: typeof e.code === "number" ? e.code : 1,
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? (err instanceof Error ? err.message : String(err)),
          timedOut: Boolean(e.killed || e.signal === "SIGTERM"),
        };
      }
    },

    async stop(): Promise<void> {
      // Scoped host workspaces persist on disk across runs.
    },
  };
}

export type SandboxFsRequest =
  | { readonly op: "list"; readonly path?: string; readonly maxDepth?: number }
  | {
      readonly op: "read";
      readonly path: string;
      readonly startLine?: number;
      readonly endLine?: number;
    }
  | { readonly op: "write"; readonly path: string; readonly content: string }
  | {
      readonly op: "patch";
      readonly path: string;
      readonly find: string;
      readonly replace: string;
      readonly replaceAll?: boolean;
    }
  | {
      readonly op: "search";
      readonly query: string;
      readonly path?: string;
      readonly caseSensitive?: boolean;
    }
  | { readonly op: "delete"; readonly path: string };

export function executeFsOperation(
  workspaceRoot: string,
  req: SandboxFsRequest,
): Record<string, unknown> {
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));

  if (req.op === "list") {
    const target = safeWorkspacePath(root, req.path ?? ".");
    if (!existsSync(target)) {
      return { path: req.path ?? ".", entries: [] };
    }
    const maxDepth = Math.min(5, Math.max(1, req.maxDepth ?? 3));
    const entries: { path: string; type: "file" | "dir"; bytes?: number }[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > maxDepth || entries.length >= 200) {
        return;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) {
          continue;
        }
        const full = join(dir, entry.name);
        const rel = relative(root, full);
        if (entry.isDirectory()) {
          entries.push({ path: rel, type: "dir" });
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          entries.push({ path: rel, type: "file", bytes: statSync(full).size });
        }
        if (entries.length >= 200) {
          break;
        }
      }
    };
    walk(target, 1);
    return { path: relative(root, target) || ".", count: entries.length, entries };
  }

  if (req.op === "read") {
    const target = safeWorkspacePath(root, req.path);
    if (!existsSync(target) || lstatSync(target).isDirectory()) {
      return { error: `File not found: ${req.path}` };
    }
    const raw = readFileSync(target, "utf8");
    const lines = raw.split("\n");
    const totalLines = lines.length;
    const start = Math.max(1, Math.floor(req.startLine ?? 1));
    const requestedEnd =
      req.endLine !== undefined
        ? Math.min(totalLines, Math.max(start, Math.floor(req.endLine)))
        : totalLines;
    const slice = lines.slice(start - 1, requestedEnd).join("\n");
    const maxChars = 10_000;
    const truncated = slice.length > maxChars || requestedEnd < totalLines;
    const content = slice.length > maxChars ? slice.slice(0, maxChars) : slice;
    const actualEnd = start + content.split("\n").length - 1;
    return {
      path: relative(root, target),
      startLine: start,
      endLine: Math.min(totalLines, actualEnd),
      totalLines,
      truncated,
      content,
    };
  }

  if (req.op === "write") {
    const target = safeWorkspacePath(root, req.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, req.content, "utf8");
    return {
      ok: true,
      path: relative(root, target),
      bytes: Buffer.byteLength(req.content, "utf8"),
      lines: req.content.split("\n").length,
    };
  }

  if (req.op === "patch") {
    const target = safeWorkspacePath(root, req.path);
    if (!existsSync(target) || lstatSync(target).isDirectory()) {
      return { error: `File not found: ${req.path}` };
    }
    if (!req.find) {
      return { error: "patch requires a non-empty 'find' string" };
    }
    const existing = readFileSync(target, "utf8");
    const occurrences = existing.split(req.find).length - 1;
    if (occurrences === 0) {
      return { error: `Target snippet not found in ${req.path}` };
    }
    if (occurrences > 1 && !req.replaceAll) {
      return {
        error: `Target snippet matched ${occurrences} times in ${req.path}; provide more surrounding context or set replaceAll: true`,
      };
    }
    const updated = req.replaceAll
      ? existing.split(req.find).join(req.replace)
      : existing.replace(req.find, req.replace);
    writeFileSync(target, updated, "utf8");
    return {
      ok: true,
      path: relative(root, target),
      replacements: req.replaceAll ? occurrences : 1,
    };
  }

  if (req.op === "search") {
    const query = req.query.trim();
    if (!query) {
      return { error: "search requires a non-empty query" };
    }
    const needle = req.caseSensitive ? query : query.toLowerCase();
    const base = safeWorkspacePath(root, req.path ?? ".");
    const matches: { path: string; line: number; text: string }[] = [];
    const scanFile = (filePath: string) => {
      if (matches.length >= 60) {
        return;
      }
      const st = statSync(filePath);
      if (st.size > 512 * 1024) {
        return;
      }
      const content = readFileSync(filePath, "utf8");
      if (content.includes("\0")) {
        return;
      }
      const lines = content.split("\n");
      for (let idx = 0; idx < lines.length; idx += 1) {
        const lineText = lines[idx] ?? "";
        const hay = req.caseSensitive ? lineText : lineText.toLowerCase();
        if (hay.includes(needle)) {
          matches.push({
            path: relative(root, filePath),
            line: idx + 1,
            text: lineText.trim().slice(0, 200),
          });
          if (matches.length >= 60) {
            return;
          }
        }
      }
    };
    const walk = (dir: string) => {
      if (matches.length >= 60) {
        return;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (SKIP_DIRS.has(entry.name)) {
          continue;
        }
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          scanFile(full);
        }
      }
    };
    if (existsSync(base)) {
      if (lstatSync(base).isDirectory()) {
        walk(base);
      } else {
        scanFile(base);
      }
    }
    return { query, count: matches.length, matches };
  }

  // delete
  const target = safeWorkspacePath(root, req.path);
  if (target === root) {
    return { error: "Cannot delete workspace root" };
  }
  if (!existsSync(target)) {
    return { ok: true, deleted: false, path: req.path };
  }
  rmSync(target, { recursive: true, force: true });
  return { ok: true, deleted: true, path: relative(root, target) };
}

export interface SandboxCapabilities {
  readonly isolation: "container" | "cloud-microvm" | "scoped-host";
  readonly runtime: string;
  readonly node: string | null;
  readonly python: string | null;
  readonly git: string | null;
  readonly playwright: boolean;
  readonly xvfb: boolean;
}

export async function probeSandboxCapabilities(
  driver: SandboxDriver,
  handle: SandboxHandle,
  isolation: SandboxCapabilities["isolation"],
): Promise<SandboxCapabilities> {
  const probe = [
    "node_v=$(node -v 2>/dev/null || true)",
    "py_v=$(python3 --version 2>/dev/null || true)",
    "git_v=$(git --version 2>/dev/null || true)",
    'pw_py=$(if [ -x .sandbox-env/pw-venv/bin/python ] && .sandbox-env/pw-venv/bin/python -c "import playwright" 2>/dev/null; then echo 1; elif python3 -c "import playwright" 2>/dev/null; then echo 1; else echo 0; fi)',
    "pw_node=$(node -e \"const fs=require('fs'),p=require('path');const dirs=['.sandbox-env/pw-node/node_modules','.sandbox-env/node_modules','node_modules'];let ok=false;for(const d of dirs){for(const pkg of ['playwright','playwright-core']){if(fs.existsSync(p.join(d,pkg,'package.json'))){ok=true;break}}if(ok)break}if(!ok){try{require.resolve('playwright');ok=true}catch{try{require.resolve('playwright-core');ok=true}catch{}}}process.stdout.write(ok?'1':'0')\" 2>/dev/null || echo 0)",
    'pw=$(if [ "$pw_py" = "1" ] || [ "$pw_node" = "1" ]; then echo 1; else echo 0; fi)',
    "xv=$(command -v Xvfb >/dev/null 2>&1 && echo 1 || echo 0)",
    'printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$node_v" "$py_v" "$git_v" "$pw" "$xv"',
  ].join("; ");

  const res = await driver.exec(handle, ["sh", "-c", probe], 8_000);
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error("Sandbox capability probe failed. Check the provider and image.");
  }
  const [node, python, git, pw, xv] = res.stdout.split("\n").map((s) => s.trim());
  return {
    isolation,
    runtime: driver.binary,
    node: node || null,
    python: python || null,
    git: git || null,
    playwright: pw === "1",
    xvfb: xv === "1",
  };
}

export interface BrowserActionStep {
  readonly action:
    | "click"
    | "fill"
    | "select"
    | "press"
    | "wait"
    | "waitForSelector"
    | "waitForUrl"
    | "assertText"
    | "eval";
  readonly selector?: string;
  readonly value?: string;
  readonly key?: string;
  readonly text?: string;
  readonly url?: string;
  readonly script?: string;
  readonly ms?: number;
  readonly timeoutMs?: number;
}

export interface BrowserNetworkRequest {
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly resourceType: string;
  readonly durationMs?: number;
  readonly responseExcerpt?: string;
}

export interface SandboxBrowserRequest {
  readonly url: string;
  readonly startCommand?: string;
  readonly cwd?: string;
  readonly port?: number;
  readonly waitMs?: number;
  readonly screenshotName?: string;
  readonly steps?: readonly BrowserActionStep[];
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly captureNetwork?: boolean;
  readonly storageStateName?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface SandboxBrowserResult {
  readonly ok: boolean;
  readonly url: string;
  readonly runtime?: "python-playwright" | "node-playwright";
  readonly status?: number;
  readonly title?: string;
  readonly textExcerpt?: string;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly string[];
  readonly networkRequests?: readonly BrowserNetworkRequest[];
  readonly stepResults: readonly unknown[];
  readonly screenshotPath?: string;
  readonly storageStateSaved?: string;
  readonly serverLog?: string;
  readonly error?: string;
}

export interface BrowserRuntimeInfo {
  readonly ready: boolean;
  readonly preferredRuntime: "python-playwright" | "node-playwright" | null;
  readonly pythonPlaywright: {
    readonly available: boolean;
    readonly binary?: string;
  };
  readonly nodePlaywright: {
    readonly available: boolean;
    readonly packageName?: "playwright" | "playwright-core";
    readonly modulePath?: string;
  };
  readonly systemBrowserBinary: string | null;
}

const SYSTEM_BROWSER_CANDIDATES: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
];

export function detectSystemBrowserBinary(): string | null {
  const envCandidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    process.env.CHROME_PATH,
  ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  for (const candidate of [...envCandidates, ...SYSTEM_BROWSER_CANDIDATES]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function canImportPythonPlaywright(pythonBin: string): boolean {
  try {
    execFileSync(pythonBin, ["-c", "import playwright"], {
      timeout: 3_000,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function collectNodeModuleCandidates(workspaceRoot: string): string[] {
  const candidates: string[] = [
    join(workspaceRoot, ".sandbox-env", "pw-node", "node_modules"),
    join(workspaceRoot, ".sandbox-env", "node_modules"),
    join(workspaceRoot, "node_modules"),
  ];
  const reposDir = join(workspaceRoot, "repos");
  if (existsSync(reposDir)) {
    try {
      for (const entry of readdirSync(reposDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        const repoRoot = join(reposDir, entry.name);
        candidates.push(join(repoRoot, "node_modules"));
        for (const sub of ["frontend", "web", "app", "client", "apps/web", "packages/web"]) {
          candidates.push(join(repoRoot, sub, "node_modules"));
        }
      }
    } catch {
      // Ignore unreadable repos directory.
    }
  }
  if (process.env.NODE_PATH) {
    for (const part of process.env.NODE_PATH.split(process.platform === "win32" ? ";" : ":")) {
      if (part.trim()) {
        candidates.push(part.trim());
      }
    }
  }
  candidates.push("/opt/homebrew/lib/node_modules", "/usr/local/lib/node_modules");
  const npxDir = join(homedir(), ".npm", "_npx");
  if (existsSync(npxDir)) {
    try {
      for (const entry of readdirSync(npxDir, { withFileTypes: true }).slice(0, 12)) {
        if (entry.isDirectory()) {
          candidates.push(join(npxDir, entry.name, "node_modules"));
        }
      }
    } catch {
      // Ignore unreadable npx cache.
    }
  }
  return [...new Set(candidates)];
}

export function detectBrowserRuntimes(workspaceRoot: string): BrowserRuntimeInfo {
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const systemBrowserBinary = detectSystemBrowserBinary();

  // 1. Sandbox-local Python Playwright venv, then system python3
  let pyAvailable = false;
  let pyBinary: string | undefined;
  const venvPy = join(root, ".sandbox-env", "pw-venv", "bin", "python");
  if (existsSync(venvPy) && canImportPythonPlaywright(venvPy)) {
    pyAvailable = true;
    pyBinary = venvPy;
  } else if (canImportPythonPlaywright("python3")) {
    pyAvailable = true;
    pyBinary = "python3";
  }

  // 2. Node Playwright (playwright or playwright-core) across sandbox, workspace, repo, or global paths
  let nodeAvailable = false;
  let nodePkg: "playwright" | "playwright-core" | undefined;
  let nodeModulePath: string | undefined;
  for (const nmDir of collectNodeModuleCandidates(root)) {
    if (!existsSync(nmDir)) {
      continue;
    }
    for (const pkg of ["playwright", "playwright-core"] as const) {
      const pkgDir = join(nmDir, pkg);
      if (existsSync(join(pkgDir, "package.json"))) {
        nodeAvailable = true;
        nodePkg = pkg;
        nodeModulePath = pkgDir;
        break;
      }
    }
    if (nodeAvailable) {
      break;
    }
  }

  const preferredRuntime: BrowserRuntimeInfo["preferredRuntime"] = pyAvailable
    ? "python-playwright"
    : nodeAvailable
      ? "node-playwright"
      : null;

  return {
    ready: preferredRuntime !== null,
    preferredRuntime,
    pythonPlaywright: pyAvailable
      ? { available: true, ...(pyBinary ? { binary: pyBinary } : {}) }
      : { available: false },
    nodePlaywright: nodeAvailable
      ? {
          available: true,
          ...(nodePkg ? { packageName: nodePkg } : {}),
          ...(nodeModulePath ? { modulePath: nodeModulePath } : {}),
        }
      : { available: false },
    systemBrowserBinary,
  };
}

export function resolveStorageStatePath(
  workspaceRoot: string,
  storageStateName: string,
  isContainer = false,
): { readonly relPath: string; readonly hostPath: string; readonly execPath: string } {
  const trimmed = storageStateName.trim();
  if (
    !trimmed ||
    trimmed.length > 64 ||
    trimmed.includes("..") ||
    trimmed.startsWith(".") ||
    !/^[a-zA-Z0-9._-]+$/.test(trimmed)
  ) {
    throw new Error(
      `Invalid storageStateName "${storageStateName}": use 1-64 alphanumeric, dot, dash, or underscore characters without path traversal`,
    );
  }
  const cleanName = trimmed.replace(/\.json$/i, "");
  if (!cleanName || cleanName.includes("..")) {
    throw new Error(`Invalid storageStateName "${storageStateName}"`);
  }
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const relPath = join(".sandbox-env", "browser-state", `${cleanName}.json`);
  const hostPath = safeWorkspacePath(root, relPath);
  const execPath = join(isContainer ? "/workspace" : root, relPath);
  return { relPath, hostPath, execPath };
}

const BROWSER_HARNESS_PY = `
import json, os, signal, socket, subprocess, sys, time

spec = json.loads(sys.stdin.read())
server_proc = None
server_log_path = os.path.join(spec["workspace"], ".sandbox-env", "browser-server.log")

def wait_port(port, timeout_s):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", int(port)), timeout=0.4):
                return True
        except OSError:
            time.sleep(0.2)
    return False

result = {
    "ok": False,
    "url": spec["url"],
    "runtime": "python-playwright",
    "consoleErrors": [],
    "pageErrors": [],
    "failedRequests": [],
    "networkRequests": [],
    "stepResults": [],
}

try:
    if spec.get("startCommand"):
        os.makedirs(os.path.dirname(server_log_path), exist_ok=True)
        log_file = open(server_log_path, "w")
        server_proc = subprocess.Popen(
            ["sh", "-c", spec["startCommand"]],
            cwd=spec["cwd"],
            stdout=log_file,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        if spec.get("port"):
            if not wait_port(spec["port"], max(2.0, spec.get("waitMs", 10000) / 1000.0)):
                result["error"] = f"App server did not listen on port {spec['port']} within timeout"
        else:
            time.sleep(min(5.0, spec.get("waitMs", 2000) / 1000.0))

    if not result.get("error"):
        from playwright.sync_api import sync_playwright
        vp = spec.get("viewport") or {"width": 1280, "height": 800}
        capture_network = spec.get("captureNetwork", True) is not False
        storage_state_path = spec.get("storageStatePath")
        sys_browser = spec.get("systemBrowserBinary")
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(headless=True)
            except Exception as launch_err:
                if sys_browser and os.path.exists(sys_browser):
                    browser = p.chromium.launch(headless=True, executable_path=sys_browser)
                else:
                    raise launch_err
            ctx_kwargs = {"viewport": vp}
            if spec.get("headers"):
                ctx_kwargs["extra_http_headers"] = spec["headers"]
            if storage_state_path and os.path.exists(storage_state_path):
                ctx_kwargs["storage_state"] = storage_state_path
            context = browser.new_context(**ctx_kwargs)
            page = context.new_page()
            req_times = {}
            def on_request(r):
                req_times[id(r)] = time.time()
            def on_response(r):
                status = r.status
                url = r.url
                if status >= 400:
                    result["failedRequests"].append(f"{status} {url}")
                if not capture_network or len(result["networkRequests"]) >= 60:
                    return
                rtype = r.request.resource_type
                is_api = rtype in ("fetch", "xhr", "document") or status >= 400 or "/api/" in url or "/graphql" in url
                if not is_api:
                    return
                started = req_times.get(id(r.request))
                dur_ms = int((time.time() - started) * 1000) if started else None
                entry = {
                    "method": r.request.method,
                    "url": url,
                    "status": status,
                    "resourceType": rtype,
                }
                if dur_ms is not None:
                    entry["durationMs"] = dur_ms
                try:
                    ctype = (r.headers.get("content-type") or "").lower()
                    if status >= 400 or "json" in ctype or "graphql" in url or "text/plain" in ctype:
                        body_txt = r.text()
                        if body_txt:
                            entry["responseExcerpt"] = body_txt.strip()[:400]
                except Exception:
                    pass
                result["networkRequests"].append(entry)

            page.on("request", on_request)
            page.on("console", lambda m: result["consoleErrors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: result["pageErrors"].append(str(e)))
            page.on("response", on_response)
            resp = page.goto(spec["url"], wait_until="networkidle", timeout=20000)
            result["status"] = resp.status if resp else None
            assertion_failed = False
            for step in spec.get("steps") or []:
                act = step.get("action")
                timeout_ms = int(step.get("timeoutMs") or 5000)
                if act == "click" and step.get("selector"):
                    page.locator(step["selector"]).first.click(timeout=timeout_ms)
                    result["stepResults"].append({"action": "click", "selector": step["selector"], "ok": True})
                elif act == "fill" and step.get("selector"):
                    page.locator(step["selector"]).first.fill(str(step.get("value", "")), timeout=timeout_ms)
                    result["stepResults"].append({"action": "fill", "selector": step["selector"], "ok": True})
                elif act == "select" and step.get("selector"):
                    page.locator(step["selector"]).first.select_option(str(step.get("value", "")), timeout=timeout_ms)
                    result["stepResults"].append({"action": "select", "selector": step["selector"], "value": step.get("value", ""), "ok": True})
                elif act == "press":
                    key_name = str(step.get("key") or step.get("value") or "Enter")
                    if step.get("selector"):
                        page.locator(step["selector"]).first.press(key_name, timeout=timeout_ms)
                    else:
                        page.keyboard.press(key_name)
                    result["stepResults"].append({"action": "press", "key": key_name, "ok": True})
                elif act == "wait":
                    page.wait_for_timeout(int(step.get("ms", 500)))
                    result["stepResults"].append({"action": "wait", "ok": True})
                elif act == "waitForSelector" and step.get("selector"):
                    page.wait_for_selector(step["selector"], timeout=int(step.get("timeoutMs") or 8000))
                    result["stepResults"].append({"action": "waitForSelector", "selector": step["selector"], "ok": True})
                elif act == "waitForUrl" and (step.get("url") or step.get("value")):
                    target_url = str(step.get("url") or step.get("value"))
                    page.wait_for_url(target_url, timeout=int(step.get("timeoutMs") or 8000))
                    result["stepResults"].append({"action": "waitForUrl", "url": page.url, "ok": True})
                elif act == "assertText":
                    expected = str(step.get("text") if step.get("text") is not None else step.get("value", ""))
                    sel = step.get("selector") or "body"
                    actual = page.locator(sel).first.inner_text(timeout=timeout_ms) if page.locator(sel).count() else ""
                    if expected not in actual:
                        assertion_failed = True
                        result["stepResults"].append({
                            "action": "assertText",
                            "selector": sel,
                            "expected": expected,
                            "ok": False,
                            "actualExcerpt": actual.strip()[:300],
                        })
                        result["error"] = f"assertText failed on {sel}: expected {expected!r}"
                        break
                    result["stepResults"].append({"action": "assertText", "selector": sel, "expected": expected, "ok": True})
                elif act == "eval" and step.get("script"):
                    val = page.evaluate(step["script"])
                    result["stepResults"].append({"action": "eval", "value": val})
            result["url"] = page.url
            result["title"] = page.title()
            body_text = page.locator("body").inner_text(timeout=4000) if page.locator("body").count() else ""
            result["textExcerpt"] = body_text.strip()[:2500]
            if storage_state_path:
                os.makedirs(os.path.dirname(storage_state_path), exist_ok=True)
                context.storage_state(path=storage_state_path)
                result["storageStateSaved"] = spec.get("storageStateRelPath")
            if spec.get("screenshotPath"):
                os.makedirs(os.path.dirname(spec["screenshotPath"]), exist_ok=True)
                page.screenshot(path=spec["screenshotPath"], full_page=False)
                result["screenshotPath"] = spec["screenshotRelPath"]
            browser.close()
            result["ok"] = (not assertion_failed) and (not result.get("error")) and len(result["pageErrors"]) == 0
except Exception as exc:
    result["error"] = str(exc)
finally:
    if server_proc is not None:
        try:
            os.killpg(os.getpgid(server_proc.pid), signal.SIGTERM)
        except Exception:
            try:
                server_proc.terminate()
            except Exception:
                pass
    if os.path.exists(server_log_path):
        try:
            with open(server_log_path, "r") as fh:
                result["serverLog"] = fh.read()[-1500:]
        except Exception:
            pass

print(json.dumps(result))
`;

export const BROWSER_HARNESS_MJS = `
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";

const rawSpec = readFileSync(0, "utf8");
const spec = JSON.parse(rawSpec);
const serverLogPath = join(spec.workspace, ".sandbox-env", "browser-server.log");
let serverProc = null;
let browser;
let temporaryContext;

function waitPort(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve) => {
    const attempt = () => {
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      const sock = createConnection({ host: "127.0.0.1", port: Number(port) });
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  const candidates = Array.isArray(spec.nodeModulePaths) ? spec.nodeModulePaths : [];
  for (const modPath of candidates) {
    if (modPath && existsSync(modPath)) {
      try {
        return req(modPath);
      } catch {
        // try next
      }
    }
  }
  for (const pkg of ["playwright", "playwright-core"]) {
    try {
      return req(pkg);
    } catch {
      // try next
    }
  }
  throw new Error("Node playwright / playwright-core module not found");
}

const result = {
  ok: false,
  url: spec.url,
  runtime: "node-playwright",
  consoleErrors: [],
  pageErrors: [],
  failedRequests: [],
  networkRequests: [],
  stepResults: [],
};

try {
  if (spec.startCommand) {
    mkdirSync(dirname(serverLogPath), { recursive: true });
    const logStream = createWriteStream(serverLogPath);
    serverProc = spawn("sh", ["-c", spec.startCommand], {
      cwd: spec.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverProc.stdout?.pipe(logStream);
    serverProc.stderr?.pipe(logStream);
    if (spec.port) {
      const ok = await waitPort(spec.port, Math.max(2000, Number(spec.waitMs || 10000)));
      if (!ok) {
        result.error = \`App server did not listen on port \${spec.port} within timeout\`;
      }
    } else {
      await new Promise((r) => setTimeout(r, Math.min(5000, Number(spec.waitMs || 2000))));
    }
  }

  if (!result.error) {
    const pw = loadPlaywright();
    const chromium = pw.chromium || pw.default?.chromium;
    if (!chromium) {
      throw new Error("Loaded Playwright module does not expose chromium");
    }
    const sysBrowser = spec.systemBrowserBinary;
    browser = spec.desktop
      ? await chromium.connectOverCDP("http://127.0.0.1:9222", { timeout: 8000 })
      : await chromium.launch({ headless: true }).catch((err) => {
          if (!sysBrowser || !existsSync(sysBrowser)) throw err;
          return chromium.launch({ headless: true, executablePath: sysBrowser });
        });

    const vp = spec.viewport || { width: 1280, height: 800 };
    const captureNetwork = spec.captureNetwork !== false;
    const storageStatePath = spec.storageStatePath;
    const ctxOpts = { viewport: vp };
    if (spec.headers && typeof spec.headers === "object") {
      ctxOpts.extraHTTPHeaders = spec.headers;
    }
    if (storageStatePath && existsSync(storageStatePath)) {
      ctxOpts.storageState = storageStatePath;
    }
    // The desktop's regular tab stays visible between actions. An explicitly
    // named profile has separate storage and never borrows the default cookies.
    const reuse = spec.desktop && !storageStatePath;
    const context = reuse ? browser.contexts()[0] : await browser.newContext(ctxOpts);
    if (!reuse) temporaryContext = context;
    const page = (reuse && context.pages()[0]) || await context.newPage();
    if (reuse) {
      if (spec.viewport) await page.setViewportSize(vp);
      await page.setExtraHTTPHeaders(spec.headers || {});
      await page.bringToFront();
    }
    const reqTimes = new WeakMap();
    const pendingBodyReads = [];

    page.on("request", (r) => {
      reqTimes.set(r, Date.now());
    });
    page.on("console", (m) => {
      if (m.type() === "error") {
        result.consoleErrors.push(m.text());
      }
    });
    page.on("pageerror", (e) => {
      result.pageErrors.push(String(e));
    });
    page.on("response", (r) => {
      const status = r.status();
      const url = r.url();
      if (status >= 400) {
        result.failedRequests.push(\`\${status} \${url}\`);
      }
      if (!captureNetwork || result.networkRequests.length >= 60) {
        return;
      }
      const req = r.request();
      const rtype = req.resourceType();
      const isApi =
        rtype === "fetch" ||
        rtype === "xhr" ||
        rtype === "document" ||
        status >= 400 ||
        url.includes("/api/") ||
        url.includes("/graphql");
      if (!isApi) {
        return;
      }
      const started = reqTimes.get(req);
      const entry = {
        method: req.method(),
        url,
        status,
        resourceType: rtype,
        ...(started ? { durationMs: Date.now() - started } : {}),
      };
      result.networkRequests.push(entry);
      const ctype = (r.headers()["content-type"] || "").toLowerCase();
      if (status >= 400 || ctype.includes("json") || url.includes("graphql") || ctype.includes("text/plain")) {
        pendingBodyReads.push(
          r
            .text()
            .then((txt) => {
              if (txt) {
                entry.responseExcerpt = txt.trim().slice(0, 400);
              }
            })
            .catch(() => {}),
        );
      }
    });

    const resp = await page.goto(spec.url, { waitUntil: "networkidle", timeout: 20000 });
    result.status = resp ? resp.status() : undefined;

    let assertionFailed = false;
    for (const step of spec.steps || []) {
      const act = step.action;
      const timeoutMs = Number(step.timeoutMs || 5000);
      if (act === "click" && step.selector) {
        await page.locator(step.selector).first().click({ timeout: timeoutMs });
        result.stepResults.push({ action: "click", selector: step.selector, ok: true });
      } else if (act === "fill" && step.selector) {
        await page.locator(step.selector).first().fill(String(step.value ?? ""), { timeout: timeoutMs });
        result.stepResults.push({ action: "fill", selector: step.selector, ok: true });
      } else if (act === "select" && step.selector) {
        await page.locator(step.selector).first().selectOption(String(step.value ?? ""), { timeout: timeoutMs });
        result.stepResults.push({ action: "select", selector: step.selector, value: String(step.value ?? ""), ok: true });
      } else if (act === "press") {
        const keyName = String(step.key || step.value || "Enter");
        if (step.selector) {
          await page.locator(step.selector).first().press(keyName, { timeout: timeoutMs });
        } else {
          await page.keyboard.press(keyName);
        }
        result.stepResults.push({ action: "press", key: keyName, ok: true });
      } else if (act === "wait") {
        await page.waitForTimeout(Number(step.ms || 500));
        result.stepResults.push({ action: "wait", ok: true });
      } else if (act === "waitForSelector" && step.selector) {
        await page.waitForSelector(step.selector, { timeout: Number(step.timeoutMs || 8000) });
        result.stepResults.push({ action: "waitForSelector", selector: step.selector, ok: true });
      } else if (act === "waitForUrl" && (step.url || step.value)) {
        const targetUrl = String(step.url || step.value);
        await page.waitForURL(targetUrl, { timeout: Number(step.timeoutMs || 8000) });
        result.stepResults.push({ action: "waitForUrl", url: page.url(), ok: true });
      } else if (act === "assertText") {
        const expected = String(step.text !== undefined ? step.text : (step.value ?? ""));
        const sel = step.selector || "body";
        const loc = page.locator(sel);
        const actual = (await loc.count()) > 0 ? await loc.first().innerText({ timeout: timeoutMs }) : "";
        if (!actual.includes(expected)) {
          assertionFailed = true;
          result.stepResults.push({
            action: "assertText",
            selector: sel,
            expected,
            ok: false,
            actualExcerpt: actual.trim().slice(0, 300),
          });
          result.error = \`assertText failed on \${sel}: expected \${JSON.stringify(expected)}\`;
          break;
        }
        result.stepResults.push({ action: "assertText", selector: sel, expected, ok: true });
      } else if (act === "eval" && step.script) {
        const val = await page.evaluate(step.script);
        result.stepResults.push({ action: "eval", value: val });
      }
    }

    await Promise.allSettled(pendingBodyReads);
    result.url = page.url();
    result.title = await page.title();
    const bodyLoc = page.locator("body");
    const bodyText = (await bodyLoc.count()) > 0 ? await bodyLoc.innerText({ timeout: 4000 }) : "";
    result.textExcerpt = bodyText.trim().slice(0, 2500);

    if (storageStatePath) {
      mkdirSync(dirname(storageStatePath), { recursive: true });
      await context.storageState({ path: storageStatePath });
      result.storageStateSaved = spec.storageStateRelPath;
    }
    if (spec.screenshotPath) {
      mkdirSync(dirname(spec.screenshotPath), { recursive: true });
      await page.screenshot({ path: spec.screenshotPath, fullPage: false });
      result.screenshotPath = spec.screenshotRelPath;
    }
    result.ok = !assertionFailed && !result.error && result.pageErrors.length === 0;
  }
} catch (exc) {
  result.error = exc instanceof Error ? exc.message : String(exc);
} finally {
  // Disconnect from a live desktop on failure too. Otherwise the open CDP
  // socket keeps Node running until the outer command timeout.
  if (temporaryContext) await temporaryContext.close().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (serverProc && serverProc.pid) {
    try {
      process.kill(-serverProc.pid, "SIGTERM");
    } catch {
      try {
        serverProc.kill("SIGTERM");
      } catch {}
    }
  }
  if (existsSync(serverLogPath)) {
    try {
      result.serverLog = readFileSync(serverLogPath, "utf8").slice(-1500);
    } catch {}
  }
}

process.stdout.write(JSON.stringify(result) + "\\n");
`;

export async function runSandboxBrowser(
  driver: SandboxDriver,
  handle: SandboxHandle,
  workspaceRoot: string,
  req: SandboxBrowserRequest,
  isContainer: boolean,
): Promise<SandboxBrowserResult> {
  const root = realpathSync(safeWorkspacePath(workspaceRoot, "."));
  const envDir = join(root, ".sandbox-env");
  mkdirSync(envDir, { recursive: true });
  const pyScriptHostPath = join(envDir, "browser-check.py");
  const mjsScriptHostPath = join(envDir, "browser-check.mjs");
  const specHostPath = join(envDir, "browser-spec.json");
  writeFileSync(pyScriptHostPath, BROWSER_HARNESS_PY, "utf8");
  writeFileSync(mjsScriptHostPath, BROWSER_HARNESS_MJS, "utf8");

  const containerRoot = isContainer ? "/workspace" : root;
  const relCwd = req.cwd ? relative(root, safeWorkspacePath(root, req.cwd)) : ".";
  const resolvedCwd = relCwd && relCwd !== "." ? join(containerRoot, relCwd) : containerRoot;

  let storageStateRelPath: string | undefined;
  let storageStateExecPath: string | undefined;
  if (req.storageStateName !== undefined && req.storageStateName.trim() !== "") {
    const resolvedState = resolveStorageStatePath(root, req.storageStateName, isContainer);
    storageStateRelPath = resolvedState.relPath;
    storageStateExecPath = resolvedState.execPath;
  }

  let screenshotRelPath: string | undefined;
  let screenshotExecPath: string | undefined;
  if (req.screenshotName !== "") {
    const cleanName = (req.screenshotName ?? `screen-${Date.now()}`)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/\.png$/i, "");
    screenshotRelPath = `.artifacts/screenshots/${cleanName}.png`;
    screenshotExecPath = join(containerRoot, screenshotRelPath);
  }

  const runtimes = isContainer ? null : detectBrowserRuntimes(root);
  if (runtimes && !runtimes.ready) {
    return {
      ok: false,
      url: req.url,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      networkRequests: [],
      stepResults: [],
      error:
        'Playwright browser runtime is unavailable (checked .sandbox-env/pw-venv, python3, and Node playwright/playwright-core). Run sandbox.devEnv({ op: "bootstrap", installBrowser: true }) to install a sandbox-local browser runtime.',
    };
  }

  const nodeModulePaths: string[] = [];
  if (runtimes?.nodePlaywright.modulePath) {
    nodeModulePaths.push(runtimes.nodePlaywright.modulePath);
  }
  for (const rel of [
    ".sandbox-env/pw-node/node_modules/playwright",
    ".sandbox-env/pw-node/node_modules/playwright-core",
    ".sandbox-env/node_modules/playwright",
    ".sandbox-env/node_modules/playwright-core",
    "node_modules/playwright",
    "node_modules/playwright-core",
  ]) {
    nodeModulePaths.push(join(containerRoot, rel));
  }

  const spec = {
    url: req.url,
    workspace: containerRoot,
    cwd: resolvedCwd,
    captureNetwork: req.captureNetwork !== false,
    ...(req.startCommand ? { startCommand: req.startCommand } : {}),
    ...(req.port ? { port: req.port } : {}),
    ...(req.waitMs ? { waitMs: req.waitMs } : {}),
    ...(req.steps ? { steps: req.steps } : {}),
    ...(req.viewport ? { viewport: req.viewport } : {}),
    ...(req.headers ? { headers: req.headers } : {}),
    ...(storageStateExecPath
      ? { storageStatePath: storageStateExecPath, storageStateRelPath }
      : {}),
    ...(screenshotExecPath ? { screenshotPath: screenshotExecPath, screenshotRelPath } : {}),
    ...(nodeModulePaths.length > 0 ? { nodeModulePaths: [...new Set(nodeModulePaths)] } : {}),
    ...(runtimes?.systemBrowserBinary ? { systemBrowserBinary: runtimes.systemBrowserBinary } : {}),
  };
  writeFileSync(specHostPath, JSON.stringify(spec), "utf8");

  const pyScriptExecPath = join(containerRoot, ".sandbox-env", "browser-check.py");
  const mjsScriptExecPath = join(containerRoot, ".sandbox-env", "browser-check.mjs");
  const specExecPath = join(containerRoot, ".sandbox-env", "browser-spec.json");
  const timeoutMs = Math.max(30_000, (req.waitMs ?? 10_000) + 25_000);

  let cmd: string;
  if (runtimes?.preferredRuntime === "python-playwright" && runtimes.pythonPlaywright.binary) {
    cmd = `"${runtimes.pythonPlaywright.binary}" "${pyScriptExecPath}" < "${specExecPath}"`;
  } else if (runtimes?.preferredRuntime === "node-playwright") {
    cmd = `node "${mjsScriptExecPath}" < "${specExecPath}"`;
  } else {
    // Container mode: probe inside container in priority order (pw-venv -> python3 -> node)
    const venvPyExec = join(containerRoot, ".sandbox-env", "pw-venv", "bin", "python");
    cmd = [
      `if [ -x "${venvPyExec}" ] && "${venvPyExec}" -c "import playwright" 2>/dev/null; then`,
      `"${venvPyExec}" "${pyScriptExecPath}" < "${specExecPath}";`,
      'elif python3 -c "import playwright" 2>/dev/null; then',
      `python3 "${pyScriptExecPath}" < "${specExecPath}";`,
      "else",
      `node "${mjsScriptExecPath}" < "${specExecPath}";`,
      "fi",
    ].join(" ");
  }

  const res = await driver.exec(handle, ["sh", "-c", cmd], timeoutMs);
  const lastLine = res.stdout
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  if (!lastLine) {
    const rawErr = boundOutput(res.stderr || res.stdout || "Browser check failed", 1_500);
    const hint = /playwright|module not found/i.test(rawErr)
      ? ' (Run sandbox.devEnv({ op: "bootstrap", installBrowser: true }) to install a sandbox-local Playwright runtime.)'
      : "";
    return {
      ok: false,
      url: req.url,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      networkRequests: [],
      stepResults: [],
      error: `${rawErr}${hint}`,
    };
  }
  try {
    return JSON.parse(lastLine) as SandboxBrowserResult;
  } catch {
    return {
      ok: false,
      url: req.url,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      networkRequests: [],
      stepResults: [],
      error: boundOutput(res.stderr || lastLine, 1_500),
    };
  }
}
