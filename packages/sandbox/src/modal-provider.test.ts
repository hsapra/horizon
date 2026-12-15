import { describe, expect, it } from "vitest";
import { createModalProvider } from "./modal-provider.js";

describe("modal provider baseUrl validation", () => {
  const modal = createModalProvider(fetch);
  const secret = { tokenSecret: "as-secret-456" };

  it("rejects cleartext http to a non-loopback host", () => {
    const errors = modal.validateConfig({ ...secret, baseUrl: "http://evil.example" });
    expect(errors.some((e) => e.includes("https"))).toBe(true);
  });

  it("rejects loopback lookalike hostnames over http", () => {
    const errors = modal.validateConfig({ ...secret, baseUrl: "http://localhost.evil.example" });
    expect(errors.some((e) => e.includes("https"))).toBe(true);
  });

  it("rejects non-URL strings", () => {
    expect(modal.validateConfig({ ...secret, baseUrl: "not a url" })).toContain(
      "baseUrl must be a valid URL",
    );
  });

  it("rejects non-http(s) schemes", () => {
    const errors = modal.validateConfig({ ...secret, baseUrl: "ftp://example.com" });
    expect(errors.length).toBeGreaterThan(0);
  });

  it("accepts https URLs", () => {
    expect(modal.validateConfig({ ...secret, baseUrl: "https://api.example.com/v1" })).toEqual([]);
  });

  it("accepts http only for loopback hosts", () => {
    for (const baseUrl of ["http://localhost:8080", "http://127.0.0.1:9000", "http://[::1]:9000"]) {
      expect(modal.validateConfig({ ...secret, baseUrl })).toEqual([]);
    }
  });
});
