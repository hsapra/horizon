import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_ORG_MODEL, LiveModelUnavailableError, invokeGoalModel } from "./llm-adapter.js";

const request = {
  model: "default",
  messages: [{ role: "user", content: "private evidence" }],
  estimatedMaxCostUsd: 0.2,
};
const auth = {
  loggedIn: true,
  authMethod: "claude.ai",
  apiProvider: "firstParty",
  subscriptionType: "max",
};
const receipt = {
  subtype: "success",
  result: "  finding  ",
  total_cost_usd: 0.12,
  usage: { input_tokens: 11, output_tokens: 8 },
};

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "horizon-test-goal-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("ANTHROPIC_API_KEY", "secret");
  vi.stubEnv("ANTHROPIC_BASE_URL", "https://private.test");
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "secret");
  const dir = join(home, ".local", "bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "claude"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const home = process.env.HOME;
const checking = args.includes("auth");
const name = checking ? "auth" : "receipt";
fs.writeFileSync(home + "/" + name + "-call", JSON.stringify({
  args, env: process.env, cwd: process.cwd(), files: fs.readdirSync("."),
  prompt: checking ? null : fs.readFileSync(0, "utf8"),
}));
console.error("private diagnostics");
console.log(fs.readFileSync(home + "/" + name, "utf8"));
if (fs.existsSync(home + "/fail") && !checking) process.exitCode = 1;
`,
    { mode: 0o700 },
  );
  writeFileSync(join(home, "auth"), JSON.stringify(auth));
  writeFileSync(join(home, "receipt"), JSON.stringify(receipt));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("isolates both subscription checks and the only inference, and keeps evidence off argv", async () => {
  expect(await invokeGoalModel(DEFAULT_ORG_MODEL, request)).toEqual({
    content: "finding",
    actualCostUsd: 0.12,
    inputTokens: 11,
    outputTokens: 8,
  });
  for (const name of ["auth", "receipt"]) {
    const call = JSON.parse(readFileSync(join(home, `${name}-call`), "utf8"));
    expect(call.files).toEqual([]);
    expect(existsSync(call.cwd)).toBe(false);
    expect(JSON.stringify(call.env)).not.toContain("secret");
    expect(call.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(call.args).toEqual(
      expect.arrayContaining([
        "--safe-mode",
        "--restricted",
        "--strict-mcp-config",
        "--disable-slash-commands",
        '{"disableAllHooks":true}',
      ]),
    );
    if (name === "auth") {
      expect(call.args.slice(-3)).toEqual(["auth", "status", "--json"]);
      continue;
    }
    expect(call.args).not.toContain("--mcp-config");
    expect(call.args.join(" ")).not.toContain("private evidence");
    expect(call.prompt).toContain("private evidence");
    for (const [flag, value] of Object.entries({
      "--max-turns": "1",
      "--max-budget-usd": "0.2",
      "--tools": "",
      "--model": "sonnet",
      "--permission-mode": "dontAsk",
    })) {
      expect(call.args[call.args.indexOf(flag) + 1]).toBe(value);
    }
  }
});

it("honors the selected effort and withholds even balanced JSON after an output limit", async () => {
  writeFileSync(
    join(home, "receipt"),
    JSON.stringify({
      ...receipt,
      result: '{"finding":"partial"}',
      stop_reason: "max_tokens",
    }),
  );
  for (const speedMode of ["fast", "standard"] as const) {
    const response = await invokeGoalModel(
      { ...DEFAULT_ORG_MODEL, speedMode, reasoningEffort: "high" },
      request,
    );
    expect(response).toMatchObject({
      content: "",
      actualCostUsd: 0.12,
      toolError: expect.any(String),
    });
    const { args } = JSON.parse(readFileSync(join(home, "receipt-call"), "utf8"));
    expect(args[args.indexOf("--effort") + 1]).toBe(speedMode === "fast" ? "low" : "high");
  }
});

it.each([
  { loggedIn: false },
  { authMethod: "apiKey" },
  { apiProvider: "bedrock" },
  { subscriptionType: null },
])("denies unsupported auth %j before inference", async (fields) => {
  writeFileSync(join(home, "auth"), JSON.stringify({ ...auth, ...fields }));
  await expect(invokeGoalModel(DEFAULT_ORG_MODEL, request)).rejects.toThrow(
    LiveModelUnavailableError,
  );
  expect(existsSync(join(home, "receipt-call"))).toBe(false);
});
it("denies unsupported providers, modes, flags and unbounded inputs without starting a process", async () => {
  for (const config of [
    { provider: "openai" },
    { mode: "api_key" },
    { model: "--dangerously-skip-permissions" },
  ] as const) {
    await expect(invokeGoalModel({ ...DEFAULT_ORG_MODEL, ...config }, request)).rejects.toThrow(
      "subscription",
    );
  }
  for (const override of [
    { estimatedMaxCostUsd: 0 },
    { estimatedMaxCostUsd: Number.NaN },
    { messages: [{ role: "user", content: "x".repeat(65_537) }] },
  ]) {
    await expect(invokeGoalModel(DEFAULT_ORG_MODEL, { ...request, ...override })).rejects.toThrow(
      "budget",
    );
  }
  expect(existsSync(join(home, "auth-call"))).toBe(false);
});
it("preserves the full overrun on a failed turn and withholds its output", async () => {
  writeFileSync(join(home, "fail"), "");
  writeFileSync(
    join(home, "receipt"),
    JSON.stringify({ ...receipt, total_cost_usd: 9.999999, result: "secret" }),
  );
  expect(await invokeGoalModel(DEFAULT_ORG_MODEL, request)).toEqual({
    content: "",
    actualCostUsd: 9.999999,
    inputTokens: 11,
    outputTokens: 8,
    toolError: expect.stringContaining("did not complete"),
  });
});
it.each([
  { total_cost_usd: undefined },
  { total_cost_usd: -1 },
  { usage: undefined },
  { usage: { input_tokens: 2, output_tokens: 0.4 } },
])("rejects unverified usage %j", async (fields) => {
  writeFileSync(join(home, "receipt"), JSON.stringify({ ...receipt, ...fields }));
  const turn = invokeGoalModel(DEFAULT_ORG_MODEL, request);
  await expect(turn).rejects.toThrow("incomplete usage");
  await expect(turn).rejects.not.toBeInstanceOf(LiveModelUnavailableError);
});
it("never exposes stdout or stderr on malformed responses", async () => {
  writeFileSync(join(home, "receipt"), "private result");
  await expect(invokeGoalModel(DEFAULT_ORG_MODEL, request)).rejects.toThrow(
    /^Claude CLI did not provide a usable receipt\.$/,
  );
});
