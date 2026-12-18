import type { RpcToolDefinition } from "@horizon/proxy";
import type { EncryptedHostVault } from "./vault.js";

export function resolveScopedConnectorSecret(
  secretVault: EncryptedHostVault,
  connectorId: string,
  userId: string,
): string | undefined {
  const owner = userId.trim();
  return owner ? secretVault.getNamed(`personal:${owner}:${connectorId}`) : undefined;
}

// The goal runtime authorizes the tool and fixes its source before this read.
// Use only the owner's current credential, even for shared connector definitions.
export async function invokeLiveTool(params: {
  readonly def: RpcToolDefinition;
  readonly runId: string;
  readonly crewId: string;
  readonly args: Record<string, unknown>;
  readonly secretVault: EncryptedHostVault;
  readonly nowSec: number;
  readonly userId: string;
}) {
  const { def, crewId, runId, userId, nowSec, args } = params;
  if (def.effect !== "read") return { ok: false } as const;
  const secret = resolveScopedConnectorSecret(params.secretVault, def.connector, userId);
  if (!secret) return { ok: false } as const;
  try {
    const result = await def.handler({
      claims: {
        runId,
        crewId,
        goalId: crewId,
        responsibilityId: def.name,
        authMode: "user-scoped",
        userId,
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
