import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { type HorizonProxyServer, createHorizonProxyServer } from "@horizon/proxy";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildContainerRunArgs,
  containerLaunchEnv,
  createContainerDriver,
  detectLocalSandboxDriver,
} from "./drivers.js";
import { writePythonSdk } from "./sdk.js";

const execFileAsync = promisify(execFile);
const cleanupFns: (() => Promise<void> | void)[] = [];

// AF_UNIX socket paths are limited (~104 bytes on macOS, ~108 on Linux). A long
// os.tmpdir() (e.g. sandboxed TMPDIR) would overflow it, so use a short base dir.
function shortSocketPath(prefix: string): string {
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  return join(base, `${prefix}-${randomUUID().slice(0, 8)}.sock`);
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn) {
      await fn();
    }
  }
});

describe("@horizon/sandbox isolation invariants & Python Code-Mode integration", () => {
  it("removes the sandbox on timeout even when the container CLI exits successfully on SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-timeout-"));
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
    const binary = join(dir, "runtime.cjs");
    writeFileSync(
      binary,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "rm") require("node:fs").writeFileSync(__filename + ".removed", args.join(" "));
if (args[0] === "exec" && args.at(-1) === "slow") {
  process.on("SIGTERM", () => process.exit(0));
  setTimeout(() => process.exit(1), 3000);
}
`,
      { mode: 0o700 },
    );
    const driver = createContainerDriver("oci", binary);
    const handle = { id: "trial", containerName: "trial", kind: driver.kind };
    expect(await driver.exec(handle, ["fast"])).toMatchObject({ exitCode: 0, timedOut: false });
    expect(await driver.exec(handle, ["slow"], 200)).toMatchObject({
      exitCode: 124,
      timedOut: true,
    });
    expect(readFileSync(`${binary}.removed`, "utf8")).toBe("rm -f trial");
  });

  const localImage = process.env.HORIZON_TEST_OCI_IMAGE?.trim() ?? "";
  it.runIf(localImage)(
    "stops a real Docker job before its delayed write on timeout",
    async () => {
      const docker = async (...args: string[]) =>
        (await execFileAsync("docker", args)).stdout.trim();
      const image = await docker("image", "inspect", "--format", "{{.Id}}", "--", localImage);
      expect(image).toMatch(/^sha256:[a-f0-9]{64}$/);

      const dir = mkdtempSync(join(tmpdir(), "horizon-oci-"));
      cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
      const options = {
        image,
        sandboxId: randomUUID(),
        workspaceDir: mkdtempSync(join(dir, "work-")),
        sdkDir: mkdtempSync(join(dir, "sdk-")),
        proxySocketPath: join(dir, "proxy.sock"),
        accessToken: "",
        refreshToken: "",
        limits: { cpus: 1, memoryMb: 128, pidsLimit: 32 },
      };
      writeFileSync(options.proxySocketPath, "");
      const args = buildContainerRunArgs("oci", options);
      expect(args).toContain("--network=none");
      const { stdout } = await execFileAsync("docker", ["run", "--pull=never", ...args.slice(1)], {
        env: containerLaunchEnv(options),
      });
      const driver = createContainerDriver("oci", "docker");
      const handle = { id: options.sandboxId, containerName: stdout.trim(), kind: driver.kind };
      cleanupFns.push(() => driver.stop(handle));
      expect(
        await docker("inspect", "--format", "{{.HostConfig.NetworkMode}}", handle.containerName),
      ).toBe("none");

      const command = ["sh", "-c", "touch started && sleep 2 && touch finished"];
      const result = await driver.exec(handle, command, 500);
      expect(existsSync(join(options.workspaceDir, "started"))).toBe(true);
      expect(result).toMatchObject({ exitCode: 124, timedOut: true });
      expect(await docker("ps", "-aq", "--filter", `id=${handle.containerName}`)).toBe("");
      await delay(2200);
      expect(existsSync(join(options.workspaceDir, "finished"))).toBe(false);
    },
    30_000,
  );

  it("enforces zero-network, read-only, dropped caps, zero host secret leakage & driver priority", async () => {
    const opts = {
      sandboxId: "run_42",
      workspaceDir: "/tmp/crew-revenue",
      sdkDir: "/tmp/horizon-sdk",
      proxySocketPath: "/tmp/proxy.sock",
      accessToken: "jwt_short",
      refreshToken: "rt_short",
    };

    const ociArgs = buildContainerRunArgs("oci", opts);
    expect(ociArgs).toContain("--network=none");
    expect(ociArgs).toContain("--read-only");
    expect(ociArgs).toContain("--cap-drop=ALL");
    expect(ociArgs).toContain("--security-opt=no-new-privileges");
    expect(ociArgs).toContain("--pids-limit");
    expect(ociArgs).toContain("/tmp/horizon-sdk:/horizon-sdk:ro");
    expect(ociArgs).toContain("/tmp/proxy.sock:/run/horizon/proxy.sock");
    // Only the 4 explicit capability env vars are passed (no host secret keys).
    expect(ociArgs.filter((a) => a === "-e")).toHaveLength(4);
    // Token values must never appear in process argv; they are forwarded by name only.
    expect(ociArgs.join(" ")).not.toContain("jwt_short");
    expect(ociArgs.join(" ")).not.toContain("rt_short");
    expect(ociArgs).toContain("HORIZON_ACCESS_TOKEN");
    expect(ociArgs).toContain("HORIZON_REFRESH_TOKEN");
    const launchEnv = containerLaunchEnv(opts);
    expect(launchEnv.HORIZON_ACCESS_TOKEN).toBe("jwt_short");
    expect(launchEnv.HORIZON_REFRESH_TOKEN).toBe("rt_short");

    const appleArgs = buildContainerRunArgs("apple-container", opts);
    expect(appleArgs).toContain("--read-only");
    expect(appleArgs.join(" ")).toContain("--network none");

    // Priority: Apple native container > podman > docker
    const preferred = await detectLocalSandboxDriver(
      async (bin) => bin === "container" || bin === "docker",
    );
    expect(preferred?.kind).toBe("apple-container");
    expect(preferred?.binary).toBe("container");

    const fallback = await detectLocalSandboxDriver(async (bin) => bin === "docker");
    expect(fallback?.kind).toBe("oci");
    expect(fallback?.binary).toBe("docker");
  });

  it("runs a real Python Code-Mode script with scrubbed env talking to @horizon/proxy over Unix socket", async () => {
    const sdkDir = mkdtempSync(join(tmpdir(), "horizon-sdk-"));
    const socketPath = shortSocketPath("horizon-sb");
    writePythonSdk(sdkDir);

    const server: HorizonProxyServer = createHorizonProxyServer({
      credentials: {
        getServiceSecret: (c) => (c === "hubspot" ? "sk_host_only_secret" : undefined),
        getPersonalSecret: () => undefined,
      },
      tools: [
        {
          name: "hubspot.lookup",
          connector: "hubspot",
          scope: "service",
          effect: "read",
          async handler({ args, injectedSecret }) {
            return {
              domain: args.domain,
              tier: "A",
              secretInjectedOnHost: injectedSecret === "sk_host_only_secret",
            };
          },
        },
      ],
      async llmHandler(req) {
        return {
          content: `drafted:${req.model}`,
          actualCostUsd: 0.03,
          inputTokens: 100,
          outputTokens: 30,
        };
      },
    });
    await server.listen({ unixSocket: socketPath });
    cleanupFns.push(async () => {
      await server.close();
      rmSync(sdkDir, { recursive: true, force: true });
      rmSync(socketPath, { force: true });
    });

    const tokens = server.issueRunTokens({
      runId: "run_py_1",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql",
      authMode: "service-only",
      allowedTools: ["hubspot.lookup"],
      budgetCapUsd: 0.25,
    });

    const pythonScript = `
import json, os, horizon_rpc as horizon

# 1. Confirm zero host secrets leaked into sandbox env
assert "ANTHROPIC_API_KEY" not in os.environ
assert "OPENAI_API_KEY" not in os.environ

# 2. Call allowed tool over Unix socket proxy
lead = horizon.call("hubspot.lookup", {"domain": "meridian.bio"})

# 3. Attempt unauthorized tool -> must fail closed with 403
blocked_code = None
try:
    horizon.call("stripe.refund", {"amount": 500})
except horizon.ProxyError as e:
    blocked_code = e.code

# 4. Call LLM proxy -> host settles exact cost
chat_res = horizon.chat("gemini-pro", [{"role": "user", "content": "hi"}], 0.05)

print(json.dumps({
    "lead": lead["result"],
    "blocked_code": blocked_code,
    "reply": chat_res["content"],
    "remaining": round(chat_res["budgetRemainingUsd"], 4),
}))
`;

    const { stdout } = await execFileAsync("python3", ["-c", pythonScript], {
      // Strictly scrubbed env: zero inherited host process.env secrets!
      env: {
        PYTHONPATH: sdkDir,
        HORIZON_PROXY_SOCKET: socketPath,
        HORIZON_ACCESS_TOKEN: tokens.accessToken,
        HORIZON_REFRESH_TOKEN: tokens.refreshToken,
      },
      timeout: 10_000,
    });

    const out = JSON.parse(stdout) as {
      lead: { domain: string; tier: string; secretInjectedOnHost: boolean };
      blocked_code: string;
      reply: string;
      remaining: number;
    };

    expect(out.lead).toEqual({
      domain: "meridian.bio",
      tier: "A",
      secretInjectedOnHost: true,
    });
    expect(out.blocked_code).toBe("tool_not_allowed");
    expect(out.reply).toBe("drafted:gemini-pro");
    expect(out.remaining).toBe(0.22);
  });

  it("coalesces concurrent Python 401 expirations into a single thread-safe refresh over Unix socket", async () => {
    const sdkDir = mkdtempSync(join(tmpdir(), "horizon-sdk-"));
    const socketPath = shortSocketPath("horizon-sb-rf");
    writePythonSdk(sdkDir);

    let clock = 1_750_000_000;
    const server = createHorizonProxyServer({
      accessTtlSeconds: 30,
      nowSeconds: () => clock,
      credentials: {
        getServiceSecret: () => "sk_org_hubspot",
        getPersonalSecret: () => undefined,
      },
      tools: [
        {
          name: "hubspot.ping",
          connector: "hubspot",
          scope: "service",
          effect: "read",
          async handler({ args }) {
            return { idx: args.idx };
          },
        },
      ],
      async llmHandler() {
        return { content: "", actualCostUsd: 0, inputTokens: 0, outputTokens: 0 };
      },
    });
    await server.listen({ unixSocket: socketPath });
    cleanupFns.push(async () => {
      await server.close();
      rmSync(sdkDir, { recursive: true, force: true });
      rmSync(socketPath, { force: true });
    });

    const tokens = server.issueRunTokens({
      runId: "run_py_refresh",
      crewId: "crew/revenue",
      responsibilityId: "resp-inbound",
      goalId: "goal-sql",
      authMode: "service-only",
      allowedTools: ["hubspot.ping"],
      budgetCapUsd: 0.5,
    });

    // Advance virtual clock past 30s TTL so all 4 Python threads hit 401 immediately.
    clock += 45;

    const pyScript = `
import concurrent.futures, json, horizon_rpc as horizon

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    results = list(pool.map(lambda i: horizon.call("hubspot.ping", {"idx": i})["result"]["idx"], range(4)))

print(json.dumps(sorted(results)))
`;

    const { stdout } = await execFileAsync("python3", ["-c", pyScript], {
      env: {
        PYTHONPATH: sdkDir,
        HORIZON_PROXY_SOCKET: socketPath,
        HORIZON_ACCESS_TOKEN: tokens.accessToken,
        HORIZON_REFRESH_TOKEN: tokens.refreshToken,
      },
      timeout: 10_000,
    });

    expect(JSON.parse(stdout)).toEqual([0, 1, 2, 3]);
  });
});
