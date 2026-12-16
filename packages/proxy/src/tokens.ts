import { type KeyObject, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import type { CapabilityClaims, IssuedRunTokens, RunCapabilityInput } from "./types.js";

export class TokenVerificationError extends Error {
  readonly code: "malformed" | "invalid_signature" | "expired" | "revoked" | "invalid_refresh";

  constructor(
    code: "malformed" | "invalid_signature" | "expired" | "revoked" | "invalid_refresh",
    message: string,
  ) {
    super(message);
    this.name = "TokenVerificationError";
    this.code = code;
  }
}

interface RefreshRecord {
  readonly spec: RunCapabilityInput;
}

const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString(
  "base64url",
);

export interface TokenAuthority {
  issueRunTokens(spec: RunCapabilityInput): IssuedRunTokens;
  verifyAccessToken(token: string): CapabilityClaims;
  refreshAccessToken(refreshToken: string): {
    readonly accessToken: string;
    readonly expiresAt: number;
  };
  revokeRun(runId: string): void;
  isRevoked(runId: string): boolean;
  exportPublicKeyPem(): string;
}

export function createTokenAuthority(options?: {
  readonly accessTtlSeconds?: number;
  readonly nowSeconds?: () => number;
  readonly keyPair?: { readonly privateKey: KeyObject; readonly publicKey: KeyObject };
}): TokenAuthority {
  const accessTtlSeconds = options?.accessTtlSeconds ?? 15 * 60;
  const nowSeconds = options?.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const { privateKey, publicKey } = options?.keyPair ?? generateKeyPairSync("ed25519");

  const revokedRuns = new Set<string>();
  const refreshTokens = new Map<string, RefreshRecord>();

  function signClaims(spec: RunCapabilityInput): { accessToken: string; expiresAt: number } {
    if (spec.authMode === "user-scoped" && !spec.userId) {
      throw new Error("user-scoped capability tokens require a userId");
    }
    const { ttlSeconds, ...baseSpec } = spec;
    const effectiveTtl =
      typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds)
        ? Math.max(15, Math.min(3600, Math.round(ttlSeconds)))
        : accessTtlSeconds;
    const iat = nowSeconds();
    const exp = iat + effectiveTtl;
    const claims: CapabilityClaims = { ...baseSpec, iat, exp };
    const payloadB64 = Buffer.from(JSON.stringify(claims)).toString("base64url");
    const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
    const signature = sign(null, Buffer.from(signingInput), privateKey).toString("base64url");
    return { accessToken: `${signingInput}.${signature}`, expiresAt: exp };
  }

  function issueRunTokens(spec: RunCapabilityInput): IssuedRunTokens {
    if (revokedRuns.has(spec.runId)) {
      throw new TokenVerificationError("revoked", `Run ${spec.runId} has been revoked`);
    }
    const { accessToken, expiresAt } = signClaims(spec);
    const refreshToken = `rt_${randomBytes(32).toString("base64url")}`;
    refreshTokens.set(refreshToken, { spec });
    return { accessToken, refreshToken, expiresAt };
  }

  function verifyAccessToken(token: string): CapabilityClaims {
    const parts = token.split(".");
    if (parts.length !== 3) {
      throw new TokenVerificationError("malformed", "Token must contain 3 dot-separated segments");
    }
    const [headerB64, payloadB64, sigB64] = parts;
    if (!headerB64 || !payloadB64 || !sigB64) {
      throw new TokenVerificationError("malformed", "Empty JWT segment");
    }

    const signingInput = `${headerB64}.${payloadB64}`;
    let validSignature = false;
    try {
      validSignature = verify(
        null,
        Buffer.from(signingInput),
        publicKey,
        Buffer.from(sigB64, "base64url"),
      );
    } catch {
      validSignature = false;
    }

    if (!validSignature) {
      throw new TokenVerificationError(
        "invalid_signature",
        "Ed25519 signature verification failed",
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    } catch {
      throw new TokenVerificationError("malformed", "Invalid JSON payload");
    }

    if (!isValidClaimsShape(parsed)) {
      throw new TokenVerificationError("malformed", "Missing required capability claims");
    }

    if (revokedRuns.has(parsed.runId)) {
      throw new TokenVerificationError("revoked", `Run ${parsed.runId} was revoked`);
    }

    if (nowSeconds() >= parsed.exp) {
      throw new TokenVerificationError("expired", "Capability access token expired");
    }

    return parsed;
  }

  function refreshAccessToken(refreshToken: string): {
    readonly accessToken: string;
    readonly expiresAt: number;
  } {
    const record = refreshTokens.get(refreshToken);
    if (!record) {
      throw new TokenVerificationError("invalid_refresh", "Unknown refresh token");
    }
    if (revokedRuns.has(record.spec.runId)) {
      refreshTokens.delete(refreshToken);
      throw new TokenVerificationError("revoked", `Run ${record.spec.runId} was revoked`);
    }
    return signClaims(record.spec);
  }

  function revokeRun(runId: string): void {
    revokedRuns.add(runId);
    for (const [token, rec] of refreshTokens.entries()) {
      if (rec.spec.runId === runId) {
        refreshTokens.delete(token);
      }
    }
  }

  function isRevoked(runId: string): boolean {
    return revokedRuns.has(runId);
  }

  function exportPublicKeyPem(): string {
    return publicKey.export({ type: "spki", format: "pem" }).toString();
  }

  return {
    issueRunTokens,
    verifyAccessToken,
    refreshAccessToken,
    revokeRun,
    isRevoked,
    exportPublicKeyPem,
  };
}

function isValidClaimsShape(value: unknown): value is CapabilityClaims {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  return (
    typeof v.runId === "string" &&
    typeof v.crewId === "string" &&
    typeof v.responsibilityId === "string" &&
    typeof v.goalId === "string" &&
    (v.authMode === "service-only" || v.authMode === "user-scoped") &&
    Array.isArray(v.allowedTools) &&
    typeof v.budgetCapUsd === "number" &&
    Number.isFinite(v.budgetCapUsd) &&
    typeof v.iat === "number" &&
    typeof v.exp === "number"
  );
}
