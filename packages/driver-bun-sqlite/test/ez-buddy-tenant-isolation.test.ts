import { expect, test } from "bun:test";
import { uuidv7 } from "../../core/dist/index.js";
import { createEbAssignment, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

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

test("engagement.init 可显式绑定企业租户", async () => {
  await withEbAuthority(async f => {
    const created = await f.dispatch("engagement.init", f.operator, { tenant_id: "tenant-a", scope: { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:租户甲" } });
    const binding = await f.driver.get<{ tenant_id: string }>("SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?", created.id);
    expect(binding?.tenant_id).toBe("tenant-a");
  });
});

test("跨租户 principal 与缺失绑定均 fail-closed", async () => {
  await withEbAuthority(async f => {
    const intruder = { ...f.host, tenant_id: "tenant-b" };
    await expect(f.dispatch("eb.authority.query", intruder, { engagementId: f.engagementId })).rejects.toMatchObject({ code: "authorization_error" });
    await f.driver.run("DELETE FROM eb_engagement_tenants WHERE engagement_id=?", f.engagementId);
    await expect(f.dispatch("eb.authority.query", f.host, { engagementId: f.engagementId })).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("无租户绑定的 eb_ L2 插入被触发器拒绝", async () => {
  await withEbAuthority(async f => {
    await expect(f.driver.run(
      "INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,phase,revision) VALUES(?,?,?,?,?,?,?,?,?)",
      uuidv7(), uuidv7(), uuidv7(), "范围修订一", new Date(Date.now() + 600000).toISOString(), "{}", 0, "executing", 1,
    )).rejects.toThrow("tenant_binding_missing");
  });
});
