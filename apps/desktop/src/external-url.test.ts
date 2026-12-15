import { describe, expect, it } from "vitest";
import { isSafeExternalUrl } from "./external-url";

describe("isSafeExternalUrl", () => {
  it("allows http and https", () => {
    expect(isSafeExternalUrl("http://example.com")).toBe(true);
    expect(isSafeExternalUrl("https://example.com/path?q=1")).toBe(true);
  });

  it("accepts mixed-case schemes", () => {
    expect(isSafeExternalUrl("HTTPS://example.com")).toBe(true);
    expect(isSafeExternalUrl("HtTp://example.com")).toBe(true);
  });

  it("rejects non-web schemes", () => {
    expect(isSafeExternalUrl("file:///etc/hosts")).toBe(false);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("data:text/html,hi")).toBe(false);
    expect(isSafeExternalUrl("myapp://open")).toBe(false);
  });

  it("rejects empty and malformed input", () => {
    expect(isSafeExternalUrl("")).toBe(false);
    expect(isSafeExternalUrl("not a url")).toBe(false);
    expect(isSafeExternalUrl("//example.com")).toBe(false);
  });
});
