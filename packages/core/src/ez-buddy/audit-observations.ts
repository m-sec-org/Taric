import type {
  EbAuditObservation,
  EbAuditObservationDisposeRequest,
  EbAuditObservationDisposeResult,
  EbAuditObservationKind,
  EbAuditObservationQueryRequest,
  EbAuditObservationQueryResult,
  EbAuditObservationRecordRequest,
  EbAuditObservationRecordResult,
  EbPrincipal,
  JsonObject,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { assertTenantBinding } from "./tenant.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { digest } from "./digest.js";

export const AUDIT_PROCESS_GAP_KINDS: readonly EbAuditObservationKind[] = [
  "evidence_gap",
  "history_gap",
  "context_noise",
  "coverage_gap",
  "process_violation",
];

const PROCESS_GAP_SET = new Set<string>(AUDIT_PROCESS_GAP_KINDS);

type AuditObservationRow = {
  engagement_id: string;
  tenant_id: string;
  observation_id: string;
  assignment_id: string | null;
  scope_revision: string;
  kind: EbAuditObservation["kind"];
  severity: EbAuditObservation["severity"];
  source_refs: string;
  watermark: number;
  status: EbAuditObservation["status"];
  disposition_ref: string | null;
  summary: string;
  model_profile_ref: string | null;
  execution_generation: number;
  created_at: string;
  updated_at: string;
};

export function isAuditProcessGap(kind: EbAuditObservationKind): boolean {
  return PROCESS_GAP_SET.has(kind);
}

function projectRow(row: AuditObservationRow): EbAuditObservation {
  return {
    observationId: row.observation_id,
    tenantId: row.tenant_id,
    engagementId: row.engagement_id,
    assignmentId: row.assignment_id,
    scopeRevision: row.scope_revision,
    kind: row.kind,
    severity: row.severity,
    sourceRefs: JSON.parse(row.source_refs) as string[],
    watermark: Number(row.watermark),
    status: row.status,
    dispositionRef: row.disposition_ref,
    summary: row.summary,
    modelProfileRef: row.model_profile_ref,
    executionGeneration: Number(row.execution_generation),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 持久化模型 Observer 审计观察；不追加 eb_domain_events 以免水位自追尾。 */
export async function recordAuditObservation(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbAuditObservationRecordRequest,
): Promise<EbAuditObservationRecordResult> {
  if (principal.role !== "host" || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "审计观察写入只允许同项目可信宿主");
  }
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const prior = await priorRequest(tx, principal, "eb.audit.observation.record", input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbAuditObservationRecordResult), duplicate: true };
  }
  if (input.executionGeneration !== control.execution_generation) {
    throw new DomainError("stale_version", "审计观察执行代际与当前控制面不一致");
  }
  if (!Number.isSafeInteger(input.watermark) || input.watermark < 0) {
    throw new DomainError("validation_error", "审计观察水位必须为非负安全整数");
  }
  const eventWatermarkRow = await tx.sql.get<{ max_seq: number | null }>(
    "SELECT MAX(sequence) AS max_seq FROM eb_domain_events WHERE engagement_id=?",
    principal.engagementId,
  );
  const finalEventWatermark = Number(eventWatermarkRow?.max_seq ?? 0);
  if (input.watermark > finalEventWatermark) {
    throw new DomainError(
      "validation_error",
      `审计观察水位(${input.watermark})不能超过当前最终领域事件水位(${finalEventWatermark})`,
    );
  }
  if (!input.scopeRevision.trim() || !input.observationId.trim()) {
    throw new DomainError("validation_error", "审计观察标识与范围修订不能为空");
  }
  if (Buffer.byteLength(input.summary, "utf8") > 2048) {
    throw new DomainError("validation_error", "审计观察摘要超过 2048 字节上限");
  }
  const status = input.status ?? "open";
  const dispositionRef = input.dispositionRef ?? null;
  if (status === "open" && dispositionRef !== null) {
    throw new DomainError("validation_error", "open 状态审计观察不能预置 dispositionRef");
  }
  if ((status === "disposed" || status === "accepted") && (typeof dispositionRef !== "string" || !dispositionRef.trim())) {
    throw new DomainError("validation_error", "已处置或显式接受的审计观察必须携带 dispositionRef");
  }
  if (input.assignmentId !== null) {
    const assignment = await tx.sql.get<{ engagement_id: string }>(
      "SELECT engagement_id FROM eb_assignments WHERE engagement_id=? AND assignment_id=?",
      principal.engagementId,
      input.assignmentId,
    );
    if (!assignment) throw new DomainError("authorization_error", "审计观察引用的分派不属于当前项目");
  }
  const sourceRefs = [...new Set(input.sourceRefs)];
  const modelProfileRef = input.modelProfileRef ?? null;
  const existing = await tx.sql.get<AuditObservationRow>(
    "SELECT * FROM eb_audit_observations WHERE engagement_id=? AND tenant_id=? AND observation_id=?",
    principal.engagementId,
    tenantId,
    input.observationId,
  );
  if (existing) {
    const expectedDigest = digest({
      assignmentId: existing.assignment_id,
      scopeRevision: existing.scope_revision,
      kind: existing.kind,
      severity: existing.severity,
      sourceRefs: JSON.parse(existing.source_refs) as string[],
      watermark: Number(existing.watermark),
      summary: existing.summary,
      modelProfileRef: existing.model_profile_ref,
      executionGeneration: Number(existing.execution_generation),
    });
    const incomingDigest = digest({
      assignmentId: input.assignmentId,
      scopeRevision: input.scopeRevision,
      kind: input.kind,
      severity: input.severity,
      sourceRefs,
      watermark: input.watermark,
      summary: input.summary,
      modelProfileRef,
      executionGeneration: input.executionGeneration,
    });
    if (expectedDigest !== incomingDigest) {
      throw new DomainError("idempotency_conflict", "审计观察 observationId 已绑定其他内容");
    }
    const result: EbAuditObservationRecordResult = { observation: projectRow(existing), duplicate: true };
    await rememberRequest(tx, principal, "eb.audit.observation.record", input as unknown as JsonObject, result as unknown as JsonObject);
    return result;
  }
  const now = await tx.sql.now();
  await tx.sql.run(
    `INSERT INTO eb_audit_observations(
      engagement_id,tenant_id,observation_id,assignment_id,scope_revision,
      kind,severity,source_refs,watermark,status,disposition_ref,
      summary,model_profile_ref,execution_generation,created_at,updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    principal.engagementId,
    tenantId,
    input.observationId,
    input.assignmentId,
    input.scopeRevision,
    input.kind,
    input.severity,
    JSON.stringify(sourceRefs),
    input.watermark,
    status,
    dispositionRef,
    input.summary,
    modelProfileRef,
    input.executionGeneration,
    input.createdAt,
    now,
  );
  const observation: EbAuditObservation = {
    observationId: input.observationId,
    tenantId,
    engagementId: principal.engagementId,
    assignmentId: input.assignmentId,
    scopeRevision: input.scopeRevision,
    kind: input.kind,
    severity: input.severity,
    sourceRefs,
    watermark: input.watermark,
    status,
    dispositionRef,
    summary: input.summary,
    modelProfileRef,
    executionGeneration: input.executionGeneration,
    createdAt: input.createdAt,
    updatedAt: now,
  };
  const result: EbAuditObservationRecordResult = { observation, duplicate: false };
  await rememberRequest(tx, principal, "eb.audit.observation.record", input as unknown as JsonObject, result as unknown as JsonObject);
  return result;
}

/** 操作员处置或显式接受 open 审计观察；不追加 eb_domain_events 以免水位自追尾。 */
export async function disposeAuditObservation(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbAuditObservationDisposeRequest,
): Promise<EbAuditObservationDisposeResult> {
  if (principal.role !== "operator" || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "审计观察处置只允许同项目操作员");
  }
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const prior = await priorRequest(tx, principal, "eb.audit.observation.dispose", input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbAuditObservationDisposeResult), duplicate: true };
  }
  if (!input.dispositionRef.trim()) {
    throw new DomainError("validation_error", "审计观察处置必须携带非空 dispositionRef");
  }
  const existing = await tx.sql.get<AuditObservationRow>(
    "SELECT * FROM eb_audit_observations WHERE engagement_id=? AND tenant_id=? AND observation_id=?",
    principal.engagementId,
    tenantId,
    input.observationId,
  );
  if (!existing) {
    throw new DomainError("conflict", "待处置的审计观察不存在");
  }
  if (existing.status !== "open") {
    if (existing.status === input.status && existing.disposition_ref === input.dispositionRef) {
      const result: EbAuditObservationDisposeResult = { observation: projectRow(existing), duplicate: true };
      await rememberRequest(tx, principal, "eb.audit.observation.dispose", input as unknown as JsonObject, result as unknown as JsonObject);
      return result;
    }
    throw new DomainError("conflict", "审计观察已处于终态，不能重复覆盖处置");
  }
  const now = await tx.sql.now();
  const changed = await tx.sql.run(
    "UPDATE eb_audit_observations SET status=?,disposition_ref=?,updated_at=? WHERE engagement_id=? AND tenant_id=? AND observation_id=? AND status='open'",
    input.status,
    input.dispositionRef,
    now,
    principal.engagementId,
    tenantId,
    input.observationId,
  );
  if (changed.changes !== 1) throw new DomainError("stale_version", "审计观察状态并发冲突");
  const updated = await tx.sql.get<AuditObservationRow>(
    "SELECT * FROM eb_audit_observations WHERE engagement_id=? AND tenant_id=? AND observation_id=?",
    principal.engagementId,
    tenantId,
    input.observationId,
  );
  const result: EbAuditObservationDisposeResult = { observation: projectRow(updated!), duplicate: false };
  await rememberRequest(tx, principal, "eb.audit.observation.dispose", input as unknown as JsonObject, result as unknown as JsonObject);
  return result;
}

/** 只读查询当前项目的审计观察集合、未处置过程缺口标识与最大观察水位。 */
export async function queryAuditObservations(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbAuditObservationQueryRequest,
): Promise<EbAuditObservationQueryResult> {
  if ((principal.role !== "host" && principal.role !== "operator") || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "审计观察查询身份与项目不符");
  }
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const clauses = ["engagement_id=?", "tenant_id=?"];
  const params: unknown[] = [principal.engagementId, tenantId];
  if (input.status !== undefined) {
    clauses.push("status=?");
    params.push(input.status);
  }
  if (input.kind !== undefined) {
    clauses.push("kind=?");
    params.push(input.kind);
  }
  if (input.assignmentId !== undefined) {
    clauses.push("assignment_id=?");
    params.push(input.assignmentId);
  }
  if (input.executionGeneration !== undefined) {
    clauses.push("execution_generation=?");
    params.push(input.executionGeneration);
  }
  const rows = await tx.sql.all<AuditObservationRow>(
    `SELECT * FROM eb_audit_observations WHERE ${clauses.join(" AND ")} ORDER BY watermark ASC, observation_id ASC`,
    ...params,
  );
  const items = rows.map(projectRow);
  const openProcessGapIds = items
    .filter(item => item.status === "open" && isAuditProcessGap(item.kind))
    .map(item => item.observationId);
  const maxWatermark = items.reduce((max, item) => Math.max(max, item.watermark), 0);
  return {
    source: "authority",
    engagementId: principal.engagementId,
    items,
    openProcessGapIds,
    maxWatermark,
  };
}

/** 封板屏障读取：返回未处置过程缺口列表、Observer 审计水位、最终领域事件水位与审计 lane 启用状态。 */
export async function observerAuditBarrierState(
  tx: EbTransaction,
  engagementId: string,
  executionGeneration: number,
): Promise<{
  auditLaneActive: boolean;
  openProcessGapIds: string[];
  observerWatermark: number;
  finalEventWatermark: number;
}> {
  const obsCountRow = await tx.sql.get<{ count: number; max_wm: number | null }>(
    "SELECT COUNT(*) AS count, MAX(watermark) AS max_wm FROM eb_audit_observations WHERE engagement_id=? AND execution_generation=?",
    engagementId,
    executionGeneration,
  );
  const gapRows = await tx.sql.all<{ observation_id: string }>(
    "SELECT observation_id FROM eb_audit_observations WHERE engagement_id=? AND execution_generation=? AND status='open' AND kind IN ('evidence_gap','history_gap','context_noise','coverage_gap','process_violation') ORDER BY observation_id ASC",
    engagementId,
    executionGeneration,
  );
  const auditBoardRow = await tx.sql.get<{ count: number; max_wm: number | null }>(
    "SELECT COUNT(*) AS count, MAX(processed_watermark) AS max_wm FROM eb_boards WHERE engagement_id=? AND execution_generation=? AND scope_id LIKE 'observer-audit:%'",
    engagementId,
    executionGeneration,
  );
  const eventRow = await tx.sql.get<{ max_seq: number | null }>(
    "SELECT MAX(sequence) AS max_seq FROM eb_domain_events WHERE engagement_id=?",
    engagementId,
  );
  const auditLaneActive = Number(obsCountRow?.count ?? 0) > 0 || Number(auditBoardRow?.count ?? 0) > 0;
  // 严格隔离模型审计 lane 水位：不得混入确定性 observer:% 看板掩盖滞后的 observer-audit:% 审计。
  const observerWatermark = Math.max(
    Number(obsCountRow?.max_wm ?? 0),
    Number(auditBoardRow?.max_wm ?? 0),
  );
  const finalEventWatermark = Number(eventRow?.max_seq ?? 0);
  return {
    auditLaneActive,
    openProcessGapIds: gapRows.map(row => row.observation_id),
    observerWatermark,
    finalEventWatermark,
  };
}
