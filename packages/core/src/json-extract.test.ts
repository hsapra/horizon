import { describe, expect, it } from "vitest";
import { extractJsonObjectString } from "./index.js";

describe("extractJsonObjectString", () => {
  it("slices a plain object out of surrounding prose", () => {
    expect(extractJsonObjectString('Here: {"a":1} done')).toBe('{"a":1}');
  });

  it("strips a ```json fence only when stripFence is set", () => {
    const raw = 'text {x}\n```json\n{"a":1}\n```\ntail }';
    expect(extractJsonObjectString(raw, { stripFence: true })).toBe('{"a":1}');
    expect(extractJsonObjectString(raw)).toBe('{x}\n```json\n{"a":1}\n```\ntail }');
  });

  it("handles a bare ``` fence", () => {
    expect(extractJsonObjectString('```\n{"a":1}\n```', { stripFence: true })).toBe('{"a":1}');
  });

  it("returns null when there are no braces", () => {
    expect(extractJsonObjectString("no json here")).toBeNull();
    expect(extractJsonObjectString("")).toBeNull();
  });

  it("returns null when braces are reversed or a single brace", () => {
    expect(extractJsonObjectString("} {")).toBeNull();
    expect(extractJsonObjectString("{")).toBeNull();
    expect(extractJsonObjectString("{}")).toBe("{}");
  });

  it("does not slice arrays without braces", () => {
    expect(extractJsonObjectString("[1,2,3]")).toBeNull();
  });

  it("slices the outer span of an array containing objects", () => {
    expect(extractJsonObjectString('[{"a":1},{"b":2}]')).toBe('{"a":1},{"b":2}');
  });

  it("keeps nested braces intact", () => {
    const raw = 'x {"a":{"b":{"c":1}}} y';
    expect(extractJsonObjectString(raw)).toBe('{"a":{"b":{"c":1}}}');
  });

  it("returns malformed content unvalidated", () => {
    expect(extractJsonObjectString("{not json}")).toBe("{not json}");
  });
});
