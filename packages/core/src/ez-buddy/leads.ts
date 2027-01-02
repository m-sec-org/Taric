import type {
  EbLeadIntakeRequest, EbLeadIntakeResult, EbLeadItem, EbLeadQueryRequest, EbLeadQueryResult,
  EbLeadDisposeRequest, EbLeadDisposeResult, EbLeadStatus, EbLeadAction, EbLeadRetentionRequest, EbLeadRetentionResult,
  EbReviewObservationEscalateRequest, EbReviewObservationEscalateResult, EbSourceRef, EbPrincipal, JsonObject, JsonValue,
} from "@taric/schemas";
import { ContractValidationError as DomainError, UUID_V7_PATTERN } from "../validation.js";
import { uuidv7 } from "../identity.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import { digest } from "./digest.js";
import { priorRequest, rememberRequest, requireNewExecution, requireControl } from "./processing-authorization.js";
import { validateArtifactSource, validatePrivateAssignment } from "./source-acl.js";
import { encodeCursor, decodeCursor } from "./manager-snapshot.js";
import { readReviewCase, storedReviewSnapshot } from "./reviews.js";
import { completeLeadCandidate } from "./candidates.js";
import { appendDomainEvent } from "./events.js";
import type { EzBuddyConfiguration } from "./types.js";

/** 线索信任级固定 L0；扫描器信号/截断预览/单次异常永不自动升级为已确认结论。 */
const LEAD_TRUST = "L0" as const;
/** 防死循环回退（借鉴 BreachWeave HypothesisBacklog）：同一线索第 3 次派生无果即自动受限 deferred，禁止第 4 次自动派生。 */
export const MAX_LEAD_ATTEMPTS = 3;
const TERMINAL_ASSIGNMENT_PHASES = ["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"] as const;
/** 配对消费追踪项的 Authority 固定有效期；到期只关闭追踪项，绝不处置线索本体。 */
const LEAD_CANDIDATE_TTL_MS = 30 * 24 * 3600 * 1000;
const TERMINAL: readonly EbLeadStatus[] = ["verified", "dismissed", "superseded"];
const TRANSITIONS: Readonly<Record<EbLeadStatus, readonly EbLeadAction[]>> = {
  undigested: ["assign", "defer", "verify", "dismiss", "supersede"],
  assigned: ["verify", "dismiss", "defer", "supersede", "reopen"],
  deferred: ["assign", "verify", "dismiss", "supersede", "reopen"],
  verified: [],
  dismissed: ["reopen"],
  superseded: ["reopen"],
};
const ACTION_STATUS: Readonly<Record<EbLeadAction, EbLeadStatus>> = {
  assign: "assigned", defer: "deferred", verify: "verified", dismiss: "dismissed", supersede: "superseded", reopen: "undigested",
};
const queryOperation = "eb.lead.query";

type LeadRow = {
  engagement_id: string; execution_generation: number; lead_id: string; revision: number; kind: EbLeadItem["kind"];
  status: EbLeadStatus; priority: number; trust_level: "L0"; asset_id: string;
  origin_assignment_id: string | null; origin_run_id: string | null; origin_observation_id: string | null; origin_candidate_id: string | null;
  body: string; created_at: string; updated_at: string;
};

/** 修订正文携带完整投影与 commitSeq，固定 readSeq 分页只读修订审计链。 */
type LeadBody = Omit<EbLeadItem, "leadId" | "revision" | "status" | "derivedAssignmentIds" | "derivationAttempts"> & {
  leadId: string; revision: number; status: EbLeadStatus;
  requestId: string; commitSeq: number; supersededByLeadId: string | null;
  canonical: { observationRef: string; evidenceRecordIds: string[] };
};

function item(body: LeadBody, stats: { derivedAssignmentIds: string[]; derivationAttempts: number }): EbLeadItem {
  return {
    derivedAssignmentIds: stats.derivedAssignmentIds, derivationAttempts: stats.derivationAttempts,
    leadId: body.leadId, revision: body.revision, kind: body.kind, status: body.status, priority: body.priority,
    trustLevel: LEAD_TRUST, assetId: body.assetId, executionGeneration: body.executionGeneration,
    originAssignmentId: body.originAssignmentId, originRunId: body.originRunId, originObservationId: body.originObservationId,
    originCandidateId: body.originCandidateId, statement: body.statement, evidenceRefs: body.evidenceRefs,
    limitations: body.limitations, recoveryEntry: body.recoveryEntry, candidateId: body.candidateId,
    derivedAssignmentId: body.derivedAssignmentId, derivedFindingId: body.derivedFindingId, reviewCaseId: body.reviewCaseId,
    reason: body.reason, createdAt: body.createdAt, updatedAt: body.updatedAt,
  };
}

async function ledgerSequence(tx: EbTransaction): Promise<number> {
  const row = await tx.sql.get<{ seq: number | string }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events");
  return Number(row!.seq);
}

async function leadRow(tx: EbTransaction, engagementId: string, leadId: string): Promise<LeadRow> {
  const row = await tx.sql.get<LeadRow>("SELECT * FROM eb_leads WHERE engagement_id=? AND lead_id=?", engagementId, leadId);
  if (!row) throw new DomainError("validation_error", "线索不存在");
  return row;
}

/** 修订审计链累计投影：全部派生分派与尝试次数；链不可变，因此与 readSeq 无关。 */
export async function leadChainStats(tx: EbTransaction, engagementId: string, leadId: string, throughRevision: number): Promise<{ derivedAssignmentIds: string[]; derivationAttempts: number }> {
  const rows = await tx.sql.all<{ derived_assignment_id: string }>(
    "SELECT derived_assignment_id FROM eb_lead_revisions WHERE engagement_id=? AND lead_id=? AND revision<=? AND derived_assignment_id IS NOT NULL ORDER BY revision",
    engagementId, leadId, throughRevision);
  const ids = rows.map((row) => row.derived_assignment_id);
  return { derivedAssignmentIds: [...new Set(ids)], derivationAttempts: ids.length };
}

/** 无果派生次数：派生分派已结案（线索仍未 verified）的 assign 修订数。 */
async function fruitlessDerivationAttempts(tx: EbTransaction, engagementId: string, leadId: string): Promise<number> {
  const row = await tx.sql.get<{ value: number }>(
    `SELECT COUNT(*) AS value FROM eb_lead_revisions r JOIN eb_assignments a ON a.engagement_id=r.engagement_id AND a.assignment_id=r.derived_assignment_id WHERE r.engagement_id=? AND r.lead_id=? AND r.derived_assignment_id IS NOT NULL AND a.phase IN (${TERMINAL_ASSIGNMENT_PHASES.map(() => "?").join(",")})`,
    engagementId, leadId, ...TERMINAL_ASSIGNMENT_PHASES);
  return Number(row!.value);
}

async function validateAsset(tx: EbTransaction, engagementId: string, assetId: string): Promise<void> {
  const asset = await transactionStore(tx).get(assetId);
  if (!asset || asset.engagement_id !== engagementId || asset.kind !== "resource") throw new DomainError("validation_error", "线索资产必须是同项目权威资源记录");
}

async function validateEvidenceRefs(tx: EbTransaction, engagementId: string, refs: EbSourceRef[]): Promise<void> {
  const seen = new Set<string>();
  for (const source of refs) {
    if (seen.has(source.ref)) throw new DomainError("validation_error", "线索证据引用不能重复");
    seen.add(source.ref);
    const catalog = await validateArtifactSource(tx, engagementId, source);
    if (source.visibility === "assignment_private") await validatePrivateAssignment(tx, engagementId, source.assignmentId!, catalog);
  }
}

async function validateOrigins(tx: EbTransaction, engagementId: string, input: Pick<EbLeadIntakeRequest, "originAssignmentId" | "originRunId" | "originObservationId" | "originCandidateId">): Promise<void> {
  if (input.originAssignmentId !== null) {
    const row = await tx.sql.get("SELECT 1 AS ok FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", engagementId, input.originAssignmentId);
    if (!row) throw new DomainError("validation_error", "线索来源分派不存在");
  }
  if (input.originRunId !== null) {
    const row = await tx.sql.get("SELECT 1 AS ok FROM work_runs WHERE engagement_id=? AND run_id=?", engagementId, input.originRunId);
    if (!row) throw new DomainError("validation_error", "线索来源执行不存在");
  }
  if (input.originObservationId !== null) {
    const observation = await transactionStore(tx).get(input.originObservationId);
    if (!observation || observation.engagement_id !== engagementId || observation.kind !== "observation") throw new DomainError("validation_error", "线索来源观察必须是同项目权威观察记录");
  }
  if (input.originCandidateId !== null) {
    const row = await tx.sql.get("SELECT 1 AS ok FROM eb_candidates WHERE engagement_id=? AND candidate_id=?", engagementId, input.originCandidateId);
    if (!row) throw new DomainError("validation_error", "线索来源候选不存在");
  }
}

/**
 * 血缘落库：为每个证据引用建立权威 evidence 记录，登记本次 intake 的权威 observation，
 * 线索本体以 claim(id=leadId) 表达；`supported_by`/`derived_from` 边全部指向真实同项目记录，
 * 绝不伪造端点。人工观察升级的原始观察存于 eb 审计表，其权威血缘经 intake observation 表达。
 */
async function writeLineage(
  tx: EbTransaction, principal: EbPrincipal, input: { leadId: string; assetId: string; statement: string; evidenceRefs: EbSourceRef[]; limitations: string[]; originObservationId: string | null }, operation: string,
): Promise<{ observationRef: string; evidenceRecordIds: string[] }> {
  const store = transactionStore(tx);
  const now = await tx.sql.now();
  const context = { operation, principal: principal.id, engagement_id: principal.engagementId };
  const provenance = { host_id: principal.id, producer_id: principal.id, source_kind: "host" as const };
  const evidenceRecordIds: string[] = [];
  for (const source of input.evidenceRefs) {
    const evidence = await store.createRecord({
      engagement_id: principal.engagementId, provenance, kind: "evidence",
      artifact_ref: { content_ref: source.ref, content_hash: source.hash, version: source.watermark },
      observed_at: now, limitations: input.limitations, resource_ref: input.assetId, statement: input.statement,
    } as never, LEAD_TRUST, undefined, context);
    evidenceRecordIds.push(String(evidence.id));
  }
  const observation = await store.createRecord({
    engagement_id: principal.engagementId, provenance: { ...provenance, source_refs: evidenceRecordIds }, kind: "observation",
    resource_ref: input.assetId, observed_at: now, statement: input.statement,
    artifact_refs: input.evidenceRefs.map((source) => ({ content_ref: source.ref, content_hash: source.hash, version: source.watermark })),
    limitations: input.limitations,
  } as never, LEAD_TRUST, undefined, context);
  const observationRef = String(observation.id);
  await store.commit({
    id: input.leadId, schema_version: "1.0.0", created_at: now, engagement_id: principal.engagementId,
    provenance: { ...provenance, source_refs: [observationRef] }, kind: "claim",
    proposition: input.statement, status: "proposed", evidence_refs: evidenceRecordIds, observation_refs: [observationRef], limitations: input.limitations,
  } as never, LEAD_TRUST, undefined, context, false, 0);
  for (const evidenceId of evidenceRecordIds) {
    await store.addRelation({ engagement_id: principal.engagementId, from_ref: input.leadId, predicate: "supported_by", to_ref: evidenceId, source_observation_refs: [observationRef], provenance: { ...provenance, source_refs: [observationRef] } } as never);
  }
  const derivedFrom = input.originObservationId !== null && (await store.get(input.originObservationId))?.kind === "observation" ? input.originObservationId : observationRef;
  await store.addRelation({ engagement_id: principal.engagementId, from_ref: input.leadId, predicate: "derived_from", to_ref: derivedFrom, source_observation_refs: [observationRef], provenance: { ...provenance, source_refs: [observationRef] } } as never);
  return { observationRef, evidenceRecordIds };
}

/** 配对消费追踪项：直接入账（intake 已完成来源校验），空证据引用合法（缺口观察）。 */
async function insertLeadCandidate(tx: EbTransaction, engagementId: string, candidateId: string, requestId: string, executionGeneration: number, evidenceRefs: EbSourceRef[], createdAt: string): Promise<void> {
  const control = await requireControl(tx.sql, engagementId);
  const watermark = Number((await tx.sql.get<{ value: number | null }>("SELECT MAX(intake_sequence) AS value FROM eb_candidates WHERE engagement_id=?", engagementId))?.value ?? 0);
  const pending = Number((await tx.sql.get<{ value: number }>("SELECT COUNT(*) AS value FROM eb_candidates WHERE engagement_id=? AND consumer_state IN ('pending','running')", engagementId))!.value);
  await tx.sql.run(
    `INSERT INTO eb_candidates(engagement_id,candidate_id,request_id,execution_generation,intake_sequence,revision,source_refs,source_watermark,created_at,expires_at,consumer_kind,policy_revision,queue,scope_disposition,consumer_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    engagementId, candidateId, requestId, executionGeneration, watermark + 1, 1,
    JSON.stringify(evidenceRefs), evidenceRefs.reduce((max, source) => Math.max(max, source.watermark), 0),
    createdAt, new Date(Date.parse(createdAt) + LEAD_CANDIDATE_TTL_MS).toISOString(),
    "planner", `lead:${candidateId}`, control.launch_gate === "open" ? "execution" : "post_seal",
    JSON.stringify({ kind: "unresolved" }), pending >= 256 ? "manual_review" : "pending",
  );
}

async function appendRevision(tx: EbTransaction, principal: EbPrincipal, row: LeadRow, body: LeadBody, actorRole: string, reason: string | null, derivedAssignmentId: string | null, derivedFindingId: string | null): Promise<void> {
  await tx.sql.run(
    "INSERT INTO eb_lead_revisions(engagement_id,lead_id,revision,status,actor_role,actor_id,reason,derived_assignment_id,derived_finding_id,body,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    row.engagement_id, row.lead_id, body.revision, body.status, actorRole, principal.id, reason, derivedAssignmentId, derivedFindingId, JSON.stringify(body), body.updatedAt,
  );
}

function baseBody(row: LeadRow, body: LeadBody, next: { revision: number; status: EbLeadStatus; updatedAt: string; commitSeq: number; reason: string | null; derivedAssignmentId: string | null; derivedFindingId: string | null; reviewCaseId: string | null; supersededByLeadId: string | null; candidateId?: string }): LeadBody {
  return {
    ...body, revision: next.revision, status: next.status, updatedAt: next.updatedAt, commitSeq: next.commitSeq,
    reason: next.reason, derivedAssignmentId: next.derivedAssignmentId, derivedFindingId: next.derivedFindingId,
    reviewCaseId: next.reviewCaseId, supersededByLeadId: next.supersededByLeadId, candidateId: next.candidateId ?? body.candidateId,
  };
}

export async function intakeLead(tx: EbTransaction, principal: EbPrincipal, input: EbLeadIntakeRequest): Promise<EbLeadIntakeResult> {
  const prior = await priorRequest(tx, principal, "eb.lead.intake", input as unknown as JsonObject);
  if (prior) return { ...(prior as unknown as EbLeadIntakeResult), duplicate: true };
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id);
  if (control.execution_generation !== input.executionGeneration) throw new DomainError("stale_version", "线索代际与当前控制器不一致");
  if (!UUID_V7_PATTERN.test(input.leadId)) throw new DomainError("validation_error", "线索标识必须是 UUIDv7");
  const existing = await tx.sql.get("SELECT 1 AS ok FROM eb_leads WHERE engagement_id=? AND lead_id=?", principal.engagementId, input.leadId);
  if (existing) throw new DomainError("idempotency_conflict", "线索标识已绑定其他请求");
  if (!input.statement.trim() || !input.recoveryEntry.trim() || !input.limitations.length || input.limitations.some((limitation) => !limitation.trim())) throw new DomainError("validation_error", "线索必须携带非空陈述、限制与恢复入口");
  await validateAsset(tx, principal.engagementId, input.assetId);
  await validateEvidenceRefs(tx, principal.engagementId, input.evidenceRefs);
  await validateOrigins(tx, principal.engagementId, input);
  const now = await tx.sql.now();
  const candidateId = `lead:${input.leadId}`;
  const canonical = await writeLineage(tx, principal, { leadId: input.leadId, assetId: input.assetId, statement: input.statement.trim(), evidenceRefs: input.evidenceRefs, limitations: input.limitations, originObservationId: input.originObservationId }, "eb.lead.intake");
  await insertLeadCandidate(tx, principal.engagementId, candidateId, `${input.requestId}:candidate`, input.executionGeneration, input.evidenceRefs, now);
  const body: LeadBody = {
    leadId: input.leadId, revision: 1, status: "undigested", kind: input.kind, priority: input.priority, trustLevel: LEAD_TRUST,
    assetId: input.assetId, executionGeneration: input.executionGeneration,
    originAssignmentId: input.originAssignmentId, originRunId: input.originRunId, originObservationId: input.originObservationId, originCandidateId: input.originCandidateId,
    statement: input.statement.trim(), evidenceRefs: input.evidenceRefs, limitations: input.limitations, recoveryEntry: input.recoveryEntry.trim(),
    candidateId, derivedAssignmentId: null, derivedFindingId: null, reviewCaseId: null, reason: null,
    createdAt: now, updatedAt: now, requestId: input.requestId, commitSeq: (await ledgerSequence(tx)) + 1, supersededByLeadId: null, canonical,
  };
  await tx.sql.run(
    "INSERT INTO eb_leads(engagement_id,execution_generation,lead_id,revision,kind,status,priority,trust_level,asset_id,origin_assignment_id,origin_run_id,origin_observation_id,origin_candidate_id,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    principal.engagementId, input.executionGeneration, input.leadId, 1, input.kind, "undigested", input.priority, LEAD_TRUST, input.assetId,
    input.originAssignmentId, input.originRunId, input.originObservationId, input.originCandidateId, JSON.stringify(body), now, now,
  );
  const row = await leadRow(tx, principal.engagementId, input.leadId);
  await appendRevision(tx, principal, row, body, principal.role, null, null, null);
  tx.auditMetadata = { leadId: input.leadId, revision: 1, status: "undigested", kind: input.kind };
  await appendDomainEvent(tx, principal, { domain: "lead", entityId: input.leadId, revision: 1, idempotencyKey: `${input.requestId}:lead-intake`, payload: { status: "undigested", kind: input.kind, assetId: input.assetId } });
  const result: EbLeadIntakeResult = { leadId: input.leadId, revision: 1, status: "undigested", candidateId, duplicate: false };
  return rememberRequest(tx, principal, "eb.lead.intake", input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbLeadIntakeResult;
}

/** verify 门禁：derivedFindingId 必须是同项目已独立审核准入的 L2 发现。 */
async function assertVerifiedFinding(tx: EbTransaction, engagementId: string, findingId: string): Promise<void> {
  const row = await tx.sql.get<{ engagement_id: string; kind: string; trust_level: string }>("SELECT engagement_id,kind,trust_level FROM records WHERE id=?", findingId);
  if (!row || row.engagement_id !== engagementId || row.kind !== "finding" || row.trust_level !== "L2") throw new DomainError("validation_error", "verify 必须绑定已通过独立审核的 L2 发现");
}

/** verify 门禁：reviewCaseId 的当前冻结快照必须被独立审核全部 verified 收敛。 */
async function assertVerifiedReviewCase(tx: EbTransaction, principal: EbPrincipal, reviewCaseId: string): Promise<void> {
  const review = await readReviewCase(tx, principal, reviewCaseId);
  const snapshot = storedReviewSnapshot(review);
  if (!snapshot) throw new DomainError("validation_error", "verify 必须绑定已冻结的独立审核快照");
  const executions = await tx.sql.all<{ status: string; result_body: string | null }>(
    "SELECT status,result_body FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=? AND snapshot_hash=?",
    principal.engagementId, reviewCaseId, snapshot.snapshotHash,
  );
  if (!executions.length || executions.some((execution) => execution.status !== "completed")) throw new DomainError("validation_error", "verify 绑定的独立审核尚未完整收敛");
  const verified = new Set<string>();
  for (const execution of executions) {
    const result = execution.result_body ? JSON.parse(execution.result_body) as { items?: Array<{ itemId?: string; verdict?: string }> } : null;
    if (!result?.items?.length || result.items.some((entry) => entry.verdict !== "verified")) throw new DomainError("validation_error", "verify 绑定的独立审核存在非 verified 结论");
    for (const entry of result.items) verified.add(String(entry.itemId));
  }
  if (snapshot.reviewItems.some((reviewItem) => !verified.has(reviewItem.itemId))) throw new DomainError("validation_error", "verify 绑定的独立审核未覆盖全部审核项");
}

export async function disposeLead(tx: EbTransaction, principal: EbPrincipal, input: EbLeadDisposeRequest): Promise<EbLeadDisposeResult> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "线索处置只允许同项目操作员");
  const prior = await priorRequest(tx, principal, "eb.lead.dispose", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbLeadDisposeResult;
  const row = await leadRow(tx, principal.engagementId, input.leadId);
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "线索 revision 已过期");
  if (!TRANSITIONS[row.status].includes(input.action)) throw new DomainError("conflict", `不允许从 ${row.status} 执行 ${input.action}`);
  const reason = input.reason?.trim() || null;
  if ((input.action === "dismiss" || input.action === "defer" || input.action === "supersede") && !reason) throw new DomainError("validation_error", `${input.action} 必须携带非空理由`);
  let status = ACTION_STATUS[input.action];
  let effectiveReason = reason;
  if (input.action === "reopen" && row.status === "assigned" && await fruitlessDerivationAttempts(tx, principal.engagementId, input.leadId) >= MAX_LEAD_ATTEMPTS) {
    // 第 3 次派生无果后的重开不再回到 undigested：自动受限 deferred 并生成人工复核提示；操作员仍可显式 reopen deferred。
    status = "deferred";
    effectiveReason = `${reason ? `${reason}；` : ""}同一线索已连续 ${MAX_LEAD_ATTEMPTS} 次派生无果（maxLeadAttempts=${MAX_LEAD_ATTEMPTS}），自动转入 deferred 等待人工复核：请操作员复核证据限制后决定重新打开、人工指派或 dismiss`;
  }
  if (input.action === "assign") {
    if (!input.derivedAssignmentId) throw new DomainError("validation_error", "assign 必须绑定目标分派");
    const assignment = await tx.sql.get<{ phase: string }>("SELECT phase FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", principal.engagementId, input.derivedAssignmentId);
    if (!assignment) throw new DomainError("validation_error", "assign 目标分派不存在");
    if (["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"].includes(assignment.phase)) throw new DomainError("conflict", "不能把线索分派给已结案分派");
  }
  if (input.action === "verify") {
    if (!input.derivedFindingId && !input.reviewCaseId) throw new DomainError("validation_error", "verify 必须绑定已独立审核的发现或审核案例");
    if (input.derivedFindingId) await assertVerifiedFinding(tx, principal.engagementId, input.derivedFindingId);
    if (input.reviewCaseId) await assertVerifiedReviewCase(tx, principal, input.reviewCaseId);
  }
  if (input.supersededByLeadId !== null) {
    if (input.action !== "supersede") throw new DomainError("validation_error", "只有 supersede 可以绑定取代线索");
    if (input.supersededByLeadId === input.leadId) throw new DomainError("validation_error", "线索不能取代自身");
    await leadRow(tx, principal.engagementId, input.supersededByLeadId);
  }
  const body = JSON.parse(row.body) as LeadBody;
  const now = await tx.sql.now();
  const revision = row.revision + 1;
  let candidateId = body.candidateId;
  if (input.action === "reopen") {
    // reopen 重新入账配对追踪项，使候选屏障与线索屏障同时重新阻断封板。
    const control = await requireControl(tx.sql, principal.engagementId);
    candidateId = `lead:${input.leadId}:r${revision}`;
    await insertLeadCandidate(tx, principal.engagementId, candidateId, `${input.requestId}:candidate`, control.execution_generation, body.evidenceRefs, now);
  }
  const next = baseBody(row, body, {
    revision, status, updatedAt: now, commitSeq: (await ledgerSequence(tx)) + 1, reason: effectiveReason,
    derivedAssignmentId: input.action === "assign" ? input.derivedAssignmentId : body.derivedAssignmentId,
    derivedFindingId: input.action === "verify" ? input.derivedFindingId : body.derivedFindingId,
    reviewCaseId: input.action === "verify" ? input.reviewCaseId : body.reviewCaseId,
    supersededByLeadId: input.action === "supersede" ? input.supersededByLeadId : body.supersededByLeadId,
    candidateId,
  });
  const changed = await tx.sql.run(
    "UPDATE eb_leads SET status=?,revision=?,body=?,updated_at=? WHERE engagement_id=? AND lead_id=? AND revision=?",
    status, revision, JSON.stringify(next), now, principal.engagementId, input.leadId, input.expectedRevision,
  );
  if (changed.changes !== 1) throw new DomainError("stale_version", "线索 revision 并发冲突");
  await appendRevision(tx, principal, row, next, principal.role, effectiveReason, input.action === "assign" ? input.derivedAssignmentId : null, input.action === "verify" ? input.derivedFindingId : null);
  if (input.action !== "reopen" || status === "deferred") {
    const disposition =
      input.action === "assign" ? { kind: "assigned" as const, assignmentId: input.derivedAssignmentId!, authorizationRef: input.requestId }
      : status === "deferred" ? { kind: "deferred" as const, reason: effectiveReason!, authorizationRef: input.requestId, limitationRef: `lead:${input.leadId}` }
      : input.action === "verify" ? { kind: "covered" as const, coverageRef: (input.derivedFindingId ?? input.reviewCaseId)!, authorizationRef: input.requestId }
      : { kind: "excluded" as const, reason: reason!, authorizationRef: input.requestId, limitationRef: `lead:${input.leadId}` };
    await completeLeadCandidate(tx, principal.engagementId, body.candidateId, disposition);
  }
  tx.auditMetadata = { leadId: input.leadId, revision, status, action: input.action };
  await appendDomainEvent(tx, principal, { domain: "lead", entityId: input.leadId, revision, idempotencyKey: `${input.requestId}:lead-dispose`, payload: { status, action: input.action } });
  const result: EbLeadDisposeResult = { leadId: input.leadId, revision, status, candidateId };
  return rememberRequest(tx, principal, "eb.lead.dispose", input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbLeadDisposeResult;
}

export async function queryLeads(tx: EbTransaction, principal: EbPrincipal, input: EbLeadQueryRequest, config: EzBuddyConfiguration): Promise<EbLeadQueryResult> {
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "线索查询只允许同项目身份");
  const cursorPrincipal = { ...principal, id: digest(principal.id) };
  const filters = digest({ leadId: input.leadId ?? null, status: input.status ?? null, assetId: input.assetId ?? null, priority: input.priority ?? null, originAssignmentId: input.originAssignmentId ?? null } as JsonObject);
  const limit = input.limit ?? 20;
  let readSeq = await ledgerSequence(tx);
  let after: { priority: number; revision: number; leadId: string } | null = null;
  const cursorFor = (seq: number, tail: { priority: number; revision: number; leadId: string }) => encodeCursor({
    operation: queryOperation, engagementId: cursorPrincipal.engagementId, principalId: cursorPrincipal.id, principalRole: cursorPrincipal.role,
    readSeq: seq, filters, afterPriority: tail.priority, afterRevision: tail.revision, afterLeadId: tail.leadId,
  }, config);
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor, queryOperation, cursorPrincipal, config);
    if (cursor.filters !== filters || Number(cursor.readSeq) > readSeq || !Number.isSafeInteger(cursor.afterPriority) || !Number.isSafeInteger(cursor.afterRevision) || Number(cursor.afterRevision) < 1 || typeof cursor.afterLeadId !== "string" || !cursor.afterLeadId) throw new DomainError("invalid_cursor", "线索游标的过滤条件或水位不符");
    readSeq = Number(cursor.readSeq);
    after = { priority: Number(cursor.afterPriority), revision: Number(cursor.afterRevision), leadId: cursor.afterLeadId };
    if (input.cursor !== cursorFor(readSeq, after)) throw new DomainError("invalid_cursor", "线索游标编码不符");
  }
  const priorityValue = `CAST(${tx.sql.jsonValue("r.body", "priority")} AS INTEGER)`;
  const conditions = ["r.engagement_id=?", `CAST(${tx.sql.jsonValue("r.body", "commitSeq")} AS INTEGER)<=?`,
    `NOT EXISTS (SELECT 1 FROM eb_lead_revisions n WHERE n.engagement_id=r.engagement_id AND n.lead_id=r.lead_id AND n.revision>r.revision AND CAST(${tx.sql.jsonValue("n.body", "commitSeq")} AS INTEGER)<=?)`];
  const values: Array<string | number> = [principal.engagementId, readSeq, readSeq];
  for (const [field, value] of [["leadId", input.leadId], ["status", input.status], ["assetId", input.assetId], ["priority", input.priority], ["originAssignmentId", input.originAssignmentId]] as const) {
    if (value !== undefined) { conditions.push(field === "priority" ? `${priorityValue}=?` : `${tx.sql.jsonValue("r.body", field)}=?`); values.push(value); }
  }
  const where = conditions.join(" AND ");
  const count = Number((await tx.sql.get<{ value: number }>(`SELECT COUNT(*) AS value FROM eb_lead_revisions r WHERE ${where}`, ...values))!.value);
  const pageConditions = [...conditions];
  const pageValues = [...values];
  if (after) {
    pageConditions.push(`(${priorityValue}<? OR (${priorityValue}=? AND (r.revision>? OR (r.revision=? AND r.lead_id>?))))`);
    pageValues.push(after.priority, after.priority, after.revision, after.revision, after.leadId);
  }
  const rows = await tx.sql.all<{ body: string }>(
    `SELECT r.body FROM eb_lead_revisions r WHERE ${pageConditions.join(" AND ")} ORDER BY ${priorityValue} DESC, r.revision ASC, r.lead_id ASC LIMIT ?`,
    ...pageValues, limit + 1,
  );
  const selected = rows.slice(0, limit).map((row) => JSON.parse(row.body) as LeadBody);
  const last = selected.at(-1);
  const nextCursor = rows.length > limit && last ? cursorFor(readSeq, { priority: last.priority, revision: last.revision, leadId: last.leadId }) : null;
  const items: EbLeadItem[] = [];
  for (const body of selected) items.push(item(body, await leadChainStats(tx, principal.engagementId, body.leadId, body.revision)));
  const result: EbLeadQueryResult = { engagementId: principal.engagementId, readSeq, count, items, nextCursor };
  return result;
}

export async function escalateObservation(tx: EbTransaction, principal: EbPrincipal, input: EbReviewObservationEscalateRequest): Promise<EbReviewObservationEscalateResult> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "人工观察升级只允许同项目操作员");
  const prior = await priorRequest(tx, principal, "eb.review.observation.escalate", input as unknown as JsonObject);
  if (prior) return { ...(prior as unknown as EbReviewObservationEscalateResult), duplicate: true };
  const review = await readReviewCase(tx, principal, input.reviewCaseId);
  const current = await tx.sql.get<{ revision: number; report_revision: number; status: string; observation: string; reason: string | null; source_body: string; escalated_lead_id: string | null }>(
    "SELECT revision,report_revision,status,observation,reason,source_body,escalated_lead_id FROM eb_review_observation_revisions WHERE engagement_id=? AND review_case_id=? AND observation_id=? ORDER BY revision DESC LIMIT 1",
    principal.engagementId, input.reviewCaseId, input.observationId,
  );
  if (!current) throw new DomainError("authorization_error", "人工观察不属于当前审核案例");
  if (current.revision !== input.expectedRevision) throw new DomainError("stale_version", "人工观察修订已变更");
  if (!["open", "deferred"].includes(current.status)) throw new DomainError("conflict", "只有 open/deferred 人工观察可以升级");
  if (current.escalated_lead_id !== null) throw new DomainError("idempotency_conflict", "人工观察已升级为线索");
  if (!UUID_V7_PATTERN.test(input.leadId)) throw new DomainError("validation_error", "线索标识必须是 UUIDv7");
  const existing = await tx.sql.get("SELECT 1 AS ok FROM eb_leads WHERE engagement_id=? AND lead_id=?", principal.engagementId, input.leadId);
  if (existing) throw new DomainError("idempotency_conflict", "线索标识已绑定其他请求");
  if (!input.limitations.length || input.limitations.some((limitation) => !limitation.trim()) || !input.recoveryEntry.trim()) throw new DomainError("validation_error", "升级必须携带非空限制与恢复入口");
  await validateAsset(tx, principal.engagementId, input.assetId);
  const source = JSON.parse(current.source_body) as { kind: "archived"; position: { snapshotRevision: number; snapshotHash: string; evidenceRef: string; hash: string } } | { kind: "missing"; reason: string };
  const evidenceRefs: EbSourceRef[] = [];
  if (source.kind === "archived") {
    const snapshot = storedReviewSnapshot(review);
    const evidence = snapshot?.evidence.find((entry) => entry.ref === source.position.evidenceRef);
    if (!snapshot || !evidence || snapshot.snapshotRevision !== source.position.snapshotRevision || snapshot.snapshotHash !== source.position.snapshotHash || evidence.hash !== source.position.hash) throw new DomainError("source_snapshot_changed", "观察来源与原始冻结摘要不符");
    const catalog = await tx.sql.get<{ version: number; work_run_id: string | null; body: string }>("SELECT version,work_run_id,body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, source.position.evidenceRef);
    const catalogBody = catalog ? JSON.parse(catalog.body) as { content_status?: string } : undefined;
    if (!catalog || catalogBody?.content_status !== "available") throw new DomainError("source_incomplete", "观察来源证据当前不可用，不能升级");
    const ref: EbSourceRef = {
      ref: source.position.evidenceRef, hash: source.position.hash, watermark: catalog.version,
      visibility: catalog.work_run_id !== null ? "assignment_private" : "shared",
      assignmentId: catalog.work_run_id !== null ? snapshot.assignmentId : null,
    };
    await validateEvidenceRefs(tx, principal.engagementId, [ref]);
    evidenceRefs.push(ref);
  }
  const control = await requireControl(tx.sql, principal.engagementId);
  const now = await tx.sql.now();
  const candidateId = `lead:${input.leadId}`;
  const statement = current.observation;
  const canonical = await writeLineage(tx, principal, { leadId: input.leadId, assetId: input.assetId, statement, evidenceRefs, limitations: input.limitations, originObservationId: null }, "eb.review.observation.escalate");
  await insertLeadCandidate(tx, principal.engagementId, candidateId, `${input.requestId}:candidate`, control.execution_generation, evidenceRefs, now);
  const body: LeadBody = {
    leadId: input.leadId, revision: 1, status: "undigested", kind: "operator_escalated", priority: input.priority, trustLevel: LEAD_TRUST,
    assetId: input.assetId, executionGeneration: control.execution_generation,
    originAssignmentId: review.assignment_id, originRunId: null, originObservationId: input.observationId, originCandidateId: null,
    statement, evidenceRefs, limitations: input.limitations, recoveryEntry: input.recoveryEntry.trim(),
    candidateId, derivedAssignmentId: null, derivedFindingId: null, reviewCaseId: input.reviewCaseId, reason: null,
    createdAt: now, updatedAt: now, requestId: input.requestId, commitSeq: (await ledgerSequence(tx)) + 1, supersededByLeadId: null, canonical,
  };
  await tx.sql.run(
    "INSERT INTO eb_leads(engagement_id,execution_generation,lead_id,revision,kind,status,priority,trust_level,asset_id,origin_assignment_id,origin_run_id,origin_observation_id,origin_candidate_id,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    principal.engagementId, control.execution_generation, input.leadId, 1, "operator_escalated", "undigested", input.priority, LEAD_TRUST, input.assetId,
    review.assignment_id, null, input.observationId, null, JSON.stringify(body), now, now,
  );
  const row = await leadRow(tx, principal.engagementId, input.leadId);
  await appendRevision(tx, principal, row, body, principal.role, null, null, null);
  // 同一事务回写 escalated_lead_id：追加不可变观察修订，状态/正文/来源与冻结快照保持不变。
  const observationRevision = current.revision + 1;
  await tx.sql.run(
    `INSERT INTO eb_review_observation_revisions(engagement_id,review_case_id,observation_id,revision,report_revision,commit_seq,status,observation,reason,submitted_by,submitted_at,source_body,escalated_lead_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    principal.engagementId, input.reviewCaseId, input.observationId, observationRevision, current.report_revision,
    (await ledgerSequence(tx)) + 1, current.status, current.observation, current.reason, principal.id, now, current.source_body, input.leadId,
  );
  tx.auditMetadata = { leadId: input.leadId, observationId: input.observationId, observationRevision, status: "undigested" };
  const result: EbReviewObservationEscalateResult = { leadId: input.leadId, revision: 1, status: "undigested", observationId: input.observationId, observationRevision, reviewCaseId: input.reviewCaseId, candidateId, duplicate: false };
  return rememberRequest(tx, principal, "eb.review.observation.escalate", input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbReviewObservationEscalateResult;
}

/** 非终态线索（含 deferred）的资产/分派保护集；状态折叠与保留策略共用此唯一权威接入点。 */
/**
 * Planner 线索消化效应：只在 eb.planner.commit 的同一 Authority 事务内调用；
 * 幂等由规划提交合同承担，这里不建立第二套请求回执。
 */
export async function plannerAssignLead(tx: EbTransaction, principal: EbPrincipal, input: { leadId: string; expectedRevision: number; assignmentId: string; authorizationRef: string }): Promise<{ leadId: string; revision: number; status: "assigned" }> {
  const row = await leadRow(tx, principal.engagementId, input.leadId);
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "线索 revision 已过期");
  if (row.status !== "undigested") throw new DomainError("conflict", "Planner 只能对 undigested 线索自动派生");
  if (await fruitlessDerivationAttempts(tx, principal.engagementId, input.leadId) >= MAX_LEAD_ATTEMPTS) throw new DomainError("conflict", `线索已达 maxLeadAttempts=${MAX_LEAD_ATTEMPTS} 派生上限，禁止再次自动派生；请操作员人工复核`);
  const assignment = await tx.sql.get<{ phase: string }>("SELECT phase FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", principal.engagementId, input.assignmentId);
  if (!assignment || (TERMINAL_ASSIGNMENT_PHASES as readonly string[]).includes(assignment.phase)) throw new DomainError("conflict", "线索派生目标分派不存在或已结案");
  const body = JSON.parse(row.body) as LeadBody;
  const now = await tx.sql.now();
  const revision = row.revision + 1;
  const next = baseBody(row, body, { revision, status: "assigned", updatedAt: now, commitSeq: (await ledgerSequence(tx)) + 1, reason: null, derivedAssignmentId: input.assignmentId, derivedFindingId: body.derivedFindingId, reviewCaseId: body.reviewCaseId, supersededByLeadId: body.supersededByLeadId });
  const changed = await tx.sql.run("UPDATE eb_leads SET status='assigned',revision=?,body=?,updated_at=? WHERE engagement_id=? AND lead_id=? AND revision=?", revision, JSON.stringify(next), now, principal.engagementId, input.leadId, input.expectedRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "线索 revision 并发冲突");
  await appendRevision(tx, principal, row, next, "planner", null, input.assignmentId, null);
  await completeLeadCandidate(tx, principal.engagementId, body.candidateId, { kind: "assigned", assignmentId: input.assignmentId, authorizationRef: input.authorizationRef });
  return { leadId: input.leadId, revision, status: "assigned" };
}

/** Planner 受控 dispose_leads：operator_escalated 线索默认仅允许 dispatch 或由操作员处置。 */
export async function plannerDisposeLead(tx: EbTransaction, principal: EbPrincipal, input: { leadId: string; expectedRevision: number; action: "defer" | "dismiss"; reason: string; authorizationRef: string }): Promise<{ leadId: string; revision: number; status: "deferred" | "dismissed" }> {
  const row = await leadRow(tx, principal.engagementId, input.leadId);
  if (row.kind === "operator_escalated") throw new DomainError("authorization_error", "operator_escalated 线索只允许 dispatch 或由操作员处置，Planner 不得处置");
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "线索 revision 已过期");
  if (!TRANSITIONS[row.status].includes(input.action)) throw new DomainError("conflict", `不允许从 ${row.status} 执行 ${input.action}`);
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("validation_error", `${input.action} 必须携带非空理由`);
  const status = ACTION_STATUS[input.action] as "deferred" | "dismissed";
  const body = JSON.parse(row.body) as LeadBody;
  if (!body.limitations.length || !body.recoveryEntry.trim()) throw new DomainError("conflict", "线索缺少证据限制或恢复入口，不能处置");
  const now = await tx.sql.now();
  const revision = row.revision + 1;
  const next = baseBody(row, body, { revision, status, updatedAt: now, commitSeq: (await ledgerSequence(tx)) + 1, reason, derivedAssignmentId: body.derivedAssignmentId, derivedFindingId: body.derivedFindingId, reviewCaseId: body.reviewCaseId, supersededByLeadId: body.supersededByLeadId });
  const changed = await tx.sql.run("UPDATE eb_leads SET status=?,revision=?,body=?,updated_at=? WHERE engagement_id=? AND lead_id=? AND revision=?", status, revision, JSON.stringify(next), now, principal.engagementId, input.leadId, input.expectedRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "线索 revision 并发冲突");
  await appendRevision(tx, principal, row, next, "planner", reason, null, null);
  const disposition = status === "deferred"
    ? { kind: "deferred" as const, reason, authorizationRef: input.authorizationRef, limitationRef: `lead:${input.leadId}` }
    : { kind: "excluded" as const, reason, authorizationRef: input.authorizationRef, limitationRef: `lead:${input.leadId}` };
  await completeLeadCandidate(tx, principal.engagementId, body.candidateId, disposition);
  return { leadId: input.leadId, revision, status };
}

/**
 * 防死循环自动回退（brief“自动受限转为 deferred”的唯一触发点）：
 * 在派生分派进入终态阶段的同一 Authority 事务内调用；线索累计无果派生达到
 * maxLeadAttempts 时立即自动转入 deferred 并生成人工复核提示，无需任何操作员动作。
 * 第 4 次自动派生仍由冻结 derivationAttempts、提交时 live 无果计数与 undigested 状态三层守卫禁止。
 */
export async function autoDeferExhaustedLeads(tx: EbTransaction, principal: EbPrincipal, assignmentId: string): Promise<void> {
  const rows = await tx.sql.all<LeadRow>(
    `SELECT * FROM eb_leads WHERE engagement_id=? AND status='assigned' AND ${tx.sql.jsonValue("body", "derivedAssignmentId")}=?`,
    principal.engagementId, assignmentId);
  for (const row of rows) {
    if (await fruitlessDerivationAttempts(tx, principal.engagementId, row.lead_id) < MAX_LEAD_ATTEMPTS) continue;
    const body = JSON.parse(row.body) as LeadBody;
    const now = await tx.sql.now();
    const revision = row.revision + 1;
    const reason = `同一线索已连续 ${MAX_LEAD_ATTEMPTS} 次派生无果（maxLeadAttempts=${MAX_LEAD_ATTEMPTS}），自动转入 deferred 等待人工复核：请操作员复核证据限制后决定重新打开、人工指派或 dismiss`;
    const next = baseBody(row, body, { revision, status: "deferred", updatedAt: now, commitSeq: (await ledgerSequence(tx)) + 1, reason, derivedAssignmentId: body.derivedAssignmentId, derivedFindingId: body.derivedFindingId, reviewCaseId: body.reviewCaseId, supersededByLeadId: body.supersededByLeadId });
    const changed = await tx.sql.run(
      "UPDATE eb_leads SET status='deferred',revision=?,body=?,updated_at=? WHERE engagement_id=? AND lead_id=? AND revision=? AND status='assigned'",
      revision, JSON.stringify(next), now, principal.engagementId, row.lead_id, row.revision);
    if (changed.changes !== 1) throw new DomainError("stale_version", "线索自动受限修订并发冲突");
    await appendRevision(tx, principal, row, next, "authority", reason, null, null);
    await completeLeadCandidate(tx, principal.engagementId, body.candidateId, { kind: "deferred", reason, authorizationRef: `auto-defer:${assignmentId}`, limitationRef: `lead:${row.lead_id}` });
  }
}

export async function nonTerminalLeadProtection(tx: EbTransaction, engagementId: string): Promise<{ leadIds: string[]; protectedAssetIds: string[]; protectedAssignmentIds: string[]; rows: Array<{ leadId: string; status: EbLeadStatus; priority: number; assetId: string; body: LeadBody }> }> {
  const rows = await tx.sql.all<LeadRow>("SELECT * FROM eb_leads WHERE engagement_id=? AND status IN ('undigested','assigned','deferred') ORDER BY priority DESC, revision ASC, lead_id ASC", engagementId);
  const protectedAssetIds = new Set<string>();
  const protectedAssignmentIds = new Set<string>();
  const mapped = rows.map((row) => {
    const body = JSON.parse(row.body) as LeadBody;
    protectedAssetIds.add(row.asset_id);
    if (row.origin_assignment_id) protectedAssignmentIds.add(row.origin_assignment_id);
    if (body.derivedAssignmentId) protectedAssignmentIds.add(body.derivedAssignmentId);
    return { leadId: row.lead_id, status: row.status, priority: row.priority, assetId: row.asset_id, body };
  });
  return { leadIds: rows.map((row) => row.lead_id), protectedAssetIds: [...protectedAssetIds], protectedAssignmentIds: [...protectedAssignmentIds], rows: mapped };
}

/** Artifact 保留保护集：所有非终态线索的 evidenceRefs；任何保留/过期策略必须先核对此集合。 */
export async function leadRetentionProtection(tx: EbTransaction, principal: EbPrincipal, input: EbLeadRetentionRequest): Promise<EbLeadRetentionResult> {
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "保留保护查询只允许同项目身份");
  const protection = await nonTerminalLeadProtection(tx, principal.engagementId);
  const byRef = new Map<string, { ref: string; hash: string; watermark: number; visibility: EbSourceRef["visibility"]; assignmentId: string | null; leadIds: string[] }>();
  for (const lead of protection.rows) for (const source of lead.body.evidenceRefs) {
    const key = `${source.ref}\0${source.hash}\0${source.watermark}`;
    const entry = byRef.get(key) ?? { ...source, leadIds: [] };
    entry.leadIds.push(lead.leadId);
    byRef.set(key, entry);
  }
  const protectedEvidenceRefs = [...byRef.values()].sort((a, b) => a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
  const readSeq = await ledgerSequence(tx);
  return {
    engagementId: principal.engagementId, readSeq, leadCount: protection.leadIds.length, protectedEvidenceRefs,
    digest: digest({ leadCount: protection.leadIds.length, leadIds: protection.leadIds, protectedEvidenceRefs } as unknown as JsonObject),
  };
}

export type { LeadBody };
export const LEAD_TERMINAL_STATUSES = TERMINAL;
export const leadItemView = item;
export function leadBodyValue(body: LeadBody): JsonValue { return body as unknown as JsonValue; }
