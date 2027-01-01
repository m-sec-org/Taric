import { expect, test } from "bun:test";
import { join } from "node:path";
import { digest, resolveLeadRetestableStatuses, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import type { JsonObject } from "@taric/schemas";

const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function completeAssignmentReview(
  f: Parameters<Parameters<typeof withEbAuthority>[0]>[0],
  p: Awaited<ReturnType<typeof preparePlannerWorkbench>>,
  assignmentId: string,
  jobId: string,
  options: { positiveFinding?: boolean; evidenceText: string },
) {
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const queriedAsg = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId });
  const report = await prepareEbReport(local, { assignment: { assignmentId, jobId, revision: queriedAsg.revision } });
  const evidence = await uploadEbArtifact(local, report.sessionId, options.evidenceText, report.host, { chunkBytes: 4 });
  let prev: string | null = null;
  for (let seq = 1; seq <= 4; seq += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      branchId: "main",
      sequence: seq,
      previousHash: prev,
      event: { 内容: `历史${seq}` },
    });
    prev = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _b, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, {
    ...fields,
    reportArtifactRef: report.artifact.content_ref,
    payloadHash: digest(content),
  });
  const reviewQuery = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, {
    ...reviewQuery,
    requestId: uuidv7(),
    expectedSnapshotRevision: 0,
    sourceWatermark: content.historyWatermark,
  });
  const snapshot = (await local.dispatch("eb.review.query", local.host, reviewQuery)).currentSnapshot!;
  const reviewAuth = await local.dispatch("eb.processing.authorize", f.operator, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    roles: ["reviewer"],
    sourceRefs: [evidence.content_ref],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    policyDigest: reviewPolicyDigest,
  });
  const reviewInput: Record<string, unknown> = {
    version: "eb.reviewer.execution/1",
    executionId: `reviewer:${uuidv7()}`,
    reviewCaseId: reviewQuery.reviewCaseId,
    shardId: `${assignmentId}:r${accepted.reportRevision}:shard-1`,
    assignmentId,
    reviewerPrincipal: "独立审核员",
    snapshotRevision: frozen.snapshotRevision,
    snapshotHash: frozen.snapshotHash,
    reportRevision: accepted.reportRevision,
    sourceWatermark: content.historyWatermark.throughSequence,
    attemptId: report.execution.fence.attemptId,
    manifestHash: snapshot.taskManifestHash,
    policyDigest: reviewPolicyDigest,
    itemIds: ["criterion:1"],
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const { requestDigest: _rd, ...intentBody } = reviewInput;
  reviewInput.requestDigest = digest(intentBody);
  const reviewJob = await local.dispatch("eb.job.enqueue", local.host, {
    engagementId: p.engagementId,
    requestId: `job:${reviewInput.executionId}`,
    kind: "review",
    input: reviewInput,
    inputDigest: digest(reviewInput),
    processingAuthorizationRef: reviewAuth.processingAuthorizationRef,
    budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
  });
  const reviewExec = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: reviewJob.jobId });
  const reviewResult = {
    version: 1,
    shardId: reviewInput.shardId,
    assignmentId: snapshot.assignmentId,
    reviewerPrincipal: reviewInput.reviewerPrincipal,
    reportRevision: snapshot.reportRevision,
    sourceWatermark: snapshot.historyWatermark.throughSequence,
    attemptId: snapshot.solverFence.attemptId,
    snapshotHash: snapshot.snapshotHash,
    manifestHash: snapshot.taskManifestHash,
    policyDigest: reviewPolicyDigest,
    items: [
      options.positiveFinding
        ? { itemId: "criterion:1", verdict: "verified" as const, positiveFinding: true, evidenceRefs: [evidence.content_ref] }
        : { itemId: "criterion:1", verdict: "verified" as const },
    ],
  };
  await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, execution: reviewExec });
  await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, expectedRevision: 0, result: reviewResult });
  const reviewerStop = await claimEbStop(local, { execution: reviewExec });
  await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
  const manager = await currentEbManager(local);
  const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
  const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
  const proof = await physicalProof(local);
  await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", {
    ...solverTarget,
    requestId: uuidv7(),
    claimRef: solverClaim.claimRef,
    physicalIdentity: { state: "unbound" },
    status: "applied" as const,
    proof,
  }));
  const asgNow = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId });
  const decision = {
    version: 1,
    decisionId: uuidv7(),
    revision: 1,
    kind: "stop" as const,
    assignmentId,
    reviewCaseId: reviewQuery.reviewCaseId,
    snapshotHash: frozen.snapshotHash,
    reason: "审核结案",
  };
  await local.dispatch("eb.assignment.decision.apply", local.host, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    expectedAssignmentRevision: asgNow.revision,
    decision,
    physicalStop: {
      assignmentId,
      decisionId: decision.decisionId,
      runId: snapshot.solverFence.runId,
      attemptId: snapshot.solverFence.attemptId,
      generation: snapshot.solverFence.generation,
      managerEpoch: snapshot.solverFence.managerEpoch,
      ...proof.observation,
    },
  });
  return { evidence, snapshot };
}

test("resolveLeadRetestableStatuses 默认不含 positive，仅 allowPositiveLeadRetest=true 时允许", () => {
  expect(resolveLeadRetestableStatuses()).not.toContain("positive");
  expect(resolveLeadRetestableStatuses({})).not.toContain("positive");
  expect(resolveLeadRetestableStatuses({ leadRetestPolicy: { allowPositiveLeadRetest: false } })).not.toContain("positive");
  expect(resolveLeadRetestableStatuses({ leadRetestPolicy: { allowPositiveLeadRetest: true } })).toContain("positive");
});

test("越界或不存在的 positiveTargetCellRefs 必须被 planner.commit 拒绝", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 2 });
    const asset0 = p.assets.assets[0]!.assetId;
    const asset1 = p.assets.assets[1]!.assetId;
    const cov = (await f.dispatch("eb.coverage.query", p.host, {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: p.plan.plan.planRevision,
    })) as { bindings: Array<{ cellId: string; assetId: string }> };
    const cell1 = cov.bindings.find(b => b.assetId === asset1)!;

    // 1) 引用资产不在 assetScope 内的 cell1 → authorization_error
    const badScope = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: {
        kind: "dispatch_adaptive",
        targets: [],
        reason: "故意引用越界单元",
        assetScope: [asset0],
        directiveBrief: "对 asset0 做深度验证",
        sourceRefs: [],
        predecessorAssignmentIds: [],
        priorEvidenceRefs: [],
        contextIds: [],
        budget: { tokens: 100, bytes: 1000, costMicros: 100 },
        positiveTargetCellRefs: [cell1.cellId],
      },
    });
    await expect(f.dispatch("eb.planner.commit", p.host, badScope.request)).rejects.toMatchObject({ code: "authorization_error" });
  });

  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const asset0 = p.assets.assets[0]!.assetId;
    // 2) 引用不在 coverage.bindings 内的伪造 cellId → authorization_error
    const unknownCell = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: {
        kind: "dispatch_adaptive",
        targets: [],
        reason: "故意引用不存在覆盖单元",
        assetScope: [asset0],
        directiveBrief: "对 asset0 做深度验证",
        sourceRefs: [],
        predecessorAssignmentIds: [],
        priorEvidenceRefs: [],
        contextIds: [],
        budget: { tokens: 100, bytes: 1000, costMicros: 100 },
        positiveTargetCellRefs: [uuidv7()],
      },
    });
    await expect(f.dispatch("eb.planner.commit", p.host, unknownCell.request)).rejects.toMatchObject({ code: "authorization_error" });
  });

  // 3) 非 adaptive 分派携带 positiveTargetCellRefs 必须被 eb.assignment.create 拒绝（I-6 防绕过）
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const cov = (await f.dispatch("eb.coverage.query", p.host, {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: p.plan.plan.planRevision,
    })) as { bindings: Array<{ cellId: string }> };
    const cell0 = cov.bindings[0]!;
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await expect(f.dispatch("eb.assignment.create", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedRevision: control.revision,
      scopeRevision: p.scope.scope.scopeRevision,
      deadlineAt: p.plan.plan.budgets.deadlineAt,
      budget: p.budget,
      processingAuthorizationRef: p.solver.processingAuthorizationRef,
      taskManifest: {
        title: "非 adaptive 携带 positiveTargetCellRefs",
        objective: "验证拒绝非 adaptive 分派携带定向阳性单元",
        acceptanceCriteria: ["保留证据"],
        coverageManifestRef: p.projected.manifestRef,
        coverageCellRefs: [cell0.cellId],
        positiveTargetCellRefs: [cell0.cellId],
        credentialRefs: [],
        sourceRefs: [],
      },
    })).rejects.toMatchObject({ code: "validation_error" });
  });
}, 30_000);

test("单向阳性升级矩阵：tested_no_observation 经 adaptive positiveTargetCellRefs 升级为 positive 且不被后续非阳性降级", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const asset0 = p.assets.assets[0]!.assetId;
    const cov0 = (await f.dispatch("eb.coverage.query", p.host, {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: p.plan.plan.planRevision,
    })) as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; nativeStatus: string }> };
    const cell0 = cov0.bindings.find(b => b.assetId === asset0)!;

    // 1) 初测为只读取证 verified → 单元成为 tested_no_observation
    const staticAsg = await createPlannerAssignment(f, p);
    await completeAssignmentReview(f, p, staticAsg.assignmentId, staticAsg.jobId, {
      positiveFinding: false,
      evidenceText: "初测未发现漏洞仅确认端点可达",
    });
    const covAfterStatic = (await f.dispatch("eb.coverage.query", p.host, {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: p.plan.plan.planRevision,
    })) as { bindings: Array<{ cellId: string; nativeStatus: string }> };
    expect(covAfterStatic.bindings.find(b => b.cellId === cell0.cellId)?.nativeStatus).toBe("tested_no_observation");

    // 2) 合法 adaptive 分派绑定 positiveTargetCellRefs: [cell0.cellId]，经校准阳性后从 tested_no_observation 单向升级为 positive
    const adaptive1 = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: {
        kind: "dispatch_adaptive",
        targets: [],
        reason: "针对初测单元开展自适应漏洞验证",
        assetScope: [asset0],
        directiveBrief: "复验 asset0 漏洞并留存 Tier 1 触发与对照证据",
        sourceRefs: [],
        predecessorAssignmentIds: [],
        priorEvidenceRefs: [],
        contextIds: [],
        budget: { tokens: 100, bytes: 1000, costMicros: 100 },
        positiveTargetCellRefs: [cell0.cellId],
      },
    });
    const receipt1 = await f.dispatch("eb.planner.commit", p.host, adaptive1.request);
    const pStop1 = await claimEbStop({ ...f, engagementId: p.engagementId, host: p.host }, { execution: adaptive1.request.execution });
    await ackEbEffect({ ...f, engagementId: p.engagementId, host: p.host }, pStop1.target, pStop1.claim);
    const eff1 = receipt1.effect as { assignmentId: string; jobId: string };
    await completeAssignmentReview(f, p, eff1.assignmentId, eff1.jobId, {
      positiveFinding: true,
      evidenceText: "可复现注入触发与基准对照证据",
    });

    const cellRow1 = await f.driver.get<{ body: string }>("SELECT body FROM records WHERE engagement_id=? AND id=?", p.engagementId, cell0.cellId);
    const parsedCell1 = JSON.parse(cellRow1!.body) as { status: string; evidence_refs: string[] };
    expect(parsedCell1.status).toBe("positive");
    expect(parsedCell1.evidence_refs.length).toBeGreaterThan(0);
    const evidenceCountAfterPositive = parsedCell1.evidence_refs.length;

    // 3) 第二次 adaptive 分派针对已为 positive 的单元但无校准阳性：绝不降级，且零写入
    await f.driver.run("DELETE FROM eb_planner_semantics WHERE engagement_id=?", p.engagementId);
    f.setClock(new Date(Date.now() + 60_000).toISOString());
    const adaptive2 = await prepareDecisionFor(f, p, "dispatch_adaptive", {
      content: {
        kind: "dispatch_adaptive",
        targets: [],
        reason: "再次探测已阳性单元但未产生新阳性",
        assetScope: [asset0],
        directiveBrief: "补充只读观察",
        sourceRefs: [],
        predecessorAssignmentIds: [],
        priorEvidenceRefs: [],
        contextIds: [],
        budget: { tokens: 100, bytes: 1000, costMicros: 100 },
        positiveTargetCellRefs: [cell0.cellId],
      },
    });
    const receipt2 = await f.dispatch("eb.planner.commit", p.host, adaptive2.request);
    const pStop2 = await claimEbStop({ ...f, engagementId: p.engagementId, host: p.host }, { execution: adaptive2.request.execution });
    await ackEbEffect({ ...f, engagementId: p.engagementId, host: p.host }, pStop2.target, pStop2.claim);
    const eff2 = receipt2.effect as { assignmentId: string; jobId: string };
    await completeAssignmentReview(f, p, eff2.assignmentId, eff2.jobId, {
      positiveFinding: false,
      evidenceText: "仅补充只读响应头观察",
    });

    const cellRow2 = await f.driver.get<{ body: string }>("SELECT body FROM records WHERE engagement_id=? AND id=?", p.engagementId, cell0.cellId);
    const parsedCell2 = JSON.parse(cellRow2!.body) as { status: string; evidence_refs: string[] };
    expect(parsedCell2.status).toBe("positive");
    expect(parsedCell2.evidence_refs.length).toBe(evidenceCountAfterPositive);
  });
}, 30_000);

test("leadRetestPolicy 策略门控：默认计划拒绝 positive 单元线索复测，allowPositiveLeadRetest=true 计划放行", async () => {
  // 场景 A：默认计划拒绝线索复测 positive 单元
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const asset0 = p.assets.assets[0]!.assetId;
    const cov = (await f.dispatch("eb.coverage.query", p.host, {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: p.plan.plan.planRevision,
    })) as { bindings: Array<{ cellId: string; assetId: string; testItemId: string }> };
    const cell0 = cov.bindings.find(b => b.assetId === asset0)!;
    const staticAsg = await createPlannerAssignment(f, p);
    await completeAssignmentReview(f, p, staticAsg.assignmentId, staticAsg.jobId, {
      positiveFinding: true,
      evidenceText: "初次测试直接确认高危漏洞阳性",
    });
    const leadSession = `lead-pos-deny-${uuidv7()}`;
    await f.dispatch("artifact.session.bind", p.host, {
      engagement_id: p.engagementId,
      session_id: leadSession,
      root: f.engagementSessionRoot(p.engagementId, leadSession),
      mode: "host-session",
    });
    const leadArt = await uploadEbArtifact({ ...f, engagementId: p.engagementId, host: p.host }, leadSession, "线索证据", p.host);
    const leadId = uuidv7();
    const controlNow = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.dispatch("eb.lead.intake", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      executionGeneration: controlNow.executionGeneration,
      leadId,
      kind: "anomaly",
      priority: 90,
      assetId: asset0,
      statement: "对已阳性单元发现进一步线索",
      evidenceRefs: [{ ref: leadArt.content_ref, hash: leadArt.content_hash, watermark: leadArt.version, visibility: "shared", assignmentId: null }],
      limitations: ["待复验"],
      recoveryEntry: "回读线索证据",
      originAssignmentId: null,
      originRunId: null,
      originObservationId: null,
      originCandidateId: null,
    });
    const deniedRetest = await prepareDecisionFor(f, p, "dispatch", {
      targets: () => [{ assetId: asset0, testItemIds: [cell0.testItemId], parentLeadIds: [leadId] }],
    });
    await expect(f.dispatch("eb.planner.commit", p.host, deniedRetest.request)).rejects.toMatchObject({ code: "conflict" });
  });

  // 场景 B：显式启用 leadRetestPolicy: { allowPositiveLeadRetest: true } 的计划允许线索复测 positive 单元
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const asset0 = p.assets.assets[0]!.assetId;
    const engNow = await f.dispatch("eb.engagement.query", p.actor, { engagementId: p.engagementId });
    const committedPlan = await f.dispatch("eb.plan.commit", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedRevision: engNow.revision,
      revision: {
        testItemIds: p.plan.plan.testItemIds,
        priorities: p.plan.plan.priorities,
        plannerPolicy: p.plan.plan.plannerPolicy,
        providerApproval: p.plan.plan.providerApproval,
        concurrencyLimit: p.plan.plan.concurrencyLimit,
        budgets: p.plan.plan.budgets,
        autoDispatch: p.plan.plan.autoDispatch,
        pausePolicy: p.plan.plan.pausePolicy,
        leadRetestPolicy: { allowPositiveLeadRetest: true },
      },
    });
    const engAfterPlan = await f.dispatch("eb.engagement.query", p.actor, { engagementId: p.engagementId });
    const projectedNew = await f.dispatch("eb.coverage.project", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedRevision: engAfterPlan.revision,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: committedPlan.plan.planRevision,
    });
    p.plan = committedPlan;
    p.projected = projectedNew;
    const newPolicy = {
      ...p.authorizationInput.plannerSnapshotPolicy,
      planRevision: committedPlan.plan.planRevision,
    };
    p.authorizationInput = {
      ...p.authorizationInput,
      requestId: uuidv7(),
      plannerSnapshotPolicy: newPolicy,
      policyDigest: digest(newPolicy as JsonObject),
    };
    const covNew = (await f.dispatch("eb.coverage.query", p.host, {
      engagementId: p.engagementId,
      scopeRevision: p.scope.scope.scopeRevision,
      planRevision: committedPlan.plan.planRevision,
    })) as { bindings: Array<{ cellId: string; assetId: string; testItemId: string }> };
    const newCell0 = covNew.bindings.find(b => b.assetId === asset0)!;

    // 先通过真实初测把新计划的单元标记为 positive
    const firstAsg = await createPlannerAssignment(f, p);
    await completeAssignmentReview(f, p, firstAsg.assignmentId, firstAsg.jobId, {
      positiveFinding: true,
      evidenceText: "确认高危漏洞阳性",
    });

    const leadSession = `lead-pos-allow-${uuidv7()}`;
    await f.dispatch("artifact.session.bind", p.host, {
      engagement_id: p.engagementId,
      session_id: leadSession,
      root: f.engagementSessionRoot(p.engagementId, leadSession),
      mode: "host-session",
    });
    const leadArt = await uploadEbArtifact({ ...f, engagementId: p.engagementId, host: p.host }, leadSession, "高价值提权线索证据", p.host);
    const leadId = uuidv7();
    const controlNow = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.dispatch("eb.lead.intake", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      executionGeneration: controlNow.executionGeneration,
      leadId,
      kind: "anomaly",
      priority: 95,
      assetId: asset0,
      statement: "对已阳性单元发现进一步提权线索",
      evidenceRefs: [{ ref: leadArt.content_ref, hash: leadArt.content_hash, watermark: leadArt.version, visibility: "shared", assignmentId: null }],
      limitations: ["待复验"],
      recoveryEntry: "回读线索证据",
      originAssignmentId: null,
      originRunId: null,
      originObservationId: null,
      originCandidateId: null,
    });

    const allowedRetest = await prepareDecisionFor(f, p, "dispatch", {
      targets: () => [{ assetId: asset0, testItemIds: [newCell0.testItemId], parentLeadIds: [leadId] }],
    });
    const allowedReceipt = await f.dispatch("eb.planner.commit", p.host, allowedRetest.request);
    expect(allowedReceipt.kind).toBe("dispatch");
  });
}, 30_000);
