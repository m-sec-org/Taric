import { currentPhysicalStop } from "./reviewers.js";
import { storedReviewSnapshot } from "./reviews.js";
import type { EbPrincipal, JsonObject } from "@taric/schemas";
import type { EbTransaction } from "./transaction.js";
import { ContractValidationError as DomainError } from "../validation.js";

export type AssignmentRow = { assignment_id: string; engagement_id: string; job_id: string; task_manifest: string; scope_revision: string; deadline_at: string; revision: number; phase: string };
export async function readAssignment(tx: EbTransaction, principal: EbPrincipal, assignmentId: string): Promise<AssignmentRow> {
  const assignment = await tx.sql.get<AssignmentRow>("SELECT * FROM eb_assignments WHERE assignment_id=? AND engagement_id=?", assignmentId, principal.engagementId);
  if (!assignment) throw new DomainError("authorization_error", "分派不属于当前项目");
  return assignment;
}
export async function queryAssignment(tx: EbTransaction, principal: EbPrincipal, assignmentId: string): Promise<JsonObject> {
  const assignment = await readAssignment(tx, principal, assignmentId);
  const job = await tx.sql.get<{ active_run_ref: string | null }>("SELECT active_run_ref FROM eb_jobs WHERE job_id=? AND engagement_id=?", assignment.job_id, principal.engagementId);
  const count = async (table: string, condition = "") => (await tx.sql.get<{ total: number }>(`SELECT COUNT(*) AS total FROM ${table} WHERE assignment_id=? AND engagement_id=?${condition}`, assignmentId, principal.engagementId))!.total;
  const cases = await tx.sql.all<{ review_case_id: string; report_id: string; report_revision: number; phase: string; assembly_id: string }>("SELECT * FROM eb_review_cases WHERE assignment_id=? AND engagement_id=? ORDER BY report_revision", assignmentId, principal.engagementId);
  let physical: JsonObject = {};
  if (principal.role === "host") {
    const latest = await tx.sql.get<Parameters<typeof storedReviewSnapshot>[0]>("SELECT * FROM eb_review_cases WHERE engagement_id=? AND assignment_id=? ORDER BY report_revision DESC LIMIT 1", principal.engagementId, assignmentId);
    const snapshot = latest ? storedReviewSnapshot(latest) : null;
    const observation = snapshot ? await currentPhysicalStop(tx, principal, assignmentId, snapshot.solverFence) : null;
    physical = { physicalStopFence: observation && snapshot ? snapshot.solverFence as unknown as JsonObject : null, physicalStopObservation: observation as unknown as JsonObject | null };
  }
  return { ...physical, assignmentId, jobId: assignment.job_id, phase: assignment.phase, revision: assignment.revision, activeRunRef: job?.active_run_ref ?? null, reportCount: await count("eb_reports"), reviewCaseCount: cases.length, stopEffectCount: await count("eb_runtime_effects", " AND kind='stop'"), reviewCases: cases.map((item) => ({ reviewCaseId: item.review_case_id, reportId: item.report_id, reportRevision: item.report_revision, phase: item.phase, evidenceAssemblyId: item.assembly_id })) };
}
