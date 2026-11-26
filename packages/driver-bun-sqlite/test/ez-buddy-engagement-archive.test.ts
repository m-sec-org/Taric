import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, ebDigest } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";
const canonical = value => value === null || typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
async function archiveFixture(f) {
 const p = await prepareWorkbench(f);
 const projected = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
 const active = await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projected.revision, expectedSlotRevision: 0 });
 const control = await f.dispatch("eb.authority.activate", p.host, { ...f.activation(), engagementId: p.engagementId });
 const request = { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: active.revision, reason: "操作者归档", managerEpoch: control.managerEpoch };
 const receipt = { receiptId: uuidv7(), supervisorIncarnation: "主机一:启动一:监管一", observedAt: new Date().toISOString(), physicalInventoryDigest: ebDigest([]), spoolInventoryDigest: ebDigest([]), physicalComplete: true, spoolComplete: true, unresolvedIds: [], pendingDeliveryIds: [] };
 const signature = createHmac("sha256", f.configuration.reconciliationKey).update(canonical({ protocol: "ez-buddy-engagement-archive/1", operation: "eb.engagement.archive", request, receipt })).digest("hex");
 return { ...p, active, control, request: { ...request, archiveReceipt: { ...receipt, signature } } };
}
test("专用签名归档清槽位并阻止旧会话复活且可幂等查询", async () => {
 await withEbAuthority(async f => {
  const p = await archiveFixture(f);
  const archived = await p.call("eb.engagement.archive", p.request);
  expect(archived).toMatchObject({ status: "archived", active: false, revision: p.active.revision+1 });
  expect(await p.call("eb.engagement.archive", p.request)).toEqual(archived);
  await expect(f.dispatch("eb.authority.activate", p.host, { ...f.activation({ requestId: uuidv7(), expectedRevision: p.control.revision }), engagementId: p.engagementId })).rejects.toMatchObject({ code: "conflict" });
  await f.closeAndReopen();
  expect(await f.dispatch("eb.engagement.query", f.operator, {})).toEqual({ activeEngagementId: null, slotRevision: 2 });
 });
});
test("篡改签名和未决物理或spool事实拒绝归档且保留活动槽位", async () => {
 await withEbAuthority(async f => {
  const p = await archiveFixture(f);
  await expect(p.call("eb.engagement.archive", { ...p.request, reason: "篡改归档理由" })).rejects.toMatchObject({ code: "invalid_receipt" });
  await expect(p.call("eb.engagement.archive", { ...p.request, archiveReceipt: { ...p.request.archiveReceipt, pendingDeliveryIds: ["未确认交付"] } })).rejects.toMatchObject({ code: "engagement_not_quiescent" });
  expect((await p.query()).active).toBe(true);
 });
});
test("归档审计失败回滚槽位、epoch和证明消费", async () => {
 await withEbAuthority(async f => {
  const p = await archiveFixture(f);
  const run = f.driver.run.bind(f.driver);
  f.driver.run = async (sql, ...args) => { if (sql.startsWith("INSERT INTO events") && args.includes("eb.engagement.archive")) throw new Error("归档审计中断"); return run(sql, ...args); };
  await expect(p.call("eb.engagement.archive", p.request)).rejects.toBeDefined();
  f.driver.run = run;
  expect((await p.query()).active).toBe(true);
  expect((await f.driver.get("SELECT manager_epoch FROM eb_engagement_control WHERE engagement_id=?", p.engagementId)).manager_epoch).toBe(p.control.managerEpoch);
  expect(await f.driver.get("SELECT * FROM eb_archive_receipts WHERE receipt_id=?", p.request.archiveReceipt.receiptId)).toBeNull();
  expect((await p.call("eb.engagement.archive", p.request)).active).toBe(false);
 });
});
test("归档业务重试不绑定新盘点证明且冷重开可按原身份找回回执", async () => {
 await withEbAuthority(async f => {
  const p = await archiveFixture(f);
  const archived = await p.call("eb.engagement.archive", p.request);
  const { archiveReceipt, ...business } = p.request;
  const retry = { ...p.request, archiveReceipt: { ...archiveReceipt, receiptId: uuidv7(), observedAt: new Date(Date.now()+1).toISOString() } };
  expect(await p.call("eb.engagement.archive", retry)).toEqual(archived);
  await f.closeAndReopen();
  expect(await f.dispatch("eb.engagement.archive-query", f.operator, business)).toEqual({ engagement: archived });
  for (const patch of [{ reason: "另一个归档理由" }, { expectedRevision: business.expectedRevision+1 }, { engagementId: f.engagementId }]) await expect(f.dispatch("eb.engagement.archive-query", f.operator, { ...business, ...patch })).rejects.toMatchObject({ code: "idempotency_conflict" });
  const { createPrincipal } = await import("../../core/dist/index.js");
  await expect(f.dispatch("eb.engagement.archive-query", createPrincipal("operator", "其他操作员"), business)).rejects.toMatchObject({ code: "authorization_error" });
 });
});
test("未提交归档拒绝过期篡改和ready域证明且允许相同业务请求重新盘点", async () => {
 await withEbAuthority(async f => {
  const p = await archiveFixture(f);
  const { archiveReceipt, ...request } = p.request;
  expect(await f.dispatch("eb.engagement.archive-query", f.operator, request)).toEqual({ engagement: null });
  for (const bad of [
    { ...archiveReceipt, observedAt: new Date(Date.now()-60000).toISOString() },
    { ...archiveReceipt, signature: "0".repeat(64) },
    { ...archiveReceipt, signature: createHmac("sha256", f.configuration.reconciliationKey).update(canonical({ protocol: "ez-buddy-lifecycle/1", operation: "eb.authority.ready", request, receipt: archiveReceipt })).digest("hex") },
  ]) await expect(p.call("eb.engagement.archive", { ...request, archiveReceipt: bad })).rejects.toMatchObject({ code: "invalid_receipt" });
  expect((await p.query()).active).toBe(true);
  expect((await p.call("eb.engagement.archive", p.request)).status).toBe("archived");
 });
});


test("归档请求号与同项目其他操作冲突时不消费证明", async () => {
 await withEbAuthority(async f => {
  const p = await archiveFixture(f);
  await f.driver.run("INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)", p.engagementId, p.request.requestId, "eb.processing.authorize", `operator:${f.operator.id}`, ebDigest({}), "{}");
  await expect(p.call("eb.engagement.archive", p.request)).rejects.toMatchObject({ code: "idempotency_conflict" });
  expect((await p.query()).active).toBe(true);
  expect(await f.driver.get("SELECT * FROM eb_archive_receipts WHERE receipt_id=?", p.request.archiveReceipt.receiptId)).toBeNull();
 });
});
