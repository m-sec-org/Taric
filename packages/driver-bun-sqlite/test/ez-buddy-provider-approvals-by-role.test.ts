import { test, expect } from "bun:test";
import { createPrincipal, digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, completeEbRecovery, signedReceipt } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";

const defaultApproval = { approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required" };
const solverApproval = { approvalRef: "测试批准模型-求解", modelDigest: `sha256:${"e".repeat(64)}`, endpointDigest: `sha256:${"f".repeat(64)}`, rateVersion: "测试费率二", currency: "USD", contextLimit: 20000, maxOutputTokens: 2000, thinking: "required" };
const plannerApproval = { approvalRef: "测试批准模型-规划", modelDigest: `sha256:${"9".repeat(64)}`, endpointDigest: `sha256:${"8".repeat(64)}`, rateVersion: "测试费率三", currency: "USD", contextLimit: 30000, maxOutputTokens: 4000, thinking: "required" };
const plannerRates = { inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 9_000_000, cacheReadMicrosPerMillion: 9_000_000, cacheWriteMicrosPerMillion: 9_000_000 };
const solverRates = { inputMicrosPerMillion: 3_000_000, outputMicrosPerMillion: 6_000_000, cacheReadMicrosPerMillion: 500_000, cacheWriteMicrosPerMillion: 800_000 };
const defaultRates = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 1_000_000, cacheWriteMicrosPerMillion: 1_000_000 };
const approvedProviders = [
  { ...defaultApproval, rates: defaultRates },
  { ...solverApproval, rates: solverRates },
  { ...plannerApproval, rates: plannerRates },
];

/** B3-6 异构档位：按角色提交计划 → 激活 → Solver 授权绑定角色批准 → 作业 providerBinding 携带该角色的真实 modelDigest 与费率。 */
async function liveSolverWithRoleApprovals(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0], providerApprovals?: Record<string, unknown>) {
  const p = await prepareWorkbench(f);
  const base = p.plan.plan;
  const plan = providerApprovals
    ? await p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: p.plan.revision, revision: { testItemIds: base.testItemIds, priorities: base.priorities, plannerPolicy: { promptDigest: base.plannerPolicy.promptDigest, modelRef: (providerApprovals.planner as { modelDigest: string } | undefined)?.modelDigest ?? base.plannerPolicy.modelRef }, providerApproval: defaultApproval, providerApprovals, concurrencyLimit: base.concurrencyLimit, budgets: base.budgets, autoDispatch: true, pausePolicy: base.pausePolicy } })
    : p.plan;
  p.plan = plan;
  p.host = createPrincipal("host", p.host.id, p.engagementId, ["provider_request", "provider_settle", "provider_read"]);
  const projection = await p.call("eb.coverage.project", { requestId: uuidv7(), expectedRevision: plan.revision, scopeRevision: p.scope.scope.scopeRevision, planRevision: plan.plan.planRevision });
  await f.dispatch("eb.engagement.activate", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: projection.revision, expectedSlotRevision: 0 });
  f.setClock(new Date(Date.parse(plan.plan.budgets.deadlineAt) - 1000).toISOString());
  const activated = await f.dispatch("eb.authority.activate", p.host, { ...f.activation(), engagementId: p.engagementId });
  const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
  await completeEbRecovery(f, p.engagementId, p.host);
  const ready = await f.dispatch("eb.authority.ready", p.host, { ...context, requestId: uuidv7(), reconciliationReceipt: signedReceipt(context, { observedAt: await f.driver.now() }) });
  const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
  const authorize = (approvalRef: string) => f.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: plan.plan.budgets.deadlineAt, budget, policyDigest: `sha256:${"a".repeat(64)}`, approvalRef });
  const claim = async (processingAuthorizationRef: string) => {
    const assignment = await f.dispatch("eb.assignment.create", p.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: ready.revision, taskManifest: { title: "异构档位", objective: "按角色绑定批准模型", acceptanceCriteria: ["记账"], coverageManifestRef: projection.manifestRef, coverageCellRefs: projection.bindings.map((cell) => cell.cellId), credentialRefs: [], sourceRefs: [p.artifact.content_ref] }, scopeRevision: p.scope.scope.scopeRevision, deadlineAt: plan.plan.budgets.deadlineAt, budget, processingAuthorizationRef });
    return f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  };
  return { ...p, plan, projection, authorize, claim };
}

test("角色键控批准：Solver 作业绑定 providerApprovals.solver 的真实 modelDigest 与费率，缺省批准对 Solver 拒绝", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolverWithRoleApprovals(f, { solver: solverApproval });
    // 计划持久化了角色键控批准与费率；缺省批准与费率保持不变
    expect(p.plan.plan.providerApprovals).toEqual({ solver: solverApproval });
    expect(p.plan.plan.providerRatesByRole).toEqual({ solver: solverRates });
    expect(p.plan.plan.providerApproval).toEqual(defaultApproval);
    expect(p.plan.plan.providerRates).toEqual(defaultRates);
    // 绑定缺省批准的 Solver 授权与角色批准不符：领取 fail-closed（事务回滚，不消耗控制面修订）
    const defaultAuthorization = await p.authorize(defaultApproval.approvalRef);
    await expect(p.claim(defaultAuthorization.processingAuthorizationRef)).rejects.toMatchObject({ code: "authorization_error" });
    // Solver 授权绑定角色批准：作业 providerBinding 携带 solver 的真实摘要与费率
    const solverAuthorization = await p.authorize(solverApproval.approvalRef);
    const execution = await p.claim(solverAuthorization.processingAuthorizationRef);
    const job = await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: execution.jobId });
    expect(job.providerBinding).toMatchObject({ planRevision: p.plan.plan.planRevision, approval: solverApproval, rates: solverRates, deadlineAt: p.plan.plan.budgets.deadlineAt });
  }, { approvedProviders });
});

test("未登记在部署批准清单的角色键控批准：计划提交 fail-closed", async () => {
  await withEbAuthority(async f => {
    await expect(liveSolverWithRoleApprovals(f, { solver: { ...solverApproval, approvalRef: "未批准档位" } })).rejects.toMatchObject({ code: "authorization_error" });
  }, { approvedProviders });
});

test("Planner 策略校验按角色对齐批准：planner/solver 授权绑定各自角色批准通过，绑定缺省批准拒绝", async () => {
  await withEbAuthority(async f => {
    const p = await liveSolverWithRoleApprovals(f, { planner: plannerApproval, solver: solverApproval });
    expect(p.plan.plan.plannerPolicy.modelRef).toBe(plannerApproval.modelDigest);
    expect(p.plan.plan.providerApprovals).toEqual({ planner: plannerApproval, solver: solverApproval });
    expect(p.plan.plan.providerRatesByRole).toEqual({ planner: plannerRates, solver: solverRates });
    // Planner 策略引用的 Solver 授权必须绑定 solver 角色批准；Planner 自身授权绑定 planner 角色批准
    const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
    const policy = { version: "eb.planner.input-policy/1", scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision, promptDigest: p.plan.plan.plannerPolicy.promptDigest, modelRef: p.plan.plan.plannerPolicy.modelRef, solverProcessingAuthorizationRef: "" };
    const solverAuthorization = await f.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget, policyDigest: `sha256:${"a".repeat(64)}`, approvalRef: solverApproval.approvalRef });
    const solverByDefault = await f.dispatch("eb.processing.authorize", p.actor, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["solver"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget, policyDigest: `sha256:${"a".repeat(64)}`, approvalRef: defaultApproval.approvalRef });
    const plannerRequest = (solverRef: string, approvalRef: string) => {
      const plannerSnapshotPolicy = { ...policy, solverProcessingAuthorizationRef: solverRef };
      return { engagementId: p.engagementId, requestId: uuidv7(), roles: ["planner"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget, approvalRef, plannerSnapshotPolicy, policyDigest: digest(plannerSnapshotPolicy) };
    };
    await expect(f.dispatch("eb.processing.authorize", p.actor, plannerRequest(solverByDefault.processingAuthorizationRef, plannerApproval.approvalRef))).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.processing.authorize", p.actor, plannerRequest(solverAuthorization.processingAuthorizationRef, defaultApproval.approvalRef))).rejects.toMatchObject({ code: "authorization_error" });
    const planner = await f.dispatch("eb.processing.authorize", p.actor, plannerRequest(solverAuthorization.processingAuthorizationRef, plannerApproval.approvalRef));
    expect(planner.processingAuthorizationRef).toEqual(expect.any(String));
  }, { approvedProviders });
});

test("费率只能来自部署批准清单：输入携带的 providerRatesByRole 被拒绝或不落库，持久化费率等于批准条目", async () => {
  await withEbAuthority(async f => {
    const p = await prepareWorkbench(f);
    const base = p.plan.plan;
    const zeros = { inputMicrosPerMillion: 0, outputMicrosPerMillion: 0, cacheReadMicrosPerMillion: 0, cacheWriteMicrosPerMillion: 0 };
    // 合同层：ebPlanInput 不接受 providerRatesByRole（additionalProperties: false）
    await expect(p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: p.plan.revision, revision: { testItemIds: base.testItemIds, priorities: base.priorities, plannerPolicy: base.plannerPolicy, providerApproval: defaultApproval, concurrencyLimit: base.concurrencyLimit, budgets: base.budgets, autoDispatch: true, pausePolicy: base.pausePolicy, providerRatesByRole: { planner: zeros } } })).rejects.toMatchObject({ code: "validation_error" });
    // 无角色键控批准：持久化的 providerRates 等于批准条目，providerRatesByRole 为空对象（绝不沿用输入）
    const plan = await p.call("eb.plan.commit", { requestId: uuidv7(), expectedRevision: p.plan.revision, revision: { testItemIds: base.testItemIds, priorities: base.priorities, plannerPolicy: base.plannerPolicy, providerApproval: defaultApproval, concurrencyLimit: base.concurrencyLimit, budgets: base.budgets, autoDispatch: true, pausePolicy: base.pausePolicy } });
    expect(plan.plan.providerRates).toEqual(defaultRates);
    expect(plan.plan.providerRatesByRole).toEqual({});
    expect(plan.plan.providerRatesByRole).not.toEqual({ planner: zeros });
  }, { approvedProviders });
});
