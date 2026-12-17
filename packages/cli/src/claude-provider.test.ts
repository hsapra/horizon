import { describe, expect, it } from "vitest";
import { buildLocalClaudeCliArgs } from "./claude-provider.js";

describe("callLocalClaudeCli provider boundary", () => {
  it("isolates host-managed Claude CLI turns with --strict-mcp-config and no --mcp-config", () => {
    const args = buildLocalClaudeCliArgs({
      model: "sonnet",
      estimatedMaxCostUsd: 0.01,
      messages: [{ role: "user", content: "Generate crew config." }],
    });

    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--mcp-config");

    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe("");

    const settingSourcesIdx = args.indexOf("--setting-sources");
    expect(settingSourcesIdx).toBeGreaterThan(-1);
    expect(args[settingSourcesIdx + 1]).toBe("");

    const modelIdx = args.indexOf("--model");
    expect(modelIdx).toBeGreaterThan(-1);
    expect(args[modelIdx + 1]).toBe("sonnet");
  });

  it("omits --model when request.model is default", () => {
    const args = buildLocalClaudeCliArgs({
      model: "default",
      estimatedMaxCostUsd: 0.01,
      messages: [{ role: "user", content: "Hello." }],
    });

    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--model");
  });
});
