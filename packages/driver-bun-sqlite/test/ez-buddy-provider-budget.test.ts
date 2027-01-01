import { test, expect } from "bun:test";
import { createPrincipal, describeOperationAccess, uuidv7, digest } from "../../core/dist/index.js";
import { withEbAuthority, completeEbRecovery, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { join } from "node:path";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";

async function liveSolver(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await prepareWorkbench(f);
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["provider_request", "provider_settle", "provider_read"]);
  const projection = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: p.plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projection.revision, expectedSlotRevision: 0 });
  f.setClock(new Date(Date.parse(p.plan.plan.budgets.deadlineAt) - 1000).toISOString());
  const activated = await f.dispatch("eb.authority.activate", p.host, { ...f.activation(), engagementId: p.engagementId });
  const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
  await completeEbRecovery(f, p.engagementId, p.host);
  const ready = await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: { supervisorIncarnation: "主机一:启动一:监管一", inventoryDigest: `sha256:${"d".repeat(64)}`, observedAt: await f.driver.now(), unresolvedIds: [], signature: "0".repeat(64) } }).catch(async () => {
    const { signedReceipt } = await import("../../core/test/helpers/ez-buddy.mjs");
    return f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { observedAt: await f.driver.now() }) });
  });
  const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
  const authorized = await f.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget, policyDigest: `sha256:${"a".repeat(64)}`, approvalRef: "测试批准模型" });
  const assignment = await f.dispatch("eb.assignment.create", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: ready.revision, taskManifest: { title: "额度测试", objective: "固定计划用量", acceptanceCriteria: ["记账"], coverageManifestRef: projection.manifestRef, coverageCellRefs: projection.bindings.map((cell) => cell.cellId), credentialRefs: [], sourceRefs: [p.artifact.content_ref] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget, processingAuthorizationRef: authorized.processingAuthorizationRef });
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  return { ...p, assignment, execution };
}

async function settlementFor(f, p, begin, overrides = {}) {
  const terminalDigest = digest({ role: "assistant", content: [{ type: "text", text: "合成终态" }], stopReason: "stop", timestamp: 1 });
  const usage = { tokens: 120, inputTokens: 110, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, bytes: 110, costMicros: 130, tokenSource: "provider", byteSource: "transport", costSource: "approved_rate", rateVersion: "测试费率一", currency: "USD", ...overrides };
  const session = `用量:${begin.providerAttemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: session, root: f.engagementSessionRoot(p.engagementId, session), mode: "host-session" });
  const evidence = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, session, JSON.stringify({ version: "eb.provider.usage/2", engagementId: p.engagementId, providerAttemptId: begin.providerAttemptId, requestDigest: begin.requestDigest, modelDigest: begin.modelDigest, fence: p.execution.fence, outcome: "completed", terminalDigest, usage }), p.host);
  return { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: begin.providerAttemptId, expectedRevision: 0, usage: { ...usage, evidenceRef: evidence.content_ref }, outcome: "completed", terminalDigest };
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

test("Provider begin 记录动态预算的 TokenMeter 摘要", async () => {
  await withEbAuthority(async (f) => {
    const p = await liveSolver(f);
    const begin = { ...providerBegin(p), tokenMeterDigest: `sha256:${"b".repeat(64)}` };
    const saved = await f.dispatch("eb.provider.begin", p.host, begin);
    expect(saved.tokenMeterDigest).toBe(begin.tokenMeterDigest);
  });
});

test("没有真实用量证据不能仅凭调用方数字结算", async () => {
  await withEbAuthority(async (f) => {
    const p = await liveSolver(f);
    const begin = providerBegin(p);
    await f.dispatch("eb.provider.begin", p.host, begin);
    await expect(f.dispatch("eb.provider.settle", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: begin.providerAttemptId, expectedRevision: 0, usage: { tokens: 1, bytes: 1, costMicros: 0 }, outcome: "completed" })).rejects.toMatchObject({ code: "validation_error" });
    expect((await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId, providerAttemptId: begin.providerAttemptId })).status).toBe("begun");
  });
});

test("同一 Job 累计预留不能绕过分配上限", async () => {
  await withEbAuthority(async (f) => {
    const p = await liveSolver(f);
    await f.dispatch("eb.provider.begin", p.host, { ...providerBegin(p), reserve: { tokens: 600, bytes: 100, costMicros: 100 } });
    await expect(f.dispatch("eb.provider.begin", p.host, { ...providerBegin(p), reserve: { tokens: 600, bytes: 100, costMicros: 100 } })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("计划资产修订后旧Job不能继续获得Provider准入", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolver(f);
    const asset = await f.store.get(p.assets.assets[0].assetId);
    await f.store.compareAndSet(asset.id, asset.version, { revision: 2 }, "L2");
    await expect(f.dispatch("eb.provider.begin", p.host, providerBegin(p))).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("Provider 固定集合分页不会重复第一页或漏掉后页", async () => {
  await withEbAuthority(async (f) => {
    const p = await liveSolver(f);
    const ids = [uuidv7(), uuidv7(), uuidv7()];
    for (const id of ids) await f.dispatch("eb.provider.begin", p.host, providerBegin(p, id));
    const first = await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId, limit: 2 });
    expect(first.hasMore).toBe(true);
    expect(typeof first.cursor).toBe("string");
    const last = await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId, limit: 2, cursor: first.cursor });
    expect(last.hasMore).toBe(false);
    expect([...first.items, ...last.items].map((item) => item.providerAttemptId)).toEqual(ids);
  });
});

test("Provider begin 重放返回 created false，超额 settle 仍记账并封锁账户", async () => {
  await withEbAuthority(async (f) => {
    const p = await liveSolver(f);
    const begin = providerBegin(p);
    expect(await f.dispatch("eb.provider.begin", p.host, begin)).toMatchObject({ created: true, status: "begun", revision: 0 });
    expect(await f.dispatch("eb.provider.begin", p.host, { ...begin, requestId: uuidv7() })).toMatchObject({ created: false, status: "begun" });
    const settlement = await settlementFor(f, p, begin);
    expect(await f.dispatch("eb.provider.settle", p.host, settlement)).toMatchObject({ created: true, overdrawn: true, status: "completed" });
    expect(await f.dispatch("eb.provider.settle", p.host, { ...settlement, requestId: uuidv7() })).toMatchObject({ created: false, status: "completed" });
    expect(await f.driver.get("SELECT consumed_tokens,consumed_bytes,consumed_cost_micros,overdrawn FROM eb_provider_budget_accounts WHERE engagement_id=?", p.engagementId)).toMatchObject({ consumed_tokens: 120, consumed_bytes: 110, consumed_cost_micros: 130, overdrawn: 1 });
  });
});

test("跨连接竞争最后额度且审计失败回滚整条预留", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolver(f);
    const second = await f.secondConnection();
    const requests = [providerBegin(p), providerBegin(p)].map(request => ({ ...request, reserve: { tokens: 600, bytes: 100, costMicros: 100 } }));
    const results = await Promise.allSettled(requests.map((request, index) => (index ? second : f).dispatch("eb.provider.begin", p.host, request)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect((await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId })).accounts.every(account => account.reserved_tokens === 600)).toBe(true);
    const run = f.driver.run.bind(f.driver);
    f.driver.run = async (sql, ...args) => { if (sql.startsWith("INSERT INTO events") && args.includes("eb.provider.begin")) throw new Error("预留审计测试中断"); return run(sql, ...args); };
    const rejected = providerBegin(p);
    await expect(f.dispatch("eb.provider.begin", p.host, rejected)).rejects.toBeDefined();
    f.driver.run = run;
    expect(await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId, providerAttemptId: rejected.providerAttemptId })).toMatchObject({ found: false });
    expect((await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId })).accounts.every(account => account.reserved_tokens === 600)).toBe(true);
  });
});

test("冷重开保留unknown额度且过期旧epoch可以凭原证据结算一次", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolver(f), begin = providerBegin(p);
    await f.dispatch("eb.provider.begin", p.host, begin);
    const settlement = await settlementFor(f, p, begin);
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: begin.providerAttemptId, expectedRevision: 0, reason: "终态回执未知" });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.provider.begin", p.host, begin)).toMatchObject({ created: false, status: "unknown" });
    f.setClock(new Date(Date.parse(begin.deadlineAt) + 60000).toISOString());
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.dispatch("eb.authority.activate", p.host, { ...f.activation({ requestId: uuidv7(), expectedRevision: control.revision, recoveryIncarnation: "新恢复" }), engagementId: p.engagementId });
    const request = { ...settlement, expectedRevision: 1 };
    expect(await f.dispatch("eb.provider.settle", p.host, request)).toMatchObject({ created: true });
    expect(await f.dispatch("eb.provider.settle", p.host, request)).toMatchObject({ created: false });
    const result = await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId });
    expect(result.accounts.every(account => account.consumed_tokens === 120 && account.reserved_tokens === 0)).toBe(true);
  });
});

test("真实Artifact中的伪造价格被拒绝且settle审计失败不泄漏半条消费", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolver(f), begin = providerBegin(p);
    await f.dispatch("eb.provider.begin", p.host, begin);
    const forged = await settlementFor(f, p, begin, { costMicros: 1 });
    await expect(f.dispatch("eb.provider.settle", p.host, forged)).rejects.toMatchObject({ code: "validation_error" });
    const settlement = await settlementFor(f, p, begin);
    const run = f.driver.run.bind(f.driver);
    f.driver.run = async (sql, ...args) => { if (sql.startsWith("INSERT INTO events") && args.includes("eb.provider.settle")) throw new Error("结算审计测试中断"); return run(sql, ...args); };
    await expect(f.dispatch("eb.provider.settle", p.host, settlement)).rejects.toBeDefined();
    f.driver.run = run;
    const result = await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId });
    expect(result.items[0].status).toBe("begun");
    expect(result.accounts.every(account => account.consumed_tokens === 0 && account.reserved_tokens === 100)).toBe(true);
    expect(await f.dispatch("eb.provider.settle", p.host, settlement)).toMatchObject({ created: true });
  });
});

test("恢复查询返回冻结请求与完整执行授权关联且分页间状态变化不漏项", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolver(f);
    const job = await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: p.assignment.jobId });
    expect(job.fence).toEqual(p.execution.fence);
    expect(job.providerBinding).toMatchObject({ planRevision: p.plan.plan.planRevision, approval: p.plan.plan.providerApproval, rates: p.plan.plan.providerRates, deadlineAt: p.plan.plan.budgets.deadlineAt });
    const requests = [providerBegin(p), providerBegin(p)];
    for (const request of requests) await f.dispatch("eb.provider.begin", p.host, request);
    const first = await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId, limit: 1 });
    expect(first.items[0]).toMatchObject({ engagementId: p.engagementId, fence: p.execution.fence, planRevision: p.plan.plan.planRevision, approvalRef: "测试批准模型", requestDigest: requests[0].requestDigest, modelDigest: requests[0].modelDigest, rateVersion: requests[0].rateVersion, currency: "USD" });
    expect(typeof first.items[0].processingAuthorizationRef).toBe("string");
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: requests[1].providerAttemptId, expectedRevision: 0, reason: "恢复窗口中断" });
    await f.dispatch("eb.provider.begin", p.host, providerBegin(p));
    const second = await f.dispatch("eb.provider.query", p.host, { engagementId: p.engagementId, limit: 1, cursor: first.cursor });
    expect(second.hasMore).toBe(false);
    expect(second.items[0]).toMatchObject({ providerAttemptId: requests[1].providerAttemptId, status: "unknown" });
    expect(second.beginSeqUpper).toBe(first.beginSeqUpper);
  });
});
