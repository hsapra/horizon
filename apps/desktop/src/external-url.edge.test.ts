import { describe, expect, it } from "vitest";
import { isSafeExternalUrl } from "./external-url";

describe("isSafeExternalUrl edge cases", () => {
  it("rejects empty and whitespace-only input", () => {
    expect(isSafeExternalUrl("")).toBe(false);
    expect(isSafeExternalUrl("   ")).toBe(false);
  });

  it("rejects relative and protocol-relative URLs", () => {
    expect(isSafeExternalUrl("//example.com")).toBe(false);
    expect(isSafeExternalUrl("/etc/passwd")).toBe(false);
    expect(isSafeExternalUrl("example.com")).toBe(false);
  });

  it("rejects web schemes that have no host", () => {
    expect(isSafeExternalUrl("http:")).toBe(false);
    expect(isSafeExternalUrl("https://")).toBe(false);
  });

  it("rejects other schemes", () => {
    for (const url of [
      "ftp://example.com",
      "mailto:a@example.com",
      "vbscript:msgbox(1)",
      "ws://example.com",
      "about:blank",
      "blob:https://example.com/id",
    ]) {
      expect(isSafeExternalUrl(url)).toBe(false);
    }
  });

  it("rejects look-alike schemes", () => {
    expect(isSafeExternalUrl("httpx://example.com")).toBe(false);
    expect(isSafeExternalUrl("http+evil://example.com")).toBe(false);
  });
});
