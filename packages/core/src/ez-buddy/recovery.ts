import { EZ_DEFAULT_TENANT_ID } from "../sql-schema.js";
import { tenantSessionRoot } from "../tenant-session-root.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { coreSchema } from "@taric/schemas";
import { schemaValidator } from "../validation.js";
import type { EbPrincipal, EbSpoolProof, EbRecoveryIngestRequest, EbRecoveryCommitRequest, EbRecoveryEntry, EbReportContent, JsonObject } from "@taric/schemas";
import type { EbTransaction } from "./transaction.js";
import type { EzBuddyConfiguration } from "./types.js";
import { currentManager, historicalExecution } from "./effects.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import { canonicalJson, digest } from "./digest.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { acceptRecoveredReport } from "./reports.js";
import { uuidv7 } from "../identity.js";

type RecoverySource = { entry: EbRecoveryEntry; sessionId: string; contentRef: string; catalogHash: string; catalog: JsonObject };
export type RecoveryPreparation = { prior?: JsonObject; sessionId?: string; root?: string; entry?: EbRecoveryEntry; sources?: RecoverySource[] };
const ebReportValidator = schemaValidator.compile({ ...coreSchema, $id: "https://taric.dev/recovery-contract", $ref: "#/$defs/ebReportContent" });
const actionResultValidator = schemaValidator.compile({ ...coreSchema, $id: "https://taric.dev/recovery-action-contract", $ref: "#/$defs/actionHostResultRequest" });
export type VerifiedRecovery = RecoveryPreparation & { bytes: Map<string, Buffer> };
export function recoveryBinding(contentRoot: string, principal: EbPrincipal, request: { managerEpoch: number; recoveryIncarnation: string }): { sessionId: string; root: string } {
  const suffix = digest({ engagementId: principal.engagementId, hostId: principal.id, managerEpoch: request.managerEpoch, recoveryIncarnation: request.recoveryIncarnation }).slice(7);
  // 恢复 spool 会话根同样位于 <contentRoot>/<safeTenant>/<engagementId>/ 之下（artifact.session.bind 断言此前缀）
  return { sessionId: `eb-recovery-${suffix}`, root: tenantSessionRoot(contentRoot, principal.tenantId ?? EZ_DEFAULT_TENANT_ID, principal.engagementId, ".ez-buddy-recovery", suffix) };
}
async function verifySpool(tx: EbTransaction, principal: EbPrincipal, proof: EbSpoolProof, config?: EzBuddyConfiguration): Promise<void> {
  const { signature, ...receipt } = proof;
  if (!config) throw new DomainError("invalid_receipt", "缺少可信监管收件配置");
  const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-spool/1", operation: "eb.spool.receipt", receipt })).digest();
  const supplied = Buffer.from(signature, "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new DomainError("invalid_receipt", "历史收件证明签名无效");
  const { attemptBody, attempt } = await historicalExecution(tx.sql, principal.engagementId, proof.fence);
  const captured = Date.parse(proof.capturedAt), now = Date.parse(await tx.sql.now());
  if (proof.engagementId !== principal.engagementId || proof.sourceRecoveryIncarnation !== attemptBody.eb_recovery_incarnation || proof.supervisorIncarnation !== attemptBody.eb_supervisor_incarnation || !Number.isFinite(captured) || captured > now || captured < Date.parse(String(attemptBody.heartbeat_at)) || captured > Date.parse(attempt.lease_expires_at)) throw new DomainError("invalid_receipt", "历史收件捕获时间或原 incarnation 不符");
  const assignment = await tx.sql.get<{ job_id: string; work_item_id: string }>("SELECT a.job_id,j.work_item_id FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.assignment_id=? AND a.engagement_id=?", proof.assignmentId, principal.engagementId);
  if (!assignment || assignment.work_item_id !== proof.fence.workItemId) throw new DomainError("authorization_error", "恢复来源不属于原分派");
  const sourceSession = String(attemptBody.task_session_ref ?? "");
  const binding = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, sourceSession);
  if (!sourceSession || !binding || binding.mode !== "run-bound" || binding.work_run_id !== proof.fence.runId || binding.attempt_id !== proof.fence.attemptId || binding.generation !== proof.fence.generation || binding.owner_host !== proof.fence.owner) throw new DomainError("authorization_error", "恢复来源缺少精确历史执行会话");
  const ids = new Set<string>();
  for (const entry of proof.entries) {
    if (ids.has(entry.entryId) || entry.sourceSessionId !== sourceSession || entry.kind === "history" && (entry.branchId !== "main" || entry.fromSequence === null || entry.throughSequence === null || entry.fromSequence > entry.throughSequence) || entry.kind !== "history" && (entry.branchId !== null || entry.fromSequence !== null || entry.throughSequence !== null) || (entry.kind === "action_receipt") !== (entry.actionId !== null)) throw new DomainError("validation_error", "恢复条目重复或来源、分支、序号及动作字段不符");
    ids.add(entry.entryId);
    if (entry.kind === "action_receipt") {
      const action = await tx.sql.get<{ body: string; generation: number; run_id: string }>("SELECT * FROM action_intents WHERE action_id=?", entry.actionId);
      const body = action ? JSON.parse(action.body) : undefined;
      if (!action || action.run_id !== proof.fence.runId || action.generation !== proof.fence.generation || body.attempt_ref !== proof.fence.attemptId || body.engagement_id !== principal.engagementId || body.owner?.host_id !== proof.fence.owner) throw new DomainError("authorization_error", "历史动作条目不属于原 Attempt 和主机");
    }
  }
  if (proof.entries.filter((e) => e.kind === "envelope").length !== 1 || proof.entries.filter((e) => e.kind === "report").length !== 1) throw new DomainError("validation_error", "恢复必须包含唯一完整来源和报告原文");
  const delivery = await tx.sql.get<{ proof_hash: string }>("SELECT proof_hash FROM eb_recovery_deliveries WHERE engagement_id=? AND delivery_id=?", principal.engagementId, proof.deliveryId);
  if (delivery && delivery.proof_hash !== digest(proof)) throw new DomainError("idempotency_conflict", "收件号已绑定其他不可变来源");
}
async function rememberDelivery(tx: EbTransaction, proof: EbSpoolProof): Promise<void> {
  await tx.sql.run("INSERT INTO eb_recovery_deliveries(engagement_id,delivery_id,proof_hash,proof_body) VALUES(?,?,?,?) ON CONFLICT(engagement_id,delivery_id) DO NOTHING", proof.engagementId, proof.deliveryId, digest(proof), JSON.stringify(proof));
}
export async function prepareRecoveryIngest(tx: EbTransaction, principal: EbPrincipal, request: EbRecoveryIngestRequest, contentRoot: string, config?: EzBuddyConfiguration): Promise<RecoveryPreparation> {
  const prior = await priorRequest(tx, principal, "eb.recovery.ingest", request);
  if (prior) return { prior };
  await currentManager(tx, principal, request);
  await verifySpool(tx, principal, request.spoolProof, config);
  const entry = request.spoolProof.entries.find((e) => e.entryId === request.entryId);
  if (!entry) throw new DomainError("validation_error", "上传条目不在签名 manifest 中");
  if (request.path.startsWith("/") || request.path.split(/[\\/]+/).includes("..") || request.path.includes("\0")) throw new DomainError("validation_error", "恢复文件必须使用受控根内相对路径");
  return { ...recoveryBinding(contentRoot, principal, request), entry };
}
export async function completeRecoveryIngest(tx: EbTransaction, principal: EbPrincipal, request: EbRecoveryIngestRequest, preparation: RecoveryPreparation, contentRef: string, config?: EzBuddyConfiguration): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.recovery.ingest", request);
  if (prior) return prior;
  await currentManager(tx, principal, request);
  await verifySpool(tx, principal, request.spoolProof, config);
  const row = await tx.sql.get<{ body: string; session_id: string }>("SELECT body,session_id FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, contentRef);
  const catalog = row ? JSON.parse(row.body) as JsonObject : undefined, entry = preparation.entry!;
  if (!catalog || row!.session_id !== preparation.sessionId || catalog.content_hash !== entry.byteHash || catalog.byte_length !== entry.byteLength || catalog.content_status !== "available" || catalog.integrity_status !== "verified") throw new DomainError("conflict", "恢复实际正文与签名长度、摘要或会话不符");
  await rememberDelivery(tx, request.spoolProof);
  const old = await tx.sql.get<{ session_id: string; content_ref: string; byte_hash: string }>("SELECT * FROM eb_recovery_entries WHERE engagement_id=? AND delivery_id=? AND entry_id=?", principal.engagementId, request.spoolProof.deliveryId, entry.entryId);
  if (old && (old.byte_hash !== entry.byteHash || old.session_id !== preparation.sessionId || old.content_ref !== contentRef)) throw new DomainError("idempotency_conflict", "原文条目已绑定不同恢复正文");
  if (!old) await tx.sql.run("INSERT INTO eb_recovery_entries(engagement_id,delivery_id,entry_id,byte_hash,session_id,content_ref,catalog_hash) VALUES(?,?,?,?,?,?,?)", principal.engagementId, request.spoolProof.deliveryId, entry.entryId, entry.byteHash, preparation.sessionId!, contentRef, digest(catalog));
  return rememberRequest(tx, principal, "eb.recovery.ingest", request, { recoverySessionId: preparation.sessionId!, entryId: entry.entryId, contentRef, byteHash: entry.byteHash, byteLength: entry.byteLength });
}
export async function prepareRecoveryCommit(tx: EbTransaction, principal: EbPrincipal, request: EbRecoveryCommitRequest, contentRoot: string, config?: EzBuddyConfiguration): Promise<RecoveryPreparation> {
  const prior = await priorRequest(tx, principal, "eb.recovery.commit", request);
  if (prior) return { prior };
  await currentManager(tx, principal, request);
  await verifySpool(tx, principal, request.spoolProof, config);
  const session = recoveryBinding(contentRoot, principal, request);
  if (request.entries.length !== request.spoolProof.entries.length || new Set(request.entries.map((e) => e.entryId)).size !== request.entries.length) throw new DomainError("validation_error", "提交必须精确包含完整签名原文 manifest");
  const sources: RecoverySource[] = [];
  for (const entry of request.spoolProof.entries) {
    const input = request.entries.find((e) => e.entryId === entry.entryId);
    const stored = await tx.sql.get<{ content_ref: string; session_id: string; catalog_hash: string }>("SELECT * FROM eb_recovery_entries WHERE engagement_id=? AND delivery_id=? AND entry_id=?", principal.engagementId, request.spoolProof.deliveryId, entry.entryId);
    if (!input || !stored || input.recoverySessionId !== session.sessionId || stored.session_id !== input.recoverySessionId || stored.content_ref !== input.contentRef) throw new DomainError("authorization_error", "原文必须来自当前控制器受限恢复会话和同一收件来源");
    const row = await tx.sql.get<{ body: string; session_id: string }>("SELECT body,session_id FROM artifact_catalog WHERE engagement_id=? AND content_ref=?", principal.engagementId, input.contentRef);
    const catalog = row ? JSON.parse(row.body) as JsonObject : undefined;
    if (!catalog || row!.session_id !== session.sessionId || digest(catalog) !== stored.catalog_hash || catalog.content_hash !== entry.byteHash || catalog.byte_length !== entry.byteLength) throw new DomainError("stale_version", "恢复正文目录或精确来源已变化");
    sources.push({ entry, sessionId: session.sessionId, contentRef: input.contentRef, catalogHash: stored.catalog_hash, catalog });
  }
  return { ...session, sources };
}
export async function verifyRecoveryBytes(preparation: RecoveryPreparation, read: (source: RecoverySource, cursor?: string) => Promise<Record<string, unknown>>): Promise<VerifiedRecovery> {
  const bytes = new Map<string, Buffer>();
  for (const source of preparation.sources!) {
    const parts: Buffer[] = [], hash = createHash("sha256");
    let cursor: string | undefined, count = 0;
    do {
      const page = await read(source, cursor), part = Buffer.from(String(page.data), "base64");
      if (page.content_ref !== source.contentRef || page.content_hash !== source.entry.byteHash || page.chunk_verified !== true || page.byte_offset !== count || page.byte_length !== part.length || part.length === 0 && count < source.entry.byteLength) throw new DomainError("conflict", "恢复原文分页不连续或来源摘要不符");
      parts.push(part); count += part.length; hash.update(part);
      if (count > source.entry.byteLength) throw new DomainError("conflict", "恢复原文超过签名长度");
      cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
    } while (cursor);
    if (count !== source.entry.byteLength || `sha256:${hash.digest("hex")}` !== source.entry.byteHash) throw new DomainError("conflict", "恢复原文完整字节摘要不符");
    bytes.set(source.entry.entryId, Buffer.concat(parts));
  }
  return { ...preparation, bytes };
}
function parseJson(bytes: Buffer): JsonObject {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw new DomainError("validation_error", "恢复原文不是合法 UTF-8"); }
  try { const value = JSON.parse(text); if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(); return value as JsonObject; } catch { throw new DomainError("validation_error", "恢复原文不是 JSON 对象"); }
}
export async function commitRecovery(tx: EbTransaction, principal: EbPrincipal, request: EbRecoveryCommitRequest, verified: VerifiedRecovery, contentRoot: string, config?: EzBuddyConfiguration): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.recovery.commit", request);
  if (prior) return prior;
  const prepared = await prepareRecoveryCommit(tx, principal, request, contentRoot, config);
  if (digest(prepared.sources!.map((s) => s.catalogHash)) !== digest(verified.sources!.map((s) => s.catalogHash))) throw new DomainError("stale_version", "全字节核验后恢复目录已变化");
  const proof = request.spoolProof;
  const envelopeEntry = proof.entries.find((e) => e.kind === "envelope")!, reportEntry = proof.entries.find((e) => e.kind === "report")!;
  const envelopeBytes = verified.bytes.get(envelopeEntry.entryId)!, envelope = parseJson(envelopeBytes);
  if (Object.keys(envelope).sort().join(",") !== ["id", "runId", "payloadHash", "body", "supervisorIncarnation", "createdAt"].sort().join(",")) throw new DomainError("validation_error", "完整来源 envelope 必须严格采用六字段合同");
  if (!ebReportValidator(envelope.body)) throw new DomainError("validation_error", "恢复 envelope body 不是严格报告内容");
  const content = envelope.body as unknown as EbReportContent;
  if (envelope.id !== proof.deliveryId || envelope.runId !== proof.fence.runId || envelope.payloadHash !== proof.payloadHash || envelope.supervisorIncarnation !== proof.supervisorIncarnation || envelope.createdAt !== proof.capturedAt || digest(content) !== proof.payloadHash || content.requestId !== proof.reportRequestId || content.engagementId !== principal.engagementId || content.assignmentId !== proof.assignmentId || digest(content.fence) !== digest(proof.fence) || !envelopeBytes.equals(Buffer.from(canonicalJson(envelope))) || !verified.bytes.get(reportEntry.entryId)!.equals(Buffer.from(content.reportBytesBase64, "base64")) || content.historyWatermark.sessionId !== reportEntry.sourceSessionId) throw new DomainError("invalid_receipt", "完整来源、报告原字节与收件 provenance 不符");
  const unresolved = new Set<string>();
  for (const entry of proof.entries.filter((e) => e.kind === "action_receipt")) {
    const receipt = parseJson(verified.bytes.get(entry.entryId)!);
    if (!actionResultValidator(receipt)) throw new DomainError("validation_error", "历史动作结果不是严格原始结果请求");
    const action = await tx.sql.get<{ body: string }>("SELECT body FROM action_intents WHERE action_id=?", entry.actionId);
    const actionBody = JSON.parse(action!.body) as JsonObject;
    if (receipt.action_id !== entry.actionId || receipt.engagement_id !== proof.engagementId || receipt.work_run_id !== proof.fence.runId || receipt.generation !== proof.fence.generation || receipt.mode !== actionBody.mode || receipt.scope_revision_ref !== undefined && receipt.scope_revision_ref !== actionBody.scope_revision_ref || receipt.policy_digest !== undefined && receipt.policy_digest !== actionBody.policy_digest) throw new DomainError("authorization_error", "历史结果原文与原动作身份、模式或范围不符");
    // 保存原始观测，业务动作投影仍保持原状态；结果引用未经字节验证时明确保留缺口。
    unresolved.add(entry.actionId!);
    const source = prepared.sources!.find((s) => s.entry.entryId === entry.entryId)!;
    await tx.sql.run("INSERT INTO eb_historical_action_receipts(engagement_id,action_id,delivery_id,entry_id,fence_body,source_body,content_ref) VALUES(?,?,?,?,?,?,?) ON CONFLICT(engagement_id,delivery_id,entry_id) DO NOTHING", principal.engagementId, entry.actionId!, proof.deliveryId, entry.entryId, JSON.stringify(proof.fence), JSON.stringify({ entry, receipt, status: receipt.status, resultGap: true }), source.contentRef);
  }
  const actions = await tx.sql.all<{ action_id: string }>("SELECT action_id FROM action_intents WHERE run_id=? AND generation=? AND status IN ('unknown','authorized')", proof.fence.runId, proof.fence.generation);
  actions.forEach((a) => unresolved.add(a.action_id));
  const previous = await tx.sql.get<{ payload_hash: string; body: string }>("SELECT payload_hash,body FROM eb_reports WHERE engagement_id=? AND request_id=?", principal.engagementId, proof.reportRequestId);
  let disposition = "historical_material", reportReceipt: JsonObject | null = null;
  if (previous?.payload_hash === proof.payloadHash) {
    const receipt = await tx.sql.get<{ result: string }>("SELECT result FROM eb_authority_requests WHERE engagement_id=? AND request_id=? AND operation='eb.report.accept'", principal.engagementId, proof.reportRequestId);
    if (receipt) { disposition = "already_accepted"; reportReceipt = JSON.parse(receipt.result); }
  } else if (!previous) {
    const result = await acceptRecoveredReport(tx, principal, content, proof.payloadHash, prepared.sources!.find((s) => s.entry.kind === "report")!.contentRef, proof.sourceRecoveryIncarnation);
    if (result) { disposition = "report_accepted"; reportReceipt = result; }
  }
  const existing = await tx.sql.get<{ recovery_ref: string | null; result_body: string | null }>("SELECT recovery_ref,result_body FROM eb_recovery_deliveries WHERE engagement_id=? AND delivery_id=?", principal.engagementId, proof.deliveryId);
  const output: JsonObject = existing?.result_body ? JSON.parse(existing.result_body) : { recoveryRef: uuidv7(), disposition, reportReceipt, unresolvedActionIds: [...unresolved].sort() };
  if (!existing?.result_body) await tx.sql.run("UPDATE eb_recovery_deliveries SET recovery_ref=?,result_body=? WHERE engagement_id=? AND delivery_id=? AND proof_hash=? AND result_body IS NULL", output.recoveryRef, JSON.stringify(output), principal.engagementId, proof.deliveryId, digest(proof));
  tx.auditMetadata = { work_run_id: proof.fence.runId, attempt_id: proof.fence.attemptId, delivery_id: proof.deliveryId, payload_hash: proof.payloadHash, recovery_ref: output.recoveryRef, disposition: output.disposition };
  return rememberRequest(tx, principal, "eb.recovery.commit", request, output);
}
