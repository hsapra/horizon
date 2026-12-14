import { describe, expect, it } from "vitest";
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
});
