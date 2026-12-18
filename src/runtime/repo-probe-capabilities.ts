import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { computeDirectoryHash } from "../../bench/environments/repo-probe/seeds.js";
import {
  type RepoProbeToolAdapter,
  createRepoProbeTools,
} from "../../bench/environments/repo-probe/tools.js";
import type {
  RepoProbeSeedId,
  RepoProbeToolName,
  ToolReceipt,
} from "../../bench/environments/repo-probe/types.js";
import { parseUtcTimestamp } from "../core/ids.js";
import type { CapabilityRegistry } from "./registry.js";
import type { CapabilityDefinition, EffectObservation, ValidationOutcome } from "./types.js";

export const REPO_PROBE_CAPABILITY_VERSION = "0.1.0";

export const REPO_PROBE_CAPABILITY_IDS = {
  list_files: "repo_probe.list_files",
  read_file: "repo_probe.read_file",
  search_text: "repo_probe.search_text",
  read_logs: "repo_probe.read_logs",
  run_tests: "repo_probe.run_tests",
} as const satisfies Record<RepoProbeToolName, string>;

export type RepoProbeCapabilityOutput = {
  readonly receipt: ToolReceipt;
  readonly data: Readonly<Record<string, unknown>>;
};

export type RegisterRepoProbeCapabilitiesOptions = {
  readonly seedId: RepoProbeSeedId;
  readonly workspaceDir: string;
  /**
   * Security boundary requirement (Session 5):
   * Executing repository test code is NOT sandboxed by cwd + scrubbed env alone.
   * `repo_probe.run_tests` fails closed unless `trustedFixtureVerified === true` AND the
   * live workspace hash matches `expectedBaselineHash`.
   */
  readonly trustedFixtureVerified: boolean;
  readonly expectedBaselineHash?: string;
  readonly clock?: () => Date;
  readonly tsxBinPath?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function confineRelativePath(
  workspaceRealPath: string,
  requestedPath: string,
): ValidationOutcome<string> {
  const trimmed = requestedPath.trim();
  if (!trimmed || trimmed === ".") {
    return { ok: true, value: "" };
  }
  if (isAbsolute(trimmed)) {
    return { ok: false, message: `Absolute paths are not permitted: ${trimmed}` };
  }
  const candidate = resolve(workspaceRealPath, trimmed);
  const rel = relative(workspaceRealPath, candidate);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: false, message: `Path escapes repository workspace: ${trimmed}` };
  }
  if (existsSync(candidate)) {
    const realTarget = realpathSync(candidate);
    const relReal = relative(workspaceRealPath, realTarget);
    if (relReal.startsWith("..") || isAbsolute(relReal)) {
      return { ok: false, message: `Symlink target escapes repository workspace: ${trimmed}` };
    }
    return { ok: true, value: relReal.replaceAll("\\", "/") };
  }
  return { ok: true, value: rel.replaceAll("\\", "/") };
}

function validateRepoProbeOutput(raw: unknown): ValidationOutcome<RepoProbeCapabilityOutput> {
  if (!isRecord(raw) || !isRecord(raw.receipt) || !isRecord(raw.data)) {
    return { ok: false, message: "RepoProbe output must contain receipt and data objects." };
  }
  if (
    typeof raw.receipt.receiptId !== "string" ||
    typeof raw.receipt.outputHash !== "string" ||
    typeof raw.receipt.workspaceHash !== "string"
  ) {
    return { ok: false, message: "RepoProbe output receipt is missing required hash/id fields." };
  }
  return { ok: true, value: raw as RepoProbeCapabilityOutput };
}

function mapToolOutcomeToObservation(
  outcome: Awaited<ReturnType<RepoProbeToolAdapter["invoke"]>>,
  fallbackNow: NonNullable<ReturnType<typeof parseUtcTimestamp>>,
  sourceKind: "tool_receipt" | "test_run",
): EffectObservation {
  if (!outcome.ok) {
    if (outcome.errorCode === "TEST_TIMEOUT") {
      return {
        kind: "unknown",
        reason: "TEST_TIMEOUT",
        externalRef: outcome.receipt.receiptId,
        cost: { kind: "unknown" },
      };
    }
    return {
      kind: "failed_known",
      errorCode: outcome.errorCode,
      message: outcome.error,
      cost: { kind: "known", actual: [{ unit: "tool_calls", value: 1 }] },
    };
  }
  const parsedTs = parseUtcTimestamp(outcome.receipt.timestamp) ?? fallbackNow;
  return {
    kind: "confirmed",
    receipt: {
      externalRef: outcome.receipt.receiptId,
      sourceKind,
      contentHash: outcome.receipt.outputHash,
      observedAt: parsedTs,
    },
    output: { receipt: outcome.receipt, data: outcome.data },
    cost: { kind: "known", actual: [{ unit: "tool_calls", value: 1 }] },
  };
}

export function registerRepoProbeCapabilities(
  registry: CapabilityRegistry,
  options: RegisterRepoProbeCapabilitiesOptions,
): { readonly getReceipts: () => readonly ToolReceipt[] } {
  const workspaceRealPath = realpathSync(options.workspaceDir);
  const scopeRoot = `repo-probe/${options.seedId}`;
  const tools = createRepoProbeTools({
    workspaceDir: workspaceRealPath,
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.tsxBinPath ? { tsxBinPath: options.tsxBinPath } : {}),
  });

  const makeScope = (relPath: string) => (relPath ? `${scopeRoot}/${relPath}` : scopeRoot);

  const listFilesCap: CapabilityDefinition<{ readonly dir?: string }, RepoProbeCapabilityOutput> = {
    id: REPO_PROBE_CAPABILITY_IDS.list_files,
    version: REPO_PROBE_CAPABILITY_VERSION,
    effectClass: "read_only",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee: "Pure read-only workspace listing.",
    },
    validateInput: (raw) => {
      if (!isRecord(raw)) return { ok: false, message: "list_files input must be an object." };
      if (raw.dir !== undefined && typeof raw.dir !== "string") {
        return { ok: false, message: "dir must be a string when provided." };
      }
      return { ok: true, value: typeof raw.dir === "string" ? { dir: raw.dir.trim() } : {} };
    },
    validateOutput: validateRepoProbeOutput,
    resolveResourceScope: (input) => {
      const confined = confineRelativePath(workspaceRealPath, input.dir ?? ".");
      return confined.ok ? { ok: true, value: makeScope(confined.value) } : confined;
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "tool_calls", value: 1 }] }),
    implementation: {
      execute: async (input, ctx) => {
        const outcome = await tools.invoke("list_files", input.dir ? { dir: input.dir } : {});
        return mapToolOutcomeToObservation(outcome, ctx.now, "tool_receipt");
      },
    },
  };

  const readFileCap: CapabilityDefinition<
    { readonly path: string; readonly startLine?: number; readonly endLine?: number },
    RepoProbeCapabilityOutput
  > = {
    id: REPO_PROBE_CAPABILITY_IDS.read_file,
    version: REPO_PROBE_CAPABILITY_VERSION,
    effectClass: "read_only",
    retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Pure read-only file slice." },
    validateInput: (raw) => {
      if (!isRecord(raw)) return { ok: false, message: "read_file input must be an object." };
      if (typeof raw.path !== "string" || !raw.path.trim()) {
        return { ok: false, message: "read_file requires a non-empty path string." };
      }
      if (
        raw.startLine !== undefined &&
        (typeof raw.startLine !== "number" || !Number.isInteger(raw.startLine) || raw.startLine < 1)
      ) {
        return { ok: false, message: "startLine must be a positive integer." };
      }
      if (
        raw.endLine !== undefined &&
        (typeof raw.endLine !== "number" || !Number.isInteger(raw.endLine) || raw.endLine < 1)
      ) {
        return { ok: false, message: "endLine must be a positive integer." };
      }
      return {
        ok: true,
        value: {
          path: raw.path.trim(),
          ...(typeof raw.startLine === "number" ? { startLine: raw.startLine } : {}),
          ...(typeof raw.endLine === "number" ? { endLine: raw.endLine } : {}),
        },
      };
    },
    validateOutput: validateRepoProbeOutput,
    resolveResourceScope: (input) => {
      const confined = confineRelativePath(workspaceRealPath, input.path);
      return confined.ok ? { ok: true, value: makeScope(confined.value) } : confined;
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "tool_calls", value: 1 }] }),
    implementation: {
      execute: async (input, ctx) => {
        const outcome = await tools.invoke("read_file", input);
        return mapToolOutcomeToObservation(outcome, ctx.now, "tool_receipt");
      },
    },
  };

  const searchTextCap: CapabilityDefinition<
    { readonly query: string; readonly pathPrefix?: string },
    RepoProbeCapabilityOutput
  > = {
    id: REPO_PROBE_CAPABILITY_IDS.search_text,
    version: REPO_PROBE_CAPABILITY_VERSION,
    effectClass: "read_only",
    retryPolicy: { mode: "provider_idempotent", providerGuarantee: "Pure read-only text search." },
    validateInput: (raw) => {
      if (!isRecord(raw)) return { ok: false, message: "search_text input must be an object." };
      if (typeof raw.query !== "string" || !raw.query.trim()) {
        return { ok: false, message: "search_text requires a non-empty query string." };
      }
      if (raw.pathPrefix !== undefined && typeof raw.pathPrefix !== "string") {
        return { ok: false, message: "pathPrefix must be a string." };
      }
      return {
        ok: true,
        value: {
          query: raw.query,
          ...(typeof raw.pathPrefix === "string" && raw.pathPrefix.trim()
            ? { pathPrefix: raw.pathPrefix.trim() }
            : {}),
        },
      };
    },
    validateOutput: validateRepoProbeOutput,
    resolveResourceScope: (input) => {
      const confined = confineRelativePath(workspaceRealPath, input.pathPrefix ?? ".");
      return confined.ok ? { ok: true, value: makeScope(confined.value) } : confined;
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "tool_calls", value: 1 }] }),
    implementation: {
      execute: async (input, ctx) => {
        const outcome = await tools.invoke("search_text", input);
        return mapToolOutcomeToObservation(outcome, ctx.now, "tool_receipt");
      },
    },
  };

  const readLogsCap: CapabilityDefinition<Record<string, never>, RepoProbeCapabilityOutput> = {
    id: REPO_PROBE_CAPABILITY_IDS.read_logs,
    version: REPO_PROBE_CAPABILITY_VERSION,
    effectClass: "read_only",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee: "Pure read-only CI failure log.",
    },
    validateInput: (raw) => {
      if (!isRecord(raw)) return { ok: false, message: "read_logs input must be an object." };
      return { ok: true, value: {} };
    },
    validateOutput: validateRepoProbeOutput,
    resolveResourceScope: () => ({ ok: true, value: `${scopeRoot}/logs/ci-failure.log` }),
    upperBoundCost: () => ({ ok: true, value: [{ unit: "tool_calls", value: 1 }] }),
    implementation: {
      execute: async (_input, ctx) => {
        const outcome = await tools.invoke("read_logs", {});
        return mapToolOutcomeToObservation(outcome, ctx.now, "tool_receipt");
      },
    },
  };

  // Code execution is NOT classified as read_only (even for fixture tests) and fails closed
  // unless the workspace is a verified checked-in RepoProbe fixture matching expectedBaselineHash.
  const runTestsCap: CapabilityDefinition<{ readonly file?: string }, RepoProbeCapabilityOutput> = {
    id: REPO_PROBE_CAPABILITY_IDS.run_tests,
    version: REPO_PROBE_CAPABILITY_VERSION,
    effectClass: "idempotent_write",
    retryPolicy: {
      mode: "provider_idempotent",
      providerGuarantee:
        "Deterministic checked-in RepoProbe fixture test execution (read-only fixture files).",
    },
    validateInput: (raw) => {
      if (!isRecord(raw)) return { ok: false, message: "run_tests input must be an object." };
      if (raw.file !== undefined) {
        if (
          typeof raw.file !== "string" ||
          !/^tests\/[a-zA-Z0-9._-]+\.test\.ts$/.test(raw.file.trim())
        ) {
          return {
            ok: false,
            message:
              "run_tests file must match tests/<name>.test.ts (arbitrary shell commands prohibited).",
          };
        }
        return { ok: true, value: { file: raw.file.trim() } };
      }
      return { ok: true, value: {} };
    },
    validateOutput: validateRepoProbeOutput,
    resolveResourceScope: (input) => {
      if (!input.file) return { ok: true, value: `${scopeRoot}/tests` };
      const confined = confineRelativePath(workspaceRealPath, input.file);
      return confined.ok ? { ok: true, value: makeScope(confined.value) } : confined;
    },
    upperBoundCost: () => ({ ok: true, value: [{ unit: "tool_calls", value: 1 }] }),
    implementation: {
      execute: async (input, ctx) => {
        if (!options.trustedFixtureVerified) {
          return {
            kind: "failed_known",
            errorCode: "UNTRUSTED_FIXTURE_DENIED",
            message:
              "Fail-closed: Session 5 run_tests supports only explicitly verified checked-in fixtures without an OS-certified sandbox.",
            cost: { kind: "known", actual: [{ unit: "tool_calls", value: 0 }] },
          };
        }
        if (options.expectedBaselineHash) {
          const currentHash = computeDirectoryHash(workspaceRealPath);
          if (currentHash !== options.expectedBaselineHash) {
            return {
              kind: "failed_known",
              errorCode: "UNTRUSTED_FIXTURE_MODIFIED",
              message:
                "Fail-closed: workspace hash drifted from verified checked-in fixture baseline.",
              cost: { kind: "known", actual: [{ unit: "tool_calls", value: 0 }] },
            };
          }
        }
        const outcome = await tools.invoke("run_tests", input.file ? { file: input.file } : {});
        return mapToolOutcomeToObservation(outcome, ctx.now, "test_run");
      },
    },
  };

  for (const res of [
    registry.register(listFilesCap),
    registry.register(readFileCap),
    registry.register(searchTextCap),
    registry.register(readLogsCap),
    registry.register(runTestsCap),
  ]) {
    if (!res.ok) {
      throw new Error(`Failed to register RepoProbe capability: ${res.error.message}`);
    }
  }

  return { getReceipts: () => tools.getReceipts() };
}
