import test from "node:test";
import assert from "node:assert/strict";
import { SCHEMA_VERSION } from "@taric/schemas";
import { AuthorityStore, PostgresAuthorityStore, ContractValidationError, POSTGRES_MIGRATIONS, AUTHORITY_BACKEND_METHODS, AUTHORITY_SQL_SCHEMA_VERSION, uuidv7 } from "../dist/index.js";
import { selectionPrimaryKey, invalidSelectionPrimaryKeys } from "./helpers/postgres-selection-layout.mjs";

const AUDIT_OBS_COLUMNS = [
  ...["engagement_id", "tenant_id", "observation_id", "assignment_id", "scope_revision", "kind", "severity", "source_refs", "status", "disposition_ref", "summary", "model_profile_ref", "created_at", "updated_at"].map(column_name => ({ table_name: "eb_audit_observations", column_name, data_type: "text" })),
  ...["watermark", "execution_generation"].map(column_name => ({ table_name: "eb_audit_observations", column_name, data_type: "integer" })),
];
const AUDIT_OBS_MISSING = [
  "eb_audit_observations.engagement_id",
  "eb_audit_observations.tenant_id",
  "eb_audit_observations.observation_id",
  "eb_audit_observations.assignment_id",
  "eb_audit_observations.scope_revision",
  "eb_audit_observations.kind",
  "eb_audit_observations.severity",
  "eb_audit_observations.source_refs",
  "eb_audit_observations.watermark",
  "eb_audit_observations.status",
  "eb_audit_observations.disposition_ref",
  "eb_audit_observations.summary",
  "eb_audit_observations.model_profile_ref",
  "eb_audit_observations.execution_generation",
  "eb_audit_observations.created_at",
  "eb_audit_observations.updated_at",
];
const AUDIT_STATE_COLUMNS = [
  ...["engagement_id", "tenant_id", "last_job_id", "last_completed_at", "updated_at"].map(column_name => ({ table_name: "eb_observer_audit_state", column_name, data_type: "text" })),
  ...["audited_watermark", "completed_runs"].map(column_name => ({ table_name: "eb_observer_audit_state", column_name, data_type: "integer" })),
];
const AUDIT_STATE_MISSING = [
  "eb_observer_audit_state.engagement_id",
  "eb_observer_audit_state.tenant_id",
  "eb_observer_audit_state.audited_watermark",
  "eb_observer_audit_state.completed_runs",
  "eb_observer_audit_state.last_job_id",
  "eb_observer_audit_state.last_completed_at",
  "eb_observer_audit_state.updated_at",
];
const AUDIT_STATE_MISSING_WITHOUT_TENANT = AUDIT_STATE_MISSING.filter((column) => column !== "eb_observer_audit_state.tenant_id");
import { AUTHORITY_TENANT_TABLES } from "../dist/index.js";
/** B3-6 全表多租户布局门：覆盖清单每表必须有 tenant_id 列（migrate:false 与只读就绪检查共用）。 */
const TENANT_COLUMNS = AUTHORITY_TENANT_TABLES.map((table_name) => ({ table_name, column_name: "tenant_id", data_type: "text" }));
const TENANT_MISSING = AUTHORITY_TENANT_TABLES.map((table) => `${table}.tenant_id`);
/** migrate:false 布局门同时要求上下文修订链摘要列与作业挂起原因列；完整布局夹具必须携带。 */
const CHAIN_AND_HOLD_COLUMNS = [
  { table_name: "eb_context_revisions", column_name: "chain_digest", data_type: "text" },
  { table_name: "eb_jobs", column_name: "hold_reason", data_type: "text" },
];
/** 诊断 details.missing 上限；超出部分被截断。 */
const DIAGNOSTIC_MISSING_LIMIT = 32;
/** eb_audit_observations.tenant_id 由全表租户布局夹具提供时，审计观察布局门不再重复报告该列。 */
const AUDIT_OBS_MISSING_WITHOUT_TENANT = AUDIT_OBS_MISSING.filter((column) => column !== "eb_audit_observations.tenant_id");

test("PostgreSQL uses the shared complete Core method surface without startup queries", async () => {
  let queries = 0;
  const queryable = { async query() { queries++; throw new Error("unexpected startup mutation"); } };
  const store = new PostgresAuthorityStore(queryable, { profile: "multi_host_authority", schema: "isolated_contract" });
  assert.ok(store instanceof AuthorityStore, "SQL adapters share the same governance implementation");
  for (const method of AUTHORITY_BACKEND_METHODS) assert.equal(typeof store[method], "function", method);
  assert.equal(queries, 0);
  assert.equal(store.manifest().runtime_state, "disabled");
  assert.equal(store.manifest().primitive_state, "uninitialized");
  await store.close();
  assert.equal(queries, 0);
});

test("invalid PostgreSQL profile and schema fail before any database access", () => {
  const queryable = { async query() { throw new Error("must not query"); } };
  assert.throws(() => new PostgresAuthorityStore(queryable, { profile: "single_host_sqlite" }), ContractValidationError);
  assert.throws(() => new PostgresAuthorityStore(queryable, { profile: "multi_host_authority", schema: 'target"; DROP SCHEMA public' }), ContractValidationError);
});

test("selected PostgreSQL migration failure rolls back and never advertises readiness", async () => {
  const statements = [];
  const store = new PostgresAuthorityStore({ async query(sql) {
    statements.push(sql);
    if (sql.includes("information_schema.columns")) return { rows: [] };
    if (sql.includes("CREATE TABLE IF NOT EXISTS records")) throw new Error("injected migration failure");
    return { rows: [] };
  } }, { profile: "multi_host_authority", schema: "isolated_rollback" });
  await assert.rejects(store.migrate(), /injected migration failure/);
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.equal(statements.includes("COMMIT"), false);
  assert.equal(store.manifest().primitive_state, "uninitialized");
  assert.equal(store.manifest().runtime_state, "disabled");
  await store.close();
});

test("PostgreSQL rejects the prior SQL layout before any migration write", async () => {
  const statements = [];
  const store = new PostgresAuthorityStore({ async query(sql, values = []) {
    statements.push({ sql, values });
    if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED" || sql === "ROLLBACK") return { rows: [] };
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
    if (sql.includes("information_schema.columns")) return { rows: [
      { table_name: "metadata", column_name: "key", data_type: "text" },
      { table_name: "metadata", column_name: "value", data_type: "text" },
      { table_name: "records", column_name: "id", data_type: "text" },
      { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
    ] };
    if (sql.includes("key='schema_version'")) return { rows: [{ value: "1.0.0" }] };
    if (sql.includes("key='storage_format'")) return { rows: [{ value: "authority-sql/4" }] };
    throw new Error(`unexpected query: ${sql}`);
  } }, { profile: "multi_host_authority", schema: "isolated_old_layout" });
  await assert.rejects(store.migrate(), (error) => {
    assert.equal(error.code, "unsupported_schema_version");
    assert.equal(error.details.expected.storage_format, AUTHORITY_SQL_SCHEMA_VERSION);
    assert.equal(error.details.observed.storage_format, "authority-sql/4");
    return true;
  });
  assert.equal(statements.some(({ sql }) => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  await store.close();
});

test("shared SQL migrations declare every runtime persistence domain", () => {
  const sql = POSTGRES_MIGRATIONS.map((migration) => migration.sql).join("\n");
  for (const table of ["proposals", "proposal_versions", "reviews", "object_refs", "checkpoints", "action_intents", "artifact_sessions", "artifact_catalog", "artifact_chunks", "artifact_history_index", "artifact_history_watermarks", "artifact_publications", "artifact_idempotency", "work_runs", "attempts", "events", "outbox", "record_versions", "reader_pins", "eb_audit_observations", "eb_observer_audit_state"]) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
  }
  assert.doesNotMatch(sql, /AUTOINCREMENT/);
  // JSON 以 text 存储；events 租户触发器按 payload::jsonb 解析归属属于 PG 表达式而非表 DDL。
  assert.doesNotMatch(sql, /CREATE TABLE[^;]*jsonb/i);
  assert.match(sql, /eb_manager_recovery_snapshots \(snapshot_seq BIGSERIAL PRIMARY KEY, snapshot_id TEXT NOT NULL UNIQUE/);
  assert.match(sql, /eb_context_revisions \([^)]*body_compressed BYTEA NULL, storage_encoding TEXT NOT NULL DEFAULT 'identity'/);
  assert.doesNotMatch(sql, /\bBLOB\b/i);
  assert.match(sql, /display_id.*UNIQUE|UNIQUE INDEX.*records_display_id_unique/);
  assert.match(sql, /search_vector tsvector GENERATED ALWAYS/);
  assert.match(sql, /artifact_history_index_fts ON artifact_history_index USING GIN/);
  assert.match(sql, /storage_format/);
});

test("invalid shared backup is rejected before PostgreSQL initialization or mutation", async () => {
  const source = new AuthorityStore();
  let queries = 0;
  const destination = new PostgresAuthorityStore({ async query() { queries++; throw new Error("must not initialize for invalid input"); } }, { profile: "multi_host_authority" });
  try {
    const engagement = await source.initializeEngagement({ name: "valid backup source", scope: { allowed_targets: ["https://restore.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:restore-fixture" } });
    const backup = await source.exportSnapshot(engagement.id);
    await assert.rejects(destination.restore({ ...backup, hash: `sha256:${"0".repeat(64)}` }), (error) => error.code === "validation_error");
    await assert.rejects(destination.restore({ ...backup, schema_version: "99.0.0" }), (error) => error.code === "unsupported_schema_version");
    assert.equal(queries, 0);
    assert.equal(destination.manifest().runtime_state, "disabled");
  } finally { await source.close(); await destination.close(); }
});

test("closing a PostgreSQL adapter preserves its operator-owned pool", async () => {
  let ended = false;
  const store = new PostgresAuthorityStore({ async query() { return { rows: [] }; }, async end() { ended = true; } }, { profile: "multi_host_authority" });
  await store.close();
  assert.equal(ended, false);
});


test("PostgreSQL 禁用迁移且缺少授权选择布局时在执行前拒绝", async () => {
  const statements = [];
  const store = new PostgresAuthorityStore({ async query(sql) {
    statements.push(sql);
    if (sql.includes("information_schema.columns")) return { rows: [
      { table_name: "metadata", column_name: "value", data_type: "text" },
      { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
    ] };
    if (sql.includes("key='schema_version'")) return { rows: [{ value: SCHEMA_VERSION }] };
    if (sql.includes("key='storage_format'")) return { rows: [{ value: AUTHORITY_SQL_SCHEMA_VERSION }] };
    if (sql.includes("key='authority_id'")) return { rows: [{ value: uuidv7() }] };
    return { rows: [] };
  } }, { schema: "isolated_selection", migrate: false });
  try {
    await assert.rejects(store.migrate(), (error) => {
      assert.equal(error.code, "unsupported_schema_version");
      assert.equal(error.details.failed_marker, "authority.layout");
      assert.deepEqual(error.details.missing, ["eb_manager_recovery_snapshots.fingerprint", "<redacted>", "eb_manager_recovery_snapshots.items_pruned", "eb_context_revisions.body_compressed", "eb_context_revisions.storage_encoding", "eb_context_revisions.chain_digest", "eb_jobs.hold_reason", "<redacted>", "<redacted>", "<redacted>", ...AUDIT_OBS_MISSING, ...AUDIT_STATE_MISSING.slice(0, DIAGNOSTIC_MISSING_LIMIT - 26)]);
      return true;
    });
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(statements.some(sql => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  } finally { await store.close(); }
});

for (const [label, overrides] of [["合法单列主键", {}], ...invalidSelectionPrimaryKeys]) {
  test(`PostgreSQL 禁用迁移检查授权选择主键：${label}`, async () => {
    const statements = [];
    const schema = "isolated_selection";
    const store = new PostgresAuthorityStore({ async query(sql, values = []) {
      statements.push({ sql, values });
      if (sql.includes("information_schema.columns")) return { rows: [
        { table_name: "metadata", column_name: "value", data_type: "text" },
        { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
        { table_name: "eb_manager_recovery_snapshots", column_name: "fingerprint", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "change_token", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "items_pruned", data_type: "integer" },
        { table_name: "eb_context_revisions", column_name: "body_compressed", data_type: "bytea" },
        { table_name: "eb_context_revisions", column_name: "storage_encoding", data_type: "text" },
        ...CHAIN_AND_HOLD_COLUMNS,
        ...["engagement_id", "processing_authorization_ref", "policy_digest"].map(column_name => ({ table_name: "eb_planner_authorization_selections", column_name, data_type: "text" })),
        ...AUDIT_OBS_COLUMNS,
        ...AUDIT_STATE_COLUMNS,
        ...TENANT_COLUMNS,
      ] };
      if (sql.includes("pg_catalog.pg_constraint")) return { rows: overrides === null ? [] : [selectionPrimaryKey(schema, overrides)] };
      if (sql.includes("key='schema_version'")) return { rows: [{ value: SCHEMA_VERSION }] };
      if (sql.includes("key='storage_format'")) return { rows: [{ value: AUTHORITY_SQL_SCHEMA_VERSION }] };
      if (sql.includes("key='authority_id'")) return { rows: [{ value: uuidv7() }] };
      assert.ok(["BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT", "ROLLBACK"].includes(sql), "只允许目录读取与原有事务命令");
      return { rows: [] };
    } }, { schema, migrate: false });
    try {
      if (label === "合法单列主键") {
        await store.migrate();
        assert.equal(store.manifest().primitive_state, "ready");
        assert.equal(statements.at(-1).sql, "COMMIT");
      } else {
        await assert.rejects(store.migrate(), error => {
          assert.equal(error.code, "unsupported_schema_version");
          assert.equal(error.details.failed_marker, "authority.layout");
          assert.deepEqual(error.details.missing, ["<redacted>"]);
          return true;
        });
        assert.equal(store.manifest().primitive_state, "uninitialized");
        assert.equal(statements.at(-1).sql, "ROLLBACK");
      }
      const catalog = statements.find(({ sql }) => sql.includes("pg_catalog.pg_constraint"));
      assert.deepEqual(catalog?.values, [schema, "eb_planner_authorization_selections"]);
      assert.equal(statements.some(({ sql }) => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
    } finally { await store.close(); }
  });
}

test("PostgreSQL 禁用迁移且缺少恢复快照 fingerprint 列时在执行前拒绝", async () => {
  const statements = [];
  const schema = "isolated_recovery_fp";
  const store = new PostgresAuthorityStore({ async query(sql) {
    statements.push(sql);
    if (sql.includes("information_schema.columns")) return { rows: [
      { table_name: "metadata", column_name: "value", data_type: "text" },
      { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
      { table_name: "eb_context_revisions", column_name: "body_compressed", data_type: "bytea" },
      { table_name: "eb_context_revisions", column_name: "storage_encoding", data_type: "text" },
      ...CHAIN_AND_HOLD_COLUMNS,
      ...["engagement_id", "processing_authorization_ref", "policy_digest"].map(column_name => ({ table_name: "eb_planner_authorization_selections", column_name, data_type: "text" })),
      ...AUDIT_OBS_COLUMNS,
      ...AUDIT_STATE_COLUMNS,
      ...TENANT_COLUMNS,
    ] };
    if (sql.includes("pg_catalog.pg_constraint")) return { rows: [selectionPrimaryKey(schema)] };
    if (sql.includes("key='schema_version'")) return { rows: [{ value: SCHEMA_VERSION }] };
    if (sql.includes("key='storage_format'")) return { rows: [{ value: AUTHORITY_SQL_SCHEMA_VERSION }] };
    if (sql.includes("key='authority_id'")) return { rows: [{ value: uuidv7() }] };
    return { rows: [] };
  } }, { schema, migrate: false });
  try {
    await assert.rejects(store.migrate(), (error) => {
      assert.equal(error.code, "unsupported_schema_version");
      assert.equal(error.details.failed_marker, "authority.layout");
      assert.deepEqual(error.details.missing, ["eb_manager_recovery_snapshots.fingerprint", "<redacted>", "eb_manager_recovery_snapshots.items_pruned"]);
      return true;
    });
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(statements.some(sql => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  } finally { await store.close(); }
});

test("PostgreSQL 禁用迁移且缺少 eb_context_revisions 压缩列时在执行前拒绝", async () => {
  const statements = [];
  const schema = "isolated_ctx_codec";
  const store = new PostgresAuthorityStore({ async query(sql) {
    statements.push(sql);
    if (sql.includes("information_schema.columns")) return { rows: [
      { table_name: "metadata", column_name: "value", data_type: "text" },
      { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "fingerprint", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "change_token", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "items_pruned", data_type: "integer" },
      ...CHAIN_AND_HOLD_COLUMNS,
      ...["engagement_id", "processing_authorization_ref", "policy_digest"].map(column_name => ({ table_name: "eb_planner_authorization_selections", column_name, data_type: "text" })),
      ...AUDIT_STATE_COLUMNS,
      ...TENANT_COLUMNS,
    ] };
    if (sql.includes("pg_catalog.pg_constraint")) return { rows: [selectionPrimaryKey(schema)] };
    if (sql.includes("key='schema_version'")) return { rows: [{ value: SCHEMA_VERSION }] };
    if (sql.includes("key='storage_format'")) return { rows: [{ value: AUTHORITY_SQL_SCHEMA_VERSION }] };
    if (sql.includes("key='authority_id'")) return { rows: [{ value: uuidv7() }] };
    return { rows: [] };
  } }, { schema, migrate: false });
  try {
    await assert.rejects(store.migrate(), (error) => {
      assert.equal(error.code, "unsupported_schema_version");
      assert.equal(error.details.failed_marker, "authority.layout");
      assert.deepEqual(error.details.missing, ["eb_context_revisions.body_compressed", "eb_context_revisions.storage_encoding", ...AUDIT_OBS_MISSING_WITHOUT_TENANT]);
      return true;
    });
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(statements.some(sql => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  } finally { await store.close(); }
});

test("PostgreSQL 禁用迁移且缺少 eb_audit_observations 表时在执行前拒绝", async () => {
  const statements = [];
  const schema = "isolated_audit_obs";
  const store = new PostgresAuthorityStore({ async query(sql) {
    statements.push(sql);
    if (sql.includes("information_schema.columns")) return { rows: [
      { table_name: "metadata", column_name: "value", data_type: "text" },
      { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "fingerprint", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "change_token", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "items_pruned", data_type: "integer" },
      { table_name: "eb_context_revisions", column_name: "body_compressed", data_type: "bytea" },
      { table_name: "eb_context_revisions", column_name: "storage_encoding", data_type: "text" },
      ...CHAIN_AND_HOLD_COLUMNS,
      ...["engagement_id", "processing_authorization_ref", "policy_digest"].map(column_name => ({ table_name: "eb_planner_authorization_selections", column_name, data_type: "text" })),
      ...AUDIT_STATE_COLUMNS,
      ...TENANT_COLUMNS,
    ] };
    if (sql.includes("pg_catalog.pg_constraint")) return { rows: [selectionPrimaryKey(schema)] };
    if (sql.includes("key='schema_version'")) return { rows: [{ value: SCHEMA_VERSION }] };
    if (sql.includes("key='storage_format'")) return { rows: [{ value: AUTHORITY_SQL_SCHEMA_VERSION }] };
    if (sql.includes("key='authority_id'")) return { rows: [{ value: uuidv7() }] };
    return { rows: [] };
  } }, { schema, migrate: false });
  try {
    await assert.rejects(store.migrate(), (error) => {
      assert.equal(error.code, "unsupported_schema_version");
      assert.equal(error.details.failed_marker, "authority.layout");
      assert.deepEqual(error.details.missing, AUDIT_OBS_MISSING_WITHOUT_TENANT);
      return true;
    });
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(statements.some(sql => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  } finally { await store.close(); }
});

test("PostgreSQL 禁用迁移且缺少 eb_observer_audit_state 表时在执行前拒绝", async () => {
  const statements = [];
  const schema = "isolated_audit_state";
  const store = new PostgresAuthorityStore({ async query(sql) {
    statements.push(sql);
    if (sql.includes("information_schema.columns")) return { rows: [
      { table_name: "metadata", column_name: "value", data_type: "text" },
      { table_name: "proposals", column_name: "expected_version", data_type: "integer" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "fingerprint", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "change_token", data_type: "text" },
      { table_name: "eb_manager_recovery_snapshots", column_name: "items_pruned", data_type: "integer" },
      { table_name: "eb_context_revisions", column_name: "body_compressed", data_type: "bytea" },
      { table_name: "eb_context_revisions", column_name: "storage_encoding", data_type: "text" },
      ...CHAIN_AND_HOLD_COLUMNS,
      ...["engagement_id", "processing_authorization_ref", "policy_digest"].map(column_name => ({ table_name: "eb_planner_authorization_selections", column_name, data_type: "text" })),
      ...AUDIT_OBS_COLUMNS,
      ...TENANT_COLUMNS,
    ] };
    if (sql.includes("pg_catalog.pg_constraint")) return { rows: [selectionPrimaryKey(schema)] };
    if (sql.includes("key='schema_version'")) return { rows: [{ value: SCHEMA_VERSION }] };
    if (sql.includes("key='storage_format'")) return { rows: [{ value: AUTHORITY_SQL_SCHEMA_VERSION }] };
    if (sql.includes("key='authority_id'")) return { rows: [{ value: uuidv7() }] };
    return { rows: [] };
  } }, { schema, migrate: false });
  try {
    await assert.rejects(store.migrate(), (error) => {
      assert.equal(error.code, "unsupported_schema_version");
      assert.equal(error.details.failed_marker, "authority.layout");
      assert.deepEqual(error.details.missing, AUDIT_STATE_MISSING_WITHOUT_TENANT);
      return true;
    });
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(statements.some(sql => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  } finally { await store.close(); }
});
