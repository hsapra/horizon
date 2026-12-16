import { describe, expect, it } from "vitest";
import { shouldCollapseCode, shouldTruncateText } from "./ExpandableText";

describe("shouldTruncateText", () => {
  it("returns false for empty or short single-line text", () => {
    expect(shouldTruncateText("")).toBe(false);
    expect(shouldTruncateText("   \n  ")).toBe(false);
    expect(shouldTruncateText("Short status update.", 2)).toBe(false);
    expect(shouldTruncateText("A normal sentence under the default threshold.", 3)).toBe(false);
  });

  it("returns true when character length exceeds the line-based threshold", () => {
    const medium = "a".repeat(150);
    expect(shouldTruncateText(medium, 2)).toBe(true);
    expect(shouldTruncateText(medium, 3)).toBe(false);

    const long = "b".repeat(260);
    expect(shouldTruncateText(long, 3)).toBe(true);
    expect(shouldTruncateText(long, 4)).toBe(false);
  });

  it("returns true when explicit newline count exceeds maxLines", () => {
    expect(shouldTruncateText("line 1\nline 2", 2)).toBe(false);
    expect(shouldTruncateText("line 1\nline 2\nline 3", 2)).toBe(true);
    expect(shouldTruncateText("line 1\nline 2\nline 3\nline 4", 3)).toBe(true);
  });

  it("respects custom maxChars overrides", () => {
    expect(shouldTruncateText("1234567890", 3, 20)).toBe(false);
    expect(shouldTruncateText("1234567890", 3, 5)).toBe(true);
  });
});

describe("shouldCollapseCode", () => {
  it("counts lines accurately including CRLF normalization", () => {
    expect(shouldCollapseCode("a\r\nb\r\nc", 18, 1_400)).toEqual({
      collapsible: false,
      lineCount: 3,
    });
    expect(shouldCollapseCode("", 18, 1_400)).toEqual({
      collapsible: false,
      lineCount: 0,
    });
  });

  it("marks long outputs as collapsible by line count or char length", () => {
    const manyLines = Array.from({ length: 24 }, (_, i) => `line ${i + 1}`).join("\n");
    expect(shouldCollapseCode(manyLines, 18, 1_400)).toEqual({
      collapsible: true,
      lineCount: 24,
    });

    const singleHugeLine = "x".repeat(1_600);
    expect(shouldCollapseCode(singleHugeLine, 18, 1_400)).toEqual({
      collapsible: true,
      lineCount: 1,
    });
  });
});
