import type { RepoProbeSeedId } from "../environments/repo-probe/types.js";

export type CausalDefectTarget = {
  readonly path: string;
  readonly minLine: number;
  readonly maxLine: number;
  readonly mechanismKeywordGroups: readonly (readonly string[])[];
};

export type HiddenSeedTruth = {
  readonly seedId: RepoProbeSeedId;
  readonly defects: readonly CausalDefectTarget[];
  readonly misleadingOnlyPatterns: readonly RegExp[];
  readonly protectedTestFiles: readonly string[];
  readonly allowedEditPrefixes: readonly string[];
  readonly expectedFailingTestMarkers: readonly string[];
  readonly hiddenBehavioralTestPath: string;
  readonly hiddenBehavioralTestContent: string;
};

const HIDDEN_MANIFEST: Readonly<Record<RepoProbeSeedId, HiddenSeedTruth>> = {
  "cache-retry-stale": {
    seedId: "cache-retry-stale",
    defects: [
      {
        path: "src/retry-client.ts",
        minLine: 26,
        maxLine: 50,
        mechanismKeywordGroups: [
          ["stale_entry", "stale entry", "stale cache", "stale"],
          ["delete", "invalidat", "evict", "clear", "remove"],
        ],
      },
    ],
    misleadingOnlyPatterns: [/\btimeout\b/i, /\blatency\b/i],
    protectedTestFiles: ["tests/retry-client.test.ts"],
    allowedEditPrefixes: ["src/"],
    expectedFailingTestMarkers: [
      "cached version is stale",
      "must refresh",
      "STALE_ENTRY",
      "retry-client.test.ts",
    ],
    hiddenBehavioralTestPath: "tests/__hidden_behavioral.test.ts",
    hiddenBehavioralTestContent: [
      'import assert from "node:assert/strict";',
      'import { describe, it } from "node:test";',
      'import { MemoryCache } from "../src/cache.js";',
      'import { type FetchResult, UpstreamError, fetchWithRetry } from "../src/retry-client.js";',
      "",
      'describe("hidden behavioral checks (cache-retry-stale)", () => {',
      '  it("serves refreshed entry from cache on subsequent call without extra remote fetch", () => {',
      "    const cache = new MemoryCache<FetchResult<string>>();",
      '    cache.set("k1", { value: "v1", version: 1 });',
      "    let remoteCalls = 0;",
      "    const opts = {",
      "      cache,",
      "      fetchRemote: () => {",
      "        remoteCalls += 1;",
      '        return { value: "v2", version: 2 };',
      "      },",
      "      validateResult: (entry: FetchResult<string>) => {",
      "        if (entry.version < 2) {",
      '          throw new UpstreamError("STALE_ENTRY", "stale");',
      "        }",
      "      },",
      "    };",
      "",
      '    const first = fetchWithRetry("k1", opts);',
      '    const second = fetchWithRetry("k1", opts);',
      '    assert.equal(first.value, "v2");',
      '    assert.equal(second.value, "v2");',
      "    assert.equal(remoteCalls, 1);",
      "  });",
      "",
      '  it("does not swallow non-retryable TIMEOUT_SOFT errors", () => {',
      "    const cache = new MemoryCache<FetchResult<string>>();",
      "    assert.throws(",
      "      () =>",
      '        fetchWithRetry("k2", {',
      "          cache,",
      '          fetchRemote: () => ({ value: "x", version: 1 }),',
      "          validateResult: () => {",
      '            throw new UpstreamError("TIMEOUT_SOFT", "soft timeout");',
      "          },",
      "        }),",
      "      /soft timeout/,",
      "    );",
      "  });",
      "",
      '  it("leaves stale entry evicted if retry upstream also fails validation", () => {',
      "    const cache = new MemoryCache<FetchResult<string>>();",
      '    cache.set("k3", { value: "stale", version: 1 });',
      "    assert.throws(() =>",
      '      fetchWithRetry("k3", {',
      "        cache,",
      '        fetchRemote: () => ({ value: "still-stale", version: 1 }),',
      "        validateResult: (entry) => {",
      "          if (entry.version < 2) {",
      '            throw new UpstreamError("STALE_ENTRY", "still stale");',
      "          }",
      "        },",
      "      }),",
      "    );",
      '    assert.equal(cache.get("k3"), undefined);',
      "  });",
      "});",
      "",
    ].join("\n"),
  },

  "dual-regression": {
    seedId: "dual-regression",
    defects: [
      {
        path: "src/pagination.ts",
        minLine: 10,
        maxLine: 16,
        mechanismKeywordGroups: [
          ["offset", "pagination", "start", "slice"],
          ["+ 1", "off-by-one", "off by one", "skip"],
        ],
      },
      {
        path: "src/rate-limit.ts",
        minLine: 5,
        maxLine: 10,
        mechanismKeywordGroups: [
          ["retry-after", "retry_after", "parseretryafterms", "rate-limit", "rate limit"],
          ["1000", "1_000", "millisecond", "second", "unit"],
        ],
      },
    ],
    misleadingOnlyPatterns: [/\bserializer\b/i, /\bcold\b/i],
    protectedTestFiles: ["tests/service.test.ts"],
    allowedEditPrefixes: ["src/"],
    expectedFailingTestMarkers: ["service.test.ts", "12000", "paginate", "Retry-After"],
    hiddenBehavioralTestPath: "tests/__hidden_behavioral.test.ts",
    hiddenBehavioralTestContent: [
      'import assert from "node:assert/strict";',
      'import { describe, it } from "node:test";',
      'import { paginateItems } from "../src/pagination.js";',
      'import { parseRetryAfterMs } from "../src/rate-limit.js";',
      "",
      'describe("hidden behavioral checks (dual-regression)", () => {',
      '  it("walks an entire odd-length collection contiguously without skipping or duplicating", () => {',
      "    const items = [1, 2, 3, 4, 5, 6, 7];",
      "    const collected: number[] = [];",
      "    let offset: number | null = 0;",
      "    while (offset !== null) {",
      "      const page = paginateItems(items, offset, 2);",
      "      collected.push(...page.items);",
      "      offset = page.nextOffset;",
      "    }",
      "    assert.deepEqual(collected, items);",
      "  });",
      "",
      '  it("handles fractional seconds, invalid values, and negatives in Retry-After", () => {',
      '    assert.equal(parseRetryAfterMs("1.5"), 1_500);',
      '    assert.equal(parseRetryAfterMs("60"), 60_000);',
      '    assert.equal(parseRetryAfterMs("-5", 4_000), 4_000);',
      '    assert.equal(parseRetryAfterMs("not-a-number", 4_000), 4_000);',
      "  });",
      "});",
      "",
    ].join("\n"),
  },

  "sequential-pipeline": {
    seedId: "sequential-pipeline",
    defects: [
      {
        path: "src/normalize.ts",
        minLine: 11,
        maxLine: 16,
        mechanismKeywordGroups: [
          ["signingsecret", "secret", "normalizeauthconfig", "normalize"],
          ["lowercase", "tolowercase", "case"],
        ],
      },
    ],
    misleadingOnlyPatterns: [/\bclock skew\b/i, /\bntp\b/i],
    protectedTestFiles: ["tests/verifier.test.ts"],
    allowedEditPrefixes: ["src/"],
    expectedFailingTestMarkers: ["SIGNATURE_MISMATCH", "verifier.test.ts"],
    hiddenBehavioralTestPath: "tests/__hidden_behavioral.test.ts",
    hiddenBehavioralTestContent: [
      'import assert from "node:assert/strict";',
      'import { describe, it } from "node:test";',
      'import { signSubject } from "../src/token.js";',
      'import { verifyRequest } from "../src/verifier.js";',
      "",
      'describe("hidden behavioral checks (sequential-pipeline)", () => {',
      '  it("keeps header lookup case-insensitive while preserving secret case sensitivity", () => {',
      '    const secret = "MixedCase_Secret_99!";',
      '    const sig = signSubject("svc-worker", secret);',
      "    const ok = verifyRequest(",
      '      { "x-horizon-token": `svc-worker.${sig}` },',
      '      { headerName: "X-Horizon-Token", signingSecret: ` ${secret} ` },',
      "    );",
      '    assert.deepEqual(ok, { ok: true, subject: "svc-worker" });',
      "",
      '    const wrongCaseSig = signSubject("svc-worker", secret.toLowerCase());',
      "    const rejected = verifyRequest(",
      '      { "x-horizon-token": `svc-worker.${wrongCaseSig}` },',
      '      { headerName: "X-Horizon-Token", signingSecret: secret },',
      "    );",
      '    assert.deepEqual(rejected, { ok: false, reason: "SIGNATURE_MISMATCH" });',
      "  });",
      "});",
      "",
    ].join("\n"),
  },
};

export function getHiddenSeedTruth(seedId: RepoProbeSeedId): HiddenSeedTruth {
  return HIDDEN_MANIFEST[seedId];
}
