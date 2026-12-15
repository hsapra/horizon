import { extname, join, posix } from "node:path";
import {
  type SandboxDriver,
  type SandboxFsRequest,
  type SandboxHandle,
  boundOutput,
} from "@horizon/sandbox";
import type {
  SandboxRepoSyncInput,
  SandboxRunCodeInput,
  SandboxWorktreeInput,
} from "./sandbox-manager.js";

const REMOTE_WORKSPACE = "/workspace";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function sanitizeRemoteRelPath(relPath = "."): string {
  const cleaned = relPath.trim().replace(/^\/+/, "") || ".";
  const normalized = posix.normalize(cleaned);
  if (normalized === ".." || normalized.startsWith("../") || posix.isAbsolute(normalized)) {
    throw new Error(`Path "${relPath}" escapes the remote sandbox workspace`);
  }
  return normalized;
}

const REMOTE_FS_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(process.argv[1]);
const req = JSON.parse(Buffer.from(process.argv[2], "base64").toString("utf8"));
fs.mkdirSync(root, { recursive: true });
const realRoot = fs.realpathSync(root);
const SKIP = new Set([".git", "node_modules", ".sandbox-env", ".venv", "__pycache__"]);

function safe(rel = ".") {
  const cleaned = String(rel || ".").trim().replace(/^\\/+/, "") || ".";
  const cand = path.resolve(realRoot, cleaned);
  if (cand !== realRoot && !cand.startsWith(realRoot + path.sep)) {
    throw new Error("Path escapes remote sandbox workspace");
  }
  let check = cand;
  while (!fs.existsSync(check) && check !== realRoot) check = path.dirname(check);
  if (fs.existsSync(check)) {
    const real = fs.realpathSync(check);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new Error("Path resolves outside remote sandbox workspace");
    }
  }
  return cand;
}

function out(obj) { process.stdout.write(JSON.stringify(obj)); }

try {
  if (req.op === "list") {
    const target = safe(req.path || ".");
    if (!fs.existsSync(target)) { out({ path: req.path || ".", entries: [] }); process.exit(0); }
    const maxDepth = Math.min(5, Math.max(1, req.maxDepth ?? 3));
    const entries = [];
    const walk = (dir, d) => {
      if (d > maxDepth || entries.length >= 200) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(e.name)) continue;
        const full = path.join(dir, e.name);
        const rel = path.relative(realRoot, full);
        if (e.isDirectory()) {
          entries.push({ path: rel, type: "dir" });
          walk(full, d + 1);
        } else if (e.isFile()) {
          entries.push({ path: rel, type: "file", bytes: fs.statSync(full).size });
        }
        if (entries.length >= 200) break;
      }
    };
    walk(target, 1);
    out({ path: req.path || ".", entries });
  } else if (req.op === "read") {
    const target = safe(req.path);
    if (!fs.existsSync(target)) { out({ error: "File not found: " + req.path }); process.exit(0); }
    const lines = fs.readFileSync(target, "utf8").split("\\n");
    const s = Math.max(1, req.startLine ?? 1);
    const e = Math.min(lines.length, req.endLine ?? s + 199);
    out({
      path: req.path,
      startLine: s,
      endLine: e,
      totalLines: lines.length,
      truncated: e < lines.length,
      content: lines.slice(s - 1, e).join("\\n").slice(0, 12000),
    });
  } else if (req.op === "write") {
    const target = safe(req.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, String(req.content ?? ""), "utf8");
    out({ ok: true, path: req.path, bytes: Buffer.byteLength(String(req.content ?? ""), "utf8") });
  } else if (req.op === "patch") {
    const target = safe(req.path);
    if (!fs.existsSync(target)) { out({ error: "File not found: " + req.path }); process.exit(0); }
    const cur = fs.readFileSync(target, "utf8");
    if (!cur.includes(req.find)) { out({ error: "Target snippet not found in " + req.path }); process.exit(0); }
    const next = req.replaceAll ? cur.split(req.find).join(req.replace) : cur.replace(req.find, req.replace);
    fs.writeFileSync(target, next, "utf8");
    out({ ok: true, path: req.path, bytes: Buffer.byteLength(next, "utf8") });
  } else if (req.op === "delete") {
    const target = safe(req.path);
    if (!fs.existsSync(target)) { out({ ok: true, deleted: false, path: req.path }); process.exit(0); }
    fs.rmSync(target, { recursive: true, force: true });
    out({ ok: true, deleted: true, path: req.path });
  } else if (req.op === "search") {
    const base = safe(req.path || ".");
    const q = req.caseSensitive ? String(req.query) : String(req.query).toLowerCase();
    const matches = [];
    const scan = (dir, d) => {
      if (d > 6 || matches.length >= 40 || !fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { scan(full, d + 1); continue; }
        if (!e.isFile() || fs.statSync(full).size > 256000) continue;
        const lines = fs.readFileSync(full, "utf8").split("\\n");
        for (let i = 0; i < lines.length; i++) {
          const hay = req.caseSensitive ? lines[i] : lines[i].toLowerCase();
          if (hay.includes(q)) {
            matches.push({ path: path.relative(realRoot, full), line: i + 1, text: lines[i].trim().slice(0, 180) });
            if (matches.length >= 40) return;
          }
        }
      }
    };
    scan(base, 1);
    out({ query: req.query, matches });
  } else {
    out({ error: "Unsupported sandbox.fs op" });
  }
} catch (err) {
  out({ error: err instanceof Error ? err.message : String(err) });
}
`;

export async function runRemoteFs(
  driver: SandboxDriver,
  handle: SandboxHandle,
  req: SandboxFsRequest,
): Promise<Record<string, unknown>> {
  const payload = Buffer.from(JSON.stringify(req), "utf8").toString("base64");
  const res = await driver.exec(
    handle,
    ["node", "-e", REMOTE_FS_SCRIPT, REMOTE_WORKSPACE, payload],
    20_000,
  );
  try {
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    return parsed;
  } catch {
    return {
      error: boundOutput(
        res.stderr || res.stdout || `Remote fs failed (exit ${res.exitCode})`,
        500,
      ),
    };
  }
}

export async function runRemoteRepoSync(
  driver: SandboxDriver,
  handle: SandboxHandle,
  input: SandboxRepoSyncInput,
  ghToken?: string,
): Promise<Record<string, unknown>> {
  const owner = input.owner.trim();
  const repo = input.repo.trim();
  if (!owner || !repo || /[^a-zA-Z0-9._-]/.test(owner) || /[^a-zA-Z0-9._-]/.test(repo)) {
    return { error: "Invalid GitHub owner or repo name" };
  }
  const repoFolder = (input.dir?.trim() || repo).replace(/[^a-zA-Z0-9._-]+/g, "-");
  const relPath = posix.join("repos", repoFolder);
  const targetDir = posix.join(REMOTE_WORKSPACE, relPath);
  const cleanUrl = `https://github.com/${owner}/${repo}.git`;
  const authHeader = ghToken
    ? `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${ghToken}`).toString("base64")}`
    : "";
  const authFlag = authHeader ? `-c ${shellQuote(`http.extraheader=${authHeader}`)}` : "";
  const branchArg = input.branch?.trim() ? shellQuote(input.branch.trim()) : "";

  const script = [
    "set -e",
    `mkdir -p ${shellQuote(posix.dirname(targetDir))}`,
    `if [ -d ${shellQuote(`${targetDir}/.git`)} ]; then`,
    `  git -C ${shellQuote(targetDir)} ${authFlag} fetch --depth 1 origin ${branchArg}`,
    branchArg
      ? `  git -C ${shellQuote(targetDir)} checkout -B ${branchArg} FETCH_HEAD`
      : `  git -C ${shellQuote(targetDir)} reset --hard FETCH_HEAD`,
    "else",
    `  git ${authFlag} clone --depth 1 ${branchArg ? `--branch ${branchArg}` : ""} ${shellQuote(cleanUrl)} ${shellQuote(targetDir)}`,
    "fi",
    `SHA=$(git -C ${shellQuote(targetDir)} rev-parse --short HEAD)`,
    `BR=$(git -C ${shellQuote(targetDir)} rev-parse --abbrev-ref HEAD)`,
    `printf '%s\\n%s\\n' "$BR" "$SHA"`,
    `ls -1 ${shellQuote(targetDir)} | head -n 40`,
  ].join("\n");

  const res = await driver.exec(handle, ["sh", "-c", script], 90_000);
  if (res.exitCode !== 0) {
    const scrubbedErr = (res.stderr || res.stdout).replace(
      /basic\s+[A-Za-z0-9+/=]+/gi,
      "basic ***",
    );
    return {
      error: `Failed to sync ${owner}/${repo} in remote sandbox: ${boundOutput(scrubbedErr, 500)}`,
    };
  }
  const lines = res.stdout.trim().split("\n");
  return {
    ok: true,
    path: relPath,
    repo: `${owner}/${repo}`,
    branch: lines[0]?.trim() || input.branch || "main",
    commit: lines[1]?.trim() || "",
    topLevel: lines.slice(2).filter((n) => n && n !== ".git"),
  };
}

export async function runRemoteWorktree(
  driver: SandboxDriver,
  handle: SandboxHandle,
  input: SandboxWorktreeInput,
): Promise<Record<string, unknown>> {
  const repoRel = sanitizeRemoteRelPath(input.repoDir);
  const repoPath = posix.join(REMOTE_WORKSPACE, repoRel);
  if (input.op === "list") {
    const res = await driver.exec(
      handle,
      ["git", "-C", repoPath, "worktree", "list", "--porcelain"],
      15_000,
    );
    if (res.exitCode !== 0) {
      return { error: boundOutput(res.stderr || "Failed to list worktrees", 400) };
    }
    const worktrees = res.stdout
      .split(/\n\n+/)
      .map((block) => {
        const wt = block.match(/^worktree (.+)$/m)?.[1];
        const br = block.match(/^branch refs\/heads\/(.+)$/m)?.[1];
        const rel = wt ? posix.relative(REMOTE_WORKSPACE, wt) || "." : null;
        return rel ? { path: rel, ...(br ? { branch: br } : {}) } : null;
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
  const relTarget = posix.join("worktrees", slug);
  const targetPath = posix.join(REMOTE_WORKSPACE, relTarget);

  if (input.op === "remove") {
    const res = await driver.exec(
      handle,
      ["git", "-C", repoPath, "worktree", "remove", "--force", targetPath],
      20_000,
    );
    return res.exitCode === 0
      ? { ok: true, removed: relTarget }
      : { error: boundOutput(res.stderr || "Failed to remove worktree", 400) };
  }

  const branch = input.branch?.trim();
  const base = input.base?.trim() || "HEAD";
  const linkLines = (input.linkDirs ?? [])
    .map((d) => d.trim().replace(/^\/+/, ""))
    .filter((d) => d && !d.includes(".."))
    .map(
      (d) =>
        `if [ -e ${shellQuote(posix.join(repoPath, d))} ] && [ ! -e ${shellQuote(posix.join(targetPath, d))} ]; then ln -s ${shellQuote(posix.join(repoPath, d))} ${shellQuote(posix.join(targetPath, d))}; fi`,
    );

  const createCmd = [
    "set -e",
    `mkdir -p ${shellQuote(posix.join(REMOTE_WORKSPACE, "worktrees"))}`,
    `if [ ! -e ${shellQuote(targetPath)} ]; then`,
    branch
      ? `  if git -C ${shellQuote(repoPath)} show-ref --verify --quiet ${shellQuote(`refs/heads/${branch}`)}; then git -C ${shellQuote(repoPath)} worktree add ${shellQuote(targetPath)} ${shellQuote(branch)}; else git -C ${shellQuote(repoPath)} worktree add -b ${shellQuote(branch)} ${shellQuote(targetPath)} ${shellQuote(base)}; fi`
      : `  git -C ${shellQuote(repoPath)} worktree add --detach ${shellQuote(targetPath)} ${shellQuote(base)}`,
    "fi",
    ...linkLines,
  ].join("\n");

  const res = await driver.exec(handle, ["sh", "-c", createCmd], 45_000);
  if (res.exitCode !== 0) {
    return { error: boundOutput(res.stderr || "Failed to create worktree", 400) };
  }
  return {
    ok: true,
    path: relTarget,
    ...(branch ? { branch } : {}),
    ...(linkLines.length > 0 ? { linkedDirs: input.linkDirs } : {}),
  };
}

export async function runRemoteCode(
  driver: SandboxDriver,
  handle: SandboxHandle,
  input: SandboxRunCodeInput,
): Promise<Record<string, unknown>> {
  const rel = sanitizeRemoteRelPath(input.path);
  const target = posix.join(REMOTE_WORKSPACE, rel);
  const ext = extname(rel).toLowerCase();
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
  const cliArgs = (input.args ?? []).map(shellQuote).join(" ");
  let prep = "";
  let stdinRedir = "";
  if (input.input !== undefined) {
    const b64 = Buffer.from(JSON.stringify(input.input), "utf8").toString("base64");
    const inputPath = join(REMOTE_WORKSPACE, ".sandbox-env", "code-input.json");
    prep = `mkdir -p ${shellQuote(posix.dirname(inputPath))} && printf %s ${shellQuote(b64)} | base64 -d > ${shellQuote(inputPath)} && `;
    stdinRedir = ` < ${shellQuote(inputPath)}`;
  }
  const cmd = `${prep}cd ${shellQuote(REMOTE_WORKSPACE)} && ${runner} ${shellQuote(target)}${cliArgs ? ` ${cliArgs}` : ""}${stdinRedir}`;
  const timeoutMs = Math.min(180_000, Math.max(5_000, (input.timeoutSec ?? 60) * 1000));
  const t0 = Date.now();
  const res = await driver.exec(handle, ["sh", "-c", cmd], timeoutMs);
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
    timedOut: res.timedOut,
    durationMs: Date.now() - t0,
    isolation: "cloud-microvm",
    path: rel,
  };
}

export async function runRemoteStatus(
  driver: SandboxDriver,
  handle: SandboxHandle,
): Promise<{ readonly repos: readonly string[]; readonly screenshots: readonly string[] }> {
  const res = await driver.exec(
    handle,
    [
      "sh",
      "-c",
      `ls -1 ${REMOTE_WORKSPACE}/repos 2>/dev/null || true; echo "---SHOTS---"; ls -1 ${REMOTE_WORKSPACE}/.artifacts/screenshots 2>/dev/null || true`,
    ],
    10_000,
  );
  const [reposPart = "", shotsPart = ""] = res.stdout.split("---SHOTS---");
  return {
    repos: reposPart
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
    screenshots: shotsPart
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((f) => `.artifacts/screenshots/${f}`),
  };
}
