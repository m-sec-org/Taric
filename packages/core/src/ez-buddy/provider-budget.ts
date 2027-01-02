import type { EbPrincipal, JsonObject, ProviderApprovalRole } from "@taric/schemas";
import { isTargetAssignmentJobKind } from "./job-kinds.js";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { JobRow } from "./processing-authorization.js";
import { planApprovalFor, planRatesFor } from "./processing-authorization.js";
import { digest } from "./digest.js";

export type ProviderAccount = { account_id: string; parent_id: string | null; currency: string; token_limit: number; byte_limit: number; cost_limit_micros: number; reserved_tokens: number; reserved_bytes: number; reserved_cost_micros: number; consumed_tokens: number; consumed_bytes: number; consumed_cost_micros: number; revision: number; overdrawn: number };
export type ProviderBinding = { job_id: string; engagement_id: string; plan_revision: string; authorization_ref: string; approval_body: string; rates_body: string; deadline_at: string };
export type ProviderLimits = { tokens: number; bytes: number; costMicros: number; currency: string };

export function providerLimits(value: JsonObject): ProviderLimits {
  for (const key of ["tokens", "bytes", "costMicros"]) if (!Number.isSafeInteger(value[key]) || Number(value[key]) < 0) throw new DomainError("validation_error", "模型处理预算必须包含安全整数 tokens、bytes、costMicros");
  if (typeof value.currency !== "string" || !value.currency) throw new DomainError("validation_error", "模型处理预算必须固定币种");
  return value as ProviderLimits;
}
async function ensureAccount(tx: EbTransaction, engagementId: string, id: string, parent: string | null, limits: ProviderLimits): Promise<void> {
  await tx.sql.run("INSERT INTO eb_provider_budget_accounts(account_id,engagement_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros) VALUES(?,?,?,?,?,?,?) ON CONFLICT(account_id) DO NOTHING", id, engagementId, parent, limits.currency, limits.tokens, limits.bytes, limits.costMicros);
  const row = await tx.sql.get<ProviderAccount>("SELECT * FROM eb_provider_budget_accounts WHERE account_id=? AND engagement_id=?", id, engagementId);
  if (!row || row.parent_id !== parent || row.currency !== limits.currency || row.token_limit !== limits.tokens || row.byte_limit !== limits.bytes || row.cost_limit_micros !== limits.costMicros) throw new DomainError("conflict", "预算根已经固定，不能通过计划或授权修订清零或替换");
}

export function approvalRoleForJobKind(kind: string): ProviderApprovalRole {
  if (kind === "review") return "reviewer";
  if (kind === "board") return "observer";
  return kind as ProviderApprovalRole;
}

export function authorizationRoleForJobKind(kind: string): string {
  return kind === "review" ? "reviewer" : kind;
}

/** 作业冻结输入中 taskManifest.modelProfileRef 声明的模型档位（§7.2）；缺省或损坏输入视为未声明。 */
export function jobModelProfileRef(job: Pick<JobRow, "input_body">): string | undefined {
  try {
    const input = JSON.parse(job.input_body) as JsonObject;
    const manifest = input.taskManifest;
    const ref = manifest && typeof manifest === "object" && !Array.isArray(manifest) ? (manifest as JsonObject).modelProfileRef : undefined;
    return typeof ref === "string" && ref ? ref : undefined;
  } catch {
    return undefined;
  }
}

/** 只有绑定工作台计划的模型任务建立账户，普通原生任务不能借此取得 Provider 权限。 */
export async function bindProviderJob(tx: EbTransaction, principal: EbPrincipal, job: JobRow, authorizationRef?: string): Promise<void> {
  const record = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=?", principal.engagementId, principal.engagementId);
  const planRef = record ? (JSON.parse(record.body) as { eb_workbench?: { currentPlanRevision?: unknown } }).eb_workbench?.currentPlanRevision : undefined;
  if (typeof planRef !== "string" || !planRef) return;
  const stored = await tx.sql.get<{ body: string }>("SELECT body FROM eb_test_plans WHERE engagement_id=? AND plan_revision=?", principal.engagementId, planRef);
  if (!stored || !authorizationRef) throw new DomainError("authorization_error", "模型任务必须显式绑定处理授权与批准计划");
  const plan = JSON.parse(stored.body);
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, authorizationRef);
  const authorization = row ? JSON.parse(row.body) : undefined;
  if (!isTargetAssignmentJobKind(job.kind) && !authorization?.approvalRef) return;
  const authRole = authorizationRoleForJobKind(job.kind);
  const approvalRole = approvalRoleForJobKind(job.kind);
  // 声明了 modelProfileRef 的作业必须绑定该档位的批准模型（处理授权的 approvalRef 与档位批准一致）
  const profileId = jobModelProfileRef(job);
  if (!authorization || !authorization.roles.includes(authRole) || authorization.approvalRef !== planApprovalFor(plan, approvalRole, profileId).approvalRef || Date.parse(authorization.expiresAt) <= Date.parse(await tx.sql.now())) throw new DomainError("authorization_error", "处理授权角色、模型或期限不符");
  const root = providerLimits({ tokens: plan.budgets.tokenLimit, bytes: plan.budgets.bytesLimit, costMicros: plan.budgets.costLimitMicros, currency: plan.budgets.currency });
  const authorized = providerLimits(authorization.budget);
  const allocated = providerLimits(JSON.parse(job.budget_body));
  for (const key of ["tokens", "bytes", "costMicros"] as const) if (authorized[key] > root[key] || allocated[key] > authorized[key]) throw new DomainError("authorization_error", "任务分配不能超过处理授权或项目预算");
  if (root.currency !== authorized.currency || root.currency !== allocated.currency) throw new DomainError("authorization_error", "预算账户币种不一致");
  await ensureAccount(tx, principal.engagementId, principal.engagementId, null, root);
  await ensureAccount(tx, principal.engagementId, `authorization:${authorizationRef}`, principal.engagementId, authorized);
  await ensureAccount(tx, principal.engagementId, `job:${job.job_id}`, `authorization:${authorizationRef}`, allocated);
  const deadline = new Date(Math.min(Date.parse(plan.budgets.deadlineAt), Date.parse(authorization.expiresAt), Date.parse(JSON.parse(job.input_body).deadlineAt ?? plan.budgets.deadlineAt))).toISOString();
  await tx.sql.run("INSERT INTO eb_provider_job_bindings(job_id,engagement_id,plan_revision,authorization_ref,approval_body,rates_body,deadline_at) VALUES(?,?,?,?,?,?,?)", job.job_id, principal.engagementId, planRef, authorizationRef, JSON.stringify(planApprovalFor(plan, approvalRole, profileId)), JSON.stringify(planRatesFor(plan, approvalRole, profileId)), deadline);
}
export async function providerAccounts(sql: AuthoritySqlDriver, engagementId: string, jobId: string): Promise<ProviderAccount[]> {
  const binding = await sql.get<ProviderBinding>("SELECT * FROM eb_provider_job_bindings WHERE engagement_id=? AND job_id=?", engagementId, jobId);
  if (!binding) throw new DomainError("authorization_error", "任务没有持久 Provider 批准绑定");
  const result: ProviderAccount[] = [];
  for (const id of [engagementId, `authorization:${binding.authorization_ref}`, `job:${jobId}`]) {
    const row = await sql.get<ProviderAccount>("SELECT * FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", engagementId, id);
    if (!row) throw new DomainError("conflict", "预算祖先账户缺失");
    result.push(row);
  }
  return result;
}

export async function settleToolReservation(sql: AuthoritySqlDriver, engagementId: string, jobId: string, amount: Pick<ProviderLimits, "tokens" | "bytes" | "costMicros">, consumedBytes: number): Promise<void> {
  for (const account of await providerAccounts(sql, engagementId, jobId)) {
    if (account.reserved_tokens < amount.tokens || account.reserved_bytes < amount.bytes || account.reserved_cost_micros < amount.costMicros) throw new DomainError("conflict", "工具结算缺少原始持久预留");
    const result = await sql.run(
      "UPDATE eb_provider_budget_accounts SET reserved_tokens=reserved_tokens-?,reserved_bytes=reserved_bytes-?,reserved_cost_micros=reserved_cost_micros-?,consumed_bytes=consumed_bytes+?,revision=revision+1 WHERE account_id=? AND revision=?",
      amount.tokens, amount.bytes, amount.costMicros, consumedBytes, account.account_id, account.revision,
    );
    if (result.changes !== 1) throw new DomainError("stale_version", "工具结算账户并发变化");
  }
}

export function budgetWithin(allocated: JsonObject, authorized: JsonObject): boolean {
  if (typeof authorized.currency === "string") {
    const child = providerLimits(allocated), parent = providerLimits(authorized);
    return child.currency === parent.currency && child.tokens <= parent.tokens && child.bytes <= parent.bytes && child.costMicros <= parent.costMicros;
  }
  return digest(allocated) === digest(authorized);
}
