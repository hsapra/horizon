import { NotFoundError } from "modal";
import { describe, expect, it } from "vitest";
import { type ModalSdkSandboxLike, createModalProvider } from "./modal-provider.js";

describe("modal provider baseUrl validation", () => {
  const modal = createModalProvider(fetch);
  const secret = { tokenSecret: "as-secret-456" };

  it("rejects cleartext http to a non-loopback host", () => {
    const errors = modal.validateConfig({ ...secret, baseUrl: "http://evil.example" });
    expect(errors.some((e) => e.includes("https"))).toBe(true);
  });

  it("rejects loopback lookalike hostnames over http", () => {
    const errors = modal.validateConfig({ ...secret, baseUrl: "http://localhost.evil.example" });
    expect(errors.some((e) => e.includes("https"))).toBe(true);
  });

  it("rejects non-URL strings", () => {
    expect(modal.validateConfig({ ...secret, baseUrl: "not a url" })).toContain(
      "baseUrl must be a valid URL",
    );
  });

  it("rejects non-http(s) schemes", () => {
    const errors = modal.validateConfig({ ...secret, baseUrl: "ftp://example.com" });
    expect(errors.length).toBeGreaterThan(0);
  });

  it("accepts https URLs", () => {
    expect(modal.validateConfig({ ...secret, baseUrl: "https://api.example.com/v1" })).toEqual([]);
  });

  it("accepts http only for loopback hosts", () => {
    for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:9000", "http://[::1]:9000"]) {
      expect(modal.validateConfig({ ...secret, baseUrl })).toEqual([]);
    }
  });
});

it("reattaches an active named sandbox and reuses its isolated volume after expiry", async () => {
  const running = new Map<string, ModalSdkSandboxLike>();
  const mounts: string[] = [];
  const plugin = createModalProvider(fetch, () => ({
    apps: { fromName: async () => ({}) },
    images: { fromRegistry: () => ({}) },
    volumes: {
      async fromName(name) {
        mounts.push(name);
        return {};
      },
    },
    sandboxes: {
      async fromName(_app, name) {
        const sandbox = running.get(name);
        if (!sandbox) throw new NotFoundError("absent");
        return sandbox;
      },
      async create(_app, _image, params) {
        const name = params?.name;
        if (!name) throw new Error("Named sandbox required");
        const sandbox: ModalSdkSandboxLike = {
          sandboxId: `sb_${mounts.length}`,
          poll: async () => (running.has(name) ? null : 0),
          exec: async () => {
            throw new Error("Unexpected command");
          },
          terminate: async () => {
            running.delete(name);
          },
        };
        running.set(name, sandbox);
        return sandbox;
      },
    },
    close() {},
  }));
  const config = { tokenId: "fake", tokenSecret: "fake", volumeName: "a-long-prefix-".repeat(8) };
  const opts = {
    sandboxId: "crew-test-one",
    workspaceDir: "/tmp",
    sdkDir: "/tmp",
    accessToken: "",
    refreshToken: "",
  };
  const first = await (await plugin.createDriver(config)).start(opts);
  const restarted = await plugin.createDriver(config);
  const second = await restarted.start(opts);
  expect(first.containerName).toBe(second.containerName);
  expect(mounts).toHaveLength(1);
  running.clear();
  expect(await restarted.isAlive?.(second)).toBe(false);
  await restarted.start(opts);
  await restarted.start({ ...opts, sandboxId: "crew-test-two" });
  expect(mounts[0]).toBe(mounts[1]);
  expect(mounts[1]).not.toBe(mounts[2]);
});
