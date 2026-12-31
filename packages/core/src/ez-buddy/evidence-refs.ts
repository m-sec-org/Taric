import type { EbPrincipal, EbEvidenceRefRegisterRequest, EbEvidenceRefRegisterResult, JsonObject } from "@taric/schemas";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";

const OPERATION = "eb.evidence.ref.register";

/** 宿主把 EvidenceContentStore 中的脱敏摘要内容哈希登记为可分支的 redactedSummaryRef（kind 固定 context_summary）。 */
export async function registerEvidenceRef(tx: EbTransaction, principal: EbPrincipal, input: EbEvidenceRefRegisterRequest): Promise<EbEvidenceRefRegisterResult> {
  validateContract("ebEvidenceRefRegisterRequest", input);
  if (principal.role !== "host" || principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "脱敏摘要登记只允许同项目批准主机");
  const prior = await priorRequest(tx, principal, OPERATION, input as unknown as JsonObject);
  if (prior) {
    tx.auditSuppressed = true;
    return { ...(prior as unknown as EbEvidenceRefRegisterResult), duplicate: true };
  }
  const session = await tx.sql.get("SELECT 1 FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, input.sessionId);
  if (!session) throw new DomainError("validation_error", "会话尚未绑定内容根，不能登记脱敏摘要");
  const inserted = await tx.sql.run(
    "INSERT INTO eb_committed_evidence_refs(engagement_id,session_id,content_hash,artifact_ref,kind,created_at) VALUES(?,?,?,?,?,?) ON CONFLICT(engagement_id,session_id,content_hash) DO NOTHING",
    principal.engagementId, input.sessionId, input.contentHash, input.artifactRef, input.kind, await tx.sql.now(),
  );
  const result: EbEvidenceRefRegisterResult = { ...input, duplicate: inserted.changes === 0 };
  validateContract("ebEvidenceRefRegisterResult", result);
  if (result.duplicate) {
    const stored = await tx.sql.get<{ artifact_ref: string }>("SELECT artifact_ref FROM eb_committed_evidence_refs WHERE engagement_id=? AND session_id=? AND content_hash=?", principal.engagementId, input.sessionId, input.contentHash);
    if (stored && stored.artifact_ref !== input.artifactRef) throw new DomainError("idempotency_conflict", "同一脱敏摘要已登记为其他工件引用");
  }
  return rememberRequest(tx, principal, OPERATION, input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbEvidenceRefRegisterResult;
}

/** 该项目内已登记的脱敏摘要内容哈希集合（供分支校验与快照投影）。 */
export async function committedSummaryHashes(tx: EbTransaction, engagementId: string): Promise<Set<string>> {
  const rows = await tx.sql.all<{ content_hash: string }>("SELECT DISTINCT content_hash FROM eb_committed_evidence_refs WHERE engagement_id=? AND kind='context_summary'", engagementId);
  return new Set(rows.map(row => row.content_hash));
}
