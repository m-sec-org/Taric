import test from "node:test";
import assert from "node:assert/strict";
import { SCHEMA_VERSION } from "@taric/schemas";
import { AuthorityStore, PostgresAuthorityStore, ContractValidationError, POSTGRES_MIGRATIONS, AUTHORITY_BACKEND_METHODS, AUTHORITY_SQL_SCHEMA_VERSION, uuidv7 } from "../dist/index.js";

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
  for (const table of ["proposals", "proposal_versions", "reviews", "object_refs", "checkpoints", "action_intents", "artifact_sessions", "artifact_catalog", "artifact_chunks", "artifact_history_index", "artifact_history_watermarks", "artifact_publications", "artifact_idempotency", "work_runs", "attempts", "events", "outbox", "record_versions", "reader_pins"]) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`));
  }
  assert.doesNotMatch(sql, /AUTOINCREMENT|jsonb/);
  assert.match(sql, /eb_manager_recovery_snapshots \(snapshot_seq BIGSERIAL PRIMARY KEY, snapshot_id TEXT NOT NULL UNIQUE/);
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
      assert.deepEqual(error.details.missing, ["<redacted>", "<redacted>", "<redacted>"]);
      return true;
    });
    assert.equal(statements.at(-1), "ROLLBACK");
    assert.equal(statements.some(sql => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(sql)), false);
  } finally { await store.close(); }
});
