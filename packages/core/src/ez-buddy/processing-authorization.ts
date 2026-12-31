import { validatePlannerJob } from "./planner-decision.js";
import { isTargetAssignmentJobKind } from "./job-kinds.js";
import { assertWorkbenchActive, productEngagement, assertCurrentProductPlan } from "./engagement.js";
import { budgetWithin, providerLimits } from "./provider-budget.js";
import type { ProviderApproval, ProviderApprovals, ProviderApprovalRole, ProviderRates, ProviderRatesByRole, ModelProfiles, ProviderApprovalsByProfile, ProviderRatesByProfile } from "@taric/schemas";
import { queryPlan, queryScope } from "./engagement-scope.js";
import { transactionStore } from "./transaction.js";
import type { EbPrincipal, JsonObject, EbProcessingAuthorizeRequest, PlannerAuthorizationSelection } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import type { EbTransaction } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import { digest } from "./digest.js";

export const PROCESSING_ROLES = { review: "reviewer", planner: "planner", board: "board", writer: "writer", qa: "qa", retester: "retester" } as const;
export type ProcessingBinding = { authorization_ref: string; role: string; job_id: string; work_item_id: string };
export type JobRow = { job_id: string; engagement_id: string; work_item_id: string; kind: string; input_digest: string; input_body: string; hold_reason?: string | null; active_run_ref: string | null; next_attempt_at: string | null; result_ref: string | null; budget_body: string; status: string };

export async function assertActiveEngagement(sql: AuthoritySqlDriver, engagementId: string): Promise<void> {
  const row = await sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=? AND kind='engagement'", engagementId, engagementId);
  const engagement = row ? JSON.parse(row.body) : undefined;
  if (!engagement || engagement.status !== "active" || engagement.sealed) throw new DomainError("conflict", "项目已关闭或未激活");
  await assertWorkbenchActive(sql, engagement);
}
export async function requireControl(sql: AuthoritySqlDriver, engagementId: string, hostId?: string, targetExecution = false): Promise<EbControlRow> {
  await assertActiveEngagement(sql, engagementId);
  const control = await sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", engagementId);
  if (!control || targetExecution && control.launch_gate !== "open") throw new DomainError("conflict", "执行准入门尚未打开");
  if (hostId !== undefined && control.owner_host !== hostId) throw new DomainError("authorization_error", "执行不属于当前监管主机");
  return control;
}
/** 新执行独立准入；历史停止、结算和归档不消费此门。 */
export async function requireNewExecution(sql: AuthoritySqlDriver, engagementId: string, hostId?: string, targetExecution = false): Promise<EbControlRow> {
  const control = await requireControl(sql, engagementId, hostId, targetExecution);
  const row = await sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=?", engagementId, engagementId);
  if (row && JSON.parse(row.body).eb_workbench?.status === "paused") throw new DomainError("conflict", "项目已暂停，禁止新的执行或发送");
  return control;
}
export async function priorRequest(tx: EbTransaction, principal: EbPrincipal, operation: string, request: JsonObject): Promise<JsonObject | undefined> {
  const row = await tx.sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT * FROM eb_authority_requests WHERE engagement_id=? AND request_id=?", principal.engagementId, request.requestId);
  if (!row) return undefined;
  if (row.operation !== operation || row.principal !== `${principal.role}:${principal.id}` || row.request_hash !== digest(request)) throw new DomainError("idempotency_conflict", "请求号已绑定其他身份或内容");
  return JSON.parse(row.result) as JsonObject;
}
export async function rememberRequest(tx: EbTransaction, principal: EbPrincipal, operation: string, request: JsonObject, result: JsonObject): Promise<JsonObject> {
  await tx.sql.run("INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)", principal.engagementId, request.requestId, operation, `${principal.role}:${principal.id}`, digest(request), JSON.stringify(result));
  return result;
}
export async function selectPlannerAuthorization(tx: EbTransaction, engagementId: string, selection: PlannerAuthorizationSelection): Promise<void> {
  await tx.sql.run(
    "INSERT INTO eb_planner_authorization_selections(engagement_id,processing_authorization_ref,policy_digest) VALUES(?,?,?) ON CONFLICT(engagement_id) DO UPDATE SET processing_authorization_ref=excluded.processing_authorization_ref,policy_digest=excluded.policy_digest",
    engagementId, selection.processingAuthorizationRef, selection.policyDigest,
  );
}

export async function authorizeProcessing(tx: EbTransaction, principal: EbPrincipal, request: EbProcessingAuthorizeRequest, config?: EzBuddyConfiguration): Promise<JsonObject> {
  if (principal.role !== "operator") throw new DomainError("authorization_error", "只有操作员可以批准行政处理");
  const prior = await priorRequest(tx, principal, "eb.processing.authorize", request);
  if (prior) return prior;
  await assertActiveEngagement(tx.sql, principal.engagementId);
  if (Date.parse(request.expiresAt) <= Date.parse(await tx.sql.now())) throw new DomainError("validation_error", "行政处理期限已经过期");
  if (request.roles.includes("qa") && (!request.subjectPrincipal || !config?.approvedQaReviewerIds?.includes(request.subjectPrincipal))) throw new DomainError("qa_not_independent", "QA主体没有可信部署审核身份批准");
  if ((request.roles.includes("solver") || request.roles.includes("retester")) && !request.approvalRef) throw new DomainError("validation_error", "Solver/Retester 模型处理授权必须显式绑定批准模型");
  if (request.plannerSnapshotPolicy) await validatePlannerPolicy(tx, principal.engagementId, request);
  const hashes: JsonObject = {};
  for (const ref of request.sourceRefs) hashes[ref] = (await requireProcessingSource(tx.sql, principal.engagementId, ref)).content_hash;
  const ref = uuidv7();
  await tx.sql.run("INSERT INTO eb_processing_authorizations(authorization_ref,engagement_id,body,approved_by,source_hashes) VALUES(?,?,?,?,?)", ref, principal.engagementId, JSON.stringify(request), principal.id, JSON.stringify(hashes));
  if (request.plannerSnapshotPolicy) {
    await selectPlannerAuthorization(tx, principal.engagementId, { processingAuthorizationRef: ref, policyDigest: request.policyDigest });
  }
  return rememberRequest(tx, principal, "eb.processing.authorize", request, { processingAuthorizationRef: ref });
}
type PlanApprovals = { providerApproval: ProviderApproval; providerApprovals?: ProviderApprovals; modelProfiles?: ModelProfiles; providerApprovalsByProfile?: ProviderApprovalsByProfile };
type PlanRates = PlanApprovals & { providerRates: ProviderRates; providerRatesByRole?: ProviderRatesByRole; providerRatesByProfile?: ProviderRatesByProfile };

/** 计划声明的模型档位（§7.2）；未声明的 profileId 只是无预算含义的标签，按角色默认批准处理。 */
export function declaredModelProfile(plan: PlanApprovals, profileId: string | null | undefined) {
  return profileId ? plan.modelProfiles?.find(entry => entry.profileId === profileId) : undefined;
}
/** 角色/档位键控批准：计划声明的 profileId 优先 plan.providerApprovalsByProfile[profileId]，否则 plan.providerApprovals[role]，缺省回落 plan.providerApproval（B3-6 / §7.2 异构档位）。 */
export function planApprovalFor(plan: PlanApprovals, role: string, profileId?: string | null): ProviderApproval {
  if (declaredModelProfile(plan, profileId)) return plan.providerApprovalsByProfile?.[profileId!] ?? plan.providerApprovals?.[role as ProviderApprovalRole] ?? plan.providerApproval;
  return plan.providerApprovals?.[role as ProviderApprovalRole] ?? plan.providerApproval;
}
export function planRatesFor(plan: PlanRates, role: string, profileId?: string | null): ProviderRates {
  if (declaredModelProfile(plan, profileId)) return plan.providerRatesByProfile?.[profileId!] ?? plan.providerRatesByRole?.[role as ProviderApprovalRole] ?? plan.providerRates;
  return plan.providerRatesByRole?.[role as ProviderApprovalRole] ?? plan.providerRates;
}
/** 动态输入批准独立于任务创建，并在每次使用时重新核对当前前提。 */
export async function validatePlannerPolicy(tx: EbTransaction, engagementId: string, authorization: EbProcessingAuthorizeRequest) {
  const policy = authorization.plannerSnapshotPolicy;
  if (!policy || !authorization.roles.includes("planner") || authorization.policyDigest !== digest(policy)) throw new DomainError("authorization_error", "Planner 缺少明确且摘要一致的动态输入策略");
  const store = transactionStore(tx), product = await productEngagement(store, tx.sql, engagementId);
  await assertCurrentProductPlan(tx.sql, engagementId, product);
  const plan = await queryPlan(tx, engagementId), scope = await queryScope(tx, engagementId);
  const nativeRevision = await store.get(scope.scopeRevision);
  const nativeScope = nativeRevision ? await store.get(String(nativeRevision.scope_ref)) : undefined;
  const now = Date.parse(await tx.sql.now());
  if (product.currentScopeRevision !== policy.scopeRevision || product.currentPlanRevision !== policy.planRevision || plan.plannerPolicy.promptDigest !== policy.promptDigest || plan.plannerPolicy.modelRef !== policy.modelRef || planApprovalFor(plan, "planner").modelDigest !== policy.modelRef || authorization.approvalRef !== planApprovalFor(plan, "planner").approvalRef || nativeScope?.current_revision_ref !== scope.scopeRevision || nativeScope.revision_state !== "approved" || now < Date.parse(scope.validFrom) || !scope.validUntil || now >= Date.parse(scope.validUntil)) throw new DomainError("authorization_error", "Planner 策略与当前范围、计划或批准模型不一致");
  const limits = { tokens: plan.budgets.tokenLimit, bytes: plan.budgets.bytesLimit, costMicros: plan.budgets.costLimitMicros, currency: plan.budgets.currency };
  const check = (value: EbProcessingAuthorizeRequest, role: string, profileId?: string) => {
    providerLimits(value.budget);
    if (Date.parse(value.expiresAt) <= now || Date.parse(value.expiresAt) > Math.min(Date.parse(plan.budgets.deadlineAt), Date.parse(scope.validUntil!)) || value.approvalRef !== planApprovalFor(plan, role, profileId).approvalRef || !budgetWithin(value.budget, limits)) throw new DomainError("authorization_error", "Planner 关联授权的模型、期限或预算无效");
  };
  check(authorization, "planner");
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", engagementId, policy.solverProcessingAuthorizationRef);
  const solver = row ? JSON.parse(row.body) as EbProcessingAuthorizeRequest : undefined;
  if (!solver?.roles.includes("solver")) throw new DomainError("authorization_error", "Planner 必须引用同项目的独立 Solver 授权");
  check(solver, "solver");
  // 档位键控 Solver 授权（§7.2 切档 continue_assignment / 带 modelProfileRef 的分派）：档位须经计划批准且允许 solver，授权须绑定该档位的批准模型
  for (const entry of policy.modelProfileAuthorizations ?? []) {
    if (!plan.modelProfiles?.some(profile => profile.profileId === entry.profileId && profile.allowedRoles.includes("solver"))) throw new DomainError("authorization_error", "Planner 档位授权引用了未批准或不允许 Solver 的模型档位");
    const stored = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", engagementId, entry.processingAuthorizationRef);
    const value = stored ? JSON.parse(stored.body) as EbProcessingAuthorizeRequest : undefined;
    if (!value?.roles.includes("solver")) throw new DomainError("authorization_error", "Planner 档位授权必须引用同项目的 Solver 授权");
    check(value, "solver", entry.profileId);
  }
  return { product, plan, scope, solver };
}
export async function requireProcessingSource(sql: AuthoritySqlDriver, engagementId: string, ref: string): Promise<JsonObject> {
  const row = await sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE content_ref=? AND engagement_id=?", ref, engagementId);
  const source = row ? JSON.parse(row.body) as JsonObject : undefined;
  if (!source || source.content_status !== "available" || source.integrity_status !== "verified" || source.category === "task_credential" || source.category === "credential" || source.category === "credentials") throw new DomainError("authorization_error", "行政来源必须是同项目已验证的非凭证 Artifact");
  return source;
}
export async function validateJobProcessingBinding(tx: EbTransaction, principal: EbPrincipal, job: JobRow): Promise<void> {
  if (job.engagement_id !== principal.engagementId) throw new DomainError("authorization_error", "任务不属于当前项目");
  await validateProcessingBinding(tx.sql, job, principal.id);
  if (job.kind === "planner" && JSON.parse(job.input_body).version === "eb.planner.job-input/1") {
    await validatePlannerJob(tx, principal, job, { allowSiblingStopping: true });
  }
}
export async function validateProcessingBinding(sql: AuthoritySqlDriver, job: JobRow, hostId?: string): Promise<ProcessingBinding> {
  await requireControl(sql, job.engagement_id, hostId);
  if (job.status === "completed" || digest(JSON.parse(job.input_body)) !== job.input_digest) throw new DomainError("stale_version", "任务已经完成或冻结输入摘要不符");
  const binding = await sql.get<ProcessingBinding>("SELECT * FROM eb_processing_bindings WHERE job_id=? AND work_item_id=?", job.job_id, job.work_item_id);
  if (!binding || PROCESSING_ROLES[job.kind as keyof typeof PROCESSING_ROLES] !== binding.role) throw new DomainError("authorization_error", "任务缺少明确的行政处理绑定");
  const row = await sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE authorization_ref=? AND engagement_id=?", binding.authorization_ref, job.engagement_id);
  const authorization = row ? JSON.parse(row.body) as EbProcessingAuthorizeRequest : undefined;
  if (!authorization || !authorization.roles.includes(binding.role as EbProcessingAuthorizeRequest["roles"][number]) || Date.parse(authorization.expiresAt) <= Date.parse(await sql.now()) || !budgetWithin(JSON.parse(job.budget_body), authorization.budget)) throw new DomainError("authorization_error", "行政授权不存在、已过期或角色预算不符");
  return binding;
}
/** 仅持久 typed binding 可以替代目标 ROE，普通任务仍走原来的目标门。 */
export async function processingRunBinding(sql: AuthoritySqlDriver, body: Record<string, unknown>, hostId: string): Promise<boolean> {
  const job = await sql.get<JobRow>("SELECT * FROM eb_jobs WHERE work_item_id=?", body.work_item_id);
  if (!job) return false;
  const control = await requireControl(sql, job.engagement_id, hostId, isTargetAssignmentJobKind(job.kind));
  if (job.active_run_ref !== body.run_id || body.eb_manager_epoch !== control.manager_epoch || job.status === "completed" || digest(JSON.parse(job.input_body)) !== job.input_digest) throw new DomainError("stale_version", "任务执行绑定、epoch 或冻结输入已失效");
  if (isTargetAssignmentJobKind(job.kind)) return false;
  await validateProcessingBinding(sql, job, hostId);
  return true;
}
