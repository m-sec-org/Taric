import { expect, test } from "bun:test";
import { withEbAuthority, physicalProof, signEbPhysical, currentEbManager, claimEbStop } from "../../core/test/helpers/ez-buddy.mjs";
import { preparePlannerWorkbench, createPlannerAssignment } from "./helpers/planner.js";
import { createHmac } from "node:crypto";
import { createPrincipal, registerTransportPrincipal, uuidv7, digest } from "../../core/dist/index.js";
import { canonicalJson } from "../../core/dist/ez-buddy/digest.js";

async function setup(f) {
  const p = await preparePlannerWorkbench(f, 2, 2);
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  return { ...p, auth };
}
async function request(f, p, resume = false) {
  const product = await p.query();
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return { version: resume ? "eb.engagement.resume/1" : "eb.engagement.pause/1", engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: product.revision, expectedControlRevision: control.revision, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, ownerHost: control.ownerHost, reason: "操作员明确控制", ...(resume ? { processingAuthorizationRef: p.auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest } : {}) };
}
async function signed(f, p, business, patch = {}) {
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const receipt = { supervisorIncarnation: control.supervisorIncarnation, inventoryDigest: digest({ physical: [], spool: [] }), observedAt: await f.driver.now(), unresolvedIds: [], ...patch };
  return { ...business, reconciliationReceipt: { ...receipt, signature: createHmac("sha256", f.configuration.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-engagement-resume/1", operation: "eb.engagement.resume", request: business, receipt })).digest("hex") } };
}
async function pause(f, p) {
  const input = await request(f, p);
  return { input, receipt: await f.dispatch("eb.engagement.pause", p.actor, input) };
}

test("操作员暂停双修订原子持久且不改变执行代际或准入门", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), before = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const { input, receipt } = await pause(f, p);
    expect(receipt).toMatchObject({ status: "paused", revision: input.expectedRevision + 1, controlRevision: input.expectedControlRevision + 1 });
    const after = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    for (const key of ["managerEpoch", "executionGeneration", "launchGate", "recoveryIncarnation", "ownerHost"]) expect(after[key]).toEqual(before[key]);
    const events = await f.driver.get("SELECT COUNT(*) AS count FROM events");
    expect(await f.dispatch("eb.engagement.pause", p.actor, input)).toEqual(receipt);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM events")).toEqual(events);
    const noop = await request(f, p), noChange = await f.dispatch("eb.engagement.pause", p.actor, noop);
    expect(noChange.revision).toBe(receipt.revision);
    expect(noChange.controlRevision).toBe(receipt.controlRevision);
    await f.closeAndReopen();
    expect((await p.query()).status).toBe("paused");
    expect(await f.dispatch("eb.engagement.pause", p.actor, input)).toEqual(receipt);
  });
});

test("暂停严格拒绝角色身份正文和不安全修订", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), input = await request(f, p);
    for (const role of ["host", "model", "reviewer", "writer"]) await expect(f.dispatch("eb.engagement.pause", createPrincipal(role, p.host.id, p.engagementId), input)).rejects.toMatchObject({ code: "authorization_error" });
    for (const patch of [{ actor: {} }, { principal: {} }, { version: "eb.engagement.pause/0" }, { expectedRevision: -1 }, { expectedControlRevision: Number.MAX_SAFE_INTEGER + 1 }, { managerEpoch: 0.1 }, { reason: "" }, { reason: "中".repeat(4097) }]) await expect(f.dispatch("eb.engagement.pause", p.actor, { ...input, ...patch })).rejects.toMatchObject({ code: "validation_error" });
    for (const patch of [{ ownerHost: "另一主机" }, { managerEpoch: input.managerEpoch + 1 }, { recoveryIncarnation: "过期恢复" }, { expectedRevision: input.expectedRevision + 1 }, { expectedControlRevision: input.expectedControlRevision + 1 }]) await expect(f.dispatch("eb.engagement.pause", p.actor, { ...input, ...patch })).rejects.toMatchObject({ code: "stale_version" });
    expect((await p.query()).status).toBe("running");
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_authority_requests WHERE operation='eb.engagement.pause'")).toEqual({ count: 0 });
  });
});

for (const point of ["产品", "控制", "回执"]) test(`暂停在${point}写故障时双修订与审计全部回滚`, async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), input = await request(f, p), before = await p.query();
    const trigger = point === "产品" ? `BEFORE UPDATE ON records WHEN NEW.id='${p.engagementId}'` : point === "控制" ? "BEFORE UPDATE ON eb_engagement_control" : "BEFORE INSERT ON eb_authority_requests WHEN NEW.operation='eb.engagement.pause'";
    await f.driver.exec(`CREATE TRIGGER 暂停故障 ${trigger} BEGIN SELECT RAISE(ABORT,'暂停事务故障'); END`);
    await expect(f.dispatch("eb.engagement.pause", p.actor, input)).rejects.toBeDefined();
    expect(await p.query()).toEqual(before);
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(input.expectedControlRevision);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_authority_requests WHERE operation='eb.engagement.pause'")).toEqual({ count: 0 });
    await f.driver.exec("DROP TRIGGER 暂停故障");
    expect((await f.dispatch("eb.engagement.pause", p.actor, input)).status).toBe("paused");
  });
});

test("两独立连接争抢同双修订仅一条新暂停被接受", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), input = await request(f, p), second = await f.secondConnection();
    const results = await Promise.allSettled([f.dispatch("eb.engagement.pause", p.actor, input), second.dispatch("eb.engagement.pause", p.actor, { ...input, requestId: uuidv7() })]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r => r.status === "rejected").reason.code).toBe("stale_version");
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_authority_requests WHERE operation='eb.engagement.pause'")).toEqual({ count: 1 });
  });
});

test("保护性暂停不依赖执行授权余额与恢复门", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f);
    await createPlannerAssignment(f, p);
    await f.driver.run("UPDATE eb_processing_authorizations SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00.000Z')");
    await f.driver.run("UPDATE eb_provider_budget_accounts SET consumed_tokens=token_limit");
    await f.driver.run("UPDATE eb_engagement_control SET launch_gate='closed'");
    expect((await pause(f, p)).receipt.status).toBe("paused");
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).launchGate).toBe("closed");
  });
});

test("恢复验证真实盘点后双修订递增且历史回执先于后来状态", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), paused = await pause(f, p), business = await request(f, p, true);
    expect(await f.dispatch("eb.engagement.resume-query", p.actor, business)).toEqual({ receipt: null });
    const input = await signed(f, p, business), resumed = await f.dispatch("eb.engagement.resume", p.actor, input);
    expect(resumed).toMatchObject({ status: "running", revision: paused.receipt.revision + 1, controlRevision: paused.receipt.controlRevision + 1 });
    await pause(f, p);
    await f.driver.run("UPDATE eb_processing_authorizations SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00.000Z')");
    await f.closeAndReopen();
    expect(await f.dispatch("eb.engagement.resume-query", p.actor, business)).toEqual({ receipt: resumed });
    expect(await f.dispatch("eb.engagement.resume", p.actor, { ...input, reconciliationReceipt: { ...input.reconciliationReceipt, signature: "f".repeat(64) } })).toEqual(resumed);
    expect((await p.query()).status).toBe("paused");
    expect(await f.dispatch("eb.engagement.pause", p.actor, paused.input)).toEqual(paused.receipt);
    await expect(f.dispatch("eb.engagement.resume-query", p.actor, { ...business, reason: "替换原请求" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(f.dispatch("eb.engagement.resume-query", p.actor, input)).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.engagement.resume-query", createPrincipal("operator", "另一个操作员", p.engagementId), business)).rejects.toMatchObject({ code: "authorization_error" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_reconciliation_receipts WHERE signature=?", input.reconciliationReceipt.signature)).toEqual({ count: 1 });
  });
});

test("首次恢复拒绝伪造过期及未决盘点且完整回滚", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f); await pause(f, p);
    const business = await request(f, p, true), input = await signed(f, p, business);
    for (const forged of [{ ...input, reconciliationReceipt: { ...input.reconciliationReceipt, signature: "f".repeat(64) } }, await signed(f, p, business, { observedAt: "2000-01-01T00:00:00.000Z" }), await signed(f, p, business, { unresolvedIds: ["真实未决"] }), await signed(f, p, business, { supervisorIncarnation: "旧监督器" })]) await expect(f.dispatch("eb.engagement.resume", p.actor, forged)).rejects.toMatchObject({ code: "invalid_receipt" });
    expect((await p.query()).status).toBe("paused");
    expect(await f.dispatch("eb.engagement.resume-query", p.actor, business)).toEqual({ receipt: null });
    expect((await f.dispatch("eb.engagement.resume", p.actor, input)).status).toBe("running");
  });
});

test("手动恢复允许自动调度关闭但拒绝根与双授权任一维零余额", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f); await createPlannerAssignment(f, p);
    const input = { purpose: "初始化规划授权账户" };
    await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: digest(input), processingAuthorizationRef: p.auth.processingAuthorizationRef, budget: p.budget });
    await f.driver.run("UPDATE eb_test_plans SET body=json_set(body,'$.autoDispatch',json('false'))");
    await pause(f, p);
    for (const account of [p.engagementId, `authorization:${p.auth.processingAuthorizationRef}`, `authorization:${p.solver.processingAuthorizationRef}`]) {
      for (const [used, limit] of [["consumed_tokens", "token_limit"], ["reserved_bytes", "byte_limit"], ["reserved_cost_micros", "cost_limit_micros"]]) {
        await f.driver.run(`UPDATE eb_provider_budget_accounts SET ${used}=${limit} WHERE account_id=?`, account);
        const business = await request(f, p, true);
        await expect(f.dispatch("eb.engagement.resume", p.actor, await signed(f, p, business))).rejects.toMatchObject({ code: "conflict" });
        await f.driver.run(`UPDATE eb_provider_budget_accounts SET ${used}=0 WHERE account_id=?`, account);
      }
    }
    expect((await f.dispatch("eb.engagement.resume", p.actor, await signed(f, p, await request(f, p, true)))).status).toBe("running");
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM work_runs")).toEqual({ count: 0 });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests")).toEqual({ count: 0 });
  });
});

test("暂停保留历史任务与调度索引且阻断全部新原生领取", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), assignment = await createPlannerAssignment(f, p);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const tick = { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: p.auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const queued = await f.dispatch("eb.planner.tick", p.host, tick);
    const before = await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs"); await pause(f, p);
    for (const job of [assignment, queued]) {
      await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: job.jobId })).rejects.toMatchObject({ code: "conflict" });
      await expect(f.dispatch("work.claim", p.host, { engagement_id: p.engagementId, work_item_id: job.workItemId, host_id: p.host.id, agent_id: "当前真实执行者" })).rejects.toMatchObject({ code: "conflict" });
    }
    expect(await f.dispatch("eb.planner.tick", p.host, tick)).toEqual(queued);
    expect(await f.dispatch("eb.planner.tick", p.host, { ...tick, requestId: uuidv7() })).toMatchObject({ outcome: "hold", reason: "paused" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs")).toEqual(before);
    expect((await f.driver.get("SELECT pending_job_id FROM eb_planner_schedule")).pending_job_id).toBe(queued.jobId);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM work_runs")).toEqual({ count: 0 });
  });
});

test("持久暂停拒绝新任务领取且不产生执行残留", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    await p.call("eb.processing.authorize", p.authorizationInput);
    const assignment = await createPlannerAssignment(f, p);
    const record = await f.store.get(p.engagementId);
    await f.store.compareAndSet(record.id, record.version, { eb_workbench: { ...record.eb_workbench, status: "paused" } }, "L2");
    expect((await p.query()).status).toBe("paused");
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId })).rejects.toMatchObject({ code: "conflict" });
    for (const table of ["work_runs", "attempts", "eb_runtime_effects"]) expect(await f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)).toEqual({ count: 0 });
  });
});

test("持久暂停拒绝原生新动作授权且保留历史授权回放与结果", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), assignment = await createPlannerAssignment(f, p);
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
    const base = { engagement_id: p.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation, mode: "host_hitl", host_decision_ref: "人工明确批准" };
    const actions = [];
    for (let i = 0; i < 3; i++) {
      const action = await f.store.recordActionIntent({ action_id: uuidv7(), run_id: execution.fence.runId, generation: execution.fence.generation, mode: "host_hitl", target: "http://127.0.0.1/", method: "GET", host_id: p.host.id, status: "recommended" });
      actions.push({ ...base, action_id: action.action_id, status: "authorized" });
    }
    const prior = await f.dispatch("action.host-decision", p.host, actions[1]);
    await f.dispatch("action.host-decision", p.host, actions[2]);
    await pause(f, p);
    const snapshot = async () => ({ actions: await f.driver.all("SELECT * FROM action_intents ORDER BY action_id"), events: await f.driver.get("SELECT COUNT(*) AS count FROM events"), budgets: await f.driver.all("SELECT * FROM eb_provider_budget_accounts ORDER BY account_id") });
    const before = await snapshot();
    await expect(f.dispatch("action.host-decision", p.host, actions[0])).rejects.toMatchObject({ code: "conflict" });
    expect(await snapshot()).toEqual(before);
    expect(await f.dispatch("action.host-decision", p.host, actions[1])).toEqual(prior);
    expect(await snapshot()).toEqual(before);
    expect((await f.dispatch("action.host-result", p.host, { ...actions[1], status: "executed", result_ref: "暂停前已执行的真实结果" })).status).toBe("executed");
    expect((await f.dispatch("action.host-result", p.host, { ...actions[2], status: "unknown" })).status).toBe("unknown");
    expect((await f.dispatch("action.reconcile", p.host, { engagement_id: p.engagementId, work_run_id: execution.fence.runId, generation: execution.fence.generation, action_id: actions[2].action_id, status: "failed", result_ref: "真实历史动作收敛结果" })).status).toBe("failed");
    expect(await f.driver.all("SELECT * FROM eb_provider_budget_accounts ORDER BY account_id")).toEqual(before.budgets);
    expect((await p.query()).status).toBe("paused");
    await f.closeAndReopen();
    expect(await f.driver.get("SELECT status FROM action_intents WHERE action_id=?", actions[0].action_id)).toEqual({ status: "recommended" });
  });
});

test("完整签名停止证明单调补记未绑定启动身份并可冷查", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), local = { ...f, engagementId: p.engagementId, host: p.host };
    const assignment = await createPlannerAssignment(f, p), execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
    const launch = await f.driver.get("SELECT * FROM eb_runtime_effects WHERE kind='launch'");
    const launchTarget = { ...await currentEbManager(local), effectId: launch.effect_id, runId: execution.fence.runId, kind: "launch", fence: execution.fence };
    const launchClaim = await f.dispatch("eb.effect.claim", p.host, { ...launchTarget, requestId: uuidv7() });
    await pause(f, p);
    const stop = await claimEbStop(local, { execution });
    const identity = { state: "bound", hostId: p.host.id, bootId: "测试启动", supervisorIncarnation: "主机一:启动一:监管一", workerId: "本次真实工作器", containerId: "本次已停止容器", processStartIdentity: null };
    const observation = await physicalProof(local, identity, "never_started");
    await expect(f.dispatch("eb.effect.request", p.host, signEbPhysical("eb.effect.request", { ...launchTarget, requestId: uuidv7(), claimRef: launchClaim.claimRef, mode: "bind", physicalIdentity: identity, bindingProof: observation }))).rejects.toMatchObject({ code: "conflict" });
    await f.dispatch("eb.effect.request", p.host, signEbPhysical("eb.effect.request", { ...stop.target, requestId: uuidv7(), claimRef: stop.claim.claimRef, mode: "bind", physicalIdentity: identity, bindingProof: observation }));
    const request = signEbPhysical("eb.execution.reconcile", { ...await currentEbManager(local), requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(local, identity, "never_started"), outcome: "cancelled" });
    for (const invalid of [
      { ...request, observation: { ...request.observation, signature: "f".repeat(64) } },
      signEbPhysical("eb.execution.reconcile", { ...request, observation: { ...request.observation, observation: { ...request.observation.observation, channelsClosed: false } } }),
      signEbPhysical("eb.execution.reconcile", { ...request, fence: { ...request.fence, generation: request.fence.generation + 1 } }),
      signEbPhysical("eb.execution.reconcile", { ...request, observation: { ...request.observation, observation: { ...request.observation.observation, identity: { ...identity, containerId: "篡改容器" } } } }),
    ]) {
      await expect(f.dispatch("eb.execution.reconcile", p.host, invalid)).rejects.toBeDefined();
      expect(JSON.parse((await f.driver.get("SELECT identity_body FROM eb_runtime_effects WHERE effect_id=?", launch.effect_id)).identity_body)).toEqual({ state: "unbound" });
    }
    const result = await f.dispatch("eb.execution.reconcile", p.host, request);
    expect(result).toMatchObject({ executionTerminal: true, launchAllowed: false, runStatus: "cancelled" });
    const updated = await f.driver.get("SELECT * FROM eb_runtime_effects WHERE effect_id=?", launch.effect_id);
    expect(JSON.parse(updated.identity_body)).toEqual(identity);
    expect(updated.status).toBe("applying");
    expect(updated.identity_hash).toBe(digest(identity));
    await f.closeAndReopen();
    expect(await f.dispatch("eb.execution.reconcile", p.host, request)).toEqual(result);
    const stored = await f.driver.get("SELECT identity_hash FROM eb_runtime_effects WHERE effect_id=?", stop.target.effectId);
    expect(stored.identity_hash).toBe(updated.identity_hash);
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId })).rejects.toBeDefined();
  });
});

test("暂停配置修正及覆盖重建始终保留暂停状态", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f); await pause(f, p);
    await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: (await p.query()).revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision });
    expect((await p.query()).status).toBe("paused");
    await p.call("eb.asset.put", { requestId: uuidv7(), expectedRevision: (await p.query()).revision, assets: [{ kind: "url", canonicalTarget: "http://127.0.0.2/", tags: [] }] });
    expect(await p.query()).toMatchObject({ status: "paused", currentScopeRevision: null, currentPlanRevision: null });
  });
});

test("项目归档之后仍可恢复精确的历史控制回执", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), paused = await pause(f, p), business = await request(f, p, true);
    const input = await signed(f, p, business), receipt = await f.dispatch("eb.engagement.resume", p.actor, input);
    const record = await f.store.get(p.engagementId);
    await f.store.compareAndSet(record.id, record.version, { status: "archived", recall_excluded: true, eb_workbench: { ...record.eb_workbench, status: "archived" } }, "L2");
    expect(await f.dispatch("eb.engagement.resume-query", p.actor, business)).toEqual({ receipt });
    expect(await f.dispatch("eb.engagement.resume", p.actor, input)).toEqual(receipt);
    expect(await f.dispatch("eb.engagement.pause", p.actor, paused.input)).toEqual(paused.receipt);
    expect((await p.query()).status).toBe("archived");
  });
});

test("暂停拒绝新启动和Provider发送且保留原请求与未知事实", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), assignment = await createPlannerAssignment(f, p);
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["work", "provider_request", "provider_settle", "provider_read"]);
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
    const local = { ...f, engagementId: p.engagementId, host: p.host }, current = await currentEbManager(local);
    const launch = await f.driver.get("SELECT * FROM eb_runtime_effects WHERE kind='launch'");
    const begun = { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: uuidv7(), jobId: assignment.jobId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: execution.fence.managerEpoch, requestDigest: digest({ purpose: "暂停前真实请求" }), modelDigest: p.policy.modelRef, approvalRef: "测试批准模型", rateVersion: "测试费率一", currency: "USD", deadlineAt: p.authorizationInput.expiresAt, reserve: { tokens: 100, bytes: 1000, costMicros: 100 } };
    expect((await f.dispatch("eb.provider.begin", p.host, begun)).created).toBe(true);
    await pause(f, p);
    await expect(f.dispatch("eb.effect.claim", p.host, { ...current, requestId: uuidv7(), effectId: launch.effect_id, runId: execution.fence.runId, kind: "launch", fence: execution.fence })).rejects.toMatchObject({ code: "conflict" });
    await expect(createPlannerAssignment(f, p, 1)).rejects.toMatchObject({ code: "conflict" });
    expect((await f.dispatch("eb.provider.begin", p.host, begun)).created).toBe(false);
    await expect(f.dispatch("eb.provider.begin", p.host, { ...begun, requestId: uuidv7(), providerAttemptId: uuidv7() })).rejects.toMatchObject({ code: "conflict" });
    await f.dispatch("eb.provider.unknown", p.host, { engagementId: p.engagementId, requestId: uuidv7(), providerAttemptId: begun.providerAttemptId, expectedRevision: 0, reason: "真实请求没有完整终态" });
    const stop = await claimEbStop(local, { execution });
    const reconciled = signEbPhysical("eb.execution.reconcile", { ...current, requestId: uuidv7(), fence: execution.fence, effectId: stop.target.effectId, claimRef: stop.claim.claimRef, observation: await physicalProof(local), outcome: "cancelled" });
    expect((await f.dispatch("eb.execution.reconcile", p.host, reconciled)).runStatus).toBe("cancelled");
    // 运行已 cancelled 且同 (run, attempt) 有 stop=applied 证明：已隔离的 unknown 请求不再是恢复阻断（与 planner-tick 的 unresolvedExecution
    // 同一口径），暂停后的项目可以恢复；请求本身与其预留的未知事实原样保留，不改写也不结算。
    await f.dispatch("eb.engagement.resume", p.actor, await signed(f, p, await request(f, p, true)));
    expect((await p.query()).status).toBe("running");
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_provider_requests")).toEqual({ count: 1 });
    expect((await f.driver.get("SELECT status FROM eb_provider_requests")).status).toBe("unknown");
    expect((await f.driver.get("SELECT reserved_tokens FROM eb_provider_budget_accounts WHERE account_id=?", p.engagementId)).reserved_tokens).toBe(100);
  });
});

const selectionOperation = "eb.planner.authorization.query";
const selectionTable = "eb_planner_authorization_selections";

async function authorizeSecondPlanner(p) {
  const { plannerSnapshotPolicy: _policy, ...base } = p.authorizationInput;
  const solver = await p.call("eb.processing.authorize", { ...base, requestId: uuidv7(), roles: ["solver"], policyDigest: digest({ purpose: "独立的第二份 Solver 授权" }) });
  const policy = { ...p.policy, solverProcessingAuthorizationRef: solver.processingAuthorizationRef };
  const input = { ...p.authorizationInput, requestId: uuidv7(), plannerSnapshotPolicy: policy, policyDigest: digest(policy) };
  const receipt = await p.call("eb.processing.authorize", input);
  return { input, receipt, value: { processingAuthorizationRef: receipt.processingAuthorizationRef, policyDigest: input.policyDigest } };
}

async function executionTables(f) {
  const tables = ["eb_jobs", "work_runs", "attempts", "eb_runtime_effects", "eb_processing_bindings", "eb_provider_job_bindings", "eb_provider_requests"];
  const counts = await Promise.all(tables.map(table => f.driver.get(`SELECT COUNT(*) AS count FROM ${table}`)));
  return Object.fromEntries(tables.map((table, index) => [table, counts[index].count]));
}

test("授权选择仅由新动态授权更新，精确重放与失败保持现值并经冷开保留", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f);
    const query = () => p.call(selectionOperation, {});
    const executionBefore = await executionTables(f);
    expect(await query()).toEqual({ selection: null });
    const aReceipt = await p.call("eb.processing.authorize", p.authorizationInput);
    const a = { processingAuthorizationRef: aReceipt.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    expect(await query()).toEqual({ selection: a });
    const aRow = await f.driver.get("SELECT * FROM eb_processing_authorizations WHERE authorization_ref=?", a.processingAuthorizationRef);
    const b = await authorizeSecondPlanner(p);
    expect(b.value.processingAuthorizationRef).not.toBe(a.processingAuthorizationRef);
    expect(b.value.policyDigest).not.toBe(a.policyDigest);
    expect(await query()).toEqual({ selection: b.value });
    expect(await f.driver.get("SELECT * FROM eb_processing_authorizations WHERE authorization_ref=?", a.processingAuthorizationRef)).toEqual(aRow);
    const { plannerSnapshotPolicy: _policy, ...base } = p.authorizationInput;
    await p.call("eb.processing.authorize", { ...base, requestId: uuidv7(), roles: ["solver"] });
    expect(await query()).toEqual({ selection: b.value });
    await p.call("eb.processing.authorize", { ...base, requestId: uuidv7() });
    expect(await query()).toEqual({ selection: b.value });
    await expect(p.call("eb.processing.authorize", { ...p.authorizationInput, requestId: uuidv7(), expiresAt: "2000-01-01T00:00:00.000Z" })).rejects.toMatchObject({ code: "validation_error" });
    await expect(p.call("eb.processing.authorize", { ...p.authorizationInput, policyDigest: b.value.policyDigest })).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await p.call("eb.processing.authorize", p.authorizationInput)).toEqual(aReceipt);
    expect(await query()).toEqual({ selection: b.value });
    const events = await f.driver.get("SELECT COUNT(*) AS count FROM events");
    expect(await query()).toEqual({ selection: b.value });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM events")).toEqual(events);
    await f.closeAndReopen();
    f.setClock("2100-01-01T00:00:00.000Z");
    expect(await query()).toEqual({ selection: b.value });
    expect(await executionTables(f)).toEqual(executionBefore);
  });
});

test("授权选择冷开旧 SQLite 布局不从授权或恢复回执推断", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f);
    const business = await request(f, p, true);
    const input = await signed(f, p, business);
    const receipt = await f.dispatch("eb.engagement.resume", p.actor, input);
    await f.driver.exec(`DROP TABLE IF EXISTS ${selectionTable}`);
    expect(await f.driver.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", selectionTable)).toBeNull();
    await f.closeAndReopen();
    expect(await f.driver.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", selectionTable)).toEqual({ name: selectionTable });
    const query = () => p.call(selectionOperation, {});
    expect(await query()).toEqual({ selection: null });
    expect(await p.call("eb.processing.authorize", p.authorizationInput)).toEqual(p.auth);
    expect(await f.dispatch("eb.engagement.resume", p.actor, input)).toEqual(receipt);
    expect(await query()).toEqual({ selection: null });
  });
});

test("授权选择查询严格验证同项目操作员与能力并拒绝额外请求字段", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f);
    const input = { engagementId: p.engagementId };
    const withExactGrant = (capabilities: string[]) => registerTransportPrincipal({ id: p.actor.id, role: "operator", engagement_id: p.engagementId, capabilities, transport_verified: true });
    const result = { selection: { processingAuthorizationRef: p.auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest } };
    expect(await f.dispatch(selectionOperation, withExactGrant(["operator"]), input)).toEqual(result);
    for (const principal of [withExactGrant([]), f.operator, createPrincipal("operator", p.actor.id, f.engagementId), createPrincipal("host", p.host.id, p.engagementId, ["operator"]), { ...p.actor }]) {
      await expect(f.dispatch(selectionOperation, principal, input)).rejects.toMatchObject({ code: "authorization_error" });
    }
    for (const patch of [{}, { engagementId: "格式错误" }, { ...input, requestId: uuidv7() }, { ...input, policyDigest: p.authorizationInput.policyDigest }]) {
      await expect(f.dispatch(selectionOperation, p.actor, patch)).rejects.toMatchObject({ code: "validation_error" });
    }
  });
});

test("授权选择随真实新恢复提交，历史重放与失败回滚不改选择", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), query = () => p.call(selectionOperation, {});
    const executionBefore = await executionTables(f);
    const a = { processingAuthorizationRef: p.auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest };
    const b = await authorizeSecondPlanner(p);
    expect(await query()).toEqual({ selection: b.value });
    const paused = await pause(f, p);
    expect(await query()).toEqual({ selection: b.value });
    const aBusiness = await request(f, p, true);
    const aInput = await signed(f, p, aBusiness);
    await expect(f.dispatch("eb.engagement.resume", p.actor, { ...aInput, reconciliationReceipt: { ...aInput.reconciliationReceipt, signature: "f".repeat(64) } })).rejects.toMatchObject({ code: "invalid_receipt" });
    expect(await query()).toEqual({ selection: b.value });
    const eventsBefore = await f.driver.get("SELECT COUNT(*) AS count FROM events");
    await f.driver.exec("CREATE TRIGGER 恢复回执故障 BEFORE INSERT ON eb_authority_requests WHEN NEW.operation='eb.engagement.resume' BEGIN SELECT RAISE(ABORT,'恢复回执测试故障'); END");
    await expect(f.dispatch("eb.engagement.resume", p.actor, aInput)).rejects.toBeDefined();
    expect(await query()).toEqual({ selection: b.value });
    expect(await p.query()).toMatchObject({ status: "paused", revision: paused.receipt.revision });
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(paused.receipt.controlRevision);
    expect(await f.dispatch("eb.engagement.resume-query", p.actor, aBusiness)).toEqual({ receipt: null });
    expect(await f.driver.get("SELECT signature FROM eb_reconciliation_receipts WHERE signature=?", aInput.reconciliationReceipt.signature)).toBeNull();
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM events")).toEqual(eventsBefore);
    await f.driver.exec("DROP TRIGGER 恢复回执故障");
    const aReceipt = await f.dispatch("eb.engagement.resume", p.actor, aInput);
    expect(aReceipt).toMatchObject({ status: "running", revision: paused.receipt.revision + 1, controlRevision: paused.receipt.controlRevision + 1 });
    expect(await query()).toEqual({ selection: a });
    const bBusiness = { ...await request(f, p, true), ...b.value };
    const bInput = await signed(f, p, bBusiness);
    expect(await f.dispatch("eb.engagement.resume", p.actor, bInput)).toMatchObject({ status: "running", revision: aReceipt.revision, controlRevision: aReceipt.controlRevision });
    expect(await query()).toEqual({ selection: b.value });
    await expect(f.dispatch("eb.engagement.resume", p.actor, await signed(f, p, { ...aBusiness, reason: "复用请求号" }))).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect(await f.dispatch("eb.engagement.resume", p.actor, aInput)).toEqual(aReceipt);
    expect(await query()).toEqual({ selection: b.value });
    expect(await executionTables(f)).toEqual(executionBefore);
  });
});

test("授权选择与新动态授权及其回执在同一事务回滚", async () => {
  await withEbAuthority(async f => {
    const p = await setup(f), before = await p.call(selectionOperation, {});
    const next = { ...p.authorizationInput, requestId: uuidv7() };
    const authorizationsBefore = await f.driver.get("SELECT COUNT(*) AS count FROM eb_processing_authorizations");
    const eventsBefore = await f.driver.get("SELECT COUNT(*) AS count FROM events");
    await f.driver.exec("CREATE TRIGGER 授权回执故障 BEFORE INSERT ON eb_authority_requests WHEN NEW.operation='eb.processing.authorize' BEGIN SELECT RAISE(ABORT,'授权回执测试故障'); END");
    await expect(p.call("eb.processing.authorize", next)).rejects.toBeDefined();
    expect(await p.call(selectionOperation, {})).toEqual(before);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_processing_authorizations")).toEqual(authorizationsBefore);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM events")).toEqual(eventsBefore);
    await f.driver.exec("DROP TRIGGER 授权回执故障");
    const receipt = await p.call("eb.processing.authorize", next);
    expect(await p.call(selectionOperation, {})).toEqual({ selection: { processingAuthorizationRef: receipt.processingAuthorizationRef, policyDigest: next.policyDigest } });
  });
});
