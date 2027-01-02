import type {
  EbAssignmentDecisionApplyRequest,
  EbJobExecution,
  EbPrincipal,
  EbPhysicalProof,
  EbPhysicalObservation,
  EbReviewSnapshot,
  EbReviewerExecutionBeginRequest,
  EbReviewerExecutionCancelRequest,
  EbReviewerExecutionQueryRequest,
  EbReviewerExecutionResultRequest,
  EbReviewerExecutionUnknownRequest,
  JsonObject,
} from "@taric/schemas";
import { retireExecutionRoster } from "./collab.js";
import { closeFindingCandidateForAssignment } from "./finding-candidates.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";
import { transactionStore, type EbTransaction } from "./transaction.js";
import type { CoverageCell } from "../coverage.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { validateExecution } from "./jobs.js";
import { EB_REVIEW_POLICY, expectedReviewShards, readReviewCase, requireReviewManager, storedReviewSnapshot } from "./reviews.js";
import { autoDeferExhaustedLeads } from "./leads.js";
import { appendDomainEvent } from "./events.js";
import { applyHypothesisReviewOutcome, releaseHypothesisActiveAssignment } from "./hypotheses.js";

type ReviewerRow = {
  engagement_id: string; execution_id: string; review_case_id: string; assignment_id: string; shard_id: string;
  reviewer_principal: string; snapshot_revision: number; snapshot_hash: string; manifest_hash: string; policy_digest: string;
  item_ids: string; request_digest: string; lease_expires_at: string; job_id: string; run_id: string; attempt_id: string;
  generation: number; manager_epoch: number; host_id: string; status: "begun" | "unknown" | "completed" | "cancelled";
  revision: number; execution_body: string; result_body: string | null; result_digest: string | null;
};

const sha256 = /^sha256:[0-9a-f]{64}$/;
const intentKeys = ["version", "executionId", "reviewCaseId", "assignmentId", "shardId", "reviewerPrincipal", "reportRevision", "sourceWatermark", "attemptId", "snapshotRevision", "snapshotHash", "manifestHash", "policyDigest", "itemIds", "requestDigest", "leaseExpiresAt"] as const;

function exact(value: JsonObject, keys: readonly string[], label: string): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw new DomainError("validation_error", `${label} 字段无效`);
}

function integer(value: unknown, minimum: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) throw new DomainError("validation_error", `${label} 无效`);
  return value;
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) throw new DomainError("validation_error", `${label} 无效`);
  return value;
}

function output(row: ReviewerRow): JsonObject {
  const intent = (JSON.parse(row.execution_body) as EbJobExecution).input;
  return {
    engagementId: row.engagement_id, executionId: row.execution_id, reviewCaseId: row.review_case_id,
    assignmentId: row.assignment_id, shardId: row.shard_id, reviewerPrincipal: row.reviewer_principal,
    snapshotRevision: row.snapshot_revision, snapshotHash: row.snapshot_hash, manifestHash: row.manifest_hash,
    policyDigest: row.policy_digest, itemIds: JSON.parse(row.item_ids) as unknown as JsonObject, requestDigest: row.request_digest,
    leaseExpiresAt: row.lease_expires_at, jobId: row.job_id, runId: row.run_id, attemptId: row.attempt_id,
    generation: row.generation, managerEpoch: row.manager_epoch, status: row.status, revision: row.revision,
    intent, result: row.result_body ? JSON.parse(row.result_body) as JsonObject : null,
  };
}

async function read(tx: EbTransaction, principal: EbPrincipal, executionId: string): Promise<ReviewerRow> {
  await requireReviewManager(tx, principal, principal.engagementId);
  const row = await tx.sql.get<ReviewerRow>("SELECT * FROM eb_reviewer_executions WHERE engagement_id=? AND execution_id=?", principal.engagementId, executionId);
  if (!row || row.host_id !== principal.id) throw new DomainError("authorization_error", "Reviewer 执行不属于当前主机");
  return row;
}

function parseIntent(execution: EbJobExecution): JsonObject {
  const input = execution.input;
  exact(input, intentKeys, "Reviewer 执行意图");
  if (input.version !== "eb.reviewer.execution/1") throw new DomainError("validation_error", "Reviewer 执行意图版本无效");
  for (const key of ["executionId", "reviewCaseId", "assignmentId", "shardId", "reviewerPrincipal", "attemptId"] as const) text(input[key], `Reviewer ${key}`);
  for (const key of ["snapshotHash", "manifestHash", "policyDigest", "requestDigest"] as const) {
    if (!sha256.test(String(input[key]))) throw new DomainError("validation_error", `Reviewer ${key} 摘要无效`);
  }
  integer(input.reportRevision, 1, "Reviewer reportRevision");
  integer(input.sourceWatermark, 0, "Reviewer sourceWatermark");
  integer(input.snapshotRevision, 1, "Reviewer snapshotRevision");
  if (!Array.isArray(input.itemIds) || input.itemIds.length === 0 || input.itemIds.some(item => typeof item !== "string" || item.length === 0)) throw new DomainError("validation_error", "Reviewer itemIds 无效");
  const { requestDigest, ...intent } = input;
  if (requestDigest !== digest(intent)) throw new DomainError("validation_error", "Reviewer 请求摘要与意图不符");
  const lease = Date.parse(String(input.leaseExpiresAt));
  if (!Number.isFinite(lease) || new Date(lease).toISOString() !== input.leaseExpiresAt) throw new DomainError("validation_error", "Reviewer 租约期限必须是规范 UTC");
  return input;
}

function assertSnapshot(intent: JsonObject, snapshot: EbReviewSnapshot): void {
  if (intent.reviewCaseId !== snapshot.reviewCaseId || intent.assignmentId !== snapshot.assignmentId ||
    intent.reportRevision !== snapshot.reportRevision || intent.sourceWatermark !== snapshot.historyWatermark.throughSequence ||
    intent.attemptId !== snapshot.solverFence.attemptId || intent.snapshotRevision !== snapshot.snapshotRevision ||
    intent.snapshotHash !== snapshot.snapshotHash || intent.manifestHash !== snapshot.taskManifestHash) throw new DomainError("conflict", "Reviewer 意图与权威审核快照不符");
  const allowed = new Set(snapshot.criteria.map(item => item.itemId));
  for (const item of intent.itemIds as string[]) if (!allowed.has(item)) throw new DomainError("validation_error", "Reviewer 分片项目不属于冻结快照");
  const shards = expectedReviewShards(snapshot);
  const shardIndex = shards.findIndex(items => items.join("\0") === (intent.itemIds as string[]).join("\0"));
  if (shardIndex < 0 || intent.shardId !== `${snapshot.assignmentId}:r${snapshot.reportRevision}:shard-${shardIndex + 1}` || intent.policyDigest !== digest(EB_REVIEW_POLICY)) throw new DomainError("conflict", "Reviewer 分片不是权威快照的确定性拆分");
}

async function quarantine(tx: EbTransaction, row: ReviewerRow, phase: "manual_review"): Promise<void> {
  void phase;
  await tx.sql.run("UPDATE eb_review_cases SET phase='manual_review' WHERE review_case_id=? AND engagement_id=?", row.review_case_id, row.engagement_id);
  await tx.sql.run("UPDATE eb_assignments SET phase='manual_review',revision=revision+1 WHERE assignment_id=? AND engagement_id=?", row.assignment_id, row.engagement_id);
  // 隔离是非审终结路径：立即释放该分派占用的 verifying 假设
  await releaseHypothesisActiveAssignment(tx.sql, row.engagement_id, row.assignment_id);
}

type ReviewItem = { itemId: string; verdict: string; positiveFinding?: boolean; evidenceRefs?: string[] };
type StopEffectRow = { effect_id: string; assignment_id: string | null; run_id: string; attempt_id: string; fence_body: string; kind: string; status: string; identity_body: string; identity_hash: string; claim_ref: string | null; receipt_ref: string | null };

const TIER2_EVIDENCE_CATEGORIES = new Set(["command-evidence", "tty-evidence"]);

/**
 * 仅当审核结论包含经校准的漏洞阳性 Tier 1 证据引用时才允许将覆盖单元写为 positive：
 * - verdict === "verified"
 * - positiveFinding === true（与只读取证验收显式分离）
 * - evidenceRefs 非空且排除 Tier 2（command-evidence / tty-evidence）后仍存在冻结 snapshot.evidence 中的真实引用
 */
export function calibratedPositiveEvidenceRefs(
  items: readonly ReviewItem[],
  snapshot: Pick<EbReviewSnapshot, "evidence">,
  excludedTier2Refs?: ReadonlySet<string>,
): string[] {
  const allowedEvidence = new Set(snapshot.evidence.map(item => item.ref));
  const refs: string[] = [];
  for (const item of items) {
    if (item.verdict !== "verified" || item.positiveFinding !== true) continue;
    if (!Array.isArray(item.evidenceRefs) || item.evidenceRefs.length === 0) continue;
    const valid = item.evidenceRefs.every(ref => typeof ref === "string" && ref.trim().length > 0 && allowedEvidence.has(ref));
    if (!valid) continue;
    for (const ref of item.evidenceRefs) {
      if (excludedTier2Refs?.has(ref)) continue;
      refs.push(ref);
    }
  }
  return [...new Set(refs)];
}

export function hasCalibratedPositiveEvidence(
  items: readonly ReviewItem[],
  snapshot: Pick<EbReviewSnapshot, "evidence">,
  excludedTier2Refs?: ReadonlySet<string>,
): boolean {
  return calibratedPositiveEvidenceRefs(items, snapshot, excludedTier2Refs).length > 0;
}

function aggregateReviewerRows(snapshot: EbReviewSnapshot, rows: ReviewerRow[]): { complete: boolean; items: ReviewItem[] } | null {
  const expectedShards = expectedReviewShards(snapshot);
  const expectedById = new Map(expectedShards.map((items, index) => [`${snapshot.assignmentId}:r${snapshot.reportRevision}:shard-${index + 1}`, items]));
  const seenShards = new Set<string>();
  let reviewerPrincipal: string | null = null, policyDigest: string | null = null;
  const completed = new Map<string, ReviewerRow>();
  for (const row of rows) {
    const ids = JSON.parse(row.item_ids) as string[];
    const expectedIds = expectedById.get(row.shard_id);
    if (!expectedIds || ids.join("\0") !== expectedIds.join("\0")) throw new DomainError("conflict", "Reviewer 分片集合或顺序与冻结验收项不符");
    if (seenShards.has(row.shard_id)) throw new DomainError("conflict", "Reviewer 分片重复");
    seenShards.add(row.shard_id);
    if (reviewerPrincipal === null) reviewerPrincipal = row.reviewer_principal;
    else if (reviewerPrincipal !== row.reviewer_principal) throw new DomainError("conflict", "Reviewer 分片审核主体不一致");
    if (policyDigest === null) policyDigest = row.policy_digest;
    else if (policyDigest !== row.policy_digest || policyDigest !== digest(EB_REVIEW_POLICY)) throw new DomainError("conflict", "Reviewer 分片策略摘要不一致");
    if (row.status === "completed") {
      if (!row.result_body) throw new DomainError("conflict", "已完成 Reviewer 分片缺少结果");
      completed.set(row.shard_id, row);
    }
  }
  if (completed.size !== expectedShards.length) return null;
  const items: ReviewItem[] = [];
  expectedShards.forEach((ids, index) => {
    const shardId = `${snapshot.assignmentId}:r${snapshot.reportRevision}:shard-${index + 1}`;
    const row = completed.get(shardId)!;
    const result = JSON.parse(row.result_body!) as { items?: ReviewItem[] };
    if (
      !Array.isArray(result.items)
      || result.items.length !== ids.length
      || result.items.some((item, itemIndex) =>
        item.itemId !== ids[itemIndex]
        || typeof item.verdict !== "string"
        || (item.positiveFinding !== undefined && typeof item.positiveFinding !== "boolean")
        || (item.evidenceRefs !== undefined && (!Array.isArray(item.evidenceRefs) || item.evidenceRefs.some(ref => typeof ref !== "string" || !ref.trim())))
      )
    ) throw new DomainError("validation_error", "Reviewer 结果未完整覆盖冻结分片");
    items.push(...result.items!);
  });
  return { complete: true, items };
}

const SANDBOX_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

function isValidOptionalSandboxProof(candidate: { sandboxKind?: unknown; sandboxProfileDigest?: unknown }): boolean {
  const hasKind = candidate.sandboxKind !== undefined;
  const hasDigest = candidate.sandboxProfileDigest !== undefined;
  if (!hasKind && !hasDigest) return true;
  if (!hasKind || !hasDigest) return false;
  if (candidate.sandboxKind !== "macos_seatbelt" && candidate.sandboxKind !== "linux_bwrap") return false;
  if (typeof candidate.sandboxProfileDigest !== "string" || !SANDBOX_DIGEST_RE.test(candidate.sandboxProfileDigest)) return false;
  return true;
}

function assertValidInheritReadonlyStop(stop: EbAssignmentDecisionApplyRequest["physicalStop"]): void {
  if (stop.isolationProfile !== "inherit_readonly") return;
  const candidate = stop as {
    pid?: unknown;
    processGroupExited?: unknown;
    ipcClosed?: unknown;
    treeExited?: unknown;
    channelsClosed?: unknown;
    sandboxKind?: unknown;
    sandboxProfileDigest?: unknown;
  };
  if (
    typeof candidate.pid !== "number" || !Number.isSafeInteger(candidate.pid) || candidate.pid < 1
    || candidate.processGroupExited !== true
    || candidate.ipcClosed !== true
    || candidate.treeExited !== true
    || candidate.channelsClosed !== true
    || !isValidOptionalSandboxProof(candidate)
  ) {
    throw new DomainError("invalid_receipt", "inherit_readonly 物理停止证明缺少合法 pid、processGroupExited、ipcClosed、treeExited、channelsClosed 或沙箱证明字段");
  }
}

export async function currentPhysicalStop(tx: EbTransaction, principal: EbPrincipal, assignmentId: string, sourceFence: EbReviewSnapshot["solverFence"]): Promise<EbPhysicalObservation | null> {
  await requireControl(tx.sql, principal.engagementId, principal.id);
  const rows = await tx.sql.all<StopEffectRow>("SELECT effect_id,assignment_id,run_id,attempt_id,fence_body,kind,status,identity_body,identity_hash,claim_ref,receipt_ref FROM eb_runtime_effects WHERE engagement_id=? AND assignment_id=? AND run_id=? AND attempt_id=? AND kind='stop'", principal.engagementId, assignmentId, sourceFence.runId, sourceFence.attemptId);
  const matching = rows.filter(row => digest(JSON.parse(row.fence_body)) === digest(sourceFence));
  if (matching.length !== 1) return null;
  const row = matching[0]!;
  if (row.status !== "applied" || !row.claim_ref || !row.receipt_ref) return null;
  const control = await tx.sql.get<{ supervisor_incarnation: string }>("SELECT supervisor_incarnation FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  const receipts = await tx.sql.all<{ operation: string; body: string }>("SELECT operation,body FROM eb_physical_receipts WHERE effect_id=? AND claim_ref=?", row.effect_id, row.claim_ref);
  for (const receipt of receipts) {
    const body = JSON.parse(receipt.body) as { request?: { proof?: EbPhysicalProof; observation?: EbPhysicalProof } };
    const proof = receipt.operation === "eb.effect.ack" ? body.request?.proof : receipt.operation === "eb.execution.reconcile" ? body.request?.observation : undefined;
    const observation = proof?.observation;
    if (proof && proof.observerSupervisorIncarnation === control?.supervisor_incarnation && observation && digest(observation.identity) === row.identity_hash && digest(JSON.parse(row.identity_body)) === row.identity_hash && ["exited", "never_started", "absent"].includes(observation.outcome) && observation.treeExited && observation.channelsClosed && observation.ownedJobsReconciled && !observation.unresolvedActionIds.length && (observation.isolationProfile !== "inherit_readonly" || (typeof observation.pid === "number" && Number.isSafeInteger(observation.pid) && observation.pid >= 1 && observation.processGroupExited === true && observation.ipcClosed === true && isValidOptionalSandboxProof(observation)))) return observation;
  }
  return null;
}

export async function requireCurrentPhysicalStop(tx: EbTransaction, principal: EbPrincipal, assignmentId: string, sourceFence: EbReviewSnapshot["solverFence"], stop: EbAssignmentDecisionApplyRequest["physicalStop"]): Promise<void> {
  assertValidInheritReadonlyStop(stop);
  const { assignmentId: _assignmentId, decisionId: _decisionId, runId: _runId, attemptId: _attemptId, generation: _generation, managerEpoch: _managerEpoch, ...observation } = stop;
  const rows = await tx.sql.all<StopEffectRow>("SELECT effect_id,assignment_id,run_id,attempt_id,fence_body,kind,status,identity_body,identity_hash,claim_ref,receipt_ref FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='stop'", principal.engagementId, sourceFence.runId, sourceFence.attemptId);
  const matched = rows.filter(row => row.assignment_id === assignmentId && digest(JSON.parse(row.fence_body)) === digest(sourceFence));
  if (matched.length !== 1 || matched[0]!.identity_hash !== digest(observation.identity)) throw new DomainError("invalid_receipt", "物理停止观察未绑定当前 Assignment、栅栏和真实启动身份");
  const row = matched[0]!;
  const complete = ["exited", "never_started", "absent"].includes(observation.outcome) && observation.treeExited && observation.channelsClosed && observation.ownedJobsReconciled && observation.unresolvedActionIds.length === 0;
  if (!complete) return;
  if (row.status !== "applied" || !row.receipt_ref || !row.claim_ref) throw new DomainError("invalid_receipt", "完整物理停止缺少当前 Run 的已确认监管回执");
  const control = await tx.sql.get<{ supervisor_incarnation: string }>("SELECT supervisor_incarnation FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  const receipts = await tx.sql.all<{ operation: string; body: string }>("SELECT operation,body FROM eb_physical_receipts WHERE effect_id=? AND claim_ref=?", row.effect_id, row.claim_ref);
  const trusted = receipts.some(receipt => {
    const body = JSON.parse(receipt.body) as { request?: { proof?: EbPhysicalProof; observation?: EbPhysicalProof } };
    const proof = receipt.operation === "eb.effect.ack" ? body.request?.proof : receipt.operation === "eb.execution.reconcile" ? body.request?.observation : undefined;
    return Boolean(control && proof && proof.observerSupervisorIncarnation === control.supervisor_incarnation && digest(proof.observation) === digest(observation) && digest(proof.observation.identity) === row.identity_hash);
  });
  if (!trusted) throw new DomainError("invalid_receipt", "完整物理停止观察与当前 Run 的监管回执不符");
}

export async function beginReviewerExecution(tx: EbTransaction, principal: EbPrincipal, request: EbReviewerExecutionBeginRequest): Promise<JsonObject> {
  await requireReviewManager(tx, principal, request.engagementId);
  const prior = await priorRequest(tx, principal, "eb.review.execution.begin", request as unknown as JsonObject);
  const existing = await tx.sql.get<ReviewerRow>("SELECT * FROM eb_reviewer_executions WHERE engagement_id=? AND execution_id=?", principal.engagementId, request.executionId);
  if (existing) {
    const oldIntent = parseIntent(JSON.parse(existing.execution_body) as EbJobExecution);
    if (existing.host_id !== principal.id || oldIntent.executionId !== request.executionId || existing.job_id !== request.execution.jobId || digest(JSON.parse(existing.execution_body)) !== digest(request.execution)) throw new DomainError("idempotency_conflict", "Reviewer executionId 已绑定其他意图、任务或主机");
    if (existing.status === "unknown" || existing.status === "begun") throw new DomainError("operation_unknown", "Reviewer 执行已开始且结果未知，禁止重放 Provider");
    if (prior) return prior;
    return rememberRequest(tx, principal, "eb.review.execution.begin", request as unknown as JsonObject, { created: false, ...output(existing) });
  }
  if (prior) throw new DomainError("conflict", "请求回执缺少持久 Reviewer 意图");
  const intent = parseIntent(request.execution);
  const job = await validateExecution(tx, principal, request.execution);
  if (job.kind !== "review" || job.job_id !== request.execution.jobId) throw new DomainError("authorization_error", "Reviewer 意图必须绑定当前 review Job");
  if (intent.reviewerPrincipal === principal.id) throw new DomainError("authorization_error", "Reviewer 必须是独立主体");
  const caseRow = await readReviewCase(tx, principal, String(intent.reviewCaseId));
  const snapshot = storedReviewSnapshot(caseRow);
  if (!snapshot) throw new DomainError("conflict", "Reviewer 执行缺少权威冻结快照");
  assertSnapshot(intent, snapshot);
  if (Date.parse(String(intent.leaseExpiresAt)) <= Date.parse(await tx.sql.now())) throw new DomainError("conflict", "Reviewer 租约已过期");
  const now = await tx.sql.now();
  await tx.sql.run("INSERT INTO eb_reviewer_executions(engagement_id,execution_id,review_case_id,assignment_id,shard_id,reviewer_principal,snapshot_revision,snapshot_hash,manifest_hash,policy_digest,item_ids,request_digest,lease_expires_at,job_id,run_id,attempt_id,generation,manager_epoch,host_id,status,revision,execution_body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'begun',0,?,?,?)",
    principal.engagementId, request.executionId, snapshot.reviewCaseId, snapshot.assignmentId, String(intent.shardId), String(intent.reviewerPrincipal), snapshot.snapshotRevision, snapshot.snapshotHash, snapshot.taskManifestHash, String(intent.policyDigest), canonicalJson(intent.itemIds), String(intent.requestDigest), String(intent.leaseExpiresAt), request.execution.jobId, request.execution.fence.runId, request.execution.fence.attemptId, request.execution.fence.generation, request.execution.fence.managerEpoch, principal.id, canonicalJson(request.execution), now, now);
  await tx.sql.run("UPDATE eb_review_cases SET phase='audit_running' WHERE review_case_id=? AND engagement_id=?", snapshot.reviewCaseId, principal.engagementId);
  await tx.sql.run("UPDATE eb_assignments SET phase='audit_running',revision=revision+1 WHERE assignment_id=? AND engagement_id=?", snapshot.assignmentId, principal.engagementId);
  return rememberRequest(tx, principal, "eb.review.execution.begin", request as unknown as JsonObject, { created: true, ...output(await read(tx, principal, request.executionId)) });
}

export async function commitReviewerExecutionResult(tx: EbTransaction, principal: EbPrincipal, request: EbReviewerExecutionResultRequest): Promise<JsonObject> {
  await requireReviewManager(tx, principal, request.engagementId);
  const row = await read(tx, principal, request.executionId);
  const intent = parseIntent(JSON.parse(row.execution_body) as EbJobExecution);
  const caseRow = await readReviewCase(tx, principal, row.review_case_id);
  const snapshot = storedReviewSnapshot(caseRow);
  if (!snapshot) throw new DomainError("conflict", "Reviewer 结果缺少权威快照");
  const result = request.result as unknown as JsonObject;
  for (const field of ["assignmentId", "shardId", "reviewerPrincipal", "reportRevision", "sourceWatermark", "attemptId", "snapshotHash", "manifestHash", "policyDigest"] as const) {
    if (result[field] !== intent[field]) throw new DomainError("conflict", `Reviewer 结果绑定不一致: ${field}`);
  }
  assertSnapshot(intent, snapshot);
  const expectedIds = JSON.parse(row.item_ids) as string[];
  const actualIds = (result.items as JsonItems).map(item => item.itemId);
  if (actualIds.length !== expectedIds.length || actualIds.some((id, index) => id !== expectedIds[index])) throw new DomainError("validation_error", "Reviewer 结果未完整覆盖冻结分片");
  if (row.status === "completed") {
    if (row.result_digest !== digest(result)) throw new DomainError("idempotency_conflict", "Reviewer 结果内容冲突");
    return rememberRequest(tx, principal, "eb.review.execution.result", request as unknown as JsonObject, { created: true, ...output(row) });
  }
  if (row.status !== "begun") throw new DomainError("operation_unknown", "Reviewer 执行未知或已取消，不能提交结果");
  if (row.revision !== request.expectedRevision) throw new DomainError("stale_version", "Reviewer 执行 revision 已过期");
  const rows = (await tx.sql.all<ReviewerRow>("SELECT * FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=?", principal.engagementId, row.review_case_id)).filter(item => item.execution_id !== row.execution_id);
  const aggregate = aggregateReviewerRows(snapshot, [...rows, { ...row, status: "completed", result_body: canonicalJson(result) }]);
  const { commitJobResult } = await import("./jobs.js");
  const jobResult = await commitJobResult(tx, principal, JSON.parse(row.execution_body) as EbJobExecution, result);
  await tx.sql.run("UPDATE eb_reviewer_executions SET status='completed',revision=revision+1,result_body=?,result_digest=?,updated_at=? WHERE engagement_id=? AND execution_id=? AND revision=?",
    canonicalJson(result), digest(result), await tx.sql.now(), principal.engagementId, request.executionId, row.revision);
  if (aggregate?.complete) {
    await tx.sql.run("UPDATE eb_review_cases SET phase='awaiting_planner' WHERE review_case_id=? AND engagement_id=?", row.review_case_id, principal.engagementId);
    await tx.sql.run("UPDATE eb_assignments SET phase='awaiting_planner',revision=revision+1 WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  }
  tx.auditMetadata = { execution_id: request.executionId, review_case_id: row.review_case_id, snapshot_hash: row.snapshot_hash, reviewer_principal: row.reviewer_principal };
  return rememberRequest(tx, principal, "eb.review.execution.result", request as unknown as JsonObject, { created: true, ...output(await read(tx, principal, request.executionId)), job: jobResult });
}

type JsonItems = { itemId: string }[];

export async function unknownReviewerExecution(tx: EbTransaction, principal: EbPrincipal, request: EbReviewerExecutionUnknownRequest): Promise<JsonObject> {
  const row = await read(tx, principal, request.executionId);
  if (row.status === "unknown") return rememberRequest(tx, principal, "eb.review.execution.unknown", request as unknown as JsonObject, { created: false, ...output(row) });
  if (row.status !== "begun") throw new DomainError("conflict", "Reviewer 执行已终结，不能标记 unknown");
  if (row.revision !== request.expectedRevision) throw new DomainError("stale_version", "Reviewer 执行 revision 已过期");
  const now = await tx.sql.now();
  await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL WHERE job_id=? AND status='running'", row.job_id);
  await tx.sql.run("UPDATE eb_reviewer_executions SET status='unknown',revision=revision+1,updated_at=? WHERE engagement_id=? AND execution_id=? AND revision=?", now, principal.engagementId, request.executionId, row.revision);
  const updated = await read(tx, principal, request.executionId);
  await quarantine(tx, updated, "manual_review");
  return rememberRequest(tx, principal, "eb.review.execution.unknown", request as unknown as JsonObject, { created: true, ...output(updated) });
}

export async function cancelReviewerExecution(tx: EbTransaction, principal: EbPrincipal, request: EbReviewerExecutionCancelRequest): Promise<JsonObject> {
  const row = await read(tx, principal, request.executionId);
  if (row.status === "cancelled") return rememberRequest(tx, principal, "eb.review.execution.cancel", request as unknown as JsonObject, { created: false, ...output(row) });
  if (row.status !== "begun") throw new DomainError("conflict", "只有确认未触达 Provider 的执行才能撤销");
  if (row.revision !== request.expectedRevision) throw new DomainError("stale_version", "Reviewer 执行 revision 已过期");
  const now = await tx.sql.now();
  const run = await tx.sql.get<{ body: string; status: string }>("SELECT body,status FROM work_runs WHERE run_id=? AND engagement_id=?", row.run_id, principal.engagementId);
  if (run && !["completed", "failed", "cancelled", "lost"].includes(run.status)) {
    const body = JSON.parse(run.body) as JsonObject;
    await tx.sql.run("UPDATE work_runs SET status='cancelled',body=?,updated_at=? WHERE run_id=? AND generation=?", canonicalJson({ ...body, status: "cancelled", ended_at: now }), now, row.run_id, row.generation);
    const attempt = await tx.sql.get<{ body: string }>("SELECT body FROM attempts WHERE attempt_id=? AND generation=?", row.attempt_id, row.generation);
    const attemptBody = attempt ? JSON.parse(attempt.body) as JsonObject : {};
    await tx.sql.run("UPDATE attempts SET status='cancelled',body=?,updated_at=? WHERE attempt_id=? AND generation=?", canonicalJson({ ...attemptBody, status: "cancelled" }), now, row.attempt_id, row.generation);
  }
  await tx.sql.run("UPDATE eb_jobs SET status='cancelled',active_run_ref=NULL WHERE job_id=? AND active_run_ref=?", row.job_id, row.run_id);
  await tx.sql.run("UPDATE eb_reviewer_executions SET status='cancelled',revision=revision+1,updated_at=? WHERE engagement_id=? AND execution_id=? AND revision=?", now, principal.engagementId, request.executionId, row.revision);
  const updated = await read(tx, principal, request.executionId);
  await quarantine(tx, updated, "manual_review");
  return rememberRequest(tx, principal, "eb.review.execution.cancel", request as unknown as JsonObject, { created: true, ...output(updated) });
}

export async function queryReviewerExecution(tx: EbTransaction, principal: EbPrincipal, request: EbReviewerExecutionQueryRequest): Promise<JsonObject> {
  await requireReviewManager(tx, principal, request.engagementId);
  const row = await tx.sql.get<ReviewerRow>("SELECT * FROM eb_reviewer_executions WHERE engagement_id=? AND execution_id=?", principal.engagementId, request.executionId);
  return row ? { found: true, ...output(row) } : { found: false, executionId: request.executionId };
}

export async function applyAssignmentDecision(tx: EbTransaction, principal: EbPrincipal, request: EbAssignmentDecisionApplyRequest): Promise<JsonObject> {
  await requireControl(tx.sql, principal.engagementId, principal.id);
  const prior = await priorRequest(tx, principal, "eb.assignment.decision.apply", request as unknown as JsonObject);
  if (prior) return prior;
  const decision = request.decision;
  const reviewers = await tx.sql.all<ReviewerRow>("SELECT * FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=?", principal.engagementId, decision.reviewCaseId);
  if (reviewers.some(reviewer => reviewer.assignment_id !== decision.assignmentId || reviewer.snapshot_hash !== decision.snapshotHash)) throw new DomainError("conflict", "Assignment 决策缺少匹配的独立审核结果");
  if (decision.revision !== 1) throw new DomainError("stale_version", "Assignment 决策修订无效");
  const caseRow = await readReviewCase(tx, principal, decision.reviewCaseId);
  const snapshot = storedReviewSnapshot(caseRow);
  if (!snapshot) throw new DomainError("conflict", "Assignment 决策缺少权威审核快照");
  const aggregate = aggregateReviewerRows(snapshot, reviewers);
  if (!aggregate?.complete) throw new DomainError("conflict", "Assignment 决策缺少完整确定性 Reviewer 分片结果");
  const reviewerItems = aggregate.items;
  if (decision.kind === "continue" && reviewerItems.some(item => item.verdict !== "verified")) throw new DomainError("conflict", "未全部通过的审核结果不能继续");
  if (decision.kind === "stop" && reviewerItems.some(item => !["verified", "blocked"].includes(item.verdict))) throw new DomainError("conflict", "未决审核结果不能标记为验证停止");
  const assignment = await tx.sql.get<{ revision: number; phase: string; job_id: string; status: string }>("SELECT a.revision,a.phase,a.job_id,j.status FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.assignment_id=? AND a.engagement_id=?", decision.assignmentId, principal.engagementId);
  if (!assignment) throw new DomainError("authorization_error", "Assignment 不属于当前项目");
  const active = await tx.sql.get<{ active_run_ref: string | null }>("SELECT active_run_ref FROM eb_jobs WHERE job_id=? AND engagement_id=?", assignment.job_id, principal.engagementId);
  const stop = request.physicalStop;
  const sourceFence = snapshot.solverFence;
  const activeRunRef = active?.active_run_ref ?? null;
  if (stop.assignmentId !== decision.assignmentId || stop.decisionId !== decision.decisionId || activeRunRef !== null && stop.runId !== activeRunRef || stop.runId !== sourceFence.runId || stop.attemptId !== sourceFence.attemptId || stop.generation !== sourceFence.generation || stop.managerEpoch !== sourceFence.managerEpoch) throw new DomainError("authorization_error", "物理停止证明未绑定当前决策和旧 Run");
  if (activeRunRef === null && assignment.status !== "completed") throw new DomainError("conflict", "已完成报告才能清空活动执行指针");
  await requireCurrentPhysicalStop(tx, principal, decision.assignmentId, sourceFence, stop);
  const phase = decision.kind === "continue" ? "continuing" : decision.kind === "stop" ? reviewerItems.some(item => item.verdict === "blocked") ? "verified_blocked" : "verified_complete" : "manual_review";
  if ((decision.kind === "continue" || decision.kind === "stop") && (!["exited", "never_started", "absent"].includes(stop.outcome) || !stop.treeExited || !stop.channelsClosed || !stop.ownedJobsReconciled || stop.unresolvedActionIds.length > 0)) throw new DomainError("physical_stop_unknown", "旧 Run 物理停止状态未知或仍在运行");
  if (stop.outcome === "absent" && stop.identity.state !== "unbound") throw new DomainError("invalid_input", "物理身份与停止结果不符");
  if (stop.outcome === "absent" && stop.inventoryDigest === null) throw new DomainError("invalid_input", "absent 停止缺少完整盘点摘要");
  const existing = await tx.sql.get<{ decision_digest: string; receipt_body: string }>("SELECT decision_digest,receipt_body FROM eb_assignment_decisions WHERE engagement_id=? AND assignment_id=?", principal.engagementId, decision.assignmentId);
  const decisionDigest = digest(decision);
  if (existing) {
    if (existing.decision_digest !== decisionDigest) throw new DomainError("idempotency_conflict", "Assignment 已有不同决策");
    throw new DomainError("stale_version", "Assignment 决策回执请求不匹配");
  }
  const changed = await tx.sql.run("UPDATE eb_assignments SET phase=?,revision=revision+1 WHERE assignment_id=? AND engagement_id=? AND revision=? AND phase='awaiting_planner'", phase, decision.assignmentId, principal.engagementId, request.expectedAssignmentRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "Assignment 修订或阶段已过期");
  // 假设审结回写：stop 按验收项级结论写 confirmed / refuted_with_boundary；hold / pause 释放活动分派
  if (decision.kind === "stop" || decision.kind === "hold" || decision.kind === "pause") {
    const manifestRow = await tx.sql.get<{ task_manifest: string; scope_revision: string }>("SELECT task_manifest,scope_revision FROM eb_assignments WHERE assignment_id=? AND engagement_id=?", decision.assignmentId, principal.engagementId);
    const manifest = (manifestRow ? JSON.parse(manifestRow.task_manifest) : {}) as { hypothesisNodeIds?: string[]; hypothesisCriterionItemIds?: string[] };
    if (decision.kind === "stop") {
      await applyHypothesisReviewOutcome(tx.sql, principal.engagementId, { assignmentId: decision.assignmentId, scopeRevision: manifestRow!.scope_revision }, manifest, reviewerItems, [snapshot.reportArtifactRef, ...snapshot.evidence.map(entry => entry.ref)]);
    } else {
      await releaseHypothesisActiveAssignment(tx.sql, principal.engagementId, decision.assignmentId);
    }
  }
  if (decision.kind === "stop") {
    const store = transactionStore(tx);
    const tier2EvidenceRefs = new Set<string>();
    if (phase === "verified_complete") {
      for (const entry of snapshot.evidence) {
        const catalogRow = await tx.sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, entry.ref);
        if (catalogRow) {
          const parsed = JSON.parse(catalogRow.body) as JsonObject;
          if (typeof parsed.category === "string" && TIER2_EVIDENCE_CATEGORIES.has(parsed.category)) {
            tier2EvidenceRefs.add(entry.ref);
          }
        }
      }
    }
    const positiveSourceRefs = phase === "verified_complete"
      ? calibratedPositiveEvidenceRefs(reviewerItems, snapshot, tier2EvidenceRefs)
      : [];
    const isCalibratedPositive = positiveSourceRefs.length > 0;
    const POSITIVE_UPGRADEABLE_STATUSES = new Set([
      "not_tested",
      "queued",
      "in_progress",
      "tested_no_observation",
      "inconclusive",
      "blocked",
      "blocked_by_control",
    ]);
    let evidenceRefs: string[] | undefined;
    const ensureEvidenceRefs = async (): Promise<string[]> => {
      if (!evidenceRefs) {
        evidenceRefs = [];
        const sources = isCalibratedPositive
          ? snapshot.evidence.filter(item => positiveSourceRefs.includes(item.ref))
          : [{ ref: snapshot.reportArtifactRef, hash: snapshot.contentHash }, ...snapshot.evidence];
        for (const source of sources) {
          const evidence = await store.createRecord({
            engagement_id: principal.engagementId, kind: "evidence",
            artifact_ref: { content_ref: source.ref, content_hash: source.hash }, observed_at: await tx.sql.now(),
            statement: `分派 ${snapshot.assignmentId} 的报告 ${snapshot.reportId}@${snapshot.reportRevision}，审核快照 ${snapshot.snapshotHash}，终态决策 ${decision.decisionId}`,
            limitations: [isCalibratedPositive ? "独立审核基于经校准漏洞阳性证据确认阳性" : "仅证明冻结分派已审核，不推断漏洞阳性"],
            provenance: { host_id: principal.id, producer_id: principal.id, source_kind: "host" },
          }, "L1");
          evidenceRefs.push(evidence.id);
        }
      }
      return evidenceRefs;
    };
    const commitPositiveUpgrade = async (cell: CoverageCell): Promise<void> => {
      const refs = await ensureEvidenceRefs();
      const prevRefs = cell.evidence_refs ?? [];
      const mergedEvidenceRefs = [...new Set([...prevRefs, ...refs])];
      const hasLimitation = cell.limitations.includes("经校准漏洞阳性证据确认");
      if (cell.status === "positive" && mergedEvidenceRefs.length === prevRefs.length && hasLimitation) {
        return;
      }
      const nextLimitations = hasLimitation
        ? cell.limitations
        : [...cell.limitations, "经校准漏洞阳性证据确认"];
      await store.commit({
        ...cell,
        status: "positive",
        tested_at: await tx.sql.now(),
        evidence_refs: mergedEvidenceRefs,
        limitations: nextLimitations,
      }, "L1", undefined, { operation: "eb.assignment.decision.apply", principal: principal.id, engagement_id: principal.engagementId }, true, Number(cell.version));
    };

    const handledCellIds = new Set<string>();
    for (const cellId of snapshot.coverageCellRefs) {
      handledCellIds.add(cellId);
      const cell = await store.get(cellId) as CoverageCell | undefined;
      if (!cell || cell.kind !== "coverage" || cell.engagement_id !== principal.engagementId) throw new DomainError("conflict", "终态决策缺少本项目覆盖单元");
      if (phase === "verified_complete" && isCalibratedPositive) {
        // 单向阳性升级矩阵：允许从非阳性可升级状态升为 positive；已为 positive 则合并去重 evidence_refs。
        if (cell.status === "positive" || POSITIVE_UPGRADEABLE_STATUSES.has(cell.status)) {
          await commitPositiveUpgrade(cell);
        }
        continue;
      }
      // 非阳性结案：绝不降级已为 positive 的单元；仅对初始态写入 tested_no_observation / blocked。
      if (cell.status === "positive") continue;
      if (!["not_tested", "queued", "in_progress"].includes(cell.status)) continue;
      const refs = await ensureEvidenceRefs();
      await store.commit({
        ...cell,
        status: phase === "verified_blocked" ? "blocked" : "tested_no_observation",
        tested_at: await tx.sql.now(),
        evidence_refs: [...new Set([...(cell.evidence_refs ?? []), ...refs])],
        limitations: phase === "verified_blocked"
          ? [...cell.limitations, "独立审核确认测试受阻"]
          : cell.limitations,
      }, "L1", undefined, { operation: "eb.assignment.decision.apply", principal: principal.id, engagement_id: principal.engagementId }, true, Number(cell.version));
    }

    // 自适应分派定向阳性目标单元：仅限 adaptive 分派在经校准阳性结案时按单向升级矩阵写入，非阳性结案零写入。
    if (
      phase === "verified_complete"
      && isCalibratedPositive
      && snapshot.taskManifest.species === "adaptive"
      && Array.isArray(snapshot.taskManifest.positiveTargetCellRefs)
    ) {
      for (const cellId of snapshot.taskManifest.positiveTargetCellRefs) {
        if (handledCellIds.has(cellId)) continue;
        handledCellIds.add(cellId);
        const cell = await store.get(cellId) as CoverageCell | undefined;
        if (!cell || cell.kind !== "coverage" || cell.engagement_id !== principal.engagementId) {
          throw new DomainError("conflict", "终态决策缺少本项目目标阳性覆盖单元");
        }
        if (cell.status === "positive" || POSITIVE_UPGRADEABLE_STATUSES.has(cell.status)) {
          await commitPositiveUpgrade(cell);
        }
      }
    }
  }
  // 防死循环自动回退：派生分派终态结案的同一事务内，无果派生达上限的线索自动受限 deferred。
  if (phase === "verified_complete" || phase === "verified_blocked") await autoDeferExhaustedLeads(tx, principal, decision.assignmentId);
  await tx.sql.run("UPDATE eb_review_cases SET phase='awaiting_planner' WHERE review_case_id=? AND engagement_id=?", decision.reviewCaseId, principal.engagementId);
  const receipt = { engagementId: principal.engagementId, assignmentId: decision.assignmentId, decisionId: decision.decisionId, decisionDigest, phase, assignmentRevision: request.expectedAssignmentRevision + 1 };
  await tx.sql.run("INSERT INTO eb_assignment_decisions(engagement_id,assignment_id,decision_id,decision_revision,decision_digest,decision_body,physical_stop_body,phase,assignment_revision,request_id,receipt_body,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    principal.engagementId, decision.assignmentId, decision.decisionId, decision.revision, decisionDigest, canonicalJson(decision), canonicalJson(stop), phase, receipt.assignmentRevision, request.requestId, canonicalJson(receipt), await tx.sql.now());
  // 同事务写入可审计业务域事件（domain: "review_decision"），驱动模型 Observer 审计水位屏障闭环。
  await appendDomainEvent(tx, principal, {
    domain: "review_decision",
    entityId: decision.decisionId,
    revision: receipt.assignmentRevision,
    idempotencyKey: `${request.requestId}:review-decision`,
    payload: {
      assignmentId: decision.assignmentId,
      reviewCaseId: decision.reviewCaseId,
      kind: decision.kind,
      phase,
      snapshotHash: decision.snapshotHash,
    },
  });
  tx.auditMetadata = { assignment_id: decision.assignmentId, decision_id: decision.decisionId, decision_digest: decisionDigest, phase };
  // 花名册终态与候选屏障闭环：终态结案把绑定该分派的执行成员置为 retired，并结清其复测绑定的候选发现与配对 eb_candidates。
  if (["verified_complete", "verified_blocked", "manual_review"].includes(phase)) {
    await retireExecutionRoster(tx, principal.engagementId, decision.assignmentId);
    await closeFindingCandidateForAssignment(tx, principal.engagementId, decision.assignmentId, phase === "verified_complete" ? "confirmed" : "dismissed", `assignment_decision:${decision.decisionId}:${phase}`);
  }
  return rememberRequest(tx, principal, "eb.assignment.decision.apply", request as unknown as JsonObject, receipt);
}
