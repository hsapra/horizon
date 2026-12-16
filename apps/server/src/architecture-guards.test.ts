import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function collectProductionSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectProductionSourceFiles(full, out);
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.tsx") &&
      !entry.name.endsWith(".d.ts")
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("Horizon Engineering Contract — Static Anti-Hardcoding Guards", () => {
  const sourceFiles = [
    ...collectProductionSourceFiles(join(REPO_ROOT, "apps")),
    ...collectProductionSourceFiles(join(REPO_ROOT, "packages")),
  ];

  it("forbids STOP_WORDS / stop-word lists in production code", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = readFileSync(file, "utf8");
      if (/\b(?:STOP_WORDS|STOPWORDS|stopWords)\b/.test(content)) {
        violations.push(relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids @ts-ignore suppressions in production code", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = readFileSync(file, "utf8");
      if (/@ts-ignore\b/.test(content)) {
        violations.push(relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids English negation/intent-parser regex shortcuts in production code", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = readFileSync(file, "utf8");
      if (/\/[^\n]*\bnever\|don't\|do not\b[^\n]*\//.test(content)) {
        violations.push(relative(REPO_ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });
});
