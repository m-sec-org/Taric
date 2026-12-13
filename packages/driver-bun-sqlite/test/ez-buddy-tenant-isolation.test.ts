import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { AUTHORITY_SQL_SCHEMA_VERSION, AUTHORITY_SQL_TABLES, registerTransportPrincipal, uuidv7 } from "../../core/dist/index.js";
import { SCHEMA_VERSION } from "../../schemas/dist/src/index.js";
import { BunSqliteAuthorityDriver } from "../dist/index.js";
import { createEbAssignment, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

const engagementInput = (requestId: string) => ({
  requestId,
  expectedRevision: 0,
  name: "租户测试项目",
  clientProjectId: "租户客户一",
  testWindow: { startsAt: new Date(Date.now() - 60000).toISOString(), endsAt: new Date(Date.now() + 3600000).toISOString() },
  authorizationMaterialRefs: [],
  roeRefs: [],
});

test("engagement.init 缺省绑定 local-single-tenant，eb_ L2 行携带 tenant_id", async () => {
  await withEbAuthority(async f => {
    const binding = await f.driver.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", f.engagementId);
    expect(binding?.tenant_id).toBe("local-single-tenant");
    await createEbAssignment(f);
    const rows = await f.driver.all<{ tenant_id: string }>("SELECT tenant_id FROM eb_assignments WHERE engagement_id=?", f.engagementId);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.tenant_id === "local-single-tenant")).toBe(true);
  });
});

test("engagement.init 严格校验 tenant_id，禁止静默回退并支持企业租户继承", async () => {
  await withEbAuthority(async f => {
    const scope = { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:租户甲" };
    const created = await f.dispatch("engagement.init", f.operator, { tenant_id: "tenant-a", scope });
    const binding = await f.driver.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", created.id);
    expect(binding?.tenant_id).toBe("tenant-a");

    // 非法/空白/含首尾空白/非字符串 tenant_id 均拒绝，严禁静默回退 local-single-tenant
    for (const badTenant of ["", "   ", " tenant-a", "tenant-a ", "\ttenant-a", 123, null, {}]) {
      await expect(f.dispatch("engagement.init", f.operator, { tenant_id: badTenant, scope })).rejects.toMatchObject({ code: "validation_error" });
    }
    await expect(f.store.initializeEngagement({ tenant_id: "  ", scope })).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.store.initializeEngagement({ tenant_id: " tenant-a ", scope })).rejects.toMatchObject({ code: "validation_error" });

    // 企业操作员未指定 tenant_id 时自动继承 principal.tenant_id；跨租户指定则拒绝
    const opA = registerTransportPrincipal({ ...f.operator, tenant_id: "tenant-a" });
    const inherited = await f.dispatch("engagement.init", opA, { scope });
    expect((await f.driver.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", inherited.id))?.tenant_id).toBe("tenant-a");
    await expect(f.dispatch("engagement.init", opA, { tenant_id: "tenant-b", scope })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("跨租户 principal 与缺失绑定均 fail-closed", async () => {
  await withEbAuthority(async f => {
    const intruder = registerTransportPrincipal({ ...f.host, tenant_id: "tenant-b" });
    await expect(f.dispatch("eb.authority.query", intruder, { engagementId: f.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    await f.driver.run("DELETE FROM eb_engagement_tenants WHERE engagement_id=?", f.engagementId);
    await expect(f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "Engagement 缺少租户绑定" });
  });
});

test("无租户绑定的 eb_ L2 插入与 UPDATE 篡改 tenant_id/engagement_id 均被触发器拒绝", async () => {
  await withEbAuthority(async f => {
    await expect(f.driver.run(
      "INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES(?,?,?,?,?,?,?,?,?)",
      uuidv7(), uuidv7(), uuidv7(), "范围修订一", new Date(Date.now() + 600000).toISOString(), "{}", 0, "executing", 1,
    )).rejects.toThrow("tenant_binding_missing");

    const assignment = await createEbAssignment(f);
    const other = await f.dispatch("engagement.init", f.operator, { tenant_id: "tenant-b", scope: { allowed_targets: ["https://other.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:租户乙" } });

    // 常规业务字段 UPDATE（不改 tenant_id 与 engagement_id）正常通过
    const updated = await f.driver.run("UPDATE eb_assignments SET phase='completed' WHERE assignment_id=?", assignment.assignmentId);
    expect(updated.changes).toBe(1);

    // 篡改 tenant_id 为其他租户或空字符串，或换绑 engagement_id 均被 BEFORE UPDATE 拒绝
    await expect(f.driver.run("UPDATE eb_assignments SET tenant_id='tenant-b' WHERE assignment_id=?", assignment.assignmentId)).rejects.toThrow("tenant_binding_mismatch");
    await expect(f.driver.run("UPDATE eb_assignments SET tenant_id='' WHERE assignment_id=?", assignment.assignmentId)).rejects.toThrow("tenant_binding_missing");
    await expect(f.driver.run("UPDATE eb_assignments SET engagement_id=? WHERE assignment_id=?", other.id, assignment.assignmentId)).rejects.toThrow("tenant_binding_mismatch");
    await expect(f.driver.run("UPDATE eb_assignments SET engagement_id=?, tenant_id='tenant-b' WHERE assignment_id=?", other.id, assignment.assignmentId)).rejects.toThrow("tenant_binding_mismatch");
    await expect(f.driver.run("UPDATE eb_assignments SET engagement_id=? WHERE assignment_id=?", uuidv7(), assignment.assignmentId)).rejects.toThrow("tenant_binding_missing");
  });
});

test("5 个独立 eb.* 路由均强制租户守卫（create/query/activate/archive-query/planner.authorization.query）", async () => {
  await withEbAuthority(async f => {
    const opA = registerTransportPrincipal({ ...f.operator, tenant_id: "tenant-a" });
    const opB = registerTransportPrincipal({ ...f.operator, tenant_id: "tenant-b" });

    // 1. eb.engagement.create：校验空白/首尾空白 tenantId，拒绝跨租户，缺省继承 principal.tenant_id
    for (const badTenant of ["   ", " tenant-a", "tenant-a "]) {
      await expect(f.dispatch("eb.engagement.create", f.operator, { ...engagementInput(uuidv7()), tenantId: badTenant })).rejects.toMatchObject({ code: "validation_error" });
    }
    await expect(f.dispatch("eb.engagement.create", opA, { ...engagementInput(uuidv7()), tenantId: "tenant-b" })).rejects.toMatchObject({ code: "authorization_error" });

    const createdA = await f.dispatch("eb.engagement.create", opA, engagementInput(uuidv7()));
    expect((await f.driver.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", createdA.engagementId))?.tenant_id).toBe("tenant-a");

    // 2. eb.engagement.query：带 engagementId 时跨租户拒绝，同租户放行
    await expect(f.dispatch("eb.engagement.query", opB, { engagementId: createdA.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    await expect(f.dispatch("eb.engagement.query", f.operator, { engagementId: createdA.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    expect((await f.dispatch("eb.engagement.query", opA, { engagementId: createdA.engagementId })).engagementId).toBe(createdA.engagementId);

    // 3. eb.engagement.activate：跨租户拒绝，无绑定拒绝
    await expect(f.dispatch("eb.engagement.activate", opB, { engagementId: createdA.engagementId, requestId: uuidv7(), expectedRevision: createdA.revision, expectedSlotRevision: 0 })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    await expect(f.dispatch("eb.engagement.activate", f.operator, { engagementId: createdA.engagementId, requestId: uuidv7(), expectedRevision: createdA.revision, expectedSlotRevision: 0 })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });

    // 4. eb.engagement.archive-query：跨租户拒绝，同租户放行
    const archiveQuery = { engagementId: createdA.engagementId, requestId: uuidv7(), expectedRevision: createdA.revision, managerEpoch: 0, reason: "归档查询租户测试" };
    await expect(f.dispatch("eb.engagement.archive-query", opB, archiveQuery)).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    await expect(f.dispatch("eb.engagement.archive-query", f.operator, archiveQuery)).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    expect(await f.dispatch("eb.engagement.archive-query", opA, archiveQuery)).toEqual({ engagement: null });

    // 5. eb.planner.authorization.query：跨租户拒绝，缺绑定拒绝，同租户放行
    const scopedOpA = registerTransportPrincipal({ ...opA, engagement_id: createdA.engagementId });
    const scopedOpB = registerTransportPrincipal({ ...opB, engagement_id: createdA.engagementId });
    const scopedLocal = registerTransportPrincipal({ ...f.operator, engagement_id: createdA.engagementId });
    await expect(f.dispatch("eb.planner.authorization.query", scopedOpB, { engagementId: createdA.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    await expect(f.dispatch("eb.planner.authorization.query", scopedLocal, { engagementId: createdA.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "租户绑定不符" });
    expect(await f.dispatch("eb.planner.authorization.query", scopedOpA, { engagementId: createdA.engagementId })).toEqual({ selection: null });

    // 删除绑定后上述路由全部 fail-closed
    await f.driver.run("DELETE FROM eb_engagement_tenants WHERE engagement_id=?", createdA.engagementId);
    await expect(f.dispatch("eb.engagement.query", opA, { engagementId: createdA.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "Engagement 缺少租户绑定" });
    await expect(f.dispatch("eb.engagement.activate", opA, { engagementId: createdA.engagementId, requestId: uuidv7(), expectedRevision: createdA.revision, expectedSlotRevision: 0 })).rejects.toMatchObject({ code: "authorization_error", message: "Engagement 缺少租户绑定" });
    await expect(f.dispatch("eb.engagement.archive-query", opA, archiveQuery)).rejects.toMatchObject({ code: "authorization_error", message: "Engagement 缺少租户绑定" });
    await expect(f.dispatch("eb.planner.authorization.query", scopedOpA, { engagementId: createdA.engagementId })).rejects.toMatchObject({ code: "authorization_error", message: "Engagement 缺少租户绑定" });
  });
});

test("SQLite 迁移遇到无绑定历史行时抛 conflict 并原子回滚不留脏状态", async () => {
  const dir = mkdtempSync(join(tmpdir(), "taric-tenant-migration-"));
  const dbPath = join(dir, "legacy-unbound.sqlite");
  try {
    // 构造一个尚未添加 tenant_id 列的旧库，且 eb_assignments 含无 eb_engagement_tenants 绑定的孤儿行
    const seed = new Database(dbPath);
    try {
      seed.exec(AUTHORITY_SQL_TABLES);
      seed.query("INSERT INTO metadata(key,value) VALUES('schema_version',?),('storage_format',?)").run(SCHEMA_VERSION, AUTHORITY_SQL_SCHEMA_VERSION);
      seed.query(
        "INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(uuidv7(), uuidv7(), uuidv7(), "孤儿范围", new Date(Date.now() + 600000).toISOString(), "{}", 0, "executing", 1);
    } finally {
      seed.close();
    }

    const driver = new BunSqliteAuthorityDriver(dbPath);
    try {
      await expect(driver.ready).rejects.toMatchObject({ code: "conflict" });
    } finally {
      await driver.close();
    }

    // 验证事务已完整回滚：tenant_id 列和触发器均未残留
    const verify = new Database(dbPath, { readonly: true });
    try {
      const columns = (verify.query("PRAGMA table_info(eb_assignments)").all() as Array<{ name: string }>).map(c => c.name);
      expect(columns).not.toContain("tenant_id");
      const trigger = verify.query("SELECT name FROM sqlite_master WHERE type='trigger' AND name='eb_assignments_tenant_nonempty'").get();
      expect(trigger).toBeNull();
    } finally {
      verify.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("eb.engagement.list 仅返回绑定到 principal 租户的项目（fail-closed 租户隔离）", async () => {
  await withEbAuthority(async f => {
    const opA = registerTransportPrincipal({ ...f.operator, tenant_id: "tenant-a" });
    const opB = registerTransportPrincipal({ ...f.operator, tenant_id: "tenant-b" });
    const input = (requestId: string) => ({
      requestId, expectedRevision: 0, name: "列表项目", clientProjectId: "客户",
      testWindow: { startsAt: new Date(Date.now() - 60000).toISOString(), endsAt: new Date(Date.now() + 3600000).toISOString() },
      authorizationMaterialRefs: [], roeRefs: [],
    });
    const a1 = await f.dispatch("eb.engagement.create", opA, { ...input("创建甲一"), tenantId: "tenant-a" });
    const a2 = await f.dispatch("eb.engagement.create", opA, { ...input("创建甲二"), tenantId: "tenant-a" });
    const b1 = await f.dispatch("eb.engagement.create", opB, { ...input("创建乙一"), tenantId: "tenant-b" });

    const listA = await f.dispatch("eb.engagement.list", opA, {});
    expect(listA.engagements.map((e: { engagementId: string }) => e.engagementId).sort()).toEqual([a1.engagementId, a2.engagementId].sort());
    const listB = await f.dispatch("eb.engagement.list", opB, {});
    expect(listB.engagements.map((e: { engagementId: string }) => e.engagementId)).toEqual([b1.engagementId]);

    // 缺省租户（local-single-tenant）操作员只见本地工作台项目，不见企业租户项目。
    const localEng = await f.dispatch("eb.engagement.create", f.operator, input("创建本地"));
    const listLocal = await f.dispatch("eb.engagement.list", f.operator, {});
    expect(listLocal.engagements.some((e: { engagementId: string }) => e.engagementId === localEng.engagementId)).toBe(true);
    expect(listLocal.engagements.some((e: { engagementId: string }) => [a1.engagementId, a2.engagementId, b1.engagementId].includes(e.engagementId))).toBe(false);

    // 携带项目绑定的非 bootstrap 身份拒绝全局列表。
    await expect(f.dispatch("eb.engagement.list", f.host, {})).rejects.toMatchObject({ code: "authorization_error" });
  });
});
