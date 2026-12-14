import type { EbDomainEventPageRequest, EbDomainEventPageResult, EbPrincipal, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { assertTenantBinding } from "./tenant.js";

export type EbDomainEventInput = { domain: string; entityId: string; revision: number; idempotencyKey: string; payload: JsonObject };

/** 必须在领域写回的同一写事务（EbTransaction）内调用；序号按 engagement 单调，幂等键重复返回原序号。 */
export async function appendDomainEvent(tx: Pick<EbTransaction, "sql" | "auditMetadata">, principal: EbPrincipal, input: EbDomainEventInput): Promise<{ sequence: number }> {
  if (!input.domain.trim() || !input.entityId.trim() || !input.idempotencyKey.trim()) throw new DomainError("validation_error", "领域事件缺少 domain/entityId/幂等键");
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new DomainError("validation_error", "领域事件 revision 必须为正安全整数");
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  const prior = await tx.sql.get<{ sequence: number; domain: string; entity_id: string; revision: number }>("SELECT sequence,domain,entity_id,revision FROM eb_domain_events WHERE engagement_id=? AND idempotency_key=?", principal.engagementId, input.idempotencyKey);
  if (prior) {
    // 幂等重放须内容一致：同幂等键绑定不同 domain/entityId/revision 视为冲突（评审 M3）。
    if (prior.domain !== input.domain || prior.entity_id !== input.entityId || Number(prior.revision) !== input.revision) {
      throw new DomainError("idempotency_conflict", "领域事件幂等键已绑定其他内容");
    }
    return { sequence: Number(prior.sequence) };
  }
  const next = Number((await tx.sql.get<{ next: number }>("SELECT COALESCE(MAX(sequence),0)+1 AS next FROM eb_domain_events WHERE engagement_id=?", principal.engagementId))!.next);
  await tx.sql.run("INSERT INTO eb_domain_events(engagement_id,tenant_id,sequence,domain,entity_id,revision,idempotency_key,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    principal.engagementId, tenantId, next, input.domain, input.entityId, input.revision, input.idempotencyKey, JSON.stringify(input.payload), await tx.sql.now());
  return { sequence: next };
}

export async function readDomainEvents(tx: Pick<EbTransaction, "sql">, principal: EbPrincipal, afterSequence: number, limit: number): Promise<EbDomainEventPageResult> {
  const tenantId = await assertTenantBinding(tx.sql, principal.engagementId, principal.tenantId);
  if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) throw new DomainError("validation_error", "afterSequence 必须为非负安全整数");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new DomainError("validation_error", "limit 必须在 1..100");
  const rows = await tx.sql.all<{ sequence: number; tenant_id: string; domain: string; entity_id: string; revision: number; idempotency_key: string; payload: string }>(
    "SELECT sequence,tenant_id,domain,entity_id,revision,idempotency_key,payload FROM eb_domain_events WHERE engagement_id=? AND tenant_id=? AND sequence>? ORDER BY sequence LIMIT ?",
    principal.engagementId, tenantId, afterSequence, limit);
  const events = rows.map(row => ({ tenantId: row.tenant_id, domain: row.domain, entityId: row.entity_id, revision: Number(row.revision), sequence: Number(row.sequence), idempotencyKey: row.idempotency_key, payload: JSON.parse(row.payload) as JsonObject }));
  return { events, nextAfterSequence: events.length ? events[events.length - 1]!.sequence : afterSequence };
}

export async function readDomainEventPage(tx: EbTransaction, principal: EbPrincipal, input: EbDomainEventPageRequest): Promise<EbDomainEventPageResult> {
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "领域事件分页只允许同项目身份");
  return readDomainEvents(tx, principal, input.afterSequence, input.limit ?? 20);
}
