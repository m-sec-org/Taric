import { historicalExecution, insertEffect } from "./effects.js";
import { markExecutionRosterWaitingContinuation } from "./collab.js";
import { createHash } from "node:crypto";
import type { EbPrincipal, EbReportContent, EbReportAcceptRequest, EbJobExecution, EbTaskManifest, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import type { EbTransaction } from "./transaction.js";
import { digest } from "./digest.js";
import { readAssignment } from "./assignments.js";
import { readCurrentJob, validateExecution, commitJobResult, commitRecoveredJobResult } from "./jobs.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import { appendDomainEvent } from "./events.js";

export type ReportTestHooks = { /** 仅 Core 测试构造传入，协议请求不能触发。 */ fault?: (point: "report.after-insert" | "review.after-insert") => void };
export type CatalogSource = { ref: string; sessionId: string; catalogDigest: string; row: JsonObject };
export type ReportPreparation = { prior?: JsonObject; execution?: EbJobExecution; sources?: CatalogSource[]; pendingRefs?: string[] };
export type VerifiedReport = ReportPreparation & { reportBytesBase64: string };

async function executionForReport(tx: EbTransaction, principal: EbPrincipal, request: EbReportAcceptRequest): Promise<EbJobExecution> {
  const series = await tx.sql.get<{ engagement_id: string; assignment_id: string }>("SELECT engagement_id,assignment_id FROM eb_reports WHERE report_id=? LIMIT 1", request.reportId);
  if (series && (series.engagement_id !== principal.engagementId || series.assignment_id !== request.assignmentId)) throw new DomainError("conflict", "报告系列已经绑定其他项目或分派");
  const assignment = await readAssignment(tx, principal, request.assignmentId);
  if (assignment.phase !== "executing" || assignment.revision !== request.expectedRevision) throw new DomainError("stale_version", "分派阶段或修订已过期");
  const job = await readCurrentJob(tx.sql, assignment.job_id);
  const execution = { jobId: job.job_id, workItemId: job.work_item_id, kind: job.kind as EbJobExecution["kind"], fence: request.fence, input: JSON.parse(job.input_body) as JsonObject };
  await validateExecution(tx, principal, execution);
  const run = await tx.sql.get<{ body: string }>("SELECT body FROM work_runs WHERE run_id=? AND engagement_id=?", request.fence.runId, principal.engagementId);
  const sessionId = run ? (JSON.parse(run.body) as JsonObject).task_session_ref : undefined;
  const binding = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, request.historyWatermark.sessionId);
  if (sessionId !== request.historyWatermark.sessionId || request.historyWatermark.branchId !== "main" || !binding || binding.mode !== "run-bound" || binding.work_run_id !== request.fence.runId || binding.attempt_id !== request.fence.attemptId || binding.generation !== request.fence.generation || binding.owner_host !== principal.id) throw new DomainError("authorization_error", "报告历史水位必须绑定当前真实执行会话");
  const manifest = JSON.parse(assignment.task_manifest) as EbTaskManifest;
  const itemIds = new Set(manifest.acceptanceCriteria.map((_, index) => `criterion:${index + 1}`));
  const seen = new Set<string>();
  const refs = new Set(request.evidenceRefs.map((item) => item.ref));
  if (refs.size !== request.evidenceRefs.length) throw new DomainError("validation_error", "证据声明引用不能重复");
  for (const item of request.checklistResults) {
    if (!itemIds.has(item.itemId) || seen.has(item.itemId) || item.evidenceRefs.some((ref) => !refs.has(ref))) throw new DomainError("validation_error", "检查项必须唯一且属于冻结验收清单，引用必须已声明");
    seen.add(item.itemId);
  }
  return execution;
}
export async function catalogSource(tx: EbTransaction, principal: EbPrincipal, ref: string): Promise<CatalogSource | undefined> {
  const record = await tx.sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, ref);
  if (!record) return undefined;
  const row = JSON.parse(record.body) as JsonObject;
  if (row.storage_mode !== "taric_stored" || row.content_status !== "available" || row.integrity_status !== "verified" || ["task_credential", "credential", "credentials"].includes(String(row.category))) throw new DomainError("authorization_error", "报告及可解析证据必须是同项目已持久验证的非凭证正文");
  if (row.content_ref !== ref || !Number.isSafeInteger(row.version) || Number(row.version) < 1 || ref !== `${row.artifact_id}@v${row.version}` || row.engagement_id !== principal.engagementId) throw new DomainError("conflict", "正文精确版本或项目绑定不符");
  return { ref, sessionId: String(row.session_id), catalogDigest: digest(row), row };
}
/** 短事务只校验身份及不可变目录；全字节读取在事务外完成。 */
export async function prepareReport(tx: EbTransaction, principal: EbPrincipal, request: EbReportAcceptRequest): Promise<ReportPreparation> {
  const prior = await priorRequest(tx, principal, "eb.report.accept", request);
  if (prior) return { prior };
  const execution = await executionForReport(tx, principal, request);
  const source = await catalogSource(tx, principal, request.reportArtifactRef);
  if (!source || source.sessionId !== request.historyWatermark.sessionId || source.row.work_run_id !== request.fence.runId || source.row.attempt_id !== request.fence.attemptId || source.row.generation !== request.fence.generation) throw new DomainError("authorization_error", "正式报告必须来自当前执行和 Attempt 的精确 Artifact");
  const sources = [source];
  const pendingRefs: string[] = [];
  for (const declaration of request.evidenceRefs) {
    const evidence = declaration.hash === null ? undefined : await catalogSource(tx, principal, declaration.ref);
    if (!evidence) { pendingRefs.push(declaration.ref); continue; }
    if (evidence.row.content_hash !== declaration.hash) throw new DomainError("conflict", "证据声明摘要与真实正文不符");
    if (!sources.some((item) => item.ref === evidence.ref)) sources.push(evidence);
  }
  return { execution, sources, pendingRefs };
}
export async function verifyReportBytes(preparation: ReportPreparation, request: EbReportAcceptRequest, read: (source: CatalogSource, cursor?: string) => Promise<Record<string, unknown>>): Promise<VerifiedReport> {
  let reportBytesBase64 = "";
  for (const source of preparation.sources!) {
    const parts: Buffer[] = [];
    const hash = createHash("sha256");
    let cursor: string | undefined;
    let length = 0;
    do {
      const page = await read(source, cursor);
      const bytes = Buffer.from(String(page.data), "base64");
      if (page.content_ref !== source.ref || page.content_hash !== source.row.content_hash || page.chunk_verified !== true || page.byte_offset !== length || page.byte_length !== bytes.length || bytes.length === 0 && Number(source.row.byte_length) !== 0) throw new DomainError("conflict", "正文分页不连续或校验失败");
      length += bytes.length;
      if (length > Number(source.row.byte_length)) throw new DomainError("conflict", "正文超出持久长度");
      hash.update(bytes);
      if (source.ref === request.reportArtifactRef) parts.push(bytes);
      cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
    } while (cursor);
    if (length !== source.row.byte_length || `sha256:${hash.digest("hex")}` !== source.row.content_hash) throw new DomainError("conflict", "完整正文长度或摘要不符");
    if (source.ref === request.reportArtifactRef) reportBytesBase64 = Buffer.concat(parts).toString("base64");
  }
  const { payloadHash, reportArtifactRef: _ref, ...content } = request;
  if (digest({ ...content, reportBytesBase64 }) !== payloadHash) throw new DomainError("validation_error", "报告内容摘要与完整原始字节或受理字段不符");
  return { ...preparation, reportBytesBase64 };
}
const TIER2_EVIDENCE_CATEGORIES = new Set(["command-evidence", "tty-evidence"]);

function extractFindingEvidenceRefs(reportBytesBase64: string): string[] {
  const text = Buffer.from(reportBytesBase64, "base64").toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim().match(/^```json\s*\n([\s\S]*?)\n```$/)?.[1] ?? text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const draft = parsed as JsonObject;
  if (draft.version !== "eb.solver.findings/1" || !Array.isArray(draft.findings)) return [];
  const refs = new Set<string>();
  for (const raw of draft.findings) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const list = (raw as JsonObject).evidenceRefs;
    if (!Array.isArray(list)) continue;
    for (const ref of list) {
      if (typeof ref === "string" && ref.trim()) refs.add(ref);
    }
  }
  return [...refs];
}

export async function acceptReport(tx: EbTransaction, principal: EbPrincipal, request: EbReportAcceptRequest, verified: VerifiedReport, hooks?: ReportTestHooks, recoveryExecution?: EbJobExecution): Promise<JsonObject> {
  tx.auditMetadata = { work_item_id: request.fence.workItemId, work_run_id: request.fence.runId, attempt_id: request.fence.attemptId, generation: request.fence.generation, input_hash: request.payloadHash, idempotency_key: request.requestId, report_id: request.reportId, report_artifact_ref: request.reportArtifactRef };
  const prior = await priorRequest(tx, principal, "eb.report.accept", request);
  if (prior) return prior;
  const execution = recoveryExecution ?? await executionForReport(tx, principal, request);
  const categoryByRef = new Map<string, string>();
  for (const source of verified.sources!) {
    const current = await catalogSource(tx, principal, source.ref);
    if (!current || current.catalogDigest !== source.catalogDigest) throw new DomainError("stale_version", "正文目录在受理前已变化");
    if (typeof current.row.category === "string") categoryByRef.set(source.ref, current.row.category);
  }
  // 12-08 不变量 #6（Finding 100% Tier 1）：禁止将 command-evidence / tty-evidence 作为任何 Finding 的证据引用，同时允许作为非 Finding 报告辅助证据。
  for (const findingRef of extractFindingEvidenceRefs(verified.reportBytesBase64)) {
    let category = categoryByRef.get(findingRef);
    if (category === undefined) {
      const row = await tx.sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, findingRef);
      if (row) {
        const parsed = JSON.parse(row.body) as JsonObject;
        if (typeof parsed.category === "string") category = parsed.category;
      }
    }
    if (category && TIER2_EVIDENCE_CATEGORIES.has(category)) {
      throw new DomainError("authorization_error", `Finding 证据必须 100% 为 Tier 1，禁止引用 ${category}: ${findingRef}`);
    }
  }
  const previous = await tx.sql.get<{ revision: number }>("SELECT COALESCE(MAX(report_revision),0) AS revision FROM eb_reports WHERE assignment_id=? AND engagement_id=?", request.assignmentId, principal.engagementId);
  const reportRevision = previous!.revision + 1;
  const final = request.submissionKind === "final";
  const manifest = final ? JSON.parse((await readAssignment(tx, principal, request.assignmentId)).task_manifest) as EbTaskManifest : undefined;
  const missingChecklistItems = manifest?.acceptanceCriteria.map((_, index) => `criterion:${index + 1}`).filter((id) => !request.checklistResults.some((item) => item.itemId === id)) ?? [];
  const phase = final ? verified.pendingRefs!.length > 0 || missingChecklistItems.length > 0 ? "awaiting_evidence" : "awaiting_audit" : "executing";
  await tx.sql.run("INSERT INTO eb_reports(report_id,engagement_id,request_id,assignment_id,report_revision,submission_kind,payload_hash,report_artifact_ref,run_id,attempt_id,session_id,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", request.reportId, principal.engagementId, request.requestId, request.assignmentId, reportRevision, request.submissionKind, request.payloadHash, request.reportArtifactRef, request.fence.runId, request.fence.attemptId, request.historyWatermark.sessionId, JSON.stringify(request));
  hooks?.fault?.("report.after-insert");
  let reviewCaseId: string | null = null;
  let stopEffectId: string | null = null;
  if (final) {
    const assemblyId = uuidv7();
    reviewCaseId = uuidv7();
    stopEffectId = uuidv7();
    const assembly = { historyWatermark: request.historyWatermark, historyStatus: "pending", evidenceDeclarations: request.evidenceRefs.map((item) => ({ ...item, status: verified.pendingRefs!.includes(item.ref) ? "pending" : "verified_bytes", trust: "untrusted" })), missingChecklistItems, coverageCellRefs: manifest!.coverageCellRefs };
    await tx.sql.run("INSERT INTO eb_evidence_assemblies(assembly_id,engagement_id,report_id,report_revision,status,body) VALUES(?,?,?,?,'pending',?)", assemblyId, principal.engagementId, request.reportId, reportRevision, JSON.stringify(assembly));
    await tx.sql.run("INSERT INTO eb_review_cases(review_case_id,engagement_id,assignment_id,report_id,report_revision,assembly_id,phase) VALUES(?,?,?,?,?,?,?)", reviewCaseId, principal.engagementId, request.assignmentId, request.reportId, reportRevision, assemblyId, phase);
    const launch = await tx.sql.get<{ identity_body: string }>("SELECT identity_body FROM eb_runtime_effects WHERE engagement_id=? AND assignment_id=? AND run_id=? AND attempt_id=? AND kind='launch'", principal.engagementId, request.assignmentId, request.fence.runId, request.fence.attemptId);
    if (!launch) throw new DomainError("conflict", "执行缺少稳定启动意图");
    await insertEffect(tx.sql, { effectId: stopEffectId, engagementId: principal.engagementId, assignmentId: request.assignmentId, fence: request.fence, kind: "stop", revision: request.expectedRevision + 1, identity: JSON.parse(launch.identity_body), idempotencyKey: `final:${request.reportId}:${reportRevision}` });
    const result = { reportId: request.reportId, reportRevision, reportArtifactRef: request.reportArtifactRef, payloadHash: request.payloadHash, reviewCaseId };
    if (recoveryExecution) await commitRecoveredJobResult(tx, principal, request.fence, result);
    else await commitJobResult(tx, principal, execution, result);
  }
  const changed = await tx.sql.run("UPDATE eb_assignments SET revision=revision+1,phase=? WHERE assignment_id=? AND engagement_id=? AND revision=? AND phase='executing'", phase, request.assignmentId, principal.engagementId, request.expectedRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "分派修订已过期");
  // 花名册状态机（SP-4 §4.2）：执行成员提交终态报告进入审核后置为 waiting_continuation；retired 只由 Authority 结案/移交/取消决定。
  await markExecutionRosterWaitingContinuation(tx, principal.engagementId, request.assignmentId);
  // 同事务写入可审计业务域事件（domain: "report"），确保零线索项目在封板前同样受模型审计水位屏障约束。
  await appendDomainEvent(tx, principal, {
    domain: "report",
    entityId: request.reportId,
    revision: reportRevision,
    idempotencyKey: `${request.requestId}:report-accept`,
    payload: {
      assignmentId: request.assignmentId,
      submissionKind: request.submissionKind,
      phase,
      reviewCaseId,
      reportArtifactRef: request.reportArtifactRef,
    },
  });
  // 域级 CAS 解耦：报告受理仅由 eb_assignments 修订做执行域乐观锁，不再无条件推高全局 eb_engagement_control.revision，避免与在途 Planner 产生伪冲突。
  if (recoveryExecution) {
    const output = { status: "REPORT_ACCEPTED", reportRevision, phase, reviewCaseId, stopEffectId };
    await tx.sql.run("INSERT INTO eb_recovered_report_receipts(engagement_id,request_id,payload_hash,principal,result) VALUES(?,?,?,?,?)", principal.engagementId, request.requestId, request.payloadHash, `${principal.role}:${principal.id}`, JSON.stringify(output));
    return output;
  }
  return rememberRequest(tx, principal, "eb.report.accept", request, { status: "REPORT_ACCEPTED", reportRevision, phase, reviewCaseId, stopEffectId });
}
export async function queryReport(tx: EbTransaction, principal: EbPrincipal, requestId: string): Promise<JsonObject> {
  const receipt = await tx.sql.get<{ operation: string; principal: string; result: string }>("SELECT * FROM eb_authority_requests WHERE engagement_id=? AND request_id=?", principal.engagementId, requestId);
  if (!receipt) {
    const recovered = await tx.sql.get<{ principal: string; result: string }>("SELECT principal,result FROM eb_recovered_report_receipts WHERE engagement_id=? AND request_id=?", principal.engagementId, requestId);
    if (recovered?.principal === `${principal.role}:${principal.id}`) return JSON.parse(recovered.result) as JsonObject;
  }
  if (!receipt || receipt.operation !== "eb.report.accept" || receipt.principal !== `${principal.role}:${principal.id}`) throw new DomainError("authorization_error", "报告回执不属于当前项目和身份");
  return JSON.parse(receipt.result) as JsonObject;
}

/** 已验原文的恢复报告保留原 expectedRevision，只以当前领域状态决定能否受理。 */
export async function acceptRecoveredReport(tx: EbTransaction, principal: EbPrincipal, content: EbReportContent, payloadHash: string, reportArtifactRef: string, sourceRecoveryIncarnation: string): Promise<JsonObject | undefined> {
  const { run, runBody, attemptBody } = await historicalExecution(tx.sql, principal.engagementId, content.fence);
  const assignment = await readAssignment(tx, principal, content.assignmentId);
  const job = await readCurrentJob(tx.sql, assignment.job_id);
  const newer = await tx.sql.get("SELECT report_id FROM eb_reports WHERE assignment_id=? AND engagement_id=?", content.assignmentId, principal.engagementId);
  if (newer || assignment.phase !== "executing" || assignment.revision !== content.expectedRevision || job.active_run_ref !== content.fence.runId || runBody.attempt_ref !== content.fence.attemptId || run.generation !== content.fence.generation || ["completed", "failed", "cancelled", "lost"].includes(run.status) || attemptBody.eb_recovery_incarnation !== sourceRecoveryIncarnation) return undefined;
  const expected = { taskManifest: JSON.parse(assignment.task_manifest), scopeRevision: assignment.scope_revision, deadlineAt: assignment.deadline_at };
  if (digest(expected) !== job.input_digest || digest(JSON.parse(job.input_body)) !== job.input_digest || job.work_item_id !== content.fence.workItemId) throw new DomainError("stale_version", "恢复报告与冻结分派输入不符");
  const manifest = JSON.parse(assignment.task_manifest) as EbTaskManifest;
  const allowed = new Set(manifest.acceptanceCriteria.map((_, i) => `criterion:${i + 1}`));
  const seen = new Set<string>(), refs = new Set(content.evidenceRefs.map((e) => e.ref));
  if (refs.size !== content.evidenceRefs.length) throw new DomainError("validation_error", "恢复证据声明不能重复");
  for (const item of content.checklistResults) {
    if (!allowed.has(item.itemId) || seen.has(item.itemId) || item.evidenceRefs.some((ref) => !refs.has(ref))) throw new DomainError("validation_error", "恢复检查项不属于冻结清单或证据声明");
    seen.add(item.itemId);
  }
  const { reportBytesBase64, ...fields } = content;
  const request: EbReportAcceptRequest = { ...fields, payloadHash, reportArtifactRef };
  const execution = { jobId: job.job_id, workItemId: job.work_item_id, kind: job.kind as EbJobExecution["kind"], fence: content.fence, input: JSON.parse(job.input_body) as JsonObject };
  return acceptReport(tx, principal, request, { execution, sources: [], pendingRefs: content.evidenceRefs.map((e) => e.ref), reportBytesBase64 }, undefined, execution);
}
