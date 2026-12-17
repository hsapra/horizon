import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialWorkbenchState } from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { createOrgWiki } from "@horizon/wiki";
import { expect, it, vi } from "vitest";
import { openClaudeToolBridge } from "./claude-tool-bridge.js";
import { executeCrewRun } from "./crew-runner.js";
import { LEAD_STEP_JSON_SCHEMA } from "./llm-adapter.js";
import { buildNativeTools } from "./native-tools.js";
import { createEncryptedHostVault } from "./vault.js";

it("acknowledges one request, rejects a second without losing the accepted action and closes the endpoint", async () => {
  const tools = buildNativeTools(
    [{ name: "sandbox.status", description: "Inspect sandbox" }],
    LEAD_STEP_JSON_SCHEMA,
  );
  const bridge = await openClaudeToolBridge(tools);
  const config = JSON.parse(bridge.args[bridge.args.indexOf("--mcp-config") + 1] ?? "");
  const url = config.mcpServers.horizon.url;
  const authorization = `Bearer ${bridge.env.HORIZON_TURN_TOKEN}`;
  const call = (headers: Record<string, string>) =>
    fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "sandbox__status", arguments: { args: {} } },
      }),
    });
  try {
    expect(bridge.args.join(" ")).not.toContain(bridge.env.HORIZON_TURN_TOKEN);
    expect((await call({ authorization: "Bearer another-turn" })).status).toBe(403);
    expect((await call({ authorization, origin: "https://untrusted.example" })).status).toBe(403);
    expect(bridge.action()).toBeUndefined();
    await call({ authorization });
    expect(JSON.parse(bridge.action() ?? "{}")).toMatchObject({ tool: "sandbox.status" });
    const second = await call({ authorization });
    expect(await second.json()).toMatchObject({ result: { isError: true } });
    expect(JSON.parse(bridge.action() ?? "{}")).toMatchObject({ tool: "sandbox.status" });
  } finally {
    bridge.close();
  }
  await expect(call({ authorization })).rejects.toThrow();
});

// A stand-in CLI speaks real MCP over loopback. It has no workspace or connector
// implementation. Only Horizon can produce the observation on the second turn.
it("runs a CLI tool once through the host, preserves metering and keeps a blocked finish blocked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "horizon-cli-test-"));
  try {
    const bin = join(dir, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "claude"),
      `#!/usr/bin/env node
const options = process.argv;
const assert = require("node:assert/strict");
const prompt = require("node:fs").readFileSync(0, "utf8");
assert(options.includes("--strict-mcp-config"));
assert(!options.includes("--json-schema"));
assert.equal(options[options.indexOf("--max-turns")+1], "1");
const {url,headers} = JSON.parse(options[options.indexOf("--mcp-config")+1]).mcpServers.horizon;
headers.Authorization = headers.Authorization.replace('$' + '{HORIZON_TURN_TOKEN}',process.env.HORIZON_TURN_TOKEN);
const rpc = async (method,params) => {
  const res = await fetch(url,{method:"POST",headers,body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
  return (await res.json()).result;
};
(async () => {
  const {tools} = await rpc("tools/list");
  assert(tools.some(t => t.name === "workspace__listFiles"));
  const done = prompt.includes("Tool result (workspace.listFiles)");
  const result = await rpc("tools/call",done ?
    {name:"finish",arguments:{status:"blocked",summary:"Missing source snapshot."}} :
    {name:"workspace__listFiles",arguments:{args:{},reason:"Locate source snapshot"}});
  assert(!result.isError);
  console.log(JSON.stringify({subtype:"error_max_turns",is_error:true,stop_reason:"tool_use",total_cost_usd:0.02}));
  process.exitCode=1;
})();
`,
      { mode: 0o700 },
    );
    vi.stubEnv("HOME", dir);
    const crew = createInitialWorkbenchState().crews[0];
    if (!crew) throw new Error("Missing crew fixture");
    const result = await executeCrewRun({
      runId: "native-mcp",
      crew,
      assignee: { name: "Alex", role: "Admin" },
      dataDir: dir,
      store: createRuntimeStore(),
      wiki: createOrgWiki(join(dir, "wiki")),
      secretVault: createEncryptedHostVault(dir),
      mcpServers: [],
      pendingWrites: new Map(),
      orgModel: { mode: "cli", provider: "anthropic", monthlyCapUsd: 50 },
      allowLiveCli: true,
      fetchImpl: async () => {
        throw new Error("Unexpected provider call");
      },
      nowMs: Date.now,
      maxSteps: 3,
    });
    expect(result.session.events.filter((e) => e.kind === "tool_call").map((e) => e.tool)).toEqual([
      "workspace.listFiles",
    ]);
    expect(result.status).toBe("blocked");
    expect(result.session.outcome?.passed).toBe(false);
    expect(result.costUsd).toBeCloseTo(0.04);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { force: true, recursive: true });
  }
});
