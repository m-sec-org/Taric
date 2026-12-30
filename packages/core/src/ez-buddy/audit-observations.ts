import type {
  EbAuditObservation,
  EbAuditObservationBarrierRequest,
  EbAuditObservationBarrierResult,
  EbAuditObservationCompleteRequest,
  EbAuditObservationCompleteResult,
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

/** 可审计业务域白名单：仅业务产出域推进审计屏障水位，彻底隔离 roster/collab_board 协同噪音，防止零线索免检与自追尾。 */
export const AUDITABLE_DOMAIN_ALLOWLIST = ["lead", "report", "review_decision"] as const;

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

/**
 * 权威模型 Observer 审计完成提交：
 * - 校验 jobId 为当前项目当前代际的 model_audit 看板任务、已成功完成（非 failed 结果），且 eventThrough 严格等于冻结任务输入；
 * - 单调推进 eb_observer_audit_state.audited_watermark = MAX(audited_watermark, eventThrough) 与 completed_runs += 1；
 * - 即使本轮产出 0 条 auditObservations / NO_CHANGE，也照常推进权威水位，绝不信任模型填写的任意 obs.watermark；
 * - 不追加 eb_domain_events，杜绝自追尾。
 */
export async function completeAuditObservation(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbAuditObservationCompleteRequest,
): Promise<EbAuditObservationCompleteResult> {
  if (principal.role !== "host" || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "审计完成推进只允许同项目可信宿主");
  }
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const prior = await priorRequest(tx, principal, "eb.audit.observation.complete", input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbAuditObservationCompleteResult), duplicate: true };
  }
  if (input.executionGeneration !== undefined && input.executionGeneration !== control.execution_generation) {
    throw new DomainError("stale_version", "审计完成执行代际与当前控制面不一致");
  }
  if (!Number.isSafeInteger(input.eventThrough) || input.eventThrough < 0) {
    throw new DomainError("validation_error", "审计完成水位必须为非负安全整数");
  }
  const job = await tx.sql.get<{
    job_id: string;
    kind: string;
    status: string;
    input_body: string;
    result_ref: string | null;
  }>(
    "SELECT job_id, kind, status, input_body, result_ref FROM eb_jobs WHERE engagement_id=? AND job_id=?",
    principal.engagementId,
    input.jobId,
  );
  if (!job) {
    throw new DomainError("job_not_found", "审计完成引用的任务不存在");
  }
  if (job.kind !== "board") {
    throw new DomainError("authorization_error", "审计完成只接受 model_audit 看板任务");
  }
  let parsedInput: Record<string, unknown> | null = null;
  try {
    const candidate: unknown = JSON.parse(job.input_body);
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsedInput = candidate as Record<string, unknown>;
    }
  } catch {
    parsedInput = null;
  }
  const obs = parsedInput?.observation;
  if (!parsedInput || !obs || typeof obs !== "object" || Array.isArray(obs) || (obs as Record<string, unknown>).phase !== "model_audit") {
    throw new DomainError("authorization_error", "审计完成引用任务不是 model_audit 审计作业");
  }
  if (Number(parsedInput.executionGeneration ?? -1) !== control.execution_generation) {
    throw new DomainError("stale_version", "审计完成引用任务不属于当前执行代际");
  }
  const frozenEventThrough = Number(parsedInput.eventThrough ?? -1);
  if (!Number.isSafeInteger(frozenEventThrough) || frozenEventThrough < 0 || frozenEventThrough !== input.eventThrough) {
    throw new DomainError("validation_error", `审计完成水位(${input.eventThrough})与冻结任务输入 eventThrough(${frozenEventThrough})不一致`);
  }
  if (job.status !== "completed") {
    throw new DomainError("conflict", "未完成的 model_audit 作业不得推进权威审计水位");
  }
  if (!job.result_ref) {
    throw new DomainError("conflict", "审计任务缺少结果引用，不得推进权威审计水位");
  }
  const resultRow = await tx.sql.get<{ result_body: string }>(
    "SELECT result_body FROM eb_job_results WHERE result_ref=? AND job_id=?",
    job.result_ref,
    job.job_id,
  );
  if (!resultRow || typeof resultRow.result_body !== "string" || !resultRow.result_body.trim()) {
    throw new DomainError("conflict", "审计任务缺少有效成功结果正文，不得推进权威审计水位");
  }
  let parsedResult: Record<string, unknown> | null = null;
  try {
    const candidate: unknown = JSON.parse(resultRow.result_body);
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      parsedResult = candidate as Record<string, unknown>;
    }
  } catch {
    parsedResult = null;
  }
  if (!parsedResult) {
    throw new DomainError("conflict", "审计任务结果正文损坏，不得推进权威审计水位");
  }
  if (parsedResult.outcome === "failed") {
    throw new DomainError("conflict", "失败的 model_audit 作业不得推进权威审计水位");
  }

  const now = await tx.sql.now();
  const existing = await tx.sql.get<{
    audited_watermark: number;
    completed_runs: number;
  }>(
    "SELECT audited_watermark, completed_runs FROM eb_observer_audit_state WHERE engagement_id=? AND tenant_id=?",
    principal.engagementId,
    tenantId,
  );
  const nextWatermark = Math.max(Number(existing?.audited_watermark ?? 0), frozenEventThrough);
  const nextCompletedRuns = Number(existing?.completed_runs ?? 0) + 1;

  if (existing) {
    await tx.sql.run(
      "UPDATE eb_observer_audit_state SET audited_watermark=?, completed_runs=?, last_job_id=?, last_completed_at=?, updated_at=? WHERE engagement_id=? AND tenant_id=?",
      nextWatermark,
      nextCompletedRuns,
      input.jobId,
      now,
      now,
      principal.engagementId,
      tenantId,
    );
  } else {
    await tx.sql.run(
      "INSERT INTO eb_observer_audit_state(engagement_id, tenant_id, audited_watermark, completed_runs, last_job_id, last_completed_at, updated_at) VALUES(?,?,?,?,?,?,?)",
      principal.engagementId,
      tenantId,
      nextWatermark,
      nextCompletedRuns,
      input.jobId,
      now,
      now,
    );
  }

  const result: EbAuditObservationCompleteResult = {
    source: "authority",
    engagementId: principal.engagementId,
    executionGeneration: control.execution_generation,
    auditedWatermark: nextWatermark,
    completedRuns: nextCompletedRuns,
    lastJobId: input.jobId,
    lastCompletedAt: now,
    duplicate: false,
  };
  await rememberRequest(tx, principal, "eb.audit.observation.complete", input as unknown as JsonObject, result as unknown as JsonObject);
  return result;
}

/** 封板屏障读取：基于权威 eb_observer_audit_state 与可审计业务域白名单（lead / report / review_decision），彻底移除 auditLaneActive 豁免。 */
export async function observerAuditBarrierState(
  tx: EbTransaction,
  engagementId: string,
  executionGeneration: number,
): Promise<{
  auditLaneActive: boolean;
  openProcessGapIds: string[];
  observerWatermark: number;
  finalEventWatermark: number;
  completedRuns: number;
}> {
  const gapRows = await tx.sql.all<{ observation_id: string }>(
    "SELECT observation_id FROM eb_audit_observations WHERE engagement_id=? AND execution_generation=? AND status='open' AND kind IN ('evidence_gap','history_gap','context_noise','coverage_gap','process_violation') ORDER BY observation_id ASC",
    engagementId,
    executionGeneration,
  );
  const tenantRow = await tx.sql.get<{ tenant_id: string }>(
    "SELECT tenant_id FROM eb_engagement_tenants WHERE engagement_id=?",
    engagementId,
  );
  const stateRow = tenantRow
    ? await tx.sql.get<{ audited_watermark: number; completed_runs: number }>(
      "SELECT audited_watermark, completed_runs FROM eb_observer_audit_state WHERE engagement_id=? AND tenant_id=?",
      engagementId,
      tenantRow.tenant_id,
    )
    : await tx.sql.get<{ audited_watermark: number; completed_runs: number }>(
      "SELECT audited_watermark, completed_runs FROM eb_observer_audit_state WHERE engagement_id=?",
      engagementId,
    );
  const eventRow = await tx.sql.get<{ max_seq: number | null }>(
    "SELECT MAX(sequence) AS max_seq FROM eb_domain_events WHERE engagement_id=? AND domain IN ('lead','report','review_decision')",
    engagementId,
  );
  const observerWatermark = Number(stateRow?.audited_watermark ?? 0);
  const completedRuns = Number(stateRow?.completed_runs ?? 0);
  const finalEventWatermark = Number(eventRow?.max_seq ?? 0);
  return {
    auditLaneActive: true,
    openProcessGapIds: gapRows.map(row => row.observation_id),
    observerWatermark,
    finalEventWatermark,
    completedRuns,
  };
}

/**
 * 跨方言（SQLite / PostgreSQL，零 json_extract）查询模型 Observer 审计屏障状态：
 * 联查 `eb_jobs LEFT JOIN eb_job_results` 并在 JS 侧精确过滤 `phase === "model_audit"`，
 * 准确区分成功完成与 `jobs.commit({ outcome: "failed" })` 失败运行（后者 `eb_jobs.status` 仍为 `completed`）。
 */
export async function queryAuditObservationBarrier(
  tx: EbTransaction,
  principal: EbPrincipal,
  input: EbAuditObservationBarrierRequest,
): Promise<EbAuditObservationBarrierResult> {
  if ((principal.role !== "host" && principal.role !== "operator") || principal.engagementId !== input.engagementId) {
    throw new DomainError("authorization_error", "审计屏障查询身份与项目不符");
  }
  await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const control = await tx.sql.get<{ execution_generation: number }>(
    "SELECT execution_generation FROM eb_engagement_control WHERE engagement_id=?",
    principal.engagementId,
  );
  const executionGeneration = input.executionGeneration ?? Number(control?.execution_generation ?? 0);
  const barrier = await observerAuditBarrierState(tx, principal.engagementId, executionGeneration);
  const auditableEventWatermark = barrier.finalEventWatermark;
  const auditedWatermark = barrier.observerWatermark;

  const jobRows = await tx.sql.all<{
    job_id: string;
    status: string;
    input_body: string;
    result_ref: string | null;
    result_body: string | null;
  }>(
    "SELECT j.job_id, j.status, j.input_body, j.result_ref, r.result_body FROM eb_jobs j LEFT JOIN eb_job_results r ON r.result_ref=j.result_ref AND r.job_id=j.job_id WHERE j.engagement_id=? AND j.kind='board' ORDER BY j.job_id ASC",
    principal.engagementId,
  );

  let activeModelAuditJobId: string | null = null;
  let failedRunsForCurrentLag = 0;
  let failedRunsInGeneration = 0;
  let unreconciledCompletedJob: { jobId: string; eventThrough: number } | null = null;

  for (const row of jobRows) {
    let parsedInput: Record<string, unknown> | null = null;
    try {
      const candidate: unknown = JSON.parse(row.input_body);
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsedInput = candidate as Record<string, unknown>;
      }
    } catch {
      continue;
    }
    if (!parsedInput) continue;
    const obs = parsedInput.observation;
    if (!obs || typeof obs !== "object" || Array.isArray(obs) || (obs as Record<string, unknown>).phase !== "model_audit") {
      continue;
    }
    const jobGen = Number(parsedInput.executionGeneration ?? -1);
    if (jobGen !== executionGeneration) continue;

    if (row.status === "queued" || row.status === "running") {
      if (activeModelAuditJobId === null) activeModelAuditJobId = row.job_id;
      continue;
    }

    let isFailed = row.status === "failed";
    let hasValidSuccessResult = false;
    if (typeof row.result_body === "string" && row.result_body.trim()) {
      try {
        const parsedResult = JSON.parse(row.result_body) as Record<string, unknown>;
        if (parsedResult && typeof parsedResult === "object" && !Array.isArray(parsedResult)) {
          if (parsedResult.outcome === "failed") {
            isFailed = true;
          } else if (row.status === "completed" && row.result_ref) {
            hasValidSuccessResult = true;
          }
        }
      } catch {
        // 无法解析结果体时不误计为成功
      }
    }

    const jobEventThrough = Number(parsedInput.eventThrough ?? -1);
    if (isFailed) {
      failedRunsInGeneration += 1;
      if (jobEventThrough >= auditableEventWatermark) {
        failedRunsForCurrentLag += 1;
      }
    } else if (hasValidSuccessResult && Number.isSafeInteger(jobEventThrough) && jobEventThrough > auditedWatermark) {
      if (!unreconciledCompletedJob || jobEventThrough >= unreconciledCompletedJob.eventThrough) {
        unreconciledCompletedJob = { jobId: row.job_id, eventThrough: jobEventThrough };
      }
    }
  }

  const budgetRow = await tx.sql.get<{
    currency: string;
    token_limit: number;
    byte_limit: number;
    cost_limit_micros: number;
    reserved_tokens: number;
    reserved_bytes: number;
    reserved_cost_micros: number;
    consumed_tokens: number;
    consumed_bytes: number;
    consumed_cost_micros: number;
  }>(
    "SELECT currency, token_limit, byte_limit, cost_limit_micros, reserved_tokens, reserved_bytes, reserved_cost_micros, consumed_tokens, consumed_bytes, consumed_cost_micros FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?",
    principal.engagementId,
    principal.engagementId,
  );
  const remainingBudget = budgetRow
    ? {
      tokens: Math.max(0, Number(budgetRow.token_limit) - Number(budgetRow.consumed_tokens) - Number(budgetRow.reserved_tokens)),
      bytes: Math.max(0, Number(budgetRow.byte_limit) - Number(budgetRow.consumed_bytes) - Number(budgetRow.reserved_bytes)),
      costMicros: Math.max(0, Number(budgetRow.cost_limit_micros) - Number(budgetRow.consumed_cost_micros) - Number(budgetRow.reserved_cost_micros)),
      currency: budgetRow.currency,
    }
    : null;

  return {
    source: "authority",
    engagementId: principal.engagementId,
    executionGeneration,
    auditableEventWatermark,
    auditedWatermark,
    completedRuns: barrier.completedRuns,
    activeModelAuditJobId,
    failedRunsForCurrentLag,
    failedRunsInGeneration,
    remainingBudget,
    unreconciledCompletedJob,
  };
}
