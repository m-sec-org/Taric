import { expect, test } from "bun:test";
import { createPrincipal, digest, uuidv7 } from "../../core/dist/index.js";
import { withEbAuthority, completeEbRecovery, signedReceipt } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareWorkbench } from "./ez-buddy-engagement-coverage.test.ts";

const defaultApproval = { approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required" };
const plannerApproval = { approvalRef: "测试批准模型-规划", modelDigest: `sha256:${"9".repeat(64)}`, endpointDigest: `sha256:${"8".repeat(64)}`, rateVersion: "测试费率三", currency: "USD", contextLimit: 30000, maxOutputTokens: 4000, thinking: "required" };
const solverApproval = { approvalRef: "测试批准模型-求解", modelDigest: `sha256:${"e".repeat(64)}`, endpointDigest: `sha256:${"f".repeat(64)}`, rateVersion: "测试费率二", currency: "USD", contextLimit: 20000, maxOutputTokens: 2000, thinking: "required" };
const observerApproval = { approvalRef: "测试批准模型-审计", modelDigest: `sha256:${"7".repeat(64)}`, endpointDigest: `sha256:${"6".repeat(64)}`, rateVersion: "测试费率四", currency: "USD", contextLimit: 16000, maxOutputTokens: 2000, thinking: "required" };

const defaultRates = { inputMicrosPerMillion: 1_000_000, outputMicrosPerMillion: 2_000_000, cacheReadMicrosPerMillion: 1_000_000, cacheWriteMicrosPerMillion: 1_000_000 };
const plannerRates = { inputMicrosPerMillion: 9_000_000, outputMicrosPerMillion: 9_000_000, cacheReadMicrosPerMillion: 9_000_000, cacheWriteMicrosPerMillion: 9_000_000 };
const solverRates = { inputMicrosPerMillion: 3_000_000, outputMicrosPerMillion: 6_000_000, cacheReadMicrosPerMillion: 500_000, cacheWriteMicrosPerMillion: 800_000 };
const observerRates = { inputMicrosPerMillion: 4_000_000, outputMicrosPerMillion: 5_000_000, cacheReadMicrosPerMillion: 400_000, cacheWriteMicrosPerMillion: 600_000 };

const approvedProviders = [
  { ...defaultApproval, rates: defaultRates },
  { ...plannerApproval, rates: plannerRates },
  { ...solverApproval, rates: solverRates },
  { ...observerApproval, rates: observerRates },
];

test("异构模型绑定：solver 与 board(observer) 作业使用各自角色批准后，eb.planner.snapshot 不报绑定损坏", async () => {
  await withEbAuthority(async f => {
    const p = await prepareWorkbench(f);
    const base = p.plan.plan;
    const plan = await p.call("eb.plan.commit", {
      requestId: uuidv7(),
      expectedRevision: p.plan.revision,
      revision: {
        testItemIds: base.testItemIds,
        priorities: base.priorities,
        plannerPolicy: { promptDigest: base.plannerPolicy.promptDigest, modelRef: plannerApproval.modelDigest },
        providerApproval: defaultApproval,
        providerApprovals: {
          planner: plannerApproval,
          solver: solverApproval,
          observer: observerApproval,
        },
        concurrencyLimit: base.concurrencyLimit,
        budgets: base.budgets,
        autoDispatch: true,
        pausePolicy: base.pausePolicy,
      },
    });
    const host = createPrincipal("host", p.host.id, p.engagementId, ["provider_request", "provider_settle", "provider_read"]);
    const projection = await p.call("eb.coverage.project", {
      requestId: uuidv7(),
      expectedRevision: plan.revision,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: plan.plan.planRevision,
    });
    await f.dispatch("eb.engagement.activate", f.operator, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedRevision: projection.revision,
      expectedSlotRevision: 0,
    });
    f.setClock(new Date(Date.parse(plan.plan.budgets.deadlineAt) - 1000).toISOString());
    const activated = await f.dispatch("eb.authority.activate", host, { ...f.activation(), engagementId: p.engagementId });
    const context = { engagementId: p.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
    await completeEbRecovery(f, p.engagementId, host);
    const ready = await f.dispatch("eb.authority.ready", host, {
      ...context,
      requestId: uuidv7(),
      reconciliationReceipt: signedReceipt(context, { observedAt: await f.driver.now() }),
    });

    const budget = { tokens: 1000, bytes: 10000, costMicros: 10000, currency: "USD" };
    const solverAuth = await f.dispatch("eb.processing.authorize", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      roles: ["solver"],
      sourceRefs: [],
      expiresAt: plan.plan.budgets.deadlineAt,
      budget,
      policyDigest: digest({ role: "solver" }),
      approvalRef: solverApproval.approvalRef,
    });
    const boardAuth = await f.dispatch("eb.processing.authorize", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      roles: ["board"],
      sourceRefs: [],
      expiresAt: plan.plan.budgets.deadlineAt,
      budget,
      policyDigest: digest({ role: "board" }),
      approvalRef: observerApproval.approvalRef,
    });
    const plannerPolicy = {
      version: "eb.planner.input-policy/1",
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: plan.plan.planRevision,
      promptDigest: plan.plan.plannerPolicy.promptDigest,
      modelRef: plan.plan.plannerPolicy.modelRef,
      solverProcessingAuthorizationRef: solverAuth.processingAuthorizationRef,
    };
    const plannerAuth = await f.dispatch("eb.processing.authorize", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      roles: ["planner"],
      sourceRefs: [],
      expiresAt: plan.plan.budgets.deadlineAt,
      budget,
      approvalRef: plannerApproval.approvalRef,
      plannerSnapshotPolicy: plannerPolicy,
      policyDigest: digest(plannerPolicy),
    });

    // 1. 创建并绑定异构 solver 作业
    const assignment = await f.dispatch("eb.assignment.create", host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedRevision: ready.revision,
      taskManifest: {
        title: "异构求解任务",
        objective: "按 solver 角色绑定模型",
        acceptanceCriteria: ["记账"],
        coverageManifestRef: projection.manifestRef,
        coverageCellRefs: projection.bindings.map((cell: any) => cell.cellId),
        credentialRefs: [],
        sourceRefs: [p.artifact.content_ref],
      },
      scopeRevision: p.scope.scope.scopeRevision,
      deadlineAt: plan.plan.budgets.deadlineAt,
      budget,
      processingAuthorizationRef: solverAuth.processingAuthorizationRef,
    });
    expect(assignment.jobId).toBeString();

    // 2. 创建并绑定异构 board (observer) 作业
    const boardInput = { purpose: "observer-audit-lane" };
    const boardJob = await f.dispatch("eb.job.enqueue", host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      kind: "board",
      input: boardInput,
      inputDigest: digest(boardInput),
      processingAuthorizationRef: boardAuth.processingAuthorizationRef,
      budget,
    });
    expect(boardJob.jobId).toBeString();

    const boardQuery = await f.dispatch("eb.job.query", host, { engagementId: p.engagementId, jobId: boardJob.jobId });
    expect(boardQuery.providerBinding).toMatchObject({ approval: observerApproval, rates: observerRates });

    // 3. 创建 Planner 快照不得触发 "Planner 任务历史模型或费率绑定损坏"
    const snapshot = await f.dispatch("eb.planner.snapshot", host, {
      engagementId: p.engagementId,
      mode: "create",
      requestId: uuidv7(),
      processingAuthorizationRef: plannerAuth.processingAuthorizationRef,
      policyDigest: digest(plannerPolicy),
      limit: 100,
    });
    expect(snapshot.header.snapshotId).toBeString();
    expect(snapshot.items.some((item: any) => item.domain === "budget" && item.id === `job:${assignment.jobId}`)).toBe(true);
    expect(snapshot.items.some((item: any) => item.domain === "budget" && item.id === `job:${boardJob.jobId}`)).toBe(true);
  }, { approvedProviders });
});
