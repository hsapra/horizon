import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  boundOutput,
  buildScrubbedEnv,
  createScopedWorkspaceDriver,
  executeFsOperation,
  probeSandboxCapabilities,
  safeWorkspacePath,
} from "./environment.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "horizon-sb-env-"));
  tempDirs.push(dir);
  return dir;
}

describe("@horizon/sandbox workspace environment", () => {
  it("enforces strict path containment and blocks traversal escapes", () => {
    const ws = makeWorkspace();
    expect(safeWorkspacePath(ws, "repos/app/index.js")).toContain("repos/app/index.js");
    expect(() => safeWorkspacePath(ws, "../../etc/passwd")).toThrow(/escapes/);
    expect(() => safeWorkspacePath(ws, "repos/../../outside.txt")).toThrow(/escapes/);
  });

  it("scrubs host secrets via positive allowlist and bounds long outputs with head + tail", async () => {
    const ws = makeWorkspace();
    const prevSecret = process.env.ANTHROPIC_API_KEY;
    const prevGh = process.env.GITHUB_TOKEN;
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-must-not-leak";
    process.env.GITHUB_TOKEN = "ghp_test_must_not_leak";
    try {
      const env = buildScrubbedEnv(ws);
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      expect(env.HOME).toContain(".sandbox-env/home");
      expect(env.GIT_TERMINAL_PROMPT).toBe("0");
      expect(env.GCM_INTERACTIVE).toBe("never");
      expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(env.GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes");

      const driver = createScopedWorkspaceDriver(ws);
      const handle = await driver.start({
        sandboxId: "env-test",
        workspaceDir: ws,
        sdkDir: ws,
        accessToken: "",
        refreshToken: "",
      });
      const res = await driver.exec(handle, [
        "node",
        "-e",
        "console.log(JSON.stringify({ ant: process.env.ANTHROPIC_API_KEY ?? null, gh: process.env.GITHUB_TOKEN ?? null }))",
      ]);
      expect(res.exitCode).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({ ant: null, gh: null });

      const caps = await probeSandboxCapabilities(driver, handle, "scoped-host");
      expect(caps.isolation).toBe("scoped-host");
      expect(caps.node).toMatch(/^v\d+/);
    } finally {
      if (prevSecret === undefined) {
        Reflect.deleteProperty(process.env, "ANTHROPIC_API_KEY");
      } else {
        process.env.ANTHROPIC_API_KEY = prevSecret;
      }
      if (prevGh === undefined) {
        Reflect.deleteProperty(process.env, "GITHUB_TOKEN");
      } else {
        process.env.GITHUB_TOKEN = prevGh;
      }
    }

    const longText = `HEAD_MARKER_${"x".repeat(12_000)}_TAIL_MARKER`;
    const bounded = boundOutput(longText, 500);
    expect(bounded).toContain("HEAD_MARKER_");
    expect(bounded).toContain("_TAIL_MARKER");
    expect(bounded).toContain("[truncated");
  });

  it("supports list, paginated read, exact patch, search, and delete inside workspace", () => {
    const ws = makeWorkspace();
    const w = executeFsOperation(ws, {
      op: "write",
      path: "repos/demo/app.js",
      content: ["line1", "const port = 3000;", "const host = 'localhost';", "line4"].join("\n"),
    });
    expect(w.ok).toBe(true);

    const read = executeFsOperation(ws, {
      op: "read",
      path: "repos/demo/app.js",
      startLine: 2,
      endLine: 3,
    });
    expect(read.totalLines).toBe(4);
    expect(read.content).toBe("const port = 3000;\nconst host = 'localhost';");

    const patched = executeFsOperation(ws, {
      op: "patch",
      path: "repos/demo/app.js",
      find: "const port = 3000;",
      replace: "const port = 4310;",
    });
    expect(patched.ok).toBe(true);

    const hits = executeFsOperation(ws, { op: "search", query: "4310" }) as {
      count: number;
      matches: { path: string; line: number }[];
    };
    expect(hits.count).toBe(1);
    expect(hits.matches[0]?.path).toBe("repos/demo/app.js");
    expect(hits.matches[0]?.line).toBe(2);

    const listed = executeFsOperation(ws, { op: "list" }) as {
      entries: { path: string; type: string }[];
    };
    expect(listed.entries.some((e) => e.path === "repos/demo/app.js")).toBe(true);

    const del = executeFsOperation(ws, { op: "delete", path: "repos/demo/app.js" });
    expect(del.deleted).toBe(true);
  });
});
