import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openClaudeToolBridge } from "./claude-tool-bridge.js";
import { invokeOrgModel } from "./llm-adapter.js";
import { buildNativeTools } from "./native-tools.js";

const finishSchema = { properties: { status: { type: "string" }, summary: { type: "string" } } };

it("binds requests to one turn, rejects ambiguous dispatch and closes the endpoint", async () => {
  const tools = buildNativeTools(
    [{ name: "sandbox.status", description: "Inspect sandbox" }],
    finishSchema,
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
    await call({ authorization });
    expect(bridge.action()).toBeUndefined();
  } finally {
    bridge.close();
  }
  await expect(call({ authorization })).rejects.toThrow();
});

it("meters native CLI requests and preserves a blocked finish", async () => {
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
    const tools = buildNativeTools(
      [{ name: "workspace.listFiles", description: "List files" }],
      finishSchema,
    );
    const turn = (content: string) =>
      invokeOrgModel(
        { mode: "cli", provider: "anthropic", monthlyCapUsd: 50 },
        { model: "default", estimatedMaxCostUsd: 1, messages: [{ role: "user", content }] },
        { allowLiveCli: true, nativeTools: tools },
      );
    const request = await turn("Locate the source snapshot.");
    expect(JSON.parse(request.content)).toMatchObject({
      type: "tool_call",
      tool: "workspace.listFiles",
    });
    const finish = await turn("Tool result (workspace.listFiles): []");
    expect(JSON.parse(finish.content)).toMatchObject({
      type: "final",
      status: "blocked",
      summary: "Missing source snapshot.",
    });
    expect(request.actualCostUsd + finish.actualCostUsd).toBeCloseTo(0.04);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { force: true, recursive: true });
  }
});
