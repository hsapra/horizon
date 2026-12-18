import type { DatabaseSync } from "node:sqlite";

export type SqliteMigration = {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
};

/**
 * Forward-only versioned SQLite schema migrations.
 * Ordinary authoritative operational tables + append-only event journal (not full event sourcing).
 */
export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  {
    version: 1,
    name: "001_initial_operational_schema",
    sql: `
      CREATE TABLE IF NOT EXISTS goals (
        goal_id TEXT PRIMARY KEY,
        contract_version INTEGER NOT NULL,
        lifecycle_state TEXT NOT NULL,
        outcome TEXT,
        outcome_reason TEXT,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contracts (
        contract_key TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        contract_version INTEGER NOT NULL,
        objective TEXT NOT NULL,
        workspace_scope TEXT NOT NULL,
        acceptance_ref TEXT NOT NULL,
        completion_policy TEXT NOT NULL,
        budgets_json TEXT NOT NULL,
        deadline_at TEXT,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS grants (
        grant_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        parent_grant_id TEXT,
        allowed_capabilities_json TEXT NOT NULL,
        allowed_scopes_json TEXT NOT NULL,
        allowed_effect_classes_json TEXT NOT NULL,
        revoked INTEGER NOT NULL,
        expires_at TEXT
      );

      CREATE TABLE IF NOT EXISTS invocations (
        invocation_id TEXT PRIMARY KEY,
        operation_key TEXT NOT NULL UNIQUE,
        operation_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        capability_name TEXT NOT NULL,
        capability_version TEXT NOT NULL,
        effect_class TEXT NOT NULL,
        state TEXT NOT NULL,
        reservation_id TEXT,
        receipt_hash TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_invocations_goal ON invocations(goal_id);
      CREATE INDEX IF NOT EXISTS idx_invocations_state ON invocations(state);

      CREATE TABLE IF NOT EXISTS reservations (
        reservation_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        reserved_unit TEXT NOT NULL,
        reserved_value INTEGER NOT NULL,
        settled_unit TEXT,
        settled_value INTEGER,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reservations_goal ON reservations(goal_id);

      CREATE TABLE IF NOT EXISTS budget_ledger (
        budget_key TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        unit TEXT NOT NULL,
        cap INTEGER NOT NULL,
        reserved INTEGER NOT NULL,
        settled INTEGER NOT NULL,
        held_unknown INTEGER NOT NULL,
        overrun INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_budget_ledger_goal ON budget_ledger(goal_id);

      CREATE TABLE IF NOT EXISTS evidences (
        evidence_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        invocation_id TEXT,
        source_kind TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        learned_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evidences_goal ON evidences(goal_id);

      CREATE TABLE IF NOT EXISTS deliverables (
        deliverable_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        submitted_by TEXT NOT NULL,
        artifact_hash TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        submitted_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evaluations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        evaluation_id TEXT NOT NULL UNIQUE,
        goal_id TEXT NOT NULL,
        contract_version INTEGER NOT NULL,
        evaluator_principal_id TEXT NOT NULL,
        evaluator_principal_kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        freshness TEXT NOT NULL,
        guard_breached INTEGER NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        resolves_violation_ids_json TEXT,
        score REAL,
        max_score REAL,
        summary TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_evaluations_goal ON evaluations(goal_id);

      CREATE TABLE IF NOT EXISTS advisories (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        advisory_id TEXT NOT NULL UNIQUE,
        goal_id TEXT NOT NULL,
        reported_by TEXT NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        reported_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_advisories_goal ON advisories(goal_id);

      CREATE TABLE IF NOT EXISTS policy_violations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        violation_id TEXT NOT NULL UNIQUE,
        goal_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_ref_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        resolved INTEGER NOT NULL,
        resolved_by_evaluation_id TEXT,
        detected_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_policy_violations_goal ON policy_violations(goal_id);

      CREATE TABLE IF NOT EXISTS accepted_intents (
        invocation_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        reservation_id TEXT NOT NULL,
        capability_name TEXT NOT NULL,
        capability_version TEXT NOT NULL,
        resource_scope TEXT NOT NULL,
        effect_class TEXT NOT NULL,
        reserved_unit TEXT NOT NULL,
        reserved_value INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_accepted_intents_goal ON accepted_intents(goal_id);

      CREATE TABLE IF NOT EXISTS operation_bindings (
        op_key TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL UNIQUE,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        capability_version TEXT NOT NULL,
        normalized_input_json TEXT NOT NULL,
        input_fingerprint TEXT NOT NULL,
        resource_scope TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invocation_traces (
        invocation_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        trace_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_invocation_traces_goal ON invocation_traces(goal_id);

      CREATE TABLE IF NOT EXISTS denied_requests (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        record_json TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_denied_requests_goal ON denied_requests(goal_id);

      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        goal_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        event_json TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_goal ON events(goal_id);

      CREATE TABLE IF NOT EXISTS runtime_counters (
        name TEXT PRIMARY KEY,
        value INTEGER NOT NULL
      );
    `,
  },
  {
    version: 2,
    name: "002_activations_and_wake_conditions",
    sql: `
      CREATE TABLE IF NOT EXISTS activations (
        activation_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        principal_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        capability_versions_json TEXT NOT NULL,
        knowledge_versions_json TEXT NOT NULL,
        status TEXT NOT NULL,
        turns_executed INTEGER NOT NULL,
        max_turns INTEGER NOT NULL,
        trace_json TEXT NOT NULL,
        final_output_json TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_activations_goal ON activations(goal_id);

      CREATE TABLE IF NOT EXISTS wake_conditions (
        wake_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        activation_id TEXT,
        kind TEXT NOT NULL,
        wake_at TEXT,
        event_topic TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        triggered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_wake_conditions_goal ON wake_conditions(goal_id);
      CREATE INDEX IF NOT EXISTS idx_wake_conditions_status ON wake_conditions(status);
    `,
  },
  {
    version: 3,
    name: "003_acceptance_contracts",
    sql: `
      CREATE TABLE IF NOT EXISTS acceptance_contracts (
        acceptance_ref TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        contract_version INTEGER NOT NULL,
        spec_json TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        approved_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_acceptance_contracts_goal ON acceptance_contracts(goal_id);
    `,
  },
  {
    version: 4,
    name: "004_adaptive_organization",
    sql: `
      CREATE TABLE IF NOT EXISTS strategies (
        strategy_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        policy_id TEXT NOT NULL,
        policy_version TEXT NOT NULL,
        pattern TEXT NOT NULL,
        rationale TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_strategies_goal ON strategies(goal_id);

      CREATE TABLE IF NOT EXISTS hypotheses (
        hypothesis_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        statement TEXT NOT NULL,
        status TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hypotheses_goal ON hypotheses(goal_id);

      CREATE TABLE IF NOT EXISTS tasks (
        task_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        parent_task_id TEXT,
        hypothesis_id TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        scope TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        status TEXT NOT NULL,
        assigned_principal_id TEXT,
        worker_grant_id TEXT,
        lease_id TEXT,
        fencing_token INTEGER NOT NULL DEFAULT 0,
        lease_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_goal ON tasks(goal_id);
      CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);

      CREATE TABLE IF NOT EXISTS findings (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        finding_id TEXT NOT NULL UNIQUE,
        goal_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        hypothesis_id TEXT,
        author_principal_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        summary TEXT NOT NULL,
        evidence_ids_json TEXT NOT NULL,
        verdict TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_findings_goal ON findings(goal_id);
    `,
  },
  {
    version: 5,
    name: "005_scoped_knowledge",
    sql: `
      CREATE TABLE IF NOT EXISTS knowledge_claims (
        claim_id TEXT PRIMARY KEY,
        version INTEGER NOT NULL DEFAULT 1,
        statement TEXT NOT NULL,
        keywords_json TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        evidence_id TEXT,
        goal_id TEXT NOT NULL,
        author_principal_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        learned_at TEXT NOT NULL,
        max_age_seconds INTEGER NOT NULL,
        applicability_json TEXT NOT NULL,
        scope TEXT NOT NULL,
        visibility TEXT NOT NULL,
        allowed_principals_json TEXT NOT NULL,
        verification_status TEXT NOT NULL,
        invalidated_reason TEXT,
        superseded_by_claim_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_knowledge_scope ON knowledge_claims(scope);
      CREATE INDEX IF NOT EXISTS idx_knowledge_status ON knowledge_claims(verification_status);

      CREATE TABLE IF NOT EXISTS knowledge_contradictions (
        contradiction_id TEXT PRIMARY KEY,
        claim_a_id TEXT NOT NULL,
        claim_b_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        resolved INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    version: 6,
    name: "006_progressive_capabilities",
    sql: `
      CREATE TABLE IF NOT EXISTS progressive_capabilities (
        capability_id TEXT NOT NULL,
        version TEXT NOT NULL,
        stage TEXT NOT NULL,
        implementation_kind TEXT NOT NULL,
        goal_id TEXT,
        applicability_json TEXT NOT NULL,
        promoted_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (capability_id, version)
      );

      CREATE TABLE IF NOT EXISTS capability_active_pointers (
        capability_id TEXT PRIMARY KEY,
        active_version TEXT NOT NULL,
        previous_version TEXT,
        switched_by TEXT NOT NULL,
        switched_at TEXT NOT NULL,
        reason TEXT NOT NULL
      );
    `,
  },
  {
    version: 7,
    name: "007_controlled_evolution",
    sql: `
      CREATE TABLE IF NOT EXISTS evolution_policies (
        policy_domain TEXT NOT NULL,
        version TEXT NOT NULL,
        config_json TEXT NOT NULL,
        parent_version TEXT,
        proposed_by TEXT NOT NULL,
        rationale TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (policy_domain, version)
      );

      CREATE TABLE IF NOT EXISTS evolution_experiments (
        experiment_id TEXT PRIMARY KEY,
        policy_domain TEXT NOT NULL,
        baseline_version TEXT NOT NULL,
        candidate_version TEXT NOT NULL,
        evaluator_principal_id TEXT NOT NULL,
        evidence_source TEXT NOT NULL,
        held_out_case_count INTEGER NOT NULL,
        baseline_quality REAL NOT NULL,
        candidate_quality REAL NOT NULL,
        baseline_cost REAL NOT NULL,
        candidate_cost REAL NOT NULL,
        baseline_latency_ms REAL NOT NULL,
        candidate_latency_ms REAL NOT NULL,
        guardrails_passed INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        summary TEXT NOT NULL,
        evaluated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evolution_active_pointers (
        policy_domain TEXT PRIMARY KEY,
        active_version TEXT NOT NULL,
        previous_version TEXT,
        experiment_id TEXT,
        switched_by TEXT NOT NULL,
        switched_at TEXT NOT NULL,
        reason TEXT NOT NULL
      );
    `,
  },
  {
    version: 8,
    name: "008_meta_optimizer",
    sql: `
      CREATE TABLE IF NOT EXISTS optimizer_policies (
        version TEXT PRIMARY KEY,
        meta_depth INTEGER NOT NULL,
        config_json TEXT NOT NULL,
        parent_version TEXT,
        proposed_by TEXT NOT NULL,
        rationale TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS optimizer_meta_experiments (
        meta_experiment_id TEXT PRIMARY KEY,
        baseline_optimizer_version TEXT NOT NULL,
        candidate_optimizer_version TEXT NOT NULL,
        evaluator_principal_id TEXT NOT NULL,
        episodes_evaluated INTEGER NOT NULL,
        baseline_net_benefit REAL NOT NULL,
        candidate_net_benefit REAL NOT NULL,
        improvement_budget_spent INTEGER NOT NULL,
        improvement_budget_cap INTEGER NOT NULL,
        verdict TEXT NOT NULL,
        summary TEXT NOT NULL,
        evaluated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS optimizer_active_pointer (
        singleton_id INTEGER PRIMARY KEY CHECK (singleton_id = 1),
        active_version TEXT NOT NULL,
        previous_version TEXT,
        meta_experiment_id TEXT,
        switched_by TEXT NOT NULL,
        switched_at TEXT NOT NULL,
        reason TEXT NOT NULL
      );
    `,
  },
];

export function getAppliedMigrationVersions(db: DatabaseSync): readonly number[] {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
  const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version ASC").all() as {
    readonly version: number;
  }[];
  return rows.map((row) => Number(row.version));
}

export function applySqliteMigrations(
  db: DatabaseSync,
  nowIso: () => string = () => new Date().toISOString(),
  migrations: readonly SqliteMigration[] = SQLITE_MIGRATIONS,
): readonly number[] {
  const applied = new Set(getAppliedMigrationVersions(db));
  const newlyApplied: number[] = [];

  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(
        migration.version,
        migration.name,
        nowIso(),
      );
      db.exec("COMMIT");
      newlyApplied.push(migration.version);
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return newlyApplied;
}
