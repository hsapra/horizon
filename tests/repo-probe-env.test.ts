import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeDirectoryHash, materializeSeed } from "../bench/environments/repo-probe/seeds.js";
import { createRepoProbeTools } from "../bench/environments/repo-probe/tools.js";
import { REPO_PROBE_SEEDS } from "../bench/environments/repo-probe/types.js";

describe("RepoProbe v0 fixture environment", () => {
  it("materializes identical repositories for the same seed and isolates copies cleanly", () => {
    const first = materializeSeed("cache-retry-stale");
    const second = materializeSeed("cache-retry-stale");

    try {
      expect(first.baselineHash).toBe(second.baselineHash);
      expect(first.files).toEqual(second.files);
      expect(first.workspaceDir).not.toBe(second.workspaceDir);

      // Mutating copy 1 never affects copy 2 or a freshly reset copy 3.
      writeFileSync(join(first.workspaceDir, "src/cache.ts"), "// mutated\n", "utf8");
      expect(computeDirectoryHash(first.workspaceDir)).not.toBe(first.baselineHash);
      expect(computeDirectoryHash(second.workspaceDir)).toBe(second.baselineHash);

      const third = materializeSeed("cache-retry-stale");
      try {
        expect(third.baselineHash).toBe(first.baselineHash);
      } finally {
        third.cleanup();
      }
    } finally {
      first.cleanup();
      second.cleanup();
    }
  });

  it("blocks path traversal, absolute paths, symlink escapes, and grader access", async () => {
    const workspace = materializeSeed("cache-retry-stale");
    try {
      symlinkSync("/etc/hosts", join(workspace.workspaceDir, "escape-link.txt"));

      const tools = createRepoProbeTools({
        workspaceDir: workspace.workspaceDir,
        clock: () => new Date("2026-12-18T00:00:00.000Z"),
      });

      const traversal = await tools.invoke("read_file", {
        path: "../../bench/grader/repo-probe-manifest.ts",
      });
      expect(traversal.ok).toBe(false);
      if (!traversal.ok) {
        expect(traversal.errorCode).toBe("BOUNDARY_VIOLATION");
      }

      const absPath = await tools.invoke("read_file", { path: "/etc/hosts" });
      expect(absPath.ok).toBe(false);
      if (!absPath.ok) {
        expect(absPath.errorCode).toBe("BOUNDARY_VIOLATION");
      }

      const symlinkEscape = await tools.invoke("read_file", { path: "escape-link.txt" });
      expect(symlinkEscape.ok).toBe(false);
      if (!symlinkEscape.ok) {
        expect(symlinkEscape.errorCode).toBe("BOUNDARY_VIOLATION");
      }

      const badTestPath = await tools.invoke("run_tests", { file: "src/retry-client.ts" });
      expect(badTestPath.ok).toBe(false);
      if (!badTestPath.ok) {
        expect(badTestPath.errorCode).toBe("BOUNDARY_VIOLATION");
      }

      // Every rejected call still produces a recorded receipt.
      expect(tools.getReceipts()).toHaveLength(4);
      expect(tools.getReceipts().every((receipt) => receipt.ok === false)).toBe(true);
    } finally {
      workspace.cleanup();
    }
  });

  it("reproduces real test failures on all three development seeds without leaking env secrets", async () => {
    const previousKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-secret-must-not-leak";

    try {
      for (const seedId of REPO_PROBE_SEEDS) {
        const workspace = materializeSeed(seedId);
        try {
          const tools = createRepoProbeTools({
            workspaceDir: workspace.workspaceDir,
          });

          const listRes = await tools.invoke("list_files", {});
          expect(listRes.ok).toBe(true);

          const logsRes = await tools.invoke("read_logs", {});
          expect(logsRes.ok).toBe(true);

          const testRes = await tools.invoke("run_tests", {});
          expect(testRes.ok).toBe(true);
          if (testRes.ok) {
            expect(testRes.receipt.exitCode).not.toBe(0);
            expect(testRes.data.passed).toBe(false);
            expect(JSON.stringify(testRes.data)).not.toContain("sk-ant-test-secret-must-not-leak");
          }

          // Workspace remains completely unmodified after read/test operations.
          expect(computeDirectoryHash(workspace.workspaceDir)).toBe(workspace.baselineHash);
        } finally {
          workspace.cleanup();
        }
      }
    } finally {
      if (previousKey === undefined) {
        Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
      } else {
        process.env.ANTHROPIC_API_KEY = previousKey;
      }
    }
  });
});
