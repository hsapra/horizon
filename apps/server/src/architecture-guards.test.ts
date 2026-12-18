import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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

  it("keeps production independent of test worlds and benchmark controllers", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const imports = ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles;
      for (const { fileName } of imports) {
        if (
          /(?:^|\/)(?:tests?|__tests__|bench|benchmarks?)(?:\/|$)|\.(?:test|bench)\.|^vitest(?:\/|$)/.test(
            fileName,
          )
        )
          violations.push(`${relative(REPO_ROOT, file)} -> ${fileName}`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("keeps the measured kernel pure and its enforcement surface small", () => {
    const files = [
      "core/src/goals",
      "runtime/src/goal-store",
      "runtime/src/goals",
      "runtime/src/crew",
      "runtime/src/lessons",
      "runtime/src/goal-tools",
      "runtime/src/runner",
    ];
    const sources = files.map((name) =>
      readFileSync(join(REPO_ROOT, "packages", `${name}.ts`), "utf8"),
    );
    expect(
      sources
        .join("\n")
        .split("\n")
        .filter((line) => line.trim()).length,
    ).toBeLessThanOrEqual(2600);
    const kernel = ts.createSourceFile("goals.ts", sources[0] ?? "", ts.ScriptTarget.Latest);
    function check(node: ts.Node) {
      if (
        (ts.isImportDeclaration(node) &&
          !(
            node.importClause?.isTypeOnly &&
            node.moduleSpecifier.getText(kernel) === '"./replay.js"'
          )) ||
        node.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node) &&
          ["fetch", "require", "process", "Date", "random", "globalThis"].includes(node.text))
      )
        throw new Error(`Unexpected dependency in measurement rules: ${node.getText(kernel)}`);
      ts.forEachChild(node, check);
    }
    check(kernel);
  });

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
