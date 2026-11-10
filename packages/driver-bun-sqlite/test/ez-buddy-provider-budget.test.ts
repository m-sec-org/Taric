import { test, expect } from "bun:test";
import { createPrincipal, describeOperationAccess, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";

async function liveSolver(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await prepareWorkbench(f);
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["provider_request", "provider_settle", "provider_read"]);
  const projection = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projection.revision, expectedSlotRevision: 0 });
  f.setClock(new Date(Date.parse(p.plan.plan.budgets.deadlineAt) - 1000).toISOString());
  const activated = await f.dispatch("eb.authority.activate", p.host, { ...f.activation(), engagementId: p.engagementId });
  const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
  const ready = await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: { supervisorIncarnation: "主机一:启动一:监管一", inventoryDigest: `sha256:${"d".repeat(64)}`, observedAt: await f.driver.now(), unresolvedIds: [], signature: "0".repeat(64) } }).catch(async () => {
    const { signedReceipt } = await import("../../core/test/helpers/ez-buddy.mjs");
    return f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { observedAt: await f.driver.now() }) });
  });
  const assignment = await f.dispatch("eb.assignment.create", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: ready.revision, taskManifest: { title: "额度测试", objective: "固定计划用量", acceptanceCriteria: ["记账"], coverageManifestRef: projection.manifestRef, coverageCellRefs: projection.bindings.map((cell) => cell.cellId), sourceRefs: [p.artifact.content_ref] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget: { tokens: 1000 } });
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  return { ...p, assignment, execution };
}

function providerBegin(p: Awaited<ReturnType<typeof liveSolver>>, providerAttemptId = uuidv7()) {
  return { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId, jobId: p.assignment.jobId, runId: p.execution.fence.runId, attemptId: p.execution.fence.attemptId, generation: p.execution.fence.generation, managerEpoch: p.execution.fence.managerEpoch, requestDigest: `sha256:${"e".repeat(64)}`, modelDigest: `sha256:${"b".repeat(64)}`, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.plan.plan.budgets.deadlineAt, reserve: { tokens: 100, bytes: 100, costMicros: 100 } };
}

test("Provider 请求四个操作必须出现在公开 registry", () => {
  const access = describeOperationAccess();
  for (const operation of ["eb.provider.begin", "eb.provider.settle", "eb.provider.unknown", "eb.provider.query"]) {
    expect(access.some((entry) => entry.operation === operation)).toBe(true);
  }
});

test("Provider 请求状态必须由 Authority 持久查询", async () => {
  await withEbAuthority(async (f) => {
    const result = await f.dispatch("eb.provider.query", f.host, { engagementId: f.engagementId, providerAttemptId: uuidv7() });
    expect(result).toMatchObject({ found: false });
  });
});

test("Provider begin 重放返回 created false，超额 settle 仍记账并封锁账户", async () => {
  await withEbAuthority(async (f) => {
    const p = await liveSolver(f);
    const begin = providerBegin(p);
    expect(await f.dispatch("eb.provider.begin", p.host, begin)).toMatchObject({ created: true, status: "begun", revision: 0 });
    expect(await f.dispatch("eb.provider.begin", p.host, { ...begin, requestId: uuidv7() })).toMatchObject({ created: false, status: "begun" });
    const settlement = { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: begin.providerAttemptId, expectedRevision: 0, usage: { tokens: 120, bytes: 110, costMicros: 130 }, outcome: "completed" };
    expect(await f.dispatch("eb.provider.settle", p.host, settlement)).toMatchObject({ created: true, overdrawn: true, status: "completed" });
    expect(await f.dispatch("eb.provider.settle", p.host, { ...settlement, requestId: uuidv7() })).toMatchObject({ created: false, status: "completed" });
    expect(await f.driver.get("SELECT consumed_tokens,consumed_bytes,consumed_cost_micros,overdrawn FROM eb_provider_budget_accounts WHERE engagement_id=?", p.engagementId)).toMatchObject({ consumed_tokens: 120, consumed_bytes: 110, consumed_cost_micros: 130, overdrawn: 1 });
  });
});
