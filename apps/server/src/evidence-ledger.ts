import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { type WorkVerificationReceipt, toolResultFailed } from "@horizon/core";
import { sanitizeEntityKey } from "./runner-helpers.js";

export interface ExecutionCheckReceipt {
  readonly id: string;
  readonly entityKey?: string;
  readonly command: string;
  readonly cwd: string;
  readonly revisionFingerprint: string;
  readonly exitCode: number;
  readonly passed: boolean;
  /** True only when running the command did NOT mutate workspace state (fingerprintBefore === fingerprintAfter). */
  readonly pureReadOnly: boolean;
  readonly summary: string;
  /** Preserved up to 6,000 chars (never silently truncated to 1,200 chars). */
  readonly outputTail: string;
  readonly durationMs: number;
  readonly actor: string;
  readonly recordedAt: string;
}

// Updating a receipt, scratchpad or agent memory does not change the deliverable.
const ignoredReviewPaths = [
  "BACKLOG.json",
  "BACKLOG.md",
  "CHECKS_LEDGER.json",
  "PLAN.md",
  "MEMORY.md",
  "OUTCOMES.jsonl",
  "memory",
  "entities",
  ".sandbox-env",
];

function fileDigest(root: string, path: string) {
  try {
    const file = realpathSync(resolve(root, path));
    if (!file.startsWith(realpathSync(root) + sep) || !statSync(file).isFile()) return undefined;
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

function fileRevision(files: Map<string, string>) {
  return `files:${createHash("sha256")
    .update(JSON.stringify([...files]))
    .digest("hex")}`;
}

export function currentReviewRevision(
  dir: string,
  prior?: Pick<WorkVerificationReceipt, "revisionFingerprint" | "verifiedScopes">,
) {
  if (prior?.revisionFingerprint?.startsWith("files:")) {
    const files = new Map<string, string>();
    for (const path of prior.verifiedScopes ?? []) {
      const digest = fileDigest(dir, path);
      if (!digest) return "missing";
      files.set(path, digest);
    }
    return files.size ? fileRevision(files) : "missing";
  }
  return `workspace:${computeWorkspaceFingerprint(dir, true)}`;
}

// Primary and delegated verifiers must inspect the work before signing off.
// Scope file checks to what the verifier actually opened, not its self-report.
export function beginReview(dir: string) {
  const files = new Map<string, string>();
  const start = currentReviewRevision(dir);
  let inspected = false;
  let failed = false;
  return {
    inspect(tool: string, effect: string, result: unknown) {
      const r = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
      if (toolResultFailed(r)) {
        failed = true;
        return;
      }
      if (tool === "workspace.readFile" && typeof r.path === "string") {
        const digest = fileDigest(dir, r.path);
        if (!digest || files.size >= 20) failed = true;
        else files.set(r.path, digest);
      }
      if (
        effect === "read" &&
        !tool.startsWith("fleet.") &&
        tool !== "sandbox.status" &&
        tool !== "work.list"
      )
        inspected = true;
    },
    finish() {
      const revisionFingerprint = files.size ? fileRevision(files) : start;
      const verifiedScopes = [...files.keys()];
      const stale =
        revisionFingerprint !== currentReviewRevision(dir, { revisionFingerprint, verifiedScopes });
      const error = failed
        ? "A verification check failed."
        : !inspected
          ? "No successful inspection."
          : stale
            ? "The reviewed work changed during verification."
            : undefined;
      return { error, revisionFingerprint, verifiedScopes };
    },
  };
}

const MAX_LEDGER_ENTRIES = 80;
const MAX_OUTPUT_TAIL_CHARS = 6_000;

function ledgerPath(crewDir: string, entityKey?: string): string {
  const slug = entityKey?.trim() ? sanitizeEntityKey(entityKey) : "";
  if (slug) {
    return join(crewDir, "entities", `${slug}.checks.json`);
  }
  return join(crewDir, "CHECKS_LEDGER.json");
}

/**
 * Computes a fast, deterministic workspace/directory revision fingerprint:
 * - Inside a git repository/worktree: hashes `HEAD` SHA + working-tree `git status --porcelain`
 *   + dirty diff hash so any tracked or untracked change immediately invalidates cached checks.
 * - Outside git (non-engineering workspaces): hashes relative file paths + size + mtimeMs (depth <= 3).
 */
export function computeWorkspaceFingerprint(targetDir: string, review = false): string {
  if (!existsSync(targetDir)) {
    return "missing";
  }
  const abs = resolve(targetDir);
  try {
    if (review && !existsSync(join(abs, ".git"))) throw new Error("Use local workspace");
    const paths = review ? ["--", ".", ...ignoredReviewPaths.map((p) => `:(exclude)${p}`)] : [];
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: abs,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const status = execFileSync(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all", ...paths],
      {
        cwd: abs,
        encoding: "utf8",
        timeout: 2_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const hash = createHash("sha256").update(`git:${head}\n${status}`);
    if (status.trim().length > 0) {
      try {
        const diff = execFileSync("git", ["diff", "HEAD", ...paths], {
          cwd: abs,
          encoding: "utf8",
          timeout: 2_000,
          maxBuffer: 2 * 1024 * 1024,
          stdio: ["ignore", "pipe", "ignore"],
        });
        hash.update("\nDIFF:\n").update(diff);
      } catch {
        // Fallback to status + mtime of dirty paths if diff exceeds buffer.
      }
      for (const line of status.split("\n")) {
        const rel = line.slice(3).trim();
        if (!rel) {
          continue;
        }
        const p = join(abs, rel);
        try {
          const st = statSync(p);
          hash.update(`\nFILE:${rel}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {
          // Deleted or renamed path already reflected in status.
        }
      }
    }
    return `git_${head.slice(0, 12)}_${hash.digest("hex").slice(0, 16)}`;
  } catch {
    // Non-git workspace: deterministic mtime+size snapshot (skip heavy/ephemeral dirs)
    const hash = createHash("sha256");
    const walk = (dir: string, depth: number, prefix: string): void => {
      if (depth > 3) {
        return;
      }
      let entries: string[];
      try {
        entries = readdirSync(dir).sort();
      } catch {
        return;
      }
      for (const name of entries) {
        if (
          (review && !prefix && ignoredReviewPaths.includes(name)) ||
          name === "node_modules" ||
          name === ".git" ||
          name === ".sandbox-env" ||
          name === "entities" ||
          name === "CHECKS_LEDGER.json"
        ) {
          continue;
        }
        const full = join(dir, name);
        const rel = prefix ? `${prefix}/${name}` : name;
        try {
          const st = statSync(full);
          if (st.isDirectory()) {
            walk(full, depth + 1, rel);
          } else {
            hash.update(`${rel}:${st.size}:${Math.trunc(st.mtimeMs)}\n`);
          }
        } catch {
          // Ignore transient files.
        }
      }
    };
    walk(abs, 0, "");
    return `fs_${hash.digest("hex").slice(0, 20)}`;
  }
}

export function readEvidenceLedger(
  crewDir: string,
  entityKey?: string,
): readonly ExecutionCheckReceipt[] {
  const file = ledgerPath(crewDir, entityKey);
  if (!existsSync(file)) {
    return [];
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return Array.isArray(parsed) ? (parsed as ExecutionCheckReceipt[]) : [];
  } catch {
    return [];
  }
}

function writeLedgerFile(file: string, items: readonly ExecutionCheckReceipt[]): void {
  const dir = resolve(file, "..");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(items.slice(-MAX_LEDGER_ENTRIES), null, 2), "utf8");
}

export function recordCheckReceipt(
  crewDir: string,
  input: Omit<ExecutionCheckReceipt, "id" | "outputTail"> & { readonly rawOutput: string },
): ExecutionCheckReceipt {
  const outputTail =
    input.rawOutput.length <= MAX_OUTPUT_TAIL_CHARS
      ? input.rawOutput
      : `… (${input.rawOutput.length - MAX_OUTPUT_TAIL_CHARS} earlier chars omitted)\n${input.rawOutput.slice(-MAX_OUTPUT_TAIL_CHARS)}`;
  const receipt: ExecutionCheckReceipt = {
    id: `chk_${createHash("sha256")
      .update(`${input.command}|${input.cwd}|${input.revisionFingerprint}|${input.recordedAt}`)
      .digest("hex")
      .slice(0, 12)}`,
    ...(input.entityKey ? { entityKey: input.entityKey } : {}),
    command: input.command,
    cwd: input.cwd,
    revisionFingerprint: input.revisionFingerprint,
    exitCode: input.exitCode,
    passed: input.passed,
    pureReadOnly: input.pureReadOnly,
    summary: input.summary.slice(0, 320),
    outputTail,
    durationMs: input.durationMs,
    actor: input.actor,
    recordedAt: input.recordedAt,
  };

  // Write to crew-wide ledger (so Lead, owner, and verifier all share recorded evidence)
  const crewFile = ledgerPath(crewDir);
  const crewItems = [...readEvidenceLedger(crewDir), receipt];
  writeLedgerFile(crewFile, crewItems);

  // Also index under the entity-scoped ledger when entityKey is set
  if (input.entityKey?.trim()) {
    const entFile = ledgerPath(crewDir, input.entityKey);
    const entItems = [...readEvidenceLedger(crewDir, input.entityKey), receipt];
    writeLedgerFile(entFile, entItems);
  }
  return receipt;
}

/**
 * Looks up an already-passed, pure (non-mutating) check receipt for the exact same
 * `(command, cwd, revisionFingerprint)` so agents never waste turns re-running identical
 * passing checks on an unchanged revision.
 */
export function findReusableCheckReceipt(
  crewDir: string,
  query: {
    readonly command: string;
    readonly cwd: string;
    readonly revisionFingerprint: string;
    readonly entityKey?: string;
  },
): ExecutionCheckReceipt | undefined {
  if (!query.revisionFingerprint || query.revisionFingerprint === "missing") {
    return undefined;
  }
  // Every run is appended to the crew ledger. Only its latest matching result
  // can authorize reuse, even when the entity index still contains an older pass.
  const latest = readEvidenceLedger(crewDir).findLast(
    (r) =>
      r?.command === query.command &&
      r.cwd === query.cwd &&
      r.revisionFingerprint === query.revisionFingerprint,
  );
  return latest?.pureReadOnly && latest.passed ? latest : undefined;
}

/** Formats recent recorded check receipts for injection into owner/verifier prompts. */
export function formatEvidenceLedgerDigest(crewDir: string, entityKey?: string, limit = 8): string {
  const items = entityKey ? readEvidenceLedger(crewDir, entityKey) : readEvidenceLedger(crewDir);
  if (items.length === 0) {
    return "";
  }
  const recent = items.slice(-limit).reverse();
  return [
    `Recorded Execution & Verification Evidence${entityKey ? ` (${entityKey})` : ""} — REUSE passing checks at matching revision instead of re-running:`,
    ...recent.map(
      (r) =>
        `- [${r.passed ? "PASS" : `FAIL exit=${r.exitCode}`}] \`${r.command.slice(0, 120)}\` (cwd=${r.cwd}, rev=${r.revisionFingerprint.slice(0, 20)}, by=${r.actor}, ${r.recordedAt.slice(0, 19)}): ${r.summary}`,
    ),
  ].join("\n");
}
