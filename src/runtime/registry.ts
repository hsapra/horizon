import { CAPABILITY_EFFECT_CLASSES } from "../core/types.js";
import type { CapabilityDefinition, CapabilityMetadata, GatewayResult } from "./types.js";

function registryKey(id: string, version: string): string {
  return `${id}@${version}`;
}

export type CapabilityRegistry = {
  readonly register: <TInput, TOutput>(
    definition: CapabilityDefinition<TInput, TOutput>,
  ) => GatewayResult<CapabilityMetadata>;
  readonly resolve: (id: string, version: string) => GatewayResult<CapabilityDefinition>;
  readonly listMetadata: () => readonly CapabilityMetadata[];
  readonly hasCapabilityId: (id: string) => boolean;
};

export function createCapabilityRegistry(): CapabilityRegistry {
  const definitions = new Map<string, CapabilityDefinition>();
  const versionsById = new Map<string, Set<string>>();

  function register<TInput, TOutput>(
    definition: CapabilityDefinition<TInput, TOutput>,
  ): GatewayResult<CapabilityMetadata> {
    const id = definition.id.trim();
    const version = definition.version.trim();
    if (!id || !version) {
      return {
        ok: false,
        error: { code: "INVALID_INPUT", message: "Capability id and version must be non-empty." },
      };
    }
    if (!(CAPABILITY_EFFECT_CLASSES as readonly string[]).includes(definition.effectClass)) {
      return {
        ok: false,
        error: {
          code: "INVALID_INPUT",
          message: `Invalid capability effectClass "${String(definition.effectClass)}".`,
        },
      };
    }

    const key = registryKey(id, version);
    if (definitions.has(key)) {
      return {
        ok: false,
        error: {
          code: "ALREADY_EXISTS",
          message: `Capability "${id}" version "${version}" is already registered and immutable.`,
        },
      };
    }

    const frozenDef: CapabilityDefinition = Object.freeze({
      ...definition,
      id,
      version,
      retryPolicy: Object.freeze({ ...definition.retryPolicy }),
      implementation: Object.freeze({ ...definition.implementation }),
    }) as CapabilityDefinition;

    definitions.set(key, frozenDef);
    let versions = versionsById.get(id);
    if (!versions) {
      versions = new Set();
      versionsById.set(id, versions);
    }
    versions.add(version);

    return {
      ok: true,
      value: Object.freeze({
        id: frozenDef.id,
        version: frozenDef.version,
        effectClass: frozenDef.effectClass,
        retryPolicy: frozenDef.retryPolicy,
      }),
    };
  }

  function resolve(id: string, version: string): GatewayResult<CapabilityDefinition> {
    const cleanId = id.trim();
    const cleanVersion = version.trim();
    const key = registryKey(cleanId, cleanVersion);
    const found = definitions.get(key);
    if (found) {
      return { ok: true, value: found };
    }
    if (versionsById.has(cleanId)) {
      return {
        ok: false,
        error: {
          code: "CAPABILITY_VERSION_MISMATCH",
          message: `Capability "${cleanId}" has no registered version "${cleanVersion}".`,
        },
      };
    }
    return {
      ok: false,
      error: {
        code: "CAPABILITY_NOT_FOUND",
        message: `Capability "${cleanId}" is not registered.`,
      },
    };
  }

  function listMetadata(): readonly CapabilityMetadata[] {
    return [...definitions.values()].map((def) =>
      Object.freeze({
        id: def.id,
        version: def.version,
        effectClass: def.effectClass,
        retryPolicy: def.retryPolicy,
      }),
    );
  }

  function hasCapabilityId(id: string): boolean {
    return versionsById.has(id.trim());
  }

  return { register, resolve, listMetadata, hasCapabilityId };
}
