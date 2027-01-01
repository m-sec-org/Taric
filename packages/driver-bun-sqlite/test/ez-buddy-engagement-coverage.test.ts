import { test, expect } from "bun:test";
import { join } from "node:path";
import { createPrincipal, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";

export async function prepareWorkbench(f) {
  const engagement = await f.dispatch("eb.engagement.create", f.operator, { requestId: uuidv7(), expectedRevision: 0, name: "覆盖项目", clientProjectId: "客户一", testWindow: { startsAt: new Date(Date.now()-60000).toISOString(), endsAt: new Date(Date.now()+3600000).toISOString() }, authorizationMaterialRefs: [], roeRefs: [] });
  const engagementId = engagement.engagementId;
  const actor = createPrincipal("operator", f.operator.id, engagementId);
  const host = createPrincipal("host", f.host.id, engagementId);
  const call = (op, body) => f.dispatch(op, actor, { engagementId, ...body });
  const query = () => call("eb.engagement.query", {});
  const assets = await call("eb.asset.put", { requestId: uuidv7(), expectedRevision: 1, assets: [{ kind: "url", canonicalTarget: "http://127.0.0.1/", tags: [] }] });
  const assetId = assets.assets[0].assetId;
  const items = await call("eb.test-item.put", { requestId: uuidv7(), expectedRevision: assets.revision, testItems: [{ actionCategory: "读取", applicableAssetIds: [assetId], acceptanceCriteria: ["保留响应"], requiredEvidenceKinds: ["http"], riskTags: [] }] });
  const scopeInput = { assetIds: [assetId], excludedTargets: [], allowedActionCategories: ["读取"], forbiddenActions: ["destructive"], allowedProtocols: ["http"], allowedPorts: [80], validFrom: engagement.testWindow.startsAt, validUntil: null, credentialUseRule: { mode: "none", allowedRefs: [] }, sourceRefs: [], transportPolicy: { methods: ["GET", "POST"], dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 }, redirects: { max_hops: 0, same_scope_only: true } } };
  const request = { engagementId, requestId: uuidv7(), expectedRevision: items.revision, revision: scopeInput };
  const { buildScopeArtifact } = await import("../../core/dist/index.js");
  const bytes = buildScopeArtifact(engagement, assets.assets, request, actor.id);
  const session = "范围约束正文";
  await f.dispatch("artifact.session.bind", host, { engagement_id: engagementId, session_id: session, root: f.engagementSessionRoot(engagementId, engagementId), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId }, session, bytes, host);
  const scope = await call("eb.scope.commit", { ...request, artifactRef: artifact.content_ref, artifactVersion: artifact.version });
  const plan = await call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: scope.revision, revision: { testItemIds: items.testItems.map((i) => i.testItemId), priorities: items.testItems.map((i) => ({ testItemId: i.testItemId, priority: 1 })), plannerPolicy: { promptDigest: `sha256:${"a".repeat(64)}`, modelRef: "测试模型" }, providerApproval: { approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required" }, concurrencyLimit: 1, budgets: { deadlineAt: new Date(Date.now()+600000).toISOString(), tokenLimit: 10000, bytesLimit: 100000, costLimitMicros: 500000, currency: "USD" }, autoDispatch: true, pausePolicy: { onBudgetExhausted: "pause", onScopeExpiry: "pause" } } });
  return { engagement, engagementId, actor, host, assets, items, scope, plan, artifact, bytes, query, call, request };
}
test("真实资源范围计划与覆盖单元构成同项目引用链并保持幂等", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f);
  const request = { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision };
  const projected = await p.call("eb.coverage.project", request);
  expect(projected.bindings).toHaveLength(1);
  expect((await f.store.get(projected.bindings[0].cellId)).kind).toBe("coverage");
  expect((await f.store.get(p.assets.assets[0].assetId)).kind).toBe("resource");
  expect((await f.store.get(p.scope.scope.scopeRevision)).policy.methods).toEqual(["GET", "POST"]);
  expect(p.scope.scope.validUntil).toBe(p.engagement.testWindow.endsAt);
  expect((await p.query()).authorizationStatus).toBe("unknown");
  expect(await p.call("eb.coverage.project", request)).toEqual(projected);
  const active = await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projected.revision, expectedSlotRevision: 0 });
  expect(active.active).toBe(true);
  expect((await p.call("eb.coverage.query", { scopeRevision: request.scopeRevision, planRevision: request.planRevision })).bindings).toEqual(projected.bindings);
 });
});
test("资产写入不能伪造覆盖状态且缺少真实范围计划的草稿不能激活", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f);
  await expect(p.call("eb.asset.put", { requestId: uuidv7(), expectedRevision: p.plan.revision, assets: [{ kind: "url", canonicalTarget: "http://127.0.0.1/", tags: [], coverageStatus: "tested" }] })).rejects.toMatchObject({ code: "validation_error" });
  await expect(f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: p.plan.revision, expectedSlotRevision: 0 })).rejects.toMatchObject({ code: "conflict" });
 });
});
test("九种原生覆盖状态只投影并保留关闭门缺口", async () => {
 const { coverageStatus } = await import("../../core/dist/index.js");
 const expected = { not_tested: "pending", queued: "pending", in_progress: "in_progress", tested_no_observation: "tested", positive: "tested", inconclusive: "blocked", blocked: "blocked", blocked_by_control: "blocked", not_applicable: "not_applicable" };
 for (const [native, product] of Object.entries(expected)) expect(coverageStatus(native)).toBe(product);
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f);
  const projected = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
  const binding = projected.bindings[0], cell = await f.store.get(binding.cellId);
  await f.dispatch("coverage.record", p.actor, { engagement_id: p.engagementId, resource_ref: binding.assetId, test_category: cell.test_category, operation: cell.operation, conditions: cell.conditions, scope_revision_ref: cell.scope_revision_ref, policy_digest: cell.policy_digest, status: "tested_no_observation", limitations: [], expected_version: cell.version, cell_id: cell.id, idempotency_key: uuidv7() });
  const current = await p.call("eb.coverage.query", { scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
  expect(current.bindings[0]).toMatchObject({ status: "tested", nativeStatus: "tested_no_observation", gaps: ["negative_only"] });
 });
});
test("错误范围正文与陈旧CAS不会移动当前范围指针", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f);
  const current = await p.query();
  await expect(p.call("eb.scope.commit", { ...p.request, requestId: uuidv7(), expectedRevision: current.revision, artifactRef: p.artifact.content_ref, artifactVersion: p.artifact.version })).rejects.toMatchObject({ code: "validation_error" });
  expect(await p.query()).toEqual(current);
  await expect(p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: 0, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision })).rejects.toMatchObject({ code: "stale_version" });
 });
});
test("覆盖审计失败全部回滚且真实单元可用于分派校验", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f);
  const request = { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision };
  const before = await f.driver.get("SELECT COUNT(*) AS count FROM records");
  const run = f.driver.run.bind(f.driver);
  f.driver.run = async (sql, ...args) => { if (sql.startsWith("INSERT INTO events") && args.includes("eb.coverage.project")) throw new Error("覆盖审计中断"); return run(sql, ...args); };
  await expect(p.call("eb.coverage.project", request)).rejects.toBeDefined();
  f.driver.run = run;
  expect(await f.driver.get("SELECT COUNT(*) AS count FROM records")).toEqual(before);
  expect((await p.query()).revision).toBe(p.plan.revision);
  const projected = await p.call("eb.coverage.project", request);
  const { validateAssignment } = await import("../../core/dist/ez-buddy/jobs.js");
  await expect(validateAssignment(f.driver, p.engagementId, p.scope.scope.scopeRevision, { title: "真实任务", objective: "只读检查", acceptanceCriteria: ["保留证据"], coverageManifestRef: projected.manifestRef, coverageCellRefs: projected.bindings.map(c => c.cellId), credentialRefs: [], sourceRefs: [p.artifact.content_ref] }, p.plan.plan.budgets.deadlineAt)).resolves.toBeDefined();
 });
});
test("工作台项目不能绕过全局槽位直接领取原生WorkRun", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f);
  const item = await f.store.createRecord({ engagement_id: p.engagementId, kind: "work_item", title: "原生领取", status: "queued", acceptance_criteria: ["测试槽位约束"] }, "L2");
  await expect(f.store.claimWorkRun({ engagement_id: p.engagementId, work_item_id: item.id, host_id: p.host.id, agent_id: "测试代理" })).rejects.toMatchObject({ code: "conflict" });
  const projected = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projected.revision, expectedSlotRevision: 0 });
  await expect(f.store.claimWorkRun({ engagement_id: p.engagementId, work_item_id: item.id, host_id: p.host.id, agent_id: "测试代理" })).rejects.toMatchObject({ code: "conflict" });
 });
});
test("原生资产版本变化后冻结计划不能继续投影或激活", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f), id = p.assets.assets[0].assetId;
  const resource = await f.store.get(id);
  await f.store.commit({ ...resource, tags: ["原生修订"] }, "L2", undefined, { operation: "resource.patch", principal: p.actor.id }, true, resource.version);
  await expect(p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision })).rejects.toMatchObject({ code: "stale_version" });
 });
});
test("冷重开后旧计划仍读取旧测试项正文且不能再用于新派发", async () => {
 await withEbAuthority(async f => {
  const p = await prepareWorkbench(f), original = p.items.testItems[0];
  const changed = await p.call("eb.test-item.put", { requestId: uuidv7(), expectedRevision: p.plan.revision, testItems: [{ ...original, acceptanceCriteria: ["第二版验收要求"] }] });
  await f.closeAndReopen();
  const frozen = await p.call("eb.test-item.query", { planRevision: p.plan.plan.planRevision });
  expect(frozen.testItems).toEqual([original]);
  expect((await p.call("eb.test-item.query", {})).testItems[0].acceptanceCriteria).toEqual(["第二版验收要求"]);
  await expect(p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: changed.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision })).rejects.toMatchObject({ code: "stale_version" });
 });
});
