import { expect, test } from "bun:test";
import { digest, renderAuthorityMarkdown, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import type { JsonObject } from "@taric/schemas";

const sha256 = (value: string | Uint8Array) => `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 131072, maxInputTokensPerShard: 12000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function prepareSuccessfulReview(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM) });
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
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, { ...fields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) });
  const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, query)).currentSnapshot!;
  const authorization = await local.dispatch("eb.processing.authorize", f.operator, { engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref], expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest });
  const input = { version: "eb.reviewer.execution/1", executionId: `reviewer:${uuidv7()}`, reviewCaseId: query.reviewCaseId, shardId: `${assignment.assignmentId}:r1:shard-1`, assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员", snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash, reportRevision: accepted.reportRevision, sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, itemIds: ["criterion:1"], leaseExpiresAt: new Date(Date.now() + 300_000).toISOString() } as Record<string, unknown>;
  const { requestDigest: _digest, ...intentBody } = input;
  input.requestDigest = digest(intentBody);
  const job = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: digest(input), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const execution = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: job.jobId });
  const result = { version: 1, shardId: input.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: input.reviewerPrincipal, reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence, attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, items: [{ itemId: "criterion:1", verdict: "verified" as const }] };
  return { p, local, report, evidence, accepted, query, frozen, snapshot, input, execution, result };
}

async function sealSuccessfulReview(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const ready = await prepareSuccessfulReview(f);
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
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, plannerStop.target, plannerStop.claim);
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const sealed = await local.dispatch("eb.finalization.seal", p.host, { requestId: "封板请求:非空报告", expectedRevision: control.revision, engagementId: p.engagementId, executionGeneration: control.executionGeneration, scopeRevision: planner.request.decision.scopeRevision, taskManifestRevision: planner.request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0, residualManifestDigest: digest([]), plannerDecisionRef: plannerReceipt.decisionId });
  const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
  const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision });
  return { ...ready, planner, sealed, manifest, coverage: coverage as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> } };
}

function buildIr(base: Awaited<ReturnType<typeof sealSuccessfulReview>>, revision: number, evidenceRef: string, reportRef: string | null) {
  const bindings = base.coverage.bindings;
  const cell = bindings.find(item => base.snapshot.coverageCellRefs.includes(item.cellId)) ?? bindings[0]!;
  const finding = { findingId: "finding:非空", title: "授权边界内发现", assetRefs: [cell.assetId], category: "authorization", severity: "medium" as const, confidence: "high" as const, impact: "影响。", reproduction: "复现。", evidenceRefs: [evidenceRef], reviewVerdictRefs: [`${base.query.reviewCaseId}@${digest(base.result)}`], reportRefs: reportRef === null ? [] : [reportRef], coverageCellRefs: [cell.cellId], remediation: "修复。", status: "verified" as const };
  return { engagementId: base.p.engagementId, finalReportRevision: revision, sourceManifestDigest: String(base.sealed.sourceManifestDigest), summary: { assets: new Set(bindings.map(item => item.assetId)).size, testItems: new Set(bindings.map(item => item.testItemId)).size, findings: 1, blockers: bindings.filter(item => item.status === "blocked").length }, scopeAndAuthorization: { scopeRevision: base.planner.request.decision.scopeRevision }, methodology: { mode: "权威复核" }, coverage: bindings.map(item => ({ coverageCellRef: item.cellId, status: item.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1), findings: [finding], limitations: bindings.filter(item => item.status !== "tested" && item.status !== "not_applicable").map(item => `coverage:${item.cellId}:${item.status}`).sort(), remediation: [{ findingId: finding.findingId, priority: "medium", action: "修复。" }], audit: { reviewedBy: "独立审核员", representedReportRefs: reportRef === null ? [] : [reportRef], sourceReadSeq: base.manifest.sourceReadSeq } };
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
    expect(qa.issues).toEqual([expect.objectContaining({ code: "finding_report_missing", sourceRefs: ["finding:孤立"] })]);
    const failedRevision = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: 1 });
    expect(failedRevision.status).toBe("qa_failed");
    const storedQa = await f.driver.get("SELECT passed,issues FROM eb_report_qa_records WHERE engagement_id=? AND report_revision=?", base.p.engagementId, 1);
    expect(storedQa.passed).toBe(0);
    expect(JSON.parse(storedQa.issues)).toEqual([expect.objectContaining({ code: "finding_report_missing", sourceRefs: ["finding:孤立"] })]);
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
