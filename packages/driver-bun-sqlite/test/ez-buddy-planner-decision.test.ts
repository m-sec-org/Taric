import { expect, test } from "bun:test";
import { uuidv7, digest } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";
import { prepareQueuedDecision, prepareDecision } from "./helpers/planner-decision.js";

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


for (const kind of ["dispatch", "hold"]) test(`完整结算归档的${kind === "dispatch" ? "派发" : "等待"}决定原子完成原任务并冷重放`, async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, kind);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind, jobId: request.execution.jobId, effect: { kind: kind === "dispatch" ? "assignments" : "none" } });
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

test("派发任务继承范围命名凭据引用", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "dispatch", { credential: true });
    await f.dispatch("eb.planner.commit", p.host, request);
    const solver = await f.driver.get("SELECT input_body FROM eb_jobs WHERE kind='solver'");
    expect(JSON.parse(solver.input_body).taskManifest.credentialRefs).toEqual([p.credentialRef]);
  });
});

for (const dimension of ["tokens", "bytes", "costMicros"] as const) test(`规划${dimension}三层余额归零时模型暂停拒绝且事务无副作用`, async () => {
  await withEbAuthority(async f => {
    const dispatch = f.dispatch;
    const planKey = { tokens: "tokenLimit", bytes: "bytesLimit", costMicros: "costLimitMicros" }[dimension];
    const accountKey = { tokens: "tokens", bytes: "bytes", costMicros: "cost_micros" }[dimension];
    const limitKey = { tokens: "token_limit", bytes: "byte_limit", costMicros: "cost_limit_micros" }[dimension];
    f.dispatch = (op, principal, request) => dispatch(op, principal,
      op === "eb.provider.begin" ? { ...request, reserve: { ...request.reserve, [dimension]: 1 } } :
      op === "eb.processing.authorize" ? { ...request, budget: { ...request.budget, [dimension]: 1 } } :
      op === "eb.plan.commit" ? { ...request, revision: { ...request.revision, budgets: { ...request.revision.budgets, [planKey]: 1 } } } : request);
    const { p, request } = await prepareDecision(f, "pause_project");
    const facts = await f.driver.all("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? ORDER BY account_id", p.engagementId);
    const relevant = facts.filter(row => row.account_id === p.engagementId || row.account_id === `authorization:${request.execution.input.processingAuthorizationRef}` || row.account_id === `job:${request.execution.jobId}`);
    expect(relevant).toHaveLength(3);
    expect(relevant.every(row => row[limitKey] === 1 && row[`reserved_${accountKey}`] === 0 && row[`consumed_${accountKey}`] === 1 && row.overdrawn === 0)).toBe(true);
    expect((await p.query()).status).toBe("running");
    const tables = ["eb_planner_decisions", "eb_job_results", "eb_runtime_effects", "eb_authority_requests"];
    const before = await Promise.all(tables.map(table => f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)));
    const providers = await f.driver.all("SELECT * FROM eb_provider_requests WHERE engagement_id=? ORDER BY provider_attempt_id", p.engagementId);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const product = await p.query();
    const schedule = await f.driver.get("SELECT * FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId);
    const job = await f.driver.get("SELECT * FROM eb_jobs WHERE job_id=?", request.execution.jobId);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toBeDefined();
    expect(await p.query()).toEqual(product);
    expect(await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).toEqual(control);
    expect(await f.driver.get("SELECT * FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId)).toEqual(schedule);
    expect(await f.driver.get("SELECT * FROM eb_jobs WHERE job_id=?", request.execution.jobId)).toEqual(job);
    for (const [index, table] of tables.entries()) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual(before[index]);
    expect(await f.driver.all("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? ORDER BY account_id", p.engagementId)).toEqual(facts);
    expect(await f.driver.all("SELECT * FROM eb_provider_requests WHERE engagement_id=? ORDER BY provider_attempt_id", p.engagementId)).toEqual(providers);
    expect(await p.call("eb.engagement.pause", { version: "eb.engagement.pause/1", requestId: uuidv7(), expectedRevision: product.revision, expectedControlRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, ownerHost: control.ownerHost, reason: "操作员在真实余额耗尽后保护性暂停" })).toMatchObject({ status: "paused" });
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
    const { p, request } = await prepareDecision(f, 名称 === "控制CAS" ? "pause_project" : "dispatch");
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
