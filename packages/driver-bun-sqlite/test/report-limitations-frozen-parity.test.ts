import { expect, test } from "bun:test";
import { deriveFinalReportLimitations, digest, FINAL_REPORT_SCOPE_BOUNDARY_SENTENCE, renderAuthorityMarkdown, uuidv7, validateContract } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import type { JsonObject } from "@taric/schemas";

const sha256 = (value: string | Uint8Array) => `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

// 报告链路夹具（与 ez-buddy-report-publication.test.ts 同款）：verified 审核 + 封板 + 冻结来源清单 + 权威 QA。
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

// residual：封板前插入一个 unknown 动作并由操作员“带限制接受”处置（与 ez-buddy-finalization.test.ts 同款），用于验证封板瞬间的冻结。
async function sealSuccessfulReview(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0], incremental = false, assetCount = 1, residual?: string[]) {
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
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, plannerStop.target, plannerStop.claim);
  await completeModelAuditWatermark(f, p);
  let residualManifestDigest = digest([]);
  let residualActionId: string | null = null;
  if (residual) {
    residualActionId = uuidv7();
    const body = { status: "unknown", host_id: p.host.id };
    await f.driver.run("INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)", residualActionId, String(report.execution.fence.runId), report.execution.fence.generation, "unknown", JSON.stringify(body), new Date().toISOString());
    // 同一对象修订上先存在一条已过期的历史处置（直接写入）：封板冻结必须排除它，只取最新的有效处置
    const superseded = { requestId: `残余请求:过期:${residualActionId}`, engagementId: p.engagementId, subjectId: residualActionId, subjectRevision: digest(body), kind: "action", evidenceRefs: [p.artifact.content_ref], reason: "已过期的历史处置", limitations: ["已被取代的过期处置限制不得冻结。"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: "2026-11-21T00:00:00.000Z" };
    await f.driver.run("INSERT INTO eb_residual_dispositions(disposition_id,engagement_id,subject_id,subject_revision,operator_id,request_id,body) VALUES(?,?,?,?,?,?,?)", uuidv7(), p.engagementId, residualActionId, digest(body), f.operator.id, superseded.requestId, JSON.stringify(superseded));
    const before = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const disposition = await local.dispatch("eb.residual.disposition", f.operator, { requestId: `残余请求:${residualActionId}`, expectedRevision: before.revision, engagementId: p.engagementId, subjectId: residualActionId, subjectRevision: digest(body), kind: "action", evidenceRefs: [ready.evidence.content_ref], reason: "历史动作无法复核，保留未知事实", limitations: residual, approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null });
    expect(disposition).toMatchObject({ originalStatus: "unknown", dispositionStatus: "accepted_with_limitations" });
    residualManifestDigest = digest([{ subjectId: residualActionId, dispositionStatus: "accepted_with_limitations" }]);
    await completeModelAuditWatermark(f, p);
  }
  const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const sealed = await local.dispatch("eb.finalization.seal", p.host, { requestId: "封板请求:非空报告", expectedRevision: control.revision, engagementId: p.engagementId, executionGeneration: control.executionGeneration, scopeRevision: planner.request.decision.scopeRevision, taskManifestRevision: planner.request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0, residualManifestDigest, plannerDecisionRef: plannerReceipt.decisionId });
  const manifest = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: sealed.executionGeneration });
  const coverage = await local.dispatch("eb.coverage.query", p.host, { engagementId: p.engagementId, scopeRevision: planner.request.decision.scopeRevision, planRevision: planner.request.decision.planRevision });
  return { ...ready, planner, sealed, manifest, residualActionId, coverage: coverage as { bindings: Array<{ cellId: string; assetId: string; testItemId: string; status: string }> } };
}

function buildIr(base: Awaited<ReturnType<typeof sealSuccessfulReview>>, revision: number, evidenceRef: string, reportRef: string | null) {
  const bindings = base.coverage.bindings;
  const cell = bindings.find(item => base.snapshot.coverageCellRefs.includes(item.cellId)) ?? bindings[0]!;
  const finding = { findingId: "finding:非空", title: "授权边界内发现", assetRefs: [cell.assetId], category: "authorization", severity: "medium" as const, confidence: "high" as const, impact: "影响。", reproduction: "复现。", evidenceRefs: [evidenceRef], reviewVerdictRefs: [`${base.query.reviewCaseId}@${digest(base.result)}`], reportRefs: reportRef === null ? [] : [reportRef], coverageCellRefs: [cell.cellId], remediation: "修复。", status: "verified" as const };
  return { engagementId: base.p.engagementId, finalReportRevision: revision, sourceManifestDigest: String(base.sealed.sourceManifestDigest), summary: { assets: new Set(bindings.map(item => item.assetId)).size, testItems: new Set(bindings.map(item => item.testItemId)).size, findings: 1, blockers: bindings.filter(item => item.status === "blocked").length }, scopeAndAuthorization: { scopeRevision: base.planner.request.decision.scopeRevision }, methodology: { mode: "权威复核", taskManifestRevision: base.manifest.taskManifestRevision }, coverage: bindings.map(item => ({ coverageCellRef: item.cellId, status: item.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1), findings: [finding], limitations: bindings.filter(item => item.status !== "tested" && item.status !== "not_applicable").map(item => `coverage:${item.cellId}:${item.status}`).sort(), remediation: [{ findingId: finding.findingId, priority: "medium", action: "修复。" }], audit: { reviewedBy: "独立审核员", representedReportRefs: reportRef === null ? [] : [reportRef], sourceReadSeq: base.manifest.sourceReadSeq } };
}

async function job(local: Awaited<ReturnType<typeof sealSuccessfulReview>>["local"], role: "writer" | "qa", authorizationRef: string, request: JsonObject) {
  const command = { version: role === "writer" ? "eb.report.writer-job/3" : "eb.report.qa-job/3", request };
  const ref = await local.dispatch("eb.job.enqueue", local.host, { engagementId: local.engagementId, requestId: `report-${role}:${request.requestId}`, kind: role, input: command, inputDigest: digest(command), processingAuthorizationRef: authorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  return local.dispatch("eb.job.claim", local.host, { engagementId: local.engagementId, jobId: ref.jobId });
}

type Base = Awaited<ReturnType<typeof sealSuccessfulReview>>;

// Writer 提交第 revision 版修订后交权威 QA（与 ez-buddy-report-publication.test.ts 的非空报告路径同款）。
async function qaFixture(base: Base, ir: ReturnType<typeof buildIr>, revision = 1) {
  const writerAuth = await authorize(base, "writer"), qaAuth = await authorize(base, "qa", "QA独立审核员");
  const markdown = renderAuthorityMarkdown(ir as never);
  const writerRequest = { requestId: `报告Writer:冻结限制:${revision}`, expectedRevision: base.sealed.revision + (revision - 1) * 2, engagementId: base.p.engagementId, ir, markdownBase64: Buffer.from(markdown).toString("base64"), markdownDigest: sha256(markdown), renderDigest: digest(ir as never), createdAt: new Date().toISOString() };
  const writerExecution = await job(base.local, "writer", String(writerAuth.processingAuthorizationRef), writerRequest as unknown as JsonObject);
  await base.local.dispatch("eb.report.writer.commit", base.p.host, { ...writerRequest, execution: writerExecution });
  const artifact = await base.local.dispatch("eb.report.revision.query", base.p.host, { engagementId: base.p.engagementId, finalReportRevision: revision });
  const qaRequest = { requestId: `报告QA:冻结限制:${revision}`, expectedRevision: base.sealed.revision + (revision - 1) * 2 + 1, engagementId: base.p.engagementId, finalReportRevision: revision, executionGeneration: base.sealed.executionGeneration, sourceManifestDigest: base.sealed.sourceManifestDigest, artifactRef: artifact.artifactRef, artifactDigest: artifact.artifactDigest, qaPrincipalId: "QA独立审核员", reviewerApprovalId: String(qaAuth.processingAuthorizationRef) };
  const qaExecution = await job(base.local, "qa", String(qaAuth.processingAuthorizationRef), qaRequest as unknown as JsonObject);
  return base.local.dispatch("eb.report.qa.commit", base.p.host, { ...qaRequest, execution: qaExecution }) as Promise<{ status: string; issues: Array<{ code: string; sourceRefs?: string[] }> }>;
}

async function authorize(base: Awaited<ReturnType<typeof sealSuccessfulReview>>, role: "writer" | "qa", subjectPrincipal?: string) {
  return base.local.dispatch("eb.processing.authorize", base.p.actor, { engagementId: base.p.engagementId, requestId: `报告授权:${role}:${uuidv7()}`, roles: [role], sourceRefs: [], expiresAt: "2099-11-21T00:00:00.000Z", budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: digest({ role }), approvalRef: "测试批准模型", ...(subjectPrincipal ? { subjectPrincipal } : {}) });
}

test("封板时冻结 residualLimitations：来源清单携带封板瞬间的有效残余限制，QA 只以冻结清单派生限制说明而不受封板后残余变化影响", async () => {
  await withEbAuthority(async f => {
    const derived = (base: Base) => deriveFinalReportLimitations({ coverage: base.coverage.bindings, sourceManifest: base.manifest, residualLimitations: base.manifest.residualLimitations });
    // A. 封板前“带限制接受”的残余处置 -> 限制在封板瞬间冻结进来源清单（受清单摘要保护），Writer 据此派生并通过权威 QA
    const limited = await sealSuccessfulReview(f, false, 1, ["目标在测试窗口内不可达，未覆盖上传接口。"]);
    // 过期/被取代的处置不进入冻结清单
    expect(limited.manifest.residualLimitations).toEqual(["目标在测试窗口内不可达，未覆盖上传接口。"]);
    expect(await limited.local.dispatch("eb.residual.query", limited.p.host, { engagementId: limited.p.engagementId, subjectId: limited.residualActionId })).toMatchObject({ disposition: expect.objectContaining({ limitations: ["目标在测试窗口内不可达，未覆盖上传接口。"] }) });
    expect(() => validateContract("ebSourceManifest", limited.manifest)).not.toThrow();
    const { snapshotId: _snapshotId, digest: manifestDigest, ...manifestBody } = limited.manifest;
    expect(manifestDigest).toBe(digest(manifestBody as unknown as JsonObject));
    // 漏掉冻结限制的 IR 会被权威 QA 拒绝（Writer 与 QA 共用同一派生规则）
    const omitted = buildIr(limited, 1, limited.evidence.content_ref, `${limited.snapshot.reportId}@${limited.accepted.reportRevision}`);
    omitted.limitations = [FINAL_REPORT_SCOPE_BOUNDARY_SENTENCE];
    expect(await qaFixture(limited, omitted)).toMatchObject({ status: "qa_failed", issues: [expect.objectContaining({ code: "limitation_mismatch", sourceRefs: ["limitations"] })] });
    // 封板后该处置过期（模拟 prepareReportInputs 与 authoritativeQa 之间到期）：冻结清单不变，QA 仍按冻结清单通过
    await f.driver.run("UPDATE eb_residual_dispositions SET body=json_set(body,'$.expiresAt','2026-11-21T00:00:00.000Z') WHERE engagement_id=? AND subject_id=?", limited.p.engagementId, limited.residualActionId);
    const limitedControl = await limited.local.dispatch("eb.authority.query", limited.p.host, { engagementId: limited.p.engagementId });
    // 活的残余状态已把该对象视为未处置（有效处置为空）：若按活状态派生，限制会消失并与冻结清单不一致
    expect((await limited.local.dispatch("eb.finalization.preflight", limited.p.host, { engagementId: limited.p.engagementId, expectedRevision: limitedControl.revision, executionGeneration: limited.sealed.executionGeneration })).residuals).toEqual([expect.objectContaining({ subjectId: limited.residualActionId, disposition: null, dispositionStatus: "not_disposed" })]);
    const limitedIr = buildIr(limited, 2, limited.evidence.content_ref, `${limited.snapshot.reportId}@${limited.accepted.reportRevision}`);
    limitedIr.limitations = derived(limited);
    // 被处置的残余动作本身也是来源清单里一条“已排除”来源：以干净中文句（而非裸 source: 键）与冻结限制一并进入报告
    expect(limitedIr.limitations).toEqual([`来源 ${limited.residualActionId} 已排除（操作员保留未知事实并披露限制），其观察记录不构成本报告的结论。`, "目标在测试窗口内不可达，未覆盖上传接口。"]);
    expect(await qaFixture(limited, limitedIr, 2)).toMatchObject({ status: "qa_passed", issues: [] });
  });
}, 120_000);

test("封板后残余变化不影响报告：干净封板冻结为空数组，封板后新增的带限制处置既不进入冻结清单也不能写进 IR", async () => {
  await withEbAuthority(async f => {
    const derived = (base: Base) => deriveFinalReportLimitations({ coverage: base.coverage.bindings, sourceManifest: base.manifest, residualLimitations: base.manifest.residualLimitations });
    const clean = await sealSuccessfulReview(f);
    expect(clean.manifest.residualLimitations).toEqual([]);
    expect(() => validateContract("ebSourceManifest", clean.manifest)).not.toThrow();
    // 封板后新增“带限制接受”的残余处置：活的残余状态已带限制，但冻结清单不变，QA 仍以冻结清单为准
    const actionId = uuidv7();
    const body = { status: "unknown", host_id: clean.p.host.id };
    await f.driver.run("INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)", actionId, String(clean.report.execution.fence.runId), clean.report.execution.fence.generation, "unknown", JSON.stringify(body), new Date().toISOString());
    const before = await clean.local.dispatch("eb.authority.query", clean.p.host, { engagementId: clean.p.engagementId });
    await clean.local.dispatch("eb.residual.disposition", f.operator, { requestId: `残余请求:${actionId}`, expectedRevision: before.revision, engagementId: clean.p.engagementId, subjectId: actionId, subjectRevision: digest(body), kind: "action", evidenceRefs: [clean.evidence.content_ref], reason: "封板后新增的未知事实", limitations: ["封板后新增限制不得进入已冻结报告。"], approvedPolicyDigest: String(clean.p.scope.scope.digest), expiresAt: null });
    expect(await clean.local.dispatch("eb.residual.query", clean.p.host, { engagementId: clean.p.engagementId, subjectId: actionId })).toMatchObject({ subjectId: actionId, dispositionStatus: "accepted_with_limitations" });
    // 把封板后的活限制写进 IR 被拒绝；只按冻结清单派生的 IR 通过
    const polluted = buildIr(clean, 1, clean.evidence.content_ref, `${clean.snapshot.reportId}@${clean.accepted.reportRevision}`);
    polluted.limitations = [FINAL_REPORT_SCOPE_BOUNDARY_SENTENCE, "封板后新增限制不得进入已冻结报告。"];
    expect(await qaFixture(clean, polluted)).toMatchObject({ status: "qa_failed", issues: [expect.objectContaining({ code: "limitation_mismatch", sourceRefs: ["limitations"] })] });
    const cleanIr = buildIr(clean, 2, clean.evidence.content_ref, `${clean.snapshot.reportId}@${clean.accepted.reportRevision}`);
    cleanIr.limitations = derived(clean);
    expect(cleanIr.limitations).toEqual([FINAL_REPORT_SCOPE_BOUNDARY_SENTENCE]);
    expect(await qaFixture(clean, cleanIr, 2)).toMatchObject({ status: "qa_passed", issues: [] });
  });
}, 120_000);

test("deriveFinalReportLimitations：冻结残余限制并入、非 lead 排除候选写成干净中文句（无裸 source: 键）、已归并 lead 不入限制、空时给范围边界兜底句", () => {
  const coverage = [
    { cellId: "cell-1", assetId: "asset-1", testItemId: "item-1", status: "tested" },
    { cellId: "cell-2", assetId: "asset-1", testItemId: "item-1", status: "blocked" },
  ];
  const entry = (sourceId: string, inclusion: string, reason: string) => ({ sourceId, kind: "candidate", revision: "1", contentDigest: `sha256:${"a".repeat(64)}`, coverageCellRefs: [], inclusion, reason, evidenceRefs: [] });
  const sourceManifest = {
    snapshotId: "snap", engagementId: "eng", executionGeneration: 1, scopeRevision: "scope-1", taskManifestRevision: "plan-1", sourceReadSeq: 1,
    watermarks: {}, totals: { total: 3, included: 0, excluded: 3, unresolved: 0, superseded: 0 }, digest: `sha256:${"b".repeat(64)}`,
    // 已归并（dismissed）的 lead 不进入限制；未解决的 lead 不是归并线索，仍以说明句进入限制
    entries: [entry("source:observer:board-1", "excluded", "观察未经独立复核"), entry("lead:01900000-0000-7000-8000-000000000001", "excluded", "dismissed"), entry("lead:01900000-0000-7000-8000-000000000002", "unresolved", "线索未消化"), entry("source:tool:run-2", "unresolved", "回执缺失")],
  };
  const derived = deriveFinalReportLimitations({ coverage, sourceManifest, residualLimitations: ["目标在测试窗口内不可达，未覆盖上传接口。", ""] });
  expect(derived).toEqual([
    "coverage:cell-2:blocked",
    "来源 lead:01900000-0000-7000-8000-000000000002 未解决（线索未消化），相关事实需人工复核后方可采信。",
    "来源 source:observer:board-1 已排除（观察未经独立复核），其观察记录不构成本报告的结论。",
    "来源 source:tool:run-2 未解决（回执缺失），相关事实需人工复核后方可采信。",
    "目标在测试窗口内不可达，未覆盖上传接口。",
  ]);
  // 无裸 source:<id>:<inclusion> 键，且不静默吞掉被排除的观察候选
  expect(derived.some(line => /^source:.*:(excluded|unresolved)$/.test(line))).toBe(false);
  // 空输入 -> 确定性的范围边界兜底句（与 authoritativeQa 一致）
  const clean = { ...sourceManifest, entries: [], totals: { total: 0, included: 0, excluded: 0, unresolved: 0, superseded: 0 } };
  expect(deriveFinalReportLimitations({ coverage: coverage.filter(cell => cell.status === "tested"), sourceManifest: clean, residualLimitations: [] })).toEqual(["本报告结论仅适用于冻结范围与任务清单，不构成对范围外资产、时间窗口或未授权操作的任何断言。"]);
  // 确定性：输入顺序无关
  expect(deriveFinalReportLimitations({ coverage: [...coverage].reverse(), sourceManifest: { ...sourceManifest, entries: [...sourceManifest.entries].reverse() }, residualLimitations: ["", "目标在测试窗口内不可达，未覆盖上传接口。"] })).toEqual(derived);
});
