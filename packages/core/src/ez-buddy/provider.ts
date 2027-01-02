import { createHash, createHmac } from "node:crypto";
import type { EbPrincipal, EbJobExecution, EbProviderBeginRequest, EbProviderQueryRequest, EbProviderSettleRequest, EbProviderUnknownRequest, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { EzBuddyConfiguration } from "./types.js";
import { canonicalJson, digest } from "./digest.js";
import { requireNewExecution, requireControl, priorRequest, rememberRequest } from "./processing-authorization.js";
import { providerAccounts } from "./provider-budget.js";
import type { ProviderBinding } from "./provider-budget.js";
import { historicalExecution } from "./effects.js";
import { catalogSource } from "./reports.js";
import type { CatalogSource } from "./reports.js";
import { validateExecution } from "./jobs.js";
import { assertCurrentProductPlan } from "./engagement.js";

type ProviderRow = { engagement_id: string; provider_attempt_id: string; request_id: string; job_id: string; run_id: string; attempt_id: string; generation: number; manager_epoch: number; host_id: string; request_digest: string; token_meter_digest: string | null; plan_revision: string; approval_ref: string; model_digest: string; rate_version: string; currency: string; deadline_at: string; reserved_tokens: number; reserved_bytes: number; reserved_cost_micros: number; actual_tokens: number | null; actual_bytes: number | null; actual_cost_micros: number | null; evidence_ref: string | null; outcome: string | null; status: "begun" | "unknown" | "completed" | "error"; revision: number; begin_seq: number; body: string };
type Snapshot = { authorizationRef: string; request: EbProviderBeginRequest; rates: Record<string, number>; fence: import("@taric/schemas").EbFence; usage?: EbProviderSettleRequest["usage"]; terminalDigest?: string };
function output(row: ProviderRow): JsonObject {
  const snapshot = JSON.parse(row.body) as Snapshot;
  return { engagementId: row.engagement_id, fence: snapshot.fence, processingAuthorizationRef: snapshot.authorizationRef, planRevision: row.plan_revision, approvalRef: row.approval_ref, requestDigest: row.request_digest, ...(row.token_meter_digest ? { tokenMeterDigest: row.token_meter_digest } : {}), modelDigest: row.model_digest, rateVersion: row.rate_version, currency: row.currency, providerAttemptId: row.provider_attempt_id, requestId: row.request_id, jobId: row.job_id, status: row.status, revision: row.revision, reserved: { tokens: row.reserved_tokens, bytes: row.reserved_bytes, costMicros: row.reserved_cost_micros }, actual: row.actual_tokens === null ? null : { tokens: row.actual_tokens, bytes: row.actual_bytes, costMicros: row.actual_cost_micros }, usage: (JSON.parse(row.body) as Snapshot).usage as unknown as JsonObject ?? null, outcome: row.outcome, terminalDigest: snapshot.terminalDigest ?? null, beginSeq: row.begin_seq, deadlineAt: row.deadline_at };
}
async function read(tx: EbTransaction, principal: EbPrincipal, id: string): Promise<ProviderRow> {
  const row = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, id);
  if (!row) throw new DomainError("validation_error", "Provider 请求不存在");
  const snapshot = JSON.parse(row.body) as Snapshot;
  await historicalExecution(tx.sql, principal.engagementId, snapshot.fence);
  const control = await tx.sql.get<{ owner_host: string }>("SELECT owner_host FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (principal.role !== "host" || principal.id !== row.host_id && principal.id !== control?.owner_host) throw new DomainError("authorization_error", "只有原请求主机或当前恢复主机可以记账");
  return row;
}
export async function beginProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderBeginRequest): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.provider.begin", input as unknown as JsonObject);
  const existing = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
  if (existing) {
    const { requestId: _oldId, ...old } = (JSON.parse(existing.body) as Snapshot).request;
    const { requestId: _newId, ...current } = input;
    if (existing.host_id !== principal.id || digest(old) !== digest(current)) throw new DomainError("idempotency_conflict", "Provider attempt 已绑定其他请求或身份");
    return { created: false, ...output(existing) };
  }
  if (prior) throw new DomainError("conflict", "请求回执缺少持久 Provider 意图");
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id, true);
  if (control.manager_epoch !== input.managerEpoch) throw new DomainError("stale_version", "Provider begin 的 manager epoch 已过期");
  const job = await tx.sql.get<{ work_item_id: string; kind: EbJobExecution["kind"]; active_run_ref: string | null; status: string; input_body: string }>("SELECT work_item_id,kind,active_run_ref,status,input_body FROM eb_jobs WHERE job_id=? AND engagement_id=?", input.jobId, principal.engagementId);
  const binding = await tx.sql.get<ProviderBinding>("SELECT * FROM eb_provider_job_bindings WHERE job_id=? AND engagement_id=?", input.jobId, principal.engagementId);
  if (!job || job.status !== "running" || job.active_run_ref !== input.runId || !binding) throw new DomainError("authorization_error", "Provider 请求没有当前 Job 和模型批准绑定");
  if (job.kind === "planner" && input.purpose !== "state_fold" && JSON.parse(job.input_body).version === "eb.planner.job-input/1") {
    const priorRequests = await tx.sql.all<{ body: string }>("SELECT body FROM eb_provider_requests WHERE engagement_id=? AND job_id=?", principal.engagementId, input.jobId);
    if (priorRequests.some(row => (JSON.parse(row.body) as { request?: { purpose?: unknown } }).request?.purpose !== "state_fold")) throw new DomainError("conflict", "正式规划任务只允许一次真实Provider尝试");
  }
  const fence = { workItemId: job.work_item_id, runId: input.runId, attemptId: input.attemptId, generation: input.generation, owner: principal.id, managerEpoch: input.managerEpoch };
  await validateExecution(tx, principal, { jobId: input.jobId, workItemId: job.work_item_id, kind: job.kind, fence, input: JSON.parse(job.input_body) });
  const product = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE id=?", principal.engagementId);
  const currentPlanRef = product ? (JSON.parse(product.body) as { eb_workbench?: { currentPlanRevision?: string } }).eb_workbench?.currentPlanRevision : undefined;
  if (binding.plan_revision !== currentPlanRef) throw new DomainError("stale_version", "Provider Job 的冻结计划不再是当前计划");
  await assertCurrentProductPlan(tx.sql, principal.engagementId, JSON.parse(product!.body).eb_workbench);
  const authorization = await tx.sql.get<{ body: string; source_hashes: string }>("SELECT body,source_hashes FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, binding.authorization_ref);
  if (!authorization || Date.parse(JSON.parse(authorization.body).expiresAt) <= Date.parse(await tx.sql.now())) throw new DomainError("authorization_error", "模型处理授权不存在或已过期");
  for (const [ref, hash] of Object.entries(JSON.parse(authorization.source_hashes))) {
    const source = await catalogSource(tx, principal, ref);
    if (!source || source.row.content_hash !== hash) throw new DomainError("authorization_error", "模型处理批准来源发生变化");
  }
  const approval = JSON.parse(binding.approval_body);
  if (approval.approvalRef !== input.approvalRef || approval.modelDigest !== input.modelDigest || approval.rateVersion !== input.rateVersion || approval.currency !== input.currency) throw new DomainError("authorization_error", "模型、币种或批准费率与冻结 Job 不符");
  if (Date.parse(input.deadlineAt) <= Date.parse(await tx.sql.now()) || Date.parse(input.deadlineAt) > Date.parse(binding.deadline_at)) throw new DomainError("validation_error", "Provider 请求期限已过期或超过批准期限");
  const accounts = await providerAccounts(tx.sql, principal.engagementId, input.jobId);
  for (const account of accounts) {
    if (account.overdrawn || account.currency !== input.currency || account.consumed_tokens + account.reserved_tokens + input.reserve.tokens > account.token_limit || account.consumed_bytes + account.reserved_bytes + input.reserve.bytes > account.byte_limit || account.consumed_cost_micros + account.reserved_cost_micros + input.reserve.costMicros > account.cost_limit_micros) throw new DomainError("conflict", "Provider 预算余额不足或账户已封锁");
    const changed = await tx.sql.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=reserved_tokens+?,reserved_bytes=reserved_bytes+?,reserved_cost_micros=reserved_cost_micros+?,revision=revision+1 WHERE account_id=? AND revision=?", input.reserve.tokens, input.reserve.bytes, input.reserve.costMicros, account.account_id, account.revision);
    if (changed.changes !== 1) throw new DomainError("stale_version", "Provider 预算并发修订冲突");
  }
  const seq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(begin_seq),0) AS seq FROM eb_provider_requests WHERE engagement_id=?", principal.engagementId))!.seq) + 1;
  const snapshot: Snapshot = { authorizationRef: binding.authorization_ref, request: input, rates: JSON.parse(binding.rates_body), fence };
  await tx.sql.run("INSERT INTO eb_provider_requests(engagement_id,provider_attempt_id,request_id,job_id,run_id,attempt_id,generation,manager_epoch,host_id,request_digest,token_meter_digest,plan_revision,approval_ref,model_digest,rate_version,currency,deadline_at,reserved_tokens,reserved_bytes,reserved_cost_micros,status,revision,begin_seq,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'begun',0,?,?)", principal.engagementId, input.providerAttemptId, input.requestId, input.jobId, input.runId, input.attemptId, input.generation, input.managerEpoch, principal.id, input.requestDigest, input.tokenMeterDigest ?? null, binding.plan_revision, input.approvalRef, input.modelDigest, input.rateVersion, input.currency, input.deadlineAt, input.reserve.tokens, input.reserve.bytes, input.reserve.costMicros, seq, JSON.stringify(snapshot));
  return rememberRequest(tx, principal, "eb.provider.begin", input as unknown as JsonObject, { created: true, ...output(await read(tx, principal, input.providerAttemptId)) });
}

export type ProviderPreparation = { source: CatalogSource; requestHash: string; rowDigest: string; content?: JsonObject };
export async function prepareProviderSettlement(tx: EbTransaction, principal: EbPrincipal, input: EbProviderSettleRequest): Promise<ProviderPreparation> {
  const row = await read(tx, principal, input.providerAttemptId);
  const source = await catalogSource(tx, principal, input.usage.evidenceRef);
  if (!source || Number(source.row.byte_length) > 65536) throw new DomainError("authorization_error", "用量证据必须是有界持久 Artifact");
  const session = await tx.sql.get<{ mode: string; owner_host: string | null }>("SELECT mode,owner_host FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, source.sessionId);
  if (!session || session.mode !== "host-session" || source.row.work_run_id || source.row.attempt_id) throw new DomainError("authorization_error", "用量证据只能来自可信宿主采集会话");
  return { source, requestHash: digest(input), rowDigest: digest(JSON.parse(row.body)) };
}
export async function verifyProviderUsage(prepared: ProviderPreparation, readBytes: (source: CatalogSource, cursor?: string) => Promise<Record<string, unknown>>): Promise<ProviderPreparation> {
  const chunks: Buffer[] = [];
  let cursor: string | undefined, length = 0;
  do {
    const page = await readBytes(prepared.source, cursor);
    const bytes = Buffer.from(String(page.data), "base64");
    if (page.content_ref !== prepared.source.ref || page.content_hash !== prepared.source.row.content_hash || page.chunk_verified !== true || page.byte_offset !== length || page.byte_length !== bytes.length || bytes.length === 0) throw new DomainError("conflict", "用量证据分块不连续或校验失败");
    length += bytes.length;
    if (length > 65536 || length > Number(prepared.source.row.byte_length)) throw new DomainError("conflict", "用量证据超出持久长度");
    chunks.push(bytes);
    cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
  } while (cursor);
  const bytes = Buffer.concat(chunks);
  if (length !== prepared.source.row.byte_length || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== prepared.source.row.content_hash) throw new DomainError("conflict", "用量证据完整摘要不符");
  let content: JsonObject;
  try { content = JSON.parse(bytes.toString("utf8")); } catch { throw new DomainError("validation_error", "用量证据必须是 JSON"); }
  return { ...prepared, content };
}
export async function settleProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderSettleRequest, verified: ProviderPreparation): Promise<JsonObject> {
  const row = await read(tx, principal, input.providerAttemptId);
  const snapshot = JSON.parse(row.body) as Snapshot;
  const source = await catalogSource(tx, principal, input.usage.evidenceRef);
  if (!verified || verified.requestHash !== digest(input) || !source || source.catalogDigest !== verified.source.catalogDigest) throw new DomainError("stale_version", "用量证据或结算请求在验证后变化");
  const { evidenceRef, ...usage } = input.usage;
  const expected = { version: "eb.provider.usage/2", engagementId: principal.engagementId, providerAttemptId: row.provider_attempt_id, requestDigest: row.request_digest, modelDigest: row.model_digest, fence: snapshot.fence, outcome: input.outcome, terminalDigest: input.terminalDigest, usage };
  if (digest(verified.content!) !== digest(expected)) throw new DomainError("validation_error", "用量 Artifact 与请求、执行栅栏或终态不符");
  const tokenSum = BigInt(usage.inputTokens) + BigInt(usage.outputTokens) + BigInt(usage.cacheReadTokens) + BigInt(usage.cacheWriteTokens);
  const buckets = [[usage.inputTokens, snapshot.rates.inputMicrosPerMillion], [usage.outputTokens, snapshot.rates.outputMicrosPerMillion], [usage.cacheReadTokens, snapshot.rates.cacheReadMicrosPerMillion], [usage.cacheWriteTokens, snapshot.rates.cacheWriteMicrosPerMillion]];
  const cost = buckets.reduce((sum, [tokens, rate]) => sum + (BigInt(tokens!) * BigInt(rate!) + 999999n) / 1000000n, 0n);
  if (tokenSum !== BigInt(usage.tokens) || cost !== BigInt(usage.costMicros) || usage.rateVersion !== row.rate_version || usage.currency !== row.currency) throw new DomainError("validation_error", "用量分桶、币种或批准价格计算不符");
  const prior = await priorRequest(tx, principal, "eb.provider.settle", input as unknown as JsonObject);
  if (row.status === "completed" || row.status === "error") {
    if (digest(snapshot.usage!) !== digest(input.usage) || row.outcome !== input.outcome || snapshot.terminalDigest !== input.terminalDigest) throw new DomainError("idempotency_conflict", "Provider 结算内容冲突");
    return { created: false, ...output(row) };
  }
  if (prior || row.revision !== input.expectedRevision || verified.rowDigest !== digest(snapshot)) throw new DomainError("stale_version", "Provider 请求在结算期间发生变化");
  const accounts = await providerAccounts(tx.sql, principal.engagementId, row.job_id);
  let overdrawn = false;
  for (const account of accounts) {
    const over = usage.tokens > row.reserved_tokens || usage.bytes > row.reserved_bytes || usage.costMicros > row.reserved_cost_micros || account.consumed_tokens + usage.tokens > account.token_limit || account.consumed_bytes + usage.bytes > account.byte_limit || account.consumed_cost_micros + usage.costMicros > account.cost_limit_micros;
    overdrawn ||= over;
    for (const sum of [account.consumed_tokens + usage.tokens, account.consumed_bytes + usage.bytes, account.consumed_cost_micros + usage.costMicros]) if (!Number.isSafeInteger(sum)) throw new DomainError("validation_error", "累计消费超出安全整数范围");
    const changed = await tx.sql.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=reserved_tokens-?,reserved_bytes=reserved_bytes-?,reserved_cost_micros=reserved_cost_micros-?,consumed_tokens=consumed_tokens+?,consumed_bytes=consumed_bytes+?,consumed_cost_micros=consumed_cost_micros+?,overdrawn=CASE WHEN ? THEN 1 ELSE overdrawn END,revision=revision+1 WHERE account_id=? AND revision=?", row.reserved_tokens, row.reserved_bytes, row.reserved_cost_micros, usage.tokens, usage.bytes, usage.costMicros, over ? 1 : 0, account.account_id, account.revision);
    if (changed.changes !== 1) throw new DomainError("stale_version", "Provider 预算结算并发冲突");
  }
  await tx.sql.run("UPDATE eb_provider_requests SET actual_tokens=?,actual_bytes=?,actual_cost_micros=?,outcome=?,status=?,evidence_ref=?,revision=revision+1,body=? WHERE engagement_id=? AND provider_attempt_id=? AND revision=?", usage.tokens, usage.bytes, usage.costMicros, input.outcome, input.outcome, evidenceRef, JSON.stringify({ ...snapshot, usage: input.usage, terminalDigest: input.terminalDigest }), principal.engagementId, row.provider_attempt_id, row.revision);
  return rememberRequest(tx, principal, "eb.provider.settle", input as unknown as JsonObject, { created: true, overdrawn, ...output(await read(tx, principal, row.provider_attempt_id)) });
}
export async function unknownProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderUnknownRequest): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.provider.unknown", input as unknown as JsonObject);
  const row = await read(tx, principal, input.providerAttemptId);
  if (prior || row.status === "unknown") return { created: false, ...output(row) };
  if (row.status !== "begun") throw new DomainError("conflict", "已结算请求不能标记 unknown");
  if (row.revision !== input.expectedRevision) throw new DomainError("stale_version", "Provider 请求 revision 已过期");
  await tx.sql.run("UPDATE eb_provider_requests SET status='unknown',outcome=?,revision=revision+1 WHERE engagement_id=? AND provider_attempt_id=? AND revision=?", input.reason.slice(0, 256), principal.engagementId, input.providerAttemptId, input.expectedRevision);
  return rememberRequest(tx, principal, "eb.provider.unknown", input as unknown as JsonObject, { created: true, ...output(await read(tx, principal, row.provider_attempt_id)) });
}
export async function queryProvider(tx: EbTransaction, principal: EbPrincipal, input: EbProviderQueryRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  if (input.providerAttemptId) {
    const row = await tx.sql.get<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, input.providerAttemptId);
    return row ? { found: true, ...output(row) } : { found: false, providerAttemptId: input.providerAttemptId };
  }
  const limit = input.limit ?? 50;
  let after = 0, upper = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(begin_seq),0) AS seq FROM eb_provider_requests WHERE engagement_id=?", principal.engagementId))!.seq);
  const sign = (body: JsonObject) => createHmac("sha256", config.reconciliationKey).update(canonicalJson(body)).digest("hex");
  if (input.cursor) {
    try {
      const { signature, ...body } = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
      if (signature !== sign(body) || body.operation !== "eb.provider.query" || body.engagementId !== principal.engagementId || body.principalId !== principal.id || !Number.isSafeInteger(body.after) || !Number.isSafeInteger(body.upper)) throw new Error();
      after = body.after; upper = body.upper;
    } catch { throw new DomainError("invalid_cursor", "Provider 游标归属或签名无效"); }
  }
  const rows = await tx.sql.all<ProviderRow>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND begin_seq>? AND begin_seq<=? ORDER BY begin_seq,provider_attempt_id LIMIT ?", principal.engagementId, after, upper, limit + 1);
  const items = rows.slice(0, limit), hasMore = rows.length > limit;
  const body = { operation: "eb.provider.query", engagementId: principal.engagementId, principalId: principal.id, after: items.at(-1)?.begin_seq ?? after, upper };
  const accounts = await tx.sql.all<Record<string, string | number | null>>("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? ORDER BY account_id", principal.engagementId);
  return { source: "authority", found: true, items: items.map(output), hasMore, cursor: hasMore ? Buffer.from(JSON.stringify({ ...body, signature: sign(body) })).toString("base64url") : null, beginSeqUpper: upper, stateConsistency: "current", completeness: hasMore ? "partial" : "complete", accounts };
}
