import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac, createHash } from "node:crypto";
import { AuthorityStore, createCoreService, createPrincipal, uuidv7, digest } from "../../dist/index.js";

export const approvedBuildDigest = "sha256:dcc87e5dbd822de845876e7f096548e2aecd538a971c881af172b64cad7cca28";
const receiptKey = Buffer.from("测试监管密钥仅用于受控夹具三十二字节");
const canonical = (value) => value === null || typeof value !== "object" ? JSON.stringify(value) : Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
export function signedReceipt(context, overrides = {}) {
  const receipt = { supervisorIncarnation: "主机一:启动一:监管一", inventoryDigest: `sha256:${createHash("sha256").update("[]").digest("hex")}`, observedAt: new Date().toISOString(), unresolvedIds: [], ...overrides };
  const payload = { protocol: "ez-buddy-lifecycle/1", operation: "eb.authority.ready", engagementId: context.engagementId, managerEpoch: context.managerEpoch, expectedRevision: context.expectedRevision, receipt };
  return { ...receipt, signature: createHmac("sha256", receiptKey).update(canonical(payload)).digest("hex") };
}
export async function withEbAuthority(callback, configOverrides = {}) {
  const { BunSqliteAuthorityDriver } = await import("../../../driver-bun-sqlite/dist/index.js");
  const directory = await mkdtemp(join(tmpdir(), "taric-eb-"));
  const filename = join(directory, "authority.sqlite");
  const config = { approvedBuildDigests: [approvedBuildDigest], reconciliationKey: receiptKey, approvalVersion: "测试批准一", ...configOverrides };
  const services = [];
  let failurePoint;
  const open = async () => {
    const driver = new BunSqliteAuthorityDriver(filename);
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
  const host = createPrincipal("host", "主机一", engagementId);
  const invoke = async (service, operation, principal, request) => {
    const response = await service.dispatch(operation, principal, request);
    if (!response.ok) throw Object.assign(new Error(response.error.message), { code: response.error.code });
    return response.data;
  };
  const f = { engagementId, operator, host, configuration: config, injectFailure(point) { failurePoint = point; }, contentRoot: join(directory, "content"), get store() { return current.store; }, get driver() { return current.driver; },
    dispatch: (operation, principal, request) => invoke(current.service, operation, principal, request),
    async closeAndReopen() { await current.service.close(); services.splice(services.indexOf(current.service), 1); current = await open(); },
    async secondConnection() { const second = await open(); return { ...second, dispatch: (operation, principal, request) => invoke(second.service, operation, principal, request) }; },
    activation: (overrides = {}) => ({ engagementId, requestId: "激活一", expectedRevision: 0, supervisorIncarnation: "主机一:启动一:监管一", recoveryIncarnation: "恢复一", approvedBuildDigest, ...overrides }),
  };
  try { return await callback(f); }
  finally { for (const service of services.reverse()) await service.close(); await rm(directory, { recursive: true, force: true }); }
}

export async function readyEbAuthority(f) {
  const current = await f.driver.get("SELECT * FROM eb_engagement_control WHERE engagement_id=?", f.engagementId);
  if (current?.launch_gate === "open") return { revision: current.revision, managerEpoch: current.manager_epoch };
  const activated = await f.dispatch("eb.authority.activate", f.host, f.activation());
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
  const { category, history_content_class, chunkBytes = 64 * 1024 * 1024, ...fence } = extra;
  const common = { engagement_id: f.engagementId, session_id: sessionId, ...fence };
  const begun = await f.dispatch("artifact.store.begin", principal, { ...common, ...(category ? { category } : {}), ...(history_content_class ? { history_content_class } : {}), payload_kind: "text", media_type: "text/plain", expected_bytes: bytes.length, expected_hash: contentHash });
  let ordinal = 0;
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    const chunk = bytes.subarray(offset, offset + chunkBytes);
    await f.dispatch("artifact.store.append", principal, { ...common, upload_id: begun.upload_id, ordinal: ordinal++, data: chunk.toString("base64"), chunk_hash: `sha256:${createHash("sha256").update(chunk).digest("hex")}` });
  }
  return f.dispatch("artifact.store.commit", principal, { ...common, upload_id: begun.upload_id, total_bytes: bytes.length, chunk_count: ordinal, content_hash: contentHash });
}
export async function createEbScope(f) {
  await f.dispatch("artifact.session.bind", f.host, { engagement_id: f.engagementId, session_id: "授权正文", root: join(f.contentRoot, "授权正文"), mode: "host-session" });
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
export async function createEbAssignment(f, patch = {}) {
  const control = await readyEbAuthority(f);
  const { revision, roe } = await createEbScope(f);
  const resource = await f.store.createRecord({ engagement_id: f.engagementId, kind: "resource", asset_type: "endpoint", identity: { origin: "http://127.0.0.1", path: "/" }, revision: 1 }, "L2");
  const dimension = { resource_ref: resource.id, test_category: "授权检查", conditions: [] };
  const manifest = await f.dispatch("coverage.manifest.commit", f.operator, { engagement_id: f.engagementId, scope_revision_ref: revision.id, policy_digest: revision.policy_digest, expected_cells: [dimension], idempotency_key: uuidv7() });
  const cell = await f.dispatch("coverage.record", f.host, { engagement_id: f.engagementId, ...dimension, scope_revision_ref: revision.id, policy_digest: revision.policy_digest, status: "not_tested", limitations: [], expected_version: 0, idempotency_key: uuidv7() });
  const request = { engagementId: f.engagementId, requestId: uuidv7(), expectedRevision: control.revision, taskManifest: { title: "回环任务", objective: "验证授权范围", acceptanceCriteria: ["只访问回环目标"], coverageManifestRef: manifest.id, coverageCellRefs: [cell.id], sourceRefs: [roe.content_ref] }, scopeRevision: revision.id, deadlineAt: new Date(Date.now()+600000).toISOString(), budget: { tokens: 1000 }, ...patch };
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
  ebAssignmentQueryRequest: () => ({ engagementId: uuidv7(), assignmentId: uuidv7() }),
  ebAssignmentQueryResult: () => ({ assignmentId: uuidv7(), phase: "executing", revision: 3, activeRunRef: uuidv7(), reportCount: 0, reviewCaseCount: 0, stopEffectCount: 0, reviewCases: [] }),
  ebProcessingAuthorizeRequest: () => ({ engagementId: uuidv7(), requestId: "授权一", roles: ["reviewer"], sourceRefs: ["正文@v1"], expiresAt: "2026-11-07T00:00:00.000Z", budget: { tokens: 1000 }, policyDigest: `sha256:${"a".repeat(64)}` }),
  ebProcessingAuthorizeResult: () => ({ processingAuthorizationRef: uuidv7() }),
  ebJobInput: () => ({ kind: "review", engagementId: uuidv7(), input: { reportId: "报告一" }, inputDigest: `sha256:${"a".repeat(64)}`, processingAuthorizationRef: uuidv7(), budget: { tokens: 1000 } }),
  ebJobEnqueueRequest: () => ({ ...ebJobContractFixtures.ebJobInput(), requestId: "任务一" }),
  ebJobRef: () => ({ jobId: uuidv7(), workItemId: uuidv7() }),
  ebJobClaimRequest: () => ({ engagementId: uuidv7(), jobId: uuidv7() }),
  ebJobCommitRequest: () => ({ engagementId: uuidv7(), requestId: "提交一", execution: contractExecution(), result: { summary: "完成" } }),
  ebJobQueryRequest: () => ({ engagementId: uuidv7(), jobId: uuidv7() }),
  ebJobQueryResult: () => ({ jobId: uuidv7(), workItemId: uuidv7(), status: "completed", resultRef: uuidv7(), resultDigest: `sha256:${"a".repeat(64)}`, result: { summary: "完成" } }),
  ebTaskManifest: () => ({ title: "任务一", objective: "固定目标", acceptanceCriteria: ["完成验证"], coverageManifestRef: uuidv7(), coverageCellRefs: [uuidv7()], sourceRefs: ["正文@v1"] }),
  ebAssignmentCreateRequest: () => ({ engagementId: uuidv7(), requestId: "分派一", expectedRevision: 2, taskManifest: ebJobContractFixtures.ebTaskManifest(), scopeRevision: uuidv7(), deadlineAt: "2026-11-07T00:00:00.000Z", budget: { tokens: 1000 } }),
  ebAssignmentCreateResult: () => ({ assignmentId: uuidv7(), jobId: uuidv7(), workItemId: uuidv7(), revision: 3 }),
  ebProcessingReadRequest: () => ({ engagementId: uuidv7(), execution: contractExecution(), sourceRef: "正文@v1", offset: 0, length: 16384 }),
};

/** 报告夹具复用真实分派、领取和执行会话，不改变默认未领取分派。 */
export async function prepareEbReport(f, options = {}) {
  const assignment = options.assignment ?? await createEbAssignment(f);
  const execution = await f.dispatch("eb.job.claim", f.host, { engagementId: f.engagementId, jobId: assignment.jobId });
  const sessionId = `报告会话:${execution.fence.runId}`;
  const host = createPrincipal("host", f.host.id, f.engagementId, ["content_read"], undefined, sessionId);
  await f.dispatch("artifact.session.bind", host, { engagement_id: f.engagementId, session_id: sessionId, root: join(f.contentRoot, sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: f.host.id });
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
