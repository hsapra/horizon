import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface PersistentOwnerState {
  readonly entityKey: string;
  readonly ownerRole: string;
  readonly ownerMode: "coder" | "read_only" | "manager";
  readonly workItemId?: string;
  readonly lastRevisionFingerprint?: string;
  readonly lastOutcomeSummary: string;
  /** Latest verification failure findings for this owner to resolve on resume. */
  readonly pendingVerificationFindings: readonly string[];
  /** Bounded chronological log of owner progress checkpoints so resumed context picks up immediately. */
  readonly checkpoints: readonly {
    readonly at: string;
    readonly role: string;
    readonly summary: string;
    readonly revisionFingerprint?: string;
  }[];
  readonly updatedAt: string;
}

function slugifyEntityKey(entityKey: string): string {
  return entityKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
}

function ownerStatePath(crewDir: string, entityKey: string): string {
  return join(crewDir, "entities", `${slugifyEntityKey(entityKey)}.owner.json`);
}

export function readPersistentOwnerState(
  crewDir: string,
  entityKey: string,
): PersistentOwnerState | null {
  if (!entityKey.trim()) {
    return null;
  }
  const file = ownerStatePath(crewDir, entityKey);
  if (!existsSync(file)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(file, "utf8")) as PersistentOwnerState;
  } catch {
    return null;
  }
}

export function savePersistentOwnerCheckpoint(
  crewDir: string,
  input: {
    readonly entityKey: string;
    readonly ownerRole: string;
    readonly ownerMode: "coder" | "read_only" | "manager";
    readonly workItemId?: string;
    readonly revisionFingerprint?: string;
    readonly summary: string;
    readonly clearVerificationFindings?: boolean;
    readonly nowMs: number;
  },
): PersistentOwnerState {
  const prev = readPersistentOwnerState(crewDir, input.entityKey);
  const nowIso = new Date(input.nowMs).toISOString();
  const next: PersistentOwnerState = {
    entityKey: input.entityKey,
    ownerRole: input.ownerRole,
    ownerMode: input.ownerMode,
    ...(input.workItemId
      ? { workItemId: input.workItemId }
      : prev?.workItemId
        ? { workItemId: prev.workItemId }
        : {}),
    ...(input.revisionFingerprint
      ? { lastRevisionFingerprint: input.revisionFingerprint }
      : prev?.lastRevisionFingerprint
        ? { lastRevisionFingerprint: prev.lastRevisionFingerprint }
        : {}),
    lastOutcomeSummary: input.summary.slice(0, 4_000),
    pendingVerificationFindings: input.clearVerificationFindings
      ? []
      : (prev?.pendingVerificationFindings ?? []),
    checkpoints: [
      ...(prev?.checkpoints ?? []),
      {
        at: nowIso,
        role: input.ownerRole,
        summary: input.summary.slice(0, 1_600),
        ...(input.revisionFingerprint ? { revisionFingerprint: input.revisionFingerprint } : {}),
      },
    ].slice(-8),
    updatedAt: nowIso,
  };
  const dir = join(crewDir, "entities");
  mkdirSync(dir, { recursive: true });
  writeFileSync(ownerStatePath(crewDir, input.entityKey), JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function recordOwnerVerificationFeedback(
  crewDir: string,
  input: {
    readonly entityKey: string;
    readonly verdict: "pass" | "fail";
    readonly verifierRole: string;
    readonly findingsSummary: string;
    readonly revisionFingerprint?: string;
    readonly nowMs: number;
  },
): PersistentOwnerState | null {
  const prev = readPersistentOwnerState(crewDir, input.entityKey);
  const nowIso = new Date(input.nowMs).toISOString();
  const next: PersistentOwnerState = {
    entityKey: input.entityKey,
    ownerRole: prev?.ownerRole ?? "Deliverable Owner",
    ownerMode: prev?.ownerMode ?? "coder",
    ...(prev?.workItemId ? { workItemId: prev.workItemId } : {}),
    ...(input.revisionFingerprint
      ? { lastRevisionFingerprint: input.revisionFingerprint }
      : prev?.lastRevisionFingerprint
        ? { lastRevisionFingerprint: prev.lastRevisionFingerprint }
        : {}),
    lastOutcomeSummary: prev?.lastOutcomeSummary ?? "",
    pendingVerificationFindings:
      input.verdict === "pass"
        ? []
        : [
            `[${nowIso.slice(0, 19)} · ${input.verifierRole} FAILED]: ${input.findingsSummary.slice(0, 2_000)}`,
          ],
    checkpoints: prev?.checkpoints ?? [],
    updatedAt: nowIso,
  };
  const dir = join(crewDir, "entities");
  mkdirSync(dir, { recursive: true });
  writeFileSync(ownerStatePath(crewDir, input.entityKey), JSON.stringify(next, null, 2), "utf8");
  return next;
}

export function formatPersistentOwnerResumeBrief(state: PersistentOwnerState): string {
  const lines: string[] = [
    `PERSISTENT OWNER CONTINUITY (resuming existing owner "${state.ownerRole}" for entity "${state.entityKey}" — do NOT rediscover what you already established):`,
    ...(state.lastRevisionFingerprint
      ? [`- Last working revision: ${state.lastRevisionFingerprint}`]
      : []),
    ...(state.lastOutcomeSummary ? [`- Previous owner state:\n${state.lastOutcomeSummary}`] : []),
  ];
  if (state.pendingVerificationFindings.length > 0) {
    lines.push(
      "- OPEN VERIFICATION FINDINGS TO RESOLVE (fix ONLY these targeted items, then hand back for incremental verification):",
      ...state.pendingVerificationFindings.map((f) => `  • ${f}`),
    );
  }
  if (state.checkpoints.length > 1) {
    lines.push(
      "- Earlier checkpoints:",
      ...state.checkpoints
        .slice(0, -1)
        .map((c) => `  • ${c.at.slice(0, 19)}: ${c.summary.slice(0, 300)}`),
    );
  }
  return lines.join("\n");
}
