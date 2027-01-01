import { SCHEMA_VERSION } from "@taric/schemas";
import type { PostgresQueryable } from "./sql-driver.js";
import { ContractValidationError } from "./validation.js";

/** Versioned authority layout shared by both SQL adapters; JSON is stored as text. */
export const AUTHORITY_SQL_SCHEMA_VERSION = "authority-sql/5+ez-buddy-lifecycle/9+ez-buddy-workbench/46";
/** 本地单租户 SQLite 模式的缺省租户；企业模式必须显式绑定。 */
export const EZ_DEFAULT_TENANT_ID = "local-single-tenant";
/** PostgreSQL 会话租户设置名：RLS 策略与 assertTenantBinding 共用；未设置时策略过滤全部行（fail-closed）。 */
export const PG_TENANT_SESSION_SETTING = "app.tenant_id";
export const EB_AUDIT_OBSERVATION_COLUMNS = [
  ["engagement_id", "text"],
  ["tenant_id", "text"],
  ["observation_id", "text"],
  ["assignment_id", "text"],
  ["scope_revision", "text"],
  ["kind", "text"],
  ["severity", "text"],
  ["source_refs", "text"],
  ["watermark", "integer"],
  ["status", "text"],
  ["disposition_ref", "text"],
  ["summary", "text"],
  ["model_profile_ref", "text"],
  ["execution_generation", "integer"],
  ["created_at", "text"],
  ["updated_at", "text"],
] as const;

/** 两条 PostgreSQL 布局门共享只读检查 eb_audit_observations 表及列；不创建或修复关系。 */
export function missingAuditObservationsLayout(columns: readonly { table_name: string; column_name: string; data_type?: string }[]): string[] {
  const table = "eb_audit_observations";
  return EB_AUDIT_OBSERVATION_COLUMNS
    .filter(([column, dataType]) => !columns.some((row) => row.table_name === table && row.column_name === column && (row.data_type === dataType || (dataType === "integer" && row.data_type === "bigint"))))
    .map(([column]) => `${table}.${column}`);
}

export const EB_OBSERVER_AUDIT_STATE_COLUMNS = [
  ["engagement_id", "text"],
  ["tenant_id", "text"],
  ["audited_watermark", "integer"],
  ["completed_runs", "integer"],
  ["last_job_id", "text"],
  ["last_completed_at", "text"],
  ["updated_at", "text"],
] as const;

/** 两条 PostgreSQL 布局门共享只读检查 eb_observer_audit_state 表及列；不创建或修复关系。 */
export function missingObserverAuditStateLayout(columns: readonly { table_name: string; column_name: string; data_type?: string }[]): string[] {
  const table = "eb_observer_audit_state";
  return EB_OBSERVER_AUDIT_STATE_COLUMNS
    .filter(([column, dataType]) => !columns.some((row) => row.table_name === table && row.column_name === column && (row.data_type === dataType || (dataType === "integer" && row.data_type === "bigint"))))
    .map(([column]) => `${table}.${column}`);
}
/** 两条 PostgreSQL 布局门共享只读检查；不创建或修复关系。 */
export async function missingPlannerAuthorizationSelectionLayout(client: PostgresQueryable, schema: string, columns: readonly { table_name: string; column_name: string; data_type?: string }[]): Promise<string[]> {
  const table = "eb_planner_authorization_selections";
  const missing = ["engagement_id", "processing_authorization_ref", "policy_digest"]
    .filter((column) => !columns.some((row) => row.table_name === table && row.column_name === column && row.data_type === "text"))
    .map((column) => `${table}.${column}`);
  if (missing.length) return missing;
  const keys = await client.query<{
    table_schema: string; table_name: string; contype: string;
    condeferrable: boolean; condeferred: boolean; convalidated: boolean;
    indisprimary: boolean; indisunique: boolean; indisvalid: boolean;
    indisready: boolean; indislive: boolean; indimmediate: boolean;
    indnkeyatts: number; key_column: string;
  }>(`SELECT n.nspname AS table_schema,t.relname AS table_name,c.contype,c.condeferrable,c.condeferred,c.convalidated,
      i.indisprimary,i.indisunique,i.indisvalid,i.indisready,i.indislive,i.indimmediate,i.indnkeyatts,a.attname AS key_column
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_catalog.pg_index i ON i.indexrelid=c.conindid AND i.indrelid=t.oid
    JOIN pg_catalog.pg_attribute a ON a.attrelid=t.oid AND a.attnum=i.indkey[0] AND NOT a.attisdropped
    WHERE n.nspname=$1 AND t.relname=$2 AND c.contype='p'`, [schema, table]);
  // indnkeyatts 只计键列，INCLUDE 列不影响主键语义；indkey 的下标从 0 开始。
  const valid = keys.rows.some((key) => key.table_schema === schema && key.table_name === table && key.contype === "p"
    && key.condeferrable === false && key.condeferred === false && key.convalidated === true
    && key.indisprimary === true && key.indisunique === true && key.indisvalid === true
    && key.indisready === true && key.indislive === true && key.indimmediate === true
    && key.indnkeyatts === 1 && key.key_column === "engagement_id");
  return valid ? [] : [`${table}.primary_key`];
}

export const AUTHORITY_SQL_TABLES = `      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, kind TEXT NOT NULL, trust_level TEXT NOT NULL, version INTEGER NOT NULL, display_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, subject_type TEXT NOT NULL, expected_version INTEGER NOT NULL, target_id TEXT, client_request_id TEXT, canonical_id TEXT, canonical_version INTEGER, status TEXT NOT NULL, content_hash TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS proposal_versions (id TEXT NOT NULL, engagement_id TEXT NOT NULL, commit_seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,commit_seq));
      CREATE TABLE IF NOT EXISTS admission_review_packs (proposal_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, proposal_hash TEXT NOT NULL, canonical_id TEXT NOT NULL, policy_digest TEXT NOT NULL, evidence_snapshot_hash TEXT NOT NULL, admission_seq INTEGER NOT NULL, evidence_snapshot TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (commit_seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE NOT NULL, event_type TEXT NOT NULL, subject_id TEXT, payload TEXT NOT NULL, prev_hash TEXT, hash TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, operation TEXT NOT NULL DEFAULT '', principal TEXT NOT NULL DEFAULT '', engagement_id TEXT NOT NULL DEFAULT '', request_hash TEXT NOT NULL DEFAULT '', result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS record_versions (id TEXT NOT NULL, commit_seq INTEGER NOT NULL, engagement_id TEXT NOT NULL, trust_level TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id, commit_seq));
      CREATE TABLE IF NOT EXISTS outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, commit_seq INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending');
      CREATE TABLE IF NOT EXISTS operation_markers (operation_id TEXT PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, engagement_id TEXT, commit_seq INTEGER UNIQUE NOT NULL, kind TEXT NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, retry_owner TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL, reviewer_id TEXT NOT NULL, reviewer_kind TEXT NOT NULL, input_hash TEXT NOT NULL, verdict TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS object_refs (id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, kind TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_runs (run_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, engagement_id TEXT NOT NULL, status TEXT NOT NULL, owner_host TEXT, owner_agent TEXT, generation INTEGER NOT NULL, lease_expires_at TEXT, heartbeat_at TEXT, checkpoint_id TEXT, read_seq INTEGER NOT NULL DEFAULT 0, body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (attempt_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, work_item_id TEXT NOT NULL, engagement_id TEXT NOT NULL, status TEXT NOT NULL, generation INTEGER NOT NULL, owner_host TEXT NOT NULL, owner_agent TEXT NOT NULL, lease_expires_at TEXT NOT NULL, heartbeat_at TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoints (checkpoint_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, generation INTEGER NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS action_intents (action_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, generation INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifact_sessions (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, root TEXT NOT NULL, binding_id TEXT NOT NULL, created_at TEXT NOT NULL, mode TEXT NOT NULL, work_run_id TEXT, attempt_id TEXT, generation INTEGER, owner_host TEXT, PRIMARY KEY(engagement_id,session_id));
      CREATE UNIQUE INDEX IF NOT EXISTS artifact_session_root_unique ON artifact_sessions(root);
      CREATE TABLE IF NOT EXISTS artifact_catalog (content_ref TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, artifact_id TEXT NOT NULL, version INTEGER NOT NULL, category TEXT, media_type TEXT, stored_at TEXT NOT NULL, work_run_id TEXT, attempt_id TEXT, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifact_chunks (content_ref TEXT NOT NULL, ordinal INTEGER NOT NULL, byte_offset INTEGER NOT NULL, byte_count INTEGER NOT NULL, chunk_hash TEXT NOT NULL, relative_path TEXT NOT NULL, PRIMARY KEY(content_ref,ordinal));
      CREATE TABLE IF NOT EXISTS artifact_catalog_watermarks (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, catalog_watermark INTEGER NOT NULL, index_watermark INTEGER NOT NULL, index_status TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id));
      CREATE TABLE IF NOT EXISTS artifact_history_index (content_ref TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, work_run_id TEXT, attempt_id TEXT, source_content_hash TEXT NOT NULL, source_manifest_hash TEXT NOT NULL, normalized_text TEXT NOT NULL, index_seq INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'current');
      CREATE TABLE IF NOT EXISTS artifact_history_watermarks (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, source_watermark INTEGER NOT NULL DEFAULT 0, index_watermark INTEGER NOT NULL DEFAULT 0, index_status TEXT NOT NULL DEFAULT 'current', PRIMARY KEY(engagement_id,session_id));
      CREATE TABLE IF NOT EXISTS artifact_uploads (upload_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifact_idempotency (key TEXT PRIMARY KEY, operation TEXT NOT NULL, principal TEXT NOT NULL, engagement_id TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifact_publications (upload_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, content_ref TEXT NOT NULL, phase TEXT NOT NULL, body TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS execution_catalog (execution_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, work_run_id TEXT, attempt_id TEXT, sequence INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_archive_receipts (receipt_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_test_item_versions (engagement_id TEXT NOT NULL, test_item_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,test_item_id,version));
CREATE TABLE IF NOT EXISTS eb_test_items (test_item_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_scope_revisions (scope_revision TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_test_plans (plan_revision TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_provider_budget_accounts (account_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, parent_id TEXT, currency TEXT NOT NULL, token_limit INTEGER NOT NULL, byte_limit INTEGER NOT NULL, cost_limit_micros INTEGER NOT NULL, reserved_tokens INTEGER NOT NULL DEFAULT 0, reserved_bytes INTEGER NOT NULL DEFAULT 0, reserved_cost_micros INTEGER NOT NULL DEFAULT 0, consumed_tokens INTEGER NOT NULL DEFAULT 0, consumed_bytes INTEGER NOT NULL DEFAULT 0, consumed_cost_micros INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0, overdrawn INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS eb_provider_job_bindings (job_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, plan_revision TEXT NOT NULL, authorization_ref TEXT NOT NULL, approval_body TEXT NOT NULL, rates_body TEXT NOT NULL, deadline_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_provider_requests (engagement_id TEXT NOT NULL, provider_attempt_id TEXT NOT NULL, request_id TEXT NOT NULL, job_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, generation INTEGER NOT NULL, manager_epoch INTEGER NOT NULL, host_id TEXT NOT NULL, request_digest TEXT NOT NULL, token_meter_digest TEXT, plan_revision TEXT NOT NULL, approval_ref TEXT NOT NULL, model_digest TEXT NOT NULL, rate_version TEXT NOT NULL, currency TEXT NOT NULL, deadline_at TEXT NOT NULL, reserved_tokens INTEGER NOT NULL, reserved_bytes INTEGER NOT NULL, reserved_cost_micros INTEGER NOT NULL, actual_tokens INTEGER, actual_bytes INTEGER, actual_cost_micros INTEGER, evidence_ref TEXT, outcome TEXT, status TEXT NOT NULL CHECK(status IN ('begun','unknown','completed','error')), revision INTEGER NOT NULL DEFAULT 0, begin_seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,provider_attempt_id), UNIQUE(engagement_id,request_id));
CREATE TABLE IF NOT EXISTS eb_coverage_projections (plan_revision TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, scope_revision TEXT NOT NULL, manifest_ref TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_active_engagement (singleton INTEGER PRIMARY KEY CHECK(singleton=1), active_engagement_id TEXT, revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS eb_bootstrap_requests (request_id TEXT PRIMARY KEY, operation TEXT NOT NULL, principal TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_manager_recovery_snapshots (snapshot_seq INTEGER PRIMARY KEY AUTOINCREMENT, snapshot_id TEXT NOT NULL UNIQUE, engagement_id TEXT NOT NULL, principal_id TEXT NOT NULL, manager_epoch INTEGER NOT NULL, recovery_incarnation TEXT NOT NULL, read_seq INTEGER NOT NULL, control_revision INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0, fingerprint TEXT, change_token TEXT NULL, items_pruned INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS eb_manager_recovery_items (snapshot_id TEXT NOT NULL, domain TEXT NOT NULL, item_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(snapshot_id,domain,item_id));
CREATE TABLE IF NOT EXISTS eb_manager_recoveries (engagement_id TEXT NOT NULL, request_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, manager_epoch INTEGER NOT NULL, disposition TEXT NOT NULL, unresolved_ids TEXT NOT NULL, physical_ids TEXT NOT NULL, PRIMARY KEY(engagement_id,request_id));
CREATE TABLE IF NOT EXISTS eb_engagement_control (engagement_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, launch_gate TEXT NOT NULL CHECK(launch_gate IN ('open','closed')), execution_generation INTEGER NOT NULL, manager_epoch INTEGER NOT NULL, supervisor_incarnation TEXT NOT NULL, recovery_incarnation TEXT NOT NULL, owner_host TEXT NOT NULL, approved_build_digest TEXT NOT NULL, approval_version TEXT NOT NULL, reconciliation_receipt TEXT);
CREATE TABLE IF NOT EXISTS eb_planner_authorization_selections (engagement_id TEXT NOT NULL PRIMARY KEY, processing_authorization_ref TEXT NOT NULL, policy_digest TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_candidates (engagement_id TEXT NOT NULL, candidate_id TEXT NOT NULL, request_id TEXT NOT NULL, execution_generation INTEGER NOT NULL, intake_sequence INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1, source_refs TEXT NOT NULL, source_watermark INTEGER NOT NULL, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumer_kind TEXT NOT NULL CHECK(consumer_kind IN ('evidence_admission','planner')), policy_revision TEXT NOT NULL, queue TEXT NOT NULL CHECK(queue IN ('execution','post_seal')), trust_state TEXT NOT NULL DEFAULT 'not_requested' CHECK(trust_state IN ('not_requested','pending','reviewing','admitted','rejected','retired_expired')), scope_disposition TEXT NOT NULL DEFAULT 'unresolved', consumer_state TEXT NOT NULL DEFAULT 'pending' CHECK(consumer_state IN ('pending','running','completed','manual_review')), consumer_job_id TEXT, canonical_ref TEXT, processing_authorization_ref TEXT, retirement_reason TEXT, PRIMARY KEY(engagement_id,candidate_id), UNIQUE(engagement_id,intake_sequence), UNIQUE(engagement_id,request_id));
CREATE TABLE IF NOT EXISTS eb_leads (engagement_id TEXT NOT NULL, execution_generation INTEGER NOT NULL, lead_id TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1, kind TEXT NOT NULL CHECK(kind IN ('scanner_signal','anomaly','manual','operator_escalated')), status TEXT NOT NULL DEFAULT 'undigested' CHECK(status IN ('undigested','assigned','deferred','verified','dismissed','superseded')), priority INTEGER NOT NULL CHECK(priority>=0 AND priority<=100), trust_level TEXT NOT NULL DEFAULT 'L0' CHECK(trust_level='L0'), asset_id TEXT NOT NULL, origin_assignment_id TEXT, origin_run_id TEXT, origin_observation_id TEXT, origin_candidate_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,lead_id));
CREATE INDEX IF NOT EXISTS eb_leads_engagement_status ON eb_leads(engagement_id,status,priority DESC,revision,lead_id);
CREATE TABLE IF NOT EXISTS eb_lead_revisions (engagement_id TEXT NOT NULL, lead_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0), status TEXT NOT NULL CHECK(status IN ('undigested','assigned','deferred','verified','dismissed','superseded')), actor_role TEXT NOT NULL, actor_id TEXT NOT NULL, reason TEXT, derived_assignment_id TEXT, derived_finding_id TEXT, body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,lead_id,revision));
CREATE TABLE IF NOT EXISTS eb_boards (engagement_id TEXT NOT NULL, scope_id TEXT NOT NULL, assignment_id TEXT, execution_generation INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, processed_watermark INTEGER NOT NULL DEFAULT 0, items TEXT NOT NULL, freshness TEXT NOT NULL DEFAULT 'current' CHECK(freshness IN ('current','stale','gap')), gap_refs TEXT NOT NULL, tokenizer_digest TEXT NOT NULL, PRIMARY KEY(engagement_id,scope_id));
CREATE TABLE IF NOT EXISTS eb_board_versions (engagement_id TEXT NOT NULL, scope_id TEXT NOT NULL, revision INTEGER NOT NULL, input_digest TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,scope_id,revision));
CREATE TABLE IF NOT EXISTS eb_board_operations (engagement_id TEXT NOT NULL, scope_id TEXT NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,scope_id,request_id));
CREATE TABLE IF NOT EXISTS eb_finalizations (engagement_id TEXT NOT NULL, execution_generation INTEGER NOT NULL, phase TEXT NOT NULL, scope_revision TEXT NOT NULL, task_manifest_revision TEXT NOT NULL, candidate_intake_watermark INTEGER NOT NULL, source_manifest_digest TEXT, selected_report_revision INTEGER, body TEXT NOT NULL, PRIMARY KEY(engagement_id,execution_generation));
CREATE TABLE IF NOT EXISTS eb_source_snapshots (snapshot_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, execution_generation INTEGER NOT NULL, read_seq INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_source_manifests (manifest_digest TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, execution_generation INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_report_revisions (engagement_id TEXT NOT NULL, report_revision INTEGER NOT NULL, execution_generation INTEGER NOT NULL, source_manifest_digest TEXT NOT NULL, ir_digest TEXT NOT NULL, ir_body TEXT NOT NULL, status TEXT NOT NULL, artifact_ref TEXT, artifact_digest TEXT, body TEXT NOT NULL, PRIMARY KEY(engagement_id,report_revision));
CREATE TABLE IF NOT EXISTS eb_report_artifacts (artifact_digest TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, report_revision INTEGER NOT NULL, body_base64 TEXT NOT NULL, byte_length INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_report_qa_records (engagement_id TEXT NOT NULL, request_id TEXT NOT NULL, report_revision INTEGER NOT NULL, execution_generation INTEGER NOT NULL, source_manifest_digest TEXT NOT NULL, artifact_ref TEXT NOT NULL, artifact_digest TEXT NOT NULL, qa_principal_id TEXT NOT NULL, reviewer_approval_id TEXT NOT NULL, passed INTEGER NOT NULL, issues TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,request_id));
CREATE TABLE IF NOT EXISTS eb_report_publications (publication_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, report_revision INTEGER NOT NULL, execution_generation INTEGER NOT NULL, artifact_ref TEXT NOT NULL, artifact_digest TEXT NOT NULL, published_by TEXT NOT NULL, published_at TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(engagement_id,report_revision));
CREATE TABLE IF NOT EXISTS eb_residual_dispositions (disposition_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, subject_id TEXT NOT NULL, subject_revision TEXT NOT NULL, operator_id TEXT NOT NULL, request_id TEXT NOT NULL, body TEXT NOT NULL, UNIQUE(engagement_id,request_id));
CREATE TABLE IF NOT EXISTS eb_residual_watermarks (engagement_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_processing_authorizations (authorization_ref TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, body TEXT NOT NULL, approved_by TEXT NOT NULL, source_hashes TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_jobs (job_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, work_item_id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, input_digest TEXT NOT NULL, input_body TEXT NOT NULL, active_run_ref TEXT, next_attempt_at TEXT, result_ref TEXT, budget_body TEXT NOT NULL, status TEXT NOT NULL, hold_reason TEXT NULL);
CREATE TABLE IF NOT EXISTS eb_processing_bindings (job_id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL UNIQUE, authorization_ref TEXT NOT NULL, role TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_assignments (assignment_id TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, engagement_id TEXT NOT NULL, scope_revision TEXT NOT NULL, deadline_at TEXT NOT NULL, task_manifest TEXT NOT NULL, control_revision INTEGER NOT NULL, phase TEXT NOT NULL DEFAULT 'executing', revision INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS eb_job_results (result_ref TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE, execution_body TEXT NOT NULL, result_body TEXT NOT NULL, result_digest TEXT NOT NULL, submitted_by TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_runtime_effects (effect_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, assignment_id TEXT, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, fence_body TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, manager_epoch INTEGER NOT NULL, request_revision INTEGER NOT NULL, identity_body TEXT NOT NULL, identity_hash TEXT NOT NULL, idempotency_key TEXT NOT NULL, claim_ref TEXT, claim_epoch INTEGER, claim_recovery_incarnation TEXT, claim_host TEXT, claim_expires_at TEXT, receipt_ref TEXT, applied_at TEXT, UNIQUE(run_id,attempt_id,kind));
CREATE TABLE IF NOT EXISTS eb_physical_receipts (operation TEXT NOT NULL, receipt_id TEXT NOT NULL, engagement_id TEXT NOT NULL, effect_id TEXT NOT NULL, claim_ref TEXT NOT NULL, request_hash TEXT NOT NULL, signature TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(operation,receipt_id));
CREATE TABLE IF NOT EXISTS eb_recovery_deliveries (engagement_id TEXT NOT NULL, delivery_id TEXT NOT NULL, proof_hash TEXT NOT NULL, proof_body TEXT NOT NULL, recovery_ref TEXT, result_body TEXT, PRIMARY KEY(engagement_id,delivery_id));
CREATE TABLE IF NOT EXISTS eb_recovered_report_receipts (engagement_id TEXT NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL, principal TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(engagement_id,request_id));
CREATE TABLE IF NOT EXISTS eb_recovery_entries (engagement_id TEXT NOT NULL, delivery_id TEXT NOT NULL, entry_id TEXT NOT NULL, byte_hash TEXT NOT NULL, session_id TEXT NOT NULL, content_ref TEXT NOT NULL, catalog_hash TEXT NOT NULL, PRIMARY KEY(engagement_id,delivery_id,entry_id));
CREATE TABLE IF NOT EXISTS eb_historical_action_receipts (engagement_id TEXT NOT NULL, action_id TEXT NOT NULL, delivery_id TEXT NOT NULL, entry_id TEXT NOT NULL, fence_body TEXT NOT NULL, source_body TEXT NOT NULL, content_ref TEXT NOT NULL, PRIMARY KEY(engagement_id,delivery_id,entry_id));
CREATE TABLE IF NOT EXISTS eb_reports (report_id TEXT NOT NULL, engagement_id TEXT NOT NULL, request_id TEXT NOT NULL, assignment_id TEXT NOT NULL, report_revision INTEGER NOT NULL, submission_kind TEXT NOT NULL, payload_hash TEXT NOT NULL, report_artifact_ref TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, session_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(report_id,report_revision));
CREATE UNIQUE INDEX IF NOT EXISTS eb_report_request ON eb_reports(engagement_id,request_id);
CREATE UNIQUE INDEX IF NOT EXISTS eb_report_version ON eb_reports(assignment_id,report_revision);
CREATE TABLE IF NOT EXISTS eb_evidence_assemblies (assembly_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, report_id TEXT NOT NULL, report_revision INTEGER NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS eb_review_cases (review_case_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, assignment_id TEXT NOT NULL, report_id TEXT NOT NULL, report_revision INTEGER NOT NULL, assembly_id TEXT NOT NULL, phase TEXT NOT NULL, snapshot_revision INTEGER NOT NULL DEFAULT 0, snapshot_hash TEXT, snapshot_body TEXT);
      CREATE TABLE IF NOT EXISTS eb_review_snapshot_revisions (review_case_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, snapshot_hash TEXT NOT NULL, PRIMARY KEY(review_case_id,revision));
      CREATE TABLE IF NOT EXISTS eb_legacy_review_snapshots (
        engagement_id TEXT NOT NULL, review_case_id TEXT NOT NULL, snapshot_revision INTEGER NOT NULL,
        snapshot_hash TEXT NOT NULL, verified_at_read_seq INTEGER NOT NULL,
        PRIMARY KEY(engagement_id,review_case_id,snapshot_revision)
      );
      CREATE TABLE IF NOT EXISTS eb_review_audit_summaries (
        engagement_id TEXT NOT NULL, review_case_id TEXT NOT NULL, snapshot_revision INTEGER NOT NULL,
        source_manifest_digest TEXT NOT NULL, policy_version TEXT NOT NULL, source_read_seq BIGINT NOT NULL,
        summary_digest TEXT NOT NULL, body_checksum TEXT NOT NULL, body TEXT NOT NULL,
        PRIMARY KEY(engagement_id,review_case_id,snapshot_revision,source_manifest_digest,policy_version)
      );
      CREATE TABLE IF NOT EXISTS eb_review_observation_revisions (
        engagement_id TEXT NOT NULL, review_case_id TEXT NOT NULL, observation_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision>0), report_revision INTEGER NOT NULL,
        commit_seq BIGINT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','deferred','resolved')),
        observation TEXT NOT NULL, reason TEXT, submitted_by TEXT NOT NULL, submitted_at TEXT NOT NULL,
        source_body TEXT NOT NULL, escalated_lead_id TEXT,
        PRIMARY KEY(engagement_id,review_case_id,observation_id,revision)
      );
      CREATE INDEX IF NOT EXISTS eb_review_observation_page ON eb_review_observation_revisions(engagement_id,review_case_id,commit_seq,observation_id);
      CREATE TABLE IF NOT EXISTS eb_reviewer_executions (engagement_id TEXT NOT NULL, execution_id TEXT NOT NULL, review_case_id TEXT NOT NULL, assignment_id TEXT NOT NULL, shard_id TEXT NOT NULL, reviewer_principal TEXT NOT NULL, snapshot_revision INTEGER NOT NULL, snapshot_hash TEXT NOT NULL, manifest_hash TEXT NOT NULL, policy_digest TEXT NOT NULL, item_ids TEXT NOT NULL, request_digest TEXT NOT NULL, lease_expires_at TEXT NOT NULL, job_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, generation INTEGER NOT NULL, manager_epoch INTEGER NOT NULL, host_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('begun','unknown','completed','cancelled')), revision INTEGER NOT NULL, execution_body TEXT NOT NULL, result_body TEXT, result_digest TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,execution_id), UNIQUE(engagement_id,job_id));
      CREATE TABLE IF NOT EXISTS eb_assignment_decisions (engagement_id TEXT NOT NULL, assignment_id TEXT NOT NULL, decision_id TEXT NOT NULL, decision_revision INTEGER NOT NULL, decision_digest TEXT NOT NULL, decision_body TEXT NOT NULL, physical_stop_body TEXT NOT NULL, phase TEXT NOT NULL, assignment_revision INTEGER NOT NULL, request_id TEXT NOT NULL, receipt_body TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,assignment_id), UNIQUE(engagement_id,decision_id), UNIQUE(engagement_id,request_id));
      CREATE TABLE IF NOT EXISTS eb_assignment_continuations (engagement_id TEXT NOT NULL, predecessor_assignment_id TEXT NOT NULL, predecessor_job_id TEXT NOT NULL, predecessor_run_id TEXT NOT NULL, successor_assignment_id TEXT NOT NULL, successor_job_id TEXT NOT NULL, review_case_id TEXT NOT NULL, snapshot_hash TEXT NOT NULL, decision_id TEXT NOT NULL, missing_item_ids TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,predecessor_assignment_id), UNIQUE(engagement_id,successor_assignment_id), UNIQUE(engagement_id,decision_id));
      CREATE TABLE IF NOT EXISTS eb_run_relays (engagement_id TEXT NOT NULL, reclaim_id TEXT NOT NULL, predecessor_run_id TEXT NOT NULL, predecessor_attempt_id TEXT NOT NULL, predecessor_generation INTEGER NOT NULL, generation INTEGER NOT NULL, checkpoint_id TEXT, resume_delta TEXT NOT NULL, decision TEXT NOT NULL CHECK(decision IN ('pending','relay','blocked')), reason TEXT, successor_assignment_id TEXT, successor_job_id TEXT, successor_work_item_id TEXT, manager_epoch INTEGER NOT NULL, recovery_incarnation TEXT NOT NULL, created_at TEXT NOT NULL, decided_at TEXT, session_id TEXT, processing_authorization_ref TEXT, completed_steps TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(engagement_id,predecessor_run_id), UNIQUE(engagement_id,reclaim_id));
CREATE UNIQUE INDEX IF NOT EXISTS eb_review_case_report ON eb_review_cases(report_id,report_revision);
CREATE UNIQUE INDEX IF NOT EXISTS eb_final_stop ON eb_runtime_effects(run_id,attempt_id,kind,idempotency_key);
      CREATE TABLE IF NOT EXISTS eb_planner_snapshots (snapshot_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, principal_id TEXT NOT NULL, header TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS eb_planner_snapshot_items (snapshot_id TEXT NOT NULL, ordinal INTEGER NOT NULL, domain TEXT NOT NULL, item_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(snapshot_id,ordinal), UNIQUE(snapshot_id,domain,item_id));
      CREATE TABLE IF NOT EXISTS eb_planner_decisions (engagement_id TEXT NOT NULL, job_id TEXT NOT NULL, decision_id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL, request_digest TEXT NOT NULL, decision_body TEXT NOT NULL, receipt_body TEXT NOT NULL, PRIMARY KEY(engagement_id,job_id), UNIQUE(engagement_id,request_id));
      CREATE TABLE IF NOT EXISTS eb_planner_progress (engagement_id TEXT NOT NULL, job_id TEXT NOT NULL, progress_id TEXT NOT NULL UNIQUE, observed_at TEXT NOT NULL, receipt_body TEXT NOT NULL, PRIMARY KEY(engagement_id,progress_id));
      CREATE TABLE IF NOT EXISTS eb_retest_requests (engagement_id TEXT NOT NULL, request_id TEXT NOT NULL, candidate_id TEXT NOT NULL, initiator_role TEXT NOT NULL CHECK(initiator_role='reviewer'), status TEXT NOT NULL CHECK(status IN ('requested','dispatched','cancelled')), retest_assignment_id TEXT, job_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,request_id));
      CREATE UNIQUE INDEX IF NOT EXISTS eb_retest_requests_candidate ON eb_retest_requests(engagement_id,candidate_id);
      CREATE TABLE IF NOT EXISTS eb_finding_candidates (engagement_id TEXT NOT NULL, candidate_id TEXT NOT NULL, assignment_id TEXT NOT NULL, run_id TEXT NOT NULL, author_member TEXT NOT NULL, claim_body TEXT NOT NULL, evidence_refs TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('open','linked_retest','closed')), retest_assignment_id TEXT, disposition TEXT, disposition_reason TEXT, revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,candidate_id));
      CREATE INDEX IF NOT EXISTS eb_finding_candidates_engagement_status ON eb_finding_candidates(engagement_id,status,created_at);
      CREATE TABLE IF NOT EXISTS eb_threat_hypotheses (engagement_id TEXT NOT NULL, node_id TEXT NOT NULL, stride_category TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('untested','verifying','confirmed','refuted_with_boundary','out_of_scope')), revision INTEGER NOT NULL CHECK(revision >= 1), active_assignment_ids TEXT NOT NULL DEFAULT '[]', evidence_refs TEXT NOT NULL DEFAULT '[]', boundary_note TEXT, last_scope_revision TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,node_id));
      CREATE INDEX IF NOT EXISTS eb_threat_hypotheses_engagement_status ON eb_threat_hypotheses(engagement_id,status,node_id);
      CREATE TABLE IF NOT EXISTS eb_planner_scratchpads (engagement_id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, entries TEXT NOT NULL DEFAULT '[]', archived TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS eb_planner_schedule (engagement_id TEXT PRIMARY KEY, owner_host TEXT NOT NULL, manager_epoch INTEGER NOT NULL, recovery_incarnation TEXT NOT NULL, execution_generation INTEGER NOT NULL, lease_until TEXT NOT NULL, next_tick_at TEXT NOT NULL, pending_job_id TEXT, last_tick_id TEXT, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS eb_planner_semantics (engagement_id TEXT NOT NULL, semantic_digest TEXT NOT NULL, snapshot_id TEXT NOT NULL, snapshot_digest TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE, PRIMARY KEY(engagement_id,semantic_digest));
      CREATE TABLE IF NOT EXISTS eb_planner_retries (engagement_id TEXT NOT NULL, root_job_id TEXT NOT NULL, successor_job_id TEXT UNIQUE, retry_ordinal INTEGER NOT NULL, failed_at TEXT NOT NULL, next_attempt_at TEXT NOT NULL, PRIMARY KEY(engagement_id,root_job_id));
      CREATE TABLE IF NOT EXISTS eb_state_fold_state (engagement_id TEXT PRIMARY KEY, planning_round INTEGER NOT NULL DEFAULT 0, last_folded_at TEXT, last_fold_mode TEXT, last_folded_round INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS eb_state_fold_nodes (engagement_id TEXT NOT NULL, node_id TEXT NOT NULL, node_kind TEXT NOT NULL CHECK(node_kind IN ('asset','assignment')), asset_id TEXT, last_active_round INTEGER NOT NULL, source_digest TEXT NOT NULL, folded_summary_id TEXT, resurrected_at_round INTEGER, body TEXT NOT NULL, PRIMARY KEY(engagement_id,node_id));
      CREATE INDEX IF NOT EXISTS eb_state_fold_nodes_engagement ON eb_state_fold_nodes(engagement_id,folded_summary_id,last_active_round);
      CREATE TABLE IF NOT EXISTS eb_state_fold_summaries (engagement_id TEXT NOT NULL, summary_id TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('incremental','full')), policy_version TEXT NOT NULL, group_key TEXT NOT NULL, source_node_ids TEXT NOT NULL, source_digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','superseded_partial','retired')), summary_text TEXT NOT NULL, recovery_entries TEXT NOT NULL, limitations TEXT NOT NULL, created_at_round INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,summary_id));
      CREATE INDEX IF NOT EXISTS eb_state_fold_summaries_engagement ON eb_state_fold_summaries(engagement_id,state,group_key);
      CREATE TABLE IF NOT EXISTS eb_state_fold_generations (engagement_id TEXT NOT NULL, summary_id TEXT NOT NULL, provider_attempt_id TEXT NOT NULL, job_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL, generation INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,summary_id));
      CREATE TABLE IF NOT EXISTS eb_state_fold_seals (engagement_id TEXT NOT NULL, snapshot_id TEXT NOT NULL, principal_id TEXT NOT NULL, snapshot_digest TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('sealed','full_view_fallback','mandatory_input_too_large')), prompt TEXT, prompt_digest TEXT NOT NULL, byte_length INTEGER NOT NULL, mandatory_byte_length INTEGER NOT NULL, omitted_count INTEGER NOT NULL, policy_version TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,snapshot_id));
      CREATE TABLE IF NOT EXISTS eb_authority_requests (engagement_id TEXT NOT NULL, request_id TEXT NOT NULL, operation TEXT NOT NULL, principal TEXT NOT NULL, request_hash TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(engagement_id,request_id));
      CREATE UNIQUE INDEX IF NOT EXISTS eb_archive_business_request ON eb_authority_requests(request_id) WHERE operation='eb.engagement.archive';
      CREATE TABLE IF NOT EXISTS eb_history_sessions (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, work_run_id TEXT, active_branch TEXT NOT NULL DEFAULT 'main', body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id));
      CREATE TABLE IF NOT EXISTS eb_history_branches (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, branch_id TEXT NOT NULL, parent_branch_id TEXT, fork_event_id TEXT, body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,branch_id));
      CREATE TABLE IF NOT EXISTS eb_history_segments (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, sequence INTEGER NOT NULL, branch_id TEXT NOT NULL CHECK(branch_id='main'), event_id TEXT NOT NULL, parent_event_id TEXT, content_ref TEXT NOT NULL, content_hash TEXT NOT NULL, previous_hash TEXT, descriptor_digest TEXT NOT NULL, body TEXT NOT NULL, ready INTEGER NOT NULL DEFAULT 1 CHECK(ready IN (0,1)), PRIMARY KEY(engagement_id,session_id,branch_id,sequence), UNIQUE(engagement_id,session_id,event_id));
      CREATE TABLE IF NOT EXISTS eb_history_heads (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, branch_id TEXT NOT NULL CHECK(branch_id='main'), sequence INTEGER NOT NULL DEFAULT 0, head_hash TEXT, durable_head TEXT, revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(engagement_id,session_id,branch_id));
      CREATE TABLE IF NOT EXISTS eb_history_compactions (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, branch_id TEXT NOT NULL, operation_id TEXT NOT NULL, request_id TEXT NOT NULL, fence_body TEXT NOT NULL, base_revision INTEGER NOT NULL, retain_from_event_id TEXT NOT NULL, through_sequence INTEGER NOT NULL, host_sections TEXT NOT NULL, original_event_ids TEXT NOT NULL, retained_event_ids TEXT NOT NULL, discarded_event_ids TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('prepared','summary_generated','committed','aborted')), summary_manifest_id TEXT, context_revision INTEGER, body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,operation_id), UNIQUE(engagement_id,session_id,request_id));
      CREATE TABLE IF NOT EXISTS eb_summary_manifests (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, manifest_id TEXT NOT NULL, operation_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,manifest_id), UNIQUE(engagement_id,session_id,operation_id));
      CREATE TABLE IF NOT EXISTS eb_context_revisions (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, body_compressed BLOB NULL, storage_encoding TEXT NOT NULL DEFAULT 'identity', chain_digest TEXT NULL, PRIMARY KEY(engagement_id,session_id,revision));
      CREATE TABLE IF NOT EXISTS eb_committed_evidence_refs (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, content_hash TEXT NOT NULL, artifact_ref TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('context_summary')), created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,content_hash));
      CREATE INDEX IF NOT EXISTS eb_committed_evidence_refs_hash ON eb_committed_evidence_refs(engagement_id,content_hash);
      CREATE TABLE IF NOT EXISTS eb_context_heads (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(engagement_id,session_id));
      CREATE TABLE IF NOT EXISTS eb_history_recall_dispositions (engagement_id TEXT NOT NULL, session_id TEXT NOT NULL, principal_id TEXT NOT NULL, disposition TEXT NOT NULL CHECK(disposition IN ('revoked','restored')), request_id TEXT NOT NULL, recorded_at TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(engagement_id,session_id,principal_id));
CREATE TABLE IF NOT EXISTS eb_reconciliation_receipts (signature TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, manager_epoch INTEGER NOT NULL, revision INTEGER NOT NULL, receipt TEXT NOT NULL, used_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reader_pins (snapshot_id TEXT PRIMARY KEY, engagement_id TEXT NOT NULL, generation INTEGER NOT NULL, read_seq INTEGER NOT NULL, committed_seq INTEGER NOT NULL, projected_seq INTEGER NOT NULL, indexed_seq INTEGER NOT NULL, read_time TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_tenants (tenant_id TEXT PRIMARY KEY, body TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_engagement_tenants (engagement_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eb_domain_events (engagement_id TEXT NOT NULL, tenant_id TEXT NOT NULL CHECK(tenant_id <> ''), sequence INTEGER NOT NULL, domain TEXT NOT NULL, entity_id TEXT NOT NULL, revision INTEGER NOT NULL, idempotency_key TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,sequence), UNIQUE(engagement_id,idempotency_key));
CREATE TABLE IF NOT EXISTS eb_collab_messages (engagement_id TEXT NOT NULL, tenant_id TEXT NOT NULL CHECK(tenant_id <> ''), sequence INTEGER NOT NULL, message_id TEXT NOT NULL, kind TEXT NOT NULL, author_member TEXT NOT NULL, mentions TEXT NOT NULL, work_group_id TEXT, assignment_id TEXT, source_refs TEXT NOT NULL, trust_tier TEXT NOT NULL, confidence TEXT NOT NULL, summary TEXT NOT NULL, correlation_id TEXT NOT NULL, hop_count INTEGER NOT NULL CHECK(hop_count >= 0), payload_digest TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(engagement_id,sequence), UNIQUE(engagement_id,message_id));
CREATE TABLE IF NOT EXISTS eb_roster_members (engagement_id TEXT NOT NULL, tenant_id TEXT NOT NULL CHECK(tenant_id <> ''), name TEXT NOT NULL, role_kind TEXT NOT NULL, state TEXT NOT NULL, work_group_id TEXT, assignment_id TEXT, current_node_id TEXT, model_profile_ref TEXT, revision INTEGER NOT NULL CHECK(revision >= 1), updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,name));
CREATE TABLE IF NOT EXISTS eb_audit_observations (engagement_id TEXT NOT NULL, tenant_id TEXT NOT NULL CHECK(tenant_id <> ''), observation_id TEXT NOT NULL, assignment_id TEXT, scope_revision TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('evidence_gap','history_gap','context_noise','coverage_gap','stalled','conflict','process_violation')), severity TEXT NOT NULL CHECK(severity IN ('low','medium','high')), source_refs TEXT NOT NULL, watermark INTEGER NOT NULL CHECK(watermark >= 0), status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','disposed','accepted')), disposition_ref TEXT, summary TEXT NOT NULL, model_profile_ref TEXT, execution_generation INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(engagement_id,observation_id));
CREATE TABLE IF NOT EXISTS eb_observer_audit_state (engagement_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL CHECK(tenant_id <> ''), audited_watermark INTEGER NOT NULL DEFAULT 0 CHECK(audited_watermark >= 0), completed_runs INTEGER NOT NULL DEFAULT 0 CHECK(completed_runs >= 0), last_job_id TEXT NULL, last_completed_at TEXT NULL, updated_at TEXT NOT NULL);
`;
export const AUTHORITY_SQL_INDEXES = `CREATE UNIQUE INDEX IF NOT EXISTS records_display_id_unique ON records(display_id) WHERE display_id IS NOT NULL; CREATE INDEX IF NOT EXISTS records_engagement_kind_version ON records(engagement_id,kind,version,id); CREATE INDEX IF NOT EXISTS records_engagement_id ON records(engagement_id,id); CREATE INDEX IF NOT EXISTS records_host_state_pending ON records(engagement_id,trust_level,kind,id); CREATE INDEX IF NOT EXISTS object_refs_engagement_kind_id ON object_refs(engagement_id,kind,id); CREATE INDEX IF NOT EXISTS record_versions_engagement_sequence_id ON record_versions(engagement_id,commit_seq,id); CREATE INDEX IF NOT EXISTS proposals_engagement_created_id ON proposals(engagement_id,created_at,id); CREATE INDEX IF NOT EXISTS artifact_catalog_session_time ON artifact_catalog(engagement_id,session_id,stored_at,content_ref); CREATE INDEX IF NOT EXISTS artifact_catalog_category_time ON artifact_catalog(engagement_id,session_id,category,stored_at,content_ref); CREATE INDEX IF NOT EXISTS artifact_catalog_media_time ON artifact_catalog(engagement_id,session_id,media_type,stored_at,content_ref); CREATE INDEX IF NOT EXISTS artifact_catalog_reference_version ON artifact_catalog(engagement_id,session_id,artifact_id,version); CREATE INDEX IF NOT EXISTS artifact_catalog_work_run ON artifact_catalog(engagement_id,session_id,work_run_id,attempt_id,stored_at,content_ref); CREATE INDEX IF NOT EXISTS artifact_chunks_reference ON artifact_chunks(content_ref,ordinal); CREATE INDEX IF NOT EXISTS artifact_history_index_scope ON artifact_history_index(engagement_id,session_id,work_run_id,attempt_id,index_seq,content_ref); CREATE INDEX IF NOT EXISTS execution_catalog_run ON execution_catalog(engagement_id,session_id,work_run_id,attempt_id,sequence,execution_id); CREATE INDEX IF NOT EXISTS artifact_publications_session ON artifact_publications(engagement_id,session_id,phase,updated_at);
CREATE INDEX IF NOT EXISTS records_engagement_kind_id ON records(engagement_id,kind,id); CREATE INDEX IF NOT EXISTS work_runs_engagement_status_lease ON work_runs(engagement_id,status,lease_expires_at,run_id); CREATE INDEX IF NOT EXISTS work_runs_engagement_run ON work_runs(engagement_id,run_id); CREATE INDEX IF NOT EXISTS action_intents_run_status_id ON action_intents(run_id,status,action_id); CREATE INDEX IF NOT EXISTS record_versions_engagement_sequence_id ON record_versions(engagement_id,commit_seq,id); CREATE INDEX IF NOT EXISTS record_versions_engagement_id_sequence ON record_versions(engagement_id,id,commit_seq DESC); CREATE INDEX IF NOT EXISTS record_versions_commit_sequence ON record_versions(commit_seq); CREATE INDEX IF NOT EXISTS proposal_versions_engagement_id_sequence ON proposal_versions(engagement_id,id,commit_seq DESC); CREATE INDEX IF NOT EXISTS events_type_subject_sequence ON events(event_type,subject_id,commit_seq); CREATE INDEX IF NOT EXISTS outbox_unapplied_sequence ON outbox(commit_seq) WHERE status<>'applied'; CREATE INDEX IF NOT EXISTS outbox_commit_sequence ON outbox(commit_seq); CREATE INDEX IF NOT EXISTS eb_history_segments_scope ON eb_history_segments(engagement_id,session_id,branch_id,sequence); CREATE INDEX IF NOT EXISTS eb_context_revisions_scope ON eb_context_revisions(engagement_id,session_id,revision); CREATE INDEX IF NOT EXISTS eb_history_compactions_scope ON eb_history_compactions(engagement_id,session_id,state); CREATE INDEX IF NOT EXISTS eb_summary_manifests_scope ON eb_summary_manifests(engagement_id,session_id,operation_id); CREATE INDEX IF NOT EXISTS eb_collab_messages_engagement_kind ON eb_collab_messages(engagement_id,kind,sequence); CREATE INDEX IF NOT EXISTS eb_roster_members_engagement_state ON eb_roster_members(engagement_id,state,name); CREATE INDEX IF NOT EXISTS eb_audit_observations_engagement_status ON eb_audit_observations(engagement_id,status,watermark,observation_id);`;
export const AUTHORITY_SQL_INITIAL_METADATA = [["schema_version", SCHEMA_VERSION], ["storage_format", AUTHORITY_SQL_SCHEMA_VERSION], ["display_sequence", "1"], ["indexed_seq", "0"]] as const;

/** 直连 engagement_id 的 eb_ 租户表（逐表评估：全部需要租户隔离；P0-C 的 13 张在前，B3-6 补齐其余）。 */
export const EB_TENANT_DIRECT_TABLES = [
  "eb_leads", "eb_candidates", "eb_boards", "eb_assignments", "eb_jobs", "eb_test_plans", "eb_test_items", "eb_scope_revisions", "eb_coverage_projections", "eb_processing_authorizations", "eb_collab_messages", "eb_roster_members", "eb_audit_observations", "eb_observer_audit_state",
  "eb_archive_receipts", "eb_test_item_versions", "eb_provider_budget_accounts", "eb_provider_job_bindings", "eb_provider_requests", "eb_manager_recovery_snapshots", "eb_manager_recoveries", "eb_engagement_control", "eb_planner_authorization_selections", "eb_lead_revisions", "eb_board_versions", "eb_board_operations", "eb_finalizations", "eb_source_snapshots", "eb_source_manifests", "eb_report_revisions", "eb_report_artifacts", "eb_report_qa_records", "eb_report_publications", "eb_residual_dispositions", "eb_residual_watermarks", "eb_runtime_effects", "eb_physical_receipts", "eb_recovery_deliveries", "eb_recovered_report_receipts", "eb_recovery_entries", "eb_historical_action_receipts", "eb_reports", "eb_evidence_assemblies", "eb_review_cases", "eb_legacy_review_snapshots", "eb_review_audit_summaries", "eb_review_observation_revisions", "eb_reviewer_executions", "eb_assignment_decisions", "eb_assignment_continuations", "eb_run_relays", "eb_planner_snapshots", "eb_planner_decisions", "eb_planner_progress", "eb_planner_schedule", "eb_planner_semantics", "eb_planner_retries", "eb_state_fold_state", "eb_state_fold_nodes", "eb_state_fold_summaries", "eb_state_fold_generations", "eb_state_fold_seals", "eb_authority_requests", "eb_history_sessions", "eb_history_branches", "eb_history_segments", "eb_history_heads", "eb_history_compactions", "eb_summary_manifests", "eb_context_revisions", "eb_context_heads", "eb_history_recall_dispositions", "eb_reconciliation_receipts", "eb_planner_scratchpads", "eb_threat_hypotheses", "eb_finding_candidates", "eb_retest_requests", "eb_committed_evidence_refs",
] as const;
/** 无 engagement_id 列的 eb_ 子表：经父表主键 join 解析 engagement（列 → 父表.父键）。 */
export const EB_TENANT_CHILD_TABLES = {
  eb_manager_recovery_items: { column: "snapshot_id", parent: "eb_manager_recovery_snapshots", parentKey: "snapshot_id" },
  eb_processing_bindings: { column: "job_id", parent: "eb_jobs", parentKey: "job_id" },
  eb_job_results: { column: "job_id", parent: "eb_jobs", parentKey: "job_id" },
  eb_review_snapshot_revisions: { column: "review_case_id", parent: "eb_review_cases", parentKey: "review_case_id" },
  eb_planner_snapshot_items: { column: "snapshot_id", parent: "eb_planner_snapshots", parentKey: "snapshot_id" },
} as const;
/** SP-6（F-28 / S-7）：此前未纳入租户隔离的 20 张非 eb_ 核心辅助表（逐表评估：全部承载项目数据，需要租户隔离）。 */
export const CORE_AUXILIARY_TENANT_TABLES = [
  "admission_review_packs", "artifact_catalog_watermarks", "artifact_chunks", "artifact_history_index", "artifact_history_watermarks",
  "artifact_idempotency", "artifact_publications", "artifact_sessions", "artifact_uploads", "checkpoints", "execution_catalog", "idempotency",
  "object_refs", "operation_markers", "outbox", "proposal_versions", "proposals", "reader_pins", "record_versions", "reviews",
] as const;
/** 不含项目数据的核心全局表（逐表评估记录）：不补 tenant_id、不做 RLS。 */
export const CORE_GLOBAL_TABLES = {
  metadata: "部署级键值元数据（schema_version / storage_format / authority_id / display_sequence / indexed_seq）：跨项目共享且不含项目数据；PostgreSQL 由 metadata_immutable_guard 触发器保护不可变键",
} as const;
/** eb_ L2 租户表：engagement→tenant 绑定是唯一事实源，缺绑定插入 fail-closed。 */
export const EB_TENANT_TABLES: readonly string[] = [...EB_TENANT_DIRECT_TABLES, ...Object.keys(EB_TENANT_CHILD_TABLES)];
/** B3-6：非 eb_ 上游核心表纳入 tenant_id 与 PostgreSQL RLS。上游无租户核心单元合同允许无绑定写入（回落缺省租户，或 PG 会话租户）；一旦 engagement 有绑定，tenant_id 必须与之一致。 */
export const CORE_TENANT_TABLES = ["records", "work_runs", "attempts", "artifact_catalog", "events", "action_intents", ...CORE_AUXILIARY_TENANT_TABLES] as const;
/** 触发器托管租户列的表：SQLite 补列 + 触发器，PG 触发器 + RLS。 */
export const TENANT_TRIGGER_TABLES: readonly string[] = [...EB_TENANT_TABLES, ...CORE_TENANT_TABLES];
/** 自带 tenant_id 列、由写入方经 assertTenantBinding 显式赋值的表：仅 RLS，不走触发器。 */
export const TENANT_POLICY_ONLY_TABLES = ["eb_domain_events", "eb_tenants", "eb_engagement_tenants"] as const;
/**
 * 无 engagement_id 的核心关联表：经父表主键解析租户（列 → 父表.父键）。PostgreSQL 上父租户必须经 SECURITY DEFINER 函数读取：
 * FORCE RLS 下租户会话看不到其它租户的父行，INVOKER 子查询会返回 NULL 并让跨租户 FK 伪造静默落回攻击者的会话租户。
 */
const CORE_JOIN_PARENTS = {
  checkpoints: { column: "run_id", parent: "work_runs", parentKey: "run_id", pgResolver: "taric_work_run_tenant" },
  action_intents: { column: "run_id", parent: "work_runs", parentKey: "run_id", pgResolver: "taric_work_run_tenant" },
  reviews: { column: "proposal_id", parent: "proposals", parentKey: "id", pgResolver: "taric_proposal_tenant" },
  artifact_chunks: { column: "content_ref", parent: "artifact_catalog", parentKey: "content_ref", pgResolver: "taric_catalog_tenant" },
  outbox: { column: "commit_seq", parent: "events", parentKey: "commit_seq", pgResolver: "taric_event_tenant" },
} as const;
/** PostgreSQL RLS 覆盖清单 = 全部 eb_ 租户表 + 非 eb_ 核心表 + 注册表/域事件。 */
export const AUTHORITY_TENANT_TABLES: readonly string[] = [...TENANT_TRIGGER_TABLES, ...TENANT_POLICY_ONLY_TABLES];
/** 不含项目语义的全局 eb_ 表及理由（逐表评估记录；新增 eb_ 表必须进入租户清单或此处，由 disposition 合同测试钉死）。 */
export const EB_GLOBAL_TABLES = {
  eb_active_engagement: "单例活动项目槽位：进程级运行态指针，不含项目数据；租户模式下无 engagementId 的槽位查询已由 EZ 侧 fail-closed 拒绝",
  eb_bootstrap_requests: "全局部署 bootstrap 幂等回执：按 principal+request_id 去重，不隶属于任一项目",
} as const;

type EbTenantDisposition = { readonly disposition: "tenant"; readonly engagement: "direct" | "join" | "explicit" } | { readonly disposition: "global"; readonly reason: string };
/** 逐表处置清单：全部 eb_* 表（含 eb_domain_events）要么租户隔离，要么全局并记录理由。 */
export const EB_TENANT_TABLE_DISPOSITION: Readonly<Record<string, EbTenantDisposition>> = Object.freeze(Object.fromEntries([
  ...EB_TENANT_DIRECT_TABLES.map(table => [table, { disposition: "tenant", engagement: "direct" } as EbTenantDisposition]),
  ...Object.keys(EB_TENANT_CHILD_TABLES).map(table => [table, { disposition: "tenant", engagement: "join" } as EbTenantDisposition]),
  ["eb_domain_events", { disposition: "tenant", engagement: "explicit" } as EbTenantDisposition],
  ["eb_tenants", { disposition: "tenant", engagement: "explicit" } as EbTenantDisposition],
  ["eb_engagement_tenants", { disposition: "tenant", engagement: "explicit" } as EbTenantDisposition],
  // SP-6：全部核心表逐表登记，使 sql-schema.ts 的每张表都有处置（租户隔离或全局+理由）
  ...CORE_TENANT_TABLES.map(table => [table, { disposition: "tenant", engagement: table in CORE_JOIN_PARENTS || table === "events" ? "join" : "direct" } as EbTenantDisposition]),
  ...Object.entries(EB_GLOBAL_TABLES).map(([table, reason]) => [table, { disposition: "global", reason } as EbTenantDisposition]),
  ...Object.entries(CORE_GLOBAL_TABLES).map(([table, reason]) => [table, { disposition: "global", reason } as EbTenantDisposition]),
]));

/** events 行→engagement 解析：payload.engagement_id 优先，其次 subject_id 所指的 object_refs / proposals / work_runs。 */
function eventEngagement(dialect: "sqlite" | "postgresql", row: string): string {
  const payloadEngagement = dialect === "sqlite" ? `json_extract(${row}.payload,'$.engagement_id')` : `(${row}.payload::jsonb->>'engagement_id')`;
  return `COALESCE(${payloadEngagement},(SELECT engagement_id FROM object_refs WHERE id=${row}.subject_id),(SELECT engagement_id FROM proposals WHERE id=${row}.subject_id),(SELECT engagement_id FROM work_runs WHERE run_id=${row}.subject_id))`;
}
type CoreJoinParent = { column: string; parent: string; parentKey: string; pgResolver: string };
const coreJoinParent = (table: string): CoreJoinParent | undefined => (CORE_JOIN_PARENTS as Record<string, CoreJoinParent>)[table];
/** 行→engagement 解析：直连 engagement_id 列、父表 join、或 events 由 payload.engagement_id / subject_id 归属解析。 */
function tenantEngagement(table: string, dialect: "sqlite" | "postgresql", row: string): string {
  const child = (EB_TENANT_CHILD_TABLES as Record<string, { column: string; parent: string; parentKey: string }>)[table];
  if (child) return `(SELECT engagement_id FROM ${child.parent} WHERE ${child.parentKey}=${row}.${child.column})`;
  const join = coreJoinParent(table);
  if (join) {
    if (join.parent === "events") return `(SELECT ${eventEngagement(dialect, join.parent)} FROM events WHERE events.${join.parentKey}=${row}.${join.column})`;
    return `(SELECT engagement_id FROM ${join.parent} WHERE ${join.parentKey}=${row}.${join.column})`;
  }
  if (table === "events") return eventEngagement(dialect, row);
  return `${row}.engagement_id`;
}
/** PostgreSQL 行→租户解析：关联表经 SECURITY DEFINER 父租户函数（能看见其它租户的父行），其余表经 engagement 绑定。 */
function pgTenantOf(table: string, row: string): string {
  const join = coreJoinParent(table);
  return join ? `${join.pgResolver}(${row}.${join.column})` : `taric_engagement_tenant(${tenantEngagement(table, "postgresql", row)})`;
}
/** 换绑守卫键：禁止 UPDATE 把一行挪到其他 engagement / 父记录 / run / subject。 */
function tenantRowKey(table: string, row: string): string {
  const child = (EB_TENANT_CHILD_TABLES as Record<string, { column: string }>)[table];
  if (child) return `${row}.${child.column}`;
  const join = coreJoinParent(table);
  if (join) return `${row}.${join.column}`;
  return table === "events" ? `${row}.subject_id` : `${row}.engagement_id`;
}
const isEbTenantTable = (table: string): boolean => EB_TENANT_TABLES.includes(table);

function sqliteTenantTriggers(table: string): string {
  const tenantOf = `(SELECT b.tenant_id FROM eb_engagement_tenants b WHERE b.engagement_id=${tenantEngagement(table, "sqlite", "NEW")})`;
  const key = tenantRowKey(table, "NEW");
  if (isEbTenantTable(table)) {
    return `CREATE TRIGGER IF NOT EXISTS ${table}_tenant_required BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'tenant_binding_missing') WHERE NOT EXISTS (SELECT 1 FROM eb_engagement_tenants b WHERE b.engagement_id=${tenantEngagement(table, "sqlite", "NEW")}); SELECT RAISE(ABORT,'tenant_binding_mismatch') WHERE NEW.tenant_id<>'' AND NEW.tenant_id<>${tenantOf}; END;
CREATE TRIGGER IF NOT EXISTS ${table}_tenant_assign AFTER INSERT ON ${table} BEGIN UPDATE ${table} SET tenant_id=${tenantOf} WHERE rowid=NEW.rowid; END;
DROP TRIGGER IF EXISTS ${table}_tenant_nonempty;
CREATE TRIGGER ${table}_tenant_nonempty BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'tenant_binding_missing') WHERE NEW.tenant_id='' OR NOT EXISTS (SELECT 1 FROM eb_engagement_tenants b WHERE b.engagement_id=${tenantEngagement(table, "sqlite", "NEW")}); SELECT RAISE(ABORT,'tenant_binding_mismatch') WHERE ${key}<>${tenantRowKey(table, "OLD")} OR NEW.tenant_id<>${tenantOf}; END;`;
  }
  const resolved = `COALESCE(${tenantOf},'${EZ_DEFAULT_TENANT_ID}')`;
  return `CREATE TRIGGER IF NOT EXISTS ${table}_tenant_claim BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT,'tenant_binding_mismatch') WHERE NEW.tenant_id<>'' AND NEW.tenant_id<>${resolved}; END;
CREATE TRIGGER IF NOT EXISTS ${table}_tenant_assign AFTER INSERT ON ${table} BEGIN UPDATE ${table} SET tenant_id=${resolved} WHERE rowid=NEW.rowid AND NEW.tenant_id=''; END;
DROP TRIGGER IF EXISTS ${table}_tenant_nonempty;
CREATE TRIGGER ${table}_tenant_nonempty BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'tenant_binding_mismatch') WHERE ${key}<>${tenantRowKey(table, "OLD")} OR NEW.tenant_id<>${resolved}; END;`;
}

/** SQLite：INSERT 按绑定回填 tenant_id；BEFORE UPDATE 禁止清空/篡改 tenant_id 或换绑归属键。eb_ 表缺绑定 fail-closed；核心表缺绑定回落缺省租户。 */
export const AUTHORITY_SQL_TENANT_TRIGGERS = TENANT_TRIGGER_TABLES.map(sqliteTenantTriggers).join("\n");

/** 三个 SQLite 初始化/迁移点共用：必须在同一写事务内执行，补列回填存量行并建触发器，随后调用 assertSqliteTenantBindingsComplete 断言零空 tenant_id（否则抛 conflict 回滚）。 */
export function sqliteTenantLayoutStatements(columnsOf: (table: string) => readonly string[]): string[] {
  const statements: string[] = [];
  for (const table of TENANT_TRIGGER_TABLES) {
    if (!columnsOf(table).includes("tenant_id")) statements.push(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT ''`);
    const binding = `(SELECT b.tenant_id FROM eb_engagement_tenants b WHERE b.engagement_id=${tenantEngagement(table, "sqlite", table)})`;
    statements.push(isEbTenantTable(table)
      ? `UPDATE ${table} SET tenant_id=${binding} WHERE tenant_id='' AND EXISTS (SELECT 1 FROM eb_engagement_tenants b WHERE b.engagement_id=${tenantEngagement(table, "sqlite", table)})`
      : `UPDATE ${table} SET tenant_id=COALESCE(${binding},'${EZ_DEFAULT_TENANT_ID}') WHERE tenant_id=''`);
  }
  statements.push(AUTHORITY_SQL_TENANT_TRIGGERS);
  return statements;
}

/** 与 PostgreSQL CHECK(tenant_id <> '') 平价：三个 SQLite 初始化/迁移点在同事务执行 sqliteTenantLayoutStatements 后调用，若存在未绑定历史行立即抛 conflict 回滚。 */
export function assertSqliteTenantBindingsComplete(hasEmptyTenantRow: (table: string) => boolean): void {
  const unbound = TENANT_TRIGGER_TABLES.filter(hasEmptyTenantRow);
  if (unbound.length) {
    throw new ContractValidationError("conflict", `SQLite 租户迁移失败：存在未绑定租户的历史行 (${unbound.join(", ")})`);
  }
}

/** 只读布局门：覆盖清单任一表缺 tenant_id 列即 fail-closed（migrateSchema === false 与 PG 运行时就绪检查共用）。 */
export function missingTenantLayout(columns: readonly { table_name: string; column_name: string; data_type?: string }[]): string[] {
  return AUTHORITY_TENANT_TABLES
    .filter((table) => !columns.some((row) => row.table_name === table && row.column_name === "tenant_id" && row.data_type === "text"))
    .map((table) => `${table}.tenant_id`);
}

function pgTenantLayout(table: string): string {
  const strict = isEbTenantTable(table);
  const join = coreJoinParent(table);
  const tableEngagement = tenantEngagement(table, "postgresql", table);
  // 关联表的回填经 SECURITY DEFINER 父租户函数（迁移角色 BYPASSRLS，能看见全部父行）；其余表经 engagement 绑定。
  const backfill = strict
    ? `UPDATE ${table} SET tenant_id=b.tenant_id FROM eb_engagement_tenants b WHERE b.engagement_id=${tableEngagement} AND ${table}.tenant_id='';`
    : join
      ? `UPDATE ${table} SET tenant_id=${pgTenantOf(table, table)} WHERE tenant_id='' AND ${pgTenantOf(table, table)} IS NOT NULL;\nUPDATE ${table} SET tenant_id='${EZ_DEFAULT_TENANT_ID}' WHERE tenant_id='';`
      : `UPDATE ${table} SET tenant_id=COALESCE(b.tenant_id,'${EZ_DEFAULT_TENANT_ID}') FROM eb_engagement_tenants b WHERE b.engagement_id=${tableEngagement} AND ${table}.tenant_id='';\nUPDATE ${table} SET tenant_id='${EZ_DEFAULT_TENANT_ID}' WHERE tenant_id='';`;
  // 核心表在租户会话内无法解析归属时落到会话租户（绝不落到缺省租户，否则被 RLS WITH CHECK 拒绝）；无会话租户时回落缺省租户（本地单租户迁移）。
  const sessionTenant = `NULLIF(current_setting('${PG_TENANT_SESSION_SETTING}', true),'')`;
  const resolved = strict ? "tid" : `COALESCE(tid, ${sessionTenant}, '${EZ_DEFAULT_TENANT_ID}')`;
  // 关联表的父行若属于其它租户，显式拒绝（而不是把子行落回会话租户后再被 RLS 以 42501 拒绝）：跨租户 FK 伪造必须报 tenant_binding_mismatch。
  // 只在会话本身带租户时判定：无会话租户（迁移角色 / 本地单租户）仍按 resolved 落到父租户，由 RLS 或 BYPASSRLS 决定能否写入
  const parentGuard = join && !strict ? `IF ${sessionTenant} IS NOT NULL AND tid IS NOT NULL AND tid IS DISTINCT FROM ${sessionTenant} THEN RAISE EXCEPTION 'tenant_binding_mismatch: parent row belongs to tenant %, session is %', tid, ${sessionTenant}; END IF;\n    ` : "";
  const insert = strict
    ? `IF tid IS NULL THEN RAISE EXCEPTION 'tenant_binding_missing'; END IF;
    IF COALESCE(NEW.tenant_id,'') <> '' AND NEW.tenant_id <> tid THEN RAISE EXCEPTION 'tenant_binding_mismatch'; END IF;
    NEW.tenant_id := tid;`
    : `${parentGuard}IF COALESCE(NEW.tenant_id,'') <> '' AND NEW.tenant_id <> ${resolved} THEN RAISE EXCEPTION 'tenant_binding_mismatch'; END IF;
    NEW.tenant_id := ${resolved};`;
  const update = strict
    ? `IF tid IS NULL THEN RAISE EXCEPTION 'tenant_binding_missing'; END IF;
    IF ${tenantRowKey(table, "NEW")} IS DISTINCT FROM ${tenantRowKey(table, "OLD")} OR NEW.tenant_id IS DISTINCT FROM tid THEN RAISE EXCEPTION 'tenant_binding_mismatch'; END IF;`
    : `${parentGuard}IF ${tenantRowKey(table, "NEW")} IS DISTINCT FROM ${tenantRowKey(table, "OLD")} OR NEW.tenant_id IS DISTINCT FROM ${resolved} THEN RAISE EXCEPTION 'tenant_binding_mismatch'; END IF;`;
  return `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT '';
${backfill}
CREATE OR REPLACE FUNCTION ${table}_tenant_guard() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $fn$
DECLARE tid TEXT;
BEGIN
  tid := ${pgTenantOf(table, "NEW")};
  IF TG_OP = 'INSERT' THEN
    ${insert}
  ELSE
    ${update}
  END IF;
  RETURN NEW;
END $fn$;
DROP TRIGGER IF EXISTS ${table}_tenant_guard ON ${table};
CREATE TRIGGER ${table}_tenant_guard BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${table}_tenant_guard();
ALTER TABLE ${table} ALTER COLUMN tenant_id DROP DEFAULT;
ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${table}_tenant_nonempty;
ALTER TABLE ${table} ADD CONSTRAINT ${table}_tenant_nonempty CHECK (tenant_id <> '');
${pgTenantPolicy(table)}`;
}

/** 每张覆盖表启用并强制 RLS：表 owner 亦受策略约束，运行时角色必须是非 owner、无 BYPASSRLS 的受限角色。 */
function pgTenantPolicy(table: string): string {
  const sessionTenant = `current_setting('${PG_TENANT_SESSION_SETTING}', true)`;
  return `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${table} FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON ${table};
CREATE POLICY tenant_isolation ON ${table} USING (tenant_id = ${sessionTenant}) WITH CHECK (tenant_id = ${sessionTenant});`;
}

/** 注册表（eb_tenants / eb_engagement_tenants）亦受 RLS 保护：跨租户直接读取不可能；engagement→tenant 解析经 SECURITY DEFINER 的 taric_engagement_tenant 由迁移角色（BYPASSRLS）执行。 */
/**
 * 核心关联表的父租户解析函数（按父表归组）。两条 PostgreSQL 规则决定了它们的写法：
 * 1. LANGUAGE sql 函数在创建时校验列引用，因此每个函数必须紧跟在父表的 tenant_id 布局之后创建；
 * 2. 参数名与列名相同时列名优先（`w.run_id = run_id` 会退化成恒真并返回任意行的租户），所以参数一律带 p_ 前缀。
 */
const PG_JOIN_TENANT_DEFINERS: Readonly<Record<string, string>> = {
  work_runs: `CREATE OR REPLACE FUNCTION taric_work_run_tenant(p_run_id TEXT) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT w.tenant_id FROM work_runs w WHERE w.run_id = p_run_id $fn$;`,
  proposals: `CREATE OR REPLACE FUNCTION taric_proposal_tenant(p_proposal_id TEXT) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT p.tenant_id FROM proposals p WHERE p.id = p_proposal_id $fn$;`,
  artifact_catalog: `CREATE OR REPLACE FUNCTION taric_catalog_tenant(p_content_ref TEXT) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT c.tenant_id FROM artifact_catalog c WHERE c.content_ref = p_content_ref $fn$;`,
  events: `CREATE OR REPLACE FUNCTION taric_event_tenant(p_commit_seq BIGINT) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT e.tenant_id FROM events e WHERE e.commit_seq = p_commit_seq $fn$;`,
};
export const AUTHORITY_PG_TENANT_DEFINERS = `CREATE OR REPLACE FUNCTION taric_engagement_tenant(engagement TEXT) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id = engagement $fn$;
${Object.values(PG_JOIN_TENANT_DEFINERS).join("\n")}`;

/**
 * PostgreSQL metadata 不可变键守卫（SP-6 §4.1）：受限运行时角色保留 UPDATE 权限（store.commit 更新 display_sequence、
 * updateIndexedWatermark 更新 indexed_seq），由 BEFORE 触发器拒绝一切 INSERT / DELETE 以及对其它键的 UPDATE。
 * 必须在元数据种子语句之后创建：种子是幂等重跑的，武装后的 INSERT 会被守卫拒绝。
 */
export const AUTHORITY_PG_METADATA_GUARD = `CREATE OR REPLACE FUNCTION metadata_immutable_guard() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT AS $fn$
BEGIN
  -- 计数器只接受非负十进制整数：非数字值会让 authorityDrift 对所有租户报计数器漂移并阻断全部写入
  IF TG_OP = 'UPDATE' AND NEW.key = OLD.key AND NEW.key IN ('display_sequence', 'indexed_seq') AND NEW.value ~ '^[0-9]+$' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'metadata_immutable: only display_sequence and indexed_seq may be updated; metadata rows cannot be inserted, deleted or otherwise changed';
END $fn$;
DROP TRIGGER IF EXISTS metadata_immutable_guard ON metadata;
CREATE TRIGGER metadata_immutable_guard BEFORE INSERT OR UPDATE OR DELETE ON metadata FOR EACH ROW EXECUTE FUNCTION metadata_immutable_guard();`;

/** events 纳入 RLS 后，nextEvent 的 commit_seq/prev_hash 不能按租户可见行计算（会分叉碰撞）；链头由 SECURITY DEFINER 函数以表 owner 身份全局读取。 */
export const AUTHORITY_PG_AUDIT_HEAD = `CREATE OR REPLACE FUNCTION taric_audit_head() RETURNS TABLE(next_seq BIGINT, prev_hash TEXT) LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT COALESCE(MAX(events.commit_seq),0)+1, (SELECT e.hash FROM events e ORDER BY e.commit_seq DESC LIMIT 1) FROM events $fn$;
CREATE OR REPLACE FUNCTION taric_audit_prev_hash(p_commit_seq BIGINT) RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path FROM CURRENT AS $fn$ SELECT e.hash FROM events e WHERE e.commit_seq = p_commit_seq - 1 $fn$;`;
/** taric_audit_prev_hash 只返回全局链上前一个事件的哈希：租户视图下的审计链校验用它核对跨缺口的前驱，不暴露其它租户的事件内容。 */

/** FORCE ROW LEVEL SECURITY 下 definer 函数（taric_engagement_tenant / taric_audit_head）以 owner 身份执行也会被策略过滤，除非该角色 BYPASSRLS；超级用户自行显式授予，否则 fail-closed。 */
export const AUTHORITY_PG_MIGRATOR_BYPASS = `DO $fn$
DECLARE me RECORD;
BEGIN
  SELECT rolsuper, rolbypassrls INTO me FROM pg_catalog.pg_roles WHERE rolname = current_user;
  IF me.rolsuper THEN
    EXECUTE format('ALTER ROLE %I BYPASSRLS', current_user);
  ELSIF NOT me.rolbypassrls THEN
    RAISE EXCEPTION 'authority migrator % requires BYPASSRLS (or superuser) to own definer functions under FORCE ROW LEVEL SECURITY', current_user;
  END IF;
END $fn$;`;

/** PostgreSQL：definer 函数先行；触发器回填 tenant_id 并禁止篡改/换绑；每张覆盖表强制 RLS 按会话租户读写双向过滤。 */
export const AUTHORITY_PG_TENANT_LAYOUT = [
  AUTHORITY_PG_MIGRATOR_BYPASS,
  // engagement 绑定解析函数先于全部触发器函数；父租户解析函数各自紧跟在父表布局之后（创建时校验列引用）
  AUTHORITY_PG_TENANT_DEFINERS.split("\n")[0]!,
  ...TENANT_TRIGGER_TABLES.flatMap((table) => [pgTenantLayout(table), ...Object.keys(PG_JOIN_TENANT_DEFINERS).includes(table) ? [PG_JOIN_TENANT_DEFINERS[table]!] : []]),
  ...TENANT_POLICY_ONLY_TABLES.map(pgTenantPolicy),
  AUTHORITY_PG_AUDIT_HEAD,
].join("\n");
