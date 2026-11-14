import type { EbCredentialMetadata, JsonObject } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";

/** 凭据只向固定宿主返回目录投影，不进入普通处理来源。 */
export async function credentialMetadata(sql: AuthoritySqlDriver, engagementId: string, hostId: string, contentRef: string): Promise<EbCredentialMetadata> {
  const row = await sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", engagementId, contentRef);
  const credential = row ? JSON.parse(row.body) as JsonObject : undefined;
  const session = credential ? await sql.get<{ owner_host: string | null; mode: string; work_run_id: string | null; attempt_id: string | null; generation: number | null }>("SELECT owner_host,mode,work_run_id,attempt_id,generation FROM artifact_sessions WHERE engagement_id=? AND session_id=?", engagementId, credential.session_id) : undefined;
  if (!credential || credential.engagement_id !== engagementId || credential.content_ref !== contentRef || !["task_credential", "credential", "credentials"].includes(String(credential.category)) || credential.content_status !== "available" || credential.integrity_status !== "verified" || !session || session.owner_host !== null && session.owner_host !== hostId) throw new DomainError("authorization_error", "命名凭据的项目、正文完整性或宿主 ACL 已失效");
  return { engagementId, contentRef, sessionId: String(credential.session_id), contentHash: String(credential.content_hash), byteLength: Number(credential.byte_length), payloadKind: String(credential.payload_kind), mediaType: String(credential.media_type), storageMode: String(credential.storage_mode), category: String(credential.category), ownerHost: session.owner_host, sessionMode: session.mode, workRunId: session.work_run_id, attemptId: session.attempt_id, generation: session.generation };
}
