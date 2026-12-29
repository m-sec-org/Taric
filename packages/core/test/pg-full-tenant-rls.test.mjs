import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  AUTHORITY_PG_AUDIT_HEAD,
  AUTHORITY_PG_MIGRATOR_BYPASS,
  AUTHORITY_PG_TENANT_DEFINERS,
  AUTHORITY_PG_TENANT_LAYOUT,
  AUTHORITY_SQL_TABLES,
  AUTHORITY_SQL_TENANT_TRIGGERS,
  AUTHORITY_TENANT_TABLES,
  CORE_TENANT_TABLES,
  EB_GLOBAL_TABLES,
  EB_TENANT_CHILD_TABLES,
  EB_TENANT_DIRECT_TABLES,
  EB_TENANT_TABLES,
  EB_TENANT_TABLE_DISPOSITION,
  EZ_DEFAULT_TENANT_ID,
  PG_TENANT_SESSION_SETTING,
  POSTGRES_MIGRATIONS,
  PostgresAuthorityDriver,
  PostgresAuthorityStore,
  TENANT_POLICY_ONLY_TABLES,
  TENANT_TRIGGER_TABLES,
  assertTenantBinding,
  missingTenantLayout,
  sqliteTenantLayoutStatements,
  withTenantContext,
  uuidv7,
} from "../dist/index.js";

const pgTableLayout = (layout, table) => {
  const start = layout.indexOf(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id`);
  const end = layout.indexOf("ALTER TABLE ", start + 1);
  return layout.slice(start, end < 0 ? undefined : end);
};

/** 企业 PG 多租户覆盖清单：eb_ 业务表 + 全部非 eb_ 核心表（Review Focus #5）。 */
const ISOLATION_TABLES = ["eb_assignments", "records", "work_runs", "attempts", "artifact_catalog", "events", "action_intents"];

test("PG 全表多租户迁移合同：覆盖清单每表 tenant_id + FORCE ROW LEVEL SECURITY + CREATE POLICY，SQLite 平价同表", () => {
  const sql = POSTGRES_MIGRATIONS.map((migration) => migration.sql).join("\n");
  for (const table of ISOLATION_TABLES) assert.ok(AUTHORITY_TENANT_TABLES.includes(table), `${table} 必须在多租户覆盖清单内`);
  assert.deepEqual([...CORE_TENANT_TABLES], ["records", "work_runs", "attempts", "artifact_catalog", "events", "action_intents"]);
  for (const table of AUTHORITY_TENANT_TABLES) {
    if (TENANT_TRIGGER_TABLES.includes(table)) {
      assert.match(sql, new RegExp(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT ''`), `${table} tenant_id 列`);
      assert.ok(sqliteTenantLayoutStatements(() => []).includes(`ALTER TABLE ${table} ADD COLUMN tenant_id TEXT NOT NULL DEFAULT ''`), `${table} SQLite 补列`);
      assert.match(AUTHORITY_SQL_TENANT_TRIGGERS, new RegExp(`CREATE TRIGGER IF NOT EXISTS ${table}_tenant_assign AFTER INSERT ON ${table} `), `${table} SQLite 回填触发器`);
      assert.match(AUTHORITY_SQL_TENANT_TRIGGERS, new RegExp(`CREATE TRIGGER ${table}_tenant_nonempty BEFORE UPDATE ON ${table} `), `${table} SQLite 防篡改触发器`);
      assert.match(sql, new RegExp(`CREATE TRIGGER ${table}_tenant_guard BEFORE INSERT OR UPDATE ON ${table}`), `${table} PG 守卫触发器`);
    }
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;\nALTER TABLE ${table} FORCE ROW LEVEL SECURITY;`), `${table} 必须强制 RLS（表 owner 亦受约束）`);
    assert.match(sql, new RegExp(`CREATE POLICY tenant_isolation ON ${table} USING \\(tenant_id = current_setting\\('${PG_TENANT_SESSION_SETTING}', true\\)\\) WITH CHECK \\(tenant_id = current_setting\\('${PG_TENANT_SESSION_SETTING}', true\\)\\)`), `${table} 策略必须按会话租户读写双向过滤`);
  }
  // eb_ 租户表缺绑定 fail-closed；非 eb_ 核心表保留上游无租户核心单元合同（缺绑定回落会话租户或缺省租户，有绑定必须一致）。
  assert.match(AUTHORITY_PG_TENANT_LAYOUT, /RAISE EXCEPTION 'tenant_binding_missing'/);
  assert.match(AUTHORITY_PG_TENANT_LAYOUT, /NEW\.tenant_id := COALESCE\(tid, NULLIF\(current_setting\('app\.tenant_id', true\),''\), 'local-single-tenant'\)/);
  // 注册表受 RLS 保护，engagement→tenant 解析经 SECURITY DEFINER；definer 函数先于触发器创建；迁移角色必须 BYPASSRLS（或超级用户）。
  for (const table of TENANT_POLICY_ONLY_TABLES) assert.match(sql, new RegExp(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`), `${table} 注册表/域事件必须 RLS`);
  assert.match(AUTHORITY_PG_TENANT_DEFINERS, /CREATE OR REPLACE FUNCTION taric_engagement_tenant\(engagement TEXT\) RETURNS TEXT[\s\S]*SECURITY DEFINER/);
  assert.ok(AUTHORITY_PG_TENANT_LAYOUT.indexOf("taric_engagement_tenant(engagement TEXT)") < AUTHORITY_PG_TENANT_LAYOUT.indexOf("_tenant_guard() RETURNS trigger"), "definer 必须先于触发器函数");
  assert.match(AUTHORITY_PG_MIGRATOR_BYPASS, /ALTER ROLE %I BYPASSRLS/);
  assert.match(AUTHORITY_PG_MIGRATOR_BYPASS, /RAISE EXCEPTION 'authority migrator % requires BYPASSRLS/);
  // events 纳入 RLS 后全局审计链头必须仍可由任何会话读取（SECURITY DEFINER），否则 nextEvent 的 commit_seq/prev_hash 会按租户分叉。
  assert.match(AUTHORITY_PG_AUDIT_HEAD, /CREATE OR REPLACE FUNCTION taric_audit_head\(\)[\s\S]*?SECURITY DEFINER/);
  assert.equal(PG_TENANT_SESSION_SETTING, "app.tenant_id");
  assert.equal(sql.indexOf("ALTER ROLE %I BYPASSRLS") >= 0 || sql.includes("requires BYPASSRLS"), true);
});

test("逐表处置：每张 eb_* 表必须登记为租户隔离或全局（含理由），租户条目与覆盖清单一致", () => {
  const ebTables = [...AUTHORITY_SQL_TABLES.matchAll(/CREATE TABLE IF NOT EXISTS (eb_[a-z_]+)\s*\(/g)].map((match) => match[1]);
  assert.ok(ebTables.length >= 80, `eb_* 表数量异常：${ebTables.length}`);
  for (const table of ebTables) assert.ok(table in EB_TENANT_TABLE_DISPOSITION, `新增 eb_ 表 ${table} 必须登记处置（租户隔离或全局+理由）`);
  const tenantTables = Object.entries(EB_TENANT_TABLE_DISPOSITION).filter(([, entry]) => entry.disposition === "tenant").map(([table]) => table);
  for (const table of tenantTables) assert.ok(AUTHORITY_TENANT_TABLES.includes(table), `租户表 ${table} 必须在 RLS 覆盖清单内`);
  for (const [table] of Object.entries(EB_GLOBAL_TABLES)) {
    assert.equal(EB_TENANT_TABLE_DISPOSITION[table].disposition, "global");
    assert.ok(EB_TENANT_TABLE_DISPOSITION[table].reason.length > 10, `${table} 全局处置必须记录理由`);
    assert.equal(AUTHORITY_TENANT_TABLES.includes(table), false, `全局表 ${table} 不得进入租户清单`);
    assert.doesNotMatch(AUTHORITY_SQL_TABLES, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([^)]*engagement_id`), `${table} 不含 engagement_id 才可判为全局`);
  }
  for (const table of EB_TENANT_DIRECT_TABLES) assert.equal(EB_TENANT_TABLE_DISPOSITION[table].engagement, "direct", `${table} 直连 engagement_id`);
  for (const [table, child] of Object.entries(EB_TENANT_CHILD_TABLES)) {
    assert.equal(EB_TENANT_TABLE_DISPOSITION[table].engagement, "join", `${table} 经父表 join`);
    assert.match(AUTHORITY_SQL_TABLES, new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\([^)]*${child.column} TEXT (?:NOT NULL|PRIMARY KEY)`), `${table} 必须携带 join 列 ${child.column}`);
  }
  assert.deepEqual([...new Set(EB_TENANT_TABLES)].sort(), [...EB_TENANT_DIRECT_TABLES, ...Object.keys(EB_TENANT_CHILD_TABLES)].sort());
  assert.deepEqual(TENANT_POLICY_ONLY_TABLES, ["eb_domain_events", "eb_tenants", "eb_engagement_tenants"]);
});

test("missingTenantLayout 只按 tenant_id 列判定覆盖清单布局，缺任一表即 fail-closed", () => {
  const complete = AUTHORITY_TENANT_TABLES.map((table_name) => ({ table_name, column_name: "tenant_id", data_type: "text" }));
  assert.deepEqual(missingTenantLayout(complete), []);
  const missing = missingTenantLayout(complete.filter((row) => row.table_name !== "events" && row.table_name !== "eb_assignments"));
  assert.deepEqual(missing.sort(), ["eb_assignments.tenant_id", "events.tenant_id"]);
  assert.deepEqual(missingTenantLayout([]), AUTHORITY_TENANT_TABLES.map((table) => `${table}.tenant_id`));
});

test("assertTenantBinding 在 PostgreSQL 上缺少租户上下文时 fail-closed 且不发出任何查询", async () => {
  const queries = [];
  const driver = new PostgresAuthorityDriver({ async query(sql) { queries.push(sql); return { rows: [] }; } }, "isolated_tenant_guard", false);
  await assert.rejects(assertTenantBinding(driver, uuidv7()), (error) => error.code === "authorization_error" && error.message === "缺少租户上下文");
  await assert.rejects(assertTenantBinding(driver, uuidv7(), "  "), (error) => error.code === "authorization_error" && error.message === "缺少租户上下文");
  await assert.rejects(assertTenantBinding(driver, uuidv7(), 42), (error) => error.code === "authorization_error" && error.message === "缺少租户上下文");
  assert.equal(queries.length, 0);
  await driver.close();
});

const pgModule = await import("pg").catch(() => null);
const databaseUrl = process.env.TARIC_TEST_PG_URL;

/** 每个租户一个单连接池：SET SESSION app.tenant_id 在该连接上稳定生效，模拟企业租户会话。 */
async function tenantSession(connectionString, tenantId) {
  const pool = new pgModule.Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  if (tenantId !== null) await client.query(`SET SESSION app.tenant_id = '${tenantId}'`);
  return {
    client,
    query: (sql, values) => client.query(sql, values),
    async close() { client.release(); await pool.end(); },
  };
}

test("PG 全表（含非 eb_ 核心表与补齐 eb_ 表）RLS 隔离：租户 A 会话读不到也改不了租户 B 行，注册表受保护，无租户上下文 fail-closed，owner 运行时角色被就绪检查拒绝", async (t) => {
  if (process.env.TARIC_REQUIRE_PG === "1") {
    assert.ok(pgModule, "TARIC_REQUIRE_PG=1 时必须已安装 pg 模块");
    assert.ok(databaseUrl, "TARIC_REQUIRE_PG=1 时必须设置 TARIC_TEST_PG_URL");
  } else if (!pgModule || !databaseUrl) {
    return t.skip("set TARIC_TEST_PG_URL and install pg to run real PostgreSQL RLS isolation");
  }

  const suffix = randomBytes(4).toString("hex");
  const schema = `taric_rls_${suffix}`;
  const appRole = `taric_rls_app_${suffix}`;
  const admin = new pgModule.Pool({ connectionString: databaseUrl, max: 4 });
  const sessions = [];
  try {
    // 1. 迁移由表 owner（超级用户）执行；owner 不受 RLS 约束，租户会话使用独立非 owner 角色。
    const owner = new PostgresAuthorityStore(admin, { profile: "multi_host_authority", schema });
    await owner.migrate();
    await admin.query(`CREATE ROLE ${appRole} LOGIN PASSWORD 'taric'`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${appRole}`);
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${appRole}`);
    await admin.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${appRole}`);
    const appUrl = new URL(databaseUrl);
    appUrl.username = appRole;
    appUrl.password = "taric";

    // 2. 两个租户各初始化一个项目（initializeEngagement 同事务写入 eb_engagement_tenants 绑定）。
    const scope = (target) => ({ allowed_targets: [target], excluded_targets: [], rules_of_engagement_ref: `roe:${target}` });
    const engagementA = (await owner.initializeEngagement({ tenant_id: "tenant-a", scope: scope("https://a.invalid") })).id;
    const engagementB = (await owner.initializeEngagement({ tenant_id: "tenant-b", scope: scope("https://b.invalid") })).id;

    const sessionA = await tenantSession(appUrl.toString(), "tenant-a");
    const sessionB = await tenantSession(appUrl.toString(), "tenant-b");
    const anonymous = await tenantSession(appUrl.toString(), null);
    sessions.push(sessionA, sessionB, anonymous);

    /** 以租户会话写入一行到全部覆盖表；tenant_id 一律由触发器按 engagement 绑定回填。 */
    const seed = async (session, tenant, engagementId) => {
      const ids = { assignment: uuidv7(), job: uuidv7(), record: uuidv7(), run: uuidv7(), attempt: uuidv7(), contentRef: `sha256:${randomBytes(32).toString("hex")}`, action: uuidv7(), eventId: uuidv7() };
      const now = new Date().toISOString();
      const s = (table) => `"${schema}"."${table}"`;
      await session.query(`INSERT INTO ${s("eb_jobs")}(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status) VALUES($1,$2,$3,'solver',$4,'{}','{}','running')`, [ids.job, engagementId, uuidv7(), `sha256:${randomBytes(32).toString("hex")}`]);
      await session.query(`INSERT INTO ${s("eb_assignments")}(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES($1,$2,$3,$4,$5,'{}',0,'executing',1)`, [ids.assignment, ids.job, engagementId, `scope-${tenant}`, now]);
      await session.query(`INSERT INTO ${s("records")}(id,engagement_id,kind,trust_level,version,body,created_at,updated_at) VALUES($1,$2,'claim','L1',1,$3,$4,$4)`, [ids.record, engagementId, JSON.stringify({ engagement_id: engagementId, kind: "claim", proposition: tenant }), now]);
      await session.query(`INSERT INTO ${s("work_runs")}(run_id,work_item_id,engagement_id,status,owner_host,owner_agent,generation,lease_expires_at,heartbeat_at,read_seq,body,created_at,updated_at) VALUES($1,$2,$3,'running','host','agent',1,$4,$4,0,$5,$4,$4)`, [ids.run, uuidv7(), engagementId, now, JSON.stringify({ attempt_ref: ids.attempt })]);
      await session.query(`INSERT INTO ${s("attempts")}(attempt_id,run_id,work_item_id,engagement_id,status,generation,owner_host,owner_agent,lease_expires_at,heartbeat_at,body,created_at,updated_at) VALUES($1,$2,$3,$4,'running',1,'host','agent',$5,$5,'{}',$5,$5)`, [ids.attempt, ids.run, uuidv7(), engagementId, now]);
      await session.query(`INSERT INTO ${s("artifact_catalog")}(content_ref,engagement_id,session_id,artifact_id,version,stored_at,body) VALUES($1,$2,$3,$4,1,$5,$6)`, [ids.contentRef, engagementId, `session-${tenant}`, uuidv7(), now, JSON.stringify({ tenant })]);
      // events 没有 engagement_id：租户由 payload.engagement_id 解析；全局链头经 SECURITY DEFINER 函数读取，避免 RLS 下 commit_seq 按租户分叉。
      await session.query(`INSERT INTO ${s("events")}(commit_seq,event_id,event_type,subject_id,payload,prev_hash,hash,created_at) SELECT h.next_seq,$1,'rls.probe',$2,json_build_object('engagement_id',$3::text),h.prev_hash,repeat('a',64),$4 FROM \"${schema}\".taric_audit_head() h`, [ids.eventId, ids.record, engagementId, now]);
      // action_intents 没有 engagement_id：租户经 run_id → work_runs.engagement_id 解析。
      await session.query(`INSERT INTO ${s("action_intents")}(action_id,run_id,generation,status,body,updated_at) VALUES($1,$2,1,'pending',$3,$4)`, [ids.action, ids.run, JSON.stringify({ tenant }), now]);
      return ids;
    };
    const rowsA = await seed(sessionA, "tenant-a", engagementA);
    const rowsB = await seed(sessionB, "tenant-b", engagementB);

    // 3. owner 会话可见全部行：证明两租户数据都真实落库，下面的 0 行来自 RLS 过滤而非写入失败。
    for (const table of ISOLATION_TABLES) {
      const visible = await admin.query(`SELECT tenant_id, COUNT(*)::int AS count FROM "${schema}"."${table}" GROUP BY tenant_id ORDER BY tenant_id`);
      assert.deepEqual(visible.rows.map((row) => row.tenant_id), ["tenant-a", "tenant-b"], `${table} owner 视角应同时存在且仅存在租户 A/B 行`);
    }
    // 触发器解析正确：无 engagement_id 的两张表也按 join 路径绑定到正确租户。
    const eventsTenant = await admin.query(`SELECT tenant_id FROM "${schema}".events WHERE event_id=$1`, [rowsB.eventId]);
    assert.equal(eventsTenant.rows[0].tenant_id, "tenant-b");
    const actionTenant = await admin.query(`SELECT tenant_id FROM "${schema}".action_intents WHERE action_id=$1`, [rowsA.action]);
    assert.equal(actionTenant.rows[0].tenant_id, "tenant-a");

    // 4. 租户 A 会话：全部覆盖表读不到租户 B 行，读得到自己的行。
    for (const table of ISOLATION_TABLES) {
      const leaked = await sessionA.query(`SELECT COUNT(*)::int AS count FROM "${schema}"."${table}" WHERE tenant_id='tenant-b'`);
      assert.equal(leaked.rows[0].count, 0, `租户 A 会话不得读出 ${table} 的租户 B 行`);
      const own = await sessionA.query(`SELECT COUNT(*)::int AS count FROM "${schema}"."${table}" WHERE tenant_id='tenant-a'`);
      assert.ok(own.rows[0].count >= 1, `租户 A 会话应读出自己的 ${table} 行`);
    }

    // 5. 租户 A 会话：改不了也删不了租户 B 行（RLS 过滤后影响 0 行）。
    const updated = await sessionA.query(`UPDATE "${schema}".records SET body='{"hijack":true}' WHERE tenant_id='tenant-b'`);
    assert.equal(updated.rowCount, 0);
    const deleted = await sessionA.query(`DELETE FROM "${schema}".work_runs WHERE tenant_id='tenant-b'`);
    assert.equal(deleted.rowCount, 0);
    const intact = await admin.query(`SELECT body FROM "${schema}".records WHERE id=$1`, [rowsB.record]);
    assert.equal(intact.rows[0].body, JSON.stringify({ engagement_id: engagementB, kind: "claim", proposition: "tenant-b" }));

    // 6. 租户 A 会话：显式冒用 tenant-b 被触发器拒绝；无绑定 engagement 回落缺省租户后被 RLS WITH CHECK 拒绝。
    await assert.rejects(
      sessionA.query(`INSERT INTO "${schema}".records(id,engagement_id,kind,trust_level,version,body,created_at,updated_at,tenant_id) VALUES($1,$2,'claim','L1',1,'{}',$3,$3,'tenant-b')`, [uuidv7(), engagementA, new Date().toISOString()]),
      /tenant_binding_mismatch/,
    );
    // ⚠️(a)：租户会话内无法解析归属的核心行落到会话租户（绝非缺省租户），RLS WITH CHECK 接受；无租户上下文的会话写入仍被策略拒绝（见第 7 步）。
    const unboundRecord = uuidv7();
    await sessionA.query(`INSERT INTO "${schema}".records(id,engagement_id,kind,trust_level,version,body,created_at,updated_at) VALUES($1,$2,'claim','L1',1,'{}',$3,$3)`, [unboundRecord, uuidv7(), new Date().toISOString()]);
    assert.equal((await admin.query(`SELECT tenant_id FROM "${schema}".records WHERE id=$1`, [unboundRecord])).rows[0].tenant_id, "tenant-a");

    // 7. 无租户上下文会话：RLS fail-closed 读 0 行；assertTenantBinding 缺上下文直接拒绝且不触碰数据。
    for (const table of ISOLATION_TABLES) {
      const visible = await anonymous.query(`SELECT COUNT(*)::int AS count FROM "${schema}"."${table}"`);
      assert.equal(visible.rows[0].count, 0, `无租户上下文会话不得读出 ${table} 任意行`);
    }
    // 无租户上下文的写操作同样被策略过滤：影响 0 行，不得修改任何租户数据。
    assert.equal((await anonymous.query(`UPDATE "${schema}".records SET body='{}' WHERE tenant_id='tenant-a'`)).rowCount, 0);
    const anonymousDriver = new PostgresAuthorityDriver(new pgModule.Pool({ connectionString: appUrl.toString(), max: 1 }), schema, false);
    await anonymousDriver.ready;
    await assert.rejects(anonymousDriver.transaction("read", () => assertTenantBinding(anonymousDriver, engagementA)), (error) => error.code === "authorization_error" && error.message === "缺少租户上下文");
    await assert.rejects(anonymousDriver.transaction("write", () => anonymousDriver.run("INSERT INTO records(id,engagement_id,kind,trust_level,version,body,created_at,updated_at) VALUES($1,$2,'claim','L1',1,'{}',$3,$3)", uuidv7(), engagementA, new Date().toISOString())), (error) => error.code === "42501");

    // 8. 带租户上下文：同租户绑定通过并返回租户；跨租户或不符一律 fail-closed。
    const driverA = new PostgresAuthorityDriver(new pgModule.Pool({ connectionString: appUrl.toString(), max: 1 }), schema, false);
    await driverA.ready;
    assert.equal(await driverA.transaction("read", () => assertTenantBinding(driverA, engagementA, "tenant-a")), "tenant-a");
    await assert.rejects(driverA.transaction("read", () => assertTenantBinding(driverA, engagementB, "tenant-a")), (error) => error.code === "authorization_error" && error.message === "租户绑定不符");
    await assert.rejects(driverA.transaction("read", () => assertTenantBinding(driverA, engagementA, "tenant-b")), (error) => error.code === "authorization_error" && error.message === "租户绑定不符");
    await assert.rejects(driverA.transaction("read", () => assertTenantBinding(driverA, uuidv7(), "tenant-a")), (error) => error.code === "authorization_error" && error.message === "Engagement 缺少租户绑定");
    // assertTenantBinding 在事务内建立会话租户：紧随其后的同事务查询按该租户过滤。
    const scoped = await driverA.transaction("read", async () => {
      await assertTenantBinding(driverA, engagementA, "tenant-a");
      return { a: (await driverA.get("SELECT COUNT(*)::int AS count FROM records WHERE tenant_id='tenant-a'")).count, b: (await driverA.get("SELECT COUNT(*)::int AS count FROM records WHERE tenant_id='tenant-b'")).count };
    });
    // 3 条 initializeEngagement 记录 + 第 6b 步落到会话租户的无绑定记录。
    assert.deepEqual(scoped, { a: 4, b: 0 });
    // 非 eb. 路由走 withTenantContext：驱动在每个事务开始时绑定会话租户，无需显式 assertTenantBinding。
    const contextView = await withTenantContext("tenant-b", () => driverA.transaction("read", async () => ({ a: (await driverA.get("SELECT COUNT(*)::int AS count FROM work_runs WHERE tenant_id='tenant-a'")).count, b: (await driverA.get("SELECT COUNT(*)::int AS count FROM work_runs WHERE tenant_id='tenant-b'")).count })));
    assert.deepEqual(contextView, { a: 0, b: 1 });
    assert.deepEqual(await driverA.transaction("read", async () => ({ a: (await driverA.get("SELECT COUNT(*)::int AS count FROM work_runs WHERE tenant_id='tenant-a'")).count })), { a: 0 }, "租户上下文不泄漏到后续事务");
    for (const driver of [anonymousDriver, driverA]) { await driver.close(); await driver.queryable.end(); }
    // 迁移后的 schema 在 migrate:false 门下布局完整（含全部 tenant_id 列）。
    assert.equal(driverA.migrated, true);

    // 9. B3-6 补齐的 eb_ 表（历史段/报告修订/Planner 决策/Reviewer 执行）与 join 子表 eb_job_results/eb_processing_bindings 同样按租户隔离。
    const EXTRA_TABLES = ["eb_history_segments", "eb_report_revisions", "eb_planner_decisions", "eb_reviewer_executions", "eb_job_results", "eb_processing_bindings"];
    const seedExtra = async (session, tenant, engagementId, jobId) => {
      const s = (table) => `"${schema}"."${table}"`;
      const now = new Date().toISOString();
      await session.query(`INSERT INTO ${s("eb_history_segments")}(engagement_id,session_id,sequence,branch_id,event_id,content_ref,content_hash,descriptor_digest,body) VALUES($1,$2,1,'main',$3,$4,$5,$5,$6)`, [engagementId, `session-${tenant}`, uuidv7(), `sha256:${"b".repeat(64)}`, `sha256:${"c".repeat(64)}`, JSON.stringify({ tenant })]);
      await session.query(`INSERT INTO ${s("eb_report_revisions")}(engagement_id,report_revision,execution_generation,source_manifest_digest,ir_digest,ir_body,status,body) VALUES($1,1,1,$2,$2,$3,'draft',$3)`, [engagementId, `sha256:${"d".repeat(64)}`, JSON.stringify({ tenant })]);
      await session.query(`INSERT INTO ${s("eb_planner_decisions")}(engagement_id,job_id,decision_id,request_id,request_digest,decision_body,receipt_body) VALUES($1,$2,$3,$4,$5,$6,$6)`, [engagementId, jobId, uuidv7(), uuidv7(), `sha256:${"e".repeat(64)}`, JSON.stringify({ tenant })]);
      await session.query(`INSERT INTO ${s("eb_reviewer_executions")}(engagement_id,execution_id,review_case_id,assignment_id,shard_id,reviewer_principal,snapshot_revision,snapshot_hash,manifest_hash,policy_digest,item_ids,request_digest,lease_expires_at,job_id,run_id,attempt_id,generation,manager_epoch,host_id,status,revision,execution_body,created_at,updated_at) VALUES($1,$2,$3,$4,'shard','reviewer',0,$5,$5,$5,'[]',$5,$6,$7,$8,$9,1,0,'host','begun',0,$10,$6,$6)`, [engagementId, uuidv7(), uuidv7(), uuidv7(), `sha256:${"f".repeat(64)}`, now, jobId, uuidv7(), uuidv7(), JSON.stringify({ tenant })]);
      await session.query(`INSERT INTO ${s("eb_job_results")}(result_ref,job_id,execution_body,result_body,result_digest,submitted_by) VALUES($1,$2,$3,$3,$4,'host')`, [uuidv7(), jobId, JSON.stringify({ tenant }), `sha256:${"1".repeat(64)}`]);
      await session.query(`INSERT INTO ${s("eb_processing_bindings")}(job_id,work_item_id,authorization_ref,role) VALUES($1,$2,$3,'solver')`, [jobId, uuidv7(), uuidv7()]);
    };
    await seedExtra(sessionA, "tenant-a", engagementA, rowsA.job);
    await seedExtra(sessionB, "tenant-b", engagementB, rowsB.job);
    for (const table of EXTRA_TABLES) {
      const ownerRows = await admin.query(`SELECT tenant_id FROM "${schema}"."${table}" ORDER BY tenant_id`);
      assert.deepEqual(ownerRows.rows.map((row) => row.tenant_id), ["tenant-a", "tenant-b"], `${table} owner 视角应同时存在两租户行`);
      const leaked = await sessionA.query(`SELECT COUNT(*)::int AS count FROM "${schema}"."${table}" WHERE tenant_id='tenant-b'`);
      assert.equal(leaked.rows[0].count, 0, `租户 A 会话不得读出 ${table} 的租户 B 行`);
    }
    assert.equal((await admin.query(`SELECT tenant_id FROM "${schema}".eb_job_results WHERE job_id=$1`, [rowsB.job])).rows[0].tenant_id, "tenant-b", "join 子表经 job_id→eb_jobs 解析租户");

    // 10. 注册表受 RLS 保护：租户 A 会话只能读出自己的绑定/租户行，跨租户直接读取为 0 行；解析经 definer 函数。
    assert.deepEqual((await sessionA.query(`SELECT engagement_id FROM "${schema}".eb_engagement_tenants`)).rows.map((row) => row.engagement_id), [engagementA]);
    assert.deepEqual((await sessionA.query(`SELECT tenant_id FROM "${schema}".eb_tenants`)).rows, [{ tenant_id: "tenant-a" }]);
    assert.equal((await sessionA.query(`SELECT COUNT(*)::int AS count FROM "${schema}".eb_engagement_tenants WHERE engagement_id=$1`, [engagementB])).rows[0].count, 0);
    assert.equal((await sessionA.query(`SELECT \"${schema}\".taric_engagement_tenant($1) AS tenant_id`, [engagementB])).rows[0].tenant_id, "tenant-b", "definer 解析仍可用于 assertTenantBinding 判定跨租户不符");

    // 11. ⚠️(a) 租户会话内无法解析归属的 events 行落到会话租户（绝不落到缺省租户），RLS WITH CHECK 接受。
    const orphanEvent = uuidv7();
    await sessionA.query(`INSERT INTO "${schema}".events(commit_seq,event_id,event_type,subject_id,payload,prev_hash,hash,created_at) SELECT h.next_seq,$1,'orphan.probe',$2,'{"note":"no-engagement"}',h.prev_hash,repeat('b',64),$3 FROM "${schema}".taric_audit_head() h`, [orphanEvent, uuidv7(), new Date().toISOString()]);
    assert.equal((await admin.query(`SELECT tenant_id FROM "${schema}".events WHERE event_id=$1`, [orphanEvent])).rows[0].tenant_id, "tenant-a");

    // 12. 运行时就绪检查 fail-closed：owner/超级用户运行时角色被拒绝；受限角色不被判为特权。
    const ownerReport = await owner.runtimeReadiness();
    assert.equal(ownerReport.runtime_state, "disabled");
    assert.equal(ownerReport.blocker, "runtime_role_privileged");
    assert.equal(ownerReport.compatibility?.failed_marker, "authority.runtime_role");
    assert.equal(ownerReport.health.runtime_role.superuser, true);
    assert.ok(ownerReport.health.runtime_role.owned_tenant_tables.includes("records"));
    const restrictedPool = new pgModule.Pool({ connectionString: appUrl.toString(), max: 1 });
    const restricted = new PostgresAuthorityStore(restrictedPool, { schema, migrate: false });
    try {
      const restrictedReport = await restricted.runtimeReadiness();
      assert.deepEqual(restrictedReport.health.runtime_role, { owned_tenant_tables: [], superuser: false, bypassrls: false });
      assert.notEqual(restrictedReport.blocker, "runtime_role_privileged");
      assert.notEqual(restrictedReport.compatibility?.failed_marker, "authority.runtime_role");
    } finally { await restricted.close(); await restrictedPool.end(); }

    // 13. 迁移角色必须 BYPASSRLS 或超级用户：普通角色迁移在 DO 块 fail-closed（不得留下半迁移 schema 可用）。
    const plainRole = `taric_rls_plain_${suffix}`;
    await admin.query(`CREATE ROLE ${plainRole} LOGIN PASSWORD 'taric'`);
    await admin.query(`GRANT CREATE ON DATABASE ${appUrl.pathname.slice(1)} TO ${plainRole}`);
    const plainUrl = new URL(databaseUrl);
    plainUrl.username = plainRole; plainUrl.password = "taric";
    const plainPool = new pgModule.Pool({ connectionString: plainUrl.toString(), max: 1 });
    const plain = new PostgresAuthorityStore(plainPool, { schema: `${schema}_plain` });
    try {
      await assert.rejects(plain.migrate(), /requires BYPASSRLS/);
      assert.equal(plain.manifest().primitive_state, "uninitialized");
    } finally { await plain.close(); await plainPool.end(); await admin.query(`DROP SCHEMA IF EXISTS ${schema}_plain CASCADE`); }

  } finally {
    for (const session of sessions) await session.close().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
    await admin.query(`REASSIGN OWNED BY taric_rls_plain_${suffix} TO postgres`).catch(() => {});
    await admin.query(`REVOKE CREATE ON DATABASE ${new URL(databaseUrl).pathname.slice(1)} FROM taric_rls_plain_${suffix}`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS taric_rls_plain_${suffix}`).catch(() => {});
    await admin.end();
  }
});
