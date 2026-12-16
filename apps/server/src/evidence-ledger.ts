import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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

const MAX_LEDGER_ENTRIES = 80;
const MAX_OUTPUT_TAIL_CHARS = 6_000;

function sanitizeEntitySlug(entityKey: string): string {
  return entityKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function ledgerPath(crewDir: string, entityKey?: string): string {
  if (entityKey?.trim()) {
    return join(crewDir, "entities", `${sanitizeEntitySlug(entityKey)}.checks.json`);
  }
  return join(crewDir, "CHECKS_LEDGER.json");
}

/**
 * Computes a fast, deterministic workspace/directory revision fingerprint:
 * - Inside a git repository/worktree: hashes `HEAD` SHA + working-tree `git status --porcelain`
 *   + dirty diff hash so any tracked or untracked change immediately invalidates cached checks.
 * - Outside git (non-engineering workspaces): hashes relative file paths + size + mtimeMs (depth <= 3).
 */
export function computeWorkspaceFingerprint(targetDir: string): string {
  if (!existsSync(targetDir)) {
    return "missing";
  }
  const abs = resolve(targetDir);
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: abs,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const status = execFileSync("git", ["status", "--porcelain=v1"], {
      cwd: abs,
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const hash = createHash("sha256").update(`git:${head}\n${status}`);
    if (status.trim().length > 0) {
      try {
        const diff = execFileSync("git", ["diff", "HEAD"], {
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
  const sources = [
    ...(query.entityKey ? readEvidenceLedger(crewDir, query.entityKey) : []),
    ...readEvidenceLedger(crewDir),
  ];
  for (let i = sources.length - 1; i >= 0; i -= 1) {
    const r = sources[i];
    if (
      r?.pureReadOnly &&
      r.passed &&
      r.command === query.command &&
      r.cwd === query.cwd &&
      r.revisionFingerprint === query.revisionFingerprint
    ) {
      return r;
    }
  }
  return undefined;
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
