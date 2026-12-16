import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverOrLaunchPreviewEnv,
  extractPreviewUrl,
  getDevServicesStatus,
  inspectDevEnvironment,
  readDevServiceLogs,
  startDevServices,
  stopDevServices,
} from "./dev-env.js";
import {
  createScopedWorkspaceDriver,
  detectBrowserRuntimes,
  resolveStorageStatePath,
  runSandboxBrowser,
} from "./environment.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await stopDevServices(dir).catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "horizon-devenv-"));
  tempDirs.push(dir);
  return dir;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

describe("@horizon/sandbox dev environment & PR preview engine", () => {
  it("inspects frontend/backend stack, infra hints, preview scripts, .horizon/dev-env.json, and browser runtimes", async () => {
    const ws = makeWorkspace();
    const repo = join(ws, "repos", "fullstack");
    mkdirSync(join(repo, "frontend", "node_modules"), { recursive: true });
    mkdirSync(join(repo, "backend", ".venv"), { recursive: true });
    mkdirSync(join(repo, "scripts"), { recursive: true });
    mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
    mkdirSync(join(repo, ".horizon"), { recursive: true });

    writeFileSync(join(repo, "frontend", "package.json"), '{"name":"web"}', "utf8");
    writeFileSync(join(repo, "frontend", "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    writeFileSync(
      join(repo, "backend", "pyproject.toml"),
      '[project]\nname = "api"\ndependencies = ["temporalio"]\n',
      "utf8",
    );
    writeFileSync(join(repo, "backend", "uv.lock"), "version = 1\n", "utf8");
    writeFileSync(
      join(repo, "docker-compose.yml"),
      "services:\n  temporal:\n    image: temporalio/auto-setup\n",
      "utf8",
    );
    writeFileSync(join(repo, "Makefile"), "dev:\n\techo dev\n", "utf8");
    writeFileSync(
      join(repo, "scripts", "pr_preview.sh"),
      "#!/bin/sh\necho https://pr-1.preview.example.com\n",
      "utf8",
    );
    writeFileSync(
      join(repo, ".github", "workflows", "pr-preview.yml"),
      "name: PR Preview\n",
      "utf8",
    );
    writeFileSync(
      join(repo, ".horizon", "dev-env.json"),
      JSON.stringify({
        setupCommand: "pnpm install && uv sync",
        seedCommand: "uv run python seed.py",
        previewCommand: "sh scripts/pr_preview.sh {pr}",
        services: [{ id: "api", name: "API", command: "uv run uvicorn app:app", port: 8000 }],
      }),
      "utf8",
    );

    const inspected = await inspectDevEnvironment(ws, undefined, {
      testCommand: "pnpm test",
    });

    expect(inspected.repoDir).toBe("repos/fullstack");
    expect(inspected.frontend).toEqual({
      packageManager: "pnpm",
      dir: "repos/fullstack/frontend",
      nodeModulesInstalled: true,
    });
    expect(inspected.backend).toEqual({
      runtime: "uv",
      dir: "repos/fullstack/backend",
      venvInstalled: true,
    });
    expect(inspected.infra.composeFiles).toContain("repos/fullstack/docker-compose.yml");
    expect(inspected.infra.hasMakefile).toBe(true);
    expect(inspected.infra.workerHints).toContain("temporal");
    expect(inspected.infra.previewScripts).toEqual(
      expect.arrayContaining([
        "repos/fullstack/scripts/pr_preview.sh",
        "repos/fullstack/.github/workflows/pr-preview.yml",
      ]),
    );
    expect(inspected.repoConfig?.setupCommand).toBe("pnpm install && uv sync");
    expect(inspected.mergedConfig.setupCommand).toBe("pnpm install && uv sync");
    expect(inspected.mergedConfig.seedCommand).toBe("uv run python seed.py");
    expect(inspected.mergedConfig.testCommand).toBe("pnpm test");
    expect(inspected.mergedConfig.services).toHaveLength(1);
    expect(typeof inspected.browser.ready).toBe("boolean");
  });

  it("manages full persistent background service lifecycle (start -> health ready -> status -> logs -> stop)", async () => {
    const ws = makeWorkspace();
    const port = await getFreePort();
    const serverScript = join(ws, "mini-server.mjs");
    writeFileSync(
      serverScript,
      [
        'import { createServer } from "node:http";',
        `const port = ${port};`,
        "const srv = createServer((req, res) => {",
        '  if (req.url === "/health") {',
        '    res.writeHead(200, { "content-type": "application/json" });',
        "    res.end(JSON.stringify({ ok: true }));",
        "    return;",
        "  }",
        '  res.writeHead(200); res.end("hello");',
        "});",
        'srv.listen(port, "127.0.0.1", () => {',
        '  console.log("MINI_SERVER_READY port=" + port);',
        "});",
      ].join("\n"),
      "utf8",
    );

    const started = await startDevServices(ws, [
      {
        id: "mini-api",
        name: "Mini API",
        command: `node ${JSON.stringify(serverScript)}`,
        port,
        healthUrl: `http://127.0.0.1:${port}/health`,
        readinessTimeoutSec: 10,
      },
    ]);

    expect(started.ok).toBe(true);
    expect(started.services).toHaveLength(1);
    const svc = started.services[0];
    expect(svc?.running).toBe(true);
    expect(svc?.ready).toBe(true);
    expect(svc?.pid).toBeGreaterThan(0);

    const status = await getDevServicesStatus(ws);
    expect(status).toHaveLength(1);
    expect(status[0]?.running).toBe(true);
    expect(status[0]?.ready).toBe(true);

    const logs = readDevServiceLogs(ws, "mini-api", 20);
    expect(logs.exists).toBe(true);
    expect(logs.output).toContain(`MINI_SERVER_READY port=${port}`);

    const stopped = await stopDevServices(ws, ["mini-api"]);
    expect(stopped.ok).toBe(true);
    expect(stopped.stopped).toEqual(["mini-api"]);
    expect(stopped.remaining).toBe(0);

    // Verify process is actually terminated
    const pid = svc?.pid ?? 0;
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
    expect(await getDevServicesStatus(ws)).toHaveLength(0);
  });

  it("discovers PR preview URLs via previewCommand and via GitHub Deployments / PR comments", async () => {
    const ws = makeWorkspace();
    const driver = createScopedWorkspaceDriver(ws);
    const handle = await driver.start({
      sandboxId: "preview-test",
      workspaceDir: ws,
      sdkDir: ws,
      accessToken: "",
      refreshToken: "",
    });

    // 1. Custom previewCommand with {pr} and {branch} substitution + env vars
    const mockFetchCommand: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://pr-42.preview.example.test/app") {
        return new Response("<html>ok</html>", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const viaCmd = await discoverOrLaunchPreviewEnv({
      driver,
      handle,
      workspaceRoot: ws,
      request: {
        prNumber: 42,
        branch: "feat/fix-login",
        previewCommand:
          'echo "Launched for pr=$HORIZON_PR_NUMBER branch=$HORIZON_BRANCH url=https://pr-{pr}.preview.example.test/app"',
        previewUrlPattern: "https://pr-[0-9]+\\.preview\\.example\\.test/app",
      },
      fetchImpl: mockFetchCommand,
    });

    expect(viaCmd.ok).toBe(true);
    expect(viaCmd.source).toBe("preview-command");
    expect(viaCmd.previewUrl).toBe("https://pr-42.preview.example.test/app");
    expect(viaCmd.healthy).toBe(true);
    expect(viaCmd.statusCode).toBe(200);

    // 2. Host-side GitHub PR comment discovery
    const mockFetchComment: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/pulls/99")) {
        return Response.json({ head: { sha: "abc123" } });
      }
      if (url.includes("/deployments?")) {
        return Response.json([]);
      }
      if (url.includes("/issues/99/comments")) {
        return Response.json([
          {
            user: { login: "preview-bot" },
            body: "Full-stack preview ready: https://pr-99-staging.example.org/dashboard (build passed)",
          },
        ]);
      }
      if (url === "https://pr-99-staging.example.org/dashboard") {
        return new Response("ok", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const viaComment = await discoverOrLaunchPreviewEnv({
      driver,
      handle,
      workspaceRoot: ws,
      request: { repo: "acme/web", prNumber: 99 },
      githubToken: "ghp_test_token",
      fetchImpl: mockFetchComment,
    });

    expect(viaComment.ok).toBe(true);
    expect(viaComment.source).toBe("github-pr-comment");
    expect(viaComment.previewUrl).toBe("https://pr-99-staging.example.org/dashboard");
    expect(viaComment.healthy).toBe(true);

    // 3. Host-side GitHub Deployment discovery
    const mockFetchDeploy: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/pulls/105")) {
        return Response.json({ head: { sha: "def456" } });
      }
      if (url.includes("/deployments?sha=def456")) {
        return Response.json([{ id: 700, environment: "pr-105" }]);
      }
      if (url.includes("/deployments/700/statuses")) {
        return Response.json([
          { state: "success", environment_url: "https://pr-105.preview.app.dev" },
        ]);
      }
      if (url === "https://pr-105.preview.app.dev") {
        return new Response("healthy", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const viaDeploy = await discoverOrLaunchPreviewEnv({
      driver,
      handle,
      workspaceRoot: ws,
      request: { repo: "acme/web", prNumber: 105 },
      githubToken: "ghp_test_token",
      fetchImpl: mockFetchDeploy,
    });

    expect(viaDeploy.ok).toBe(true);
    expect(viaDeploy.source).toBe("github-deployment");
    expect(viaDeploy.previewUrl).toBe("https://pr-105.preview.app.dev");
    expect(viaDeploy.healthy).toBe(true);

    expect(
      extractPreviewUrl("See https://github.com/acme/web/pull/1 and https://pr-12.fly.dev/login"),
    ).toBe("https://pr-12.fly.dev/login");
  });

  it("validates storageStateName against traversal and resolves multi-runtime browser availability", async () => {
    const ws = makeWorkspace();
    const valid = resolveStorageStatePath(ws, "operator-admin");
    expect(valid.relPath).toBe(join(".sandbox-env", "browser-state", "operator-admin.json"));
    expect(valid.hostPath.startsWith(ws) || valid.hostPath.includes("horizon-devenv-")).toBe(true);

    expect(() => resolveStorageStatePath(ws, "../escape")).toThrow(/Invalid storageStateName/);
    expect(() => resolveStorageStatePath(ws, "foo/bar")).toThrow(/Invalid storageStateName/);
    expect(() => resolveStorageStatePath(ws, ".hidden")).toThrow(/Invalid storageStateName/);
    expect(() => resolveStorageStatePath(ws, "")).toThrow(/Invalid storageStateName/);

    // Verify sandbox-local Node playwright-core discovery
    const fakePkgDir = join(ws, ".sandbox-env", "pw-node", "node_modules", "playwright-core");
    mkdirSync(fakePkgDir, { recursive: true });
    writeFileSync(
      join(fakePkgDir, "package.json"),
      '{"name":"playwright-core","version":"1.0.0"}',
      "utf8",
    );
    const detected = detectBrowserRuntimes(ws);
    expect(detected.ready).toBe(true);
    expect(detected.nodePlaywright.available).toBe(true);
    expect(detected.nodePlaywright.packageName).toBe("playwright-core");
    expect(detected.nodePlaywright.modulePath).toContain("playwright-core");

    // Verify clear diagnostic when running in an isolated container driver where neither runtime exists
    const missingDriver = createScopedWorkspaceDriver(ws);
    const fakeHandle = { id: "no-pw", kind: "scoped-host" as const, containerName: ws };
    const noPwDriver = {
      ...missingDriver,
      async exec() {
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Node playwright module not found",
          timedOut: false,
        };
      },
    };
    const res = await runSandboxBrowser(
      noPwDriver,
      fakeHandle,
      ws,
      { url: "http://127.0.0.1:3000", storageStateName: "operator-admin" },
      true,
    );
    expect(res.ok).toBe(false);
    expect(res.error).toContain('sandbox.devEnv({ op: "bootstrap", installBrowser: true })');
  });
});
