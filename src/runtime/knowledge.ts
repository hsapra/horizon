import type { DatabaseSync } from "node:sqlite";
import {
  type EvidenceId,
  type GoalId,
  type PrincipalId,
  type UtcTimestamp,
  compareUtcTimestamps,
} from "../core/ids.js";
import type { KnowledgeContextSnippet } from "./agent-runner.js";
import type { OperationalStore } from "./store.js";

export type KnowledgeVisibility = "goal_only" | "org_shared" | "restricted_principals";
export type KnowledgeVerificationStatus = "unverified" | "verified" | "disputed" | "invalidated";

export type KnowledgeClaimRecord = {
  readonly claimId: string;
  readonly version: number;
  readonly statement: string;
  readonly keywords: readonly string[];
  readonly sourceRef: string;
  readonly evidenceId?: EvidenceId;
  readonly goalId: GoalId;
  readonly authorPrincipalId: PrincipalId;
  readonly observedAt: UtcTimestamp;
  readonly learnedAt: UtcTimestamp;
  readonly maxAgeSeconds: number;
  /** Lazy key-value applicability predicates (e.g., { service: "billing", schemaVersion: "v2" }). */
  readonly applicability: Readonly<Record<string, string>>;
  readonly scope: string;
  readonly visibility: KnowledgeVisibility;
  readonly allowedPrincipals: readonly PrincipalId[];
  readonly verificationStatus: KnowledgeVerificationStatus;
  readonly invalidatedReason?: string;
  readonly supersededByClaimId?: string;
};

export type KnowledgeContradictionRecord = {
  readonly contradictionId: string;
  readonly claimAId: string;
  readonly claimBId: string;
  readonly reason: string;
  readonly detectedAt: UtcTimestamp;
  readonly resolved: boolean;
};

export type KnowledgeRetrievalResult = {
  readonly claims: readonly KnowledgeClaimRecord[];
  readonly snippets: readonly KnowledgeContextSnippet[];
  readonly excludedCounts: {
    readonly unauthorized: number;
    readonly stale: number;
    readonly invalidated: number;
    readonly disputed: number;
    readonly inapplicable: number;
  };
};

export type KnowledgeResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

function isScopeAllowed(claimScope: string, allowedScopes: readonly string[]): boolean {
  const cleanClaim = claimScope.replace(/\/+$/, "");
  return allowedScopes.some((allowed) => {
    if (allowed === "*") return true;
    const cleanAllowed = allowed.replace(/\/+$/, "");
    return cleanClaim === cleanAllowed || cleanClaim.startsWith(`${cleanAllowed}/`);
  });
}

function isApplicable(
  claimConditions: Readonly<Record<string, string>>,
  context: Readonly<Record<string, string>>,
): boolean {
  for (const [k, expected] of Object.entries(claimConditions)) {
    const actual = context[k];
    if (actual !== expected) return false;
  }
  return true;
}

function rowToClaim(row: Record<string, unknown>): KnowledgeClaimRecord {
  return {
    claimId: String(row.claim_id),
    version: Number(row.version),
    statement: String(row.statement),
    keywords: JSON.parse(String(row.keywords_json)) as readonly string[],
    sourceRef: String(row.source_ref),
    ...(row.evidence_id !== null ? { evidenceId: row.evidence_id as EvidenceId } : {}),
    goalId: row.goal_id as GoalId,
    authorPrincipalId: row.author_principal_id as PrincipalId,
    observedAt: row.observed_at as UtcTimestamp,
    learnedAt: row.learned_at as UtcTimestamp,
    maxAgeSeconds: Number(row.max_age_seconds),
    applicability: JSON.parse(String(row.applicability_json)) as Record<string, string>,
    scope: String(row.scope),
    visibility: row.visibility as KnowledgeVisibility,
    allowedPrincipals: JSON.parse(String(row.allowed_principals_json)) as readonly PrincipalId[],
    verificationStatus: row.verification_status as KnowledgeVerificationStatus,
    ...(row.invalidated_reason !== null
      ? { invalidatedReason: String(row.invalidated_reason) }
      : {}),
    ...(row.superseded_by_claim_id !== null
      ? { supersededByClaimId: String(row.superseded_by_claim_id) }
      : {}),
  };
}

export type ScopedKnowledgeStore = {
  readonly recordClaim: (params: {
    readonly statement: string;
    readonly keywords: readonly string[];
    readonly sourceRef: string;
    readonly evidenceId?: EvidenceId;
    readonly goalId: GoalId;
    readonly authorPrincipalId: PrincipalId;
    readonly observedAt: UtcTimestamp;
    readonly learnedAt: UtcTimestamp;
    readonly maxAgeSeconds: number;
    readonly applicability: Readonly<Record<string, string>>;
    readonly scope: string;
    readonly visibility: KnowledgeVisibility;
    readonly allowedPrincipals?: readonly PrincipalId[];
    readonly verificationStatus: Extract<KnowledgeVerificationStatus, "unverified" | "verified">;
  }) => Promise<KnowledgeResult<KnowledgeClaimRecord>>;
  readonly flagContradiction: (params: {
    readonly claimAId: string;
    readonly claimBId: string;
    readonly reason: string;
    readonly now: UtcTimestamp;
  }) => Promise<KnowledgeResult<KnowledgeContradictionRecord>>;
  readonly invalidateClaim: (params: {
    readonly claimId: string;
    readonly reason: string;
    readonly supersededByClaimId?: string;
  }) => Promise<KnowledgeResult<KnowledgeClaimRecord>>;
  readonly retrieveAuthorizedKnowledge: (params: {
    readonly goalId: GoalId;
    readonly principalId: PrincipalId;
    readonly allowedScopes: readonly string[];
    readonly queryTerms: readonly string[];
    readonly applicabilityContext: Readonly<Record<string, string>>;
    readonly now: UtcTimestamp;
    readonly maxItems?: number;
    readonly requireVerified?: boolean;
  }) => KnowledgeRetrievalResult;
  readonly getClaim: (claimId: string) => KnowledgeClaimRecord | undefined;
  readonly listContradictions: () => readonly KnowledgeContradictionRecord[];
};

/**
 * Minimal SQLite relational institutional knowledge store — strictly separate from operational
 * kernel state and transient working context. Enforces provenance, freshness, applicability,
 * scope/visibility authorization (I11), contradiction flagging, and invalidation.
 */
export function createSqliteKnowledgeStore(params: {
  readonly store: OperationalStore;
  readonly db: DatabaseSync;
}): ScopedKnowledgeStore {
  const { store, db } = params;

  function getClaim(claimId: string): KnowledgeClaimRecord | undefined {
    const row = db.prepare("SELECT * FROM knowledge_claims WHERE claim_id = ?").get(claimId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToClaim(row) : undefined;
  }

  return {
    recordClaim: (p) =>
      store.runSerialized<KnowledgeResult<KnowledgeClaimRecord>>(() => {
        if (!p.statement.trim() || !p.sourceRef.trim() || !p.scope.trim()) {
          return {
            ok: false,
            code: "INVALID_INPUT",
            message: "Knowledge claim requires non-empty statement, sourceRef, and scope.",
          };
        }
        if (compareUtcTimestamps(p.observedAt, p.learnedAt) > 0) {
          return {
            ok: false,
            code: "INVALID_TIMESTAMP",
            message: "observedAt cannot be after learnedAt.",
          };
        }
        if (p.verificationStatus === "verified") {
          if (!p.evidenceId) {
            return {
              ok: false,
              code: "EVIDENCE_REQUIRED",
              message: "Verified knowledge claims must cite an authoritative evidenceId.",
            };
          }
          const ev = store.getState().evidences.get(p.evidenceId);
          if (!ev || ev.goalId !== p.goalId) {
            return {
              ok: false,
              code: "NOT_FOUND",
              message: `Cited evidence "${p.evidenceId}" does not exist for goal "${p.goalId}".`,
            };
          }
        }

        const claimId = `claim-${store.nextSequence("knowledge_claim")}`;
        const keywords = p.keywords.map((k) => k.trim().toLowerCase()).filter(Boolean);
        const allowedPrincipals = p.allowedPrincipals ?? [];

        db.prepare(`
          INSERT INTO knowledge_claims (
            claim_id, version, statement, keywords_json, source_ref, evidence_id, goal_id,
            author_principal_id, observed_at, learned_at, max_age_seconds, applicability_json,
            scope, visibility, allowed_principals_json, verification_status
          ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          claimId,
          p.statement.trim(),
          JSON.stringify(keywords),
          p.sourceRef.trim(),
          p.evidenceId ?? null,
          p.goalId,
          p.authorPrincipalId,
          p.observedAt,
          p.learnedAt,
          p.maxAgeSeconds,
          JSON.stringify(p.applicability),
          p.scope.trim(),
          p.visibility,
          JSON.stringify(allowedPrincipals),
          p.verificationStatus,
        );

        const inserted = getClaim(claimId);
        if (!inserted) return { ok: false, code: "NOT_FOUND", message: "Inserted claim missing." };
        return { ok: true, value: inserted };
      }),

    flagContradiction: (p) =>
      store.runSerialized<KnowledgeResult<KnowledgeContradictionRecord>>(() => {
        const a = getClaim(p.claimAId);
        const b = getClaim(p.claimBId);
        if (!a || !b) {
          return { ok: false, code: "NOT_FOUND", message: "Both contradicting claims must exist." };
        }
        const contradictionId = `contra-${store.nextSequence("knowledge_contradiction")}`;
        db.prepare(`
          INSERT INTO knowledge_contradictions (contradiction_id, claim_a_id, claim_b_id, reason, detected_at, resolved)
          VALUES (?, ?, ?, ?, ?, 0)
        `).run(contradictionId, p.claimAId, p.claimBId, p.reason, p.now);
        db.prepare(
          "UPDATE knowledge_claims SET verification_status = 'disputed', version = version + 1 WHERE claim_id IN (?, ?) AND verification_status != 'invalidated'",
        ).run(p.claimAId, p.claimBId);
        return {
          ok: true,
          value: {
            contradictionId,
            claimAId: p.claimAId,
            claimBId: p.claimBId,
            reason: p.reason,
            detectedAt: p.now,
            resolved: false,
          },
        };
      }),

    invalidateClaim: (p) =>
      store.runSerialized<KnowledgeResult<KnowledgeClaimRecord>>(() => {
        const current = getClaim(p.claimId);
        if (!current) {
          return { ok: false, code: "NOT_FOUND", message: `Claim "${p.claimId}" not found.` };
        }
        db.prepare(`
          UPDATE knowledge_claims
          SET verification_status = 'invalidated',
              version = version + 1,
              invalidated_reason = ?,
              superseded_by_claim_id = ?
          WHERE claim_id = ?
        `).run(p.reason, p.supersededByClaimId ?? null, p.claimId);
        const updated = getClaim(p.claimId);
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Claim missing." };
        return { ok: true, value: updated };
      }),

    retrieveAuthorizedKnowledge: (p) => {
      const rows = db
        .prepare("SELECT * FROM knowledge_claims ORDER BY learned_at DESC")
        .all() as Record<string, unknown>[];
      const normalizedTerms = p.queryTerms.map((t) => t.trim().toLowerCase()).filter(Boolean);
      const requireVerified = p.requireVerified ?? true;
      const maxItems = p.maxItems ?? 5;

      let unauthorized = 0;
      let stale = 0;
      let invalidated = 0;
      let disputed = 0;
      let inapplicable = 0;

      const scored: { readonly claim: KnowledgeClaimRecord; readonly score: number }[] = [];

      for (const row of rows) {
        const claim = rowToClaim(row);

        // 1. Authorization & scope visibility boundary (I11).
        const scopeOk = isScopeAllowed(claim.scope, p.allowedScopes);
        let visibilityOk = false;
        if (claim.visibility === "goal_only") {
          visibilityOk = claim.goalId === p.goalId && scopeOk;
        } else if (claim.visibility === "restricted_principals") {
          visibilityOk = claim.allowedPrincipals.includes(p.principalId) && scopeOk;
        } else {
          visibilityOk = scopeOk;
        }
        if (!visibilityOk) {
          unauthorized += 1;
          continue;
        }

        // 2. Invalidation & contradiction status checks.
        if (claim.verificationStatus === "invalidated") {
          invalidated += 1;
          continue;
        }
        if (claim.verificationStatus === "disputed") {
          disputed += 1;
          continue;
        }
        if (requireVerified && claim.verificationStatus !== "verified") {
          continue;
        }

        // 3. Freshness window check against observedAt.
        const ageSec = (Date.parse(p.now) - Date.parse(claim.observedAt)) / 1_000;
        if (ageSec < 0 || ageSec > claim.maxAgeSeconds) {
          stale += 1;
          continue;
        }

        // 4. Explicit applicability predicate matching.
        if (!isApplicable(claim.applicability, p.applicabilityContext)) {
          inapplicable += 1;
          continue;
        }

        // 5. Simple transparent relational/text keyword match (no embeddings/graph DB).
        const hay = `${claim.statement} ${claim.keywords.join(" ")}`.toLowerCase();
        let score = normalizedTerms.length === 0 ? 1 : 0;
        for (const term of normalizedTerms) {
          if (hay.includes(term)) score += 1;
        }
        if (score > 0) {
          scored.push({ claim, score });
        }
      }

      scored.sort(
        (a, b) => b.score - a.score || b.claim.observedAt.localeCompare(a.claim.observedAt),
      );
      const selected = scored.slice(0, maxItems).map((s) => s.claim);

      return {
        claims: selected,
        snippets: selected.map((c) => ({
          claimId: c.claimId,
          version: c.version,
          statement: c.statement,
        })),
        excludedCounts: {
          unauthorized,
          stale,
          invalidated,
          disputed,
          inapplicable,
        },
      };
    },

    getClaim,

    listContradictions: () =>
      (
        db
          .prepare("SELECT * FROM knowledge_contradictions ORDER BY detected_at ASC")
          .all() as Record<string, unknown>[]
      ).map((r) => ({
        contradictionId: String(r.contradiction_id),
        claimAId: String(r.claim_a_id),
        claimBId: String(r.claim_b_id),
        reason: String(r.reason),
        detectedAt: r.detected_at as UtcTimestamp,
        resolved: Number(r.resolved) !== 0,
      })),
  };
}
