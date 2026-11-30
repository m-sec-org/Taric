import type {
  EbCandidateBarrierRequest,
  EbCandidateBarrierResult,
  EbCandidateIntakeRequest,
  EbCandidateState,
  EbCandidateClaimInput,
  EbCandidateStageRequest,
  EbCandidateResolution,
  EbCandidateExpireRequest,
  EbCandidateDisposeRequest,
  EbCandidateManifestItem,
  EbCandidateManifestPage,
  EbCandidateManifestRequest,
  EbPrincipal,
  JsonObject,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { digest } from "./digest.js";
import { rememberRequest, priorRequest, requireNewExecution } from "./processing-authorization.js";
import { validateArtifactSource, validatePrivateAssignment } from "./source-acl.js";
import { validateExecution } from "./jobs.js";
import { validateProcessingSources } from "./processing-sources.js";

export type CandidateRow = {
  engagement_id: string;
  candidate_id: string;
  request_id: string;
  execution_generation: number;
  intake_sequence: number;
  revision: number;
  source_refs: string;
  source_watermark: number;
  created_at: string;
  expires_at: string;
  consumer_kind: string;
  policy_revision: string;
  queue: string;
  scope_disposition: string;
  trust_state: string;
  consumer_state: string;
  consumer_job_id: string | null;
  canonical_ref: string | null;
  processing_authorization_ref: string | null;
  retirement_reason: string | null;
};


export function candidateManifestItem(row: CandidateRow): EbCandidateManifestItem {
  return {
    engagementId: row.engagement_id,
    requestId: row.request_id,
    executionGeneration: row.execution_generation,
    candidateId: row.candidate_id,
    sourceRefs: JSON.parse(row.source_refs) as EbCandidateManifestItem["sourceRefs"],
    sourceWatermark: row.source_watermark,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    consumerKind: row.consumer_kind as EbCandidateManifestItem["consumerKind"],
    policyRevision: row.policy_revision,
    intakeSequence: row.intake_sequence,
    revision: row.revision,
    duplicate: false,
    queue: row.queue as EbCandidateManifestItem["queue"],
  };
}

function candidateState(row: CandidateRow): EbCandidateState {
  return {
    candidateId: row.candidate_id,
    intakeSequence: row.intake_sequence,
    revision: row.revision,
    trustState: row.trust_state as EbCandidateState["trustState"],
    scopeDisposition: JSON.parse(row.scope_disposition) as EbCandidateState["scopeDisposition"],
    consumerState: row.consumer_state as EbCandidateState["consumerState"],
    consumerJobId: row.consumer_job_id,
    canonicalRef: row.canonical_ref,
    processingAuthorizationRef: row.processing_authorization_ref ?? "",
    policyRevision: row.policy_revision,
    retirementReason: row.retirement_reason,
  };
}

async function candidateRow(tx: EbTransaction, engagementId: string, candidateId: string): Promise<CandidateRow> {
  const row = await tx.sql.get<CandidateRow>(
    "SELECT * FROM eb_candidates WHERE engagement_id=? AND candidate_id=?",
    engagementId,
    candidateId,
  );
  if (!row) throw new DomainError("validation_error", "候选不存在");
  return row;
}

async function currentControl(tx: EbTransaction, principal: EbPrincipal, executionGeneration: number) {
  const control = await tx.sql.get<{ execution_generation: number }>(
    "SELECT execution_generation FROM eb_engagement_control WHERE engagement_id=?",
    principal.engagementId,
  );
  if (!control || control.execution_generation !== executionGeneration) {
    throw new DomainError("stale_version", "候选代际与当前控制器不一致");
  }
  return control;
}

async function watermark(tx: EbTransaction, engagementId: string): Promise<number> {
  const row = await tx.sql.get<{ watermark: number | null }>(
    "SELECT MAX(intake_sequence) AS watermark FROM eb_candidates WHERE engagement_id=?",
    engagementId,
  );
  return Number(row?.watermark ?? 0);
}

async function generationWatermark(tx: EbTransaction, engagementId: string, executionGeneration: number): Promise<number> {
  const row = await tx.sql.get<{ watermark: number | null }>(
    "SELECT MAX(intake_sequence) AS watermark FROM eb_candidates WHERE engagement_id=? AND execution_generation=?",
    engagementId,
    executionGeneration,
  );
  return Number(row?.watermark ?? 0);
}

function decodeCursor(value: string): number {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const after = typeof parsed === "object" && parsed !== null && "after" in parsed ? (parsed as { after: unknown }).after : undefined;
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0) throw new Error();
    return after;
  } catch {
    throw new DomainError("invalid_cursor", "候选清单游标无效");
  }
}

function encodeCursor(after: number): string {
  return Buffer.from(JSON.stringify({ after })).toString("base64url");
}

async function validateSources(tx: EbTransaction, engagementId: string, sourceRefs: EbCandidateIntakeRequest["sourceRefs"], sourceWatermark: number): Promise<void> {
  let maximum = 0;
  for (const source of sourceRefs) {
    const catalog = await validateArtifactSource(tx, engagementId, source);
    if (source.visibility === "assignment_private") await validatePrivateAssignment(tx, engagementId, source.assignmentId!, catalog);
    maximum = Math.max(maximum, source.watermark);
  }
  if (sourceWatermark !== maximum) throw new DomainError("validation_error", "候选来源水位与引用不符");
}

export async function intakeCandidate(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbCandidateIntakeRequest,
): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.candidate.intake", input as unknown as JsonObject);
  if (prior) return { ...prior, duplicate: true };
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id);
  if (control.execution_generation !== input.executionGeneration) throw new DomainError("stale_version", "候选代际与当前控制器不一致");
  const existing = await tx.sql.get<{ request_id: string }>(
    "SELECT request_id FROM eb_candidates WHERE engagement_id=? AND candidate_id=?",
    principal.engagementId,
    input.candidateId,
  );
  if (existing) throw new DomainError("idempotency_conflict", "候选标识已绑定其他请求");
  if (Date.parse(input.expiresAt) <= Date.parse(input.createdAt)) throw new DomainError("validation_error", "候选有效期必须晚于创建时间");
  await validateSources(tx, principal.engagementId, input.sourceRefs, input.sourceWatermark);
  const watermark = Number((await tx.sql.get<{ value: number | null }>(
    "SELECT MAX(intake_sequence) AS value FROM eb_candidates WHERE engagement_id=?",
    principal.engagementId,
  ))?.value ?? 0);
  const queue = control.launch_gate === "open" ? "execution" : "post_seal";
  const pending = Number((await tx.sql.get<{ value: number }>(
    "SELECT COUNT(*) AS value FROM eb_candidates WHERE engagement_id=? AND consumer_state IN ('pending','running')",
    principal.engagementId,
  ))!.value);
  const result = {
    candidateId: input.candidateId,
    intakeSequence: watermark + 1,
    revision: 1,
    duplicate: false,
    queue,
  };
  await tx.sql.run(
    `INSERT INTO eb_candidates(engagement_id,candidate_id,request_id,execution_generation,intake_sequence,revision,source_refs,source_watermark,created_at,expires_at,consumer_kind,policy_revision,queue,scope_disposition,consumer_state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    principal.engagementId,
    input.candidateId,
    input.requestId,
    input.executionGeneration,
    result.intakeSequence,
    result.revision,
    JSON.stringify(input.sourceRefs),
    input.sourceWatermark,
    input.createdAt,
    input.expiresAt,
    input.consumerKind,
    input.policyRevision,
    queue,
    JSON.stringify({ kind: "unresolved" }),
    pending >= 256 ? "manual_review" : "pending",
  );
  return rememberRequest(tx, principal, "eb.candidate.intake", input as unknown as JsonObject, result as unknown as JsonObject);
}

export async function getCandidateState(tx: EbTransaction, principal: EbPrincipal, input: { candidateId: string }): Promise<EbCandidateState> {
  return candidateState(await candidateRow(tx, principal.engagementId, input.candidateId));
}

async function updateCandidate(
  tx: EbTransaction,
  engagementId: string,
  candidateId: string,
  expectedRevision: number,
  fields: Partial<Record<"revision" | "trust_state" | "scope_disposition" | "consumer_state" | "consumer_job_id" | "canonical_ref" | "processing_authorization_ref" | "retirement_reason", string | number | null>>,
): Promise<EbCandidateState> {
  const assignments = Object.entries(fields).map(([key, value]) => `${key}=?`);
  const changed = await tx.sql.run(
    `UPDATE eb_candidates SET ${assignments.join(",")} WHERE engagement_id=? AND candidate_id=? AND revision=?`,
    ...Object.values(fields), engagementId, candidateId, expectedRevision,
  );
  if (changed.changes !== 1) throw new DomainError("stale_version", "候选 revision 已过期");
  return candidateState(await candidateRow(tx, engagementId, candidateId));
}

async function validateCandidateExecution(tx: EbTransaction, principal: EbPrincipal, input: EbCandidateClaimInput, row: CandidateRow) {
  const job = await validateExecution(tx, principal, input.execution);
  const frozen = JSON.parse(job.input_body) as JsonObject;
  const kind = row.consumer_kind === "planner" ? "planner" : row.consumer_kind === "evidence_admission" ? "review" : undefined;
  if (!kind || job.kind !== kind || frozen.candidateId !== row.candidate_id || frozen.intakeSequence !== row.intake_sequence || frozen.consumerKind !== row.consumer_kind || frozen.policyRevision !== row.policy_revision) throw new DomainError("authorization_error", "候选消费责任与任务冻结身份不符");
  if (digest(input.execution.input) !== input.inputDigest) throw new DomainError("stale_version", "候选消费输入摘要不符");
  const binding = await validateProcessingSources(tx, job, JSON.parse(row.source_refs) as EbCandidateManifestItem["sourceRefs"]);
  if (row.consumer_job_id !== null && row.processing_authorization_ref !== binding.authorization_ref) throw new DomainError("authorization_error", "候选处理授权与任务持久绑定不符");
  return { job, binding };
}

export async function claimCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbCandidateClaimInput): Promise<EbCandidateState> {
  const row = await candidateRow(tx, principal.engagementId, input.candidateId);
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "候选 revision 已过期");
  const { job, binding } = await validateCandidateExecution(tx, principal, input, row);
  if (row.consumer_job_id === input.execution.jobId && row.consumer_state === "running") return candidateState(row);
  if (row.consumer_state !== "pending") throw new DomainError("conflict", "候选不是待消费状态");
  return updateCandidate(tx, principal.engagementId, input.candidateId, row.revision, {
    revision: row.revision + 1,
    trust_state: "pending",
    consumer_state: "running",
    consumer_job_id: job.job_id,
    processing_authorization_ref: binding.authorization_ref,
  });
}

export async function stageCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbCandidateStageRequest): Promise<EbCandidateState> {
  const prior = await priorRequest(tx, principal, "eb.candidate.stage", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbCandidateState;
  const row = await candidateRow(tx, principal.engagementId, input.candidateId);
  if (row.revision !== input.expectedRevision || row.consumer_state !== "running" || row.consumer_job_id !== input.execution.jobId) throw new DomainError("stale_version", "候选消费责任已变化");
  await validateCandidateExecution(tx, principal, input, row);
  const next = await updateCandidate(tx, principal.engagementId, input.candidateId, row.revision, {
    revision: row.revision + 1,
    trust_state: "reviewing",
  });
  return rememberRequest(tx, principal, "eb.candidate.stage", input as unknown as JsonObject, next as unknown as JsonObject) as unknown as EbCandidateState;
}

export async function resolveCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbCandidateResolution): Promise<EbCandidateState> {
  const prior = await priorRequest(tx, principal, "eb.candidate.resolve", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbCandidateState;
  const row = await candidateRow(tx, principal.engagementId, input.candidateId);
  if (row.revision !== input.expectedRevision || !["running", "manual_review"].includes(row.consumer_state) || row.consumer_job_id !== input.execution.jobId) throw new DomainError("stale_version", "候选消费责任已变化");
  await validateCandidateExecution(tx, principal, input, row);
  if (digest(input.execution.input) !== input.inputHash) throw new DomainError("stale_version", "候选处置与冻结输入不符");
  let disposition: EbCandidateState["scopeDisposition"];
  if (input.decision === "admit") {
    const assignment = await tx.sql.get<{ engagement_id: string; revision: number }>(
      "SELECT engagement_id,revision FROM eb_assignments WHERE assignment_id=?",
      input.targetId,
    );
    if (!assignment || assignment.engagement_id !== principal.engagementId || assignment.revision !== input.expectedBaseVersion) throw new DomainError("stale_version", "候选目标分派不存在或 revision 已过期");
    disposition = { kind: "assigned", assignmentId: input.targetId, authorizationRef: input.proposalId };
  } else {
    disposition = { kind: "excluded", reason: input.reason, authorizationRef: input.proposalId, limitationRef: input.policyDigest };
  }
  const next = await updateCandidate(tx, principal.engagementId, input.candidateId, row.revision, {
    revision: row.revision + 1,
    trust_state: input.decision === "admit" ? "admitted" : "rejected",
    consumer_state: "completed",
    canonical_ref: input.decision === "admit" ? input.proposalId : null,
    scope_disposition: JSON.stringify(disposition),
  });
  return rememberRequest(tx, principal, "eb.candidate.resolve", input as unknown as JsonObject, next as unknown as JsonObject) as unknown as EbCandidateState;
}

export async function expireCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbCandidateExpireRequest): Promise<EbCandidateState> {
  const prior = await priorRequest(tx, principal, "eb.candidate.expire", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbCandidateState;
  const row = await candidateRow(tx, principal.engagementId, input.candidateId);
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "候选 revision 已过期");
  if (row.trust_state === "retired_expired") return candidateState(row);
  if (Date.parse(row.expires_at) > Date.parse(await tx.sql.now())) throw new DomainError("conflict", "候选尚未到期");
  const next = await updateCandidate(tx, principal.engagementId, input.candidateId, row.revision, {
    revision: row.revision + 1,
    trust_state: "retired_expired",
    consumer_state: "completed",
    scope_disposition: JSON.stringify({ kind: "excluded", reason: "expires_at已到期", authorizationRef: input.requestId, limitationRef: row.policy_revision }),
    retirement_reason: "expires_at已到期",
  });
  return rememberRequest(tx, principal, "eb.candidate.expire", input as unknown as JsonObject, next as unknown as JsonObject) as unknown as EbCandidateState;
}

/** 线索终态处置在同一事务内完成配对消费追踪项；已完成的候选保持幂等。 */
export async function completeLeadCandidate(
  tx: EbTransaction,
  engagementId: string,
  candidateId: string,
  disposition: Exclude<EbCandidateState["scopeDisposition"], { kind: "unresolved" }>,
): Promise<void> {
  const row = await candidateRow(tx, engagementId, candidateId);
  if (row.consumer_state === "completed") return;
  await updateCandidate(tx, engagementId, candidateId, row.revision, {
    revision: row.revision + 1,
    consumer_state: "completed",
    scope_disposition: JSON.stringify(disposition),
  });
}

export async function disposeCandidate(tx: EbTransaction, principal: EbPrincipal, input: EbCandidateDisposeRequest): Promise<EbCandidateState> {
  const prior = await priorRequest(tx, principal, "eb.candidate.dispose", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbCandidateState;
  const row = await candidateRow(tx, principal.engagementId, input.candidateId);
  if (row.revision !== input.expectedRevision || row.consumer_state === "completed") throw new DomainError("stale_version", "候选 revision 或消费状态已变化");
  const next = await updateCandidate(tx, principal.engagementId, input.candidateId, row.revision, {
    revision: row.revision + 1,
    consumer_state: "completed",
    scope_disposition: JSON.stringify(input.disposition),
  });
  return rememberRequest(tx, principal, "eb.candidate.dispose", input as unknown as JsonObject, next as unknown as JsonObject) as unknown as EbCandidateState;
}

/** 按固定 intake 水位完整分页；count 始终是该水位的总数。 */
export async function readCandidateManifest(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbCandidateManifestRequest,
): Promise<EbCandidateManifestPage> {
  await currentControl(tx, principal, input.executionGeneration);
  const upper = input.throughIntakeSequence ?? await generationWatermark(tx, principal.engagementId, input.executionGeneration);
  if (!Number.isSafeInteger(upper) || upper < 0) throw new DomainError("validation_error", "候选固定水位无效");
  const after = input.cursor === null ? 0 : decodeCursor(input.cursor);
  if (input.cursor !== null && after >= upper) throw new DomainError("invalid_cursor", "候选清单游标超过固定水位");
  const total = Number((await tx.sql.get<{ value: number }>(
    "SELECT COUNT(*) AS value FROM eb_candidates WHERE engagement_id=? AND execution_generation=? AND intake_sequence<=?",
    principal.engagementId, input.executionGeneration,
    upper,
  ))!.value);
  const priorCount = Number((await tx.sql.get<{ value: number }>(
    "SELECT COUNT(*) AS value FROM eb_candidates WHERE engagement_id=? AND execution_generation=? AND intake_sequence<=?",
    principal.engagementId, input.executionGeneration,
    after,
  ))!.value);
  const rows = await tx.sql.all<CandidateRow>(
    "SELECT * FROM eb_candidates WHERE engagement_id=? AND execution_generation=? AND intake_sequence>? AND intake_sequence<=? ORDER BY intake_sequence,candidate_id LIMIT ?",
    principal.engagementId, input.executionGeneration,
    after,
    upper,
    input.limit,
  );
  const complete = priorCount + rows.length === total;
  const page: EbCandidateManifestPage = {
    intakeWatermark: await generationWatermark(tx, principal.engagementId, input.executionGeneration),
    count: total,
    items: rows.map(candidateManifestItem),
    nextCursor: complete ? null : encodeCursor(rows.at(-1)?.intake_sequence ?? after),
    complete,
  };
  return page;
}

export async function readCandidateBarrier(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbCandidateBarrierRequest,
): Promise<EbCandidateBarrierResult> {
  await currentControl(tx, principal, input.executionGeneration);
  const rows = await tx.sql.all<CandidateRow>(
    "SELECT * FROM eb_candidates WHERE engagement_id=? AND execution_generation=? ORDER BY intake_sequence,candidate_id",
    principal.engagementId, input.executionGeneration,
  );
  const intakeWatermark = rows.at(-1)?.intake_sequence ?? 0;
  if (input.expectedIntakeWatermark !== intakeWatermark) {
    throw new DomainError("candidate_watermark_conflict", "候选 intake 水位与请求不一致");
  }
  const unresolvedCandidateIds: string[] = [];
  let dispositionWatermark = 0;
  for (const row of rows) {
    const disposition = JSON.parse(row.scope_disposition) as { kind?: unknown };
    const unresolved = disposition.kind === undefined || disposition.kind === "unresolved";
    if (!unresolved) dispositionWatermark = row.intake_sequence;
    if (unresolved) unresolvedCandidateIds.push(row.candidate_id);
  }
  // 线索屏障跨全部执行代际：早期代际与 reopen 的 undigested/assigned 线索同样阻断当前封板。
  const leads = await tx.sql.all<{ lead_id: string; status: string; revision: number }>(
    "SELECT lead_id,status,revision FROM eb_leads WHERE engagement_id=? ORDER BY lead_id",
    principal.engagementId,
  );
  const unresolvedLeads = leads.filter((lead) => lead.status === "undigested" || lead.status === "assigned");
  const result: EbCandidateBarrierResult = {
    intakeWatermark,
    dispositionWatermark,
    count: rows.length,
    unresolvedCount: unresolvedCandidateIds.length,
    archiveGapCount: 0,
    unresolvedCandidateIds,
    archiveGapRefs: [],
    leadCount: leads.length,
    unresolvedLeadCount: unresolvedLeads.length,
    unresolvedLeadIds: unresolvedLeads.slice(0, 100).map((lead) => lead.lead_id),
    deferredLeadCount: leads.filter((lead) => lead.status === "deferred").length,
    digest: digest({
      intakeWatermark,
      dispositionWatermark,
      count: rows.length,
      rows: rows.map((row) => [
        row.candidate_id,
        row.intake_sequence,
        row.revision,
        row.consumer_kind,
        row.policy_revision,
        row.queue,
        digest(JSON.parse(row.source_refs) as JsonObject),
      ]),
      leads: leads.map((lead) => [lead.lead_id, lead.status, lead.revision]),
    }),
  };
  return result;
}
