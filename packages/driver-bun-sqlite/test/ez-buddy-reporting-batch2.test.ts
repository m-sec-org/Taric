import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { deriveFinalReportLimitations, digest, renderAuthorityMarkdown, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor, prepareQueuedDecision, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { closeCoverageGaps } from "./helpers/coverage-closure.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import type { JsonObject } from "@taric/schemas";

const sha256 = (value: string | Uint8Array) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function sealAdaptiveAndOptionalStatic(
  f: Parameters<Parameters<typeof withEbAuthority>[0]>[0],
  options: { adaptiveAssetCount?: number } = {},
) {
  const assetCount = options.adaptiveAssetCount ?? 2;
  const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2, assetCount });
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const assetIds = p.assets.assets.map(a => a.assetId);
  const authorizedAdaptiveAsset = assetIds[0]!;

  // 派发 adaptive 分派（仅授权 assetIds[0]）
  const adaptivePlan = await prepareDecisionFor(f, p, "dispatch_adaptive", {
    content: {
      kind: "dispatch_adaptive",
      targets: [],
      reason: "验证自适应分派报告权威 QA",
      assetScope: [authorizedAdaptiveAsset],
      directiveBrief: "验证目标资产鉴权并收集最小证据",
      sourceRefs: [],
      predecessorAssignmentIds: [],
      priorEvidenceRefs: [],
      contextIds: [],
      budget: { tokens: 500, bytes: 5000, costMicros: 5000 },
    },
  }, queued);
  const adaptiveDispatchReceipt = await local.dispatch("eb.planner.commit", p.host, adaptivePlan.request);
  const adaptiveStopPlanner = await claimEbStop(local, { execution: adaptivePlan.request.execution });
  await ackEbEffect(local, adaptiveStopPlanner.target, adaptiveStopPlanner.claim);

  const adaptiveAssignmentId = String(adaptiveDispatchReceipt.effect.assignmentId);
  const adaptiveJobId = String(adaptiveDispatchReceipt.effect.jobId);
  const adaptiveAssignment = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: adaptiveAssignmentId });
  const adaptiveReport = await prepareEbReport(local, {
    assignment: { assignmentId: adaptiveAssignmentId, jobId: adaptiveJobId, revision: adaptiveAssignment.revision },
  });

  // 完整完成 adaptive 报告、审核与停止证明
  const evidence = await uploadEbArtifact(local, adaptiveReport.sessionId, "adaptive 证据原文", adaptiveReport.host, { chunkBytes: 4 });
  let prev: string | null = null;
  for (let seq = 1; seq <= 4; seq += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: adaptiveReport.sessionId, branchId: "main", sequence: seq, previousHash: prev, event: { 内容: `adaptive 历史${seq}` } });
    prev = appended.hash;
  }
  const content = {
    ...adaptiveReport.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", adaptiveReport.host, { ...fields, reportArtifactRef: adaptiveReport.artifact.content_ref, payloadHash: digest(content) });
  const reviewQuery = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...reviewQuery, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, reviewQuery)).currentSnapshot!;
  const reviewAuth = await local.dispatch("eb.processing.authorize", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest });
  const reviewInput: Record<string, unknown> = {
    version: "eb.reviewer.execution/1",
    executionId: `reviewer:${uuidv7()}`,
    reviewCaseId: reviewQuery.reviewCaseId,
    shardId: `${adaptiveAssignmentId}:r${accepted.reportRevision}:shard-1`,
    assignmentId: adaptiveAssignmentId,
    reviewerPrincipal: "独立审核员",
    snapshotRevision: frozen.snapshotRevision,
    snapshotHash: frozen.snapshotHash,
    reportRevision: accepted.reportRevision,
    sourceWatermark: content.historyWatermark.throughSequence,
    attemptId: adaptiveReport.execution.fence.attemptId,
    manifestHash: snapshot.taskManifestHash,
    policyDigest: reviewPolicyDigest,
    itemIds: ["criterion:1"],
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const { requestDigest: _rd, ...intentBody } = reviewInput;
  reviewInput.requestDigest = digest(intentBody);
  const reviewJob = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${reviewInput.executionId}`, kind: "review", input: reviewInput, inputDigest: digest(reviewInput), processingAuthorizationRef: reviewAuth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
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
    items: [{ itemId: "criterion:1", verdict: "verified" as const }],
  };
  await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, execution: reviewExec });
  await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, expectedRevision: 0, result: reviewResult });
  const reviewerStop = await claimEbStop(local, { execution: reviewExec });
  await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
  const manager = await currentEbManager(local);
  const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: adaptiveReport.execution.fence.runId, kind: "stop" as const, fence: adaptiveReport.execution.fence };
  const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
  const proof = await physicalProof(local);
  await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
  const asgNow = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: adaptiveAssignmentId });
  const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: adaptiveAssignmentId, reviewCaseId: reviewQuery.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "自适应审核通过并停止执行" };
  await local.dispatch("eb.assignment.decision.apply", local.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: asgNow.revision, decision, physicalStop: { assignmentId: adaptiveAssignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation } });

  // 测试夹具：adaptive 分派已终态且未变更静态覆盖，清掉上一轮空闲语义去重键以便发出 seal_ready 规划任务。
  await f.driver.run("DELETE FROM eb_planner_semantics WHERE engagement_id=?", p.engagementId);
  f.setClock(new Date(Date.parse(queued.nextTickAt) + 1000).toISOString());
  // 封板要求覆盖闭合：从未分派的单元补零产物取消分派并处置
  await closeCoverageGaps(f, p);
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, plannerStop.target, plannerStop.claim);
  await completeModelAuditWatermark(f, p);
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const sealed = await local.dispatch("eb.finalization.seal", p.host, {
    requestId: uuidv7(),
    expectedRevision: control.revision,
    engagementId: p.engagementId,
    executionGeneration: control.executionGeneration,
    scopeRevision: planner.request.decision.scopeRevision,
    taskManifestRevision: planner.request.decision.planRevision,
    candidateIntakeWatermark: 0,
    dispositionWatermark: 0,
    residualManifestDigest: String((await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration })).residualManifestDigest),
    plannerDecisionRef: plannerReceipt.decisionId,
  });
  const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
  const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision }) as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> };

  return { p, local, sealed, manifest, coverage, snapshot, accepted, evidence, reviewQuery, reviewResult, authorizedAdaptiveAsset, unauthorizedAsset: assetIds[1]! };
}

async function sealStaticWorkbench(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 2 });
  const assignment = await createPlannerAssignment(f, p);
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const report = await prepareEbReport(local, { assignment });
  const evidence = await uploadEbArtifact(local, report.sessionId, "静态覆盖证据", report.host, { chunkBytes: 4 });
  let prev: string | null = null;
  for (let seq = 1; seq <= 4; seq += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence: seq, previousHash: prev, event: { 内容: `静态历史${seq}` } });
    prev = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
  const reviewQuery = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...reviewQuery, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, reviewQuery)).currentSnapshot!;
  const reviewAuth = await local.dispatch("eb.processing.authorize", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest });
  const reviewInput: Record<string, unknown> = {
    version: "eb.reviewer.execution/1",
    executionId: `reviewer:${uuidv7()}`,
    reviewCaseId: reviewQuery.reviewCaseId,
    shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`,
    assignmentId: assignment.assignmentId,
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
  const reviewJob = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${reviewInput.executionId}`, kind: "review", input: reviewInput, inputDigest: digest(reviewInput), processingAuthorizationRef: reviewAuth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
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
    items: [{ itemId: "criterion:1", verdict: "verified" as const }],
  };
  await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, execution: reviewExec });
  await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, expectedRevision: 0, result: reviewResult });
  const reviewerStop = await claimEbStop(local, { execution: reviewExec });
  await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
  const manager = await currentEbManager(local);
  const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
  const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
  const proof = await physicalProof(local);
  await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
  const asgNow = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
  const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: reviewQuery.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "审核通过" };
  await local.dispatch("eb.assignment.decision.apply", local.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: asgNow.revision, decision, physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation } });

  // 封板要求覆盖闭合：从未分派的单元补零产物取消分派并处置
  await closeCoverageGaps(f, p);
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, plannerStop.target, plannerStop.claim);
  await completeModelAuditWatermark(f, p);
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const sealed = await local.dispatch("eb.finalization.seal", p.host, {
    requestId: uuidv7(),
    expectedRevision: control.revision,
    engagementId: p.engagementId,
    executionGeneration: control.executionGeneration,
    scopeRevision: planner.request.decision.scopeRevision,
    taskManifestRevision: planner.request.decision.planRevision,
    candidateIntakeWatermark: 0,
    dispositionWatermark: 0,
    residualManifestDigest: String((await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration })).residualManifestDigest),
    plannerDecisionRef: plannerReceipt.decisionId,
  });
  const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
  const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision }) as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> };

  return { p, local, sealed, manifest, coverage, snapshot, accepted, evidence, reviewQuery, reviewResult };
}

async function runQa(
  local: Awaited<ReturnType<typeof sealStaticWorkbench>>["local"],
  actor: Parameters<Parameters<typeof withEbAuthority>[0]>[0]["operator"],
  sealed: { revision: number; executionGeneration: number; sourceManifestDigest: string },
  ir: Record<string, unknown>,
  expectedRevisionStart: number,
  revisionNumber: number,
) {
  const writerAuth = await local.dispatch("eb.processing.authorize", actor, { engagementId: local.engagementId, requestId: uuidv7(), roles: ["writer"], sourceRefs: [], expiresAt: "2099-11-21T00:00:00.000Z", budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: digest({ role: "writer" }), approvalRef: "测试批准模型" });
  const qaAuth = await local.dispatch("eb.processing.authorize", actor, { engagementId: local.engagementId, requestId: uuidv7(), roles: ["qa"], sourceRefs: [], expiresAt: "2099-11-21T00:00:00.000Z", budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: digest({ role: "qa" }), approvalRef: "测试批准模型", subjectPrincipal: "QA独立审核员" });
  const markdown = renderAuthorityMarkdown(ir as never);
  const writerReq = { requestId: uuidv7(), expectedRevision: expectedRevisionStart, engagementId: local.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
  const wCmd = { version: "eb.report.writer-job/3", request: writerReq };
  const wRef = await local.dispatch("eb.job.enqueue", local.host, { engagementId: local.engagementId, requestId: `w:${writerReq.requestId}`, kind: "writer", input: wCmd, inputDigest: digest(wCmd), processingAuthorizationRef: writerAuth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const wExec = await local.dispatch("eb.job.claim", local.host, { engagementId: local.engagementId, jobId: wRef.jobId });
  await local.dispatch("eb.report.writer.commit", local.host, { ...writerReq, execution: wExec });
  const artifact = await local.dispatch("eb.report.revision.query", local.host, { engagementId: local.engagementId, finalReportRevision: revisionNumber });
  const qaReq = { requestId: uuidv7(), expectedRevision: expectedRevisionStart + 1, engagementId: local.engagementId, finalReportRevision: revisionNumber, executionGeneration: sealed.executionGeneration, sourceManifestDigest: sealed.sourceManifestDigest, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) };
  const qCmd = { version: "eb.report.qa-job/3", request: qaReq };
  const qRef = await local.dispatch("eb.job.enqueue", local.host, { engagementId: local.engagementId, requestId: `q:${qaReq.requestId}`, kind: "qa", input: qCmd, inputDigest: digest(qCmd), processingAuthorizationRef: qaAuth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const qExec = await local.dispatch("eb.job.claim", local.host, { engagementId: local.engagementId, jobId: qRef.jobId });
  return local.dispatch("eb.report.qa.commit", local.host, { ...qaReq, execution: qExec });
}

test("eb.residual.disposition 在控制面 UPDATE changes !== 1 时抛出 stale_version", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const assignment = await createPlannerAssignment(f, p);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const report = await prepareEbReport(local, { assignment });
    const evidence = await uploadEbArtifact(local, report.sessionId, "残余证据", report.host, { chunkBytes: 4 });
    let prev: string | null = null;
    for (let seq = 1; seq <= 4; seq += 1) {
      const appended = await local.dispatch("eb.history.append", local.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence: seq, previousHash: prev, event: { 内容: `残余历史${seq}` } });
      prev = appended.hash;
    }
    const content = { ...report.content, checklistResults: [{ itemId: "criterion:1", conclusion: "受阻", evidenceRefs: [evidence.content_ref] }], evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }] };
    const { reportBytesBase64: _b, ...fields } = content;
    const accepted = await local.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
    const reviewQuery = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
    const frozen = await local.dispatch("eb.review.freeze", local.host, { ...reviewQuery, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
    const snapshot = (await local.dispatch("eb.review.query", local.host, reviewQuery)).currentSnapshot!;
    const reviewAuth = await local.dispatch("eb.processing.authorize", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest });
    const reviewInput: Record<string, unknown> = { version: "eb.reviewer.execution/1", executionId: `reviewer:${uuidv7()}`, reviewCaseId: reviewQuery.reviewCaseId, shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`, assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员", snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash, reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, itemIds: ["criterion:1"], leaseExpiresAt: new Date(Date.now() + 300_000).toISOString() };
    const { requestDigest: _rd, ...intentBody } = reviewInput;
    reviewInput.requestDigest = digest(intentBody);
    const reviewJob = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${reviewInput.executionId}`, kind: "review", input: reviewInput, inputDigest: digest(reviewInput), processingAuthorizationRef: reviewAuth.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
    const reviewExec = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: reviewJob.jobId });
    const reviewResult = { version: 1, shardId: reviewInput.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: reviewInput.reviewerPrincipal, reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence, attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, items: [{ itemId: "criterion:1", verdict: "blocked" as const }] };
    await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, execution: reviewExec });
    await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewInput.executionId, expectedRevision: 0, result: reviewResult });
    const reviewerStop = await claimEbStop(local, { execution: reviewExec });
    await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
    const manager = await currentEbManager(local);
    const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
    const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
    const proof = await physicalProof(local);
    await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    const asgNow = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: reviewQuery.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "策略阻断" };
    await local.dispatch("eb.assignment.decision.apply", local.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: asgNow.revision, decision, physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation } });
    const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preflight = await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration });
    const residual = preflight.residuals[0]!;

    const origRun = f.driver.run.bind(f.driver);
    f.driver.run = async (sql, ...args) => {
      if (sql.includes("UPDATE eb_residual_watermarks SET revision=revision+1,updated_at=? WHERE engagement_id=? AND revision=?")) {
        return { changes: 0 };
      }
      return origRun(sql, ...args);
    };
    try {
      await expect(local.dispatch("eb.residual.disposition", p.actor, {
        engagementId: p.engagementId,
        requestId: uuidv7(),
        expectedResidualWatermark: preflight.residualWatermark,
        kind: residual.kind,
        subjectId: residual.subjectId,
        subjectRevision: residual.subjectRevision,
        reason: "模拟并发冲突",
        evidenceRefs: [evidence.content_ref],
        limitations: ["并发"],
        approvedPolicyDigest: String(p.scope.scope.digest),
        expiresAt: null,
      })).rejects.toMatchObject({ code: "stale_version" });
    } finally {
      f.driver.run = origRun;
    }
    expect((await f.driver.all("SELECT * FROM eb_residual_dispositions WHERE engagement_id=?", p.engagementId))).toHaveLength(0);
  });
}, 90_000);

test("authoritativeQa 接受合法 adaptive Finding 并拒绝越界 assetScope、重复资产与非 adaptive 空覆盖", async () => {
  await withEbAuthority(async f => {
    const base = await sealAdaptiveAndOptionalStatic(f);
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const bindings = base.coverage.bindings;
    const baseLimitations = deriveFinalReportLimitations({ coverage: bindings, sourceManifest: base.manifest, residualLimitations: base.manifest.residualLimitations });
    const makeAdaptiveIr = (revision: number, assetRefs: string[], coverageCellRefs: string[] = []) => ({
      engagementId: base.p.engagementId,
      finalReportRevision: revision,
      sourceManifestDigest: String(base.sealed.sourceManifestDigest),
      summary: { assets: new Set(bindings.map(cell => cell.assetId)).size, testItems: new Set(bindings.map(cell => cell.testItemId)).size, findings: 1, blockers: bindings.filter(cell => cell.status === "blocked").length },
      scopeAndAuthorization: { scopeRevision: base.manifest.scopeRevision },
      methodology: { mode: "权威复核", taskManifestRevision: base.manifest.taskManifestRevision },
      coverage: bindings.map(cell => ({ coverageCellRef: cell.cellId, status: cell.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1),
      findings: [{
        findingId: "finding:adaptive-1",
        title: "自适应发现的越权接口",
        assetRefs,
        category: "authz",
        severity: "high" as const,
        confidence: "high" as const,
        impact: "越权读取敏感配置",
        reproduction: "GET /admin/config",
        evidenceRefs: [base.evidence.content_ref],
        reviewVerdictRefs: [`${base.reviewQuery.reviewCaseId}@${digest(base.reviewResult)}`],
        reportRefs: [reportRef],
        coverageCellRefs,
        remediation: "加强权限校验",
        status: "verified" as const,
      }],
      limitations: baseLimitations,
      remediation: [{ findingId: "finding:adaptive-1", priority: "high", action: "加强权限校验" }],
      audit: { reviewedBy: "独立审核员", representedReportRefs: [reportRef], sourceReadSeq: base.manifest.sourceReadSeq, rootCauseGroups: [], consolidatedLeadRefs: [] },
    });

    // 1) 越界 assetScope 必须拒绝
    const outOfScopeQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: String(base.sealed.sourceManifestDigest) }, makeAdaptiveIr(1, [base.unauthorizedAsset]), base.sealed.revision, 1);
    expect(outOfScopeQa.status).toBe("qa_failed");
    expect(outOfScopeQa.issues).toContainEqual(expect.objectContaining({ code: "finding_asset_mismatch" }));

    // 2) 重复 assetRefs 必须拒绝
    const dupQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: String(base.sealed.sourceManifestDigest) }, makeAdaptiveIr(2, [base.authorizedAdaptiveAsset, base.authorizedAdaptiveAsset]), base.sealed.revision + 2, 2);
    expect(dupQa.status).toBe("qa_failed");
    expect(dupQa.issues).toContainEqual(expect.objectContaining({ code: "finding_asset_mismatch" }));

    // 3) adaptive 报告不得混用静态 coverageCellRefs
    const mixedCell = bindings[0]!;
    const mixedQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: String(base.sealed.sourceManifestDigest) }, makeAdaptiveIr(3, [mixedCell.assetId], [mixedCell.cellId]), base.sealed.revision + 4, 3);
    expect(mixedQa.status).toBe("qa_failed");
    expect(mixedQa.issues).toContainEqual(expect.objectContaining({ code: "finding_coverage_mismatch" }));

    // 4) 合法 adaptive Finding：coverageCellRefs: [] 且 assetRefs 唯一并属于冻结 assetScope
    const passQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: String(base.sealed.sourceManifestDigest) }, makeAdaptiveIr(4, [base.authorizedAdaptiveAsset]), base.sealed.revision + 6, 4);
    expect(passQa).toMatchObject({ status: "qa_passed", issues: [] });
  });
}, 90_000);

test("authoritativeQa 将 dismissed 归并线索从 limitations 分离至 audit.consolidatedLeadRefs 并保持渲染逐字节一致", async () => {
  await withEbAuthority(async f => {
    const base = await sealStaticWorkbench(f);
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const leadId = `lead:${uuidv7()}`;
    const manifest = structuredClone(base.manifest);
    manifest.entries.push({
      sourceId: leadId,
      kind: "candidate",
      revision: "2",
      contentDigest: digest({ disposition: "excluded" }),
      coverageCellRefs: [],
      inclusion: "excluded",
      reason: "候选来源与范围处置",
      evidenceRefs: [],
    });
    for (const inclusion of ["included", "superseded", "excluded", "unresolved"] as const) {
      manifest.totals[inclusion] = manifest.entries.filter((entry: { inclusion: string }) => entry.inclusion === inclusion).length;
    }
    manifest.totals.total = manifest.entries.length;
    const { snapshotId: _s, digest: _d, ...manifestBody } = manifest;
    manifest.digest = digest(manifestBody as unknown as JsonObject);
    await f.driver.run("UPDATE eb_source_manifests SET manifest_digest=?,body=? WHERE engagement_id=?", manifest.digest, JSON.stringify(manifest), base.p.engagementId);
    const { digest: _md, ...snapshotBody } = manifest;
    await f.driver.run("UPDATE eb_source_snapshots SET body=? WHERE snapshot_id=?", JSON.stringify(snapshotBody), manifest.snapshotId);
    await f.driver.run("UPDATE eb_finalizations SET source_manifest_digest=?,body=json_set(body,'$.sourceManifestDigest',?) WHERE engagement_id=?", manifest.digest, manifest.digest, base.p.engagementId);
    base.sealed.sourceManifestDigest = manifest.digest;

    const bindings = base.coverage.bindings;
    const cell = bindings.find(item => base.snapshot.coverageCellRefs.includes(item.cellId)) ?? bindings[0]!;
    const cleanLimitations = deriveFinalReportLimitations({ coverage: bindings, sourceManifest: manifest, residualLimitations: manifest.residualLimitations });
    const finding = {
      findingId: "finding:clean-1",
      title: "验证限制净化",
      assetRefs: [cell.assetId],
      category: "authorization",
      severity: "medium" as const,
      confidence: "high" as const,
      impact: "影响。",
      reproduction: "复现。",
      evidenceRefs: [base.evidence.content_ref],
      reviewVerdictRefs: [`${base.reviewQuery.reviewCaseId}@${digest(base.reviewResult)}`],
      reportRefs: [reportRef],
      coverageCellRefs: [cell.cellId],
      remediation: "修复。",
      status: "verified" as const,
    };
    const makeIr = (revision: number, limitations: string[], consolidatedLeadRefs?: string[]) => ({
      engagementId: base.p.engagementId,
      finalReportRevision: revision,
      sourceManifestDigest: manifest.digest,
      summary: { assets: new Set(bindings.map(item => item.assetId)).size, testItems: new Set(bindings.map(item => item.testItemId)).size, findings: 1, blockers: bindings.filter(item => item.status === "blocked").length },
      scopeAndAuthorization: { scopeRevision: manifest.scopeRevision },
      methodology: { mode: "权威复核", taskManifestRevision: manifest.taskManifestRevision },
      coverage: bindings.map(item => ({ coverageCellRef: item.cellId, status: item.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1),
      findings: [finding],
      limitations,
      remediation: [{ findingId: finding.findingId, priority: "medium", action: "修复。" }],
      audit: {
        reviewedBy: "独立审核员",
        representedReportRefs: [reportRef],
        sourceReadSeq: manifest.sourceReadSeq,
        rootCauseGroups: [{
          groupKey: `finding:${finding.findingId}`,
          assetRef: cell.assetId,
          endpointPath: null,
          primaryParam: null,
          category: finding.category,
          findingIds: [finding.findingId],
          severities: [finding.severity],
          reviewVerdictRefs: finding.reviewVerdictRefs,
        }],
        ...(consolidatedLeadRefs === undefined ? {} : { consolidatedLeadRefs }),
      },
    });

    // 1) 污染 IR：仍把 source:lead:...:excluded 放入 limitations -> limitation_mismatch
    const pollutedQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: manifest.digest }, makeIr(1, [...cleanLimitations, `source:${leadId}:excluded`].sort(), [leadId]), base.sealed.revision, 1);
    expect(pollutedQa.status).toBe("qa_failed");
    expect(pollutedQa.issues).toContainEqual(expect.objectContaining({ code: "limitation_mismatch" }));

    // 2) 遗漏 audit.consolidatedLeadRefs -> consolidated_leads_mismatch
    const omittedQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: manifest.digest }, makeIr(2, cleanLimitations), base.sealed.revision + 2, 2);
    expect(omittedQa.status).toBe("qa_failed");
    expect(omittedQa.issues).toContainEqual(expect.objectContaining({ code: "consolidated_leads_mismatch" }));

    // 3) 非 adaptive 报告伪造 coverageCellRefs: [] 必须仍被 finding_coverage_mismatch 拒绝
    const forgedNonAdaptive = makeIr(3, cleanLimitations, [leadId]);
    forgedNonAdaptive.findings = [{ ...finding, coverageCellRefs: [] }];
    const forgedQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: manifest.digest }, forgedNonAdaptive, base.sealed.revision + 4, 3);
    expect(forgedQa.status).toBe("qa_failed");
    expect(forgedQa.issues).toContainEqual(expect.objectContaining({ code: "finding_coverage_mismatch" }));

    // 4) 干净 IR：不含 source:lead:...:excluded，且 audit.consolidatedLeadRefs 包含 leadId -> PASS
    const cleanIr = makeIr(4, cleanLimitations, [leadId]);
    const cleanQa = await runQa(base.local, base.p.actor, { revision: base.sealed.revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: manifest.digest }, cleanIr, base.sealed.revision + 6, 4);
    expect(cleanQa).toMatchObject({ status: "qa_passed", issues: [] });
    const rendered = renderAuthorityMarkdown(cleanIr as never);
    expect(rendered).not.toContain(`source:${leadId}:excluded`);
    expect(rendered).toContain("consolidatedLeadRefs");
    expect(rendered).toContain("rootCauseGroups");
  });
}, 90_000);
