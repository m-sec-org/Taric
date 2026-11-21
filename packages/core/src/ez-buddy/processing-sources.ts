import type { EbSourceRef } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { JobRow, ProcessingBinding } from "./processing-authorization.js";
import { requireProcessingSource } from "./processing-authorization.js";
import { validateArtifactSource, validatePrivateAssignment } from "./source-acl.js";

/** 在执行已通过校验后，核对本次实际消费的固定来源与持久批准集合。 */
export async function validateProcessingSources(tx: EbTransaction, job: JobRow, sources: readonly EbSourceRef[]): Promise<ProcessingBinding> {
  const binding = await tx.sql.get<ProcessingBinding>("SELECT * FROM eb_processing_bindings WHERE job_id=? AND work_item_id=?", job.job_id, job.work_item_id);
  const row = binding ? await tx.sql.get<{ body: string; source_hashes: string }>("SELECT body,source_hashes FROM eb_processing_authorizations WHERE authorization_ref=? AND engagement_id=?", binding.authorization_ref, job.engagement_id) : undefined;
  if (!binding || !row) throw new DomainError("authorization_error", "领域任务缺少处理来源授权");
  const authorization = JSON.parse(row.body) as { sourceRefs: string[] };
  const hashes = JSON.parse(row.source_hashes) as Record<string, string>;
  for (const source of sources) {
    if (!authorization.sourceRefs.includes(source.ref) || hashes[source.ref] !== source.hash) throw new DomainError("authorization_error", "来源不在任务的固定批准集合中");
    await requireProcessingSource(tx.sql, job.engagement_id, source.ref);
    const catalog = await validateArtifactSource(tx, job.engagement_id, source);
    if (source.visibility === "assignment_private") await validatePrivateAssignment(tx, job.engagement_id, source.assignmentId!, catalog);
  }
  return binding;
}
