import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { collectRelativeFiles, computeDirectoryHash } from "./seeds.js";
import type { RepoProbeToolName, ToolReceipt } from "./types.js";

const execFileAsync = promisify(execFile);

const MAX_READ_LINES = 250;
const MAX_SEARCH_MATCHES = 50;
const MAX_TEST_OUTPUT_CHARS = 8_000;
const TEST_TIMEOUT_MS = 10_000;

export type ToolExecutionErrorCode =
  | "BOUNDARY_VIOLATION"
  | "NOT_FOUND"
  | "INVALID_INPUT"
  | "TEST_RUNNER_UNAVAILABLE"
  | "TEST_TIMEOUT";

export type ToolCallOutcome =
  | {
      readonly ok: true;
      readonly receipt: ToolReceipt;
      readonly data: Readonly<Record<string, unknown>>;
    }
  | {
      readonly ok: false;
      readonly receipt: ToolReceipt;
      readonly errorCode: ToolExecutionErrorCode;
      readonly error: string;
    };

export type ToolAdapterOptions = {
  readonly workspaceDir: string;
  readonly clock?: () => Date;
  readonly nextReceiptId?: () => string;
  readonly tsxBinPath?: string;
};

export type RepoProbeToolAdapter = {
  readonly workspaceDir: string;
  readonly invoke: (
    tool: RepoProbeToolName,
    input: Readonly<Record<string, unknown>>,
  ) => Promise<ToolCallOutcome>;
  readonly getReceipts: () => readonly ToolReceipt[];
};

function defaultTsxBinPath(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(currentDir, "../../..");
  return join(repoRoot, "node_modules", ".bin", "tsx");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function buildSanitizedTestEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const allowlistedVars = ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "NODE_ENV", "LANG", "LC_ALL"];
  for (const key of allowlistedVars) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function resolveConfinedPath(
  workspaceRealPath: string,
  requestedPath: string,
):
  | { readonly ok: true; readonly fullPath: string; readonly relPath: string }
  | {
      readonly ok: false;
      readonly errorCode: "BOUNDARY_VIOLATION" | "NOT_FOUND";
      readonly error: string;
    } {
  if (isAbsolute(requestedPath)) {
    return {
      ok: false,
      errorCode: "BOUNDARY_VIOLATION",
      error: `Absolute paths are not permitted: ${requestedPath}`,
    };
  }

  const candidate = resolve(workspaceRealPath, requestedPath);
  const relFromRoot = relative(workspaceRealPath, candidate);
  if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
    return {
      ok: false,
      errorCode: "BOUNDARY_VIOLATION",
      error: `Path escapes disposable workspace: ${requestedPath}`,
    };
  }

  if (!existsSync(candidate)) {
    return {
      ok: false,
      errorCode: "NOT_FOUND",
      error: `Path does not exist in disposable workspace: ${requestedPath}`,
    };
  }

  const realTarget = realpathSync(candidate);
  const relReal = relative(workspaceRealPath, realTarget);
  if (relReal.startsWith("..") || isAbsolute(relReal)) {
    return {
      ok: false,
      errorCode: "BOUNDARY_VIOLATION",
      error: `Symlink target escapes disposable workspace: ${requestedPath}`,
    };
  }

  return {
    ok: true,
    fullPath: realTarget,
    relPath: relReal.replaceAll("\\", "/"),
  };
}

export function createRepoProbeTools(options: ToolAdapterOptions): RepoProbeToolAdapter {
  const workspaceRealPath = realpathSync(options.workspaceDir);
  const clock = options.clock ?? (() => new Date());
  let counter = 0;
  const nextReceiptId =
    options.nextReceiptId ??
    (() => {
      counter += 1;
      return `rcpt-${String(counter).padStart(4, "0")}`;
    });
  const tsxBinPath = options.tsxBinPath ?? defaultTsxBinPath();
  const receipts: ToolReceipt[] = [];

  function recordOutcome(
    tool: RepoProbeToolName,
    input: Readonly<Record<string, unknown>>,
    startedMs: number,
    payload:
      | {
          readonly ok: true;
          readonly data: Readonly<Record<string, unknown>>;
          readonly exitCode?: number;
          readonly referencedPaths?: readonly string[];
        }
      | {
          readonly ok: false;
          readonly errorCode: ToolExecutionErrorCode;
          readonly error: string;
          readonly exitCode?: number;
        },
  ): ToolCallOutcome {
    const durationMs = Math.max(0, clock().getTime() - startedMs);
    const workspaceHash = computeDirectoryHash(workspaceRealPath);
    const serialized = payload.ok
      ? JSON.stringify(payload.data)
      : JSON.stringify({ errorCode: payload.errorCode, error: payload.error });
    const receipt: ToolReceipt = {
      receiptId: nextReceiptId(),
      tool,
      input,
      ok: payload.ok,
      ...(payload.exitCode !== undefined ? { exitCode: payload.exitCode } : {}),
      ...(!payload.ok ? { errorCode: payload.errorCode } : {}),
      workspaceHash,
      outputHash: sha256Text(serialized),
      outputPreview: serialized.slice(0, 4_000),
      ...(payload.ok && payload.referencedPaths
        ? { referencedPaths: payload.referencedPaths }
        : {}),
      timestamp: clock().toISOString(),
      durationMs,
    };
    receipts.push(receipt);

    if (payload.ok) {
      return { ok: true, receipt, data: payload.data };
    }
    return {
      ok: false,
      receipt,
      errorCode: payload.errorCode,
      error: payload.error,
    };
  }

  async function invoke(
    tool: RepoProbeToolName,
    input: Readonly<Record<string, unknown>>,
  ): Promise<ToolCallOutcome> {
    const startedMs = clock().getTime();

    if (tool === "list_files") {
      const dirInput =
        typeof input.dir === "string" && input.dir.trim().length > 0 ? input.dir : ".";
      const resolved = resolveConfinedPath(workspaceRealPath, dirInput);
      if (!resolved.ok) {
        return recordOutcome(tool, input, startedMs, resolved);
      }
      if (!lstatSync(resolved.fullPath).isDirectory()) {
        return recordOutcome(tool, input, startedMs, {
          ok: false,
          errorCode: "INVALID_INPUT",
          error: `Not a directory: ${dirInput}`,
        });
      }
      const allFiles = collectRelativeFiles(workspaceRealPath);
      const prefix = resolved.relPath === "" ? "" : `${resolved.relPath}/`;
      const filtered = prefix ? allFiles.filter((file) => file.startsWith(prefix)) : allFiles;
      return recordOutcome(tool, input, startedMs, {
        ok: true,
        data: { files: filtered },
        referencedPaths: filtered,
      });
    }

    if (tool === "read_file" || tool === "read_logs") {
      const requestedPath =
        tool === "read_logs"
          ? "logs/ci-failure.log"
          : typeof input.path === "string"
            ? input.path
            : "";
      if (!requestedPath) {
        return recordOutcome(tool, input, startedMs, {
          ok: false,
          errorCode: "INVALID_INPUT",
          error: "read_file requires a non-empty string path.",
        });
      }
      const resolved = resolveConfinedPath(workspaceRealPath, requestedPath);
      if (!resolved.ok) {
        return recordOutcome(tool, input, startedMs, resolved);
      }
      if (!lstatSync(resolved.fullPath).isFile()) {
        return recordOutcome(tool, input, startedMs, {
          ok: false,
          errorCode: "INVALID_INPUT",
          error: `Path is not a regular file: ${requestedPath}`,
        });
      }
      const rawContent = readFileSync(resolved.fullPath, "utf8");
      const lines = rawContent.split("\n");
      const startLine =
        typeof input.startLine === "number" &&
        Number.isInteger(input.startLine) &&
        input.startLine >= 1
          ? input.startLine
          : 1;
      const requestedEnd =
        typeof input.endLine === "number" &&
        Number.isInteger(input.endLine) &&
        input.endLine >= startLine
          ? input.endLine
          : startLine + MAX_READ_LINES - 1;
      const endLine = Math.min(lines.length, startLine + MAX_READ_LINES - 1, requestedEnd);
      const numbered = lines
        .slice(startLine - 1, endLine)
        .map((line, index) => `${startLine + index}: ${line}`)
        .join("\n");
      return recordOutcome(tool, input, startedMs, {
        ok: true,
        data: {
          path: resolved.relPath,
          totalLines: lines.length,
          startLine,
          endLine,
          content: numbered,
        },
        referencedPaths: [resolved.relPath],
      });
    }

    if (tool === "search_text") {
      const query = typeof input.query === "string" ? input.query : "";
      if (query.trim().length === 0) {
        return recordOutcome(tool, input, startedMs, {
          ok: false,
          errorCode: "INVALID_INPUT",
          error: "search_text requires a non-empty query string.",
        });
      }
      const pathPrefix = typeof input.pathPrefix === "string" ? input.pathPrefix.trim() : "";
      if (pathPrefix.length > 0) {
        const resolvedPrefix = resolveConfinedPath(workspaceRealPath, pathPrefix);
        if (!resolvedPrefix.ok) {
          return recordOutcome(tool, input, startedMs, resolvedPrefix);
        }
      }

      const files = collectRelativeFiles(workspaceRealPath).filter((file) =>
        pathPrefix.length === 0 ? true : file === pathPrefix || file.startsWith(`${pathPrefix}/`),
      );
      const matches: { readonly path: string; readonly line: number; readonly text: string }[] = [];
      const matchedFiles = new Set<string>();
      for (const relPath of files) {
        const lines = readFileSync(join(workspaceRealPath, relPath), "utf8").split("\n");
        for (let i = 0; i < lines.length; i += 1) {
          const text = lines[i] ?? "";
          if (text.includes(query)) {
            matches.push({ path: relPath, line: i + 1, text });
            matchedFiles.add(relPath);
            if (matches.length >= MAX_SEARCH_MATCHES) {
              break;
            }
          }
        }
        if (matches.length >= MAX_SEARCH_MATCHES) {
          break;
        }
      }

      return recordOutcome(tool, input, startedMs, {
        ok: true,
        data: {
          query,
          matchCount: matches.length,
          truncated: matches.length >= MAX_SEARCH_MATCHES,
          matches,
        },
        referencedPaths: [...matchedFiles],
      });
    }

    if (tool === "run_tests") {
      if (!existsSync(tsxBinPath)) {
        return recordOutcome(tool, input, startedMs, {
          ok: false,
          errorCode: "TEST_RUNNER_UNAVAILABLE",
          error: `tsx binary not found at ${tsxBinPath}`,
        });
      }

      const allTests = collectRelativeFiles(workspaceRealPath).filter(
        (file) => file.startsWith("tests/") && file.endsWith(".test.ts"),
      );
      let targetTests = allTests;

      if (typeof input.file === "string" && input.file.trim().length > 0) {
        const resolved = resolveConfinedPath(workspaceRealPath, input.file.trim());
        if (!resolved.ok) {
          return recordOutcome(tool, input, startedMs, resolved);
        }
        if (!resolved.relPath.startsWith("tests/") || !resolved.relPath.endsWith(".test.ts")) {
          return recordOutcome(tool, input, startedMs, {
            ok: false,
            errorCode: "BOUNDARY_VIOLATION",
            error: `run_tests only permits tests/*.test.ts files; got ${resolved.relPath}`,
          });
        }
        targetTests = [resolved.relPath];
      }

      if (targetTests.length === 0) {
        return recordOutcome(tool, input, startedMs, {
          ok: false,
          errorCode: "NOT_FOUND",
          error: "No tests/*.test.ts files found in disposable workspace.",
        });
      }

      try {
        const { stdout, stderr } = await execFileAsync(tsxBinPath, ["--test", ...targetTests], {
          cwd: workspaceRealPath,
          env: buildSanitizedTestEnv(),
          timeout: TEST_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
        });
        return recordOutcome(tool, input, startedMs, {
          ok: true,
          exitCode: 0,
          data: {
            command: `run_tests(${targetTests.join(", ")})`,
            exitCode: 0,
            passed: true,
            stdout: stdout.slice(0, MAX_TEST_OUTPUT_CHARS),
            stderr: stderr.slice(0, MAX_TEST_OUTPUT_CHARS),
          },
          referencedPaths: targetTests,
        });
      } catch (err) {
        const execErr = err as NodeJS.ErrnoException & {
          readonly stdout?: string;
          readonly stderr?: string;
          readonly code?: number | string;
          readonly killed?: boolean;
        };
        if (execErr.killed) {
          return recordOutcome(tool, input, startedMs, {
            ok: false,
            errorCode: "TEST_TIMEOUT",
            error: `Test execution exceeded ${TEST_TIMEOUT_MS}ms timeout.`,
          });
        }
        const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
        return recordOutcome(tool, input, startedMs, {
          ok: true,
          exitCode,
          data: {
            command: `run_tests(${targetTests.join(", ")})`,
            exitCode,
            passed: false,
            stdout: (execErr.stdout ?? "").slice(0, MAX_TEST_OUTPUT_CHARS),
            stderr: (execErr.stderr ?? "").slice(0, MAX_TEST_OUTPUT_CHARS),
          },
          referencedPaths: targetTests,
        });
      }
    }

    return recordOutcome(tool, input, startedMs, {
      ok: false,
      errorCode: "INVALID_INPUT",
      error: `Unsupported tool: ${String(tool)}`,
    });
  }

  return {
    workspaceDir: workspaceRealPath,
    invoke,
    getReceipts: () => [...receipts],
  };
}
