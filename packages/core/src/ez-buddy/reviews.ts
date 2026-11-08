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
  const report = await tx.sql.get<{body:string; submission_kind:string; session_id:string; report_id:string; report_revision:number; report_artifact_ref:string; payload_hash:string; assignment_id:string}>("SELECT body,submission_kind,session_id,report_id,report_revision,report_artifact_ref,payload_hash,assignment_id FROM eb_reports WHERE report_id=? AND report_revision=? AND engagement_id=?", row.report_id, row.report_revision, principal.engagementId);
  if (!report || report.submission_kind !== "final") throw new DomainError("conflict", "审核来源不是已受理最终报告");
  const assembly = await tx.sql.get<{body:string}>("SELECT body FROM eb_evidence_assemblies WHERE assembly_id=? AND engagement_id=?", row.assembly_id, principal.engagementId);
  if (!assembly) throw new DomainError("conflict", "审核证据汇编不存在");
  const body = JSON.parse(report.body) as JsonObject;
  const assignment = await tx.sql.get<{task_manifest:string}>("SELECT task_manifest FROM eb_assignments WHERE assignment_id=? AND engagement_id=?", row.assignment_id, principal.engagementId);
  if (!assignment) throw new DomainError("conflict", "审核分派不存在");
  const manifest = JSON.parse(assignment.task_manifest) as EbTaskManifest;
  const criteria = (body.checklistResults as JsonObject[] | undefined) ?? [];
  const ids = new Set(criteria.map((item) => String(item.itemId)));
  if (manifest.acceptanceCriteria.some((_, index) => !ids.has(`criterion:${index + 1}`))) throw new DomainError("conflict", "报告未覆盖完整验收清单");
  const assemblyBody = JSON.parse(assembly.body) as JsonObject;
  const declarations = (assemblyBody.evidenceDeclarations as JsonObject[] | undefined) ?? [];
  if (declarations.some((item) => item.status === "pending")) throw new DomainError("conflict", "证据来源仍待归档");
  const artifact = await tx.sql.get<{body:string}>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, report.report_artifact_ref);
  if (!artifact) throw new DomainError("conflict", "报告正文目录不存在");
  const artifactBody = JSON.parse(artifact.body) as JsonObject;
  if (artifactBody.storage_mode !== "taric_stored" || artifactBody.content_status !== "available" || artifactBody.integrity_status !== "verified" || artifactBody.content_hash === null) throw new DomainError("conflict", "报告正文未完成真实完整性验证");
  const watermark = body.historyWatermark as JsonObject;
  if (!watermark || watermark.sessionId !== request.sourceWatermark.sessionId || watermark.throughSequence !== request.sourceWatermark.throughSequence) throw new DomainError("conflict", "历史水位与最终报告不符");
  for (let sequence=1, previous:string|null=null; sequence<=request.sourceWatermark.throughSequence; sequence++) {
    const segment = await tx.sql.get<{content_hash:string; previous_hash:string|null; body:string}>("SELECT content_hash,previous_hash,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sourceWatermark.sessionId, sequence);
    if (!segment || segment.previous_hash !== previous || digest(JSON.parse(segment.body)) !== segment.content_hash) throw new DomainError("conflict", "历史链不连续或摘要校验失败");
    previous = segment.content_hash;
  }
  const snapshot: JsonObject = { version: "eb.review.snapshot/1", reviewCaseId: row.review_case_id, snapshotRevision: row.snapshot_revision + 1, assignmentId: row.assignment_id, reportId: row.report_id, reportRevision: row.report_revision, manifest, manifestHash: digest(manifest), reportArtifactRef: report.report_artifact_ref, reportPayloadHash: report.payload_hash, reportContentHash: artifactBody.content_hash, report: body, assembly: assemblyBody, historyWatermark: request.sourceWatermark };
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
