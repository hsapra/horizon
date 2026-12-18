import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveCliExecutable } from "./doctor.js";
import { DEFAULT_ORG_MODEL, LiveModelUnavailableError, invokeGoalModel } from "./llm-adapter.js";

// Avoid selecting a developer's machine-wide Claude ahead of a PATH-only fixture.
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return {
    ...fs,
    accessSync(path: import("node:fs").PathLike, mode?: number) {
      if (path === "/opt/homebrew/bin/claude" || path === "/usr/local/bin/claude")
        throw new Error("Absent");
      return fs.accessSync(path, mode);
    },
  };
});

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
    cliSubtype: "success",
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

it.each([".nvm/versions/node/v22/bin", ".volta/bin", ".asdf/shims"])(
  "uses the host Claude executable from %s without passing the host PATH to either child",
  async (layout) => {
    const dir = join(home, layout);
    mkdirSync(dir, { recursive: true });
    const cli = join(dir, "claude");
    renameSync(join(home, ".local", "bin", "claude"), cli);
    if (layout.startsWith(".nvm/")) {
      const script = readFileSync(cli, "utf8").replace(
        `#!${process.execPath}`,
        "#!/usr/bin/env node",
      );
      writeFileSync(cli, script);
    }
    vi.stubEnv("PATH", dir);
    expect(resolveCliExecutable("claude")).toBe(cli);
    expect(await invokeGoalModel(DEFAULT_ORG_MODEL, request)).toMatchObject({ content: "finding" });
    for (const name of ["auth", "receipt"]) {
      const call = JSON.parse(readFileSync(join(home, `${name}-call`), "utf8"));
      expect(call.env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
      expect(call.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(call.args).toContain("--restricted");
    }
  },
);

it("ignores relative, non-executable and directory entries during host lookup", () => {
  const file = "horizon-test-lookup";
  const bin = join(home, ".local", "bin");
  writeFileSync(join(home, file), "", { mode: 0o700 });
  writeFileSync(join(bin, file), "", { mode: 0o600 });
  mkdirSync(join(home, "directory", file), { recursive: true });
  const local = join(home, "node_modules", ".bin");
  mkdirSync(local, { recursive: true });
  writeFileSync(join(local, file), "", { mode: 0o700 });
  vi.stubEnv(
    "PATH",
    ["", relative(process.cwd(), home), local, join(home, "directory")].join(delimiter),
  );
  expect(() => resolveCliExecutable(file)).toThrow("Cannot find an executable");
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
      stopReason: "max_tokens",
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
    cliSubtype: "success",
    cliError: true,
    content: "",
    actualCostUsd: 9.999999,
    inputTokens: 11,
    outputTokens: 8,
    toolError: expect.stringContaining("did not complete"),
  });
});
it("records internal CLI turns on a billed error even when the subtype says success", async () => {
  const uuid = "12345678-90ab-4cde-8123-456789abcdef";
  writeFileSync(
    join(home, "receipt"),
    JSON.stringify({
      ...receipt,
      type: "result",
      uuid,
      result: "private diagnostic",
      errors: ["private detail"],
      is_error: true,
      stop_reason: "stop_sequence",
      num_turns: 4,
      duration_ms: 55239,
      duration_api_ms: 55204,
      total_cost_usd: 0.0914124,
      usage: { input_tokens: 8, output_tokens: 8192 },
    }),
  );
  const response = await invokeGoalModel(DEFAULT_ORG_MODEL, request);
  expect(response).toEqual({
    evidenceRef: `sha256:${createHash("sha256").update(uuid).digest("hex")}`,
    cliSubtype: "success",
    cliError: true,
    stopReason: "stop_sequence",
    cliTurns: 4,
    durationMs: 55239,
    apiDurationMs: 55204,
    actualCostUsd: 0.0914124,
    inputTokens: 8,
    outputTokens: 8192,
    content: "",
    toolError: expect.stringContaining("did not complete"),
  });
  expect(JSON.stringify(response)).not.toContain("private");
});
it.each([
  { stop_reason: "private" },
  { subtype: "private" },
  { is_error: 0 },
  { num_turns: -1 },
  { duration_ms: Number.MAX_SAFE_INTEGER + 1 },
  { duration_api_ms: "private" },
])("withholds malformed decisions but keeps verified spending %j", async (fields) => {
  writeFileSync(join(home, "receipt"), JSON.stringify({ ...receipt, ...fields }));
  const response = await invokeGoalModel(DEFAULT_ORG_MODEL, request);
  expect(response).toMatchObject({
    content: "",
    actualCostUsd: 0.12,
    toolError: expect.any(String),
  });
  expect(JSON.stringify(response)).not.toMatch(/private|durationMs|apiDurationMs|cliTurns/);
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
