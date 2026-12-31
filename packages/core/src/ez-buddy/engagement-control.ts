import { createHmac, timingSafeEqual } from "node:crypto";
import type { EngagementPauseRequest, EngagementResumeBusinessRequest, EngagementResumeRequest, EngagementControlReceipt, EngagementMetadata, EbPrincipal, PlannerSnapshotBudget, JsonObject, JsonValue } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import type { JobRow } from "./processing-authorization.js";
import { transactionStore } from "./transaction.js";
import { productEngagement, updateEngagement } from "./engagement.js";
import { priorRequest, rememberRequest, requireControl, selectPlannerAuthorization, planRatesFor } from "./processing-authorization.js";
import { plannerAuthorizationContext, plannerBudgetItems, plannerCoverage } from "./planner-snapshot.js";
import { currentRecoveryBlockers } from "./manager-snapshot.js";
import { canonicalJson, digest } from "./digest.js";

export async function queryResumeReceipt(sql: AuthoritySqlDriver, actor: EbPrincipal, request: EngagementResumeBusinessRequest): Promise<{ receipt: EngagementControlReceipt | null }> {
  const row = await sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT * FROM eb_authority_requests WHERE engagement_id=? AND request_id=?", actor.engagementId, request.requestId);
  if (!row) return { receipt: null };
  if (row.principal !== `operator:${actor.id}`) throw new DomainError("authorization_error", "恢复回执不属于当前操作员");
  if (row.operation !== "eb.engagement.resume" || row.request_hash !== digest(request)) throw new DomainError("idempotency_conflict", "恢复请求号已经绑定其他业务内容");
  return { receipt: JSON.parse(row.result) as EngagementControlReceipt };
}

async function resumeAdmission(tx: EbTransaction, actor: EbPrincipal, request: EngagementResumeRequest, control: EbControlRow, config?: EzBuddyConfiguration): Promise<void> {
  if (!config || control.launch_gate !== "open" || !control.reconciliation_receipt || !config.approvedBuildDigests.includes(control.approved_build_digest) || control.approval_version !== config.approvalVersion) throw new DomainError("conflict", "恢复需要当前批准且已就绪的监管归属");
  const context = await plannerAuthorizationContext(tx, actor, request.processingAuthorizationRef, request.policyDigest);
  const now = Date.parse(await tx.sql.now());
  if (now < Date.parse(context.product.testWindow.startsAt) || now >= Date.parse(context.product.testWindow.endsAt)) throw new DomainError("authorization_error", "当前产品测试时间窗无效");
  // 缺省批准与全部角色键控批准都必须仍在部署批准清单内且逐字节一致（含各自费率）。
  const planApprovals = [context.plan.providerApproval, ...Object.values(context.plan.providerApprovals ?? {}), ...Object.values(context.plan.providerApprovalsByProfile ?? {})];
  const planRateBodies = [context.plan.providerRates, ...Object.keys(context.plan.providerApprovals ?? {}).map(role => planRatesFor(context.plan, role)), ...Object.keys(context.plan.providerApprovalsByProfile ?? {}).map(profileId => planRatesFor(context.plan, context.plan.modelProfiles?.find(profile => profile.profileId === profileId)?.allowedRoles[0] ?? "solver", profileId))];
  for (const [index, planApproval] of planApprovals.entries()) {
    const approved = config.approvedProviders?.find(value => value.approvalRef === planApproval.approvalRef);
    if (!approved) throw new DomainError("unapproved_build", "计划模型不在当前部署批准中");
    const { rates, ...snapshot } = approved;
    if (canonicalJson(snapshot as unknown as JsonValue) !== canonicalJson(planApproval as unknown as JsonValue) || canonicalJson(rates) !== canonicalJson(planRateBodies[index] as unknown as JsonValue)) throw new DomainError("authorization_error", "当前模型批准或费率已经改变");
  }
  const seq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  await plannerCoverage(tx, actor.engagementId, context, seq);
  const jobs = await tx.sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=?", actor.engagementId);
  const budgets = (await plannerBudgetItems(tx, actor.engagementId, context, request.processingAuthorizationRef, jobs)).map(item => item.value as PlannerSnapshotBudget);
  const required = new Set([actor.engagementId, `authorization:${request.processingAuthorizationRef}`, `authorization:${context.authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef}`]);
  for (const budget of budgets) {
    if (budget.overdrawn || required.has(budget.accountId) && (["tokens", "bytes", "costMicros"] as const).some(key => budget.limits[key] - budget.consumed[key] - budget.reserved[key] <= 0)) throw new DomainError("conflict", "恢复需要当前根及双授权的各维真实正余额");
  }
  const quarantine = await tx.sql.get("SELECT request_id FROM eb_manager_recoveries WHERE engagement_id=? AND physical_ids<>'[]' LIMIT 1", actor.engagementId);
  if ((await currentRecoveryBlockers(tx, actor.engagementId)).length || quarantine) throw new DomainError("engagement_not_quiescent", "暂停执行、发送或持久交付仍未完全收敛");
  const { reconciliationReceipt: proof, ...business } = request;
  const { signature, ...receipt } = proof;
  const observed = Date.parse(receipt.observedAt);
  if (receipt.unresolvedIds.length || receipt.supervisorIncarnation !== control.supervisor_incarnation || !Number.isFinite(observed) || observed > now || now - observed > 30000) throw new DomainError("invalid_receipt", "恢复盘点仍有未决或来源时效无效");
  const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-engagement-resume/1", operation: "eb.engagement.resume", request: business, receipt } as unknown as JsonValue)).digest();
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new DomainError("invalid_receipt", "恢复专用完整盘点签名无效");
  if (await tx.sql.get("SELECT signature FROM eb_reconciliation_receipts WHERE signature=?", signature)) throw new DomainError("invalid_receipt", "恢复盘点签名已经消费");
  await tx.sql.run("INSERT INTO eb_reconciliation_receipts(signature,engagement_id,manager_epoch,revision,receipt,used_at) VALUES(?,?,?,?,?,?)", signature, actor.engagementId, control.manager_epoch, control.revision, JSON.stringify({ request: business, receipt: proof }), await tx.sql.now());
}

export async function controlEngagement(tx: EbTransaction, actor: EbPrincipal, request: EngagementPauseRequest | EngagementResumeRequest, config?: EzBuddyConfiguration): Promise<JsonObject> {
  if (actor.role !== "operator") throw new DomainError("authorization_error", "只有操作员可以暂停或恢复项目");
  const resume = request.version === "eb.engagement.resume/1";
  const operation = resume ? "eb.engagement.resume" : "eb.engagement.pause";
  const business = resume ? (({ reconciliationReceipt: _proof, ...value }) => value)(request as EngagementResumeRequest) : request;
  const prior = await priorRequest(tx, actor, operation, business);
  if (prior) { tx.auditSuppressed = true; return prior; }
  const store = transactionStore(tx), product = await productEngagement(store, tx.sql, actor.engagementId);
  const control = await requireControl(tx.sql, actor.engagementId);
  if (control.owner_host !== request.ownerHost || control.manager_epoch !== request.managerEpoch || control.recovery_incarnation !== request.recoveryIncarnation || product.revision !== request.expectedRevision || control.revision !== request.expectedControlRevision) throw new DomainError("stale_version", "当前项目归属或双控制修订已经过期");
  const record = (await store.get(actor.engagementId))!;
  if (!product.active || record.sealed || ["sealing", "published", "closed", "archived"].includes(product.status)) throw new DomainError("conflict", "控制仅允许当前活动且未封存的项目");
  if (resume) {
    if (!["paused", "running"].includes(product.status)) throw new DomainError("conflict", "只有暂停项目或已运行项目可以恢复");
    await resumeAdmission(tx, actor, request as EngagementResumeRequest, control, config);
  }
  const state = await changeEngagementState(tx, actor, request, resume ? "running" : "paused", operation);
  const receipt: EngagementControlReceipt = { version: request.version, engagementId: actor.engagementId, requestId: request.requestId, status: resume ? "running" : "paused", revision: state.revision, controlRevision: state.controlRevision, managerEpoch: control.manager_epoch, recoveryIncarnation: control.recovery_incarnation, executionGeneration: control.execution_generation, ownerHost: control.owner_host };
  if (request.version === "eb.engagement.resume/1") await selectPlannerAuthorization(tx, actor.engagementId, request);
  return rememberRequest(tx, actor, operation, business, receipt);
}

/** 已完成调用方准入的事务内状态转换；不建立公共操作或请求账本。 */
export async function changeEngagementState(tx: EbTransaction, actor: EbPrincipal, expected: { expectedRevision: number; expectedControlRevision: number; ownerHost: string; managerEpoch: number; recoveryIncarnation: string }, status: "running" | "paused", operation: string): Promise<{ revision: number; controlRevision: number }> {
  const store = transactionStore(tx), product = await productEngagement(store, tx.sql, actor.engagementId);
  const control = await requireControl(tx.sql, actor.engagementId);
  if (control.owner_host !== expected.ownerHost || control.manager_epoch !== expected.managerEpoch || control.recovery_incarnation !== expected.recoveryIncarnation || product.revision !== expected.expectedRevision || control.revision !== expected.expectedControlRevision) throw new DomainError("stale_version", "当前项目归属或双控制修订已经过期");
  const record = (await store.get(actor.engagementId))!;
  if (!product.active || record.sealed || ["sealing", "published", "closed", "archived"].includes(product.status)) throw new DomainError("conflict", "控制仅允许当前活动且未封存的项目");
  const changed = product.status !== status;
  if (changed) {
    if (!Number.isSafeInteger(product.revision + 1) || !Number.isSafeInteger(control.revision + 1)) throw new DomainError("conflict", "控制修订已经超出安全整数范围");
    const metadata = structuredClone(record.eb_workbench) as unknown as EngagementMetadata;
    metadata.status = status === "running" ? "ready" : "paused";
    metadata.revision++;
    await updateEngagement(store, record, metadata, operation, actor.id);
    const updated = await tx.sql.run("UPDATE eb_engagement_control SET revision=revision+1 WHERE engagement_id=? AND revision=? AND manager_epoch=? AND recovery_incarnation=? AND owner_host=?", actor.engagementId, control.revision, control.manager_epoch, control.recovery_incarnation, control.owner_host);
    if (updated.changes !== 1) throw new DomainError("stale_version", "控制修订 CAS 失败");
  }
  return { revision: product.revision + Number(changed), controlRevision: control.revision + Number(changed) };
}
