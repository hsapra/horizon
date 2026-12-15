import { execFile } from "node:child_process";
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

    async exec(handle, command, timeoutMs = DEFAULT_SANDBOX_LIMITS.timeoutMs): Promise<ExecResult> {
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
          env: buildScrubbedEnv(cwd),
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
    "pw=$(python3 -c 'import playwright; print(1)' 2>/dev/null || echo 0)",
    "xv=$(command -v Xvfb >/dev/null 2>&1 && echo 1 || echo 0)",
    'printf "%s\\n%s\\n%s\\n%s\\n%s\\n" "$node_v" "$py_v" "$git_v" "$pw" "$xv"',
  ].join("; ");

  const res = await driver.exec(handle, ["sh", "-c", probe], 8_000);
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
  readonly action: "click" | "fill" | "wait" | "eval";
  readonly selector?: string;
  readonly value?: string;
  readonly script?: string;
  readonly ms?: number;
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
}

export interface SandboxBrowserResult {
  readonly ok: boolean;
  readonly url: string;
  readonly status?: number;
  readonly title?: string;
  readonly textExcerpt?: string;
  readonly consoleErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly failedRequests: readonly string[];
  readonly stepResults: readonly unknown[];
  readonly screenshotPath?: string;
  readonly serverLog?: string;
  readonly error?: string;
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
    "consoleErrors": [],
    "pageErrors": [],
    "failedRequests": [],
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
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            context = browser.new_context(viewport=vp)
            page = context.new_page()
            page.on("console", lambda m: result["consoleErrors"].append(m.text) if m.type == "error" else None)
            page.on("pageerror", lambda e: result["pageErrors"].append(str(e)))
            page.on("response", lambda r: result["failedRequests"].append(f"{r.status} {r.url}") if r.status >= 400 else None)
            resp = page.goto(spec["url"], wait_until="networkidle", timeout=15000)
            result["status"] = resp.status if resp else None
            for step in spec.get("steps") or []:
                act = step.get("action")
                if act == "click" and step.get("selector"):
                    page.locator(step["selector"]).first.click(timeout=5000)
                    result["stepResults"].append({"action": "click", "selector": step["selector"], "ok": True})
                elif act == "fill" and step.get("selector"):
                    page.locator(step["selector"]).first.fill(str(step.get("value", "")), timeout=5000)
                    result["stepResults"].append({"action": "fill", "selector": step["selector"], "ok": True})
                elif act == "wait":
                    page.wait_for_timeout(int(step.get("ms", 500)))
                    result["stepResults"].append({"action": "wait", "ok": True})
                elif act == "eval" and step.get("script"):
                    val = page.evaluate(step["script"])
                    result["stepResults"].append({"action": "eval", "value": val})
            result["title"] = page.title()
            body_text = page.locator("body").inner_text(timeout=4000) if page.locator("body").count() else ""
            result["textExcerpt"] = body_text.strip()[:2500]
            if spec.get("screenshotPath"):
                os.makedirs(os.path.dirname(spec["screenshotPath"]), exist_ok=True)
                page.screenshot(path=spec["screenshotPath"], full_page=False)
                result["screenshotPath"] = spec["screenshotRelPath"]
            browser.close()
            result["ok"] = len(result["pageErrors"]) == 0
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
  const scriptHostPath = join(envDir, "browser-check.py");
  const specHostPath = join(envDir, "browser-spec.json");
  writeFileSync(scriptHostPath, BROWSER_HARNESS_PY, "utf8");

  const containerRoot = isContainer ? "/workspace" : root;
  const relCwd = req.cwd ? relative(root, safeWorkspacePath(root, req.cwd)) : ".";
  const resolvedCwd = relCwd && relCwd !== "." ? join(containerRoot, relCwd) : containerRoot;

  let screenshotRelPath: string | undefined;
  let screenshotExecPath: string | undefined;
  if (req.screenshotName !== "") {
    const cleanName = (req.screenshotName ?? `screen-${Date.now()}`)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/\.png$/i, "");
    screenshotRelPath = `.artifacts/screenshots/${cleanName}.png`;
    screenshotExecPath = join(containerRoot, screenshotRelPath);
  }

  const spec = {
    url: req.url,
    workspace: containerRoot,
    cwd: resolvedCwd,
    ...(req.startCommand ? { startCommand: req.startCommand } : {}),
    ...(req.port ? { port: req.port } : {}),
    ...(req.waitMs ? { waitMs: req.waitMs } : {}),
    ...(req.steps ? { steps: req.steps } : {}),
    ...(req.viewport ? { viewport: req.viewport } : {}),
    ...(screenshotExecPath ? { screenshotPath: screenshotExecPath, screenshotRelPath } : {}),
  };
  writeFileSync(specHostPath, JSON.stringify(spec), "utf8");

  const scriptExecPath = join(containerRoot, ".sandbox-env", "browser-check.py");
  const specExecPath = join(containerRoot, ".sandbox-env", "browser-spec.json");
  const res = await driver.exec(
    handle,
    ["sh", "-c", `python3 "${scriptExecPath}" < "${specExecPath}"`],
    Math.max(30_000, (req.waitMs ?? 10_000) + 25_000),
  );
  const lastLine = res.stdout
    .trim()
    .split("\n")
    .reverse()
    .find((l) => l.trim().startsWith("{"));
  if (!lastLine) {
    return {
      ok: false,
      url: req.url,
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      stepResults: [],
      error: boundOutput(res.stderr || res.stdout || "Browser check failed", 1_500),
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
      stepResults: [],
      error: boundOutput(res.stderr || lastLine, 1_500),
    };
  }
}
