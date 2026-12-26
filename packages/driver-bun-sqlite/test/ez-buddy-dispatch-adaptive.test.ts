import { expect, test } from "bun:test";
import { uuidv7, validateContract, plannerContentFromAssistant, ContractValidationError, digest } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareQueuedDecision, prepareDecisionFor } from "./helpers/planner-decision.js";
import { collectPlannerPages } from "./helpers/planner.js";

const makeAdaptiveContent = (assetIds: string[], overrides: Record<string, unknown> = {}) => ({
  kind: "dispatch_adaptive",
  targets: [],
  reason: "针对新暴露接口执行自适应探索验证",
  assetScope: assetIds,
  directiveBrief: "验证鉴权绕过并收集最小证据",
  sourceRefs: [],
  predecessorAssignmentIds: [],
  priorEvidenceRefs: [],
  contextIds: [],
  budget: { tokens: 500, bytes: 5000, costMicros: 5000 },
  ...overrides,
});

test("plannerDecisionContent 严格接受 dispatch_adaptive 并拒绝非法字段组合", () => {
  const assetId = uuidv7();
  const valid = makeAdaptiveContent([assetId], {
    rosterName: "scout-1",
    workGroupId: "wg-alpha",
    modelProfileRef: "profile:default",
  });
  expect(validateContract("plannerDecisionContent", valid)).toBeUndefined();
  expect(plannerContentFromAssistant({
    role: "assistant",
    stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify(valid) }],
  })).toEqual(valid);

  // 非空 targets 拒绝
  expect(() => validateContract("plannerDecisionContent", {
    ...valid,
    targets: [{ assetId, testItemIds: [uuidv7()] }],
  })).toThrow(ContractValidationError);
  // 缺失必填 adaptive 字段拒绝
  expect(() => validateContract("plannerDecisionContent", {
    kind: "dispatch_adaptive",
    targets: [],
    reason: "缺少字段",
  })).toThrow(ContractValidationError);
  // 非 positive 预算拒绝
  expect(() => validateContract("plannerDecisionContent", makeAdaptiveContent([assetId], {
    budget: { tokens: 0, bytes: 5000, costMicros: 5000 },
  }))).toThrow(ContractValidationError);
  // 非 dispatch_adaptive 携带 adaptive 字段拒绝
  expect(() => validateContract("plannerDecisionContent", {
    kind: "hold",
    targets: [],
    reason: "等待",
    assetScope: [assetId],
  })).toThrow(ContractValidationError);
});

test("dispatch_adaptive 合法派发创建 adaptive 分派与作业且不要求静态 coverage.bindings", async () => {
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount: 2 });
    const assetIds = p.assets.assets.map(a => a.assetId);
    const content = makeAdaptiveContent([assetIds[0]!], {
      rosterName: "adaptive-scout",
      workGroupId: "wg-adaptive",
      modelProfileRef: "profile:adaptive",
    });
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive", { content }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({
      kind: "dispatch_adaptive",
      jobId: request.execution.jobId,
      effect: {
        kind: "adaptive_assignment",
        assetScope: [assetIds[0]!],
        rosterName: "adaptive-scout",
        workGroupId: "wg-adaptive",
        modelProfileRef: "profile:adaptive",
      },
    });
    expect(receipt.currentControlRevision).toBe(request.decision.expectedRevision + 1);

    const assignmentRow = await f.driver.get<{ task_manifest: string; phase: string }>(
      "SELECT task_manifest,phase FROM eb_assignments WHERE assignment_id=?",
      receipt.effect.assignmentId,
    );
    expect(assignmentRow).toBeDefined();
    const manifest = JSON.parse(assignmentRow!.task_manifest);
    expect(manifest.species).toBe("adaptive");
    expect(manifest.coverageCellRefs).toEqual([]);
    expect(manifest.assetScope).toEqual([assetIds[0]!]);
    expect(manifest.directiveBrief).toBe("验证鉴权绕过并收集最小证据");
    expect(manifest.rosterName).toBe("adaptive-scout");
    expect(manifest.workGroupId).toBe("wg-adaptive");
    expect(manifest.modelProfileRef).toBe("profile:adaptive");

    const job = await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: receipt.effect.jobId });
    expect(job.status).toBe("queued");

    // 资产查询不因 adaptive 分派空 coverageCellRefs 崩溃，且能回显 lastAssignmentId
    const queriedAssets = await f.dispatch("eb.asset.query", p.host, { engagementId: p.engagementId });
    const targetAsset = queriedAssets.assets.find((a: { assetId: string }) => a.assetId === assetIds[0]);
    expect(targetAsset.lastAssignmentId).toBe(receipt.effect.assignmentId);

    // 确认前一规划执行已物理停止并推进过 tick 冷却后，再创建下一规划快照（验证 adaptive 与常规 dispatch 共存）
    const priorLaunch = await f.driver.get<{ fence_body: string; manager_epoch: number; identity_body: string; identity_hash: string }>(
      "SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'",
      p.engagementId,
      request.execution.fence.runId,
    );
    await f.driver.run(
      "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      uuidv7(),
      p.engagementId,
      null,
      request.execution.fence.runId,
      request.execution.fence.attemptId,
      priorLaunch!.fence_body,
      "stop",
      "applied",
      priorLaunch!.manager_epoch,
      receipt.currentControlRevision,
      priorLaunch!.identity_body,
      priorLaunch!.identity_hash,
      `stop:${request.execution.fence.attemptId}`,
      `receipt:${uuidv7()}`,
      new Date().toISOString(),
    );
    f.setClock(new Date(Date.parse(queued.nextTickAt) + 1000).toISOString());
    const nextAuth = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const nextQueued = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation,
      executionGeneration: control.executionGeneration,
      processingAuthorizationRef: nextAuth.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
    });
    expect(nextQueued.outcome).toBe("queued");
    const firstPage = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId,
      mode: "read",
      snapshotId: nextQueued.snapshotId,
      snapshotDigest: nextQueued.snapshotDigest,
      limit: 5,
    });
    const frozen = await collectPlannerPages(f, p, firstPage);
    const snapAssignment = frozen.items.find((item: { domain: string; id: string }) => item.domain === "assignment" && item.id === receipt.effect.assignmentId);
    expect(snapAssignment?.value).toMatchObject({
      assignmentId: receipt.effect.assignmentId,
      coverageCellRefs: [],
      species: "adaptive",
      assetScope: [assetIds[0]!],
    });

    // 普通 dispatch 与 adaptive 并存时不崩溃且仍执行严格覆盖单元创建
    const regularContent = {
      kind: "dispatch",
      targets: [{ assetId: assetIds[1]!, testItemIds: [p.items.testItems[0]!.testItemId] }],
      reason: "并行派发常规静态覆盖单元",
    };
    const nextPrep = await prepareDecisionFor(f, p, "dispatch", { content: regularContent }, nextQueued);
    const regularReceipt = await f.dispatch("eb.planner.commit", p.host, nextPrep.request);
    expect(regularReceipt.effect.kind).toBe("assignments");

    // eb.scope.validate 对 adaptive 分派：范围内资产放行、越界资产拒绝
    const solverExec = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: receipt.effect.jobId });
    const allowedPermit = {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      assetId: assetIds[0]!,
      target: p.assets.assets[0]!.canonicalTarget,
      port: 80,
      method: "GET",
      actionKind: "读取",
      credentialRef: null,
      sourceRefs: [],
      requestDigest: digest({ probe: 1 }),
      processingAuthorizationRef: p.solver.processingAuthorizationRef,
      fence: solverExec.fence,
    };
    const validScope = await f.dispatch("eb.scope.validate", p.host, allowedPermit);
    expect(validScope.asset.assetId).toBe(assetIds[0]!);
    await expect(f.dispatch("eb.scope.validate", p.host, {
      ...allowedPermit,
      assetId: assetIds[1]!,
      target: p.assets.assets[1]!.canonicalTarget,
      requestDigest: digest({ probe: 2 }),
    })).rejects.toMatchObject({ code: "scope_violation" });
  });
});

test("dispatch_adaptive 拒绝越界 assetScope、超额预算与并发超限", async () => {
  // 1) 越界 assetScope -> authorization_error
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2 });
    const foreignAssetId = uuidv7();
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: makeAdaptiveContent([foreignAssetId]),
    }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "authorization_error",
    });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });

  // 2) 预算超出剩余预算 -> conflict
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2 });
    const assetId = p.assets.assets[0]!.assetId;
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: makeAdaptiveContent([assetId], {
        budget: { tokens: 999999, bytes: 5000, costMicros: 5000 },
      }),
    }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });

  // 3) occupied + 1 > concurrencyLimit -> conflict（eb.planner.commit 实时容量校验）
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 1 });
    const assetId = p.assets.assets[0]!.assetId;
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: makeAdaptiveContent([assetId]),
      afterClaim: async (_f, pp) => {
        // 模拟并发槽已被在途 solver job 占满（保持 control.revision 不变以精确命中容量检查）
        const fakeJobId = uuidv7();
        const existingBinding = await _f.driver.get<{ plan_revision: string; approval_body: string; rates_body: string; deadline_at: string }>(
          "SELECT plan_revision,approval_body,rates_body,deadline_at FROM eb_provider_job_bindings WHERE engagement_id=? LIMIT 1",
          pp.engagementId,
        );
        await _f.driver.run(
          "INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status) VALUES(?,?,?,?,?,?,?,'queued')",
          fakeJobId,
          pp.engagementId,
          uuidv7(),
          "solver",
          digest({}),
          "{}",
          JSON.stringify({ tokens: 1, bytes: 1, costMicros: 1, currency: "USD" }),
        );
        await _f.driver.run(
          "INSERT INTO eb_provider_job_bindings(job_id,engagement_id,plan_revision,authorization_ref,approval_body,rates_body,deadline_at) VALUES(?,?,?,?,?,?,?)",
          fakeJobId,
          pp.engagementId,
          existingBinding!.plan_revision,
          pp.solver.processingAuthorizationRef,
          existingBinding!.approval_body,
          existingBinding!.rates_body,
          existingBinding!.deadline_at,
        );
        await _f.driver.run(
          "INSERT OR IGNORE INTO eb_provider_budget_accounts(account_id,engagement_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros) VALUES(?,?,?,?,?,?,?)",
          `authorization:${pp.solver.processingAuthorizationRef}`,
          pp.engagementId,
          pp.engagementId,
          "USD",
          pp.budget.tokens,
          pp.budget.bytes,
          pp.budget.costMicros,
        );
        await _f.driver.run(
          "INSERT INTO eb_provider_budget_accounts(account_id,engagement_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros) VALUES(?,?,?,?,?,?,?)",
          `job:${fakeJobId}`,
          pp.engagementId,
          `authorization:${pp.solver.processingAuthorizationRef}`,
          "USD",
          1,
          1,
          1,
        );
      },
    }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("并发容量不足"),
    });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });

  // 4) coverage 类型 manifest 仍拒绝空 coverageCellRefs
  expect(() => validateContract("ebTaskManifest", {
    title: "普通任务",
    objective: "缺少覆盖单元",
    acceptanceCriteria: ["ok"],
    coverageManifestRef: uuidv7(),
    coverageCellRefs: [],
    sourceRefs: [],
    credentialRefs: [],
  })).toThrow(ContractValidationError);
});
