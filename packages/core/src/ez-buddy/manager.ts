import { createHmac, timingSafeEqual } from "node:crypto";
import type { EbPrincipal, EbManagerRecoveryQueryRequest, EbAuditQueryRequest, EbManagerRecoveryCommitRequest, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { EzBuddyConfiguration } from "./types.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { canonicalJson } from "./digest.js";
import { computeRecoveryChangeToken, computeRecoverySnapshotState, createRecoverySnapshot, currentRecoveryBlockers, decodeCursor, encodeCursor, findLatestUnprunedRecoverySnapshot, findReusableRecoverySnapshot, type RecoverySnapshot } from "./manager-snapshot.js";

export async function queryAuthority(tx: EbTransaction, principal: EbPrincipal): Promise<JsonObject> {
  const control = await tx.sql.get<Record<string, unknown>>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (!control) return { source: "authority", found: false, engagementId: principal.engagementId, revision: 0, controlRevision: 0, managerEpoch: 0 };
  return { source: "authority", found: true, engagementId: principal.engagementId, revision: Number(control.revision), controlRevision: Number(control.revision), managerEpoch: Number(control.manager_epoch), launchGate: String(control.launch_gate), executionGeneration: Number(control.execution_generation), supervisorIncarnation: String(control.supervisor_incarnation), recoveryIncarnation: String(control.recovery_incarnation), ownerHost: String(control.owner_host) };
}
export async function queryRecovery(tx: EbTransaction, principal: EbPrincipal, input: EbManagerRecoveryQueryRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  const limit = input.limit ?? 50;
  const narrow = [input.runId, input.attemptId, input.sessionId];
  if (narrow.some(value => value !== undefined) && (input.cursor || narrow.some(value => value === undefined))) throw new DomainError("invalid_cursor", "窄恢复查询必须同时提供当前 Run、Attempt 和 Session 且不能携带游标");
  let snapshot: RecoverySnapshot, domain = "", after = "";
  const narrowParameters: unknown[] = [];
  const narrowClause = input.runId !== undefined && input.attemptId !== undefined && input.sessionId !== undefined
    ? (() => {
        narrowParameters.push(input.runId, input.runId, input.runId, input.attemptId, input.runId, input.attemptId, input.runId, input.sessionId);
        return `((domain='job' AND ${tx.sql.jsonValue("body", "active_run_ref")}=?)
      OR (domain='work_run' AND ${tx.sql.jsonValue("body", "run_id")}=?)
      OR (domain='attempt' AND ${tx.sql.jsonValue("body", "run_id")}=? AND ${tx.sql.jsonValue("body", "attempt_id")}=?)
      OR (domain='effect' AND ${tx.sql.jsonValue("body", "run_id")}=? AND ${tx.sql.jsonValue("body", "attempt_id")}=?)
      OR (domain='action' AND ${tx.sql.jsonValue("body", "run_id")}=?)
      OR (domain IN ('session','history','context') AND ${tx.sql.jsonValue("body", "session_id")}=?))`;
      })()
    : undefined;
  const loadRows = (snapshotId: string) => {
    const clauses = ["snapshot_id=?", "(domain>? OR (domain=? AND item_id>?))"];
    const parameters: unknown[] = [snapshotId, domain, domain, after];
    if (narrowClause) { clauses.push(narrowClause); parameters.push(...narrowParameters); }
    return tx.sql.all<{ domain: string; item_id: string; body: string }>(`SELECT domain,item_id,body FROM eb_manager_recovery_items WHERE ${clauses.join(" AND ")} ORDER BY domain,item_id LIMIT ?`, ...parameters, limit + 1);
  };
  let rows: { domain: string; item_id: string; body: string }[];
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor, "eb.manager.recovery.query", principal, config);
    const saved = await tx.sql.get<RecoverySnapshot>("SELECT * FROM eb_manager_recovery_snapshots WHERE snapshot_id=?", String(cursor.snapshotId));
    if (!saved || saved.items_pruned === 1 || saved.engagement_id !== principal.engagementId || saved.principal_id !== principal.id || saved.manager_epoch !== control.manager_epoch || saved.recovery_incarnation !== control.recovery_incarnation || saved.read_seq !== cursor.readSeq || typeof cursor.domain !== "string" || typeof cursor.after !== "string") throw new DomainError("invalid_cursor", "恢复快照不属于当前控制器或已被裁剪");
    snapshot = saved; domain = cursor.domain; after = cursor.after;
    rows = await loadRows(snapshot.snapshot_id);
  } else if (control.launch_gate === "open") {
    // 稳态（launch_gate='open'）：先走 O(1) change_token 探针；未命中再算 11 域投影指纹；零写放大且不影响冷恢复屏障。
    const changeToken = await computeRecoveryChangeToken(tx.sql, principal.engagementId);
    const latest = await findLatestUnprunedRecoverySnapshot(tx, principal, control);
    if (latest && latest.change_token === changeToken) {
      snapshot = latest;
    } else {
      const state = await computeRecoverySnapshotState(tx, principal, control);
      if (latest && latest.fingerprint === state.fingerprint) {
        await tx.sql.run("UPDATE eb_manager_recovery_snapshots SET change_token=? WHERE snapshot_id=?", changeToken, latest.snapshot_id);
        snapshot = { ...latest, change_token: changeToken };
      } else {
        snapshot = await createRecoverySnapshot(tx, principal, control, state, changeToken);
      }
    }
    rows = await loadRows(snapshot.snapshot_id);
  } else {
    // 冷恢复期（launch_gate='closed'）：严格校验 read_seq === MAX(commit_seq)、control_revision 与单调 completed（0 -> 1）。
    const state = await computeRecoverySnapshotState(tx, principal, control);
    const reusable = await findReusableRecoverySnapshot(tx, principal, control, state);
    if (reusable) {
      const candidateRows = await loadRows(reusable.snapshot_id);
      if (reusable.completed === 0 || candidateRows.length <= limit) {
        snapshot = reusable;
        rows = candidateRows;
      } else {
        const changeToken = await computeRecoveryChangeToken(tx.sql, principal.engagementId);
        snapshot = await createRecoverySnapshot(tx, principal, control, state, changeToken);
        rows = await loadRows(snapshot.snapshot_id);
      }
    } else {
      const changeToken = await computeRecoveryChangeToken(tx.sql, principal.engagementId);
      snapshot = await createRecoverySnapshot(tx, principal, control, state, changeToken);
      rows = await loadRows(snapshot.snapshot_id);
    }
  }
  const selected = rows.slice(0, limit), hasMore = rows.length > limit, last = selected.at(-1);
  if (!hasMore && !narrowClause && snapshot.completed !== 1) await tx.sql.run("UPDATE eb_manager_recovery_snapshots SET completed=1 WHERE snapshot_id=?", snapshot.snapshot_id);
  const cursor = hasMore && last ? encodeCursor({ operation: "eb.manager.recovery.query", engagementId: principal.engagementId, principalId: principal.id, principalRole: principal.role, snapshotId: snapshot.snapshot_id, readSeq: snapshot.read_seq, domain: last.domain, after: last.item_id }, config) : null;
  return { source: "authority", engagementId: principal.engagementId, snapshotId: snapshot.snapshot_id, readSeq: snapshot.read_seq, managerEpoch: snapshot.manager_epoch, stateConsistency: "snapshot", items: selected.map(row => ({ domain: row.domain, record: JSON.parse(row.body) as JsonObject })), hasMore, cursor, completeness: hasMore ? "partial" : "complete" };
}
export async function queryAudit(tx: EbTransaction, principal: EbPrincipal, input: EbAuditQueryRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  let after = input.afterSeq ?? 0, readSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  if (input.cursor) {
    if (input.afterSeq !== undefined) throw new DomainError("invalid_cursor", "审计游标不能同时替换起始水位");
    const cursor = decodeCursor(input.cursor, "eb.audit.query", principal, config);
    if (!Number.isSafeInteger(cursor.after) || Number(cursor.after) < 0 || Number(cursor.after) > Number(cursor.readSeq)) throw new DomainError("invalid_cursor", "审计游标末位无效");
    after = Number(cursor.after); readSeq = Number(cursor.readSeq);
  }
  const limit = input.limit ?? 50;
  const rows = await tx.sql.all<{ commit_seq: number; event_id: string; event_type: string; subject_id: string | null; created_at: string }>(`SELECT e.commit_seq,e.event_id,e.event_type,e.subject_id,e.created_at FROM events e WHERE e.commit_seq>? AND e.commit_seq<=? AND (${tx.sql.jsonValue("e.payload", "engagement_id")}=? OR e.subject_id=? OR EXISTS (SELECT 1 FROM object_refs o WHERE o.id=e.subject_id AND o.engagement_id=?) OR EXISTS (SELECT 1 FROM work_runs w WHERE w.run_id=e.subject_id AND w.engagement_id=?)) ORDER BY e.commit_seq LIMIT ?`, after, readSeq, principal.engagementId, principal.engagementId, principal.engagementId, principal.engagementId, limit + 1);
  const items = rows.slice(0, limit).map(row => ({ seq: Number(row.commit_seq), eventId: row.event_id, eventType: row.event_type, subjectId: row.subject_id, createdAt: row.created_at }));
  const hasMore = rows.length > limit, nextSeq = items.at(-1)?.seq ?? after;
  return { source: "authority", engagementId: principal.engagementId, items, hasMore, nextSeq, readSeq, completeness: hasMore ? "partial" : "complete", cursor: hasMore ? encodeCursor({ operation: "eb.audit.query", engagementId: principal.engagementId, principalId: principal.id, principalRole: principal.role, readSeq, after: nextSeq }, config) : null };
}
export async function commitRecovery(tx: EbTransaction, principal: EbPrincipal, input: EbManagerRecoveryCommitRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.manager.recovery.commit", input as unknown as JsonObject);
  if (prior) { tx.auditSuppressed = true; return prior; }
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  if (control.revision !== input.expectedRevision || control.manager_epoch !== input.managerEpoch || control.recovery_incarnation !== input.recoveryIncarnation) throw new DomainError("stale_version", "恢复控制修订、epoch 或 incarnation 已过期");
  const snapshot = await tx.sql.get<RecoverySnapshot>("SELECT * FROM eb_manager_recovery_snapshots WHERE snapshot_id=?", input.snapshotId);
  if (!snapshot || snapshot.engagement_id !== principal.engagementId || snapshot.principal_id !== principal.id || snapshot.manager_epoch !== control.manager_epoch || snapshot.recovery_incarnation !== control.recovery_incarnation) throw new DomainError("invalid_cursor", "恢复快照归属不符");
  if (snapshot.completed !== 1) throw new DomainError("conflict", "恢复快照尚未耗尽所有页");
  if (snapshot.items_pruned !== 0) throw new DomainError("stale_version", "恢复快照明细已裁剪，请重新拉取最新恢复快照");
  const physicalIds: string[] = [];
  if (input.physicalReceipt) {
    const { signature, ...receipt } = input.physicalReceipt;
    const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-lifecycle/1", operation: "eb.manager.recovery.commit", engagementId: input.engagementId, managerEpoch: input.managerEpoch, expectedRevision: input.expectedRevision, receipt })).digest();
    const supplied = Buffer.from(signature, "hex"), now = Date.parse(await tx.sql.now()), observed = Date.parse(receipt.observedAt);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected) || receipt.supervisorIncarnation !== control.supervisor_incarnation || !Number.isFinite(observed) || observed > now || now - observed > 30000) throw new DomainError("invalid_receipt", "恢复物理盘点签名或时效无效");
    physicalIds.push(...receipt.unresolvedIds);
  }
  const unresolvedIds = [...new Set([...(await currentRecoveryBlockers(tx, principal.engagementId)), ...physicalIds.map(id => `physical:${id}`)])].sort();
  if (!unresolvedIds.length) throw new DomainError("conflict", "没有真实未决记录或签名物理缺口可供隔离");
  const changed = await tx.sql.run("UPDATE eb_engagement_control SET revision=revision+1,launch_gate='closed',reconciliation_receipt=NULL WHERE engagement_id=? AND revision=? AND manager_epoch=? AND owner_host=?", principal.engagementId, input.expectedRevision, input.managerEpoch, principal.id);
  if (changed.changes !== 1) throw new DomainError("stale_version", "恢复提交并发冲突");
  await tx.sql.run("INSERT INTO eb_manager_recoveries(engagement_id,request_id,snapshot_id,manager_epoch,disposition,unresolved_ids,physical_ids) VALUES(?,?,?,?,?,?,?)", principal.engagementId, input.requestId, input.snapshotId, input.managerEpoch, input.disposition, JSON.stringify(unresolvedIds), JSON.stringify(physicalIds));
  tx.auditMetadata = { snapshot_id: input.snapshotId, manager_epoch: input.managerEpoch, disposition: input.disposition, unresolved_ids: unresolvedIds };
  return rememberRequest(tx, principal, "eb.manager.recovery.commit", input as unknown as JsonObject, { accepted: true, disposition: input.disposition, revision: control.revision + 1, unresolvedIds });
}
