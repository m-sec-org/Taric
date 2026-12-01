import { currentRecoveryBlockers } from "./manager-snapshot.js";
import { assertWorkbenchActive } from "./engagement.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import { EZ_BUDDY_LIFECYCLE_VERSION } from "@taric/schemas";
import type { EbPrincipal, EbAuthorityActivateRequest, EbAuthorityReadyRequest, EbAuthorityResult, JsonValue } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import { canonicalJson, digest } from "./digest.js";

export function trustedEzBuddyConfiguration(config?: EzBuddyConfiguration): EzBuddyConfiguration | undefined {
  if (!config) return undefined;
  if (!config.approvalVersion?.trim() || !config.reconciliationKey || config.reconciliationKey.byteLength < 32 || !config.approvedBuildDigests.every((value) => /^sha256:[a-f0-9]{64}$/.test(value))) throw new DomainError("validation_error", "生命周期可信配置无效");
  if (config.approvedQaReviewerIds && (config.approvedQaReviewerIds.some(id => typeof id !== "string" || !id.trim()) || new Set(config.approvedQaReviewerIds).size !== config.approvedQaReviewerIds.length)) throw new DomainError("validation_error", "可信QA审核身份必须非空且不重复");
  if (config.legacyAuditCursorKeyRoot !== undefined && (typeof config.legacyAuditCursorKeyRoot !== "string" || !config.legacyAuditCursorKeyRoot.trim())) throw new DomainError("validation_error", "迁移审计游标目录无效");
  return { approvedBuildDigests: Object.freeze([...config.approvedBuildDigests]), approvalVersion: config.approvalVersion, reconciliationKey: Uint8Array.from(config.reconciliationKey), legacyAuditCursorKeyRoot: config.legacyAuditCursorKeyRoot, approvedProviders: Object.freeze((config.approvedProviders ?? []).map((provider) => ({ ...provider, rates: { ...provider.rates } }))), approvedQaReviewerIds: Object.freeze([...(config.approvedQaReviewerIds ?? [])]) };
}
function approved(config: EzBuddyConfiguration | undefined, build: string, approvalVersion?: string): asserts config is EzBuddyConfiguration {
  if (!config || !config.approvedBuildDigests.includes(build) || (approvalVersion !== undefined && approvalVersion !== config.approvalVersion)) throw new DomainError("unapproved_build", "构建未获当前部署批准");
}
function result(row: EbControlRow): EbAuthorityResult {
  return { managerEpoch: row.manager_epoch, revision: row.revision, executionGeneration: row.execution_generation };
}
async function retry(tx: EbTransaction, principal: EbPrincipal, operation: string, request: EbAuthorityActivateRequest | EbAuthorityReadyRequest): Promise<EbAuthorityResult | undefined> {
  const previous = await tx.sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT * FROM eb_authority_requests WHERE engagement_id=? AND request_id=?", request.engagementId, request.requestId);
  if (!previous) return undefined;
  if (previous.operation !== operation || previous.principal !== principal.id || previous.request_hash !== digest(request)) throw new DomainError("idempotency_conflict", "请求号已绑定其他操作、身份或输入");
  return JSON.parse(previous.result) as EbAuthorityResult;
}
async function remember(tx: EbTransaction, principal: EbPrincipal, operation: string, request: EbAuthorityActivateRequest | EbAuthorityReadyRequest, output: EbAuthorityResult): Promise<EbAuthorityResult> {
  await tx.sql.run("INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)", request.engagementId, request.requestId, operation, principal.id, digest(request), JSON.stringify(output));
  return output;
}
async function activeEngagement(tx: EbTransaction, engagementId: string): Promise<void> {
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=? AND kind='engagement'", engagementId, engagementId);
  const engagement = row ? JSON.parse(row.body) as Record<string, unknown> : undefined;
  if (!engagement || engagement.status !== "active" || engagement.sealed === true) throw new DomainError("conflict", "项目未激活或已经封板");
  await assertWorkbenchActive(tx.sql, engagement);
}
export async function activateAuthority(tx: EbTransaction, principal: EbPrincipal, request: EbAuthorityActivateRequest, config?: EzBuddyConfiguration): Promise<EbAuthorityResult> {
  const original = await retry(tx, principal, "eb.authority.activate", request);
  if (original) return original;
  approved(config, request.approvedBuildDigest);
  await activeEngagement(tx, request.engagementId);
  const current = await tx.sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", request.engagementId);
  if ((current?.revision ?? 0) !== request.expectedRevision) throw new DomainError("stale_version", "激活修订已过期");
  if (current && current.owner_host !== principal.id) throw new DomainError("authorization_error", "控制器属于其他主机");
  if (!current) await tx.sql.run("INSERT INTO eb_engagement_control(engagement_id,revision,launch_gate,execution_generation,manager_epoch,supervisor_incarnation,recovery_incarnation,owner_host,approved_build_digest,approval_version) VALUES(?,0,'closed',0,0,'','',?,?,?)", request.engagementId, principal.id, request.approvedBuildDigest, config.approvalVersion);
  const changed = await tx.sql.run("UPDATE eb_engagement_control SET revision=revision+1, manager_epoch=manager_epoch+1, supervisor_incarnation=?, recovery_incarnation=?, launch_gate='closed', approved_build_digest=?, approval_version=?, reconciliation_receipt=NULL WHERE engagement_id=? AND revision=? AND owner_host=?", request.supervisorIncarnation, request.recoveryIncarnation, request.approvedBuildDigest, config.approvalVersion, request.engagementId, request.expectedRevision, principal.id);
  if (changed.changes !== 1) throw new DomainError("stale_version", "激活修订已过期");
  return remember(tx, principal, "eb.authority.activate", request, result((await tx.sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", request.engagementId))!));
}
export async function readyAuthority(tx: EbTransaction, principal: EbPrincipal, request: EbAuthorityReadyRequest, config?: EzBuddyConfiguration): Promise<EbAuthorityResult> {
  const original = await retry(tx, principal, "eb.authority.ready", request);
  if (original) return original;
  const row = await tx.sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", request.engagementId);
  if (!row || row.manager_epoch !== request.managerEpoch || row.revision !== request.expectedRevision) throw new DomainError("stale_version", "盘点对应的激活修订已过期");
  if (row.owner_host !== principal.id) throw new DomainError("authorization_error", "盘点不属于当前主机");
  approved(config, row.approved_build_digest, row.approval_version);
  await activeEngagement(tx, request.engagementId);
  const { signature, ...receipt } = request.reconciliationReceipt;
  const now = Date.parse(await tx.sql.now());
  const observedAt = Date.parse(receipt.observedAt);
  if (!Number.isFinite(observedAt) || observedAt > now || now - observedAt > 30_000 || receipt.supervisorIncarnation !== row.supervisor_incarnation || receipt.unresolvedIds.length > 0) throw new DomainError("invalid_receipt", "监管盘点已过期、归属不符或存在不明资源");
  const context = { protocol: EZ_BUDDY_LIFECYCLE_VERSION, operation: "eb.authority.ready", engagementId: request.engagementId, managerEpoch: request.managerEpoch, expectedRevision: request.expectedRevision, receipt };
  const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson(context as JsonValue)).digest();
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new DomainError("invalid_receipt", "监管盘点签名无效");
  if (await tx.sql.get("SELECT signature FROM eb_reconciliation_receipts WHERE signature=?", signature)) throw new DomainError("invalid_receipt", "监管盘点已被使用");
  const unresolved = await tx.sql.get("SELECT run_id FROM work_runs WHERE engagement_id=? AND status NOT IN ('completed','failed','cancelled','lost') LIMIT 1", request.engagementId);
  const actions = await tx.sql.get("SELECT a.action_id FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status IN ('unknown','authorized') LIMIT 1", request.engagementId);
  const effects = await tx.sql.get("SELECT effect_id FROM eb_runtime_effects WHERE engagement_id=? AND ((kind='stop' AND status<>'applied') OR (kind='launch' AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects stop WHERE stop.run_id=eb_runtime_effects.run_id AND stop.attempt_id=eb_runtime_effects.attempt_id AND stop.kind='stop' AND stop.status='applied'))) LIMIT 1", request.engagementId);
  const recoveryBlockers = await currentRecoveryBlockers(tx, request.engagementId);
  const physicalQuarantine = await tx.sql.get("SELECT request_id FROM eb_manager_recoveries WHERE engagement_id=? AND physical_ids<>'[]' LIMIT 1", request.engagementId);
  if (unresolved || actions || effects || recoveryBlockers.length || physicalQuarantine) throw new DomainError("invalid_receipt", "权威记录仍有未清理执行、请求、交付或物理隔离");
  const snapshot = await tx.sql.get<{ completed: number; control_revision: number; read_seq: number }>("SELECT completed,control_revision,read_seq FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=? AND manager_epoch=? AND recovery_incarnation=? ORDER BY snapshot_seq DESC LIMIT 1", request.engagementId, principal.id, request.managerEpoch, row.recovery_incarnation);
  const currentSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  if (!snapshot || snapshot.completed !== 1 || snapshot.control_revision !== row.revision || snapshot.read_seq !== currentSeq) throw new DomainError("invalid_receipt", "当前控制域尚无耗尽且未过期的完整恢复快照");
  await tx.sql.run("INSERT INTO eb_reconciliation_receipts(signature,engagement_id,manager_epoch,revision,receipt,used_at) VALUES(?,?,?,?,?,?)", signature, request.engagementId, request.managerEpoch, request.expectedRevision, JSON.stringify(request.reconciliationReceipt), await tx.sql.now());
  const changed = await tx.sql.run("UPDATE eb_engagement_control SET revision=revision+1, launch_gate='open', reconciliation_receipt=? WHERE engagement_id=? AND revision=? AND manager_epoch=? AND owner_host=? AND launch_gate='closed'", JSON.stringify(request.reconciliationReceipt), request.engagementId, request.expectedRevision, request.managerEpoch, principal.id);
  if (changed.changes !== 1) throw new DomainError("stale_version", "盘点修订已过期或启动门已打开");
  return remember(tx, principal, "eb.authority.ready", request, { managerEpoch: row.manager_epoch, revision: row.revision + 1, executionGeneration: row.execution_generation });
}
