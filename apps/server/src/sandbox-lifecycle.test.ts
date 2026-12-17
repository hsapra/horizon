import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialWorkbenchState } from "@horizon/core";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { expect, it, onTestFinished } from "vitest";
import { createSandboxManager } from "./sandbox-manager.js";
import { createEncryptedHostVault } from "./vault.js";

function fixture(fetchImpl: typeof fetch) {
  const { crews, sandboxPools } = createInitialWorkbenchState();
  const base = crews[0];
  const pool = sandboxPools.find((p) => p.provider === "e2b");
  if (!base || !pool) throw new Error("Missing sandbox fixture");
  const crew = { ...base, sandboxPoolId: pool.id };
  const dataDir = mkdtempSync(join(tmpdir(), "horizon-lease-"));
  const create = () =>
    createSandboxManager({
      dataDir,
      secretVault: createEncryptedHostVault(dataDir),
      sandboxRegistry: createSandboxProviderRegistry(fetchImpl),
      getPools: () => [pool, { ...pool, id: "other-pool" }],
      getPoolConfig: () => ({ apiKey: "fixture", baseUrl: "https://sandbox.example.test" }),
      getControlPlaneUrl: () => "https://horizon.example.test",
      skipContainerProbes: true,
    });
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return { crew, create };
}

it("shares one live sandbox across concurrent turns, resumes explicit pauses and never retries an expired command", async () => {
  const ids: string[] = [];
  const actions: string[] = [];
  const commands: string[] = [];
  let outage = false;
  const { crew, create } = fixture(async (request, init) => {
    const path = new URL(String(request)).pathname;
    if (path === "/sandboxes") {
      if (outage) return new Response(null, { status: 503 });
      ids.push(JSON.parse(String(init?.body)).sandboxId);
      return Response.json({ id: `vm${ids.length}` });
    }
    if (path.endsWith("/exec")) {
      const args = JSON.parse(String(init?.body)).command as string[];
      if (args.at(-1)?.startsWith("cd ")) {
        commands.push(args.at(-1) ?? "");
        if (commands.at(-1)?.endsWith("mutate")) return new Response(null, { status: 410 });
      }
      return Response.json({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
    }
    actions.push(`${init?.method} ${path}`);
    return new Response(null, { status: 204 });
  });
  const manager = create();
  const read = () => manager.exec(crew, { command: "inspect" });
  await Promise.all([read(), read(), read()]);
  expect(ids).toHaveLength(1);
  expect(await manager.devEnv(crew, { op: "start" })).toMatchObject({
    error: "service_management_unavailable",
  });
  expect(actions).toHaveLength(0);
  await manager.pauseIdle(crew.id);
  await Promise.all([read(), read()]);
  expect(actions).toEqual(["POST /sandboxes/vm1/pause", "POST /sandboxes/vm1/resume"]);
  await expect(manager.exec(crew, { command: "mutate" })).rejects.toThrow(/gone/);
  outage = true;
  await expect(read()).rejects.toThrow(/503/);
  outage = false;
  await read();
  expect(commands.filter((cmd) => cmd.endsWith("mutate"))).toHaveLength(1);
  expect(ids).toEqual([ids[0], ids[0]]);
  await manager.exec({ ...crew, sandboxPoolId: "other-pool" }, { command: "inspect" });
  await manager.disposeAll();
  expect(actions.slice(-2)).toEqual(["DELETE /sandboxes/vm2", "DELETE /sandboxes/vm3"]);
  const restarted = create();
  await restarted.status(crew);
  await restarted.status({ ...crew, id: "crew/another" });
  expect(ids[0]).toEqual(ids[3]);
  expect(new Set(ids).size).toBe(3);
  await restarted.disposeAll();
});

it("tears down in-flight starts when stopped, even if the provider returns late", async () => {
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let notify!: () => void;
  const started = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const stopped: string[] = [];
  const { crew, create } = fixture(async (request, init) => {
    if (String(request).endsWith("/sandboxes")) {
      notify();
      await hold;
      return Response.json({ id: "late" });
    }
    if (init?.method === "DELETE") stopped.push(new URL(String(request)).pathname);
    return Response.json({ exitCode: 0, stdout: "", stderr: "", timedOut: false });
  });
  const manager = create();
  const read = manager.status(crew);
  await started;
  const shutdown = manager.disposeAll();
  finish();
  await expect(read).rejects.toThrow(/closed/);
  await shutdown;
  expect(stopped).toEqual(["/sandboxes/late"]);
});
