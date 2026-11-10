import type { EbPrincipal, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { digest } from "./digest.js";

export async function queryAuthority(tx: EbTransaction, principal: EbPrincipal): Promise<JsonObject> {
  const control = await tx.sql.get<Record<string, unknown>>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (!control) throw new DomainError("validation_error", "Authority 控制记录不存在");
  return { source: "authority", engagementId: principal.engagementId, revision: Number(control.revision), controlRevision: Number(control.revision), managerEpoch: Number(control.manager_epoch), launchGate: String(control.launch_gate), executionGeneration: Number(control.execution_generation), supervisorIncarnation: String(control.supervisor_incarnation), recoveryIncarnation: String(control.recovery_incarnation), ownerHost: String(control.owner_host) };
}
export async function queryRecovery(tx: EbTransaction, principal: EbPrincipal, input: { engagementId: string; limit?: number; cursor?: string }): Promise<JsonObject> {
  if (principal.role !== "host" || input.engagementId !== principal.engagementId) throw new DomainError("authorization_error", "恢复查询只允许当前 host");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new DomainError("validation_error", "恢复查询 limit 超出范围");
  let after = "";
  if (input.cursor) {
    try {
      const cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as { engagementId: string; principalId: string; after: string; signature: string };
      if (cursor.engagementId !== principal.engagementId || cursor.principalId !== principal.id || cursor.signature !== digest({ engagementId: principal.engagementId, principalId: principal.id, after: cursor.after })) throw new Error();
      after = cursor.after;
    } catch { throw new DomainError("invalid_cursor", "恢复查询 cursor 身份或完整性无效"); }
  }
  const rows = await tx.sql.all<{ job_id: string; work_item_id: string; status: string; active_run_ref: string | null }>("SELECT job_id,work_item_id,status,active_run_ref FROM eb_jobs WHERE engagement_id=? AND job_id>? ORDER BY job_id LIMIT ?", principal.engagementId, after, limit + 1);
  const items = rows.slice(0, limit).map((row) => ({ jobId: row.job_id, workItemId: row.work_item_id, status: row.status, activeRunRef: row.active_run_ref }));
  const hasMore = rows.length > limit;
  const last = hasMore ? items[items.length - 1]!.jobId : null;
  const cursor = last ? Buffer.from(JSON.stringify({ engagementId: principal.engagementId, principalId: principal.id, after: last, signature: digest({ engagementId: principal.engagementId, principalId: principal.id, after: last }) })).toString("base64url") : null;
  return { source: "authority", engagementId: principal.engagementId, items, hasMore, cursor, completeness: hasMore ? "partial" : "complete" };
}
export async function queryAudit(tx: EbTransaction, principal: EbPrincipal, input: { engagementId: string; limit?: number; afterSeq?: number }): Promise<JsonObject> {
  if (!(["host", "operator"] as string[]).includes(principal.role) || input.engagementId !== principal.engagementId) throw new DomainError("authorization_error", "审计查询身份或项目不符");
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new DomainError("validation_error", "审计查询 limit 超出范围");
  const after = input.afterSeq ?? 0;
  if (!Number.isSafeInteger(after) || after < 0) throw new DomainError("validation_error", "审计水位无效");
  const rows = await tx.sql.all<{ commit_seq: number; event_id: string; event_type: string; subject_id: string | null; created_at: string }>("SELECT commit_seq,event_id,event_type,subject_id,created_at FROM events WHERE commit_seq>? ORDER BY commit_seq LIMIT ?", after, limit + 1);
  const items = rows.slice(0, limit).map((row) => ({ seq: Number(row.commit_seq), eventId: row.event_id, eventType: row.event_type, subjectId: row.subject_id, createdAt: row.created_at }));
  return { source: "authority", engagementId: principal.engagementId, items, hasMore: rows.length > limit, nextSeq: items.length ? items[items.length - 1]!.seq : after };
}
export async function commitRecovery(tx: EbTransaction, principal: EbPrincipal, input: { engagementId: string; requestId: string; expectedRevision: number; recoveryIncarnation: string; disposition: "quarantine" | "manual_review" }): Promise<JsonObject> {
  if (principal.role !== "host" || input.engagementId !== principal.engagementId) throw new DomainError("authorization_error", "恢复提交身份或项目不符");
  const prior = await priorRequest(tx, principal, "eb.manager.recovery.commit", input as unknown as JsonObject);
  if (prior) return prior;
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  if (control.revision !== input.expectedRevision || control.recovery_incarnation !== input.recoveryIncarnation) throw new DomainError("stale_version", "恢复控制修订或 incarnation 已过期");
  const result = { accepted: true, disposition: input.disposition, revision: control.revision };
  return rememberRequest(tx, principal, "eb.manager.recovery.commit", input as unknown as JsonObject, result);
}
