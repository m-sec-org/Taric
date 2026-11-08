import type { EbPrincipal, EbReviewFreezeRequest, EbReviewQueryRequest, JsonObject, EbTaskManifest } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { digest } from "./digest.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";

export async function freezeReview(tx: EbTransaction, principal: EbPrincipal, request: EbReviewFreezeRequest): Promise<JsonObject> {
  if (principal.role !== "host" || principal.engagementId !== request.engagementId) throw new DomainError("authorization_error", "审核冻结只接受当前项目主机");
  const prior = await priorRequest(tx, principal, "eb.review.freeze", request as unknown as JsonObject);
  if (prior) return prior;
  const row = await tx.sql.get<{ review_case_id:string; assignment_id:string; report_id:string; report_revision:number; assembly_id:string; phase:string; snapshot_revision:number; snapshot_body:string|null; snapshot_hash:string|null }>("SELECT * FROM eb_review_cases WHERE review_case_id=? AND engagement_id=?", request.reviewCaseId, principal.engagementId);
  if (!row) throw new DomainError("authorization_error", "审核案例不属于当前项目");
  if (row.snapshot_revision !== request.expectedSnapshotRevision) throw new DomainError("stale_version", "审核快照修订已过期");
  const report = await tx.sql.get<{body:string; submission_kind:string; session_id:string; report_id:string; report_revision:number; report_artifact_ref:string; payload_hash:string; assignment_id:string; run_id:string; attempt_id:string}>("SELECT body,submission_kind,session_id,report_id,report_revision,report_artifact_ref,payload_hash,assignment_id,run_id,attempt_id FROM eb_reports WHERE report_id=? AND report_revision=? AND engagement_id=?", row.report_id, row.report_revision, principal.engagementId);
  if (!report || report.submission_kind !== "final") throw new DomainError("conflict", "审核来源不是已受理最终报告");
  const assembly = await tx.sql.get<{body:string}>("SELECT body FROM eb_evidence_assemblies WHERE assembly_id=? AND engagement_id=?", row.assembly_id, principal.engagementId);
  if (!assembly) throw new DomainError("conflict", "审核证据汇编不存在");
  const body = JSON.parse(report.body) as JsonObject;
  if (report.assignment_id !== row.assignment_id) throw new DomainError("conflict", "审核案例与报告分派不一致");
  const fence = body.fence as JsonObject;
  const run = await tx.sql.get<{body:string; generation:number; work_item_id:string}>("SELECT body,generation,work_item_id FROM work_runs WHERE run_id=? AND engagement_id=?", report.run_id, principal.engagementId);
  const attempt = await tx.sql.get<{body:string; generation:number; work_item_id:string; owner_host:string}>("SELECT body,generation,work_item_id,owner_host FROM attempts WHERE attempt_id=? AND engagement_id=?", report.attempt_id, principal.engagementId);
  const assignmentRow = await tx.sql.get<{job_id:string}>("SELECT job_id FROM eb_assignments WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  const job = assignmentRow ? await tx.sql.get<{work_item_id:string; input_body:string}>("SELECT work_item_id,input_body FROM eb_jobs WHERE job_id=? AND engagement_id=?", assignmentRow.job_id, principal.engagementId) : undefined;
  const runBody = run ? JSON.parse(run.body) as JsonObject : undefined;
  const attemptBody = attempt ? JSON.parse(attempt.body) as JsonObject : undefined;
  const control = await tx.sql.get<{manager_epoch:number}>("SELECT manager_epoch FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (!fence || !Number.isSafeInteger(fence.managerEpoch) || Number(fence.managerEpoch) < 0 || !run || !attempt || !job || !control || fence.managerEpoch !== control.manager_epoch || fence.runId !== report.run_id || fence.attemptId !== report.attempt_id || fence.generation !== run.generation || fence.generation !== attempt.generation || fence.workItemId !== job.work_item_id || fence.owner !== attempt.owner_host || runBody?.attempt_ref !== report.attempt_id || attemptBody?.run_id !== report.run_id || body.historyWatermark && (body.historyWatermark as JsonObject).sessionId !== report.session_id) throw new DomainError("conflict", "报告执行 fence 与持久执行不一致");
  const assignment = await tx.sql.get<{task_manifest:string}>("SELECT task_manifest FROM eb_assignments WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  if (!assignment) throw new DomainError("conflict", "审核分派不存在");
  const manifest = JSON.parse(assignment.task_manifest) as EbTaskManifest;
  const criteria = (body.checklistResults as JsonObject[] | undefined) ?? [];
  const ids = new Set(criteria.map((item) => String(item.itemId)));
  if (manifest.acceptanceCriteria.some((_, index) => !ids.has(`criterion:${index + 1}`))) throw new DomainError("conflict", "报告未覆盖完整验收清单");
  const assemblyBody = JSON.parse(assembly.body) as JsonObject;
  const declarations = (assemblyBody.evidenceDeclarations as JsonObject[] | undefined) ?? [];
  if (declarations.some((item) => item.status === "pending")) throw new DomainError("conflict", "证据来源仍待归档");
  const reportEvidence = (body.evidenceRefs as JsonObject[] | undefined) ?? [];
  if (declarations.length !== reportEvidence.length || declarations.some((item) => !reportEvidence.some((decl) => decl.ref === item.ref && decl.hash === item.hash && item.status === "verified_bytes"))) throw new DomainError("conflict", "汇编证据声明与报告声明不一致");
  const artifact = await tx.sql.get<{body:string}>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, report.report_artifact_ref);
  if (!artifact) throw new DomainError("conflict", "报告正文目录不存在");
  const artifactBody = JSON.parse(artifact.body) as JsonObject;
  const exactRef = typeof artifactBody.artifact_id === "string" && Number.isSafeInteger(artifactBody.version) && report.report_artifact_ref === `${artifactBody.artifact_id}@v${artifactBody.version}`;
  if (!exactRef || artifactBody.storage_mode !== "taric_stored" || artifactBody.content_status !== "available" || artifactBody.integrity_status !== "verified" || artifactBody.content_hash === null || artifactBody.engagement_id !== principal.engagementId || artifactBody.work_run_id !== report.run_id || artifactBody.attempt_id !== report.attempt_id) throw new DomainError("conflict", "报告正文目录绑定不完整");
  for (const declaration of ((body.evidenceRefs as JsonObject[] | undefined) ?? [])) {
    const ref = String(declaration.ref); const evidence = await tx.sql.get<{body:string}>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, ref);
    if (!evidence) throw new DomainError("conflict", "证据目录不存在");
    const item = JSON.parse(evidence.body) as JsonObject;
    if (item.storage_mode !== "taric_stored" || item.content_status !== "available" || item.integrity_status !== "verified" || item.engagement_id !== principal.engagementId || ["credential","credentials","task_credential"].includes(String(item.category)) || item.content_ref !== `${item.artifact_id}@v${item.version}` || (declaration.hash !== null && declaration.hash !== item.content_hash) || (declaration.hash === null && item.content_hash === null)) throw new DomainError("conflict", "证据来源未完成精确验证");
  }
  const watermark = body.historyWatermark as JsonObject;
  if (!watermark || watermark.sessionId !== request.sourceWatermark.sessionId || watermark.throughSequence !== request.sourceWatermark.throughSequence) throw new DomainError("conflict", "历史水位与最终报告不符");
  for (let sequence=1, previous:string|null=null; sequence<=request.sourceWatermark.throughSequence; sequence++) {
    const segment = await tx.sql.get<{content_hash:string; previous_hash:string|null; body:string}>("SELECT content_hash,previous_hash,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sourceWatermark.sessionId, sequence);
    if (!segment || segment.previous_hash !== previous || digest(JSON.parse(segment.body)) !== segment.content_hash) throw new DomainError("conflict", "历史链不连续或摘要校验失败");
    previous = segment.content_hash;
  }
  const solverFence = { ...fence, managerEpoch: (fence.managerEpoch ?? null) };
  const snapshot: JsonObject = { version: "eb.review.snapshot/1", reviewCaseId: row.review_case_id, snapshotRevision: row.snapshot_revision + 1, assignmentId: row.assignment_id, reportId: row.report_id, reportRevision: row.report_revision, solverFence, fenceHash: digest(solverFence), solverSession: report.session_id, manifest, manifestHash: digest(manifest), reportArtifactRef: report.report_artifact_ref, reportPayloadHash: report.payload_hash, reportContentHash: artifactBody.content_hash, report: body, assembly: assemblyBody, historyWatermark: request.sourceWatermark };
  const snapshotHash = digest(snapshot);
  await tx.sql.run("INSERT INTO eb_review_snapshot_revisions(review_case_id,revision,body,snapshot_hash) VALUES(?,?,?,?)", row.review_case_id, snapshot.snapshotRevision as number, JSON.stringify(snapshot), snapshotHash);
  await tx.sql.run("UPDATE eb_review_cases SET snapshot_revision=?,snapshot_hash=?,snapshot_body=?,phase='awaiting_audit' WHERE review_case_id=? AND engagement_id=? AND snapshot_revision=?", snapshot.snapshotRevision, snapshotHash, JSON.stringify(snapshot), row.review_case_id, principal.engagementId, request.expectedSnapshotRevision);
  const result = { reviewCaseId: row.review_case_id, phase: "awaiting_audit", snapshotRevision: snapshot.snapshotRevision, snapshotHash };
  return rememberRequest(tx, principal, "eb.review.freeze", request as unknown as JsonObject, result);
}

export async function queryReview(tx: EbTransaction, principal: EbPrincipal, request: EbReviewQueryRequest): Promise<JsonObject> {
  if (principal.role !== "host" || principal.engagementId !== request.engagementId) throw new DomainError("authorization_error", "审核查询只接受当前项目主机");
  const row = await tx.sql.get<{phase:string; snapshot_body:string|null}>("SELECT phase,snapshot_body FROM eb_review_cases WHERE review_case_id=? AND engagement_id=?", request.reviewCaseId, principal.engagementId);
  if (!row) throw new DomainError("authorization_error", "审核案例不属于当前项目");
  return { reviewCaseId: request.reviewCaseId, phase: row.phase, currentSnapshot: row.snapshot_body ? JSON.parse(row.snapshot_body) : null };
}
