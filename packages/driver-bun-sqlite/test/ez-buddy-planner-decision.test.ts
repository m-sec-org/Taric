import { expect, test } from "bun:test";
import { uuidv7, digest, providerRequestDigest, createPrincipal } from "../../core/dist/index.js";
import { withEbAuthority, uploadEbArtifact } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, collectPlannerPages } from "./helpers/planner.js";
import { canonicalJson } from "../../core/dist/ez-buddy/digest.js";
import { join } from "node:path";

test("原正式规划任务可严格查询尚未提交的决定", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
    expect(queued.outcome).toBe("queued");
    expect(await f.dispatch("eb.planner.query", p.host, { version: "eb.planner.query/1", engagementId: p.engagementId, jobId: queued.jobId })).toEqual({ version: "eb.planner.query/1", engagementId: p.engagementId, jobId: queued.jobId, state: "pending" });
  });
});

async function prepareQueuedDecision(f) {
  const system = "你是只读规划器，只返回一次受限 JSON 决定。";
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(system) });
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
  return { p, queued, system };
}

async function prepareDecision(f, kind = "dispatch") {
  const { p, queued, system } = await prepareQueuedDecision(f);
  const first = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 2 });
  const frozen = await collectPlannerPages(f, p, first);
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: queued.jobId });
  const sessionId = `规划模型-${execution.fence.attemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: sessionId, root: join(f.contentRoot, sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
  const messages = [{ role: "system", content: system, timestamp: 0 }, { role: "user", content: [{ type: "text", text: canonicalJson({ version: "eb.planner.model-input/1", snapshot: { header: first.header, items: frozen.items } }) }], timestamp: 1 }];
  const append = (sequence, previousHash, message) => f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence, previousHash, event: { type: "message_end", message } });
  const user = await append(1, null, messages[1]);
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 0, sourceWatermark: 1, messages });
  const content = { kind, targets: kind === "dispatch" ? [{ assetId: p.assets.assets[0].assetId, testItemIds: [p.items.testItems[0].testItemId] }] : [], reason: "当前冻结事实允许此决定" };
  const assistant = { role: "assistant", content: [{ type: "text", text: JSON.stringify(content) }], api: "openai-completions", provider: "合成提供方", model: "合成模型", usage: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 };
  const providerAttemptId = uuidv7(), approval = p.plan.plan.providerApproval;
  const begin = await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: `provider:${providerAttemptId}`, providerAttemptId, jobId: execution.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: providerRequestDigest(approval.modelDigest, messages, approval.maxOutputTokens), modelDigest: approval.modelDigest, approvalRef: approval.approvalRef, rateVersion: approval.rateVersion, currency: approval.currency, deadlineAt: execution.input.deadlineAt, reserve: { tokens: 100, bytes: 1000, costMicros: 100 } });
  const usage = { tokens: 1, inputTokens: 1, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, bytes: 1, costMicros: 1, tokenSource: "provider", byteSource: "transport", costSource: "approved_rate", rateVersion: approval.rateVersion, currency: approval.currency };
  const usageSession = `规划用量-${providerAttemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: usageSession, root: join(f.contentRoot, usageSession), mode: "host-session" });
  const artifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, usageSession, JSON.stringify({ version: "eb.provider.usage/2", engagementId: p.engagementId, providerAttemptId, requestDigest: begin.requestDigest, modelDigest: approval.modelDigest, fence: execution.fence, outcome: "completed", terminalDigest: digest(assistant), usage }), p.host);
  await f.dispatch("eb.provider.settle", p.host, { engagementId: p.engagementId, requestId: `provider:settle:${providerAttemptId}`, providerAttemptId, expectedRevision: 0, usage: { ...usage, evidenceRef: artifact.content_ref }, outcome: "completed", terminalDigest: digest(assistant) });
  await append(2, user.hash, assistant);
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 1, sourceWatermark: 2, messages: [...messages, assistant] });
  const requestId = `planner:commit:${execution.jobId}`;
  const request = { version: "eb.planner.commit/1", engagementId: p.engagementId, requestId, execution, decision: { version: 1, requestId, engagementId: p.engagementId, expectedRevision: execution.input.controlRevision, snapshotDigest: execution.input.snapshotDigest, scopeRevision: execution.input.scopeRevision, planRevision: execution.input.planRevision, ...content, policyDigest: execution.input.policyDigest }, modelEvidence: { providerAttemptId, sessionId, inputContextRevision: 1, outputContextRevision: 2, assistantSequence: 2 } };
  return { p, request, assistant, begin, messages, artifact, usage };
}

for (const kind of ["dispatch", "hold"]) test(`完整结算归档的${kind === "dispatch" ? "派发" : "等待"}决定原子完成原任务并冷重放`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, kind);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind, jobId: request.execution.jobId, effect: { kind: kind === "dispatch" ? "assignment" : "none" } });
    expect((await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: request.execution.jobId })).status).toBe("completed");
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: kind === "dispatch" ? 1 : 0 });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.commit", p.host, request)).toEqual(receipt);
    expect(await f.dispatch("eb.planner.query", p.host, { version: "eb.planner.query/1", engagementId: p.engagementId, jobId: request.execution.jobId })).toMatchObject({ state: "committed", receipt });
    await expect(f.dispatch("eb.planner.commit", p.host, { ...request, decision: { ...request.decision, reason: "更换模型内容" } })).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
});

for (const [名称, 修改] of [["关门", "UPDATE eb_engagement_control SET launch_gate='closed'"], ["计划失效", "UPDATE eb_test_plans SET body=json_set(body,'$.autoDispatch',json('false'))"]]) test(`通用领取在${名称}时拒绝正式规划任务且无执行残留`, async () => {
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f);
    await f.driver.exec(修改);
    await expect(f.dispatch("work.claim", p.host, { engagement_id: p.engagementId, work_item_id: queued.workItemId, host_id: p.host.id, agent_id: "合成规划代理", ttl_ms: 60000 })).rejects.toBeDefined();
    for (const 表 of ["work_runs", "attempts", "eb_runtime_effects"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${表}`)).toEqual({ count: 0 });
  });
});

test("通用首次领取合法规划任务且历史执行不能从claim或reclaim再领取", async () => {
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f);
    const claim = { engagement_id: p.engagementId, work_item_id: queued.workItemId, host_id: p.host.id, agent_id: "合成规划代理", ttl_ms: 60000 };
    const run = await f.dispatch("work.claim", p.host, claim);
    expect(run.status).toBe("claimed");
    for (const 表 of ["work_runs", "attempts", "eb_runtime_effects"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${表}`)).toEqual({ count: 1 });
    await f.dispatch("work.transition", p.host, { engagement_id: p.engagementId, work_run_id: run.run_id, generation: run.generation, status: "failed" });
    f.setClock(run.lease_expires_at);
    const before = await f.driver.get("SELECT active_run_ref FROM eb_jobs WHERE job_id=?", queued.jobId);
    await expect(f.dispatch("work.claim", p.host, claim)).rejects.toBeDefined();
    await expect(f.dispatch("work.reclaim", p.host, { engagement_id: p.engagementId, work_run_id: run.run_id, agent_id: "合成规划代理", ttl_ms: 60000 })).rejects.toBeDefined();
    for (const 表 of ["work_runs", "attempts", "eb_runtime_effects"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${表}`)).toEqual({ count: 1 });
    expect(await f.driver.get("SELECT active_run_ref FROM eb_jobs WHERE job_id=?", queued.jobId)).toEqual(before);
  });
});

test("两条SQLite连接争用同一规划决定仅建立一个效果", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f);
    const second = await f.secondConnection();
    const results = await Promise.all([f.dispatch("eb.planner.commit", p.host, request), second.dispatch("eb.planner.commit", p.host, request)]);
    expect(results[0]).toEqual(results[1]);
    for (const table of ["eb_planner_decisions", "eb_assignments", "eb_job_results"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 1 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='solver'")).toEqual({ count: 1 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM work_runs")).toEqual({ count: 1 });
    const solver = await f.driver.get("SELECT input_body,budget_body FROM eb_jobs WHERE kind='solver'");
    const input = JSON.parse(solver.input_body);
    expect(input.taskManifest.sourceRefs).toEqual([]);
    expect(input.taskManifest.credentialRefs).toEqual([]);
    expect(input.taskManifest.objective).not.toContain(request.decision.reason);
    expect(input.deadlineAt <= request.execution.input.deadlineAt).toBe(true);
  });
});

for (const [表, 条件] of [["eb_planner_decisions", "1"], ["eb_assignments", "1"], ["eb_job_results", "1"], ["eb_authority_requests", "NEW.operation='eb.planner.commit'"]]) test(`原子提交在${表}写入故障时全部回滚`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f);
    await f.driver.exec(`CREATE TRIGGER 测试决定故障 BEFORE INSERT ON ${表} WHEN ${条件} BEGIN SELECT RAISE(ABORT,'测试决定事务回滚'); END`);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    for (const table of ["eb_planner_decisions", "eb_assignments", "eb_job_results"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 0 });
    expect((await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: request.execution.jobId })).status).toBe("running");
    await f.driver.exec("DROP TRIGGER 测试决定故障");
    expect((await f.dispatch("eb.planner.commit", p.host, request)).kind).toBe("dispatch");
  });
});

test("最小模型证据的会话Context请求及水位篡改全部拒绝且无效果", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f);
    for (const change of [{ providerAttemptId: uuidv7() }, { sessionId: "其他会话" }, { inputContextRevision: 2 }, { outputContextRevision: 1 }, { assistantSequence: 1 }, { extra: true }]) {
      await expect(f.dispatch("eb.planner.commit", p.host, { ...request, modelEvidence: { ...request.modelEvidence, ...change } })).rejects.toBeDefined();
    }
    await expect(f.dispatch("eb.job.commit", p.host, { engagementId: p.engagementId, requestId: uuidv7(), execution: request.execution, result: {} })).rejects.toMatchObject({ code: "authorization_error" });
    const provider = await f.driver.get("SELECT body FROM eb_provider_requests WHERE provider_attempt_id=?", request.modelEvidence.providerAttemptId);
    const body = JSON.parse(provider.body);
    const { requestId: _, providerAttemptId: __, ...begin } = body.request;
    await expect(f.dispatch("eb.provider.begin", p.host, { ...begin, requestId: uuidv7(), providerAttemptId: uuidv7() })).rejects.toBeDefined();
    await f.driver.run("UPDATE eb_provider_requests SET body=? WHERE provider_attempt_id=?", JSON.stringify({ ...body, terminalDigest: digest("篡改终态") }), request.modelEvidence.providerAttemptId);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    await f.driver.run("UPDATE eb_provider_requests SET body=? WHERE provider_attempt_id=?", provider.body, request.modelEvidence.providerAttemptId);
    const segment = await f.driver.get("SELECT body FROM eb_history_segments WHERE session_id=? AND sequence=2", request.modelEvidence.sessionId);
    await f.driver.run("UPDATE eb_history_segments SET previous_hash=? WHERE session_id=? AND sequence=2", digest("错误前序"), request.modelEvidence.sessionId);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });
});

test("真实历史Fence观察可冷查且成功决定优先于观察", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "hold");
    const observation = { reason: "interrupted", stage: "commit" };
    const progressRequest = { version: "eb.planner.progress/1", engagementId: p.engagementId, requestId: `planner:progress:${request.execution.fence.attemptId}:interrupted:commit`, jobId: request.execution.jobId, fence: request.execution.fence, observation };
    const progress = await f.dispatch("eb.planner.progress", p.host, progressRequest);
    expect(await f.dispatch("eb.planner.progress", p.host, progressRequest)).toEqual(progress);
    const query = { version: "eb.planner.query/1", engagementId: p.engagementId, jobId: request.execution.jobId };
    expect(await f.dispatch("eb.planner.query", p.host, query)).toMatchObject({ state: "host_blocked", progress });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.query", p.host, query)).toMatchObject({ state: "host_blocked", progress });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(await f.dispatch("eb.planner.query", p.host, query)).toMatchObject({ state: "committed", receipt });
    await expect(f.dispatch("eb.planner.progress", p.host, { ...progressRequest, requestId: `planner:progress:${request.execution.fence.attemptId}:interrupted:history`, observation: { reason: "interrupted", stage: "history" } })).rejects.toBeDefined();
  });
});

for (const [名称, 修改] of [
  ["控制CAS", "UPDATE eb_engagement_control SET revision=revision+1"],
  ["自动派发关闭", "UPDATE eb_test_plans SET body=json_set(body,'$.autoDispatch',json('false'))"],
  ["覆盖状态", "UPDATE records SET body=json_set(body,'$.status','in_progress') WHERE kind='coverage'"],
  ["资产版本", "UPDATE records SET version=version+1 WHERE kind='resource'"],
  ["超支账户", "UPDATE eb_provider_budget_accounts SET overdrawn=1"],
]) test(`模型完成后${名称}变化拒绝旧决定`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f);
    await f.driver.exec(修改);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });
});

test("其他未知Provider占用时续租拒绝且精确租约截止不能恢复提交", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "hold");
    await f.driver.run("UPDATE eb_provider_requests SET status='unknown',outcome='未知消费'");
    await expect(f.dispatch("work.renew", p.host, { engagement_id: p.engagementId, work_run_id: request.execution.fence.runId, generation: request.execution.fence.generation, ttl_ms: 60000 })).rejects.toBeDefined();
  });
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "hold");
    const run = await f.driver.get("SELECT lease_expires_at FROM work_runs WHERE run_id=?", request.execution.fence.runId);
    f.setClock(run.lease_expires_at);
    await expect(f.dispatch("work.renew", p.host, { engagement_id: p.engagementId, work_run_id: request.execution.fence.runId, generation: request.execution.fence.generation, ttl_ms: 60000 })).rejects.toBeDefined();
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: request.execution.jobId })).rejects.toBeDefined();
  });
});
