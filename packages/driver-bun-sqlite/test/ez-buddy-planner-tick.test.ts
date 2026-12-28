import { expect, test } from "bun:test";
import { operationContract } from "@taric/schemas";
import { uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench } from "./helpers/planner.js";

test("Planner tick 注册为唯一严格的 host 调度操作", () => {
  expect(operationContract("eb.planner.tick")).toMatchObject({
    operation: "eb.planner.tick",
    roles: ["host"],
    request: "ebPlannerTickRequest",
    response: "ebPlannerTickResult",
    idempotent: true,
    mutates_authority: true,
    engagement_scoped: true,
  });
});

test("真实 tick 原子建立唯一 Planner 任务且丢 ACK 和冷重开保持原回执", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const first = await f.dispatch("eb.planner.tick", p.host, request);
    expect(first.outcome).toBe("queued");
    expect(await f.dispatch("eb.planner.tick", p.host, request)).toEqual(first);
    const second = await f.secondConnection();
    const existing = await second.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7() });
    expect(existing).toMatchObject({ outcome: "existing", jobId: first.jobId, snapshotId: first.snapshotId, jobState: "queued", nextTickAt: first.nextTickAt, leaseUntil: first.leaseUntil });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=?", p.engagementId)).toEqual({ count: 1 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.planner.tick", p.host, request)).toEqual(first);
  });
});

async function tickFixture(f) {
  const p = await preparePlannerWorkbench(f);
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
  return { p, auth, control, request, tick: (patch = {}) => f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7(), ...patch }) };
}

test("严格 tick 拒绝额外选择器和旧代际且相同请求换内容冲突", async () => {
  await withEbAuthority(async f => {
    const { p, request, tick } = await tickFixture(f);
    for (const patch of [{ input: {} }, { budget: {} }, { leaseMs: 1 }, { interval: 1 }, { model: "任意模型" }, { snapshotId: uuidv7() }, { version: "eb.planner.tick/0" }]) await expect(tick(patch)).rejects.toBeDefined();
    for (const patch of [{ managerEpoch: request.managerEpoch + 1 }, { recoveryIncarnation: "旧代际" }, { executionGeneration: request.executionGeneration + 1 }]) await expect(tick(patch)).rejects.toMatchObject({ code: "stale_version" });
    await f.dispatch("eb.planner.tick", p.host, request);
    await expect(f.dispatch("eb.planner.tick", p.host, { ...request, policyDigest: `sha256:${"f".repeat(64)}` })).rejects.toMatchObject({ code: "idempotency_conflict" });
  });
});

test("两连接同时不同请求只建立一条正式任务与绑定链", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await tickFixture(f), second = await f.secondConnection();
    const results = await Promise.all([f.dispatch("eb.planner.tick", p.host, request), second.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7() })]);
    expect(results.map(r => r.outcome).sort()).toEqual(["existing", "queued"]);
    expect(results[0].jobId).toBe(results[1].jobId);
    for (const table of ["eb_jobs", "eb_processing_bindings", "eb_provider_job_bindings", "eb_planner_semantics", "eb_planner_snapshots"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 1 });
  });
});

test("回执写入故障回滚候选快照任务账户租约和幂等记录", async () => {
  await withEbAuthority(async f => {
    const { request, p } = await tickFixture(f);
    await f.driver.exec("CREATE TRIGGER 测试回执故障 BEFORE INSERT ON eb_authority_requests WHEN NEW.operation='eb.planner.tick' BEGIN SELECT RAISE(ABORT,'测试事务回滚'); END");
    await expect(f.dispatch("eb.planner.tick", p.host, request)).rejects.toBeDefined();
    for (const table of ["eb_jobs", "eb_provider_budget_accounts", "eb_planner_semantics", "eb_planner_snapshots", "eb_planner_schedule"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 0 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_authority_requests WHERE operation IN ('eb.planner.tick','eb.planner.snapshot','eb.job.enqueue')")).toEqual({ count: 0 });
    await f.driver.exec("DROP TRIGGER 测试回执故障");
    expect((await f.dispatch("eb.planner.tick", p.host, request)).outcome).toBe("queued");
  });
});

test("到期 hold 可重评且未到期不滑动时间和同请求原样重放", async () => {
  await withEbAuthority(async f => {
    const { p, request, tick } = await tickFixture(f);
    await f.driver.run("UPDATE eb_test_plans SET body=json_set(body,'$.autoDispatch',0) WHERE plan_revision=?", p.plan.plan.planRevision);
    const held = await f.dispatch("eb.planner.tick", p.host, request);
    expect(held).toMatchObject({ outcome: "hold", reason: "auto_dispatch_disabled" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_semantics")).toEqual({ count: 0 });
    await f.driver.run("UPDATE eb_test_plans SET body=json_set(body,'$.autoDispatch',json('true')) WHERE plan_revision=?", p.plan.plan.planRevision);
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "not_due", nextTickAt: held.nextTickAt, leaseUntil: held.leaseUntil });
    f.setClock(held.nextTickAt);
    expect((await tick()).outcome).toBe("queued");
    expect(await f.dispatch("eb.planner.tick", p.host, request)).toEqual(held);
  });
});

test("pending 跨多个周期和容量满仍优先 existing 且不续租", async () => {
  await withEbAuthority(async f => {
    const { tick } = await tickFixture(f);
    const first = await tick();
    f.setClock(new Date(Date.parse(first.evaluatedAt) + 90000).toISOString());
    expect(await tick()).toMatchObject({ outcome: "existing", jobId: first.jobId, nextTickAt: first.nextTickAt, leaseUntil: first.leaseUntil });
  });
});

test("预算三维取真实余额最小值且入队不保留未来模型额度", async () => {
  await withEbAuthority(async f => {
    const { p, auth, tick } = await tickFixture(f);
    const input = { purpose: "初始化既有账户" };
    await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: (await import("../../core/dist/index.js")).digest(input), processingAuthorizationRef: auth.processingAuthorizationRef, budget: p.budget });
    await f.driver.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=9500,reserved_bytes=95000,reserved_cost_micros=499500 WHERE account_id=?", p.engagementId);
    await f.driver.run("UPDATE eb_provider_budget_accounts SET consumed_tokens=800,consumed_bytes=100,reserved_bytes=100 WHERE account_id=?", `authorization:${auth.processingAuthorizationRef}`);
    const queued = await tick();
    expect(queued.outcome).toBe("queued");
    const job = await f.driver.get("SELECT budget_body,input_body FROM eb_jobs WHERE job_id=?", queued.jobId);
    expect(JSON.parse(job.budget_body)).toEqual({ tokens: 200, bytes: 5000, costMicros: 500, currency: "USD" });
    expect(JSON.parse(job.input_body)).toMatchObject({ version: "eb.planner.job-input/1", deadlineAt: p.plan.plan.budgets.deadlineAt, snapshotId: queued.snapshotId });
    expect(await f.driver.get("SELECT reserved_tokens,reserved_bytes,reserved_cost_micros FROM eb_provider_budget_accounts WHERE account_id=?", `job:${queued.jobId}`)).toEqual({ reserved_tokens: 0, reserved_bytes: 0, reserved_cost_micros: 0 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests")).toEqual({ count: 0 });
  });
});

test("零余额与超支持久 hold 而损坏账户明确失败", async () => {
  await withEbAuthority(async f => {
    const { p, auth, tick } = await tickFixture(f);
    const input = { purpose: "预算反例" }, { digest } = await import("../../core/dist/index.js");
    await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input), processingAuthorizationRef: auth.processingAuthorizationRef, budget: p.budget });
    await f.driver.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=token_limit WHERE account_id=?", p.engagementId);
    const zero = await tick();
    expect(zero).toMatchObject({ outcome: "hold", reason: "budget_unavailable" });
    f.setClock(zero.nextTickAt);
    await f.driver.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=0,overdrawn=1 WHERE account_id=?", p.engagementId);
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "budget_unavailable" });
    await f.driver.run("UPDATE eb_provider_budget_accounts SET currency='损坏币种' WHERE account_id=?", p.engagementId);
    await expect(tick()).rejects.toMatchObject({ code: "conflict" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_semantics")).toEqual({ count: 0 });
  });
});

test("同 owner 租约精确到期后才重评且 completed 语义永久引用原任务", async () => {
  await withEbAuthority(async f => {
    const { p, tick } = await tickFixture(f);
    const first = await tick();
    await f.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=?", first.jobId);
    await f.driver.run("UPDATE eb_planner_schedule SET next_tick_at=? WHERE engagement_id=?", first.evaluatedAt, p.engagementId);
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "lease_busy", leaseUntil: first.leaseUntil });
    f.setClock(first.leaseUntil);
    expect(await tick()).toMatchObject({ outcome: "existing", jobId: first.jobId, snapshotId: first.snapshotId, jobState: "completed" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs")).toEqual({ count: 1 });
  });
});

test("恢复多页快照可见严格调度域且无 Worker pending 允许 ready", async () => {
  await withEbAuthority(async f => {
    const { p, tick } = await tickFixture(f);
    const queued = await tick();
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const activated = await f.dispatch("eb.authority.activate", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: control.revision, supervisorIncarnation: "新的监督器", recoveryIncarnation: uuidv7(), approvedBuildDigest: f.configuration.approvedBuildDigests[0] });
    let page = await f.dispatch("eb.manager.recovery.query", p.host, { engagementId: p.engagementId, limit: 1 });
    const items = [...page.items];
    while (page.hasMore) { page = await f.dispatch("eb.manager.recovery.query", p.host, { engagementId: p.engagementId, limit: 1, cursor: page.cursor }); items.push(...page.items); }
    expect(items.find(item => item.domain === "planner_schedule")?.record).toEqual({ engagementId: p.engagementId, ownerHost: p.host.id, managerEpoch: queued.managerEpoch, recoveryIncarnation: queued.recoveryIncarnation, executionGeneration: queued.executionGeneration, leaseUntil: queued.leaseUntil, nextTickAt: queued.nextTickAt, pendingJobId: queued.jobId, lastTickId: queued.tickId });
    const { signedReceipt } = await import("../../core/test/helpers/ez-buddy.mjs");
    const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { supervisorIncarnation: "新的监督器" }) });
    const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    expect(await tick({ managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration })).toMatchObject({ outcome: "existing", jobId: queued.jobId });
    await expect(tick()).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("健康 Solver 的真实 authorized Action 和 begun Provider 保留占用但不全局阻断", async () => {
  await withEbAuthority(async f => {
    const { createPrincipal, digest } = await import("../../core/dist/index.js");
    const { createPlannerAssignment } = await import("./helpers/planner.js");
    const p = await preparePlannerWorkbench(f, 2, 2);
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["work", "provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const assignment = await createPlannerAssignment(f, p), execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
    const input = { engagementId: p.engagementId, scopeRevision: p.scope.scope.scopeRevision, assetId: p.projected.bindings[0].assetId, actionKind: "读取", target: "http://127.0.0.1/", port: 80, credentialRef: null, sourceRefs: [], fence: execution.fence, processingAuthorizationRef: p.solver.processingAuthorizationRef, method: "GET", requestDigest: digest({ purpose: "真实活动工具" }) };
    const expiresAt = new Date(Date.parse(await f.driver.now()) + 20000).toISOString(), requestId = uuidv7();
    const begin = { engagementId: p.engagementId, permit: { effectId: `${execution.fence.runId}:${requestId}`, requestId, requestDigest: input.requestDigest, runId: execution.fence.runId, fence: execution.fence, scopeRevision: input.scopeRevision, scopeInput: input, admission: { policyDigest: p.scope.scope.digest, scopeRevision: input.scopeRevision, permitId: uuidv7(), requestDigest: input.requestDigest, fence: execution.fence, expiresAt }, reservation: { tokens: 1, bytes: 100, costMicros: 0, deadlineAt: expiresAt } } };
    await f.dispatch("eb.action.begin", p.host, begin);
    const provider = { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: uuidv7(), jobId: assignment.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest({ purpose: "真实活动模型" }), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 100, bytes: 100, costMicros: 100 } };
    await f.dispatch("eb.provider.begin", p.host, provider);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const queued = await f.dispatch("eb.planner.tick", p.host, request);
    expect(queued.outcome).toBe("queued");
    await createPlannerAssignment(f, p, 1);
    expect(await f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7() })).toMatchObject({ outcome: "existing", jobId: queued.jobId });
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: provider.providerAttemptId, expectedRevision: 0, reason: "模拟发送结果未知" });
    expect(await f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7() })).toMatchObject({ outcome: "hold", reason: "unresolved_execution" });
    expect((await f.driver.get("SELECT reserved_tokens FROM eb_provider_budget_accounts WHERE account_id=?", p.engagementId)).reserved_tokens).toBe(101);
  });
});

for (const reason of ["paused", "not_ready", "scope_window", "authorization_expired", "capacity_full"] as const) test(`生命周期 ${reason} 持久 hold 且不创建 Planner 任务`, async () => {
  await withEbAuthority(async f => {
    const { p, tick } = await tickFixture(f);
    if (reason === "paused") {
      const record = await f.store.get(p.engagementId);
      await f.store.compareAndSet(record.id, record.version, { eb_workbench: { ...record.eb_workbench, status: "paused" } }, "L2");
    } else if (reason === "not_ready") await f.driver.run("UPDATE eb_engagement_control SET launch_gate='closed' WHERE engagement_id=?", p.engagementId);
    else if (reason === "scope_window") f.setClock(p.scope.scope.validUntil);
    else if (reason === "authorization_expired") f.setClock(p.authorizationInput.expiresAt);
    else await (await import("./helpers/planner.js")).createPlannerAssignment(f, p);
    expect(await tick()).toMatchObject({ outcome: "hold", reason });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='planner'")).toEqual({ count: 0 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_semantics")).toEqual({ count: 0 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests")).toEqual({ count: 0 });
  });
});

for (const risk of ["expired_run", "lost_run", "unresolved_stop"] as const) test(`真实 ${risk} 阻断新 tick 并保留 pending`, async () => {
  await withEbAuthority(async f => {
    const { p, tick } = await tickFixture(f);
    const queued = await tick(), execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: queued.jobId });
    if (risk === "expired_run") f.setClock((await f.driver.get("SELECT lease_expires_at FROM work_runs WHERE run_id=?", execution.fence.runId)).lease_expires_at);
    else if (risk === "lost_run") await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
    else {
      const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      await f.dispatch("eb.effect.request", p.host, { engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, effectId: uuidv7(), runId: execution.fence.runId, fence: execution.fence, kind: "stop", mode: "ensure", physicalIdentity: { state: "unbound" } });
    }
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "unresolved_execution" });
    expect((await f.driver.get("SELECT pending_job_id FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId)).pending_job_id).toBe(queued.jobId);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='planner'")).toEqual({ count: 1 });
  });
});

test("冷重开仅凭 Job 固定ID和摘要读取原首屏且严格拒绝混用字段", async () => {
  await withEbAuthority(async f => {
    const { p, tick } = await tickFixture(f), queued = await tick();
    await f.closeAndReopen();
    const request = { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 2 };
    const first = await f.dispatch("eb.planner.snapshot", p.host, request);
    expect(first.header).toMatchObject({ snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest });
    expect(first.offset).toBe(0);
    expect(first.items).toHaveLength(2);
    for (const patch of [{ cursor: first.nextCursor }, { limit: 0 }, { snapshotDigest: `sha256:${"f".repeat(64)}` }]) await expect(f.dispatch("eb.planner.snapshot", p.host, { ...request, ...patch })).rejects.toBeDefined();
    const { createPrincipal } = await import("../../core/dist/index.js");
    await expect(f.dispatch("eb.planner.snapshot", createPrincipal("host", "其他主机", p.engagementId), request)).rejects.toMatchObject({ code: "authorization_error" });
    f.setClock(p.authorizationInput.expiresAt);
    expect(await f.dispatch("eb.planner.snapshot", p.host, request)).toEqual(first);
  });
});

test("已清理 lost 的匹配完整旧 Fence 在恢复 ready 后登记明确失败等待", async () => {
  await withEbAuthority(async f => {
    const { claimEbStop, ackEbEffect, physicalProof, signEbPhysical, currentEbManager, completeEbRecovery, signedReceipt } = await import("../../core/test/helpers/ez-buddy.mjs");
    const { p, tick, request } = await tickFixture(f), first = await tick();
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: first.jobId });
    await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "unresolved_execution" });
    const scoped = { ...f, engagementId: p.engagementId, host: p.host }, stop = await claimEbStop(scoped, { execution });
    await ackEbEffect(scoped, stop.target, stop.claim);
    await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(scoped), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(scoped), outcome: "cancelled" }));
    const before = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const activated = await f.dispatch("eb.authority.activate", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: before.revision, supervisorIncarnation: "已清理监管器", recoveryIncarnation: uuidv7(), approvedBuildDigest: f.configuration.approvedBuildDigests[0] });
    await completeEbRecovery(f, p.engagementId, p.host);
    const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { supervisorIncarnation: "已清理监管器" }) });
    const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    expect(await f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7(), managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration })).toMatchObject({ outcome: "hold", reason: "not_due" });
    expect(await f.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", first.jobId)).toEqual({ status: "failed", active_run_ref: null });
    const preflight = await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: current.revision, executionGeneration: current.executionGeneration });
    expect((preflight.blockers as string[]).includes(`job_incomplete:${first.jobId}`)).toBe(false);
    expect(await f.driver.get("SELECT root_job_id,successor_job_id,retry_ordinal FROM eb_planner_retries WHERE root_job_id=?", first.jobId)).toEqual({ root_job_id: first.jobId, successor_job_id: null, retry_ordinal: 1 });
  });
});

test("完整清理且零Provider的明确失败只产生一个到期后继", async () => {
  await withEbAuthority(async f => {
    const helpers = await import("../../core/test/helpers/ez-buddy.mjs");
    const { claimEbStop, ackEbEffect, physicalProof, signEbPhysical, currentEbManager, completeEbRecovery, signedReceipt } = helpers;
    const { preparePlannerWorkbench } = await import("./helpers/planner.js");
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const tickWithControl = async () => {
      const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      return f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7(), managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration });
    };
    const failCleanly = async (jobId: string) => {
      const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId });
      await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
      const scoped = { ...f, engagementId: p.engagementId, host: p.host };
      const stop = await claimEbStop(scoped, { execution });
      await ackEbEffect(scoped, stop.target, stop.claim);
      await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(scoped), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(scoped), outcome: "cancelled" }));
      const before = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      const activated = await f.dispatch("eb.authority.activate", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: before.revision, supervisorIncarnation: `已清理监管器:${jobId}`, recoveryIncarnation: uuidv7(), approvedBuildDigest: f.configuration.approvedBuildDigests[0] });
      await completeEbRecovery(f, p.engagementId, p.host);
      const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
      await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { supervisorIncarnation: `已清理监管器:${jobId}` }) });
      return execution;
    };

    const first = await tickWithControl();
    if (first.outcome !== "queued") throw new Error("首个规划任务必须排队");
    await failCleanly(first.jobId);
    expect(await f.driver.get("SELECT status FROM eb_jobs WHERE job_id=?", first.jobId)).toEqual({ status: "failed" });
    const failure = await tickWithControl();
    expect(failure).toMatchObject({ outcome: "hold", reason: "not_due" });
    expect(await f.driver.get("SELECT status,active_run_ref,next_attempt_at FROM eb_jobs WHERE job_id=?", first.jobId)).toMatchObject({ status: "failed", active_run_ref: null });
    expect((await f.driver.get("SELECT pending_job_id FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId)).pending_job_id).toBeNull();
    expect(await f.driver.get("SELECT root_job_id,successor_job_id,retry_ordinal FROM eb_planner_retries WHERE root_job_id=?", first.jobId)).toEqual({ root_job_id: first.jobId, successor_job_id: null, retry_ordinal: 1 });
    f.setClock(new Date(Date.parse(failure.nextTickAt) - 1).toISOString());
    expect(await tickWithControl()).toMatchObject({ outcome: "hold", reason: "not_due" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='planner'")).toEqual({ count: 1 });

    await f.closeAndReopen();
    f.setClock(failure.nextTickAt);
    const successor = await tickWithControl();
    expect(successor).toMatchObject({ outcome: "queued" });
    expect(successor.jobId).not.toBe(first.jobId);
    expect(await f.driver.get("SELECT successor_job_id,retry_ordinal FROM eb_planner_retries WHERE root_job_id=?", first.jobId)).toEqual({ successor_job_id: successor.jobId, retry_ordinal: 1 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='planner'")).toEqual({ count: 2 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });

    await failCleanly(successor.jobId);
    expect(await tickWithControl()).toMatchObject({ outcome: "hold", reason: "retry_exhausted" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='planner'")).toEqual({ count: 2 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests WHERE engagement_id=?", p.engagementId)).toEqual({ count: 0 });
  });
});

test("到期新授权语义不能消费旧责任的后继名额", async () => {
  await withEbAuthority(async f => {
    const helpers = await import("../../core/test/helpers/ez-buddy.mjs");
    const { claimEbStop, ackEbEffect, physicalProof, signEbPhysical, currentEbManager, completeEbRecovery, signedReceipt } = helpers;
    const { preparePlannerWorkbench } = await import("./helpers/planner.js");
    const p = await preparePlannerWorkbench(f);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const tickWithControl = async (authorizationRef: string, policyDigest: string) => {
      const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      return f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7(), managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration, processingAuthorizationRef: authorizationRef, policyDigest });
    };
    const first = await tickWithControl(String(auth.processingAuthorizationRef), p.authorizationInput.policyDigest);
    if (first.outcome !== "queued") throw new Error("旧责任必须先排队");
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: first.jobId });
    await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
    const scoped = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(scoped, { execution });
    await ackEbEffect(scoped, stop.target, stop.claim);
    await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(scoped), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(scoped), outcome: "cancelled" }));
    const before = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const activated = await f.dispatch("eb.authority.activate", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: before.revision, supervisorIncarnation: "旧责任清理", recoveryIncarnation: uuidv7(), approvedBuildDigest: f.configuration.approvedBuildDigests[0] });
    await completeEbRecovery(f, p.engagementId, p.host);
    const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { supervisorIncarnation: "旧责任清理" }) });
    const failure = await tickWithControl(String(auth.processingAuthorizationRef), p.authorizationInput.policyDigest);
    expect(failure).toMatchObject({ outcome: "hold", reason: "not_due" });

    const changedPolicy = { ...p.authorizationInput, requestId: uuidv7(), budget: { ...p.authorizationInput.budget, tokens: p.authorizationInput.budget.tokens + 1 } };
    const changedAuth = await p.call("eb.processing.authorize", changedPolicy);
    f.setClock(failure.nextTickAt);
    const changed = await tickWithControl(String(changedAuth.processingAuthorizationRef), changedPolicy.policyDigest);
    expect(changed.outcome).toBe("queued");
    expect(changed.jobId).not.toBe(first.jobId);
    expect(await f.driver.get("SELECT successor_job_id FROM eb_planner_retries WHERE root_job_id=?", first.jobId)).toEqual({ successor_job_id: null });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE kind='planner'")).toEqual({ count: 2 });
  });
});

test("已完成物理清理的 lost 仍有真实 begun Provider 时不得豁免", async () => {
  await withEbAuthority(async f => {
    const { createPrincipal, digest } = await import("../../core/dist/index.js");
    const { claimEbStop, ackEbEffect, physicalProof, signEbPhysical, currentEbManager } = await import("../../core/test/helpers/ez-buddy.mjs");
    const { p, tick } = await tickFixture(f), first = await tick();
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["work", "provider_request", "provider_settle", "provider_read"]);
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: first.jobId });
    const providerAttemptId = uuidv7();
    await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId, jobId: first.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest({ purpose: "物理清理后仍未决的外部模型" }), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 100, bytes: 100, costMicros: 100 } });
    await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
    const scoped = { ...f, engagementId: p.engagementId, host: p.host }, stop = await claimEbStop(scoped, { execution });
    await ackEbEffect(scoped, stop.target, stop.claim);
    await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(scoped), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(scoped), outcome: "cancelled" }));
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "unresolved_execution" });
    expect((await f.driver.get("SELECT reserved_tokens FROM eb_provider_budget_accounts WHERE account_id=?", p.engagementId)).reserved_tokens).toBe(100);
    await f.driver.run("UPDATE eb_provider_requests SET status='completed' WHERE provider_attempt_id=?", providerAttemptId);
    expect(await tick()).toMatchObject({ outcome: "hold", reason: "unresolved_execution" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_planner_retries")).toEqual({ count: 0 });
  });
});

for (const corruption of ["binding", "binding_and_accounts", "root", "authorization", "job"]) test(`tick 已建链后缺少 ${corruption} 明确拒绝损坏`, async () => {
  await withEbAuthority(async f => {
    const { p, auth, tick } = await tickFixture(f), first = await tick();
    if (corruption.startsWith("binding")) await f.driver.run("DELETE FROM eb_provider_job_bindings WHERE job_id=?", first.jobId);
    if (corruption === "binding_and_accounts") await f.driver.run("DELETE FROM eb_provider_budget_accounts WHERE engagement_id=?", p.engagementId);
    else if (["root", "authorization", "job"].includes(corruption)) await f.driver.run("DELETE FROM eb_provider_budget_accounts WHERE account_id=?", corruption === "root" ? p.engagementId : corruption === "authorization" ? `authorization:${auth.processingAuthorizationRef}` : `job:${first.jobId}`);
    await expect(tick()).rejects.toMatchObject({ code: "conflict" });
  });
});

test("流中断隔离的 unknown Provider 在运行终态且停止证明满足后不再钉住 tick 并释放 pending Planner 任务", async () => {
  await withEbAuthority(async f => {
    const { claimEbStop, ackEbEffect, physicalProof, signEbPhysical, currentEbManager } = await import("../../core/test/helpers/ez-buddy.mjs");
    const { createPrincipal, digest } = await import("../../core/dist/index.js");
    const p = await preparePlannerWorkbench(f);
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["work", "provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const tickNow = async () => {
      const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      return f.dispatch("eb.planner.tick", p.host, { ...request, requestId: uuidv7(), managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, executionGeneration: current.executionGeneration });
    };
    const first = await tickNow();
    if (first.outcome !== "queued") throw new Error("首个规划任务必须排队");
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: first.jobId });
    await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: uuidv7(), jobId: first.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest({ purpose: "流中断模型请求" }), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 100, bytes: 100, costMicros: 100 } });
    const attemptId = (await f.driver.get("SELECT provider_attempt_id FROM eb_provider_requests WHERE job_id=?", first.jobId)).provider_attempt_id;
    // Worker 通道 EOF：宿主把在途请求隔离为 unknown。运行仍 live、无停止证明时 tick 必须继续 hold（fail-closed）。
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: attemptId, expectedRevision: 0, reason: "Worker 通道在请求完成前 EOF" });
    expect(await tickNow()).toMatchObject({ outcome: "hold", reason: "unresolved_execution" });
    expect((await f.driver.get("SELECT pending_job_id FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId)).pending_job_id).toBe(first.jobId);
    // 运行终态且同 (run, attempt) 的 stop=applied 物理停止证明已满足：隔离请求已收敛，tick 不得再 hold unresolved_execution，
    // 并按既有 1 次重试释放 pending 任务；unknown 请求本身保持隔离不被改写。
    await f.driver.run("UPDATE work_runs SET status='lost' WHERE run_id=?", execution.fence.runId);
    const scoped = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(scoped, { execution });
    await ackEbEffect(scoped, stop.target, stop.claim);
    await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(scoped), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(scoped), outcome: "cancelled" }));
    expect(await tickNow()).toMatchObject({ outcome: "hold", reason: "not_due" });
    expect(await f.driver.get("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", first.jobId)).toEqual({ status: "failed", active_run_ref: null });
    expect((await f.driver.get("SELECT pending_job_id FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId)).pending_job_id).toBeNull();
    expect(await f.driver.get("SELECT root_job_id,retry_ordinal FROM eb_planner_retries WHERE root_job_id=?", first.jobId)).toEqual({ root_job_id: first.jobId, retry_ordinal: 1 });
    expect(await f.driver.get("SELECT status FROM eb_provider_requests WHERE job_id=?", first.jobId)).toEqual({ status: "unknown" });
  });
});

for (const closed of [false, true]) test(`恢复隔离：已隔离 unknown Provider 在${closed ? "运行终态且停止证明满足后不再是阻断" : "live 运行上仍然是阻断"}`, async () => {
  await withEbAuthority(async f => {
    const { claimEbStop, ackEbEffect, physicalProof, signEbPhysical, currentEbManager } = await import("../../core/test/helpers/ez-buddy.mjs");
    const { createPrincipal, digest } = await import("../../core/dist/index.js");
    const p = await preparePlannerWorkbench(f);
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["work", "provider_request", "provider_settle", "provider_read"]);
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const request = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const first = await f.dispatch("eb.planner.tick", p.host, request);
    if (first.outcome !== "queued") throw new Error("首个规划任务必须排队");
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: first.jobId });
    await f.dispatch("eb.provider.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: uuidv7(), jobId: first.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest({ purpose: "流中断模型请求" }), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 100, bytes: 100, costMicros: 100 } });
    const attemptId = (await f.driver.get("SELECT provider_attempt_id FROM eb_provider_requests WHERE job_id=?", first.jobId)).provider_attempt_id;
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: attemptId, expectedRevision: 0, reason: "Worker 通道在请求完成前 EOF" });
    if (closed) {
      // rerun3 形态：运行 cancelled 且同 (run, attempt) 已有 stop=applied 物理停止证明。
      await f.driver.run("UPDATE work_runs SET status='cancelled' WHERE run_id=?", execution.fence.runId);
      const scoped = { ...f, engagementId: p.engagementId, host: p.host };
      const stop = await claimEbStop(scoped, { execution });
      await ackEbEffect(scoped, stop.target, stop.claim);
      await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(scoped), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(scoped), outcome: "cancelled" }));
    }
    const current = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const snapshot = await f.dispatch("eb.manager.recovery.query", p.host, { engagementId: p.engagementId, limit: 100 });
    const commit = f.dispatch("eb.manager.recovery.commit", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: current.revision, managerEpoch: current.managerEpoch, recoveryIncarnation: current.recoveryIncarnation, snapshotId: snapshot.snapshotId, disposition: "quarantine" });
    if (closed) await expect(commit).rejects.toMatchObject({ code: "conflict", message: "没有真实未决记录或签名物理缺口可供隔离" });
    else expect((await commit).unresolvedIds).toContain(`provider:${attemptId}`);
    expect(await f.driver.get("SELECT status FROM eb_provider_requests WHERE job_id=?", first.jobId)).toEqual({ status: "unknown" });
  });
});
