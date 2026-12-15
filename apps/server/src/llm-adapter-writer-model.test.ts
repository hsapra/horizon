import { describe, expect, it } from "vitest";
import { type OrgModelConfig, resolveWriterModel } from "./llm-adapter.js";

const config = (overrides: Partial<OrgModelConfig>): OrgModelConfig => ({
  provider: "anthropic",
  mode: "cli",
  monthlyCapUsd: 100,
  ...overrides,
});

describe("resolveWriterModel", () => {
  it("uses the opus alias for anthropic CLI mode", () => {
    expect(resolveWriterModel(config({ provider: "anthropic", mode: "cli" }))).toBe("opus");
  });

  it("uses the full opus id for anthropic api_key mode", () => {
    expect(resolveWriterModel(config({ provider: "anthropic", mode: "api_key" }))).toBe(
      "claude-opus-4-6",
    );
  });

  it("ignores a configured model for anthropic", () => {
    expect(resolveWriterModel(config({ provider: "anthropic", mode: "cli", model: "haiku" }))).toBe(
      "opus",
    );
  });

  it("routes openrouter to the namespaced opus id", () => {
    expect(resolveWriterModel(config({ provider: "openrouter", mode: "api_key" }))).toBe(
      "anthropic/claude-opus-4-6",
    );
  });

  it("routes openai to gpt-4.1", () => {
    expect(resolveWriterModel(config({ provider: "openai", mode: "api_key" }))).toBe("gpt-4.1");
  });

  it("honors the configured gemini model in CLI mode", () => {
    expect(
      resolveWriterModel(config({ provider: "gemini", mode: "cli", model: "gemini-custom" })),
    ).toBe("gemini-custom");
  });

  it("falls back to the default gemini CLI model when none is configured", () => {
    expect(resolveWriterModel(config({ provider: "gemini", mode: "cli" }))).toBe(
      "gemini-4-neon-high",
    );
  });

  it("uses gemini-2.5-pro for gemini api_key mode", () => {
    expect(
      resolveWriterModel(config({ provider: "gemini", mode: "api_key", model: "ignored" })),
    ).toBe("gemini-2.5-pro");
  });

  it("passes the configured model through for ollama", () => {
    expect(resolveWriterModel(config({ provider: "ollama", mode: "local", model: "llama3" }))).toBe(
      "llama3",
    );
  });

  it("returns undefined for ollama without a configured model", () => {
    expect(resolveWriterModel(config({ provider: "ollama", mode: "local" }))).toBeUndefined();
  });
});
