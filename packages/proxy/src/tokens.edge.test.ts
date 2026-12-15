import { describe, expect, it } from "vitest";
import { TokenVerificationError, createTokenAuthority } from "./tokens.js";
import type { RunCapabilityInput } from "./types.js";

const spec = {
  runId: "run-1",
  authMode: "user-scoped",
  userId: "user-1",
} as unknown as RunCapabilityInput;

describe("token authority edge cases", () => {
  it("rejects malformed access tokens", () => {
    const authority = createTokenAuthority();
    for (const token of ["", "abc", "a.b", "a.b.c.d", "..."]) {
      expect(() => authority.verifyAccessToken(token)).toThrow(TokenVerificationError);
    }
  });

  it("rejects a token signed by a different authority", () => {
    const issuer = createTokenAuthority();
    const other = createTokenAuthority();
    const { accessToken } = issuer.issueRunTokens(spec);
    expect(() => other.verifyAccessToken(accessToken)).toThrow(TokenVerificationError);
  });

  it("rejects a token whose payload was tampered with", () => {
    const authority = createTokenAuthority();
    const { accessToken } = authority.issueRunTokens(spec);
    const [header, , signature] = accessToken.split(".");
    const payload = Buffer.from(JSON.stringify({ runId: "evil" })).toString("base64url");
    expect(() => authority.verifyAccessToken(`${header}.${payload}.${signature}`)).toThrow(
      TokenVerificationError,
    );
  });

  it("rejects expired access tokens", () => {
    let now = 1000;
    const authority = createTokenAuthority({ accessTtlSeconds: 10, nowSeconds: () => now });
    const { accessToken } = authority.issueRunTokens(spec);
    now = 1011;
    expect(() => authority.verifyAccessToken(accessToken)).toThrow(TokenVerificationError);
  });

  it("rejects unknown refresh tokens", () => {
    const authority = createTokenAuthority();
    expect(() => authority.refreshAccessToken("nope")).toThrow(TokenVerificationError);
  });

  it("requires a userId for user-scoped tokens", () => {
    const authority = createTokenAuthority();
    const bad = { runId: "r", authMode: "user-scoped" } as unknown as RunCapabilityInput;
    expect(() => authority.issueRunTokens(bad)).toThrow(/userId/);
  });

  it("reports unknown runs as not revoked and rejects revoked runs", () => {
    const authority = createTokenAuthority();
    expect(authority.isRevoked("never-seen")).toBe(false);
    const { accessToken } = authority.issueRunTokens(spec);
    authority.revokeRun("run-1");
    expect(authority.isRevoked("run-1")).toBe(true);
    expect(() => authority.verifyAccessToken(accessToken)).toThrow(TokenVerificationError);
  });
});
