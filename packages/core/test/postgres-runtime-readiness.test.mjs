import test from "node:test";
import assert from "node:assert/strict";
import { AUTHORITY_TENANT_TABLES, PostgresAuthorityStore, POSTGRES_MIGRATIONS, AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_RUNTIME_SCENARIOS, AUTHORITY_RUNTIME_CONFORMANCE_VERSION, uuidv7 } from "../dist/index.js";
import { selectionPrimaryKey, invalidSelectionPrimaryKeys } from "./helpers/postgres-selection-layout.mjs";

/** Read-only catalog fixture derived from the actual shared SQL migrations. */
function runtimeColumns() {
  const columns = [];
  for (const migration of POSTGRES_MIGRATIONS) {
    for (const match of migration.sql.matchAll(/CREATE TABLE IF NOT EXISTS (?:taric\.)?([a-z_]+)\s*\(([^;]+)\);/g)) {
      const table_name = match[1];
      for (const field of match[2].matchAll(/(?:^|,)\s*([a-z_]+)\s+(TEXT|INTEGER|BIGINT|BIGSERIAL)\b/gi)) {
        columns.push({ table_name, column_name: field[1], data_type: field[2].toUpperCase() === "TEXT" ? "text" : "bigint" });
      }
    }
  }
  for (const migration of POSTGRES_MIGRATIONS) {
    for (const match of migration.sql.matchAll(/ALTER TABLE ([a-z_]+) ADD COLUMN IF NOT EXISTS tenant_id TEXT/g)) {
      columns.push({ table_name: match[1], column_name: "tenant_id", data_type: "text" });
    }
  }
  columns.push({ table_name: "artifact_history_index", column_name: "search_vector", data_type: "tsvector" });
  return columns;
}

const passingReport = () => ({
  version: AUTHORITY_RUNTIME_CONFORMANCE_VERSION, passed: true, missing_methods: [], failures: [],
  scenarios: AUTHORITY_RUNTIME_SCENARIOS.map((id) => ({ id, passed: true, evidence: [`test-gate-mechanism:${id}`] })),
});

class ReadOnlyProbe {
  statements = [];
  columns = runtimeColumns();
  primaryKeys;
  schemaVersion = "1.0.0";
  storageFormat = AUTHORITY_SQL_SCHEMA_VERSION;
  authorityId = uuidv7();
  invalidLeaseCount = 0;
  ownedTenantTables = [];
  rlsDisabled = [];
  metadataGuardState = "O";
  superuser = false;
  bypassrls = false;
  unavailable = false;
  acquired = 0;
  released = 0;

  async connect() {
    this.acquired++;
    return { query: this.query.bind(this), release: () => { this.released++; } };
  }

  async query(text, values = []) {
    this.statements.push({ text, values });
    if (text === "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" || text === "COMMIT" || text === "ROLLBACK") return { rows: [] };
    assert.match(text.trim(), /^SELECT\b/, "runtime readiness cannot execute DDL or writes");
    if (this.unavailable) throw new Error("database password=__PRIVATE__ /srv/private/authority connection failed");
    if (text.includes("information_schema.columns")) return { rows: this.columns };
    if (text.includes("pg_catalog.pg_constraint")) return { rows: this.primaryKeys ?? [selectionPrimaryKey(values[0])] };
    if (text.includes("key IN ('schema_version'")) return { rows: [
      { key: "schema_version", value: this.schemaVersion }, { key: "storage_format", value: this.storageFormat }, { key: "authority_id", value: this.authorityId },
    ] };
    if (text.includes("AS committed_seq")) return { rows: [{ committed_seq: "9", projected_seq: "7", indexed_seq: "6" }] };
    if (text.includes("AS invalid")) return { rows: [{ invalid: this.invalidLeaseCount }] };
    if (text.includes("SELECT rolsuper,rolbypassrls FROM pg_catalog.pg_roles")) return { rows: [{ rolsuper: this.superuser, rolbypassrls: this.bypassrls }] };
    if (text.includes("pg_catalog.pg_class c JOIN pg_catalog.pg_roles")) return { rows: this.ownedTenantTables.map((relname) => ({ relname })) };
    // 覆盖表的 ENABLE / FORCE RLS 目录行；未启用的表直接不出现在结果里
    if (text.includes("c.relrowsecurity,c.relforcerowsecurity")) return { rows: AUTHORITY_TENANT_TABLES.filter((relname) => !this.rlsDisabled.includes(relname)).map((relname) => ({ relname, relrowsecurity: true, relforcerowsecurity: true })) };
    if (text.includes("pg_catalog.pg_trigger")) return { rows: this.metadataGuardState === "missing" ? [] : [{ tgenabled: this.metadataGuardState }] };
    throw new Error("unexpected readiness SQL");
  }
}

test("healthy full PostgreSQL persistence remains disabled without executable runtime evidence", async () => {
  const probe = new ReadOnlyProbe();
  const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority", schema: "isolated_authority" });
  const report = await store.runtimeReadiness();
  assert.equal(report.code, "backend_conformance_failed");
  assert.equal(report.implementation_state, "available");
  assert.equal(report.runtime_state, "disabled");
  assert.equal(report.evidence_state, "failed");
  assert.equal(report.conformance.passed, false);
  assert.equal(report.health.available, true);
  assert.equal(report.health.schema_valid, true);
  assert.equal(report.health.fencing, true);
  assert.equal(report.health.read_seq, 9);
  assert.deepEqual(report.health.watermarks, { committed_seq: 9, projected_seq: 7, indexed_seq: 6 });
  assert.ok(report.domains.every((entry) => entry.persistence_shape === "available" && entry.runtime_evidence === "missing"));
  assert.ok(report.domains.every((entry) => entry.missing_methods.length === 0 && entry.missing_tables.length === 0 && entry.missing_columns.length === 0));
  assert.equal(report.blocker, "runtime_conformance_evidence_required");
  assert.equal(probe.acquired, 1); assert.equal(probe.released, 1);
  assert.equal(probe.statements[0].text, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  assert.equal(probe.statements.at(-1).text, "COMMIT");
  assert.deepEqual(probe.statements.find(({ text }) => text.includes("information_schema.columns")).values, ["isolated_authority"]);
  assert.equal(store.manifest().primitive_state, "uninitialized", "readiness does not migrate the backend");
});

test("passing evidence is accepted only when current schema, methods and lease health also pass", async () => {
  const probe = new ReadOnlyProbe();
  const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority" });
  const report = passingReport();
  const enabled = await store.runtimeReadiness(report);
  assert.equal(enabled.runtime_state, "enabled"); assert.equal(store.manifest().enabled, true);
  probe.schemaVersion = "obsolete";
  assert.equal((await store.runtimeReadiness(report)).runtime_state, "disabled");
  probe.schemaVersion = "1.0.0"; probe.storageFormat = "obsolete";
  assert.equal((await store.runtimeReadiness(report)).health.schema_valid, false);
  probe.storageFormat = AUTHORITY_SQL_SCHEMA_VERSION; probe.invalidLeaseCount = 1;
  assert.equal((await store.runtimeReadiness(report)).health.fencing, false);
  probe.invalidLeaseCount = 0; probe.authorityId = "invalid";
  assert.equal((await store.runtimeReadiness(report)).runtime_state, "disabled");
  probe.authorityId = uuidv7();
  store.commitCheckpoint = undefined;
  const incomplete = await store.runtimeReadiness(report);
  assert.equal(incomplete.runtime_state, "disabled");
  assert.ok(incomplete.domains.find((entry) => entry.id === "checkpoint").missing_methods.includes("commitCheckpoint"));
});

test("primitive or incomplete PostgreSQL shape cannot use a passing report to activate", async () => {
  const probe = new ReadOnlyProbe();
  probe.columns = probe.columns.filter((row) => !["proposals", "proposal_versions", "reviews", "admission_review_packs", "artifact_catalog", "artifact_history_index", "checkpoints", "action_intents"].includes(row.table_name));
  const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority" });
  const report = await store.runtimeReadiness(passingReport());
  assert.equal(report.runtime_state, "disabled");
  assert.equal(report.conformance.passed, false);
  assert.ok(report.domains.find((entry) => entry.id === "proposal").missing_tables.includes("proposals"));
  assert.ok(report.domains.find((entry) => entry.id === "review").missing_tables.includes("admission_review_packs"));
  assert.ok(report.domains.find((entry) => entry.id === "artifact").missing_tables.includes("artifact_catalog"));
  assert.ok(report.domains.find((entry) => entry.id === "artifact").missing_tables.includes("artifact_history_index"));
  probe.columns = runtimeColumns().filter((row) => row.table_name !== "attempts" || row.column_name !== "generation");
  const fenced = await store.runtimeReadiness(passingReport());
  assert.equal(fenced.health.fencing, false);
  assert.ok(fenced.domains.find((entry) => entry.id === "fencing").missing_columns.includes("attempts.generation"));
});

test("empty or unavailable PostgreSQL produces read-only sanitized failed evidence", async () => {
  const empty = new ReadOnlyProbe(); empty.columns = [];
  const emptyReport = await new PostgresAuthorityStore(empty, { profile: "multi_host_authority" }).runtimeReadiness();
  assert.equal(emptyReport.health.available, true); assert.equal(emptyReport.health.schema_valid, false);
  assert.equal(emptyReport.health.read_seq, undefined); assert.equal(emptyReport.runtime_state, "disabled");
  assert.equal(empty.statements.length, 7, "empty authority is inspected without creating metadata or tables（形状/主键/元数据 + 运行时角色、RLS、元数据守卫四条目录查询）");
  const unavailable = new ReadOnlyProbe(); unavailable.unavailable = true;
  const failed = await new PostgresAuthorityStore(unavailable, { profile: "multi_host_authority" }).runtimeReadiness(passingReport());
  assert.equal(failed.code, "postgresql_unavailable");
  assert.deepEqual(failed.health, { available: false, schema_valid: false, fencing: false, runtime_role: { owned_tenant_tables: [], superuser: false, bypassrls: false }, tenant_rls: { unforced_tables: [] }, metadata_guard: false });
  assert.equal(unavailable.statements.at(-1).text, "ROLLBACK"); assert.equal(unavailable.released, 1);
  assert.doesNotMatch(JSON.stringify(failed), /__PRIVATE__|password|srv\/private|connection failed/);
  assert.equal(failed.runtime_state, "disabled");
});

test("failed or incomplete runtime evidence stays disabled on a healthy database", async () => {
  const probe = new ReadOnlyProbe();
  const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority" });
  for (const report of [
    { ...passingReport(), passed: false, failures: ["checkpoint mismatch"] },
    { ...passingReport(), scenarios: passingReport().scenarios.slice(1) },
    { ...passingReport(), scenarios: passingReport().scenarios.map((entry) => entry.id === "lease" ? { ...entry, passed: false } : entry) },
  ]) assert.equal((await store.runtimeReadiness(report)).runtime_state, "disabled");
});

test("PostgreSQL 授权选择布局缺失时只读就绪检查拒绝启用", async () => {
  const probe = new ReadOnlyProbe();
  probe.columns = probe.columns.filter(({ table_name }) => table_name !== "eb_planner_authorization_selections");
  const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority", migrate: false });
  try {
    const report = await store.runtimeReadiness(passingReport());
    assert.equal(report.health.schema_valid, true);
    assert.equal(report.runtime_state, "disabled");
    assert.equal(report.compatibility?.failed_marker, "authority.layout");
    // 授权选择表缺失：3 个布局列 + 该表的 tenant_id（全表租户布局门）均因 "authorization" 被脱敏。
    assert.deepEqual(report.compatibility?.missing, ["<redacted>", "<redacted>", "<redacted>", "<redacted>"]);
    assert.equal(probe.statements.some(({ text }) => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(text)), false);
  } finally { await store.close(); }
});

for (const [label, overrides] of [["合法单列主键", {}], ...invalidSelectionPrimaryKeys]) {
  test(`PostgreSQL 只读就绪检查授权选择主键：${label}`, async () => {
    const probe = new ReadOnlyProbe();
    const schema = "isolated_selection";
    probe.primaryKeys = overrides === null ? [] : [selectionPrimaryKey(schema, overrides)];
    const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority", schema, migrate: false });
    try {
      const report = await store.runtimeReadiness(passingReport());
      assert.equal(report.health.available, true);
      assert.equal(report.health.schema_valid, true);
      assert.equal(report.runtime_state, label === "合法单列主键" ? "enabled" : "disabled");
      if (label !== "合法单列主键") {
        assert.equal(report.compatibility?.failed_marker, "authority.layout");
        assert.deepEqual(report.compatibility?.missing, ["<redacted>"]);
        assert.equal(report.conformance.passed, false);
      }
      const catalog = probe.statements.find(({ text }) => text.includes("pg_catalog.pg_constraint"));
      assert.deepEqual(catalog?.values, [schema, "eb_planner_authorization_selections"]);
      assert.equal(probe.statements[0].text, "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      assert.equal(probe.statements.at(-1).text, "COMMIT");
      assert.equal(probe.statements.some(({ text }) => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(text)), false);
      assert.equal(store.manifest().primitive_state, "uninitialized");
    } finally { await store.close(); }
  });
}

for (const [label, configure, expected] of [
  ["owner 运行时角色", (probe) => { probe.ownedTenantTables = ["records", "eb_jobs"]; }, { owned_tenant_tables: ["eb_jobs", "records"], superuser: false, bypassrls: false }],
  ["超级用户运行时角色", (probe) => { probe.superuser = true; }, { owned_tenant_tables: [], superuser: true, bypassrls: false }],
  ["BYPASSRLS 运行时角色", (probe) => { probe.bypassrls = true; }, { owned_tenant_tables: [], superuser: false, bypassrls: true }],
]) {
  test(`PostgreSQL 只读就绪检查拒绝${label}：FORCE RLS 对其无效，不得启用`, async () => {
    const probe = new ReadOnlyProbe();
    probe.primaryKeys = [selectionPrimaryKey("isolated_authority")];
    configure(probe);
    const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority", schema: "isolated_authority" });
    try {
      const report = await store.runtimeReadiness(passingReport());
      assert.equal(report.runtime_state, "disabled");
      assert.equal(report.blocker, "runtime_role_privileged");
      assert.equal(report.compatibility?.failed_marker, "authority.runtime_role");
      assert.deepEqual(report.health.runtime_role, expected);
      assert.equal(report.health.available, true);
      assert.equal(report.health.schema_valid, true);
    } finally { await store.close(); }
  });
}

test("PostgreSQL 只读就绪检查拒绝未强制 RLS 的覆盖表与缺失/停用的 metadata 不可变键触发器", async () => {
  const probe = new ReadOnlyProbe();
  probe.primaryKeys = [selectionPrimaryKey("isolated_authority")];
  probe.rlsDisabled = ["reviews", "eb_jobs"];
  const store = new PostgresAuthorityStore(probe, { profile: "multi_host_authority", schema: "isolated_authority", migrate: false });
  try {
    const unforced = await store.runtimeReadiness(passingReport());
    assert.equal(unforced.runtime_state, "disabled");
    assert.equal(unforced.compatibility?.failed_marker, "authority.layout");
    assert.deepEqual(unforced.compatibility?.missing, ["eb_jobs.force_rls", "reviews.force_rls"]);
    assert.deepEqual(unforced.health.tenant_rls, { unforced_tables: ["eb_jobs", "reviews"] });
    assert.equal(unforced.health.metadata_guard, true);
    for (const [state, label] of [["missing", "缺失"], ["D", "停用"], ["R", "仅复制触发"]]) {
      probe.rlsDisabled = []; probe.metadataGuardState = state;
      const unguarded = await store.runtimeReadiness(passingReport());
      assert.equal(unguarded.runtime_state, "disabled", `元数据守卫${label}时不得启用`);
      assert.equal(unguarded.compatibility?.failed_marker, "authority.layout");
      assert.deepEqual(unguarded.compatibility?.missing, ["metadata.immutable_guard"]);
      assert.equal(unguarded.health.metadata_guard, false);
      assert.deepEqual(unguarded.health.tenant_rls, { unforced_tables: [] });
    }
    probe.metadataGuardState = "O";
    const healthy = await store.runtimeReadiness(passingReport());
    assert.equal(healthy.runtime_state, "enabled");
    assert.deepEqual(healthy.health.tenant_rls, { unforced_tables: [] });
    assert.equal(healthy.health.metadata_guard, true);
    assert.equal(probe.statements.some(({ text }) => /CREATE|ALTER|INSERT|UPDATE|DELETE/i.test(text)), false, "就绪检查只读");
  } finally { await store.close(); }
});
