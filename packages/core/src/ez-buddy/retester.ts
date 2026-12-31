import type { EbPrincipal, EbRetesterDispatchRequest, EbRetesterDispatchResult, EbRetesterQueryRequest, EbRetesterQueryResult, EbRetesterRequestSummary, EbRetesterRequestStatus, EbRetesterRequestRequest, EbRetesterRequestResult, EbFindingClaim, JsonObject } from "@taric/schemas";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest, requireNewExecution } from "./processing-authorization.js";
import { createAssignment } from "./jobs.js";
import { countOccupiedSolverJobs } from "./planner-capacity.js";
import type { JobRow } from "./processing-authorization.js";
import { markFindingCandidateLinkedRetest } from "./finding-candidates.js";

const REQUEST_OPERATION = "eb.retester.request";
const DISPATCH_OPERATION = "eb.retester.dispatch";

function requireHost(principal: EbPrincipal, engagementId: string, message: string): void {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", message);
}

/**
 * Retester 分派的花名册名唯一来源：按候选标识确定性分配，杜绝 Manager 侧再生成幽灵成员。
 * 取 uuidv7 随机尾段 12 位（20 字符）以满足 EZ-Buddy 动态成员名 24 字符上限；时间戳前缀对同毫秒候选不唯一，故不取前段。
 */
export function retesterRosterName(candidateId: string): string {
  return `retester-${candidateId.replace(/-/g, "").slice(-12)}`;
}

/** 复测请求只能由 Reviewer 发起（spec 6.5）：登记 eb_retest_requests(requested)，不直接创建作业。 */
export async function requestRetest(tx: EbTransaction, principal: EbPrincipal, input: EbRetesterRequestRequest): Promise<EbRetesterRequestResult> {
  validateContract("ebRetesterRequestRequest", input);
  requireHost(principal, input.engagementId, "复测请求只允许同项目批准主机");
  const prior = await priorRequest(tx, principal, REQUEST_OPERATION, input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbRetesterRequestResult), duplicate: true };
  }
  await requireNewExecution(tx.sql, principal.engagementId, principal.id);
  const candidate = await tx.sql.get<{ status: string }>("SELECT status FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", principal.engagementId, input.candidateId);
  if (!candidate) throw new DomainError("validation_error", "候选发现不存在");
  if (candidate.status !== "open") throw new DomainError("conflict", "候选发现不在 open 状态，不能发起复测");
  if (await tx.sql.get("SELECT 1 FROM eb_retest_requests WHERE engagement_id=? AND candidate_id=?", principal.engagementId, input.candidateId)) {
    throw new DomainError("idempotency_conflict", "候选发现已绑定其他复测请求");
  }
  const now = await tx.sql.now();
  const retestRequestId = uuidv7();
  await tx.sql.run("INSERT INTO eb_retest_requests(engagement_id,request_id,candidate_id,initiator_role,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?)", principal.engagementId, retestRequestId, input.candidateId, input.initiatorRole, "requested", now, now);
  const result: EbRetesterRequestResult = { engagementId: principal.engagementId, requestId: input.requestId, retestRequestId, candidateId: input.candidateId, status: "requested", duplicate: false };
  validateContract("ebRetesterRequestResult", result);
  return rememberRequest(tx, principal, REQUEST_OPERATION, input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbRetesterRequestResult;
}

/** 当前计划修订的并发上限（与 createAssignment 同源）；缺省计划不设上限。 */
async function planConcurrencyLimit(tx: EbTransaction, engagementId: string): Promise<{ limit: number; deadlineAt: string | null; planRevision: string | null }> {
  const engagementRow = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=?", engagementId, engagementId);
  const planRevision = engagementRow ? (JSON.parse(engagementRow.body) as { eb_workbench?: { currentPlanRevision?: string } }).eb_workbench?.currentPlanRevision : undefined;
  if (!planRevision) return { limit: 0, deadlineAt: null, planRevision: null };
  const planRow = await tx.sql.get<{ body: string }>("SELECT body FROM eb_test_plans WHERE engagement_id=? AND plan_revision=?", engagementId, planRevision);
  const plan = planRow ? JSON.parse(planRow.body) as { concurrencyLimit?: unknown; budgets?: { deadlineAt?: string } } : undefined;
  const limit = plan?.concurrencyLimit;
  return { limit: typeof limit === "number" && Number.isSafeInteger(limit) && limit > 0 ? limit : 0, deadlineAt: plan?.budgets?.deadlineAt ?? null, planRevision };
}

/** Retester 正式分派：容量满时 deferred_capacity（不超卖 concurrencyLimit）；空闲时经 createAssignment(species=retester) 创建分派与作业并绑定候选。 */
export async function dispatchRetester(tx: EbTransaction, principal: EbPrincipal, input: EbRetesterDispatchRequest): Promise<EbRetesterDispatchResult> {
  validateContract("ebRetesterDispatchRequest", input);
  requireHost(principal, input.engagementId, "复测分派只允许同项目批准主机");
  const prior = await priorRequest(tx, principal, DISPATCH_OPERATION, input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbRetesterDispatchResult), duplicate: true };
  }
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id, true);
  const requestRow = await tx.sql.get<{ candidate_id: string; status: string }>("SELECT candidate_id,status FROM eb_retest_requests WHERE engagement_id=? AND request_id=?", principal.engagementId, input.retestRequestId);
  if (!requestRow) throw new DomainError("validation_error", "复测请求不存在");
  if (requestRow.status !== "requested") throw new DomainError("conflict", "复测请求已被分派或取消");
  const candidate = await tx.sql.get<{ status: string; claim_body: string }>("SELECT status,claim_body FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", principal.engagementId, requestRow.candidate_id);
  if (!candidate || candidate.status !== "open") throw new DomainError("conflict", "候选发现不在 open 状态，不能分派复测");
  const claim = JSON.parse(candidate.claim_body) as EbFindingClaim;

  const jobs = await tx.sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=?", principal.engagementId);
  const plan = await planConcurrencyLimit(tx, principal.engagementId);
  if (plan.limit > 0 && await countOccupiedSolverJobs(tx.sql, principal.engagementId, jobs) >= plan.limit) {
    // 容量推迟不是终态：不记忆请求结果，宿主可以在槽位释放后用同一请求号重试。
    const deferred: EbRetesterDispatchResult = { engagementId: principal.engagementId, retestRequestId: input.retestRequestId, status: "deferred_capacity", duplicate: false };
    validateContract("ebRetesterDispatchResult", deferred);
    return deferred;
  }

  const rosterName = retesterRosterName(requestRow.candidate_id);
  const projection = await tx.sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND scope_revision=? ORDER BY plan_revision DESC LIMIT 1", principal.engagementId, claim.scopeRevision);
  if (!projection) throw new DomainError("validation_error", "计划尚未建立真实覆盖清单");
  const scopeRow = await tx.sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", principal.engagementId, claim.scopeRevision);
  const validUntil = scopeRow ? (JSON.parse(scopeRow.body) as { validUntil?: string }).validUntil : undefined;
  const fallbackDeadline = new Date(Date.parse(await tx.sql.now()) + 3600_000).toISOString();
  const deadlineAt = new Date(Math.min(...[plan.deadlineAt, validUntil, fallbackDeadline].filter((value): value is string => typeof value === "string").map(Date.parse))).toISOString();
  const taskManifest = {
    title: `复测：${claim.claimType}`,
    objective: `独立复测候选发现 ${requestRow.candidate_id}（clean_verify 零前置继承）。只做候选核验，不做整改治理。`,
    acceptanceCriteria: [claim.acceptanceCriteria],
    coverageManifestRef: projection.manifest_ref,
    coverageCellRefs: [],
    sourceRefs: [...claim.minimumEvidenceRefs],
    credentialRefs: [],
    species: "retester" as const,
    assetScope: [claim.assetId],
    rosterName,
    retest: { candidateId: requestRow.candidate_id, claimType: claim.claimType, minimumEvidenceRefs: [...claim.minimumEvidenceRefs] },
  };
  const assignment = await createAssignment(tx, principal, {
    engagementId: principal.engagementId,
    requestId: `retester:dispatch:${input.requestId}`,
    expectedRevision: control.revision,
    scopeRevision: claim.scopeRevision,
    deadlineAt,
    budget: input.budget as unknown as JsonObject,
    processingAuthorizationRef: input.processingAuthorizationRef,
    taskManifest,
  }, { jobKind: "retester" });
  await markFindingCandidateLinkedRetest(tx, principal.engagementId, requestRow.candidate_id, String(assignment.assignmentId));
  await tx.sql.run("UPDATE eb_retest_requests SET status='dispatched',retest_assignment_id=?,job_id=?,updated_at=? WHERE engagement_id=? AND request_id=? AND status='requested'", assignment.assignmentId, assignment.jobId, await tx.sql.now(), principal.engagementId, input.retestRequestId);
  const result: EbRetesterDispatchResult = { engagementId: principal.engagementId, retestRequestId: input.retestRequestId, status: "dispatched", assignmentId: String(assignment.assignmentId), jobId: String(assignment.jobId), workItemId: String(assignment.workItemId), rosterName, duplicate: false };
  validateContract("ebRetesterDispatchResult", result);
  return rememberRequest(tx, principal, DISPATCH_OPERATION, input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbRetesterDispatchResult;
}

/** 复测请求查询（宿主与操作员）：供 Manager 驱动 `requested` 请求的正式分派与推迟重试。 */
export async function queryRetests(tx: EbTransaction, principal: EbPrincipal, input: EbRetesterQueryRequest): Promise<EbRetesterQueryResult> {
  validateContract("ebRetesterQueryRequest", input);
  requireHost(principal, input.engagementId, "复测请求查询只允许同项目批准主机");
  const limit = Math.min(Math.max(input.limit ?? 100, 1), 200);
  const rows = await tx.sql.all<{ request_id: string; candidate_id: string; status: string; retest_assignment_id: string | null; job_id: string | null; claim_body: string }>(
    `SELECT r.request_id, r.candidate_id, r.status, r.retest_assignment_id, r.job_id, c.claim_body FROM eb_retest_requests r
     JOIN eb_finding_candidates c ON c.engagement_id=r.engagement_id AND c.candidate_id=r.candidate_id
     WHERE r.engagement_id=? ${input.status ? "AND r.status=?" : ""} ORDER BY r.created_at, r.request_id LIMIT ?`,
    ...(input.status ? [principal.engagementId, input.status, limit] : [principal.engagementId, limit]),
  );
  const items = rows.map(row => {
    const claim = JSON.parse(row.claim_body) as EbFindingClaim;
    const item: EbRetesterRequestSummary = { retestRequestId: row.request_id, candidateId: row.candidate_id, status: row.status as EbRetesterRequestStatus, retestAssignmentId: row.retest_assignment_id, jobId: row.job_id, minimumEvidenceRefs: [...claim.minimumEvidenceRefs] };
    validateContract("ebRetesterRequestSummary", item);
    return item;
  });
  const result: EbRetesterQueryResult = { engagementId: principal.engagementId, items, total: items.length };
  validateContract("ebRetesterQueryResult", result);
  return result;
}
