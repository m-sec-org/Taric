import type { EbSourceRef } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";

export type ArtifactSourceCatalog = { session_id: string; version: number; work_run_id: string | null; body: string };

/** 只信任 Authority 目录中的固定 Artifact；请求声明本身不能提升 ACL。 */
export async function validateArtifactSource(
  tx: EbTransaction,
  engagementId: string,
  source: EbSourceRef,
): Promise<ArtifactSourceCatalog> {
  if (source.visibility === "shared" && source.assignmentId !== null || source.visibility === "assignment_private" && !source.assignmentId) {
    throw new DomainError("authorization_error", "来源可见性与分工归属不一致");
  }
  const catalog = await tx.sql.get<ArtifactSourceCatalog>(
    "SELECT session_id,version,work_run_id,body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?",
    engagementId,
    source.ref,
  );
  const body = catalog ? JSON.parse(catalog.body) as { content_hash?: unknown; content_status?: unknown; integrity_status?: unknown } : undefined;
  if (!catalog || body?.content_hash !== source.hash || catalog.version !== source.watermark || body?.content_status !== "available" || body?.integrity_status !== "verified") {
    throw new DomainError("authorization_error", "来源必须是同项目已验证的固定 Artifact");
  }
  if (catalog.work_run_id !== null && source.visibility === "shared") throw new DomainError("authorization_error", "私有来源不能声明为共享");
  return catalog;
}

export async function validatePrivateAssignment(tx: EbTransaction, engagementId: string, assignmentId: string, catalog: ArtifactSourceCatalog): Promise<void> {
  const assignment = await tx.sql.get<{ assignment_id: string; job_id: string }>(
    "SELECT assignment_id,job_id FROM eb_assignments WHERE engagement_id=? AND assignment_id=?",
    engagementId,
    assignmentId,
  );
  const run = catalog.work_run_id ? await tx.sql.get<{ work_item_id: string }>(
    "SELECT work_item_id FROM work_runs WHERE engagement_id=? AND run_id=?",
    engagementId,
    catalog.work_run_id,
  ) : undefined;
  const job = run ? await tx.sql.get<{ job_id: string }>("SELECT job_id FROM eb_jobs WHERE work_item_id=?", run.work_item_id) : undefined;
  if (!assignment || !job || assignment.job_id !== job.job_id) throw new DomainError("authorization_error", "私有来源不属于声明的分工");
}
