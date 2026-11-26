import type { AuthoritySqlDriver } from "../sql-driver.js";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { ArchiveEngagementInput, ArchiveBusinessInput, EngagementRecord, EbPrincipal, EngagementMetadata, JsonValue } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import { engagementSlot, productEngagement, updateEngagement } from "./engagement.js";

export async function archiveEngagement(tx: EbTransaction, actor: EbPrincipal, input: ArchiveEngagementInput, config?: EzBuddyConfiguration) {
 const { archiveReceipt: _receipt, ...request } = input;
 const original = await queryArchiveReceipt(tx.sql, actor.id, request);
 if (original.engagement) return original.engagement;
 const store = transactionStore(tx), product = await productEngagement(store, tx.sql, actor.engagementId);
 const control = await tx.sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", actor.engagementId);
 if (product.revision !== input.expectedRevision || !control || control.manager_epoch !== input.managerEpoch) throw new DomainError("stale_version", "归档项目修订或监管代际已过期");
 if (!product.active || product.status === "archived") throw new DomainError("conflict", "只有当前活动项目可以归档");
 const { signature, ...receipt } = input.archiveReceipt;
 const observed = Date.parse(receipt.observedAt), now = Date.parse(await tx.sql.now());
 if (!receipt.physicalComplete || !receipt.spoolComplete || receipt.unresolvedIds.length || receipt.pendingDeliveryIds.length) throw new DomainError("engagement_not_quiescent", "物理资源或持久 spool 仍有未决项");
 if (!config || !Number.isFinite(observed) || observed > now || now-observed > 30000 || receipt.supervisorIncarnation !== control.supervisor_incarnation) throw new DomainError("invalid_receipt", "归档证明来源不符或已经过期");
 const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-engagement-archive/1", operation: "eb.engagement.archive", request, receipt } as unknown as JsonValue)).digest();
 const supplied = Buffer.from(signature, "hex");
 if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new DomainError("invalid_receipt", "归档专用盘点签名无效");
 if (await tx.sql.get("SELECT receipt_id FROM eb_archive_receipts WHERE receipt_id=?", receipt.receiptId)) throw new DomainError("invalid_receipt", "归档证明已经消费");
 const queries = [
  "SELECT run_id FROM work_runs WHERE engagement_id=? AND status NOT IN ('completed','failed','cancelled','lost') LIMIT 1",
  "SELECT job_id FROM eb_jobs WHERE engagement_id=? AND (active_run_ref IS NOT NULL OR status<>'completed') LIMIT 1",
  "SELECT a.action_id FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status IN ('authorized','unknown') LIMIT 1",
  "SELECT effect_id FROM eb_runtime_effects WHERE engagement_id=? AND ((kind='stop' AND status<>'applied') OR (kind='launch' AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects stop WHERE stop.run_id=eb_runtime_effects.run_id AND stop.attempt_id=eb_runtime_effects.attempt_id AND stop.kind='stop' AND stop.status='applied'))) LIMIT 1",
  "SELECT delivery_id FROM eb_recovery_deliveries WHERE engagement_id=? AND result_body IS NULL LIMIT 1",
  "SELECT upload_id FROM artifact_publications WHERE engagement_id=? AND phase<>'committed' LIMIT 1",
  "SELECT provider_attempt_id FROM eb_provider_requests WHERE engagement_id=? AND status IN ('begun','unknown') LIMIT 1",
 ];
 for (const query of queries) if (await tx.sql.get(query, actor.engagementId)) throw new DomainError("engagement_not_quiescent", "权威存在未结束执行、交付或副作用");
 const record = (await store.get(actor.engagementId))!;
 if (record.eb_final_report_ref !== undefined) {
  const report = await store.get(String(record.eb_final_report_ref));
  if (!report || report.engagement_id !== actor.engagementId || report.kind !== "final_report" || report.publication_status !== "published") throw new DomainError("engagement_not_quiescent", "正式报告尚未发布或引用无法验证");
 }
 const metadata = structuredClone(record.eb_workbench) as unknown as EngagementMetadata;
 metadata.status = "archived"; metadata.revision++;
 await updateEngagement(store, { ...record, status: "archived", recall_excluded: true }, metadata, "eb.engagement.archive", actor.id);
 await tx.sql.run("UPDATE eb_engagement_control SET launch_gate='closed',manager_epoch=manager_epoch+1,execution_generation=execution_generation+1,revision=revision+1 WHERE engagement_id=?", actor.engagementId);
 const slot = await engagementSlot(tx.sql);
 const changed = await tx.sql.run("UPDATE eb_active_engagement SET active_engagement_id=NULL,revision=revision+1 WHERE singleton=1 AND active_engagement_id=? AND revision=?", actor.engagementId, slot.slotRevision);
 if (changed.changes !== 1) throw new DomainError("stale_version", "活动槽位在归档时变化");
 await tx.sql.run("INSERT INTO eb_archive_receipts(receipt_id,engagement_id,body) VALUES(?,?,?)", receipt.receiptId, actor.engagementId, JSON.stringify(input));
 const output = await productEngagement(store, tx.sql, actor.engagementId);
 await tx.sql.run("INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)", actor.engagementId, input.requestId, "eb.engagement.archive", actor.id, digest(request), JSON.stringify(output));
 return output;
}

/** 只读取已经提交的业务回执；首次归档的物理证明仍由写入口独立验证。 */
export async function queryArchiveReceipt(sql: AuthoritySqlDriver, actorId: string, request: ArchiveBusinessInput): Promise<{ engagement: EngagementRecord | null }> {
 const previous = await sql.get<{ operation: string; principal: string; request_hash: string; result: string }>("SELECT operation,principal,request_hash,result FROM eb_authority_requests WHERE request_id=? AND (engagement_id=? OR operation='eb.engagement.archive') ORDER BY CASE WHEN engagement_id=? THEN 0 ELSE 1 END LIMIT 1", request.requestId, request.engagementId, request.engagementId);
 if (!previous) return { engagement: null };
 if (previous.operation !== "eb.engagement.archive") throw new DomainError("idempotency_conflict", "归档请求号已经绑定同项目其他操作");
 if (previous.principal !== actorId) throw new DomainError("authorization_error", "归档回执不属于当前操作员");
 if (previous.request_hash !== digest(request)) throw new DomainError("idempotency_conflict", "归档请求号已经绑定其他业务内容");
 return { engagement: JSON.parse(previous.result) as EngagementRecord };
}
