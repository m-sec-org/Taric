import { expect, test } from "bun:test";
import { digest, renderAuthorityMarkdown, uuidv7, validateContract } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

const sha256 = (value: string | Uint8Array) => `sha256:${new Bun.CryptoHasher("sha256").update(value).digest("hex")}`;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

// 报告链路夹具（与 ez-buddy-report-publication.test.ts 同款）：verified 审核 + 封板 + 冻结来源清单。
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
  const planner = await prepareDecisionFor(f, p, "seal_ready");
  const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
  const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
  await ackEbEffect(local, plannerStop.target, plannerStop.claim);
  await completeModelAuditWatermark(f, p);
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
  return { engagementId: base.p.engagementId, finalReportRevision: revision, sourceManifestDigest: String(base.sealed.sourceManifestDigest), summary: { assets: new Set(bindings.map(item => item.assetId)).size, testItems: new Set(bindings.map(item => item.testItemId)).size, findings: 1, blockers: bindings.filter(item => item.status === "blocked").length }, scopeAndAuthorization: { scopeRevision: base.planner.request.decision.scopeRevision }, methodology: { mode: "权威复核", taskManifestRevision: base.manifest.taskManifestRevision }, coverage: bindings.map(item => ({ coverageCellRef: item.cellId, status: item.status })).sort((a, b) => a.coverageCellRef < b.coverageCellRef ? -1 : 1), findings: [finding], limitations: bindings.filter(item => item.status !== "tested" && item.status !== "not_applicable").map(item => `coverage:${item.cellId}:${item.status}`).sort(), remediation: [{ findingId: finding.findingId, priority: "medium", action: "修复。" }], audit: { reviewedBy: "独立审核员", representedReportRefs: reportRef === null ? [] : [reportRef], sourceReadSeq: base.manifest.sourceReadSeq } };
}

test("prepareReportInputs 按 tool_binding 精确路径从 action_intents 提取 httpEvidenceMetadata（finalUrl + body.artifactRef，主参数取自 URL 查询串）", async () => {
  await withEbAuthority(async f => {
    const base = await sealSuccessfulReview(f);
    const evidenceRef = base.evidence.content_ref;
    const runId = String(base.report.execution.fence.runId);
    const now = new Date().toISOString();
    const intent = (toolBinding: JsonObject, extra: Record<string, unknown> = {}) => JSON.stringify({ action_id: uuidv7(), run_id: runId, generation: 1, mode: "authorized_autonomous", target: "http://127.0.0.1/", method: "GET", status: "executed", ...extra, tool_binding: toolBinding });
    // 真实回执：receipt.result.finalUrl + receipt.result.body.artifactRef
    await f.driver.run("INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)", uuidv7(), runId, 1, "executed",
      intent({ jobId: String(base.report.execution.jobId), permit: { scopeInput: { target: "http://127.0.0.1/?z=1&a=2", method: "GET" } }, receipt: { result: { finalUrl: "http://127.0.0.1/api//users/?userId=99&tab=1", body: { artifactRef: evidenceRef } } } }), now);
    // 无回执的许可：回落 permit.scopeInput.target；artifactRef 来自 permit.resultRef 不存在 -> 不产出元数据（必须有 body.artifactRef）
    await f.driver.run("INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)", uuidv7(), runId, 1, "authorized",
      intent({ jobId: String(base.report.execution.jobId), permit: { scopeInput: { target: "http://127.0.0.1/only-permit", method: "GET" } } }), now);

    const control = await f.dispatch("eb.authority.query", base.p.host, { engagementId: base.p.engagementId });
    const inputs = await f.dispatch("eb.report.inputs.query", base.p.host, { engagementId: base.p.engagementId, executionGeneration: control.executionGeneration, sourceManifestDigest: String(base.sealed.sourceManifestDigest) });
    expect(inputs.httpEvidenceMetadata).toEqual({ [evidenceRef]: { endpointPath: "http://127.0.0.1/api//users/?userId=99&tab=1", primaryParam: "tab" } });
    expect(() => validateContract("ebReportInputs", inputs)).not.toThrow();
  });
});

test("renderAuthorityMarkdown 渲染统一可读格式：根因分组概览只读视图、内联资产/测试项标签与默认限制兜底，排序比较器相等时返回 0", () => {
  const bindings = [{ cellId: "cell-1", assetId: "asset-1", testItemId: "item-1", status: "tested" }, { cellId: "cell-2", assetId: "asset-1", testItemId: "item-1", status: "tested" }];
  const ir = {
    engagementId: "01900000-0000-7000-8000-0000000000a1", finalReportRevision: 1, sourceManifestDigest: "sha256:" + "a".repeat(64),
    summary: { assets: 1, testItems: 1, findings: 2, blockers: 0 },
    scopeAndAuthorization: { scopeRevision: "scope-1" }, methodology: { mode: "授权范围内的冻结报告与独立审核聚合", taskManifestRevision: "plan-1" },
    coverage: [
      { coverageCellRef: "cell-1", sourceRefs: ["report:1@1"], status: "tested", assetId: "asset-1", assetTarget: "https://example.test", testItemId: "item-1", testItemLabel: "读取" },
      { coverageCellRef: "cell-2", sourceRefs: ["report:1@1"], status: "tested", assetId: "asset-1", assetTarget: "https://example.test", testItemId: "item-1", testItemLabel: "读取" },
    ],
    findings: [
      { findingId: "finding:r:1:2", title: "B", assetRefs: ["asset-1"], category: "authorization", severity: "high", confidence: "high", impact: "i", reproduction: "p", evidenceRefs: ["e2"], reviewVerdictRefs: ["v"], reportRefs: ["report:1@1"], coverageCellRefs: ["cell-1"], status: "verified" },
      { findingId: "finding:r:1:1", title: "A", assetRefs: ["asset-1"], category: "authorization", severity: "medium", confidence: "high", impact: "i", reproduction: "p", evidenceRefs: ["e1"], reviewVerdictRefs: ["v"], reportRefs: ["report:1@1"], coverageCellRefs: ["cell-2"], status: "verified" },
    ],
    limitations: [],
    remediation: [{ findingId: "finding:r:1:1", priority: "medium", action: "fix" }, { findingId: "finding:r:1:2", priority: "high", action: "fix" }],
    audit: { reviewedBy: "reviewer-1", representedReportRefs: ["report:1@1"], sourceReadSeq: 1, sourceTotals: {}, executionGeneration: 1, rootCauseGroups: [{ groupKey: 'http:["asset-1","/",null,"authorization"]', assetRef: "asset-1", endpointPath: "/", primaryParam: null, category: "authorization", findingIds: ["finding:r:1:1", "finding:r:1:2"], severities: ["high", "medium"], reviewVerdictRefs: ["v"] }], consolidatedLeadRefs: ["lead:1"] },
  };
  const markdown = renderAuthorityMarkdown(ir as never);
  // 根因分组概览：只读视图，保留两条发现的引用而不合并 Finding 正文
  expect(markdown).toContain("### 根因分组概览（只读视图）");
  expect(markdown).toContain('发现=["finding:r:1:1","finding:r:1:2"]');
  expect(markdown).toContain("端点=/；参数=无主参数；类别=authorization");
  // Finding 原文 100% 保留且按 findingId 排序
  expect(markdown.indexOf("### finding:r:1:1 A")).toBeLessThan(markdown.indexOf("### finding:r:1:2 B"));
  // 可读格式：资产引用内联 URL，覆盖行内联资产/测试项标签
  expect(markdown).toContain("- 资产：[\"https://example.test (asset-1)\"]");
  expect(markdown).toContain("- cell-1（https://example.test / 读取）：tested；来源=[\"report:1@1\"]");
  // 无限制时给出默认中文兜底，并单列已归并线索
  expect(markdown).toContain("- 本次授权范围内未记录额外阻断或未覆盖限制事项。");
  expect(markdown).toContain("- 已归并线索（仅审计追踪）：");
  // 同键修复建议/覆盖排序稳定（比较器相等返回 0，不交换等价元素）
  const again = renderAuthorityMarkdown(ir as never);
  expect(again).toBe(markdown);
  expect(markdown.endsWith("```\n")).toBe(true);
});
