import { test, expect } from "bun:test";
import { uuidv7, createPrincipal } from "../../core/dist/index.js";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";
import { withEbAuthority, completeEbRecovery, signedReceipt, ebDigest, physicalProof, signEbPhysical, currentEbManager } from "../../core/test/helpers/ez-buddy.mjs";

async function runningWorkbench(f) {
 const p = await prepareWorkbench(f);
 const projection = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
 const product = await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projection.revision, expectedSlotRevision: 0 });
 f.setClock(new Date(Date.parse(p.plan.plan.budgets.deadlineAt)-1000).toISOString());
 const activated = await f.dispatch("eb.authority.activate", p.host, { ...f.activation(), engagementId: p.engagementId });
 const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
 await completeEbRecovery(f, p.engagementId, p.host);
  const ready = await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { observedAt: await f.driver.now() }) });
 const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
 const modelAuthorization = await f.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget, policyDigest: ebDigest({ policy: "模型处理" }), approvalRef: "测试批准模型" });
 const assignmentInput = { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: ready.revision, taskManifest: { title: "收尾测试", objective: "只读验证", acceptanceCriteria: ["完整收尾"], coverageManifestRef: projection.manifestRef, coverageCellRefs: projection.bindings.map(c => c.cellId), credentialRefs: [], sourceRefs: [p.artifact.content_ref] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget, processingAuthorizationRef: modelAuthorization.processingAuthorizationRef };
 const assignment = await f.dispatch("eb.assignment.create", p.host, assignmentInput);
 const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
 const fixture = { ...f, engagementId: p.engagementId, host: p.host };
 return { ...p, product, assignment, assignmentInput, execution, fixture };
}
for (const mode of ["计划过期", "修改测试项清空计划"]) test(`${mode}后旧Solver可以停止确认恢复而禁止新目标执行`, async () => {
 await withEbAuthority(async f => {
  const p = await runningWorkbench(f);
  if (mode === "计划过期") f.setClock(new Date(Date.parse(p.plan.plan.budgets.deadlineAt)+1).toISOString());
  else await p.call("eb.test-item.put", { requestId: uuidv7(), expectedRevision: p.product.revision, testItems: [{ ...p.items.testItems[0], acceptanceCriteria: ["修改后要求"] }] });
  const manager = await currentEbManager(p.fixture);
  const launch = await f.driver.get("SELECT effect_id FROM eb_runtime_effects WHERE run_id=? AND kind='launch'", p.execution.fence.runId);
  await expect(f.dispatch("eb.effect.claim", p.host, { ...manager, requestId: uuidv7(), effectId: launch.effect_id, kind: "launch", runId: p.execution.fence.runId, fence: p.execution.fence })).rejects.toBeDefined();
  await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: p.assignment.jobId })).rejects.toBeDefined();
  await expect(f.dispatch("eb.assignment.create", p.host, { ...p.assignmentInput, requestId: uuidv7(), expectedRevision: p.assignment.revision })).rejects.toBeDefined();
  const target = { ...manager, effectId: uuidv7(), runId: p.execution.fence.runId, kind: "stop", fence: p.execution.fence };
  await f.dispatch("eb.effect.request", p.host, { ...target, requestId: uuidv7(), mode: "ensure", physicalIdentity: { state: "unbound" } });
  const claim = await f.dispatch("eb.effect.claim", p.host, { ...target, requestId: uuidv7() });
  const ack = signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied", proof: await physicalProof(p.fixture) });
  expect((await f.dispatch("eb.effect.ack", p.host, ack)).status).toBe("applied");
  const reconcile = signEbPhysical("eb.execution.reconcile", { ...manager, requestId: uuidv7(), effectId: target.effectId, fence: p.execution.fence, claimRef: claim.claimRef, observation: await physicalProof(p.fixture), outcome: "cancelled" });
  expect(await f.dispatch("eb.execution.reconcile", p.host, reconcile)).toMatchObject({ executionTerminal: true, runStatus: "cancelled", launchAllowed: false });
 });
});
test("计划过期后独立行政授权仍可领取续租读取和提交", async () => {
 await withEbAuthority(async f => {
  const p = await runningWorkbench(f);
  const authorize = { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [p.artifact.content_ref], expiresAt: new Date(Date.parse(p.plan.plan.budgets.deadlineAt)+1200000).toISOString(), budget: { tokens: 1000 }, policyDigest: ebDigest({ policy: "独立审核授权" }) };
  const authorization = await f.dispatch("eb.processing.authorize", p.actor, authorize);
  const input = { sourceRefs: [p.artifact.content_ref] };
  const job = await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "review", input, inputDigest: ebDigest(input), ...authorization, budget: authorize.budget });
  f.setClock(new Date(Date.parse(p.plan.plan.budgets.deadlineAt)+1).toISOString());
  await f.dispatch("eb.processing.authorize", p.actor, { ...authorize, requestId: uuidv7() });
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: job.jobId });
  const host = createPrincipal("host", p.host.id, p.engagementId, ["content_read"], undefined, "独立审核会话");
  await f.dispatch("artifact.session.bind", host, { engagement_id: p.engagementId, session_id: "独立审核会话", root: `${f.engagementSessionRoot(p.engagementId)}/独立审核会话`, mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
  await f.dispatch("work.renew", host, { engagement_id: p.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation });
  const page = await f.dispatch("eb.processing.read", host, { engagementId: p.engagementId, execution, sourceRef: p.artifact.content_ref });
  expect(Buffer.from(page.data, "base64").toString()).toBe(p.bytes);
  await f.dispatch("eb.job.commit", host, { engagementId: p.engagementId, requestId: uuidv7(), execution, result: { summary: "审核完成" } });
  expect((await f.store.getWorkRun(execution.fence.runId)).status).toBe("completed");
 });
});
