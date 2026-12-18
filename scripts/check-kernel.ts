import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

export const KERNEL_LINE_CEILING = 2_600;

const ENFORCEMENT_ROOT_DIRS = ["src/core", "src/kernel"] as const;

const FORBIDDEN_IMPORT_RULES: readonly {
  readonly label: string;
  readonly test: (spec: string) => boolean;
}[] = [
  { label: "node:* built-in I/O module", test: (s) => s.startsWith("node:") },
  { label: "benchmark module", test: (s) => /(?:^|\/)bench\//.test(s) },
  { label: "CLI module", test: (s) => /\/cli\//.test(s) },
  { label: "runtime module", test: (s) => /\/runtime\//.test(s) },
  { label: "adapter module", test: (s) => /\/adapters\//.test(s) },
  { label: "sqlite dependency", test: (s) => /sqlite/i.test(s) },
];

function collectTsFiles(dirPath: string, repoRoot: string): string[] {
  if (!existsSync(dirPath)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTsFiles(full, repoRoot));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(relative(repoRoot, full).replaceAll("\\", "/"));
    }
  }
  return results;
}

function countNonblankLines(content: string): number {
  return content.split("\n").filter((line) => line.trim().length > 0).length;
}

function isPureLiteralExpression(expr: ts.Expression): boolean {
  if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isParenthesizedExpression(expr)
  ) {
    return isPureLiteralExpression(expr.expression);
  }
  if (
    ts.isStringLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isNumericLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every((el) => !ts.isSpreadElement(el) && isPureLiteralExpression(el));
  }
  return false;
}

/**
 * AST check determining whether a TypeScript file contains ANY runtime executable logic
 * (functions, classes, control flow, calls, expressions, or non-literal initializers).
 * Pure compile-time type files + readonly literal `as const` tuples return false.
 */
function hasRuntimeExecutableLogic(sourceFile: ts.SourceFile): boolean {
  let found = false;

  function visit(node: ts.Node): void {
    if (found) return;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node) ||
      ts.isIfStatement(node) ||
      ts.isSwitchStatement(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isTryStatement(node) ||
      ts.isThrowStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isCallExpression(node) ||
      ts.isNewExpression(node) ||
      ts.isTaggedTemplateExpression(node) ||
      ts.isAwaitExpression(node)
    ) {
      found = true;
      return;
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (!isPureLiteralExpression(node.initializer)) {
        found = true;
        return;
      }
      return;
    }

    if (
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isImportDeclaration(node) ||
      ts.isExportDeclaration(node)
    ) {
      return;
    }

    ts.forEachChild(node, visit);
  }

  ts.forEachChild(sourceFile, visit);
  return found;
}

function isPropertyAccess(expr: ts.Expression, objectName: string, propName: string): boolean {
  return (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === objectName &&
    expr.name.text === propName
  );
}

export type SourceAnalysis = {
  readonly path: string;
  readonly lines: number;
  readonly hasRuntimeLogic: boolean;
  readonly violations: readonly string[];
};

export function analyzeKernelSource(relPath: string, content: string): SourceAnalysis {
  const sourceFile = ts.createSourceFile(
    relPath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const violations: string[] = [];

  function checkModuleSpecifier(spec: string): void {
    for (const rule of FORBIDDEN_IMPORT_RULES) {
      if (rule.test(spec)) {
        violations.push(`${relPath}: forbidden import "${spec}" (${rule.label}).`);
      }
    }
    if (relPath.startsWith("src/core/") && /(?:^|\/)kernel(?:\/|$)/.test(spec)) {
      violations.push(
        `${relPath}: dependency direction violation ("${spec}" — src/core may not import src/kernel).`,
      );
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkModuleSpecifier(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkModuleSpecifier(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (expr.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteral(arg)) {
          checkModuleSpecifier(arg.text);
        } else {
          violations.push(`${relPath}: dynamic import() is forbidden in pure kernel/core.`);
        }
      } else if (isPropertyAccess(expr, "Date", "now")) {
        violations.push(`${relPath}: forbidden wall-clock Date.now().`);
      } else if (isPropertyAccess(expr, "Math", "random")) {
        violations.push(`${relPath}: forbidden unseeded Math.random().`);
      } else if (isPropertyAccess(expr, "performance", "now")) {
        violations.push(`${relPath}: forbidden wall-clock performance.now().`);
      } else if (
        isPropertyAccess(expr, "crypto", "randomUUID") ||
        isPropertyAccess(expr, "crypto", "getRandomValues")
      ) {
        violations.push(`${relPath}: forbidden unseeded crypto randomness.`);
      } else if (ts.isIdentifier(expr) && expr.text === "fetch") {
        violations.push(`${relPath}: forbidden network fetch().`);
      } else if (
        ts.isIdentifier(expr) &&
        (expr.text === "setTimeout" || expr.text === "setInterval")
      ) {
        violations.push(`${relPath}: forbidden timer ${expr.text}().`);
      }
    } else if (ts.isNewExpression(node)) {
      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Date" &&
        (!node.arguments || node.arguments.length === 0)
      ) {
        violations.push(`${relPath}: forbidden zero-arg wall-clock new Date().`);
      }
    } else if (ts.isPropertyAccessExpression(node)) {
      if (isPropertyAccess(node, "process", "env")) {
        violations.push(`${relPath}: forbidden ambient process.env.`);
      }
    } else if (
      ts.isIdentifier(node) &&
      node.text === "globalThis" &&
      !ts.isTypeReferenceNode(node.parent)
    ) {
      violations.push(`${relPath}: forbidden ambient globalThis.`);
    }

    ts.forEachChild(node, visit);
  }

  ts.forEachChild(sourceFile, visit);

  return {
    path: relPath,
    lines: countNonblankLines(content),
    hasRuntimeLogic: hasRuntimeExecutableLogic(sourceFile),
    violations,
  };
}

export type KernelCheckReport = {
  readonly ok: boolean;
  readonly totalNonblankLines: number;
  readonly ceiling: number;
  readonly countedFiles: readonly { readonly path: string; readonly lines: number }[];
  readonly pureTypeFiles: readonly { readonly path: string; readonly lines: number }[];
  readonly violations: readonly string[];
};

export function runKernelCheck(repoRoot: string): KernelCheckReport {
  const violations: string[] = [];
  const countedFiles: { readonly path: string; readonly lines: number }[] = [];
  const pureTypeFiles: { readonly path: string; readonly lines: number }[] = [];
  let totalNonblankLines = 0;

  for (const dir of ENFORCEMENT_ROOT_DIRS) {
    const files = collectTsFiles(join(repoRoot, dir), repoRoot);
    for (const rel of files) {
      const content = readFileSync(join(repoRoot, rel), "utf8");
      const analysis = analyzeKernelSource(rel, content);
      violations.push(...analysis.violations);
      if (analysis.hasRuntimeLogic) {
        countedFiles.push({ path: analysis.path, lines: analysis.lines });
        totalNonblankLines += analysis.lines;
      } else {
        pureTypeFiles.push({ path: analysis.path, lines: analysis.lines });
      }
    }
  }

  if (totalNonblankLines > KERNEL_LINE_CEILING) {
    violations.push(
      `Kernel enforcement line count (${totalNonblankLines}) exceeds hard ceiling (${KERNEL_LINE_CEILING}). Requires maintainer-approved ADR.`,
    );
  }

  return {
    ok: violations.length === 0,
    totalNonblankLines,
    ceiling: KERNEL_LINE_CEILING,
    countedFiles,
    pureTypeFiles,
    violations,
  };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const report = runKernelCheck(repoRoot);
  process.stdout.write(
    `[kernel-check] enforcement lines (AST-counted runtime files): ${report.totalNonblankLines} / ${report.ceiling}\n`,
  );
  for (const file of report.countedFiles) {
    process.stdout.write(`  - ${file.path}: ${file.lines}\n`);
  }
  if (report.pureTypeFiles.length > 0) {
    process.stdout.write(
      "[kernel-check] excluded pure-type files (AST-verified zero runtime logic):\n",
    );
    for (const file of report.pureTypeFiles) {
      process.stdout.write(`  - ${file.path}: ${file.lines} (pure types)\n`);
    }
  }
  if (!report.ok) {
    for (const violation of report.violations) {
      process.stderr.write(`[kernel-check] FAIL: ${violation}\n`);
    }
    process.exitCode = 1;
  }
}
