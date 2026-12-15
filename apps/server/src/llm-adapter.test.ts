import { describe, expect, it } from "vitest";
import { type OrgModelConfig, boundJsonValue, resolveFleetModels } from "./llm-adapter.js";

const config = (overrides: Partial<OrgModelConfig>): OrgModelConfig => ({
  provider: "anthropic",
  mode: "cli",
  monthlyCapUsd: 100,
  ...overrides,
});

describe("resolveFleetModels", () => {
  it("defaults to the balanced tier", () => {
    expect(resolveFleetModels(config({}))).toEqual({
      lead: "sonnet",
      specialist: "sonnet",
      fast: "haiku",
    });
  });

  it("routes anthropic CLI aliases per tier", () => {
    const cli = config({ provider: "anthropic", mode: "cli" });
    expect(resolveFleetModels(cli, "frontier")).toEqual({
      lead: "opus",
      specialist: "sonnet",
      fast: "haiku",
    });
    expect(resolveFleetModels(cli, "economy")).toEqual({
      lead: "sonnet",
      specialist: "haiku",
      fast: "haiku",
    });
  });

  it("uses full model ids for anthropic api_key mode", () => {
    const api = config({ provider: "anthropic", mode: "api_key" });
    expect(resolveFleetModels(api, "frontier")).toEqual({
      lead: "claude-opus-4-6",
      specialist: "claude-sonnet-4-6",
      fast: "claude-haiku-4-5",
    });
  });

  it("routes openai models per tier", () => {
    const openai = config({ provider: "openai", mode: "api_key" });
    expect(resolveFleetModels(openai, "frontier")).toEqual({
      lead: "gpt-4.1",
      specialist: "gpt-4.1",
      fast: "gpt-4o-mini",
    });
    expect(resolveFleetModels(openai, "balanced")).toEqual({
      lead: "gpt-4.1",
      specialist: "gpt-4o",
      fast: "gpt-4o-mini",
    });
    expect(resolveFleetModels(openai, "economy")).toEqual({
      lead: "gpt-4o",
      specialist: "gpt-4o-mini",
      fast: "gpt-4o-mini",
    });
  });

  it("routes gemini api_key models per tier", () => {
    const gemini = config({ provider: "gemini", mode: "api_key" });
    expect(resolveFleetModels(gemini, "frontier")).toEqual({
      lead: "gemini-2.5-pro",
      specialist: "gemini-2.5-pro",
      fast: "gemini-2.5-flash",
    });
    expect(resolveFleetModels(gemini, "balanced")).toEqual({
      lead: "gemini-2.5-pro",
      specialist: "gemini-2.5-flash",
      fast: "gemini-2.5-flash",
    });
    expect(resolveFleetModels(gemini, "economy").lead).toBe("gemini-2.5-flash");
  });

  it("lets a selected gemini CLI model override the lead", () => {
    const gemini = config({ provider: "gemini", mode: "cli", model: " custom-model " });
    expect(resolveFleetModels(gemini, "frontier").lead).toBe("custom-model");
    expect(resolveFleetModels(config({ provider: "gemini", mode: "cli" }), "frontier")).toEqual({
      lead: "gemini-4-neon-high",
      specialist: "gemini-4-carbon-medium",
      fast: "gemini-4-hydrogen-low",
    });
  });

  it("routes openrouter to anthropic-prefixed models", () => {
    const router = config({ provider: "openrouter", mode: "api_key" });
    expect(resolveFleetModels(router, "frontier").lead).toBe("anthropic/claude-opus-4-6");
    expect(resolveFleetModels(router, "economy")).toEqual({
      lead: "anthropic/claude-sonnet-4-6",
      specialist: "anthropic/claude-haiku-4-5",
      fast: "anthropic/claude-haiku-4-5",
    });
  });

  it("uses one model for every role with ollama", () => {
    expect(resolveFleetModels(config({ provider: "ollama", mode: "local" }))).toEqual({
      lead: "qwen2.5-coder:14b",
      specialist: "qwen2.5-coder:14b",
      fast: "qwen2.5-coder:14b",
    });
    expect(
      resolveFleetModels(config({ provider: "ollama", mode: "local", model: "llama3" })),
    ).toEqual({ lead: "llama3", specialist: "llama3", fast: "llama3" });
  });
});

describe("boundJsonValue", () => {
  it("passes through primitives", () => {
    expect(boundJsonValue(null)).toBeNull();
    expect(boundJsonValue(true)).toBe(true);
    expect(boundJsonValue(42)).toBe(42);
    expect(boundJsonValue("short")).toBe("short");
  });

  it("trims long strings and reports how many chars were omitted", () => {
    const bounded = boundJsonValue("x".repeat(15), 30, 10);
    expect(bounded).toBe(`${"x".repeat(10)}… (5 chars omitted)`);
  });

  it("caps large arrays with totalCount and a truncated flag", () => {
    const bounded = boundJsonValue([1, 2, 3, 4, 5], 3);
    expect(bounded).toEqual({ items: [1, 2, 3], totalCount: 5, truncated: true });
  });

  it("returns small arrays unchanged", () => {
    expect(boundJsonValue([1, 2], 3)).toEqual([1, 2]);
  });

  it("bounds values inside nested objects", () => {
    const bounded = boundJsonValue({ list: [1, 2, 3], name: "ok" }, 2);
    expect(bounded).toEqual({
      list: { items: [1, 2], totalCount: 3, truncated: true },
      name: "ok",
    });
  });

  it("replaces structures nested deeper than five levels", () => {
    const deep = { a: { a: { a: { a: { a: { a: 1 } } } } } };
    expect(boundJsonValue(deep)).toEqual({ a: { a: { a: { a: { a: "[nested]" } } } } });
  });

  it("stringifies unsupported values", () => {
    expect(boundJsonValue(undefined)).toBe("undefined");
  });
});
