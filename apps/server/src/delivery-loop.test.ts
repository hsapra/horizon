import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialWorkbenchState } from "@horizon/core";
import { createSandboxProviderRegistry } from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { afterEach, describe, expect, it } from "vitest";
import { createBackgroundWorkerPool, isToolAllowedForWorker } from "./fleet-worker.js";
import { DEFAULT_ORG_MODEL } from "./llm-adapter.js";
import {
  type BuiltInToolContext,
  createDeliveryTelemetry,
  evaluateDeliveryCheckpoint,
  executeBuiltInTool,
  recordWorkerSpawnTelemetry,
} from "./runner-tools.js";
import { createSandboxManager } from "./sandbox-manager.js";
import { createHorizonControlPlane } from "./server.js";
import { createEncryptedHostVault } from "./vault.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
});

describe("Discovery-to-Delivery Loop & sandbox.devEnv permissions", () => {
  it("injects domain-agnostic _deliveryCheckpoint for generic crews and engineering guidance when code capabilities exist", async () => {
    // 1a. Generic crew (no code capabilities): never leaks sandbox.devEnv / coder-only prompts
    const genericTelemetry = createDeliveryTelemetry();
    for (let i = 0; i < 3; i += 1) {
      recordWorkerSpawnTelemetry(genericTelemetry, "read_only");
    }
    expect(evaluateDeliveryCheckpoint(genericTelemetry)).toBeUndefined();

    recordWorkerSpawnTelemetry(genericTelemetry, "read_only");
    const genericCheckpoint = evaluateDeliveryCheckpoint(genericTelemetry);
    expect(genericCheckpoint?.status).toBe("research_heavy_warning");
    expect(genericCheckpoint?.readOnlyWorkers).toBe(4);
    expect(genericCheckpoint?.guidance).not.toContain("sandbox.devEnv");
    expect(genericCheckpoint?.guidance).toContain("work.list");

    // Suppressed once durable work progresses (external delivery or program authored)
    genericTelemetry.externalDeliveries += 1;
    for (let i = 0; i < 4; i += 1) {
      recordWorkerSpawnTelemetry(genericTelemetry, "read_only");
    }
    expect(evaluateDeliveryCheckpoint(genericTelemetry)).toBeUndefined();

    // 1b. Engineering crew (hasCodeCapabilities: true): surfaces sandbox.devEnv + suppresses on coder
    const telemetry = createDeliveryTelemetry();
    for (let i = 0; i < 4; i += 1) {
      recordWorkerSpawnTelemetry(telemetry, "read_only");
    }
    const checkpoint = evaluateDeliveryCheckpoint(telemetry, { hasCodeCapabilities: true });
    expect(checkpoint?.status).toBe("research_heavy_warning");
    expect(checkpoint?.readOnlyWorkers).toBe(4);
    expect(checkpoint?.coderWorkers).toBe(0);
    expect(checkpoint?.guidance).toContain("sandbox.devEnv");

    // Not re-emitted immediately on 5th read_only worker
    recordWorkerSpawnTelemetry(telemetry, "read_only");
    expect(evaluateDeliveryCheckpoint(telemetry, { hasCodeCapabilities: true })).toBeUndefined();

    // Suppressed permanently once a coder worker runs
    recordWorkerSpawnTelemetry(telemetry, "coder");
    recordWorkerSpawnTelemetry(telemetry, "read_only");
    recordWorkerSpawnTelemetry(telemetry, "read_only");
    recordWorkerSpawnTelemetry(telemetry, "read_only");
    expect(evaluateDeliveryCheckpoint(telemetry, { hasCodeCapabilities: true })).toBeUndefined();

    // 2. End-to-end through executeBuiltInTool fleet.delegate (async + await)
    const dir = mkdtempSync(join(tmpdir(), "horizon-delivery-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const state = createInitialWorkbenchState();
    const crew = state.crews[0];
    if (!crew) {
      throw new Error("Expected initial crew fixture");
    }
    const wiki = createOrgWiki(join(dir, "org-wiki"));
    const workerPool = createBackgroundWorkerPool();
    const sharedTelemetry = createDeliveryTelemetry();
    let seq = 0;

    const mockFetch: typeof fetch = async () =>
      Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({
                type: "final",
                summary: "Inspected module cleanly",
                findings: ["src/index.ts:1 verified"],
              }),
            },
          },
        ],
      });

    const ctx: BuiltInToolContext = {
      runId: "run_delivery_test",
      crew,
      slug: "revenue",
      crewDir: join(dir, "crews", "revenue"),
      dataDir: dir,
      goalHeadline: "Ship real verified improvements",
      isReplay: false,
      currentPlan: "",
      currentMemory: "",
      harnessFiles: [],
      specialistSpecs: [],
      fleetModels: { lead: "gpt-4o", specialist: "gpt-4o-mini", fast: "gpt-4o-mini" },
      wiki,
      wikiCaller: { teamIds: [] },
      orgModel: { ...DEFAULT_ORG_MODEL, provider: "openai", mode: "api_key", model: "gpt-4o" },
      apiKey: "sk-test",
      fetchImpl: mockFetch,
      allowLiveCli: false,
      nowMs: () => Date.now(),
      nextSeq: () => {
        seq += 1;
        return seq;
      },
      addCostUsd: () => undefined,
      delegationDepth: 0,
      workerPool,
      deliveryTelemetry: sharedTelemetry,
      recordEvent: () => undefined,
      recordArtifact: () => undefined,
      recordSpecialist: () => undefined,
    };

    const res1 = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Spawn 4 read_only researchers",
      args: {
        specialists: [
          { role: "Researcher 1", mode: "read_only", task: "Check API" },
          { role: "Researcher 2", mode: "read_only", task: "Check DB" },
          { role: "Researcher 3", mode: "read_only", task: "Check UI" },
          { role: "Researcher 4", mode: "read_only", task: "Check workers" },
        ],
      },
    });
    expect(res1.handled).toBe(true);
    if (res1.handled) {
      const obs = res1.observation as Record<string, unknown>;
      expect(obs._deliveryCheckpoint).toBeDefined();
      const cp = obs._deliveryCheckpoint as { status: string; readOnlyWorkers: number };
      expect(cp.status).toBe("research_heavy_warning");
      expect(cp.readOnlyWorkers).toBe(4);
    }

    // Spawn a coder worker -> subsequent research should no longer trigger checkpoint
    const res2 = await executeBuiltInTool(ctx, {
      tool: "fleet.delegate",
      reason: "Spawn coder to fix issue",
      args: {
        specialists: [{ role: "Backend Coder", mode: "coder", task: "Implement fix" }],
      },
    });
    expect(res2.handled).toBe(true);
    if (res2.handled) {
      const obs = res2.observation as Record<string, unknown>;
      expect(obs._deliveryCheckpoint).toBeUndefined();
    }
    expect(sharedTelemetry.coderWorkers).toBe(1);
  });

  it("enforces sandbox.devEnv and sandbox.browser role permissions across Lead, Coder, and Verify", async () => {
    // Verify role permissions matrix
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "inspect" }, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "bootstrap" }, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "start" }, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "status" }, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "logs" }, "coder", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "stop" }, "coder", 1)).toBe(false);
    expect(
      isToolAllowedForWorker("sandbox.browser", { url: "http://127.0.0.1:3000" }, "coder", 1),
    ).toBe(true);

    // Independent verifier: read-only devEnv + preview + browser, zero destructive stop/bootstrap/start or fs writes
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "inspect" }, "verify", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "status" }, "verify", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "logs" }, "verify", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "preview" }, "verify", 1)).toBe(true);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "stop" }, "verify", 1)).toBe(false);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "start" }, "verify", 1)).toBe(false);
    expect(isToolAllowedForWorker("sandbox.devEnv", { op: "bootstrap" }, "verify", 1)).toBe(false);
    expect(isToolAllowedForWorker("sandbox.fs", { op: "write" }, "verify", 1)).toBe(false);
    expect(
      isToolAllowedForWorker("sandbox.browser", { url: "http://127.0.0.1:3000" }, "verify", 1),
    ).toBe(true);

    // Live execution of sandbox.devEnv via executeBuiltInTool
    const dir = mkdtempSync(join(tmpdir(), "horizon-devenv-tool-"));
    const vault = createEncryptedHostVault(dir);
    const registry = createSandboxProviderRegistry(fetch);
    const state = createInitialWorkbenchState();
    const crew = state.crews[0];
    if (!crew) {
      throw new Error("Expected initial crew fixture");
    }
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault: vault,
      sandboxRegistry: registry,
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      skipContainerProbes: true,
    });
    cleanups.push(async () => {
      await sandboxManager.disposeAll();
      rmSync(dir, { recursive: true, force: true });
    });

    const wsDir = sandboxManager.workspaceDirFor(crew.id);
    mkdirSync(join(wsDir, "repos", "demo"), { recursive: true });
    writeFileSync(join(wsDir, "repos", "demo", "package.json"), '{"name":"demo"}', "utf8");

    const wiki = createOrgWiki(join(dir, "org-wiki"));
    const ctx: BuiltInToolContext = {
      runId: "run_devenv_tool",
      crew,
      slug: "revenue",
      crewDir: wsDir,
      dataDir: dir,
      goalHeadline: "Inspect dev env",
      isReplay: false,
      currentPlan: "",
      currentMemory: "",
      harnessFiles: [],
      specialistSpecs: [],
      fleetModels: { lead: "gpt-4o", specialist: "gpt-4o-mini", fast: "gpt-4o-mini" },
      wiki,
      wikiCaller: { teamIds: [] },
      sandboxManager,
      orgModel: DEFAULT_ORG_MODEL,
      fetchImpl: fetch,
      allowLiveCli: false,
      nowMs: () => Date.now(),
      nextSeq: () => 1,
      addCostUsd: () => undefined,
      recordEvent: () => undefined,
      recordArtifact: () => undefined,
      recordSpecialist: () => undefined,
    };

    const inspected = await executeBuiltInTool(ctx, {
      tool: "sandbox.devEnv",
      reason: "Inspect cloned repository stack",
      args: { op: "inspect" },
    });
    expect(inspected.handled).toBe(true);
    if (inspected.handled) {
      expect(inspected.effect).toBe("read");
      const obs = inspected.observation as {
        repoDir: string;
        frontend: { packageManager: string };
      };
      expect(obs.repoDir).toBe("repos/demo");
      expect(obs.frontend.packageManager).toBe("npm");
    }
  });

  it("persists devEnvironment configuration cleanly via PATCH /api/crews/:id across server restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "horizon-persist-devenv-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true });
    });

    const cp1 = createHorizonControlPlane({ dataDir: dir, skipCliProbes: true });
    const base1 = await cp1.listen(0);
    const crewId = cp1.getState().crews[0]?.id;
    if (!crewId) {
      throw new Error("Expected initial crew");
    }

    const devEnvironment = {
      repoDir: "repos/app",
      setupCommand: "pnpm install && uv sync",
      seedCommand: "uv run python scripts/seed.py",
      testCommand: "pnpm test",
      previewCommand: "scripts/pr_preview.sh {pr}",
      previewUrlPattern: "https://pr-[0-9]+\\.preview\\.example\\.com",
      services: [
        {
          id: "web",
          name: "Web UI",
          command: "pnpm dev",
          port: 5173,
          healthUrl: "http://127.0.0.1:5173",
          readinessTimeoutSec: 30,
        },
        {
          id: "api",
          name: "Backend API",
          command: "uv run uvicorn app.main:app --port 8000",
          port: 8000,
          healthUrl: "http://127.0.0.1:8000/health",
        },
      ],
    };

    const patchRes = await fetch(`${base1}/api/crews/${encodeURIComponent(crewId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ devEnvironment }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      ok: boolean;
      crew: { devEnvironment?: typeof devEnvironment };
    };
    expect(patchBody.ok).toBe(true);
    expect(patchBody.crew.devEnvironment).toEqual(devEnvironment);
    await cp1.close();

    // Restart control plane against same dataDir and confirm persistence
    const cp2 = createHorizonControlPlane({ dataDir: dir, skipCliProbes: true });
    const base2 = await cp2.listen(0);
    cleanups.push(async () => {
      await cp2.close();
    });

    const stateRes = await fetch(`${base2}/api/state`);
    expect(stateRes.status).toBe(200);
    const stateBody = (await stateRes.json()) as {
      crews: { id: string; devEnvironment?: typeof devEnvironment }[];
    };
    const reloaded = stateBody.crews.find((c) => c.id === crewId);
    expect(reloaded?.devEnvironment).toEqual(devEnvironment);
  });
});
