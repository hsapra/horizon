import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { boundOutput, safeWorkspacePath } from "./environment.js";

describe("safeWorkspacePath edge cases", () => {
  let base: string;
  let root: string;
  let outside: string;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "hz-edge-")));
    root = join(base, "ws");
    outside = join(base, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  it("rejects parent-directory escapes", () => {
    expect(() => safeWorkspacePath(root, "../outside")).toThrow(/escapes the sandbox workspace/);
    expect(() => safeWorkspacePath(root, "a/../../outside")).toThrow(
      /escapes the sandbox workspace/,
    );
  });

  it("treats absolute-looking paths as workspace-relative", () => {
    const resolved = safeWorkspacePath(root, "/etc/passwd");
    expect(resolved.startsWith(realpathSync(root))).toBe(true);
    expect(resolved).not.toBe("/etc/passwd");
  });

  it("returns the workspace root for empty or whitespace paths", () => {
    const realRoot = realpathSync(root);
    expect(safeWorkspacePath(root, "")).toBe(realRoot);
    expect(safeWorkspacePath(root, "   ")).toBe(realRoot);
  });

  it("rejects symlinks that point outside the workspace", () => {
    symlinkSync(outside, join(root, "link"));
    expect(() => safeWorkspacePath(root, "link/file.txt")).toThrow(
      /resolves outside the sandbox workspace/,
    );
  });
});

describe("boundOutput edge cases", () => {
  it("leaves short output untouched", () => {
    expect(boundOutput("short")).toBe("short");
    expect(boundOutput("")).toBe("");
  });

  it("truncates output beyond the limit", () => {
    const long = "x".repeat(1000);
    expect(boundOutput(long, 10).length).toBeLessThan(long.length);
  });
});
