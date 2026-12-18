import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliAsync } from "../src/cli/index.js";
import { type GoalId, type UtcTimestamp, parseGoalId, parseUtcTimestamp } from "../src/core/ids.js";
import {
  buildDefaultRuntimeConfig,
  loadRuntimeConfigFromFile,
  validateRuntimeConfig,
} from "../src/runtime/config.js";
import {
  createRuntimeModelProviderFromConfig,
  createScriptedRuntimeModelProvider,
} from "../src/runtime/model-provider.js";
import {
  FAIL_CLOSED_SANDBOX_PROVIDER,
  type SandboxProvider,
  createSandboxProviderRegistry,
} from "../src/runtime/sandbox-provider.js";
import {
  createEnvSecretProvider,
  createInMemorySecretProvider,
  redactSecrets,
} from "../src/runtime/secrets.js";
import { createHorizonRuntimeService } from "../src/runtime/service.js";
import {
  createSyntheticExternalEnvironment,
  registerSyntheticCapabilities,
} from "../src/runtime/synthetic-env.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeClock(startIso = "2026-06-16T10:00:00.000Z") {
  let ms = Date.parse(startIso);
  return (): UtcTimestamp => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid ts");
    ms += 1_000;
    return ts;
  };
}

describe("Deployment portability: config, scoped secrets, provider-neutral inference, sandbox registry & standalone runtime service", () => {
  it("validates external config strictly, rejects inline secrets and centralized control-plane coupling, and enforces scoped secret boundaries", () => {
    // Reject inline apiKey inside inference config!
    const badInline = validateRuntimeConfig({
      tenantId: "acme-byoc",
      deploymentMode: "byoc",
      controlPlane: "none",
      storage: { kind: "sqlite", dbPath: "/tmp/acme.sqlite" },
      inference: {
        providerKind: "openai_compatible",
        model: "gpt-4.1",
        endpointUrl: "https://llm.internal.acme.test/v1/chat/completions",
        apiKey: "sk-leaked-inline",
      },
    });
    expect(badInline.ok).toBe(false);

    // Reject centralized control plane coupling!
    const badCp = validateRuntimeConfig({
      tenantId: "acme-onprem",
      deploymentMode: "on_prem",
      controlPlane: "horizon-cloud-central",
      storage: { kind: "sqlite", dbPath: "/tmp/acme.sqlite" },
      inference: { providerKind: "scripted", model: "local" },
    });
    expect(badCp.ok).toBe(false);

    // Load valid external JSON config file cleanly.
    const dir = makeTempDir("horizon-port-cfg-");
    const cfgPath = join(dir, "appliance.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        tenantId: "customer-onprem-01",
        deploymentMode: "on_prem",
        controlPlane: "none",
        storage: {
          kind: "sqlite",
          dbPath: join(dir, "state.sqlite"),
          backupDir: join(dir, "backups"),
        },
        inference: {
          providerKind: "openai_compatible",
          model: "llama-3.3-70b",
          endpointUrl: "http://127.0.0.1:8000/v1/chat/completions",
          secretRef: "primary_llm_key",
        },
        sandbox: { providerId: "fail_closed" },
        shutdownGracePeriodMs: 2_000,
      }),
      "utf8",
    );
    const loaded = loadRuntimeConfigFromFile(cfgPath);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) {
      expect(loaded.config.deploymentMode).toBe("on_prem");
      expect(loaded.config.controlPlane).toBe("none");
    }

    // Scoped secrets isolate `inference` from `sandbox` and ignore un-allowlisted env vars.
    const envSecrets = createEnvSecretProvider(
      {
        inference: { primary_llm_key: "TEST_INFERENCE_KEY" },
        sandbox: { modal_token: "TEST_MODAL_TOKEN" },
      },
      {
        TEST_INFERENCE_KEY: "super-secret-llm-token",
        TEST_MODAL_TOKEN: "super-secret-modal-token",
        UNRELATED_HOST_SECRET: "must-never-be-accessible",
      },
    );
    expect(envSecrets.getScopedSecret("inference", "primary_llm_key")).toBe(
      "super-secret-llm-token",
    );
    expect(envSecrets.getScopedSecret("sandbox", "primary_llm_key")).toBeUndefined();
    expect(envSecrets.getScopedSecret("inference", "UNRELATED_HOST_SECRET")).toBeUndefined();
    expect(
      redactSecrets("HTTP 401 failed using super-secret-llm-token", ["super-secret-llm-token"]),
    ).toBe("HTTP 401 failed using [REDACTED]");
  });

  it("supports provider-neutral OpenAI-compatible and Anthropic Messages endpoints via scoped secrets with zero Claude CLI coupling", async () => {
    const secrets = createInMemorySecretProvider({
      inference: {
        vllm_key: "sk-vllm-secret-1234",
        anthropic_key: "sk-ant-secret-5678",
      },
    });

    // 1. OpenAI-compatible endpoint (e.g., on-prem vLLM / Ollama / BYOC gateway).
    let capturedAuth = "";
    const oaiProvider = createRuntimeModelProviderFromConfig({
      config: {
        providerKind: "openai_compatible",
        model: "qwen2.5-72b",
        endpointUrl: "http://127.0.0.1:8000/v1/chat/completions",
        secretRef: "vllm_key",
      },
      secretProvider: secrets,
      fetchImpl: (async (_url, init) => {
        capturedAuth = String((init?.headers as Record<string, string>)?.authorization ?? "");
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: JSON.stringify({ kind: "stop", summary: "vLLM ok" }) } },
            ],
            usage: { prompt_tokens: 42, completion_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    const mockContext = {
      activationId: "act-1",
      turn: 1,
      maxTurns: 4,
      policyVersion: "v1",
      goalId: parseGoalId("goal-p1") as GoalId,
      principalId: "agent-1" as never,
      objective: "Non-coding operational objective",
      workspaceScope: "cloud-ops",
      acceptanceRef: "acc-1",
      lifecycleState: "active" as const,
      health: { status: "unknown" as const, source: "none" as const, activePolicyViolations: [] },
      workAvailability: "runnable" as const,
      unresolvedObligations: {
        unresolvedInvocationIds: [],
        heldUnknownReservations: [],
        unresolvedPolicyViolations: [],
      },
      remainingBudgets: [],
      availableCapabilities: [],
      knownEvidenceIds: [],
      priorTurns: [],
      knowledgeSnippets: [],
      now: parseUtcTimestamp("2026-06-16T10:00:00.000Z") as UtcTimestamp,
    };

    const oaiRes = await oaiProvider.nextTurn(mockContext);
    expect(capturedAuth).toBe("Bearer sk-vllm-secret-1234");
    expect(JSON.parse(oaiRes.rawText).summary).toBe("vLLM ok");
    expect(oaiRes.usage.inputTokens).toBe(42);

    // 2. Anthropic Messages HTTP error redacts raw secret cleanly!
    const antProvider = createRuntimeModelProviderFromConfig({
      config: {
        providerKind: "anthropic_messages",
        model: "claude-sonnet-4",
        secretRef: "anthropic_key",
      },
      secretProvider: secrets,
      fetchImpl: (async () =>
        new Response("Unauthorized key sk-ant-secret-5678", { status: 401 })) as typeof fetch,
    });
    await expect(antProvider.nextTurn(mockContext)).rejects.toThrow("[REDACTED]");
  });

  it("runs HorizonRuntimeService with replaceable sandbox registry, sanitized diagnostics, graceful shutdown drain, and thin CLI health/backup commands", async () => {
    const dir = makeTempDir("horizon-port-svc-");
    const dbPath = join(dir, "appliance.sqlite");
    const backupPath = join(dir, "backup.sqlite");
    const clock = makeClock();

    // Verify replaceable sandbox provider registry defaults to fail-closed and allows custom BYOC plugin registration.
    const sbRegistry = createSandboxProviderRegistry([FAIL_CLOSED_SANDBOX_PROVIDER]);
    const mockByocSandbox: SandboxProvider = {
      id: "byoc_oci_stub",
      isolationClass: "oci_container",
      probeIsolation: async () => ({
        certified: false,
        backendName: "byoc_oci_stub",
        guarantees: {
          filesystemRestricted: false,
          networkDenied: false,
          credentialsScrubbed: false,
          runtimeTablesInaccessible: false,
          hiddenTruthInaccessible: false,
        },
        reason: "Stub provider not certified in unit test.",
      }),
      healthCheck: async () => ({
        healthy: true,
        certified: false,
        detail: "BYOC stub registered",
      }),
      executeUntrustedCode: FAIL_CLOSED_SANDBOX_PROVIDER.executeUntrustedCode,
    };
    sbRegistry.register(mockByocSandbox);

    const secrets = createInMemorySecretProvider({
      inference: { prod_key: "sk-must-never-appear-in-diagnostics" },
    });

    const service = createHorizonRuntimeService({
      config: buildDefaultRuntimeConfig({
        dbPath,
        tenantId: "tenant-byoc-7",
        deploymentMode: "byoc",
        sandboxProviderId: "byoc_oci_stub",
        shutdownGracePeriodMs: 3_000,
      }),
      secretProvider: secrets,
      sandboxRegistry: sbRegistry,
      clock,
    });

    const env = createSyntheticExternalEnvironment();
    service.registerCapabilities((reg) => registerSyntheticCapabilities(reg, env));

    const started = await service.start();
    expect(started.health.status).toBe("ready");
    expect(started.health.tenantId).toBe("tenant-byoc-7");
    expect(started.health.deploymentMode).toBe("byoc");
    expect(started.health.controlPlane).toBe("none");
    expect(started.health.sandboxProviderId).toBe("byoc_oci_stub");
    expect(started.health.sandboxCertified).toBe(false);

    // Diagnostics exposes ref names ONLY — NEVER raw secret values!
    const diag = await service.getDiagnostics();
    expect(diag.configuredSecretRefs.inference).toEqual(["prod_key"]);
    expect(JSON.stringify(diag)).not.toContain("sk-must-never-appear-in-diagnostics");

    // Create a goal and test graceful shutdown draining an active in-flight activation!
    const goalId = parseGoalId("goal-drain-1") as GoalId;
    const created = service.createGoal({
      goalId,
      objective: "Verify graceful shutdown drain",
      workspaceScope: "accounts/acct-1",
      acceptanceRef: "acc-drain",
      completionPolicy: "close_on_accept",
      budgets: [{ unit: "micro_usd", value: 200 }],
      startAsDraft: false,
      defaultGrant: {
        allowedCapabilities: ["synthetic.read_status"],
        allowedScopes: ["accounts/acct-1"],
        allowedEffectClasses: ["read_only"],
      },
    });
    expect(created.ok).toBe(true);

    let releaseTurn!: () => void;
    let enteredTurn!: () => void;
    const turnEntered = new Promise<void>((r) => {
      enteredTurn = r;
    });
    const gateRelease = new Promise<void>((r) => {
      releaseTurn = r;
    });

    const slowProvider = {
      providerId: "scripted",
      model: "slow-drain-test",
      nextTurn: async () => {
        enteredTurn();
        await gateRelease;
        return {
          rawText: JSON.stringify({ kind: "stop", summary: "Finished cleanly during drain" }),
          usage: { inputTokens: 10, outputTokens: 10, costMicroUsd: 0 },
        };
      },
    };

    const inFlight = service.runGoalActivation({ goalId, modelProvider: slowProvider });
    await turnEntered;

    // Begin graceful shutdown while activation is in-flight!
    const shutdownPromise = service.shutdown();
    // New activation while draining MUST be rejected cleanly!
    const rejectedDuringDrain = await service.runGoalActivation({
      goalId,
      modelProvider: createScriptedRuntimeModelProvider(() => ({ kind: "stop", summary: "nope" })),
    });
    expect(rejectedDuringDrain.ok).toBe(false);
    if (!rejectedDuringDrain.ok) expect(rejectedDuringDrain.code).toBe("SERVICE_DRAINING");

    // Release in-flight activation -> graceful shutdown drains cleanly and closes SQLite!
    releaseTurn();
    const [actRes, shutdownRes] = await Promise.all([inFlight, shutdownPromise]);
    expect(actRes.ok && actRes.activation.status === "completed").toBe(true);
    expect(shutdownRes.drainedCleanly).toBe(true);
    expect(shutdownRes.remainingInFlight).toBe(0);
    expect((await service.getHealth()).status).toBe("stopped");

    // Thin CLI `runtime health`, `runtime diagnostics`, and `runtime backup` delegate cleanly!
    const cliHealth = await runCliAsync(["runtime", "health", "--db", dbPath, "--json"], { clock });
    expect(cliHealth.exitCode).toBe(0);
    expect(JSON.parse(cliHealth.stdout).status).toBe("ready");

    const cliDiag = await runCliAsync(["runtime", "diagnostics", "--db", dbPath, "--json"], {
      clock,
    });
    expect(cliDiag.exitCode).toBe(0);
    expect(JSON.parse(cliDiag.stdout).storage.dbPath).toBe(dbPath);

    const cliBackup = await runCliAsync(
      ["runtime", "backup", "--db", dbPath, "--dest", backupPath, "--json"],
      { clock },
    );
    expect(cliBackup.exitCode).toBe(0);
    expect(existsSync(backupPath)).toBe(true);
  });
});
