import { expect, test } from "bun:test";
import { deriveFinalReportLimitations, digest, renderAuthorityMarkdown, uuidv7, validateContract } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { closeCoverageGaps } from "./helpers/coverage-closure.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import type { JsonObject } from "@taric/schemas";

const sha256 = (value: string | Uint8Array) => `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function prepareSuccessfulReview(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0], incremental = false, assetCount = 1) {
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount });
  const assignment = await createPlannerAssignment(f, p);
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const report = await prepareEbReport(local, { assignment });
  const evidence = await uploadEbArtifact(local, report.sessionId, "成功收敛后的可审核证据", report.host, { chunkBytes: 4 });
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `审核历史${sequence}` } });
    previousHash = appended.hash;
  }
  const criteria = ["只访问回环目标"];
  const content = { ...report.content, checklistResults: criteria.map((_, index) => ({ itemId: `criterion:${index + 1}`, conclusion: "已验证", evidenceRefs: [evidence.content_ref] })), evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }] };
  if (incremental) {
    const previous = { ...content, requestId: uuidv7(), submissionKind: "incremental" };
    const { reportBytesBase64: _previousBytes, ...previousFields } = previous;
    await local.dispatch("eb.report.accept", report.host, { ...previousFields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(previous) });
    content.expectedRevision += 1;
    content.requestId = uuidv7();
  }
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
  const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, query)).currentSnapshot!;
  const authorization = await local.dispatch("eb.processing.authorize", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest });
  const input = { version: "eb.reviewer.execution/1", executionId: `reviewer:${uuidv7()}`, reviewCaseId: query.reviewCaseId, shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`, assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员", snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash, reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, itemIds: ["criterion:1"], leaseExpiresAt: new Date(Date.now() + 300_000).toISOString() } as Record<string, unknown>;
  const { requestDigest: _digest, ...intentBody } = input;
  input.requestDigest = digest(intentBody);
  const job = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: digest(input), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const execution = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: job.jobId });
  const result = { version: 1, shardId: input.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: input.reviewerPrincipal, reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence, attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, items: [{ itemId: "criterion:1", verdict: "verified" as const }] };
  return { p, local, report, evidence, accepted, query, frozen, snapshot, input, execution, result };
}

async function sealSuccessfulReview(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0], incremental = false, assetCount = 1) {
  const ready = await prepareSuccessfulReview(f, incremental, assetCount);
  const { p, local, report, accepted, query, frozen, snapshot, input, execution, result } = ready;
  await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, execution });
  await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, expectedRevision: 0, result });
  const reviewerStop = await claimEbStop(local, { execution });
  await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
  const manager = await currentEbManager(local);
  const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
  const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
  const proof = await physicalProof(local);
  await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
  const assignment = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
  const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: query.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "审核通过并停止旧执行" };
  await local.dispatch("eb.assignment.decision.apply", local.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision, physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation } });
  // 封板要求覆盖闭合：从未分派的单元补零产物取消分派并处置
  await closeCoverageGaps(f, p);
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, plannerStop.target, plannerStop.claim);
  await completeModelAuditWatermark(f, p);
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const sealed = await local.dispatch("eb.finalization.seal", p.host, { requestId: "封板请求:非空报告", expectedRevision: control.revision, engagementId: p.engagementId, executionGeneration: control.executionGeneration, scopeRevision: planner.request.decision.scopeRevision, taskManifestRevision: planner.request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0, residualManifestDigest: String((await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration })).residualManifestDigest), plannerDecisionRef: plannerReceipt.decisionId });
  const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
  const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision });
  return { ...ready, planner, sealed, manifest, coverage: coverage as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> } };
}

function buildIr(base: Awaited<ReturnType<typeof sealSuccessfulReview>>, revision: number, evidenceRef: string, reportRef: string | null) {
  const bindings = base.coverage.bindings;
  const cell = bindings.find(item => base.snapshot.coverageCellRefs.includes(item.cellId)) ?? bindings[0]!;
  const finding = { findingId: "finding:非空", title: "授权边界内发现", assetRefs: [cell.assetId], category: "authorization", severity: "medium" as const, confidence: "high" as const, impact: "影响。", reproduction: "复现。", evidenceRefs: [evidenceRef], reviewVerdictRefs: [`${base.query.reviewCaseId}@${digest(base.result)}`], reportRefs: reportRef === null ? [] : [reportRef], coverageCellRefs: [cell.cellId], remediation: "修复。", status: "verified" as const };
  return { engagementId: base.p.engagementId, finalReportRevision: revision, sourceManifestDigest: String(base.sealed.sourceManifestDigest), summary: { assets: new Set(bindings.map(item => item.assetId)).size, testItems: new Set(bindings.map(item => item.testItemId)).size, findings: 1, blockers: bindings.filter(item => item.status === "blocked").length }, scopeAndAuthorization: { scopeRevision: base.planner.request.decision.scopeRevision }, methodology: { mode: "权威复核", taskManifestRevision: base.manifest.taskManifestRevision }, coverage: bindings.map(item => ({ coverageCellRef: item.cellId, status: item.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1), findings: [finding], limitations: deriveFinalReportLimitations({ coverage: bindings, sourceManifest: base.manifest, residualLimitations: base.manifest.residualLimitations }), remediation: [{ findingId: finding.findingId, priority: "medium", action: "修复。" }], audit: { reviewedBy: "独立审核员", representedReportRefs: reportRef === null ? [] : [reportRef], sourceReadSeq: base.manifest.sourceReadSeq } };
}

async function job(local: Awaited<ReturnType<typeof sealSuccessfulReview>>["local"], role: "writer" | "qa", authorizationRef: string, request: JsonObject) {
  const command = { version: role === "writer" ? "eb.report.writer-job/3" : "eb.report.qa-job/3", request };
  const ref = await local.dispatch("eb.job.enqueue", local.host, { engagementId: local.engagementId, requestId: `report-${role}:${request.requestId}`, kind: role, input: command, inputDigest: digest(command), processingAuthorizationRef: authorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  return local.dispatch("eb.job.claim", local.host, { engagementId: local.engagementId, jobId: ref.jobId });
}

async function authorize(base: Awaited<ReturnType<typeof sealSuccessfulReview>>, role: "writer" | "qa", subjectPrincipal?: string) {
  return base.local.dispatch("eb.processing.authorize", base.p.actor, { engagementId: base.p.engagementId, requestId: `报告授权:${role}:${uuidv7()}`, roles: [role], sourceRefs: [], expiresAt: "2099-11-21T00:00:00.000Z", budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: digest({ role }), approvalRef: "测试批准模型", ...(subjectPrincipal ? { subjectPrincipal } : {}) });
}

test("非空权威Finding链路通过verified checklist准入并显式发布", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    const inputsRequest = { engagementId: base.p.engagementId, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.manifest.digest };
    const inputs = await f.dispatch("eb.report.inputs.query", base.p.host, inputsRequest);
    expect(inputs.manifest).toEqual(base.manifest);
    expect(inputs.coverageBindings).toEqual(base.coverage.bindings);
    expect(inputs.reports).toEqual([expect.objectContaining({ snapshot: base.snapshot, accepted: base.accepted, reviewResults: [base.result], reportContentHash: base.snapshot.contentHash })]);
    expect(sha256(inputs.reports[0].reportMarkdown)).toBe(base.snapshot.contentHash);
    await f.driver.run("UPDATE eb_review_cases SET snapshot_hash=? WHERE engagement_id=? AND review_case_id=?", digest([]), base.p.engagementId, base.query.reviewCaseId);
    await expect(f.dispatch("eb.report.inputs.query", base.p.host, inputsRequest)).rejects.toMatchObject({ code: "source_snapshot_changed" });
    await f.driver.run("UPDATE eb_review_cases SET snapshot_hash=? WHERE engagement_id=? AND review_case_id=?", base.snapshot.snapshotHash, base.p.engagementId, base.query.reviewCaseId);
    const runDuringRead = f.driver.run.bind(f.driver);
    let changedDuringRead = false;
    f.driver.run = async (sql, ...args) => {
      const result = await runDuringRead(sql, ...args);
      if (!changedDuringRead && sql.startsWith("INSERT INTO events") && args.includes("artifact.content.read")) {
        changedDuringRead = true;
        await runDuringRead("UPDATE eb_review_cases SET snapshot_hash=? WHERE engagement_id=? AND review_case_id=?", digest([]), base.p.engagementId, base.query.reviewCaseId);
      }
      return result;
    };
    try { await expect(f.dispatch("eb.report.inputs.query", base.p.host, inputsRequest)).rejects.toMatchObject({ code: "source_snapshot_changed" }); }
    finally { f.driver.run = runDuringRead; }
    expect(changedDuringRead).toBe(true);
    await f.driver.run("UPDATE eb_review_cases SET snapshot_hash=? WHERE engagement_id=? AND review_case_id=?", base.snapshot.snapshotHash, base.p.engagementId, base.query.reviewCaseId);


    await expect(f.dispatch("eb.report.inputs.query", base.p.actor, inputsRequest)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.report.inputs.query", base.p.host, { ...inputsRequest, sourceManifestDigest: digest([]) })).rejects.toMatchObject({ code: "source_snapshot_changed" });
    await expect(f.dispatch("eb.report.inputs.query", base.p.host, { ...inputsRequest, executionGeneration: base.sealed.executionGeneration + 1 })).rejects.toMatchObject({ code: "stale_version" });
    const writerAuth = await authorize(base, "writer"), qaAuth = await authorize(base, "qa", "QA独立审核员");
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const firstIr = buildIr(base, 1, base.report.artifact.content_ref, reportRef);
    const firstMarkdown = renderAuthorityMarkdown(firstIr as never);
    const firstRequest = { requestId: "报告Writer:未准入", expectedRevision: base.sealed.revision, engagementId: base.p.engagementId, ir: firstIr, markdownBase64: Buffer.from(firstMarkdown).toString("base64"), markdownDigest: sha256(firstMarkdown), renderDigest: digest(firstIr as never), createdAt: new Date().toISOString() };
    const firstExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), firstRequest as unknown as JsonObject);
    await expect(base.local.dispatch("eb.report.writer.commit", base.p.host, { ...firstRequest, execution: firstExecution })).resolves.toMatchObject({ reportRevision: 1, status: "qa_running" });
    const firstArtifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    const qaBase = { engagementId: base.p.engagementId, finalReportRevision: 1, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest, artifactRef: firstArtifact.artifactRef, artifactDigest: firstArtifact.artifactDigest };
    const originalQaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), { requestId: "报告QA:原审核", expectedRevision: base.sealed.revision + 1, ...qaBase, qaPrincipalId: "独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) });
    await expect(base.local.dispatch("eb.report.qa.commit", base.p.host, { requestId: "报告QA:原审核", expectedRevision: base.sealed.revision + 1, ...qaBase, qaPrincipalId: "独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef), execution: originalQaExecution })).rejects.toMatchObject({ code: "qa_not_independent" });
    const badQaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), { requestId: "报告QA:未准入", expectedRevision: base.sealed.revision + 1, ...qaBase, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) });
    const failed = await base.local.dispatch("eb.report.qa.commit", base.p.host, { requestId: "报告QA:未准入", expectedRevision: base.sealed.revision + 1, ...qaBase, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef), execution: badQaExecution });
    expect(failed.issues).toContainEqual(expect.objectContaining({ code: "finding_evidence_not_admitted" }));
    const failedState = await base.local.dispatch("eb.finalization.query", base.p.host, { engagementId: base.p.engagementId });
    expect(() => validateContract("ebFinalizationQueryResult", failedState)).not.toThrow();
    expect(failedState).toMatchObject({ phase: "qa_failed", launchGate: "closed" });

    const goodIr = buildIr(base, 2, base.evidence.content_ref, reportRef);
    const markdown = renderAuthorityMarkdown(goodIr as never);
    const writerRequest = { requestId: "报告Writer:非空", expectedRevision: base.sealed.revision + 2, engagementId: base.p.engagementId, ir: goodIr, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(goodIr as never), createdAt: new Date().toISOString() };
    const writerExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), writerRequest as unknown as JsonObject);
    await base.local.dispatch("eb.report.writer.commit", base.p.host, { ...writerRequest, execution: writerExecution });
    const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 2 });
    const qaRequest = { requestId: "报告QA:非空", expectedRevision: base.sealed.revision + 3, engagementId: base.p.engagementId, finalReportRevision: 2, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) };
    const qaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), qaRequest as unknown as JsonObject);
    const qa = await base.local.dispatch("eb.report.qa.commit", base.p.host, { ...qaRequest, execution: qaExecution });
    expect(qa).toMatchObject({ status: "qa_passed", issues: [] });
    await expect(base.local.dispatch("eb.report.publish", base.p.actor, { requestId: "报告发布:旧修订", expectedRevision: base.sealed.revision + 4, engagementId: base.p.engagementId, finalReportRevision: 1, executionGeneration: base.sealed.executionGeneration, artifactRef: firstArtifact.artifactRef, artifactDigest: firstArtifact.artifactDigest, destination: "local_download", publicationId: "publication:旧", publishedAt: new Date().toISOString() })).rejects.toMatchObject({ code: "qa_required" });
    const publication = await base.local.dispatch("eb.report.publish", base.p.actor, { requestId: "报告发布:非空", expectedRevision: base.sealed.revision + 4, engagementId: base.p.engagementId, finalReportRevision: 2, executionGeneration: base.sealed.executionGeneration, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, destination: "local_download", publicationId: "publication:非空", publishedAt: new Date().toISOString() });
    expect(publication).toMatchObject({ destination: "local_download", publishedBy: base.p.actor.id });
    const readRequest = { engagementId: base.p.engagementId, finalReportRevision: 2 };
    await f.closeAndReopen();
    const persisted = await f.dispatch("eb.report.artifact.query", base.p.actor, readRequest);
    expect(persisted).toMatchObject({ reportRevision: 2, status: "published", artifactDigest: sha256(markdown), markdown, byteLength: Buffer.byteLength(markdown), publication });
    expect(await f.dispatch("eb.report.artifact.query", base.p.host, readRequest)).toEqual(persisted);
    expect(await f.dispatch("eb.report.artifact.query", base.p.actor, { engagementId: base.p.engagementId })).toEqual(persisted);
    await expect(f.dispatch("eb.report.artifact.query", { ...base.p.actor, role: "reviewer" }, readRequest)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.report.artifact.query", { ...base.p.actor, engagementId: "其他项目" }, readRequest)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.report.artifact.query", base.p.actor, { ...readRequest, finalReportRevision: 1 })).rejects.toMatchObject({ code: "report_not_published" });
    await f.driver.run("UPDATE eb_finalizations SET selected_report_revision=1 WHERE engagement_id=?", base.p.engagementId);
    expect(await f.dispatch("eb.report.artifact.query", base.p.actor, readRequest)).toEqual(persisted);
    await expect(f.dispatch("eb.report.artifact.query", base.p.actor, { engagementId: base.p.engagementId })).rejects.toMatchObject({ code: "report_not_published" });
    await f.driver.run("UPDATE eb_finalizations SET selected_report_revision=2 WHERE engagement_id=?", base.p.engagementId);
    await f.driver.run("UPDATE eb_report_artifacts SET byte_length=byte_length+1 WHERE engagement_id=? AND report_revision=2", base.p.engagementId);
    await expect(f.dispatch("eb.report.artifact.query", base.p.actor, readRequest)).rejects.toMatchObject({ code: "artifact_integrity_failed" });
    await f.driver.run("UPDATE eb_report_artifacts SET byte_length=byte_length-1 WHERE engagement_id=? AND report_revision=2", base.p.engagementId);
    await f.driver.run("UPDATE eb_report_artifacts SET body_base64=? WHERE engagement_id=? AND report_revision=2", Buffer.from("被篡改的正文").toString("base64"), base.p.engagementId);
    await expect(f.dispatch("eb.report.artifact.query", base.p.actor, readRequest)).rejects.toMatchObject({ code: "artifact_integrity_failed" });
    await f.driver.run("UPDATE eb_report_artifacts SET body_base64=? WHERE engagement_id=? AND report_revision=2", Buffer.from(markdown).toString("base64"), base.p.engagementId);
    const originalGeneration = base.sealed.executionGeneration;
    await f.driver.run("UPDATE eb_engagement_control SET execution_generation=execution_generation+1 WHERE engagement_id=?", base.p.engagementId);
    expect(await f.dispatch("eb.report.artifact.query", base.p.actor, readRequest)).toEqual(persisted);
    await expect(f.dispatch("eb.report.artifact.query", base.p.actor, { engagementId: base.p.engagementId })).rejects.toMatchObject({ code: "report_not_published" });
    await f.driver.run("UPDATE eb_engagement_control SET execution_generation=? WHERE engagement_id=?", originalGeneration, base.p.engagementId);
    const invalidUtf8 = Buffer.from([0xff]), invalidDigest = sha256(invalidUtf8);
    await f.driver.run("UPDATE eb_report_artifacts SET body_base64=?,byte_length=1,artifact_digest=? WHERE engagement_id=? AND report_revision=2", invalidUtf8.toString("base64"), invalidDigest, base.p.engagementId);
    await f.driver.run("UPDATE eb_report_revisions SET artifact_digest=? WHERE engagement_id=? AND report_revision=2", invalidDigest, base.p.engagementId);
    const invalidPublication = { ...publication, artifactDigest: invalidDigest };
    await f.driver.run("UPDATE eb_report_publications SET artifact_digest=?,body=? WHERE engagement_id=? AND report_revision=2", invalidDigest, JSON.stringify(invalidPublication), base.p.engagementId);
    await expect(f.dispatch("eb.report.artifact.query", base.p.actor, readRequest)).rejects.toMatchObject({ code: "artifact_integrity_failed" });
    await f.driver.run("UPDATE eb_report_artifacts SET body_base64=?,byte_length=?,artifact_digest=? WHERE engagement_id=? AND report_revision=2", Buffer.from(markdown).toString("base64"), Buffer.byteLength(markdown), artifact.artifactDigest, base.p.engagementId);
    await f.driver.run("UPDATE eb_report_revisions SET artifact_digest=? WHERE engagement_id=? AND report_revision=2", artifact.artifactDigest, base.p.engagementId);
    await f.driver.run("UPDATE eb_report_publications SET artifact_digest=?,body=? WHERE engagement_id=? AND report_revision=2", artifact.artifactDigest, JSON.stringify(publication), base.p.engagementId);

    const postPublishIr = buildIr(base, 3, base.evidence.content_ref, reportRef);
    const postMarkdown = renderAuthorityMarkdown(postPublishIr as never);
    const postRequest = { requestId: "报告Writer:发布后", expectedRevision: base.sealed.revision + 5, engagementId: base.p.engagementId, ir: postPublishIr, markdownBase64: Buffer.from(postMarkdown).toString("base64"), markdownDigest: sha256(postMarkdown), renderDigest: digest(postPublishIr as never), createdAt: new Date().toISOString() };
    const postExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), postRequest as unknown as JsonObject);
    await expect(base.local.dispatch("eb.report.writer.commit", base.p.host, { ...postRequest, execution: postExecution })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 90_000);

test("空报告引用Finding不能借用其他represented报告通过QA", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    const writerAuth = await authorize(base, "writer"), qaAuth = await authorize(base, "qa", "QA独立审核员");
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const ir = buildIr(base, 1, base.evidence.content_ref, reportRef);
    const orphanFinding = { ...ir.findings[0]!, findingId: "finding:孤立", reportRefs: [], evidenceRefs: ["不存在的证据"], reviewVerdictRefs: ["不存在的审核"], coverageCellRefs: ["不存在的覆盖"] };
    ir.findings.push(orphanFinding);
    ir.summary.findings = 2;
    ir.remediation.push({ findingId: orphanFinding.findingId, priority: "medium", action: "修复。" });
    const markdown = renderAuthorityMarkdown(ir as never);
    const writerRequest = { requestId: "报告Writer:孤立Finding", expectedRevision: base.sealed.revision, engagementId: base.p.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
    const writerExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), writerRequest as unknown as JsonObject);
    await expect(base.local.dispatch("eb.report.writer.commit", base.p.host, { ...writerRequest, execution: writerExecution })).resolves.toMatchObject({ reportRevision: 1, status: "qa_running" });
    const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    const qaRequest = {
      requestId: "报告QA:孤立Finding", expectedRevision: base.sealed.revision + 1, engagementId: base.p.engagementId, finalReportRevision: 1,
      executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员",
      reviewerApprovalId: String(qaAuth.processingAuthorizationRef),
    };
    const qaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), qaRequest as unknown as JsonObject);
    const qa = await base.local.dispatch("eb.report.qa.commit", base.p.host, { ...qaRequest, execution: qaExecution });
    expect(qa.status).toBe("qa_failed");
    expect(qa.issues).toEqual([expect.objectContaining({ code: "finding_asset_mismatch", sourceRefs: ["finding:孤立"] }), expect.objectContaining({ code: "finding_coverage_mismatch", sourceRefs: ["finding:孤立"] }), expect.objectContaining({ code: "finding_report_missing", sourceRefs: ["finding:孤立"] })]);
    const failedRevision = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    expect(failedRevision.status).toBe("qa_failed");
    const storedQa = await f.driver.get("SELECT passed,issues FROM eb_report_qa_records WHERE engagement_id=? AND report_revision=?", base.p.engagementId, 1);
    expect(storedQa.passed).toBe(0);
    expect(JSON.parse(storedQa.issues)).toEqual([expect.objectContaining({ code: "finding_asset_mismatch", sourceRefs: ["finding:孤立"] }), expect.objectContaining({ code: "finding_coverage_mismatch", sourceRefs: ["finding:孤立"] }), expect.objectContaining({ code: "finding_report_missing", sourceRefs: ["finding:孤立"] })]);
    await expect(base.local.dispatch("eb.report.publish", base.p.actor, {
      requestId: "报告发布:孤立Finding", expectedRevision: base.sealed.revision + 2, engagementId: base.p.engagementId, finalReportRevision: 1,
      executionGeneration: base.sealed.executionGeneration, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest,
      destination: "local_download", publicationId: "publication:孤立Finding", publishedAt: new Date().toISOString(),
    })).rejects.toMatchObject({ code: "qa_required" });
  });
}, 90_000);

test("伪零Finding不能掩盖represented report非verified审核", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    const writerAuth = await authorize(base, "writer"), qaAuth = await authorize(base, "qa", "QA独立审核员");
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const sourceIr = buildIr(base, 1, base.evidence.content_ref, reportRef);
    const zeroIr = { ...sourceIr, findings: [], summary: { ...sourceIr.summary, findings: 0 }, remediation: [] };
    const markdown = renderAuthorityMarkdown(zeroIr as never);
    const request = { requestId: "报告Writer:伪零", expectedRevision: base.sealed.revision, engagementId: base.p.engagementId, ir: zeroIr, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(zeroIr as never), createdAt: new Date().toISOString() };
    const execution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), request as unknown as JsonObject);
    await base.local.dispatch("eb.report.writer.commit", base.p.host, { ...request, execution });
    const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    const blocked = { ...base.result, items: [{ itemId: "criterion:1", verdict: "blocked" as const }] };
    await f.driver.run("UPDATE eb_reviewer_executions SET result_body=?,result_digest=? WHERE engagement_id=? AND review_case_id=?", JSON.stringify(blocked), digest(blocked), base.p.engagementId, base.query.reviewCaseId);
    const qaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), {
      requestId: "报告QA:伪零", expectedRevision: base.sealed.revision + 1, engagementId: base.p.engagementId, finalReportRevision: 1,
      executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员",
      reviewerApprovalId: String(qaAuth.processingAuthorizationRef),
    } as unknown as JsonObject);
    const qa = await base.local.dispatch("eb.report.qa.commit", base.p.host, {
      requestId: "报告QA:伪零", expectedRevision: base.sealed.revision + 1, engagementId: base.p.engagementId, finalReportRevision: 1,
      executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员",
      reviewerApprovalId: String(qaAuth.processingAuthorizationRef), execution: qaExecution,
    });
    expect(qa).toMatchObject({ status: "qa_failed" });
    expect(qa.issues).toContainEqual(expect.objectContaining({ code: "represented_report_not_fully_verified" }));
  });
}, 90_000);

test("QA Job授权与请求reviewerApprovalId混用必须拒绝", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    const writerAuth = await authorize(base, "writer");
    const authorizationA = await authorize(base, "qa", "QA独立审核员");
    const authorizationB = await authorize(base, "qa", "QA独立审核员");
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const ir = buildIr(base, 1, base.evidence.content_ref, reportRef);
    const markdown = renderAuthorityMarkdown(ir as never);
    const writerRequest = { requestId: "报告Writer:授权混用", expectedRevision: base.sealed.revision, engagementId: base.p.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
    const writerExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), writerRequest as unknown as JsonObject);
    await base.local.dispatch("eb.report.writer.commit", base.p.host, { ...writerRequest, execution: writerExecution });
    const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    const qaRequest = {
      requestId: "报告QA:授权混用", expectedRevision: base.sealed.revision + 1, engagementId: base.p.engagementId, finalReportRevision: 1,
      executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest,
      artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员",
      reviewerApprovalId: String(authorizationB.processingAuthorizationRef),
    };
    const qaExecution = await job(base.local, "qa", String(authorizationA.processingAuthorizationRef), qaRequest as unknown as JsonObject);
    await expect(base.local.dispatch("eb.report.qa.commit", base.p.host, { ...qaRequest, execution: qaExecution })).rejects.toMatchObject({ code: "qa_not_independent" });
  });
}, 90_000);

async function qaFixture(base: Awaited<ReturnType<typeof sealSuccessfulReview>>, ir: ReturnType<typeof buildIr>) {
  const writerAuth = await authorize(base, "writer"), qaAuth = await authorize(base, "qa", "QA独立审核员");
  const markdown = renderAuthorityMarkdown(ir as never);
  const request = { requestId: uuidv7(), expectedRevision: base.sealed.revision, engagementId: base.p.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
  const execution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), request as unknown as JsonObject);
  await base.local.dispatch("eb.report.writer.commit", base.p.host, { ...request, execution });
  const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
  const qaRequest = { requestId: uuidv7(), expectedRevision: base.sealed.revision + 1, engagementId: base.p.engagementId, finalReportRevision: 1, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) };
  const qaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), qaRequest as unknown as JsonObject);
  const result = await base.local.dispatch("eb.report.qa.commit", base.p.host, { ...qaRequest, execution: qaExecution });
  if (result.status === "qa_failed") {
    expect(await base.local.dispatch("eb.finalization.query", base.p.host, { engagementId: base.p.engagementId })).toMatchObject({ phase: "qa_failed", launchGate: "closed" });
    const stored = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    expect(stored.status).toBe("qa_failed");
    await expect(base.local.dispatch("eb.report.publish", base.p.actor, { requestId: uuidv7(), expectedRevision: base.sealed.revision + 2, engagementId: base.p.engagementId, finalReportRevision: 1, executionGeneration: base.sealed.executionGeneration, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, destination: "local_download", publicationId: uuidv7(), publishedAt: new Date().toISOString() })).rejects.toMatchObject({ code: "qa_required" });
  }
  return result;
}

test("同分派增量历史保留为superseded且最终报告单独通过QA", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f, true);
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    expect(base.manifest.entries.filter(entry => entry.kind === "report").map(entry => [entry.sourceId, entry.inclusion])).toEqual([[`${base.snapshot.reportId}@1`, "superseded"], [reportRef, "included"]]);
    expect(base.manifest.totals.superseded).toBe(1);
    expect(base.manifest.totals.total).toBe(base.manifest.entries.length);
    for (const inclusion of ["included", "superseded", "excluded", "unresolved"] as const) expect(base.manifest.totals[inclusion]).toBe(base.manifest.entries.filter(entry => entry.inclusion === inclusion).length);
    const { snapshotId: _snapshotId, digest: manifestDigest, ...manifestBody } = base.manifest;
    expect(manifestDigest).toBe(digest(manifestBody as unknown as JsonObject));
    expect((await qaFixture(base, buildIr(base, 1, base.evidence.content_ref, reportRef)))).toMatchObject({ status: "qa_passed", issues: [] });
  });
}, 90_000);

for (const scenario of ["不存在资产", "非关联资产", "重复资产", "空覆盖", "不存在覆盖", "非所属覆盖", "空报告来源", "错误范围", "错误计划"] as const) {
  test(`权威QA拒绝${scenario}并持久失败`, async () => {
    await withEbAuthority(async f => {
      const base = await sealSuccessfulReview(f, false, scenario === "非关联资产" || scenario === "非所属覆盖" ? 2 : 1);
      const ir = buildIr(base, 1, base.evidence.content_ref, `${base.snapshot.reportId}@${base.accepted.reportRevision}`);
      const finding = ir.findings[0]!;
      let code = "finding_asset_mismatch";
      if (scenario === "不存在资产") finding.assetRefs = ["不存在资产"];
      if (scenario === "非关联资产") finding.assetRefs = [base.coverage.bindings.find(cell => cell.assetId !== finding.assetRefs[0])!.assetId];
      if (scenario === "非所属覆盖") {
        const other = base.coverage.bindings.find(cell => !base.snapshot.coverageCellRefs.includes(cell.cellId))!;
        finding.coverageCellRefs = [other.cellId];
        finding.assetRefs = [other.assetId];
        code = "finding_coverage_mismatch";
      }
      if (scenario === "重复资产") finding.assetRefs.push(finding.assetRefs[0]!);
      if (scenario === "空覆盖") { finding.coverageCellRefs = []; code = "finding_coverage_mismatch"; }
      if (scenario === "不存在覆盖") { finding.coverageCellRefs = ["不存在覆盖"]; code = "finding_coverage_mismatch"; }
      if (scenario === "空报告来源") { finding.reportRefs = []; code = "finding_report_missing"; }
      if (scenario === "错误范围") { ir.scopeAndAuthorization.scopeRevision = "伪造范围"; code = "scope_revision_mismatch"; }
      if (scenario === "错误计划") { ir.methodology.taskManifestRevision = "伪造计划"; code = "methodology_revision_mismatch"; }
      const result = await qaFixture(base, ir);
      expect(result.status).toBe("qa_failed");
      expect(result.issues).toContainEqual(expect.objectContaining({ code }));
    });
  }, 90_000);
}

async function replaceFixtureManifest(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0], base: Awaited<ReturnType<typeof sealSuccessfulReview>>, manifest: typeof base.manifest) {
  // 受控SQLite来源夹具：重算清单摘要并绑定封板引用，不改生产冻结规则。
  for (const inclusion of ["included", "superseded", "excluded", "unresolved"] as const) manifest.totals[inclusion] = manifest.entries.filter(entry => entry.inclusion === inclusion).length;
  manifest.totals.total = manifest.entries.length;
  const { snapshotId: _snapshotId, digest: _digest, ...manifestBody } = manifest;
  manifest.digest = digest(manifestBody as unknown as JsonObject);
  await f.driver.run("UPDATE eb_source_manifests SET manifest_digest=?,body=? WHERE engagement_id=?", manifest.digest, JSON.stringify(manifest), base.p.engagementId);
  const { digest: _manifestDigest, ...snapshot } = manifest;
  await f.driver.run("UPDATE eb_source_snapshots SET body=? WHERE snapshot_id=?", JSON.stringify(snapshot), manifest.snapshotId);
  await f.driver.run("UPDATE eb_finalizations SET source_manifest_digest=?,body=json_set(body,'$.sourceManifestDigest',?) WHERE engagement_id=?", manifest.digest, manifest.digest, base.p.engagementId);
  base.sealed.sourceManifestDigest = manifest.digest;
  base.manifest = manifest;
}

for (const kind of ["report", "review", "evidence"] as const) for (const inclusion of ["superseded", "excluded", "unresolved"] as const) {
  test(`权威QA拒绝${inclusion}的${kind}支持结论`, async () => {
    await withEbAuthority(async f => {
      const base = await sealSuccessfulReview(f);
      const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
      const manifest = structuredClone(base.manifest);
      const sourceId = kind === "report" ? reportRef : kind === "review" ? base.query.reviewCaseId : base.evidence.content_ref;
      manifest.entries.find(entry => entry.kind === kind && entry.sourceId === sourceId)!.inclusion = inclusion;
      await replaceFixtureManifest(f, base, manifest);
      const ir = buildIr(base, 1, base.evidence.content_ref, reportRef);
      ir.limitations = [...ir.limitations, ...(inclusion === "superseded" ? [] : [`source:${sourceId}:${inclusion}`])].sort();
      const result = await qaFixture(base, ir);
      expect(result.status).toBe("qa_failed");
      const code = kind === "report" ? "represented_report_mismatch" : kind === "review" ? "finding_review_source_mismatch" : "represented_evidence_not_admitted";
      expect(result.issues).toContainEqual(expect.objectContaining({ code }));
    });
  }, 90_000);
}

for (const [section, value] of [["scopeAndAuthorization", {}], ["scopeAndAuthorization", { scopeRevision: " " }], ["methodology", {}], ["methodology", { mode: " ", taskManifestRevision: "计划" }], ["methodology", { mode: "复核" }]] as const) {
  test(`Writer正式schema拒绝非法章节${section}:${JSON.stringify(value)}`, async () => {
    await withEbAuthority(async f => {
      const base = await sealSuccessfulReview(f);
      const sectionValue = "taskManifestRevision" in value ? { ...value, taskManifestRevision: base.manifest.taskManifestRevision } : value;
      const ir = { ...buildIr(base, 1, base.evidence.content_ref, `${base.snapshot.reportId}@${base.accepted.reportRevision}`), [section]: sectionValue };
      const auth = await authorize(base, "writer");
      const markdown = renderAuthorityMarkdown(ir as never);
      const request = { requestId: uuidv7(), expectedRevision: base.sealed.revision, engagementId: base.p.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
      const execution = await job(base.local, "writer", String(auth.processingAuthorizationRef), request as unknown as JsonObject);
      await expect(base.local.dispatch("eb.report.writer.commit", base.p.host, { ...request, execution })).rejects.toMatchObject({ code: "validation_error" });
    });
  }, 90_000);
}

for (const includeIncremental of [false, true]) test(`增量历史不能作为represented且当前final不能遗漏：${includeIncremental}`, async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f, true);
    const reportRef = `${base.snapshot.reportId}@${base.accepted.reportRevision}`;
    const ir = buildIr(base, 1, base.evidence.content_ref, reportRef);
    ir.audit.representedReportRefs = includeIncremental ? [`${base.snapshot.reportId}@1`, reportRef] : [];
    const result = await qaFixture(base, ir);
    expect(result.status).toBe("qa_failed");
    expect(result.issues).toContainEqual(expect.objectContaining({ code: includeIncremental ? "represented_report_mismatch" : "report_omitted" }));
  });
}, 90_000);


test("权威QA拒绝摘要正确但冻结审核revision不匹配", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    const manifest = structuredClone(base.manifest);
    const review = manifest.entries.find(entry => entry.kind === "review" && entry.sourceId === base.query.reviewCaseId)!;
    review.revision = String(Number(review.revision) + 1);
    await replaceFixtureManifest(f, base, manifest);
    const ir = buildIr(base, 1, base.evidence.content_ref, `${base.snapshot.reportId}@${base.accepted.reportRevision}`);
    const qa = await qaFixture(base, ir);
    expect(qa).toMatchObject({ status: "qa_failed", issues: [expect.objectContaining({ code: "finding_review_source_mismatch", sourceRefs: [base.query.reviewCaseId] })] });
  });
}, 90_000);


test("QA行政授权拒绝未登记的审核身份", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    await expect(authorize(base, "qa", "未登记QA主体")).rejects.toMatchObject({ code: "qa_not_independent" });
  });
}, 90_000);

test("verified_blocked 分工的阻断报告允许零Finding通过QA，但禁止产出正式Finding", async () => {
  await withEbAuthority(async f => {
    const ready = await prepareSuccessfulReview(f);
    const { p, local, report, evidence, accepted, query, frozen, snapshot, input, execution } = ready;
    const blockedResult = { ...ready.result, items: [{ itemId: "criterion:1", verdict: "blocked" as const }] };
    await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, execution });
    await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, expectedRevision: 0, result: blockedResult });
    const reviewerStop = await claimEbStop(local, { execution });
    await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
    const manager = await currentEbManager(local);
    const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
    const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
    const proof = await physicalProof(local);
    await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    const assignment = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: query.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "受限于策略脱敏确认阻断" };
    await local.dispatch("eb.assignment.decision.apply", local.host, { engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision, physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation } });
    const updatedAssignment = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
    expect(updatedAssignment.phase).toBe("verified_blocked");
    // 封板要求覆盖闭合：从未分派的单元补零产物取消分派并处置
    await closeCoverageGaps(f, p);
    const planner = await prepareDecisionFor(f, p, "seal_ready");
    const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
    const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    let control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preflight = await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration });
    expect(preflight.residuals).toHaveLength(1);
    const residual = preflight.residuals[0]!;
    await local.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: control.revision,
      kind: residual.kind, subjectId: residual.subjectId, subjectRevision: residual.subjectRevision,
      reason: "确认策略阻断并保留限制说明", evidenceRefs: [evidence.content_ref],
      limitations: ["策略脱敏导致无法校验响应头"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    });
    await completeModelAuditWatermark(f, p);
    control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preflightAfter = await local.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration });
    expect(preflightAfter.blockers).toEqual([]);
    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:阻断报告", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: planner.request.decision.scopeRevision,
      taskManifestRevision: planner.request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: preflightAfter.residualManifestDigest, plannerDecisionRef: plannerReceipt.decisionId,
    });
    const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
    const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision }) as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> };
    const base = { ...ready, result: blockedResult, planner, sealed, manifest, coverage } as unknown as Awaited<ReturnType<typeof sealSuccessfulReview>>;
    const reportRef = `${snapshot.reportId}@${accepted.reportRevision}`;

    // 1) 阻断报告若强行引用为正式 Finding，QA 必须拒绝
    const forgedFindingIr = buildIr(base, 1, evidence.content_ref, reportRef);
    const forgedQa = await qaFixture(base, forgedFindingIr);
    expect(forgedQa.status).toBe("qa_failed");
    expect(forgedQa.issues).toContainEqual(expect.objectContaining({ code: "finding_report_not_fully_verified", sourceRefs: [reportRef] }));

    // 封板瞬间冻结操作员处置的限制说明：来源清单携带、IR 据此派生（F-23）
    expect(manifest.residualLimitations).toEqual(["策略脱敏导致无法校验响应头"]);
    expect(forgedFindingIr.limitations).toContain("策略脱敏导致无法校验响应头");
    // 2) 零 Finding + 保留阻断覆盖与限制说明的新修订必须通过 QA
    const validBlockedIr = { ...buildIr(base, 2, evidence.content_ref, reportRef), findings: [], summary: { ...forgedFindingIr.summary, findings: 0 }, remediation: [] };
    const writerAuth = await authorize(base, "writer");
    const qaAuth = await authorize(base, "qa", "QA独立审核员");
    const markdown = renderAuthorityMarkdown(validBlockedIr as never);
    const writerReq = { requestId: uuidv7(), expectedRevision: sealed.revision + 2, engagementId: p.engagementId, ir: validBlockedIr, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(validBlockedIr as never), createdAt: new Date().toISOString() };
    const writerExec = await job(local, "writer", String(writerAuth.processingAuthorizationRef), writerReq as unknown as JsonObject);
    await local.dispatch("eb.report.writer.commit", p.host, { ...writerReq, execution: writerExec });
    const artifact = await local.dispatch("eb.report.revision.query", p.host, { engagementId: p.engagementId, finalReportRevision: 2 });
    const qaReq = { requestId: uuidv7(), expectedRevision: sealed.revision + 3, engagementId: p.engagementId, finalReportRevision: 2, executionGeneration: sealed.executionGeneration, sourceManifestDigest: sealed.sourceManifestDigest, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) };
    const qaExec = await job(local, "qa", String(qaAuth.processingAuthorizationRef), qaReq as unknown as JsonObject);
    const validQa = await local.dispatch("eb.report.qa.commit", p.host, { ...qaReq, execution: qaExec });
    expect(validQa).toMatchObject({ status: "qa_passed", issues: [] });
  });
}, 90_000);
