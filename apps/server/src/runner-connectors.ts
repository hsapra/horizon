import type { RpcToolDefinition } from "@horizon/proxy";
import type { EncryptedHostVault } from "./vault.js";

export function companyConnectorVaultKey(connectorId: string): string {
  return connectorId.trim();
}

export function personalConnectorVaultKey(userId: string, connectorId: string): string {
  return `personal:${userId.trim()}:${connectorId.trim()}`;
}

export function resolveScopedConnectorSecret(
  secretVault: EncryptedHostVault,
  connectorId: string,
  userId: string,
  isPrivate = true,
): string | undefined {
  const connector = connectorId.trim();
  if (!connector) return undefined;
  if (!isPrivate) {
    return secretVault.getNamed(companyConnectorVaultKey(connector));
  }
  const owner = userId.trim();
  if (!owner) return undefined;
  return (
    secretVault.getNamed(personalConnectorVaultKey(owner, connector)) ??
    secretVault.getNamed(companyConnectorVaultKey(connector))
  );
}

// The goal runtime authorizes the tool and fixes its source before this read.
// Shared goals use company credentials only; private goals prefer personal then company.
export async function invokeLiveTool(params: {
  readonly def: RpcToolDefinition;
  readonly runId: string;
  readonly crewId: string;
  readonly args: Record<string, unknown>;
  readonly secretVault: EncryptedHostVault;
  readonly nowSec: number;
  readonly userId: string;
  readonly isPrivate?: boolean;
}) {
  const { def, crewId, runId, userId, nowSec, args, isPrivate = true } = params;
  if (def.effect !== "read") return { ok: false } as const;
  const secret = resolveScopedConnectorSecret(params.secretVault, def.connector, userId, isPrivate);
  if (!secret) return { ok: false } as const;
  try {
    const result = await def.handler({
      claims: {
        runId,
        crewId,
        goalId: crewId,
        responsibilityId: def.name,
        authMode: isPrivate ? "user-scoped" : "service-only",
        ...(isPrivate ? { userId } : {}),
        allowedTools: [def.name],
        budgetCapUsd: 0,
        iat: nowSec,
        exp: nowSec + 300,
      },
      injectedSecret: secret,
      args,
    });
    return { ok: true, result } as const;
  } catch {
    return { ok: false } as const;
  }
}
