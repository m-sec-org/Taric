import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, createHash } from "node:crypto";
import { AuthorityStore, EZ_DEFAULT_TENANT_ID, createCoreService, createPrincipal, tenantSessionRoot, uuidv7, digest } from "../../dist/index.js";

export const approvedBuildDigest = "sha256:dcc87e5dbd822de845876e7f096548e2aecd538a971c881af172b64cad7cca28";
const receiptKey = Buffer.from("测试监管密钥仅用于受控夹具三十二字节");
const canonical = (value) => value === null || typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
export function signedReceipt(context, overrides = {}) {
  const receipt = { supervisorIncarnation: "主机一:启动一:监管一", inventoryDigest: `sha256:${createHash("sha256").update("[]").digest("hex")}`, observedAt: new Date().toISOString(), unresolvedIds: [], ...overrides };
  const payload = { protocol: "ez-buddy-lifecycle/1", operation: "eb.authority.ready", engagementId: context.engagementId, managerEpoch: context.managerEpoch, expectedRevision: context.expectedRevision, receipt };
  return { ...receipt, signature: createHmac("sha256", receiptKey).update(canonical(payload)).digest("hex") };
}
export async function withEbAuthority(callback, configOverrides = {}, initialDatabase) {
  const { BunSqliteAuthorityDriver } = await import("../../../driver-bun-sqlite/dist/index.js");
  const directory = await mkdtemp(join(tmpdir(), "taric-eb-"));
  const filename = join(directory, "authority.sqlite");
  if (initialDatabase) await writeFile(filename, initialDatabase);
  const config = { approvedBuildDigests: [approvedBuildDigest], reconciliationKey: receiptKey, approvalVersion: "测试批准一", approvedQaReviewerIds: ["QA独立审核员"], approvedProviders: [{ approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required", rates: { inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 2000000, cacheReadMicrosPerMillion: 1000000, cacheWriteMicrosPerMillion: 1000000 } }], ...configOverrides };
  const services = [];
  let failurePoint;
  let clockOverride;
  const open = async () => {
    const driver = new BunSqliteAuthorityDriver(filename);
    const actualNow = driver.now.bind(driver);
    driver.now = async () => clockOverride ?? actualNow();
    const store = new AuthorityStore(driver);
    const service = await createCoreService(store, join(directory, "content"), config, { fault(point) { if (failurePoint === point) { failurePoint = undefined; throw new Error("报告事务测试中断"); } } });
    services.push(service);
    return { service, store, driver };
  };
  let current = await open();
  const operator = createPrincipal("operator", "测试操作员");
  const initialized = await current.service.dispatch("engagement.init", operator, { scope: { allowed_targets: ["https://example.invalid"], excluded_targets: [], rules_of_engagement_ref: "roe:测试授权" } });
  if (!initialized.ok) throw new Error(JSON.stringify(initialized));
  const engagementId = initialized.data.id;
  const host = createPrincipal("host", "主机一", engagementId, ["provider_request", "provider_settle", "provider_read"]);
  const invoke = async (service, operation, principal, request) => {
    const response = await service.dispatch(operation, principal, request);
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.data;
  };
  const f = { engagementId, operator, host, configuration: config, setClock(iso) { clockOverride = iso; }, injectFailure(point) { failurePoint = point; }, contentRoot: join(directory, "content"),
    // Artifact 会话根：<contentRoot>/<缺省租户>/<engagementId>/<segments...>（artifact.session.bind 断言此前缀）
    // 以方法形式读取 this.engagementId：测试常用 { ...f, engagementId: other } 派生夹具，必须按调用对象的 engagement 解析
    sessionRoot(...segments) { return tenantSessionRoot(join(directory, "content"), EZ_DEFAULT_TENANT_ID, this.engagementId, ...segments); },
    // 其它项目的会话根（多项目夹具）
    engagementSessionRoot: (otherEngagementId, ...segments) => tenantSessionRoot(join(directory, "content"), EZ_DEFAULT_TENANT_ID, otherEngagementId, ...segments),
    get store() { return current.store; }, get driver() { return current.driver; },
    dispatch: (operation, principal, request) => invoke(current.service, operation, principal, request),
    async closeAndReopen() { await current.service.close(); services.splice(services.indexOf(current.service), 1); current = await open(); },
    async secondConnection() { const second = await open(); return { ...second, dispatch: (operation, principal, request) => invoke(second.service, operation, principal, request) }; },
    activation: (overrides = {}) => ({ engagementId, requestId: "激活一", expectedRevision: 0, supervisorIncarnation: "主机一:启动一:监管一", recoveryIncarnation: "恢复一", approvedBuildDigest, ...overrides }),
  };
  try { return await callback(f); }
  finally { for (const service of services.reverse()) await service.close(); await rm(directory, { recursive: true, force: true }); }
}

export async function completeEbRecovery(f, engagementId = f.engagementId, host = f.host) {
  let page = await f.dispatch("eb.manager.recovery.query", host, { engagementId, limit: 100 });
  while (page.cursor) page = await f.dispatch("eb.manager.recovery.query", host, { engagementId, limit: 100, cursor: page.cursor });
  if (page.completeness !== "complete") throw new Error("测试恢复快照没有耗尽");
  return page;
}
export async function readyEbAuthority(f) {
  const current = await f.driver.get("SELECT * FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
  if (current?.launch_gate === "open") return { revision: current.revision, managerEpoch: current.manager_epoch };
  const activated = await f.dispatch("eb.authority.activate", f.host, f.activation());
  await completeEbRecovery(f);
  const context = { engagementId: f.engagementId, managerEpoch: activated.managerEpoch, expectedRevision: activated.revision };
  return f.dispatch("eb.authority.ready", f.host, { ...context, requestId: "盘点一", reconciliationReceipt: signedReceipt(context) });
}
export const ebDigest = digest;
export async function enqueueEbJob(f, kind, input) {
  await readyEbAuthority(f);
  const { processingAuthorizationRef } = await f.dispatch("eb.processing.authorize", f.operator, {
    engagementId: f.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [],
    expiresAt: new Date(Date.now() + 3600000).toISOString(), budget: { tokens: 1000 }, policyDigest: ebDigest({ policy: "固定处理" }),
  });
  return f.dispatch("eb.job.enqueue", f.host, { engagementId: f.engagementId, requestId: uuidv7(), kind, input, inputDigest: ebDigest(input), processingAuthorizationRef, budget: { tokens: 1000 } });
}
export async function uploadEbArtifact(f, sessionId, text, principal = f.host, extra = {}) {
  const bytes = Buffer.from(text);
  const contentHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const { category, history_content_class, mediaType = "text/plain", chunkBytes = 64 * 1024 * 1024, ...fence } = extra;
  const common = { engagement_id: f.engagementId, session_id: sessionId, ...fence };
  const begun = await f.dispatch("artifact.store.begin", principal, { ...common, ...(category ? { category } : {}), ...(history_content_class ? { history_content_class } : {}), payload_kind: "text", media_type: mediaType, expected_bytes: bytes.length, expected_hash: contentHash });
  let ordinal = 0;
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const chunk = bytes.subarray(offset, offset + chunkBytes);
    await f.dispatch("artifact.store.append", principal, { ...common, upload_id: begun.upload_id, ordinal: ordinal++, data: chunk.toString("base64"), chunk_hash: `sha256:${createHash("sha256").update(chunk).digest("hex")}` });
  }
  return f.dispatch("artifact.store.commit", principal, { ...common, upload_id: begun.upload_id, total_bytes: bytes.length, chunk_count: ordinal, content_hash: contentHash });
}
export async function createEbScope(f) {
  await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: "授权正文", root: f.sessionRoot("授权正文"), mode: "host-session" });
  const roe = await uploadEbArtifact(f, "授权正文", "仅允许测试回环目标的正式授权正文");
  const engagement = await f.store.get(f.engagementId);
  const scope = await f.store.get(engagement.scope_ref);
  const approved = await f.dispatch("scope.revise", f.operator, {
    engagement_id: f.engagementId, scope_id: scope.id, expected_version: scope.version,
    policy: { allowed_targets: ["127.0.0.1"], excluded_targets: [], protocols: ["http"], ports: [{ from: 80, to: 80 }], methods: ["GET"], dns: { require_pinned_addresses: true, reject_private_addresses: false, max_addresses: 1 }, redirects: { max_hops: 0, same_scope_only: true }, valid_from: new Date(Date.now()-60000).toISOString(), valid_until: new Date(Date.now()+3600000).toISOString() },
    roe_artifact_ref: roe.content_ref, roe_artifact_version: roe.version, idempotency_key: uuidv7(),
  });
  return { ...approved, roe };
}
export async function createEbAssignment(f, { acceptanceCriteria = ["只访问回环目标"], manifestPatch = {}, ...patch } = {}) {
  const control = await readyEbAuthority(f);
  const { revision, roe } = await createEbScope(f);
  const resource = await f.store.createRecord({ engagement_id: f.engagementId, kind: "resource", asset_type: "endpoint", identity: { origin: "http://127.0.0.1", path: "/" }, revision: 1 }, "L2");
  const dimension = { resource_ref: resource.id, test_category: "授权检查", conditions: [] };
  const manifest = await f.dispatch("coverage.manifest.commit", f.operator, { engagement_id: f.engagementId, scope_revision_ref: revision.id, policy_digest: revision.policy_digest, expected_cells: [dimension], idempotency_key: uuidv7() });
  const cell = await f.dispatch("coverage.record", f.host, { engagement_id: f.engagementId, ...dimension, scope_revision_ref: revision.id, policy_digest: revision.policy_digest, status: "not_tested", limitations: [], expected_version: 0, idempotency_key: uuidv7() });
  const request = { engagementId: f.engagementId, requestId: uuidv7(), expectedRevision: control.revision, taskManifest: { title: "回环任务", objective: "验证授权范围", acceptanceCriteria, coverageManifestRef: manifest.id, coverageCellRefs: [cell.id], credentialRefs: [], sourceRefs: [roe.content_ref], ...manifestPatch }, scopeRevision: revision.id, deadlineAt: new Date(Date.now()+600000).toISOString(), budget: { tokens: 1000 }, ...patch };
  const assignment = await f.dispatch("eb.assignment.create", f.host, request);
  return { ...assignment, request, scopeRevision: revision, source: roe, cell };
}

const contractExecution = () => {
  const workItemId = uuidv7();
  return { jobId: uuidv7(), workItemId, fence: { workItemId, runId: uuidv7(), attemptId: uuidv7(), generation: 1, owner: "主机一", managerEpoch: 1 }, input: { reportId: "报告一" } };
};
const contractReportContent = () => ({ engagementId: uuidv7(), requestId: "报告一", expectedRevision: 3, assignmentId: uuidv7(), fence: contractExecution().fence, reportId: uuidv7(), submissionKind: "final", reportBytesBase64: "5oql5ZGK", checklistResults: [{ itemId: "criterion:1", conclusion: "声明已完成", evidenceRefs: [] }], evidenceRefs: [{ ref: "尚待归档", hash: null }], historyWatermark: { sessionId: "报告会话", branchId: "main", throughSequence: 3 } });
export const ebJobContractFixtures = {
  ebChecklistResult: () => contractReportContent().checklistResults[0],
  ebEvidenceDeclaration: () => contractReportContent().evidenceRefs[0],
  ebReportHistoryWatermark: () => contractReportContent().historyWatermark,
  ebReportContent: contractReportContent,
  ebReportAcceptRequest: () => { const { reportBytesBase64, ...fields } = contractReportContent(); return { ...fields, reportArtifactRef: `${uuidv7()}@v1`, payloadHash: `sha256:${"a".repeat(64)}` }; },
  ebReportAcceptResult: () => ({ status: "REPORT_ACCEPTED", reportRevision: 1, phase: "awaiting_evidence", reviewCaseId: uuidv7(), stopEffectId: uuidv7() }),
  ebReportQueryRequest: () => ({ engagementId: uuidv7(), requestId: "报告一" }),
  ebReviewFreezeRequest: () => ({ engagementId: uuidv7(), requestId: "冻结一", reviewCaseId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: { sessionId: "报告会话", branchId: "main", throughSequence: 0 } }),
  ebReviewFreezeResult: () => ({ reviewCaseId: uuidv7(), phase: "awaiting_audit", snapshotRevision: 1, snapshotHash: `sha256:${"a".repeat(64)}` }),
  ebReviewQueryRequest: () => ({ engagementId: uuidv7(), reviewCaseId: uuidv7() }),
  ebReviewQueryResult: () => ({ reviewCaseId: uuidv7(), phase: "awaiting_evidence", currentSnapshot: null }),
  ebReviewSnapshot: () => ({ version: "eb.review.snapshot/1", reviewCaseId: uuidv7(), snapshotRevision: 1, assignmentId: uuidv7(), reportId: uuidv7(), reportRevision: 1, solverFence: contractExecution().fence, fenceHash: `sha256:${"a".repeat(64)}`, solverSession: "报告会话", taskManifest: ebJobContractFixtures.ebTaskManifest(), taskManifestHash: `sha256:${"a".repeat(64)}`, reportArtifactRef: `${uuidv7()}@v1`, payloadHash: `sha256:${"a".repeat(64)}`, contentHash: `sha256:${"a".repeat(64)}`, criteria: [{ itemId: "criterion:1", text: "验收原文" }], checklistResults: [], missingChecklistItems: ["criterion:1"], reviewItems: [{ itemId: "criterion:1", redactedBytes: 24, tokenCount: 6, contentHash: ebDigest("验收原文") }], evidence: [], historyWatermark: { sessionId: "报告会话", branchId: "main", throughSequence: 0 }, historyHeadHash: null, historySegments: [], coverageManifestRef: "覆盖清单", coverageCellRefs: [], snapshotHash: `sha256:${"a".repeat(64)}` }),
  ebReviewerShardResult: () => ({ version: 1, shardId: "分片一", assignmentId: uuidv7(), reviewerPrincipal: "独立审核员", reportRevision: 1, sourceWatermark: 1, attemptId: uuidv7(), snapshotHash: `sha256:${"a".repeat(64)}`, manifestHash: `sha256:${"b".repeat(64)}`, policyDigest: `sha256:${"c".repeat(64)}`, items: [{ itemId: "criterion:1", verdict: "verified" }] }),
  ebReviewerExecutionBeginRequest: () => { const execution = contractExecution(); execution.kind = "review"; execution.input = { version: "eb.reviewer.execution/1", executionId: "审核执行一", reviewCaseId: uuidv7(), assignmentId: uuidv7(), shardId: "分片一", reviewerPrincipal: "独立审核员", reportRevision: 1, sourceWatermark: 1, attemptId: execution.fence.attemptId, snapshotRevision: 1, snapshotHash: `sha256:${"a".repeat(64)}`, manifestHash: `sha256:${"b".repeat(64)}`, policyDigest: `sha256:${"c".repeat(64)}`, itemIds: ["criterion:1"], requestDigest: `sha256:${"d".repeat(64)}`, leaseExpiresAt: "2026-11-20T00:00:00.000Z" }; execution.input.requestDigest = ebDigest(execution.input); return { engagementId: uuidv7(), requestId: "审核意图一", executionId: "审核执行一", execution }; },
  ebReviewerExecutionResultRequest: () => ({ engagementId: uuidv7(), requestId: "审核结果一", executionId: "审核执行一", expectedRevision: 0, result: ebJobContractFixtures.ebReviewerShardResult() }),
  ebReviewerExecutionUnknownRequest: () => ({ engagementId: uuidv7(), requestId: "审核未知一", executionId: "审核执行一", expectedRevision: 0, reason: "provider 终态未知" }),
  ebReviewerExecutionCancelRequest: () => ({ engagementId: uuidv7(), requestId: "审核取消一", executionId: "审核执行一", expectedRevision: 0, reason: "执行尚未触达 Provider" }),
  ebReviewerExecutionQueryRequest: () => ({ engagementId: uuidv7(), executionId: "审核执行一" }),
  ebAssignmentDecision: () => ({ version: 1, decisionId: uuidv7(), revision: 1, kind: "continue", assignmentId: uuidv7(), reviewCaseId: uuidv7(), snapshotHash: `sha256:${"a".repeat(64)}`, reason: "独立审核通过" }),
  ebPhysicalStopProof: () => ({ assignmentId: uuidv7(), decisionId: uuidv7(), runId: uuidv7(), attemptId: uuidv7(), generation: 1, managerEpoch: 1, identity: { state: "unbound" }, outcome: "absent", treeExited: true, channelsClosed: true, ownedJobsReconciled: true, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: `sha256:${"b".repeat(64)}` }),
  ebAssignmentDecisionApplyRequest: () => { const decision = ebJobContractFixtures.ebAssignmentDecision(), physicalStop = ebJobContractFixtures.ebPhysicalStopProof(); physicalStop.assignmentId = decision.assignmentId; physicalStop.decisionId = decision.decisionId; return { engagementId: uuidv7(), requestId: "决策应用一", expectedAssignmentRevision: 1, decision, physicalStop }; },
  ebAssignmentQueryRequest: () => ({ engagementId: uuidv7(), assignmentId: uuidv7() }),
  ebAssignmentQueryResult: () => ({ assignmentId: uuidv7(), jobId: uuidv7(), phase: "executing", revision: 3, activeRunRef: uuidv7(), reportCount: 0, reviewCaseCount: 0, stopEffectCount: 0, reviewCases: [] }),
  ebProcessingAuthorizeRequest: () => ({ engagementId: uuidv7(), requestId: "授权一", roles: ["reviewer"], sourceRefs: ["正文@v1"], expiresAt: "2026-11-07T00:00:00.000Z", budget: { tokens: 1000 }, policyDigest: `sha256:${"a".repeat(64)}` }),
  ebProcessingAuthorizeResult: () => ({ processingAuthorizationRef: uuidv7() }),
  ebJobInput: () => ({ kind: "review", engagementId: uuidv7(), input: { reportId: "报告一" }, inputDigest: `sha256:${"a".repeat(64)}`, processingAuthorizationRef: uuidv7(), budget: { tokens: 1000 } }),
  ebJobEnqueueRequest: () => ({ ...ebJobContractFixtures.ebJobInput(), requestId: "任务一" }),
  ebJobRef: () => ({ jobId: uuidv7(), workItemId: uuidv7() }),
  ebJobClaimRequest: () => ({ engagementId: uuidv7(), jobId: uuidv7() }),
  ebJobCommitRequest: () => ({ engagementId: uuidv7(), requestId: "提交一", execution: contractExecution(), result: { summary: "完成" } }),
  ebJobQueryRequest: () => ({ engagementId: uuidv7(), jobId: uuidv7() }),
  ebJobQueryResult: () => ({ jobId: uuidv7(), workItemId: uuidv7(), status: "completed", resultRef: uuidv7(), resultDigest: `sha256:${"a".repeat(64)}`, result: { summary: "完成" } }),
  ebHistoryAppendRequest: () => ({ engagementId: uuidv7(), requestId: uuidv7(), sessionId: "历史会话", branchId: "main", sequence: 1, previousHash: null, event: { role: "user", text: "开始" } }),
  ebHistoryBarrierRequest: () => ({ engagementId: uuidv7(), sessionId: "历史会话", branchId: "main", throughSequence: 1 }),
  ebContextInstallRequest: () => ({ engagementId: uuidv7(), requestId: uuidv7(), sessionId: "历史会话", expectedRevision: 0, sourceWatermark: 0, messages: [] }),
  ebContextQueryRequest: () => ({ engagementId: uuidv7(), sessionId: "历史会话" }),
  ebTaskManifest: () => ({ title: "任务一", objective: "固定目标", acceptanceCriteria: ["完成验证"], coverageManifestRef: uuidv7(), coverageCellRefs: [uuidv7()], credentialRefs: [], sourceRefs: ["正文@v1"] }),
  ebAssignmentCreateRequest: () => ({ engagementId: uuidv7(), requestId: "分派一", expectedRevision: 2, taskManifest: ebJobContractFixtures.ebTaskManifest(), scopeRevision: uuidv7(), deadlineAt: "2026-11-07T00:00:00.000Z", budget: { tokens: 1000 } }),
  ebAssignmentCreateResult: () => ({ assignmentId: uuidv7(), jobId: uuidv7(), workItemId: uuidv7(), revision: 3 }),
  ebProcessingReadRequest: () => ({ engagementId: uuidv7(), execution: contractExecution(), sourceRef: "正文@v1", offset: 0, length: 16384 }),
  ebRuntimeIdentity: () => ({ state: "unbound" }),
  ebPhysicalObservation: () => ({ identity: { state: "unbound" }, outcome: "absent", treeExited: true, channelsClosed: true, ownedJobsReconciled: true, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: `sha256:${"a".repeat(64)}` }),
  ebPhysicalProof: () => ({ receiptId: uuidv7(), observerHostId: "观察主机", observerBootId: "启动一", observerSupervisorIncarnation: "监管一", observedAt: "2026-11-07T00:00:00.000Z", expiresAt: "2026-11-07T00:00:20.000Z", observation: ebJobContractFixtures.ebPhysicalObservation(), signature: "a".repeat(64) }),
  ebEffectRequest: () => ({ engagementId: uuidv7(), requestId: "副作用请求", managerEpoch: 1, recoveryIncarnation: "恢复一", effectId: uuidv7(), runId: uuidv7(), kind: "stop", fence: contractExecution().fence, mode: "ensure", physicalIdentity: { state: "unbound" } }),
  ebEffectClaimRequest: () => ({ engagementId: uuidv7(), requestId: "副作用领取", managerEpoch: 1, recoveryIncarnation: "恢复一", effectId: uuidv7(), runId: uuidv7(), kind: "stop", fence: contractExecution().fence }),
  ebEffectClaimResult: () => ({ effectId: uuidv7(), runId: uuidv7(), kind: "stop", fence: contractExecution().fence, status: "applying", claimRef: "领取一", claimExpiresAt: "2026-11-07T00:00:20.000Z", physicalIdentity: { state: "unbound" }, identityHash: `sha256:${"a".repeat(64)}` }),
  ebEffectAckRequest: () => ({ ...ebJobContractFixtures.ebEffectClaimRequest(), claimRef: "领取一", physicalIdentity: { state: "unbound" }, status: "unknown", proof: ebJobContractFixtures.ebPhysicalProof() }),
  ebEffectResult: () => ({ effectId: uuidv7(), status: "unknown", physicalIdentity: { state: "unbound" }, receiptRef: null }),
  ebExecutionReconcileRequest: () => ({ engagementId: uuidv7(), requestId: "收敛一", managerEpoch: 1, recoveryIncarnation: "恢复一", fence: contractExecution().fence, effectId: uuidv7(), claimRef: "领取一", observation: ebJobContractFixtures.ebPhysicalProof(), outcome: "cancelled" }),
  ebExecutionReconcileResult: () => ({ executionTerminal: true, launchAllowed: false, receiptRef: "回执一", runStatus: "cancelled" }),
  ebRecoveryEntry: () => ({ entryId: "正文", kind: "report", byteHash: `sha256:${"a".repeat(64)}`, byteLength: 1, sourceSessionId: "源会话", branchId: null, fromSequence: null, throughSequence: null, actionId: null }),
  ebSpoolProof: () => ({ engagementId: uuidv7(), assignmentId: uuidv7(), fence: contractExecution().fence, sourceRecoveryIncarnation: "恢复一", deliveryId: uuidv7(), reportRequestId: "报告一", payloadHash: `sha256:${"a".repeat(64)}`, capturedAt: "2026-11-07T00:00:00.000Z", hostId: "主机一", bootId: "启动一", supervisorIncarnation: "监管一", entries: [ { ...ebJobContractFixtures.ebRecoveryEntry(), entryId: "envelope", kind: "envelope" }, { ...ebJobContractFixtures.ebRecoveryEntry(), entryId: "report" } ], receiptId: uuidv7(), signature: "a".repeat(64) }),
  ebRecoveryIngestRequest: () => ({ engagementId: uuidv7(), requestId: "恢复上传", managerEpoch: 1, recoveryIncarnation: "恢复一", spoolProof: ebJobContractFixtures.ebSpoolProof(), entryId: "report", path: "report" }),
  ebRecoveryIngestResult: () => ({ recoverySessionId: "eb-recovery-一", entryId: "report", contentRef: `${uuidv7()}@v1`, byteHash: `sha256:${"a".repeat(64)}`, byteLength: 1 }),
  ebRecoveryCommitRequest: () => ({ engagementId: uuidv7(), requestId: "恢复提交", managerEpoch: 1, recoveryIncarnation: "恢复一", spoolProof: ebJobContractFixtures.ebSpoolProof(), entries: [{ entryId: "envelope", recoverySessionId: "eb-recovery-一", contentRef: `${uuidv7()}@v1` }, { entryId: "report", recoverySessionId: "eb-recovery-一", contentRef: `${uuidv7()}@v1` }] }),
  ebRecoveryCommitResult: () => ({ recoveryRef: uuidv7(), disposition: "historical_material", reportReceipt: null, unresolvedActionIds: [] }),
};

/** 报告夹具复用真实分派、领取和执行会话，不改变默认未领取分派。 */
export async function prepareEbReport(f, options = {}) {
  const assignment = options.assignment ?? await createEbAssignment(f);
  const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
  const sessionId = `报告会话:${execution.fence.runId}`;
  const host = createPrincipal("host", f.host.id, f.engagementId, ["content_read"], undefined, sessionId);
  await f.dispatch("artifact.session.bind", host, { engagement_id: f.engagementId, session_id: sessionId, root: f.sessionRoot(sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: f.host.id });
  const bytes = Buffer.from(options.bytes ?? "最终报告原文\r\n只访问了回环目标。e\u0301");
  const content = { engagementId: f.engagementId, requestId: uuidv7(), expectedRevision: assignment.revision, assignmentId: assignment.assignmentId, fence: execution.fence, reportId: uuidv7(), submissionKind: options.submissionKind ?? "final", reportBytesBase64: bytes.toString("base64"), checklistResults: [{ itemId: "criterion:1", conclusion: "已遵守授权边界", evidenceRefs: ["尚未归档的声明"] }], evidenceRefs: [{ ref: "尚未归档的声明", hash: null }], historyWatermark: { sessionId, branchId: "main", throughSequence: 3 } };
  const payloadHash = ebDigest(content);
  const artifact = await uploadEbArtifact(f, sessionId, bytes, host, { chunkBytes: options.chunkBytes ?? 64 * 1024 * 1024 });
  const { reportBytesBase64, ...fields } = content;
  const acceptRequest = { ...fields, reportArtifactRef: artifact.content_ref, payloadHash };
  return { ...assignment, execution, host, sessionId, bytes, content, artifact, acceptRequest,
    queryAssignment: () => f.dispatch("eb.assignment.query", host, { engagementId: f.engagementId, assignmentId: assignment.assignmentId }),
    injectFailure: (point) => f.injectFailure(point),
  };
}

/** 可信测试 Supervisor 按完整公开签名域签发；不代表生产物理认证。 */
export function signEbPhysical(operation, request) {
  const path = operation === "eb.effect.request" ? "bindingProof" : operation === "eb.effect.ack" ? "proof" : "observation";
  const unsigned = structuredClone(request);
  delete unsigned[path].signature;
  const signature = createHmac("sha256", receiptKey).update(canonical({ protocol: "ez-buddy-physical/1", operation, request: unsigned })).digest("hex");
  return { ...request, [path]: { ...request[path], signature } };
}
export async function expireExecution(f) {
  const now = Date.parse(await f.driver.now()) + 60001;
  f.setClock(new Date(now).toISOString());
}
export async function physicalProof(f, identity = { state: "unbound" }, outcome = "absent") {
  const control = await f.driver.get("SELECT * FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
  const now = Date.parse(await f.driver.now());
  return { receiptId: uuidv7(), observerHostId: "测试物理主机", observerBootId: "测试启动", observerSupervisorIncarnation: control.supervisor_incarnation, observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30000).toISOString(), observation: { identity, outcome, treeExited: outcome !== "running", channelsClosed: true, ownedJobsReconciled: true, ownedActionIds: [], unresolvedActionIds: [], inventoryDigest: outcome === "absent" ? ebDigest({ inventory: "测试可信完整盘点" }) : null }, signature: "0".repeat(64) };
}
export async function currentEbManager(f) {
  const control = await f.driver.get("SELECT * FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
  return { engagementId: f.engagementId, managerEpoch: control.manager_epoch, recoveryIncarnation: control.recovery_incarnation };
}
export function signEbSpool(receipt) {
  const unsigned = structuredClone(receipt);
  delete unsigned.signature;
  return { ...unsigned, signature: createHmac("sha256", receiptKey).update(canonical({ protocol: "ez-buddy-spool/1", operation: "eb.spool.receipt", receipt: unsigned })).digest("hex") };
}
/** 在可信恢复根写真实明文，签名仅代表本测试 Supervisor 的捕获观察。 */
export async function prepareEbSpool(f, a, options = {}) {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const manager = await currentEbManager(f);
  const deliveryId = uuidv7(), capturedAt = await f.driver.now();
  const envelope = { id: deliveryId, runId: a.execution.fence.runId, payloadHash: a.acceptRequest.payloadHash, body: a.content, supervisorIncarnation: "主机一:启动一:监管一", createdAt: capturedAt };
  const payloads = [{ entryId: "完整来源", kind: "envelope", bytes: Buffer.from(canonical(envelope)) }, { entryId: "正文", kind: "report", bytes: a.bytes }, { entryId: "历史尾段", kind: "history", bytes: Buffer.from(options.historyBytes ?? "真实历史尾段\r\ne\u0301") }, ...(options.receipts ?? [])];
  const entries = payloads.map((item) => ({ entryId: item.entryId, kind: item.kind, byteHash: `sha256:${createHash("sha256").update(item.bytes).digest("hex")}`, byteLength: item.bytes.length, sourceSessionId: a.sessionId, branchId: item.kind === "history" ? "main" : null, fromSequence: item.kind === "history" ? 0 : null, throughSequence: item.kind === "history" ? 3 : null, actionId: item.actionId ?? null }));
  const proof = signEbSpool({ engagementId: f.engagementId, assignmentId: a.assignmentId, fence: a.execution.fence, sourceRecoveryIncarnation: manager.recoveryIncarnation, deliveryId, reportRequestId: a.content.requestId, payloadHash: a.acceptRequest.payloadHash, capturedAt, hostId: "测试物理主机", bootId: "测试启动", supervisorIncarnation: envelope.supervisorIncarnation, entries, receiptId: uuidv7() });
  const binding = { engagementId: f.engagementId, hostId: f.host.id, managerEpoch: manager.managerEpoch, recoveryIncarnation: manager.recoveryIncarnation };
  const suffix = ebDigest(binding).slice(7), sessionId = `eb-recovery-${suffix}`, root = f.sessionRoot(".ez-buddy-recovery", suffix);
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const payload of payloads) await writeFile(join(root, payload.entryId), payload.bytes, { mode: 0o600 });
  return { proof, payloads, root, sessionId, manager };
}
export async function claimEbStop(f, a, effectId = uuidv7()) {
  const target = { ...await currentEbManager(f), effectId, runId: a.execution.fence.runId, kind: "stop", fence: a.execution.fence };
  const launch = await f.driver.get("SELECT identity_body FROM eb_runtime_effects WHERE run_id=? AND attempt_id=? AND kind='launch'", target.runId, target.fence.attemptId);
  const identity = launch ? JSON.parse(launch.identity_body) : { state: "unbound" };
  await f.dispatch("eb.effect.request", f.host, { ...target, requestId: uuidv7(), mode: "ensure", physicalIdentity: identity });
  const claimRequest = { ...target, requestId: uuidv7() };
  const claim = await f.dispatch("eb.effect.claim", f.host, claimRequest);
  return { target, claim, claimRequest };
}
export async function ackEbEffect(f, target, claim, identity = claim.physicalIdentity, outcome = identity.state === "unbound" ? "absent" : identity.processStartIdentity === null ? "never_started" : "exited", extra = {}) {
  const request = signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: identity, status: "applied", proof: await physicalProof(f, identity, outcome), ...extra });
  return { request, result: await f.dispatch("eb.effect.ack", f.host, request) };
}
export async function ingestEbSpool(f, spool) {
  const results = [];
  for (const payload of spool.payloads) results.push(await f.dispatch("eb.recovery.ingest", f.host, { ...await currentEbManager(f), requestId: uuidv7(), spoolProof: spool.proof, entryId: payload.entryId, path: payload.entryId }));
  return { ...await currentEbManager(f), requestId: uuidv7(), spoolProof: spool.proof, entries: results.map((r) => ({ entryId: r.entryId, recoverySessionId: r.recoverySessionId, contentRef: r.contentRef })) };
}
