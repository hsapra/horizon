#!/usr/bin/env node
/**
 * Static export reachability audit across packages/* and apps/*.
 * Flags non-entrypoint exported symbols with zero non-test internal consumers.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

const ROOT = resolve(".");
const SCAN_ROOTS = ["packages", "apps"];
const ENTRY_BASENAMES = new Set(["index.ts", "cli.ts", "main.ts", "main.tsx", "preload.ts"]);

function collectSourceFiles(dir, out = []) {
  if (!existsSync(dir)) {
    return out;
  }
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name === "build" || name.startsWith(".")) {
      continue;
    }
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (
      (name.endsWith(".ts") || name.endsWith(".tsx")) &&
      !name.endsWith(".d.ts") &&
      full.includes("/src/")
    ) {
      out.push(full);
    }
  }
  return out;
}

function isTestFile(file) {
  return /\.(test|spec|edge\.test)\.(ts|tsx)$/.test(file);
}

function getExportedSymbols(sf) {
  const exports = [];
  for (const stmt of sf.statements) {
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    const isExport = mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExport) {
      continue;
    }
    const line = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      exports.push({ name: stmt.name.text, line });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          exports.push({ name: decl.name.text, line });
        }
      }
    }
  }
  return exports;
}

function collectImportedIdentifiers(sf, importedNames, starImports) {
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.name) {
        importedNames.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            importedNames.add((el.propertyName ?? el.name).text);
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          starImports.add(stmt.moduleSpecifier.text);
        }
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          importedNames.add((el.propertyName ?? el.name).text);
        }
      } else if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        starImports.add(stmt.moduleSpecifier.text);
      }
    }
  }
}

const allFiles = SCAN_ROOTS.flatMap((r) => collectSourceFiles(join(ROOT, r)));
const prodFiles = allFiles.filter((f) => !isTestFile(f));
const testFiles = allFiles.filter((f) => isTestFile(f));

const prodImported = new Set();
const testImported = new Set();
const starModules = new Set();

const parsedProd = prodFiles.map((file) => {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  collectImportedIdentifiers(sf, prodImported, starModules);
  return { file, sf };
});

for (const file of testFiles) {
  const src = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(
    file,
    src,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  collectImportedIdentifiers(sf, testImported, new Set());
}

// Re-export barrel detection: files re-exported via `export * from "./..."`
const barrelReExportedFiles = new Set();
for (const { file, sf } of parsedProd) {
  for (const stmt of sf.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.exportClause &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const spec = stmt.moduleSpecifier.text;
      if (spec.startsWith(".")) {
        const resolved = resolve(dirname(file), spec.replace(/\.js$/, ".ts"));
        barrelReExportedFiles.add(resolved);
      }
    }
  }
}

const unusedEverywhere = [];
const testOnly = [];

for (const { file, sf } of parsedProd) {
  const rel = relative(ROOT, file);
  const base = rel.split("/").pop() ?? "";
  // Workspace public package exports (packages/*/src/* re-exported via index.ts) are library API surface
  const isLibraryApi = rel.startsWith("packages/") && barrelReExportedFiles.has(file);
  if (ENTRY_BASENAMES.has(base) || isLibraryApi) {
    continue;
  }
  const exports = getExportedSymbols(sf);
  for (const sym of exports) {
    if (prodImported.has(sym.name)) {
      continue;
    }
    if (testImported.has(sym.name)) {
      testOnly.push(`${rel}:${sym.line} ${sym.name}`);
    } else {
      unusedEverywhere.push(`${rel}:${sym.line} ${sym.name}`);
    }
  }
}

process.stdout.write(
  `Reachability audit scanned ${prodFiles.length} production files (${testFiles.length} test files).\n`,
);
process.stdout.write(`  Unused exports (0 prod & 0 test imports): ${unusedEverywhere.length}\n`);
for (const item of unusedEverywhere.slice(0, 60)) {
  process.stdout.write(`    - ${item}\n`);
}
if (unusedEverywhere.length > 60) {
  process.stdout.write(`    ... (${unusedEverywhere.length - 60} more)\n`);
}
process.stdout.write(`  Test-only exports (0 prod imports): ${testOnly.length}\n`);
for (const item of testOnly.slice(0, 40)) {
  process.stdout.write(`    - ${item}\n`);
}
process.exit(0);
