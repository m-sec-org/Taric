import type { EbCollabBoardAppendRequest, EbFindingCandidate, EbFindingCandidateDisposition, EbFindingCandidateDisposeRequest, EbFindingCandidateDisposeResult, EbFindingCandidateQueryRequest, EbFindingCandidateQueryResult, EbFindingCandidateSubmitRequest, EbFindingCandidateSubmitResult, EbFindingClaim, EbPrincipal, JsonObject } from "@taric/schemas";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { canonicalJson, digest } from "./digest.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest, requireNewExecution } from "./processing-authorization.js";
import { completeLeadCandidate } from "./candidates.js";
import { appendCollabBoardMessage, retireExecutionRoster } from "./collab.js";

/** 配对 eb_candidates 的消费策略版本：Retester/Reviewer 独立核验候选发现。 */
const FINDING_CANDIDATE_POLICY_REVISION = "finding-candidate/1";
const FINDING_CANDIDATE_TTL_MS = 30 * 24 * 3600 * 1000;
/** SP-2 Tier 2 类别：命令与 TTY 证据只能作为辅助材料，不得充当 Finding 的最低证据。 */
const TIER2_CATEGORIES = new Set(["command-evidence", "tty-evidence"]);
const SUBMIT_OPERATION = "eb.finding-candidate.submit";
const DISPOSE_OPERATION = "eb.finding-candidate.dispose";

type FindingCandidateRow = {
  engagement_id: string;
  candidate_id: string;
  assignment_id: string;
  run_id: string;
  author_member: string;
  claim_body: string;
  evidence_refs: string;
  status: EbFindingCandidate["status"];
  retest_assignment_id: string | null;
  disposition: EbFindingCandidateDisposition | null;
  disposition_reason: string | null;
  revision: number;
  created_at: string;
  updated_at: string;
};

function candidateFromRow(row: FindingCandidateRow): EbFindingCandidate {
  return {
    engagementId: row.engagement_id,
    candidateId: row.candidate_id,
    assignmentId: row.assignment_id,
    runId: row.run_id,
    authorMember: row.author_member,
    claim: JSON.parse(row.claim_body) as EbFindingClaim,
    evidenceRefs: JSON.parse(row.evidence_refs) as string[],
    status: row.status,
    retestAssignmentId: row.retest_assignment_id,
    disposition: row.disposition,
    dispositionReason: row.disposition_reason,
    revision: Number(row.revision),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function candidateRow(tx: EbTransaction, engagementId: string, candidateId: string): Promise<FindingCandidateRow | undefined> {
  return await tx.sql.get<FindingCandidateRow>("SELECT * FROM eb_finding_candidates WHERE engagement_id=? AND candidate_id=?", engagementId, candidateId);
}

function requireSameEngagement(principal: EbPrincipal, engagementId: string, roles: ReadonlySet<EbPrincipal["role"]>, message: string): void {
  if (!roles.has(principal.role) || principal.engagementId !== engagementId) throw new DomainError("authorization_error", message);
}

/** 校验 runId 确属 assignmentId 的分派（run → work_item → job → assignment），返回分派行。 */
async function requireAssignmentRun(tx: EbTransaction, engagementId: string, assignmentId: string, runId: string): Promise<void> {
  const run = await tx.sql.get<{ work_item_id: string }>("SELECT work_item_id FROM work_runs WHERE engagement_id=? AND run_id=?", engagementId, runId);
  const job = run ? await tx.sql.get<{ job_id: string }>("SELECT job_id FROM eb_jobs WHERE work_item_id=?", run.work_item_id) : undefined;
  const assignment = job ? await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_assignments WHERE engagement_id=? AND assignment_id=? AND job_id=?", engagementId, assignmentId, job.job_id) : undefined;
  if (!assignment) throw new DomainError("authorization_error", "候选发现提交的 runId 不属于当前分派");
}

/** 逐条核验最低证据：同项目已验证可用的固定 Artifact、非 Tier 2 类别，且属于当前 run（私有）或共享来源；拒绝跨分派私有证据盗用。 */
async function requireEvidenceSources(tx: EbTransaction, engagementId: string, assignmentId: string, runId: string, refs: readonly string[]) {
  const sources: { ref: string; hash: string; watermark: number; visibility: "shared" | "assignment_private"; assignmentId: string | null }[] = [];
  for (const ref of refs) {
    const catalog = await tx.sql.get<{ version: number; work_run_id: string | null; category: string | null; body: string }>("SELECT version,work_run_id,category,body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", engagementId, ref);
    const body = catalog ? JSON.parse(catalog.body) as { content_hash?: unknown; content_status?: unknown; integrity_status?: unknown } : undefined;
    if (!catalog || body?.content_status !== "available" || body?.integrity_status !== "verified" || typeof body.content_hash !== "string") {
      throw new DomainError("authorization_error", "候选发现的最低证据必须是同项目已验证的固定 Artifact");
    }
    if (catalog.category !== null && TIER2_CATEGORIES.has(catalog.category)) {
      throw new DomainError("authorization_error", "候选发现的最低证据不能是 Tier 2 命令/TTY 证据");
    }
    if (catalog.work_run_id !== null && catalog.work_run_id !== runId) {
      throw new DomainError("authorization_error", "候选发现的最低证据不能引用其他分派的私有 Artifact");
    }
    sources.push({ ref, hash: body.content_hash, watermark: Number(catalog.version), visibility: catalog.work_run_id === null ? "shared" : "assignment_private", assignmentId: catalog.work_run_id === null ? null : assignmentId });
  }
  return sources;
}

function pairedCandidateDisposition(candidateId: string, disposition: EbFindingCandidateDisposition, reason: string): Exclude<import("@taric/schemas").EbCandidateState["scopeDisposition"], { kind: "unresolved" }> {
  const authorizationRef = `finding-candidate:${candidateId}`;
  return disposition === "confirmed"
    ? { kind: "covered", coverageRef: authorizationRef, authorizationRef }
    : { kind: "excluded", reason, authorizationRef, limitationRef: authorizationRef };
}

/** 结单个已登记候选：status=closed 并同事务完成配对 eb_candidates（消除 candidate_incomplete 封板屏障）；已关闭候选幂等返回当前修订。 */
async function closeRegisteredCandidate(tx: EbTransaction, engagementId: string, candidateId: string, expectedRevision: number | undefined, disposition: EbFindingCandidateDisposition, reason: string): Promise<number> {
  const row = await candidateRow(tx, engagementId, candidateId);
  if (!row) throw new DomainError("validation_error", "候选发现不存在");
  if (row.status === "closed") return row.revision;
  if (expectedRevision !== undefined && row.revision !== expectedRevision) throw new DomainError("conflict", "候选发现 revision 已过期");
  const now = await tx.sql.now();
  const changed = await tx.sql.run("UPDATE eb_finding_candidates SET status='closed',disposition=?,disposition_reason=?,revision=revision+1,updated_at=? WHERE engagement_id=? AND candidate_id=? AND revision=? AND status<>'closed'", disposition, reason, now, engagementId, candidateId, row.revision);
  if (changed.changes !== 1) throw new DomainError("conflict", "候选发现结案 CAS 失败");
  await completeLeadCandidate(tx, engagementId, candidateId, pairedCandidateDisposition(candidateId, disposition, reason));
  return row.revision + 1;
}

/** Solver 写回候选发现：强校验署名花名册、run 归属与 Tier 1 证据来源，同事务登记 eb_finding_candidates(open)、配对 eb_candidates 与 finding_candidate_notice。 */
export async function submitFindingCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbFindingCandidateSubmitRequest): Promise<EbFindingCandidateSubmitResult> {
  validateContract("ebFindingCandidateSubmitRequest", input);
  requireSameEngagement(principal, input.engagementId, new Set(["host"]), "候选发现写回只允许同项目批准主机");
  const prior = await priorRequest(tx, principal, SUBMIT_OPERATION, input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbFindingCandidateSubmitResult), duplicate: true };
  }
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id);
  await requireAssignmentRun(tx, principal.engagementId, input.assignmentId, input.runId);
  // 署名必须是绑定当前分派的真实 Solver 花名册成员，杜绝冒名广播。
  const member = await tx.sql.get<{ role_kind: string; assignment_id: string | null }>("SELECT role_kind,assignment_id FROM eb_roster_members WHERE engagement_id=? AND name=?", principal.engagementId, input.authorMember);
  if (!member || member.role_kind !== "solver" || member.assignment_id !== input.assignmentId) {
    throw new DomainError("authorization_error", "候选发现必须由当前分派的 Solver 花名册成员署名");
  }
  if (await candidateRow(tx, principal.engagementId, input.claim.candidateId)) throw new DomainError("idempotency_conflict", "候选发现标识已绑定其他请求");
  const sources = await requireEvidenceSources(tx, principal.engagementId, input.assignmentId, input.runId, input.claim.minimumEvidenceRefs);
  const now = await tx.sql.now();
  const intake = await intakeFindingCandidate(tx, principal, control.execution_generation, input.requestId, input.claim.candidateId, sources, now);
  await tx.sql.run(
    "INSERT INTO eb_finding_candidates(engagement_id,candidate_id,assignment_id,run_id,author_member,claim_body,evidence_refs,status,retest_assignment_id,disposition,disposition_reason,revision,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,NULL,NULL,NULL,1,?,?)",
    principal.engagementId, input.claim.candidateId, input.assignmentId, input.runId, input.authorMember, canonicalJson(input.claim as unknown as JsonObject), canonicalJson(input.claim.minimumEvidenceRefs), "open", now, now,
  );
  const messageId = uuidv7();
  const notice: EbCollabBoardAppendRequest = {
    engagementId: principal.engagementId,
    requestId: `finding-candidate-notice:${input.requestId}`,
    messageId,
    kind: "finding_candidate_notice",
    authorMember: input.authorMember,
    mentions: ["reviewer", "planner"],
    workGroupId: null,
    assignmentId: input.assignmentId,
    sourceRefs: [...input.claim.minimumEvidenceRefs],
    trustTier: "model_summary",
    confidence: "observed",
    summary: `候选发现 ${input.claim.candidateId}（${input.claim.claimType}/${input.claim.severity}）已写回，待独立 Reviewer 复核与 Retester 验证`,
    correlationId: input.claim.candidateId,
    hopCount: 0,
    payloadDigest: digest(canonicalJson(input.claim as unknown as JsonObject)),
    createdAt: now,
  };
  await appendCollabBoardMessage(tx, principal, notice);
  const result: EbFindingCandidateSubmitResult = { engagementId: principal.engagementId, requestId: input.requestId, candidateId: input.claim.candidateId, status: "open", revision: 1, intakeSequence: intake, collabMessageId: messageId, duplicate: false };
  validateContract("ebFindingCandidateSubmitResult", result);
  return rememberRequest(tx, principal, SUBMIT_OPERATION, input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbFindingCandidateSubmitResult;
}

/** 与线索 intake 同款的配对候选登记：写入 eb_candidates(unresolved) 进入候选屏障，直至 Retester 结案或显式处置。 */
async function intakeFindingCandidate(tx: EbTransaction, principal: EbPrincipal, executionGeneration: number, requestId: string, candidateId: string, sources: ReturnType<typeof requireEvidenceSources> extends Promise<infer T> ? T : never, now: string): Promise<number> {
  const watermark = Number((await tx.sql.get<{ value: number | null }>("SELECT MAX(intake_sequence) AS value FROM eb_candidates WHERE engagement_id=?", principal.engagementId))?.value ?? 0);
  const pending = Number((await tx.sql.get<{ value: number }>("SELECT COUNT(*) AS value FROM eb_candidates WHERE engagement_id=? AND consumer_state IN ('pending','running')", principal.engagementId))!.value);
  const control = await tx.sql.get<{ launch_gate: string }>("SELECT launch_gate FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  await tx.sql.run(
    `INSERT INTO eb_candidates(engagement_id,candidate_id,request_id,execution_generation,intake_sequence,revision,source_refs,source_watermark,created_at,expires_at,consumer_kind,policy_revision,queue,scope_disposition,consumer_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    principal.engagementId, candidateId, `finding-candidate:${requestId}`, executionGeneration, watermark + 1, 1,
    JSON.stringify(sources), sources.reduce((max, source) => Math.max(max, source.watermark), 0),
    now, new Date(Date.parse(now) + FINDING_CANDIDATE_TTL_MS).toISOString(),
    "evidence_admission", FINDING_CANDIDATE_POLICY_REVISION, control?.launch_gate === "open" ? "execution" : "post_seal",
    JSON.stringify({ kind: "unresolved" }), pending >= 256 ? "manual_review" : "pending",
  );
  return watermark + 1;
}

export async function queryFindingCandidates(tx: EbTransaction, principal: EbPrincipal, input: EbFindingCandidateQueryRequest): Promise<EbFindingCandidateQueryResult> {
  validateContract("ebFindingCandidateQueryRequest", input);
  requireSameEngagement(principal, input.engagementId, new Set(["host", "operator"]), "候选发现查询只允许同项目身份");
  tx.auditSuppressed = true;
  const clauses = ["engagement_id=?"];
  const params: (string | number)[] = [input.engagementId];
  if (input.assignmentId !== undefined) { clauses.push("assignment_id=?"); params.push(input.assignmentId); }
  if (input.candidateId !== undefined) { clauses.push("candidate_id=?"); params.push(input.candidateId); }
  if (input.status !== undefined) { clauses.push("status=?"); params.push(input.status); }
  const where = clauses.join(" AND ");
  const total = Number((await tx.sql.get<{ value: number }>(`SELECT COUNT(*) AS value FROM eb_finding_candidates WHERE ${where}`, ...params))!.value);
  const rows = await tx.sql.all<FindingCandidateRow>(`SELECT * FROM eb_finding_candidates WHERE ${where} ORDER BY created_at,candidate_id LIMIT ?`, ...params, input.limit ?? 100);
  return { engagementId: input.engagementId, items: rows.map(candidateFromRow), total };
}

/** 显式处置候选发现（Reviewer/操作员）：open/linked_retest -> closed，并同事务结清配对 eb_candidates 屏障。 */
export async function disposeFindingCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbFindingCandidateDisposeRequest): Promise<EbFindingCandidateDisposeResult> {
  validateContract("ebFindingCandidateDisposeRequest", input);
  requireSameEngagement(principal, input.engagementId, new Set(["host", "operator"]), "候选发现处置只允许同项目身份");
  const prior = await priorRequest(tx, principal, DISPOSE_OPERATION, input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return prior as unknown as EbFindingCandidateDisposeResult;
  }
  const current = await candidateRow(tx, principal.engagementId, input.candidateId);
  if (!current) throw new DomainError("validation_error", "候选发现不存在");
  if (current.status === "closed" || current.revision !== input.expectedRevision) throw new DomainError("conflict", "候选发现已结案或 revision 已过期");
  const revision = await closeRegisteredCandidate(tx, principal.engagementId, input.candidateId, input.expectedRevision, input.disposition, input.reason);
  const result: EbFindingCandidateDisposeResult = { engagementId: principal.engagementId, requestId: input.requestId, candidateId: input.candidateId, status: "closed", revision, disposition: input.disposition };
  validateContract("ebFindingCandidateDisposeResult", result);
  return rememberRequest(tx, principal, DISPOSE_OPERATION, input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbFindingCandidateDisposeResult;
}

/** Retester 分派（eb.retester.dispatch）绑定候选：open -> linked_retest。 */
export async function markFindingCandidateLinkedRetest(tx: EbTransaction, engagementId: string, candidateId: string, retestAssignmentId: string): Promise<void> {
  const now = await tx.sql.now();
  const changed = await tx.sql.run("UPDATE eb_finding_candidates SET status='linked_retest',retest_assignment_id=?,revision=revision+1,updated_at=? WHERE engagement_id=? AND candidate_id=? AND status='open'", retestAssignmentId, now, engagementId, candidateId);
  if (changed.changes !== 1) throw new DomainError("conflict", "候选发现不在 open 状态，无法绑定复测分派");
}

/** Retester 分派结案（applyAssignmentDecision 终态）时关闭其绑定的全部候选并结清配对屏障；返回被关闭的候选标识。 */
/**
 * 分派被取消或移交（物理收敛、规划兜底清理、stop_*、continuation）时的统一收口：
 * 绑定该分派的执行花名册成员退役，其复测绑定的候选发现以 dismissed 结清并同步解除配对 eb_candidates 屏障。
 */
export async function retireCancelledAssignment(tx: EbTransaction, engagementId: string, assignmentId: string, reason: string): Promise<void> {
  await retireExecutionRoster(tx, engagementId, assignmentId);
  await closeFindingCandidateForAssignment(tx, engagementId, assignmentId, "dismissed", reason);
}

export async function closeFindingCandidateForAssignment(tx: EbTransaction, engagementId: string, retestAssignmentId: string, disposition: EbFindingCandidateDisposition, reason: string): Promise<string[]> {
  const rows = await tx.sql.all<{ candidate_id: string }>("SELECT candidate_id FROM eb_finding_candidates WHERE engagement_id=? AND retest_assignment_id=? AND status<>'closed' ORDER BY created_at,candidate_id", engagementId, retestAssignmentId);
  for (const row of rows) await closeRegisteredCandidate(tx, engagementId, row.candidate_id, undefined, disposition, reason);
  return rows.map(row => row.candidate_id);
}
