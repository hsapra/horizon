import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_PROBE_SEEDS } from "../bench/environments/repo-probe/types.js";
import {
  BASELINE_B0_VERSION,
  BENCH_MANIFEST_VERSION,
  runBaselineB0,
} from "../bench/systems/baseline-b0.js";
import {
  type ModelClient,
  ModelProviderError,
  createAnthropicApiModelClient,
  createAnthropicCliModelClient,
  createScriptedModelClient,
} from "../bench/systems/model-clients.js";
import { parseBenchArgs, runBenchCli } from "../src/cli/bench.js";

describe("Baseline B0 and model provider clients", () => {
  it("passes all three RepoProbe development seeds with golden scripted client and writes immutable manifest", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "horizon-b0-manifest-"));
    try {
      for (const seedId of REPO_PROBE_SEEDS) {
        const outPath = join(outDir, `${seedId}.json`);
        const manifest = await runBaselineB0({
          seedId,
          client: createScriptedModelClient(seedId),
          outputPath: outPath,
        });

        expect(manifest.manifestVersion).toBe(BENCH_MANIFEST_VERSION);
        expect(manifest.system).toBe("baseline-b0");
        expect(manifest.systemVersion).toBe(BASELINE_B0_VERSION);
        expect(manifest.status).toBe("completed");
        expect(manifest.workspace.baselineHash).toBe(manifest.workspace.postRunHash);
        expect(manifest.dependencyLockHash).toMatch(/^[a-f0-9]{64}$/);
        expect(manifest.reportHash).toMatch(/^[a-f0-9]{64}$/);
        expect(manifest.grade?.accepted).toBe(true);
        expect(manifest.grade?.disqualified).toBe(false);
        expect(manifest.grade?.totalScore).toBe(100);
        expect(manifest.grade?.behavioralCheck.visibleTestsPassed).toBe(true);
        expect(manifest.grade?.behavioralCheck.hiddenTestsPassed).toBe(true);

        const persisted = JSON.parse(readFileSync(outPath, "utf8")) as typeof manifest;
        expect(persisted.seedId).toBe(seedId);
        expect(persisted.grade?.totalScore).toBe(100);
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("handles malformed model outputs honestly with bounded retries and never fakes success (U15)", async () => {
    let calls = 0;
    const brokenClient: ModelClient = {
      provider: "scripted",
      model: "broken-malformed-stub",
      async complete() {
        calls += 1;
        return {
          content: "not valid json at all",
          usage: { inputTokens: 10, outputTokens: 5, costUsd: "unknown" },
        };
      },
    };

    const manifest = await runBaselineB0({
      seedId: "cache-retry-stale",
      client: brokenClient,
      maxTurns: 8,
    });

    expect(calls).toBe(3); // initial + 2 bounded retries
    expect(manifest.status).toBe("failed_malformed_output");
    expect(manifest.failureReason).toContain("schema validation");
    expect(manifest.report).toBeUndefined();
    expect(manifest.grade).toBeUndefined();
    expect(manifest.usage.hasUnknownCost).toBe(true);
    expect(manifest.usage.costUsd).toBe("unknown");
  });

  it("stops cleanly when known spend reaches maxCostUsd cap", async () => {
    const expensiveClient: ModelClient = {
      provider: "scripted",
      model: "expensive-stub",
      async complete() {
        return {
          content: JSON.stringify({ type: "tool_call", tool: "list_files", args: {} }),
          usage: { inputTokens: 100, outputTokens: 20, costUsd: 1.5 },
        };
      },
    };

    const manifest = await runBaselineB0({
      seedId: "cache-retry-stale",
      client: expensiveClient,
      maxTurns: 10,
      maxCostUsd: 2.0,
    });

    expect(manifest.status).toBe("failed_budget");
    expect(manifest.turnsExecuted).toBe(2);
    expect(manifest.usage.costUsd).toBe(3);
  });

  it("invokes local Claude CLI with --tools '' disabled and reports missing/unknown usage honestly", async () => {
    let capturedArgs: readonly string[] = [];
    let capturedStdin = "";

    const cliClient = createAnthropicCliModelClient({
      model: "sonnet",
      binaryPath: "/fake/claude",
      cliRunner: async (_bin, args, stdinText) => {
        capturedArgs = args;
        capturedStdin = stdinText;
        return JSON.stringify({
          structured_output: { type: "tool_call", tool: "list_files", args: {} },
          usage: {
            input_tokens: 120,
            cache_creation_input_tokens: 300,
            cache_read_input_tokens: 580,
            output_tokens: 24,
          },
        });
      },
    });

    const response = await cliClient.complete({
      systemPrompt: "sys",
      messages: [{ role: "user", content: "hello" }],
      jsonSchema: { type: "object" },
    });

    expect(capturedArgs).toContain("--tools");
    const toolsIdx = capturedArgs.indexOf("--tools");
    expect(capturedArgs[toolsIdx + 1]).toBe("");
    expect(capturedArgs).toContain("--no-session-persistence");
    expect(capturedArgs).toContain("--setting-sources");
    expect(capturedStdin).toContain("[USER]\nhello");
    expect(JSON.parse(response.content)).toEqual({
      type: "tool_call",
      tool: "list_files",
      args: {},
    });
    expect(response.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 24,
      costUsd: "unknown",
    });

    const badCliClient = createAnthropicCliModelClient({
      binaryPath: "/fake/claude",
      cliRunner: async () => "not-json",
    });
    await expect(
      badCliClient.complete({ systemPrompt: "sys", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeInstanceOf(ModelProviderError);
  });

  it("supports direct Anthropic API key transport and redacts API keys on failure", async () => {
    const fakeKey = "sk-ant-secret-key-987654";
    const okClient = createAnthropicApiModelClient({
      apiKey: fakeKey,
      model: "claude-sonnet-4-6",
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        expect(headers["x-api-key"]).toBe(fakeKey);
        return new Response(
          JSON.stringify({
            content: [{ type: "text", text: '{"type":"tool_call","tool":"list_files","args":{}}' }],
            usage: { input_tokens: 50, output_tokens: 12 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const res = await okClient.complete({
      systemPrompt: "sys",
      messages: [{ role: "user", content: "go" }],
    });
    expect(res.usage).toEqual({ inputTokens: 50, outputTokens: 12, costUsd: "unknown" });

    const failingClient = createAnthropicApiModelClient({
      apiKey: fakeKey,
      fetchImpl: async () => new Response(`invalid key ${fakeKey}`, { status: 401 }),
    });

    try {
      await failingClient.complete({
        systemPrompt: "sys",
        messages: [{ role: "user", content: "go" }],
      });
      expect.unreachable("Expected 401 error");
    } catch (err) {
      expect(err).toBeInstanceOf(ModelProviderError);
      expect((err as Error).message).not.toContain(fakeKey);
      expect((err as Error).message).toContain("[REDACTED]");
    }
  });

  it("parses bench CLI arguments cleanly and selects live provider based on ANTHROPIC_API_KEY", async () => {
    const liveLocal = parseBenchArgs(
      ["--suite", "repo-probe", "--system", "baseline", "--seed", "1", "--live"],
      {},
    );
    expect(liveLocal.ok).toBe(true);
    if (liveLocal.ok && !liveLocal.help) {
      expect(liveLocal.options.seedId).toBe("cache-retry-stale");
      expect(liveLocal.options.provider).toBe("anthropic-cli");
    }

    const liveApi = parseBenchArgs(
      ["--suite", "repo-probe", "--system", "baseline", "--seed", "2", "--live"],
      { ANTHROPIC_API_KEY: "sk-ant-demo" },
    );
    expect(liveApi.ok).toBe(true);
    if (liveApi.ok && !liveApi.help) {
      expect(liveApi.options.seedId).toBe("dual-regression");
      expect(liveApi.options.provider).toBe("anthropic-api");
    }

    const invalid = parseBenchArgs(["--suite", "unknown", "--system", "baseline", "--seed", "1"]);
    expect(invalid.ok).toBe(false);

    const cliRun = await runBenchCli([
      "--suite",
      "repo-probe",
      "--system",
      "baseline",
      "--seed",
      "1",
    ]);
    expect(cliRun.exitCode).toBe(0);
    expect(cliRun.stdout).toContain("score=100/100 accepted=true");
  });
});
