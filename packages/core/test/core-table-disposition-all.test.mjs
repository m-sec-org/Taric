import test from "node:test";
import assert from "node:assert/strict";
import {
  AUTHORITY_PG_TENANT_LAYOUT,
  AUTHORITY_SQL_TABLES,
  AUTHORITY_TENANT_TABLES,
  CORE_AUXILIARY_TENANT_TABLES,
  CORE_GLOBAL_TABLES,
  CORE_TENANT_TABLES,
  EB_GLOBAL_TABLES,
  EB_TENANT_TABLE_DISPOSITION,
  TENANT_POLICY_ONLY_TABLES,
  TENANT_TRIGGER_TABLES,
  sqliteTenantLayoutStatements,
} from "../dist/index.js";

const allTables = () => [...new Set([...AUTHORITY_SQL_TABLES.matchAll(/CREATE TABLE IF NOT EXISTS ([a-z_]+)\s*\(/g)].map((match) => match[1]))];

/** SP-6 之前未纳入租户隔离的 20 张非 eb_ 核心表（F-28 / S-7）。 */
const AUXILIARY = [
  "admission_review_packs", "artifact_catalog_watermarks", "artifact_chunks", "artifact_history_index", "artifact_history_watermarks",
  "artifact_idempotency", "artifact_publications", "artifact_sessions", "artifact_uploads", "checkpoints", "execution_catalog", "idempotency",
  "object_refs", "operation_markers", "outbox", "proposal_versions", "proposals", "reader_pins", "record_versions", "reviews",
];

test("全表处置闭合：sql-schema.ts 的每张表要么租户隔离（tenant_id + RLS），要么全局并记录理由", () => {
  const tables = allTables();
  assert.ok(tables.length >= 108, `表数量异常：${tables.length}`);
  // 全局表 = 两张不含项目语义的 eb_ 单例/回执表 + 部署级 metadata；其余全部租户隔离
  const globalTables = [...Object.keys(CORE_GLOBAL_TABLES), ...Object.keys(EB_GLOBAL_TABLES)];
  assert.deepEqual(Object.keys(CORE_GLOBAL_TABLES), ["metadata"]);
  assert.ok(CORE_GLOBAL_TABLES.metadata.length > 10, "全局表必须记录不含项目数据的理由");
  for (const table of Object.keys(EB_GLOBAL_TABLES)) assert.ok(EB_GLOBAL_TABLES[table].length > 10, `${table} 全局处置必须记录理由`);
  const classified = new Set([...Object.keys(EB_TENANT_TABLE_DISPOSITION), ...globalTables]);
  assert.deepEqual(tables.filter((table) => !classified.has(table)), [], "每张表都必须登记处置");
  for (const table of classified) assert.ok(tables.includes(table), `处置清单引用了不存在的表 ${table}`);

  for (const table of tables) {
    if (globalTables.includes(table)) {
      assert.equal(AUTHORITY_TENANT_TABLES.includes(table), false, `全局表 ${table} 不得进入租户清单`);
      assert.doesNotMatch(AUTHORITY_PG_TENANT_LAYOUT, new RegExp(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id`), `全局表 ${table} 不补 tenant_id`);
      continue;
    }
    assert.ok(AUTHORITY_TENANT_TABLES.includes(table), `${table} 必须在 RLS 覆盖清单内`);
    assert.match(AUTHORITY_PG_TENANT_LAYOUT, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;\nALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`), `${table} 必须强制 RLS`);
    if (TENANT_POLICY_ONLY_TABLES.includes(table)) continue; // 自带 tenant_id 列、由写入方显式赋值：仅 RLS，不补列
    assert.ok(TENANT_TRIGGER_TABLES.includes(table), `${table} 必须由触发器托管租户列`);
    assert.match(AUTHORITY_PG_TENANT_LAYOUT, new RegExp(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT ''`), `${table} PG 补列`);
    assert.ok(sqliteTenantLayoutStatements(() => []).includes(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT ''`), `${table} SQLite 补列`);
  }
});

test("核心表清单：原 6 张 + 20 张辅助表全部进入 CORE_TENANT_TABLES，与 RLS 覆盖清单一致", () => {
  assert.deepEqual([...CORE_TENANT_TABLES].sort(), ["action_intents", "artifact_catalog", "attempts", "events", "records", "work_runs", ...AUXILIARY].sort());
  assert.deepEqual([...CORE_AUXILIARY_TENANT_TABLES].sort(), [...AUXILIARY].sort());
  const nonEb = allTables().filter((table) => !table.startsWith("eb_") && table !== "metadata");
  assert.equal(nonEb.length, 26, `非 eb_ 租户表数量异常：${nonEb.length}`);
  for (const table of nonEb) assert.ok(CORE_TENANT_TABLES.includes(table), `${table} 必须是核心租户表`);
});
