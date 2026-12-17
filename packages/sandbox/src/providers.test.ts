import { describe, expect, it } from "vitest";
import { type ModalClientFactory, createModalProvider } from "./modal-provider.js";
import { createSandboxProviderRegistry, generateRemoteRunnerPairing } from "./providers.js";

describe("Plug-and-play SandboxProviderRegistry", () => {
  it("lists all built-in providers, validates config, and runs start/exec/pause/resume/stop lifecycle", async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (
        url.endsWith("/health") ||
        (url.endsWith("/sandboxes") && (!init?.method || init.method === "GET"))
      ) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/sandboxes") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "vm_remote_42" }), { status: 201 });
      }
      if (url.endsWith("/sandboxes/vm_remote_42/exec")) {
        return new Response(
          JSON.stringify({ exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false }),
          { status: 200 },
        );
      }
      if (url.endsWith("/pause") || url.endsWith("/resume")) {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/sandboxes/vm_remote_42") && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    };

    const registry = createSandboxProviderRegistry(fakeFetch);
    expect(registry.list().map((m) => m.id)).toEqual([
      "local-container",
      "e2b",
      "modal",
      "daytona",
      "http-microvm",
      "remote-runner",
    ]);

    const httpProvider = registry.get("http-microvm");
    expect(httpProvider?.validateConfig({})).toHaveLength(2);

    const cfg = { baseUrl: "https://sb.internal.test", apiKey: "sb_live_123" };
    expect((await httpProvider?.healthCheck(cfg))?.healthy).toBe(true);

    const driver = await registry.createDriver("http-microvm", cfg);
    const handle = await driver.start({
      sandboxId: "sb_1",
      workspaceDir: "/tmp/ws",
      sdkDir: "/tmp/sdk",
      proxyUrl: "https://cp.internal.test",
      accessToken: "tok",
      refreshToken: "ref",
    });
    expect(handle.containerName).toBe("vm_remote_42");
    expect((await driver.exec(handle, ["python3", "-c", "print('ok')"])).exitCode).toBe(0);
    await driver.pause?.(handle);
    await driver.resume?.(handle);
    await driver.stop(handle);
    expect(calls).toHaveLength(6);

    const e2bHealth = await registry.get("e2b")?.healthCheck({ apiKey: "e2b_test" });
    expect(e2bHealth?.healthy).toBe(true);

    const pairing = generateRemoteRunnerPairing("https://horizon.company.com/");
    expect(pairing.pairingToken.startsWith("hrz_pair_")).toBe(true);
    expect(pairing.command).toContain("--control-plane https://horizon.company.com");
  });

  it("runs native Modal SDK lifecycle with persistent volumes, GPU/region config, and zero host secret leakage", async () => {
    const events: string[] = [];
    let capturedCreateParams: Record<string, unknown> | undefined;
    const fakeFactory: ModalClientFactory = (params) => {
      events.push(`client:${params.tokenId}:${params.environment ?? "default"}`);
      return {
        apps: {
          async fromName(name) {
            events.push(`app:${name}`);
            return { appName: name };
          },
        },
        images: {
          fromRegistry(tag) {
            events.push(`image:${tag}`);
            return { tag };
          },
        },
        volumes: {
          async fromName(name) {
            events.push(`volume:${name}`);
            return { volumeName: name };
          },
        },
        sandboxes: {
          async create(_app, _img, createParams) {
            capturedCreateParams = createParams as Record<string, unknown>;
            events.push("sandbox:create");
            return {
              sandboxId: "sb_modal_live_1",
              async exec(command) {
                events.push(`exec:${command.join(" ")}`);
                return {
                  stdout: { readText: async () => "hello from modal\n" },
                  stderr: { readText: async () => "" },
                  wait: async () => 0,
                };
              },
              async terminate() {
                events.push("sandbox:terminate");
              },
            };
          },
        },
        close() {
          events.push("client:close");
        },
      };
    };

    const modal = createModalProvider(fetch, fakeFactory);
    expect(modal.validateConfig({})).toEqual(["tokenId is required", "tokenSecret is required"]);

    const cfg = {
      tokenId: "ak-test-123",
      tokenSecret: "as-secret-456",
      appName: "acme-horizon",
      image: "node:22-bookworm-slim",
      gpu: "L4",
      region: "us-east-1",
      environment: "prod",
      volumeName: "acme-ws",
      blockNetwork: "true",
    };
    const health = await modal.healthCheck(cfg);
    expect(health.healthy).toBe(true);
    expect(health.detail).toContain("acme-horizon");

    const driver = await modal.createDriver(cfg);
    const handle = await driver.start({
      sandboxId: "creweng-abc",
      workspaceDir: "/tmp/ignored-on-modal",
      sdkDir: "/tmp/sdk",
      proxyUrl: "https://horizon.acme.com",
      accessToken: "jwt_short",
      refreshToken: "rt_short",
    });
    expect(handle.containerName).toBe("sb_modal_live_1");
    expect(capturedCreateParams?.gpu).toBe("L4");
    expect(capturedCreateParams?.regions).toEqual(["us-east-1"]);
    expect(capturedCreateParams?.blockNetwork).toBe(true);
    expect(capturedCreateParams?.workdir).toBe("/workspace");
    const env = capturedCreateParams?.env as Record<string, string>;
    expect(env.HORIZON_ACCESS_TOKEN).toBe("jwt_short");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.MODAL_TOKEN_SECRET).toBeUndefined();

    const execRes = await driver.exec(handle, ["node", "-v"]);
    expect(execRes.exitCode).toBe(0);
    expect(execRes.stdout).toContain("hello from modal");

    await driver.stop(handle);
    expect(capturedCreateParams?.idleTimeoutMs).toBeUndefined();
    expect(capturedCreateParams?.timeoutMs).toBe(86_400_000);
    expect(capturedCreateParams?.name).toBeUndefined();
    expect(events.some((event) => /^volume:acme-ws-[a-f0-9]{24}$/.test(event))).toBe(true);
    expect(events).toContain("sandbox:terminate");
    expect(events).toContain("client:close");
  });
});
