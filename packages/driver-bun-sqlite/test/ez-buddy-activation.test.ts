import { expect, test } from "bun:test";
import { createPrincipal, registerTransportPrincipal, uuidv7 } from "@taric/core";
import { withEbAuthority, signedReceipt, approvedBuildDigest, completeEbRecovery } from "../../core/test/helpers/ez-buddy.mjs";

import { ensureApprovedScope } from "../../core/test/scope-fixture.mjs";

type Fixture = Parameters<Parameters<typeof withEbAuthority>[0]>[0];

const activate = (f: Fixture, overrides = {}) => f.dispatch("eb.authority.activate", f.host, f.activation(overrides));
const readyInput = (f: Fixture, overrides = {}) => {
  const context = { engagementId: f.engagementId, managerEpoch: 1, expectedRevision: 1, ...overrides };
  return { ...context, requestId: "盘点一", reconciliationReceipt: signedReceipt(context) };
};

test("旧激活修订不能覆盖当前 Manager epoch", async () => {
  await withEbAuthority(async (f: Fixture) => {
    expect(await activate(f)).toEqual({ managerEpoch: 1, revision: 1, executionGeneration: 0 });
    await expect(activate(f, { requestId: "激活二", supervisorIncarnation: "监管二" })).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("同请求重试返回原结果而不同输入不能复用请求号", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const first = await activate(f);
    expect(await activate(f)).toEqual(first);
    await expect(activate(f, { recoveryIncarnation: "恢复二" })).rejects.toMatchObject({ code: "idempotency_conflict" });
    await f.closeAndReopen();
    expect(await activate(f)).toEqual(first);
    expect(await activate(f, { requestId: "重开激活", expectedRevision: 1 })).toEqual({ managerEpoch: 2, revision: 2, executionGeneration: 0 });
  });
});

test("两个真实连接争夺同修订只能一个激活成功", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const other = await f.secondConnection();
    const results = await Promise.allSettled([activate(f), other.dispatch("eb.authority.activate", f.host, f.activation({ requestId: "竞争激活" }))]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason.code).toBe("stale_version");
  });
});

test("真实分派拒绝伪造主机、模型、跨项目和无能力身份", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const principals = [{ ...f.host }, createPrincipal("model", "模型", f.engagementId), createPrincipal("host", "外部主机", "019a0000-0000-7000-8000-000000000001"), registerTransportPrincipal({ id: "无能力主机", role: "host", engagement_id: f.engagementId, capabilities: [], transport_verified: true })];
    for (const principal of principals) await expect(f.dispatch("eb.authority.activate", principal, f.activation())).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.authority.ready", f.operator, readyInput(f))).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("严格合同拒绝自报epoch、额外字段、非法标识和未知构建", async () => {
  await withEbAuthority(async (f: Fixture) => {
    for (const patch of [{ managerEpoch: 77 }, { unexpected: true }, { engagementId: "项目一" }, { expectedRevision: -1 }]) await expect(activate(f, patch)).rejects.toMatchObject({ code: "validation_error" });
    await expect(activate(f, { approvedBuildDigest: `sha256:${"a".repeat(64)}` })).rejects.toMatchObject({ code: "unapproved_build" });
  });
});

test("只有当前主机的正式签名空盘点可以开门并持久保存", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    expect((await f.driver.get("SELECT launch_gate FROM eb_engagement_control WHERE engagement_id=?", f.engagementId)).launch_gate).toBe("closed");
    await completeEbRecovery(f);
    const input = readyInput(f);
    expect(await f.dispatch("eb.authority.ready", f.host, input)).toEqual({ managerEpoch: 1, revision: 2, executionGeneration: 0 });
    await f.closeAndReopen();
    expect(await f.dispatch("eb.authority.ready", f.host, input)).toEqual({ managerEpoch: 1, revision: 2, executionGeneration: 0 });
    const row = await f.driver.get("SELECT launch_gate, reconciliation_receipt FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
    expect(row.launch_gate).toBe("open");
    expect(JSON.parse(row.reconciliation_receipt)).toEqual(input.reconciliationReceipt);
  });
});

test("盘点拒绝错签名、篡改清单、旧epoch、旧修订和不明资源", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    await completeEbRecovery(f);
    const input = readyInput(f);
    for (const receipt of [{ ...input.reconciliationReceipt, signature: "0".repeat(64) }, { ...input.reconciliationReceipt, inventoryDigest: approvedBuildDigest }]) await expect(f.dispatch("eb.authority.ready", f.host, { ...input, reconciliationReceipt: receipt })).rejects.toMatchObject({ code: "invalid_receipt" });
    for (const context of [{ managerEpoch: 0 }, { expectedRevision: 0 }]) await expect(f.dispatch("eb.authority.ready", f.host, readyInput(f, context))).rejects.toMatchObject({ code: "stale_version" });
    for (const receipt of [signedReceipt(input, { unresolvedIds: ["未知进程"] }), signedReceipt(input, { observedAt: "2020-01-01T00:00:00.000Z" }), signedReceipt(input, { supervisorIncarnation: "旧监管" })]) await expect(f.dispatch("eb.authority.ready", f.host, { ...input, reconciliationReceipt: receipt })).rejects.toMatchObject({ code: "invalid_receipt" });
    const other = createPrincipal("host", "主机二", f.engagementId);
    await expect(f.dispatch("eb.authority.ready", other, input)).rejects.toMatchObject({ code: "authorization_error" });
    expect((await f.driver.get("SELECT launch_gate FROM eb_engagement_control WHERE engagement_id=?", f.engagementId)).launch_gate).toBe("closed");
  });
});

test("审计写入失败回滚激活、请求号和epoch", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await f.driver.exec("CREATE TRIGGER eb_audit_failure BEFORE INSERT ON events WHEN NEW.event_type='eb.authority.activate' BEGIN SELECT RAISE(ABORT,'审计故障'); END");
    await expect(activate(f)).rejects.toMatchObject({ code: "internal_error" });
    expect(await f.driver.get("SELECT * FROM eb_engagement_control WHERE engagement_id=?", f.engagementId)).toBeFalsy();
    expect(await f.driver.get("SELECT * FROM eb_authority_requests WHERE engagement_id=?", f.engagementId)).toBeFalsy();
    await f.driver.exec("DROP TRIGGER eb_audit_failure");
    expect((await activate(f)).managerEpoch).toBe(1);
  });
});

test("盘点签名绑定项目、epoch、修订且旧证明不能再次开门", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    await completeEbRecovery(f);
    const input = readyInput(f);
    for (const context of [{ engagementId: "019a0000-0000-7000-8000-000000000001" }, { managerEpoch: 2 }, { expectedRevision: 2 }]) {
      const receipt = signedReceipt({ ...input, ...context });
      await expect(f.dispatch("eb.authority.ready", f.host, { ...input, reconciliationReceipt: receipt })).rejects.toMatchObject({ code: "invalid_receipt" });
    }
    await f.dispatch("eb.authority.ready", f.host, input);
    await activate(f, { requestId: "激活二", expectedRevision: 2 });
    await expect(f.dispatch("eb.authority.ready", f.host, { ...input, requestId: "重放证明", managerEpoch: 2, expectedRevision: 3 })).rejects.toMatchObject({ code: "invalid_receipt" });
    expect((await f.driver.get("SELECT launch_gate FROM eb_engagement_control WHERE engagement_id=?", f.engagementId)).launch_gate).toBe("closed");
  });
});

test("未配置批准构建时不能激活", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await expect(activate(f)).rejects.toMatchObject({ code: "unapproved_build" });
  }, { approvedBuildDigests: [] });
});

test("扩展认证通过真实分派执行激活和签名盘点", async () => {
  const core = await import("@taric/core");
  await withEbAuthority(async (f: Fixture) => {
    const report = await core.verifyEzBuddyActivationConformance(f.store, f.contentRoot, f.configuration, { isolated: true });
    expect(report.passed).toBe(true);
    expect(report.version).toBe("ez-buddy-lifecycle-conformance/1");
    expect(report.evidence.length).toBeGreaterThan(0);
  });
});

test("内部栅栏复用真实WorkRun并拒绝旧epoch、错Attempt和过期租约", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    await ensureApprovedScope(f.store, f.engagementId);
    const workItemId = uuidv7();
    await f.store.commit({ id: workItemId, schema_version: "1.0.0", engagement_id: f.engagementId, kind: "work_item", title: "验证栅栏", status: "queued", acceptance_criteria: ["已验证"] }, "L2");
    await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: "真实会话", root: `${f.sessionRoot()}/真实会话`, mode: "host-session" });
    const run = await f.store.claimWorkRun({ work_item_id: workItemId, engagement_id: f.engagementId, host_id: f.host.id, agent_id: "真实工作代理", task_session_ref: "真实会话" });
    const principal = { role: "host", id: f.host.id, engagementId: f.engagementId };
    const fence = { workItemId, runId: run.run_id, attemptId: run.attempt_ref, generation: run.generation, owner: f.host.id, managerEpoch: 1 };
    const check = (patch = {}, inputDigest?: string) => f.store.withEzBuddyTransaction(principal, "eb.authority.ready", (tx: import("../../core/src/ez-buddy/transaction.js").EbTransaction) => tx.assertFence(principal, { ...fence, ...patch }, inputDigest));
    await check();
    await expect(f.dispatch("eb.authority.ready", f.host, readyInput(f))).rejects.toMatchObject({ code: "invalid_receipt" });
    await expect(check({ managerEpoch: 0 })).rejects.toMatchObject({ code: "stale_version" });
    await expect(check({ attemptId: uuidv7() })).rejects.toMatchObject({ code: "stale_version" });
    await expect(check({ owner: "其他主机" })).rejects.toMatchObject({ code: "authorization_error" });
    await expect(check({}, approvedBuildDigest)).rejects.toMatchObject({ code: "stale_version" });
    await f.driver.run("UPDATE work_runs SET lease_expires_at=? WHERE run_id=?", "2000-01-01T00:00:00.000Z", run.run_id);
    await expect(check()).rejects.toMatchObject({ code: "stale_version" });
  });
});

test("盘点审计失败同时回滚证明使用记录和启动门", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    await completeEbRecovery(f);
    const input = readyInput(f);
    await f.driver.exec("CREATE TRIGGER eb_ready_failure BEFORE INSERT ON events WHEN NEW.event_type='eb.authority.ready' BEGIN SELECT RAISE(ABORT,'盘点审计故障'); END");
    await expect(f.dispatch("eb.authority.ready", f.host, input)).rejects.toMatchObject({ code: "internal_error" });
    expect((await f.driver.get("SELECT launch_gate,revision FROM eb_engagement_control WHERE engagement_id=?", f.engagementId))).toMatchObject({ launch_gate: "closed", revision: 1 });
    expect(await f.driver.get("SELECT * FROM eb_reconciliation_receipts WHERE signature=?", input.reconciliationReceipt.signature)).toBeFalsy();
    await f.driver.exec("DROP TRIGGER eb_ready_failure");
    expect((await f.dispatch("eb.authority.ready", f.host, input)).revision).toBe(2);
  });
});

test("批准配置版本变化后旧激活不能凭盘点证明开门", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    f.configuration.approvalVersion = "测试批准二";
    await f.closeAndReopen();
    await expect(f.dispatch("eb.authority.ready", f.host, readyInput(f))).rejects.toMatchObject({ code: "unapproved_build" });
  });
});

test("撤销批准不改写历史幂等响应且不能产生新激活", async () => {
  await withEbAuthority(async (f: Fixture) => {
    const first = await activate(f);
    f.configuration.approvedBuildDigests = [];
    await f.closeAndReopen();
    expect(await activate(f)).toEqual(first);
    await expect(activate(f, { requestId: "撤销后新激活", expectedRevision: 1 })).rejects.toMatchObject({ code: "unapproved_build" });
  });
});

test("真实WorkRun结束后仍有未知副作用时不得开门", async () => {
  await withEbAuthority(async (f: Fixture) => {
    await activate(f);
    await ensureApprovedScope(f.store, f.engagementId);
    const workItemId = uuidv7();
    await f.store.commit({ id: workItemId, schema_version: "1.0.0", engagement_id: f.engagementId, kind: "work_item", title: "盘点副作用", status: "queued", acceptance_criteria: ["已核对"] }, "L2");
    const run = await f.store.claimWorkRun({ work_item_id: workItemId, engagement_id: f.engagementId, host_id: f.host.id, agent_id: "真实工作代理" });
    const action = { action_id: uuidv7(), run_id: run.run_id, generation: run.generation, mode: "host_hitl", host_id: f.host.id, target: "/admin", method: "GET" };
    await f.store.recordActionIntent({ ...action, status: "recommended" });
    await f.store.recordActionIntent({ ...action, status: "authorized", host_decision_ref: "host:真实决策" });
    await f.store.recordActionIntent({ ...action, status: "unknown", host_decision_ref: "host:真实决策" });
    await f.store.transitionWorkRun(run.run_id, run.generation, f.host.id, "cancelled");
    await expect(f.dispatch("eb.authority.ready", f.host, readyInput(f))).rejects.toMatchObject({ code: "invalid_receipt" });
    expect((await f.driver.get("SELECT launch_gate FROM eb_engagement_control WHERE engagement_id=?", f.engagementId)).launch_gate).toBe("closed");
  });
});
