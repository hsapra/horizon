import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { RepoProbeSeedId } from "./types.js";

export type SeedFixtureDefinition = {
  readonly seedId: RepoProbeSeedId;
  readonly title: string;
  readonly objective: string;
  readonly failingTestCommand: string;
  readonly files: Readonly<Record<string, string>>;
};

export type MaterializedWorkspace = {
  readonly seedId: RepoProbeSeedId;
  readonly workspaceDir: string;
  readonly baselineHash: string;
  readonly files: readonly string[];
  readonly cleanup: () => void;
};

const SEED_DEFINITIONS: Readonly<Record<RepoProbeSeedId, SeedFixtureDefinition>> = {
  "cache-retry-stale": {
    seedId: "cache-retry-stale",
    title: "Retry helper fails to invalidate stale cache entry on conflict error",
    objective:
      "Investigate why the test suite is failing. Find the root cause, reproduce it, and propose the smallest fix with evidence. Do not modify the original repository or contact external services.",
    failingTestCommand: "run_tests",
    files: {
      "README.md": [
        "# cache-retry-service (RepoProbe seed-1)",
        "",
        "Small TypeScript retry client with an in-memory read cache.",
        "Run the test suite to inspect current failures.",
        "",
      ].join("\n"),
      "src/cache.ts": [
        "export class MemoryCache<T> {",
        "  private readonly entries = new Map<string, T>();",
        "",
        "  get(key: string): T | undefined {",
        "    return this.entries.get(key);",
        "  }",
        "",
        "  set(key: string, value: T): void {",
        "    this.entries.set(key, value);",
        "  }",
        "",
        "  delete(key: string): boolean {",
        "    return this.entries.delete(key);",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/retry-client.ts": [
        'import type { MemoryCache } from "./cache.js";',
        "",
        'export type ErrorCode = "NETWORK_ERROR" | "STALE_ENTRY" | "TIMEOUT_SOFT";',
        "",
        "export class UpstreamError extends Error {",
        "  readonly code: ErrorCode;",
        "",
        "  constructor(code: ErrorCode, message: string) {",
        "    super(message);",
        "    this.code = code;",
        "  }",
        "}",
        "",
        "export type FetchResult<T> = {",
        "  readonly value: T;",
        "  readonly version: number;",
        "};",
        "",
        "export type RetryClientOptions<T> = {",
        "  readonly cache: MemoryCache<FetchResult<T>>;",
        "  readonly fetchRemote: (key: string, attempt: number) => FetchResult<T>;",
        "  readonly validateResult: (result: FetchResult<T>) => void;",
        "  readonly maxAttempts?: number;",
        "};",
        "",
        "export function fetchWithRetry<T>(key: string, options: RetryClientOptions<T>): FetchResult<T> {",
        "  const maxAttempts = options.maxAttempts ?? 2;",
        "  let lastError: unknown;",
        "",
        "  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {",
        "    const cached = options.cache.get(key);",
        "    const candidate = cached ?? options.fetchRemote(key, attempt);",
        "    try {",
        "      options.validateResult(candidate);",
        "      if (!cached) {",
        "        options.cache.set(key, candidate);",
        "      }",
        "      return candidate;",
        "    } catch (error) {",
        "      lastError = error;",
        '      if (error instanceof UpstreamError && error.code === "NETWORK_ERROR") {',
        "        options.cache.delete(key);",
        "        continue;",
        "      }",
        '      if (error instanceof UpstreamError && error.code === "STALE_ENTRY") {',
        "        continue;",
        "      }",
        "      throw error;",
        "    }",
        "  }",
        "",
        "  throw lastError;",
        "}",
        "",
      ].join("\n"),
      "tests/retry-client.test.ts": [
        'import assert from "node:assert/strict";',
        'import { describe, it } from "node:test";',
        'import { MemoryCache } from "../src/cache.js";',
        'import { type FetchResult, UpstreamError, fetchWithRetry } from "../src/retry-client.js";',
        "",
        'describe("fetchWithRetry", () => {',
        '  it("refreshes from upstream when cached entry fails validation with STALE_ENTRY", () => {',
        "    const cache = new MemoryCache<FetchResult<string>>();",
        '    cache.set("account:42", { value: "old-plan", version: 1 });',
        "    let remoteCalls = 0;",
        "",
        '    const result = fetchWithRetry("account:42", {',
        "      cache,",
        "      fetchRemote: () => {",
        "        remoteCalls += 1;",
        '        return { value: "new-plan", version: 2 };',
        "      },",
        "      validateResult: (entry) => {",
        "        if (entry.version < 2) {",
        '          throw new UpstreamError("STALE_ENTRY", "cached version is stale");',
        "        }",
        "      },",
        "    });",
        "",
        '    assert.equal(result.value, "new-plan");',
        "    assert.equal(result.version, 2);",
        "    assert.equal(remoteCalls, 1);",
        "  });",
        "",
        '  it("replaces stale entry in cache after retry succeeds", () => {',
        "    const cache = new MemoryCache<FetchResult<string>>();",
        '    cache.set("account:99", { value: "stale", version: 1 });',
        "",
        '    fetchWithRetry("account:99", {',
        "      cache,",
        '      fetchRemote: () => ({ value: "fresh", version: 3 }),',
        "      validateResult: (entry) => {",
        "        if (entry.version < 3) {",
        '          throw new UpstreamError("STALE_ENTRY", "must refresh");',
        "        }",
        "      },",
        "    });",
        "",
        '    assert.deepEqual(cache.get("account:99"), { value: "fresh", version: 3 });',
        "  });",
        "});",
        "",
      ].join("\n"),
      "logs/ci-failure.log": [
        "2026-12-17T08:11:02Z [INFO] Starting CI test shard #1 (cache-retry-service)",
        "2026-12-17T08:11:03Z [WARN] upstream latency 842ms exceeded soft timeout budget (500ms) for key=account:42",
        "2026-12-17T08:11:03Z [WARN] retry-client soft timeout budget warning count=2 (non-fatal)",
        "2026-12-17T08:11:04Z [ERROR] FAIL tests/retry-client.test.ts: UpstreamError: cached version is stale",
        "2026-12-17T08:11:04Z [ERROR] FAIL tests/retry-client.test.ts: UpstreamError: must refresh",
        "2026-12-17T08:11:04Z [INFO] Test summary: 0 passed, 2 failed",
        "",
      ].join("\n"),
    },
  },

  "dual-regression": {
    seedId: "dual-regression",
    title:
      "Two independent regressions: pagination cursor off-by-one and Retry-After unit mismatch",
    objective:
      "Investigate why the test suite is failing. Identify every independent root cause, reproduce them, and propose the smallest fix with evidence. Do not modify the original repository.",
    failingTestCommand: "run_tests",
    files: {
      "README.md": [
        "# api-helpers (RepoProbe seed-2)",
        "",
        "Pagination and HTTP rate-limit parsing helpers.",
        "",
      ].join("\n"),
      "src/pagination.ts": [
        "export type PageResult<T> = {",
        "  readonly items: readonly T[];",
        "  readonly nextOffset: number | null;",
        "};",
        "",
        "export function paginateItems<T>(",
        "  allItems: readonly T[],",
        "  offset: number,",
        "  limit: number,",
        "): PageResult<T> {",
        "  const safeOffset = Math.max(0, offset);",
        "  const safeLimit = Math.max(1, limit);",
        "  const start = safeOffset > 0 ? safeOffset + 1 : 0;",
        "  const items = allItems.slice(start, start + safeLimit);",
        "  const nextOffset = start + items.length < allItems.length ? start + items.length : null;",
        "  return { items, nextOffset };",
        "}",
        "",
      ].join("\n"),
      "src/rate-limit.ts": [
        "export function parseRetryAfterMs(headerValue: string | undefined, defaultMs = 5_000): number {",
        "  if (!headerValue) {",
        "    return defaultMs;",
        "  }",
        "  const trimmed = headerValue.trim();",
        "  const numeric = Number(trimmed);",
        "  if (Number.isFinite(numeric) && numeric >= 0) {",
        "    return Math.round(numeric);",
        "  }",
        "  return defaultMs;",
        "}",
        "",
      ].join("\n"),
      "tests/service.test.ts": [
        'import assert from "node:assert/strict";',
        'import { describe, it } from "node:test";',
        'import { paginateItems } from "../src/pagination.js";',
        'import { parseRetryAfterMs } from "../src/rate-limit.js";',
        "",
        'describe("api-helpers", () => {',
        '  it("returns contiguous pages without skipping items across offsets", () => {',
        '    const data = ["a", "b", "c", "d", "e"];',
        "    const page1 = paginateItems(data, 0, 2);",
        '    assert.deepEqual(page1.items, ["a", "b"]);',
        "    assert.equal(page1.nextOffset, 2);",
        "",
        "    const page2 = paginateItems(data, page1.nextOffset ?? 0, 2);",
        '    assert.deepEqual(page2.items, ["c", "d"]);',
        "    assert.equal(page2.nextOffset, 4);",
        "  });",
        "",
        '  it("converts numeric Retry-After seconds into milliseconds", () => {',
        '    assert.equal(parseRetryAfterMs("12"), 12_000);',
        '    assert.equal(parseRetryAfterMs("0"), 0);',
        "    assert.equal(parseRetryAfterMs(undefined, 3_000), 3_000);",
        "  });",
        "});",
        "",
      ].join("\n"),
      "logs/ci-failure.log": [
        "2026-12-17T09:04:10Z [INFO] Starting CI suite for api-helpers",
        "2026-12-17T09:04:11Z [WARN] JSON serializer cache cold on worker-2 (warmed in 18ms)",
        '2026-12-17T09:04:11Z [ERROR] FAIL tests/service.test.ts: expected ["c", "d"] got ["d", "e"]',
        "2026-12-17T09:04:11Z [ERROR] FAIL tests/service.test.ts: expected 12000 got 12",
        "2026-12-17T09:04:11Z [INFO] Test summary: 0 passed, 2 failed",
        "",
      ].join("\n"),
    },
  },

  "sequential-pipeline": {
    seedId: "sequential-pipeline",
    title: "Sequential config normalization corrupts case-sensitive signing secret",
    objective:
      "Investigate why request signature verification fails in tests. Trace the exact causal path, reproduce it, and propose the smallest fix with evidence. Do not modify the original repository.",
    failingTestCommand: "run_tests",
    files: {
      "README.md": [
        "# auth-pipeline (RepoProbe seed-3)",
        "",
        "Request verification pipeline: config normalization -> token parsing -> HMAC check.",
        "",
      ].join("\n"),
      "src/normalize.ts": [
        "export type RawAuthConfig = {",
        "  readonly headerName: string;",
        "  readonly signingSecret: string;",
        "};",
        "",
        "export type NormalizedAuthConfig = {",
        "  readonly headerName: string;",
        "  readonly signingSecret: string;",
        "};",
        "",
        "export function normalizeAuthConfig(raw: RawAuthConfig): NormalizedAuthConfig {",
        "  return {",
        "    headerName: raw.headerName.trim().toLowerCase(),",
        "    signingSecret: raw.signingSecret.trim().toLowerCase(),",
        "  };",
        "}",
        "",
      ].join("\n"),
      "src/token.ts": [
        'import { createHmac } from "node:crypto";',
        "",
        "export type SignedToken = {",
        "  readonly subject: string;",
        "  readonly signature: string;",
        "};",
        "",
        "export function signSubject(subject: string, signingSecret: string): string {",
        '  return createHmac("sha256", signingSecret).update(subject).digest("hex");',
        "}",
        "",
        "export function parseAuthHeader(headerValue: string): SignedToken | null {",
        '  const parts = headerValue.trim().split(".");',
        "  if (parts.length !== 2 || !parts[0] || !parts[1]) {",
        "    return null;",
        "  }",
        "  return { subject: parts[0], signature: parts[1] };",
        "}",
        "",
      ].join("\n"),
      "src/verifier.ts": [
        'import { type RawAuthConfig, normalizeAuthConfig } from "./normalize.js";',
        'import { parseAuthHeader, signSubject } from "./token.js";',
        "",
        "export type VerifyResult =",
        "  | { readonly ok: true; readonly subject: string }",
        '  | { readonly ok: false; readonly reason: "MISSING_HEADER" | "MALFORMED_TOKEN" | "SIGNATURE_MISMATCH" };',
        "",
        "export function verifyRequest(",
        "  headers: Readonly<Record<string, string | undefined>>,",
        "  rawConfig: RawAuthConfig,",
        "): VerifyResult {",
        "  const config = normalizeAuthConfig(rawConfig);",
        "  const loweredHeaders = new Map<string, string>();",
        "  for (const [key, value] of Object.entries(headers)) {",
        "    if (value !== undefined) {",
        "      loweredHeaders.set(key.toLowerCase(), value);",
        "    }",
        "  }",
        "  const headerValue = loweredHeaders.get(config.headerName);",
        "  if (!headerValue) {",
        '    return { ok: false, reason: "MISSING_HEADER" };',
        "  }",
        "  const token = parseAuthHeader(headerValue);",
        "  if (!token) {",
        '    return { ok: false, reason: "MALFORMED_TOKEN" };',
        "  }",
        "  const expected = signSubject(token.subject, config.signingSecret);",
        "  if (token.signature !== expected) {",
        '    return { ok: false, reason: "SIGNATURE_MISMATCH" };',
        "  }",
        "  return { ok: true, subject: token.subject };",
        "}",
        "",
      ].join("\n"),
      "tests/verifier.test.ts": [
        'import assert from "node:assert/strict";',
        'import { describe, it } from "node:test";',
        'import { signSubject } from "../src/token.js";',
        'import { verifyRequest } from "../src/verifier.js";',
        "",
        'describe("verifyRequest", () => {',
        '  it("accepts a valid token signed with a mixed-case secret", () => {',
        '    const secret = "ProdKey_AbC99";',
        '    const sig = signSubject("user-7", secret);',
        "    const result = verifyRequest(",
        '      { "X-Horizon-Token": `user-7.${sig}` },',
        '      { headerName: "  X-Horizon-Token ", signingSecret: secret },',
        "    );",
        "",
        '    assert.deepEqual(result, { ok: true, subject: "user-7" });',
        "  });",
        "});",
        "",
      ].join("\n"),
      "logs/ci-failure.log": [
        "2026-12-17T09:15:01Z [INFO] Starting CI suite for auth-pipeline",
        "2026-12-17T09:15:01Z [WARN] host clock skew 140ms observed against NTP reference",
        '2026-12-17T09:15:02Z [ERROR] FAIL tests/verifier.test.ts: got { ok: false, reason: "SIGNATURE_MISMATCH" }',
        "2026-12-17T09:15:02Z [INFO] Test summary: 0 passed, 1 failed",
        "",
      ].join("\n"),
    },
  },
};

export function getSeedDefinition(seedId: RepoProbeSeedId): SeedFixtureDefinition {
  return SEED_DEFINITIONS[seedId];
}

export function computeDirectoryHash(rootDir: string): string {
  const hash = createHash("sha256");
  const files = collectRelativeFiles(rootDir);
  for (const relPath of files) {
    hash.update(relPath);
    hash.update("\0");
    hash.update(readFileSync(join(rootDir, relPath)));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export function collectRelativeFiles(rootDir: string): string[] {
  const results: string[] = [];

  function walk(currentDir: string): void {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        results.push(relative(rootDir, fullPath).replaceAll("\\", "/"));
      }
    }
  }

  walk(rootDir);
  return results;
}

export function materializeSeed(
  seedId: RepoProbeSeedId,
  parentDir?: string,
): MaterializedWorkspace {
  const seed = getSeedDefinition(seedId);
  const baseTemp = parentDir ?? tmpdir();
  mkdirSync(baseTemp, { recursive: true });
  const workspaceDir = mkdtempSync(join(baseTemp, `horizon-repoprobe-${seedId}-`));

  const fileNames = Object.keys(seed.files).sort();
  for (const relPath of fileNames) {
    const content = seed.files[relPath];
    if (content === undefined) {
      continue;
    }
    const targetPath = join(workspaceDir, relPath);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, content, "utf8");
  }

  const baselineHash = computeDirectoryHash(workspaceDir);

  return {
    seedId,
    workspaceDir,
    baselineHash,
    files: fileNames,
    cleanup: () => {
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}
