import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { CapabilityRegistry } from "./registry.js";
import type { CapabilityDefinition } from "./types.js";

const BLOCKED_SEGMENTS = new Set([".git", "node_modules", ".env", ".horizon"]);

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function confineSafePath(
  rootReal: string,
  relPath: string,
):
  | { readonly ok: true; readonly fullPath: string; readonly cleanRel: string }
  | {
      readonly ok: false;
      readonly message: string;
    } {
  if (relPath.startsWith("/") || relPath.includes("\0")) {
    return { ok: false, message: `Absolute or NUL path rejected: "${relPath}".` };
  }
  const normalized = relPath.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
  const segments = normalized ? normalized.split("/") : [];
  for (const seg of segments) {
    if (seg === ".." || BLOCKED_SEGMENTS.has(seg) || seg.startsWith(".env")) {
      return { ok: false, message: `Blocked or traversal path segment rejected: "${relPath}".` };
    }
  }
  const candidate = resolve(rootReal, normalized);
  if (candidate !== rootReal && !candidate.startsWith(`${rootReal}${sep}`)) {
    return { ok: false, message: `Path escapes workspace root: "${relPath}".` };
  }
  if (!existsSync(candidate)) {
    return { ok: false, message: `Path does not exist: "${relPath}".` };
  }
  const realCandidate = realpathSync(candidate);
  if (realCandidate !== rootReal && !realCandidate.startsWith(`${rootReal}${sep}`)) {
    return { ok: false, message: `Symlink escapes workspace root: "${relPath}".` };
  }
  const cleanRel = relative(rootReal, realCandidate).replaceAll("\\", "/");
  return { ok: true, fullPath: realCandidate, cleanRel };
}

function walkSafeFiles(rootReal: string, dirPath: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (BLOCKED_SEGMENTS.has(entry.name) || entry.name.startsWith(".env")) continue;
    const full = join(dirPath, entry.name);
    let real: string;
    try {
      real = realpathSync(full);
    } catch {
      continue;
    }
    if (real !== rootReal && !real.startsWith(`${rootReal}${sep}`)) continue;
    if (entry.isDirectory()) {
      walkSafeFiles(rootReal, real, out, limit);
    } else if (entry.isFile()) {
      out.push(relative(rootReal, real).replaceAll("\\", "/"));
    }
  }
}

/**
 * Registers strictly read-only, symlink-confined repository inspection capabilities
 * for safe CLI dogfooding on local or disposable workspaces.
 */
export function registerReadOnlyRepoCapabilities(
  registry: CapabilityRegistry,
  options: {
    readonly workspaceRoot: string;
    readonly scopePrefix?: string;
    readonly costUnit?: "tool_calls" | "micro_usd";
  },
): void {
  const rootReal = realpathSync(options.workspaceRoot);
  const scopePrefix = (options.scopePrefix ?? "repo").replace(/\/+$/, "");
  const costUnit = options.costUnit ?? "tool_calls";
  const stepCost = costUnit === "tool_calls" ? 1 : 5;

  const listFiles: CapabilityDefinition<{ readonly subdir: string; readonly maxFiles: number }> = {
    id: "repo.list_files",
    version: "1.0.0",
    effectClass: "read_only",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee: "Pure read-only directory scan.",
    },
    validateInput: (raw) => {
      const obj = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
      const subdir = typeof obj.subdir === "string" ? obj.subdir.trim() : "";
      const maxFiles =
        typeof obj.maxFiles === "number" && Number.isInteger(obj.maxFiles) && obj.maxFiles > 0
          ? Math.min(obj.maxFiles, 200)
          : 100;
      return { ok: true, value: { subdir, maxFiles } };
    },
    validateOutput: (raw) =>
      typeof raw === "object" && raw !== null && Array.isArray((raw as { files?: unknown }).files)
        ? { ok: true, value: raw }
        : { ok: false, message: "Expected { files: string[] } output." },
    resolveResourceScope: (input) => {
      const checked = confineSafePath(rootReal, input.subdir);
      if (!checked.ok) return { ok: false, message: checked.message };
      return {
        ok: true,
        value: checked.cleanRel ? `${scopePrefix}/${checked.cleanRel}` : scopePrefix,
      };
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: costUnit, value: stepCost }] }),
    implementation: {
      execute: async (input, ctx) => {
        const checked = confineSafePath(rootReal, input.subdir);
        if (!checked.ok) {
          return {
            kind: "failed_known",
            errorCode: "SCOPE_DENIED",
            message: checked.message,
            cost: { kind: "known", actual: [{ unit: costUnit, value: 0 }] },
          };
        }
        const files: string[] = [];
        walkSafeFiles(rootReal, checked.fullPath, files, input.maxFiles);
        const output = { files, count: files.length };
        return {
          kind: "confirmed",
          receipt: {
            externalRef: `repo-list:${ctx.invocationId}`,
            sourceKind: "observation",
            contentHash: sha256(JSON.stringify(output)),
            observedAt: ctx.now,
          },
          output,
          cost: { kind: "known", actual: [{ unit: costUnit, value: stepCost }] },
        };
      },
    },
  };

  const readFileCap: CapabilityDefinition<{
    readonly path: string;
    readonly startLine: number;
    readonly endLine: number;
  }> = {
    id: "repo.read_file",
    version: "1.0.0",
    effectClass: "read_only",
    retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Pure read-only file read." },
    validateInput: (raw) => {
      if (typeof raw !== "object" || raw === null) {
        return { ok: false, message: "Input must be an object with path." };
      }
      const obj = raw as Record<string, unknown>;
      if (typeof obj.path !== "string" || !obj.path.trim()) {
        return { ok: false, message: "path must be a non-empty string." };
      }
      const startLine =
        typeof obj.startLine === "number" && Number.isInteger(obj.startLine) && obj.startLine >= 1
          ? obj.startLine
          : 1;
      const endLine =
        typeof obj.endLine === "number" && Number.isInteger(obj.endLine) && obj.endLine >= startLine
          ? Math.min(obj.endLine, startLine + 200)
          : startLine + 120;
      return { ok: true, value: { path: obj.path.trim(), startLine, endLine } };
    },
    validateOutput: (raw) =>
      typeof raw === "object" &&
      raw !== null &&
      typeof (raw as { content?: unknown }).content === "string"
        ? { ok: true, value: raw }
        : { ok: false, message: "Expected { path, content, totalLines } output." },
    resolveResourceScope: (input) => {
      const checked = confineSafePath(rootReal, input.path);
      if (!checked.ok) return { ok: false, message: checked.message };
      return { ok: true, value: `${scopePrefix}/${checked.cleanRel}` };
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: costUnit, value: stepCost }] }),
    implementation: {
      execute: async (input, ctx) => {
        const checked = confineSafePath(rootReal, input.path);
        if (!checked.ok) {
          return {
            kind: "failed_known",
            errorCode: "SCOPE_DENIED",
            message: checked.message,
            cost: { kind: "known", actual: [{ unit: costUnit, value: 0 }] },
          };
        }
        const allLines = readFileSync(checked.fullPath, "utf8").split("\n");
        const slice = allLines.slice(input.startLine - 1, input.endLine);
        const output = {
          path: checked.cleanRel,
          startLine: input.startLine,
          endLine: Math.min(input.endLine, allLines.length),
          totalLines: allLines.length,
          content: slice.join("\n"),
        };
        return {
          kind: "confirmed",
          receipt: {
            externalRef: `repo-read:${checked.cleanRel}:${ctx.invocationId}`,
            sourceKind: "observation",
            contentHash: sha256(JSON.stringify(output)),
            observedAt: ctx.now,
          },
          output,
          cost: { kind: "known", actual: [{ unit: costUnit, value: stepCost }] },
        };
      },
    },
  };

  const searchTextCap: CapabilityDefinition<{
    readonly query: string;
    readonly maxMatches: number;
  }> = {
    id: "repo.search_text",
    version: "1.0.0",
    effectClass: "read_only",
    retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Pure read-only text search." },
    validateInput: (raw) => {
      if (typeof raw !== "object" || raw === null) {
        return { ok: false, message: "Input must be an object with query." };
      }
      const obj = raw as Record<string, unknown>;
      if (typeof obj.query !== "string" || !obj.query.trim()) {
        return { ok: false, message: "query must be a non-empty string." };
      }
      const maxMatches =
        typeof obj.maxMatches === "number" && Number.isInteger(obj.maxMatches) && obj.maxMatches > 0
          ? Math.min(obj.maxMatches, 50)
          : 20;
      return { ok: true, value: { query: obj.query.trim(), maxMatches } };
    },
    validateOutput: (raw) =>
      typeof raw === "object" &&
      raw !== null &&
      Array.isArray((raw as { matches?: unknown }).matches)
        ? { ok: true, value: raw }
        : { ok: false, message: "Expected { query, matches } output." },
    resolveResourceScope: () => ({ ok: true, value: scopePrefix }),
    upperBoundCost: () => ({ ok: true, value: [{ unit: costUnit, value: stepCost }] }),
    implementation: {
      execute: async (input, ctx) => {
        const files: string[] = [];
        walkSafeFiles(rootReal, rootReal, files, 200);
        const matches: {
          readonly path: string;
          readonly line: number;
          readonly snippet: string;
        }[] = [];
        for (const rel of files) {
          if (matches.length >= input.maxMatches) break;
          const lines = readFileSync(join(rootReal, rel), "utf8").split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const lineText = lines[i] ?? "";
            if (lineText.includes(input.query)) {
              matches.push({ path: rel, line: i + 1, snippet: lineText.trim().slice(0, 160) });
              if (matches.length >= input.maxMatches) break;
            }
          }
        }
        const output = { query: input.query, matches };
        return {
          kind: "confirmed",
          receipt: {
            externalRef: `repo-search:${ctx.invocationId}`,
            sourceKind: "observation",
            contentHash: sha256(JSON.stringify(output)),
            observedAt: ctx.now,
          },
          output,
          cost: { kind: "known", actual: [{ unit: costUnit, value: stepCost }] },
        };
      },
    },
  };

  for (const res of [
    registry.register(listFiles),
    registry.register(readFileCap),
    registry.register(searchTextCap),
  ]) {
    if (!res.ok) {
      throw new Error(`Failed to register read-only repo capability: ${res.error.message}`);
    }
  }
}
