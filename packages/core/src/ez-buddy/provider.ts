import type { EbPrincipal, EbProviderBeginRequest, EbProviderQueryRequest, EbProviderSettleRequest, EbProviderUnknownRequest, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { digest } from "./digest.js";
import { requireControl } from "./processing-authorization.js";

type Budget = { tokens: number; bytes: number; costMicros: number };
type ProviderRow = { engagement_id: string; provider_attempt_id: string; request_id: string; job_id: string; run_id: string; attempt_id: string; generation: number; manager_epoch: number; host_id: string; request_digest: string; plan_revision: string; approval_ref: string; model_digest: string; rate_version: string; currency: string; deadline_at: string; reserved_tokens: number; reserved_bytes: number; reserved_cost_micros: number; actual_tokens: number | null; actual_bytes: number | null; actual_cost_micros: number | null; evidence_ref: string | null; outcome: string | null; status: "begun" | "unknown" | "completed" | "error"; revision: number; begin_seq: number; body: string };

function budget(value: Budget, label: string): void {
  for (const key of ["tokens", "bytes", "costMicros"] as const) if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw new DomainError("validation_error", `${label}.${key} 必须是非负安全整数`);
}
function output(row: ProviderRow): JsonObject {
  return { providerAttemptId: row.provider_attempt_id, requestId: row.request_id, status: row.status, revision: row.revision, reserved: { tokens: row.reserved_tokens, bytes: row.reserved_bytes, costMicros: row.reserved_cost_micros }, actual: row.actual_tokens === null ? null : { tokens: row.actual_tokens, bytes: row.actual_bytes, costMicros: row.actual_cost_micros }, outcome: row.outcome, beginSeq: row.begin_seq };
}
async function account(tx: EbTransaction, engagementId: string, plan: Record<string, any>): Promise<void> {
  const budgets = plan.budgets as Record<string, unknown>;
  if (!budgets || !Number.isSafeInteger(budgets.tokenLimit) || !Number.isSafeInteger(budgets.bytesLimit) || !Number.isSafeInteger(budgets.costLimitMicros) || typeof budgets.currency !== "string") throw new DomainError("validation_error", "计划预算缺少完整 Provider 额度");
  await tx.sql.run("INSERT INTO eb_provider_budget_accounts(engagement_id,currency,token_limit,byte_limit,cost_limit_micros) VALUES(?,?,?,?,?) ON CONFLICT(engagement_id) DO NOTHING", engagementId, budgets.currency, budgets.tokenLimit, budgets.bytesLimit, budgets.costLimitMicros);
  const current = await tx.sql.get<{ currency: string; token_limit: number; byte_limit: number; cost_limit_micros: number }>("SELECT currency,token_limit,byte_limit,cost_limit_micros FROM eb_provider_budget_accounts WHERE engagement_id=?", engagementId);
  if (!current || current.currency !== budgets.currency || current.token_limit !== budgets.tokenLimit || current.byte_limit !== budgets.bytesLimit || current.cost_limit_micros !== budgets.costLimitMicros) throw new DomainError("conflict", "计划修订不能替换已存在的 Provider 预算根");
}
export async function beginProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderBeginRequest, plan: Record<string, any>): Promise<JsonObject> {
  const existing = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  if (existing) {
    if (existing.request_digest !== input.requestDigest || existing.job_id !== input.jobId || existing.run_id !== input.runId || existing.approval_ref !== input.approvalRef || existing.model_digest !== input.modelDigest || existing.rate_version !== input.rateVersion || existing.currency !== input.currency || existing.reserved_tokens !== input.reserve.tokens || existing.reserved_bytes !== input.reserve.bytes || existing.reserved_cost_micros !== input.reserve.costMicros) throw new DomainError("idempotency_conflict", "Provider attempt 已绑定其他请求");
    return { created: false, ...output(existing) };
  }
  budget(input.reserve, "reserve");
  const control = await requireControl(tx.sql, principal.engagementId, principal.id, true);
  if (control.manager_epoch !== input.managerEpoch) throw new DomainError("stale_version", "Provider begin 的 manager epoch 已过期");
  if (Date.parse(input.deadlineAt) <= Date.parse(await tx.sql.now())) throw new DomainError("validation_error", "Provider 请求期限已过期");
  const job = await tx.sql.get<{ input_digest: string; input_body: string; active_run_ref: string | null; status: string }>("SELECT input_digest,input_body,active_run_ref,status FROM eb_jobs WHERE job_id=? AND engagement_id=?", input.jobId, principal.engagementId);
  if (!job || job.status === "completed" || job.active_run_ref !== input.runId) throw new DomainError("authorization_error", "Provider 请求没有当前 Job 绑定");
  const fence = { workItemId: String((await tx.sql.get<{ work_item_id: string }>("SELECT work_item_id FROM eb_jobs WHERE job_id=?", input.jobId))?.work_item_id), runId: input.runId, attemptId: input.attemptId, generation: input.generation, owner: principal.id, managerEpoch: input.managerEpoch };
  await tx.assertFence(principal, fence);
  if (String(plan.planRevision) !== String((await tx.sql.get<{ current_plan_revision: string }>("SELECT json_extract(body,'$.eb_workbench.currentPlanRevision') AS current_plan_revision FROM records WHERE id=? AND kind='engagement'", principal.engagementId))?.current_plan_revision)) throw new DomainError("stale_version", "Provider 请求计划不是当前计划");
  const approval = plan.providerApproval as Record<string, unknown>;
  if (!approval || approval.approvalRef !== input.approvalRef || approval.modelDigest !== input.modelDigest || approval.rateVersion !== input.rateVersion || approval.currency !== input.currency) throw new DomainError("authorization_error", "Provider 模型批准快照不匹配");
  await account(tx, principal.engagementId, plan);
  const root = await tx.sql.get<{ reserved_tokens: number; reserved_bytes: number; reserved_cost_micros: number; consumed_tokens: number; consumed_bytes: number; consumed_cost_micros: number; revision: number; overdrawn: number }>("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=?", principal.engagementId);
  if (!root || root.overdrawn || root.reserved_tokens + root.consumed_tokens + input.reserve.tokens > Number((plan.budgets as Record<string, unknown>).tokenLimit) || root.reserved_bytes + root.consumed_bytes + input.reserve.bytes > Number((plan.budgets as Record<string, unknown>).bytesLimit) || root.reserved_cost_micros + root.consumed_cost_micros + input.reserve.costMicros > Number((plan.budgets as Record<string, unknown>).costLimitMicros)) throw new DomainError("conflict", "Provider 预算余额不足或已封锁");
  const nextSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(begin_seq),0) AS seq FROM eb_provider_requests WHERE engagement_id=?", principal.engagementId))?.seq ?? 0) + 1;
  const reserved = await tx.sql.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=reserved_tokens+?,reserved_bytes=reserved_bytes+?,reserved_cost_micros=reserved_cost_micros+?,revision=revision+1 WHERE engagement_id=? AND revision=?", input.reserve.tokens, input.reserve.bytes, input.reserve.costMicros, principal.engagementId, root.revision);
  if (reserved.changes !== 1) throw new DomainError("stale_version", "Provider 预算根并发修订冲突");
  const body = JSON.stringify(input);
  await tx.sql.run("INSERT INTO eb_provider_requests(engagement_id,provider_attempt_id,request_id,job_id,run_id,attempt_id,generation,manager_epoch,host_id,request_digest,plan_revision,approval_ref,model_digest,rate_version,currency,deadline_at,reserved_tokens,reserved_bytes,reserved_cost_micros,status,revision,begin_seq,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'begun',0,?,?)", principal.engagementId, input.providerAttemptId, input.requestId, input.jobId, input.runId, input.attemptId, input.generation, input.managerEpoch, principal.id, input.requestDigest, String(plan.planRevision), input.approvalRef, input.modelDigest, input.rateVersion, input.currency, input.deadlineAt, input.reserve.tokens, input.reserve.bytes, input.reserve.costMicros, nextSeq, body);
  const row = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  return { created: true, ...output(row!) };
}
export async function settleProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderSettleRequest): Promise<JsonObject> {
  budget(input.usage, "usage");
  const row = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  if (!row) throw new DomainError("validation_error", "Provider 请求不存在");
  if (row.status === "completed" || row.status === "error") {
    if (row.actual_tokens !== input.usage.tokens || row.actual_bytes !== input.usage.bytes || row.actual_cost_micros !== input.usage.costMicros || row.outcome !== input.outcome) throw new DomainError("idempotency_conflict", "Provider 结算内容冲突");
    return { created: false, ...output(row) };
  }
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "Provider 请求 revision 已过期");
  if (!Number.isFinite(Date.parse(row.deadline_at))) throw new DomainError("validation_error", "Provider 请求期限无效");
  const root = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_provider_budget_accounts WHERE engagement_id=?", principal.engagementId);
  if (!root) throw new DomainError("conflict", "Provider 预算根不存在");
  const over = input.usage.tokens > row.reserved_tokens || input.usage.bytes > row.reserved_bytes || input.usage.costMicros > row.reserved_cost_micros;
  const released = await tx.sql.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=reserved_tokens-?,reserved_bytes=reserved_bytes-?,reserved_cost_micros=reserved_cost_micros-?,consumed_tokens=consumed_tokens+?,consumed_bytes=consumed_bytes+?,consumed_cost_micros=consumed_cost_micros+?,overdrawn=CASE WHEN ? THEN 1 ELSE overdrawn END,revision=revision+1 WHERE engagement_id=? AND revision=?", row.reserved_tokens, row.reserved_bytes, row.reserved_cost_micros, input.usage.tokens, input.usage.bytes, input.usage.costMicros, over ? 1 : 0, principal.engagementId, root.revision);
  if (released.changes !== 1) throw new DomainError("stale_version", "Provider 预算根结算并发冲突");
  const changed = await tx.sql.run("UPDATE eb_provider_requests SET actual_tokens=?,actual_bytes=?,actual_cost_micros=?,outcome=?,status=?,evidence_ref=?,revision=revision+1 WHERE engagement_id=? AND provider_attempt_id=? AND revision=?", input.usage.tokens, input.usage.bytes, input.usage.costMicros, input.outcome, input.outcome, input.evidenceRef ?? null, principal.engagementId, input.providerAttemptId, input.expectedRevision);
  if (changed.changes !== 1) throw new DomainError("stale_version", "Provider 请求结算并发冲突");
  const updated = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  return { created: true, overdrawn: over, ...output(updated!) };
}
export async function unknownProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderUnknownRequest): Promise<JsonObject> {
  if (!input.reason.trim()) throw new DomainError("validation_error", "unknown 原因不能为空");
  const row = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  if (!row) throw new DomainError("validation_error", "Provider 请求不存在");
  if (row.status === "unknown") return { created: false, ...output(row) };
  if (row.status !== "begun") throw new DomainError("conflict", "已结算请求不能标记 unknown");
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "Provider 请求 revision 已过期");
  await tx.sql.run("UPDATE eb_provider_requests SET status='unknown',outcome=?,revision=revision+1,body=? WHERE engagement_id=? AND provider_attempt_id=? AND revision=?", input.reason.slice(0, 256), JSON.stringify({ reason: input.reason.slice(0, 256) }), principal.engagementId, input.providerAttemptId, input.expectedRevision);
  const updated = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  return { created: true, ...output(updated!) };
}
export async function queryProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderQueryRequest): Promise<JsonObject> {
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new DomainError("validation_error", "Provider 查询 limit 超出范围");
  if (input.providerAttemptId) {
    const row = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
    return row ? { found: true, ...output(row) } : { found: false, providerAttemptId: input.providerAttemptId };
  }
  const rows = await tx.sql.all<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? ORDER BY begin_seq,provider_attempt_id LIMIT ?", principal.engagementId, limit);
  return { found: true, items: rows.map(output), hasMore: rows.length === limit };
}
