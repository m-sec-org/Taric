import { expect, test } from "bun:test";
import { createPrincipal } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";

export function engagementInput(requestId = "创建项目一") {
  return { requestId, expectedRevision: 0, name: "授权项目一", clientProjectId: "客户项目一", testWindow: { startsAt: new Date(Date.now()-60000).toISOString(), endsAt: new Date(Date.now()+3600000).toISOString() }, authorizationMaterialRefs: [], roeRefs: [] };
}
test("全局创建原生空范围草稿并幂等且冷重开可读", async () => {
  await withEbAuthority(async (f) => {
    const input = engagementInput();
    const first = await f.dispatch("eb.engagement.create", f.operator, input);
    expect(first).toMatchObject({ status: "draft", active: false, authorizationStatus: "unknown", revision: 1 });
    const native = await f.store.get(first.engagementId);
    expect((await f.store.get(native.scope_ref)).allowed_targets).toEqual([]);
    expect(await f.dispatch("eb.engagement.create", f.operator, input)).toEqual(first);
    await expect(f.dispatch("eb.engagement.create", f.operator, { ...input, name: "篡改" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.engagement.query", f.operator, { engagementId: first.engagementId })).toEqual(first);
    expect(await f.dispatch("eb.engagement.query", f.operator, {})).toEqual({ activeEngagementId: null, slotRevision: 0 });
  });
});
test("项目身份与伪造身份不能创建全局项目且草稿不能执行", async () => {
  await withEbAuthority(async (f) => {
    const scoped = createPrincipal("operator", f.operator.id, f.engagementId);
    for (const actor of [scoped, f.host, { ...f.operator }]) await expect(f.dispatch("eb.engagement.create", actor, engagementInput())).rejects.toMatchObject({ code: "authorization_error" });
    const draft = await f.dispatch("eb.engagement.create", f.operator, engagementInput("创建草稿"));
    const host = createPrincipal("host", f.host.id, draft.engagementId);
    await expect(f.dispatch("eb.authority.activate", host, { ...f.activation(), engagementId: draft.engagementId })).rejects.toMatchObject({ code: "conflict" });
  });
});
test("两连接竞争唯一槽位且冷重开保持槽位水位", async () => {
  const { acquireEngagementSlot } = await import("../../core/dist/ez-buddy/engagement.js");
  await withEbAuthority(async (f) => {
    const first = await f.dispatch("eb.engagement.create", f.operator, engagementInput("第一项目"));
    const second = await f.dispatch("eb.engagement.create", f.operator, engagementInput("第二项目"));
    const connection = await f.secondConnection();
    const results = await Promise.allSettled([f.store.withEngagementBootstrapTransaction(f.operator.id, "eb.engagement.create", (sql) => acquireEngagementSlot(sql, first.engagementId, 0)), connection.store.withEngagementBootstrapTransaction(f.operator.id, "eb.engagement.create", (sql) => acquireEngagementSlot(sql, second.engagementId, 0))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await f.closeAndReopen();
    const slot = await f.dispatch("eb.engagement.query", f.operator, {});
    expect([first.engagementId, second.engagementId]).toContain(slot.activeEngagementId);
    expect(slot.slotRevision).toBe(1);
  });
});
test("创建审计失败回滚原生项目范围和幂等回执", async () => {
  await withEbAuthority(async (f) => {
    const count = await f.driver.get("SELECT COUNT(*) AS count FROM records");
    const run = f.driver.run.bind(f.driver);
    f.driver.run = async (sql, ...args) => {
      if (sql.startsWith("INSERT INTO events") && args.includes("eb.engagement.create")) throw new Error("审计写入中断");
      return run(sql, ...args);
    };
    await expect(f.dispatch("eb.engagement.create", f.operator, engagementInput("回滚创建"))).rejects.toBeDefined();
    f.driver.run = run;
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM records")).toEqual(count);
    expect(await f.driver.get("SELECT * FROM eb_bootstrap_requests WHERE request_id=?", "回滚创建")).toBeNull();
  });
});
