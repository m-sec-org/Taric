import { createHmac, timingSafeEqual } from "node:crypto";
import type { EbPrincipal, JsonObject } from "@taric/schemas";
import { uuidv7 } from "../identity.js";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import { canonicalJson } from "./digest.js";

export type RecoverySnapshot = { snapshot_id: string; engagement_id: string; principal_id: string; manager_epoch: number; recovery_incarnation: string; read_seq: number; control_revision: number; completed: number };
export function encodeCursor(body: JsonObject, config: EzBuddyConfiguration): string {
  const signature = createHmac("sha256", config.reconciliationKey).update(canonicalJson(body)).digest("hex");
  return Buffer.from(JSON.stringify({ ...body, signature })).toString("base64url");
}
export function decodeCursor(value: string, operation: string, principal: EbPrincipal, config: EzBuddyConfiguration): JsonObject {
  try {
    const raw = Buffer.from(value, "base64url");
    if (raw.toString("base64url") !== value) throw new Error();
    const { signature, ...body } = JSON.parse(raw.toString("utf8"));
    if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) throw new Error();
    const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson(body)).digest();
    const supplied = Buffer.from(signature, "hex");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected) || body.operation !== operation || body.engagementId !== principal.engagementId || body.principalId !== principal.id || body.principalRole !== principal.role || !Number.isSafeInteger(body.readSeq) || body.readSeq < 0) throw new Error();
    return body;
  } catch { throw new DomainError("invalid_cursor", "查询游标签名、身份、项目或水位无效"); }
}

// 只复制恢复所需引用和状态，不复制输入、正文、文件根或凭证。
const domains = [
  { domain: "job", table: "eb_jobs", id: "job_id", columns: ["job_id", "work_item_id", "kind", "input_digest", "active_run_ref", "next_attempt_at", "result_ref", "status"] },
  { domain: "work_run", table: "work_runs", id: "run_id", columns: ["run_id", "work_item_id", "status", "owner_host", "owner_agent", "generation", "lease_expires_at", "checkpoint_id", "read_seq"], body: ["attempt_ref", "task_session_ref", "eb_manager_epoch", "eb_recovery_incarnation"] },
  { domain: "attempt", table: "attempts", id: "attempt_id", columns: ["attempt_id", "run_id", "work_item_id", "status", "generation", "owner_host", "owner_agent", "lease_expires_at"], body: ["task_session_ref", "eb_manager_epoch", "eb_recovery_incarnation"] },
  { domain: "effect", table: "eb_runtime_effects", id: "effect_id", columns: ["effect_id", "assignment_id", "run_id", "attempt_id", "fence_body", "kind", "status", "manager_epoch", "request_revision", "identity_body", "identity_hash", "claim_ref", "claim_epoch", "claim_recovery_incarnation", "claim_host", "claim_expires_at", "receipt_ref"] },
  { domain: "action", table: "action_intents", id: "action_id", columns: ["action_id", "run_id", "generation", "status", "updated_at"], where: "run_id IN (SELECT run_id FROM work_runs WHERE engagement_id=?)" },
  { domain: "delivery", table: "eb_recovery_deliveries", id: "delivery_id", columns: ["delivery_id", "recovery_ref"] },
  { domain: "publication", table: "artifact_publications", id: "upload_id", columns: ["upload_id", "session_id", "content_ref", "phase"] },
  { domain: "session", table: "artifact_sessions", id: "session_id", columns: ["session_id", "mode", "work_run_id", "attempt_id", "generation", "owner_host"] },
  { domain: "history", table: "eb_history_heads", id: "session_id", columns: ["session_id", "branch_id", "sequence", "head_hash"] },
  { domain: "context", table: "eb_context_heads", id: "session_id", columns: ["session_id", "revision"] },
] as const;

const MAX_RETAINED_RECOVERY_SNAPSHOTS = 8;

export async function createRecoverySnapshot(tx: EbTransaction, principal: EbPrincipal, control: EbControlRow): Promise<RecoverySnapshot> {
  const readSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  const snapshot: RecoverySnapshot = { snapshot_id: uuidv7(), engagement_id: principal.engagementId, principal_id: principal.id, manager_epoch: control.manager_epoch, recovery_incarnation: control.recovery_incarnation, read_seq: readSeq, control_revision: control.revision, completed: 0 };
  await tx.sql.run("INSERT INTO eb_manager_recovery_snapshots(snapshot_id,engagement_id,principal_id,manager_epoch,recovery_incarnation,read_seq,control_revision,completed) VALUES(?,?,?,?,?,?,?,0)", snapshot.snapshot_id, snapshot.engagement_id, snapshot.principal_id, snapshot.manager_epoch, snapshot.recovery_incarnation, snapshot.read_seq, snapshot.control_revision);
  for (const domain of domains) {
    const fields = domain.columns.map(column => `'${column}',${column}`);
    if ("body" in domain) for (const key of domain.body) fields.push(`'${key}',json_extract(body,'$.${key}')`);
    await tx.sql.run(`INSERT INTO eb_manager_recovery_items(snapshot_id,domain,item_id,body) SELECT ?,?,${domain.id},json_object(${fields.join(",")}) FROM ${domain.table} WHERE ${"where" in domain ? domain.where : "engagement_id=?"}`, snapshot.snapshot_id, domain.domain, principal.engagementId);
  }
  await tx.sql.run("INSERT INTO eb_manager_recovery_items(snapshot_id,domain,item_id,body) SELECT ?,'planner_schedule',engagement_id,json_object('engagementId',engagement_id,'ownerHost',owner_host,'managerEpoch',manager_epoch,'recoveryIncarnation',recovery_incarnation,'executionGeneration',execution_generation,'leaseUntil',lease_until,'nextTickAt',next_tick_at,'pendingJobId',pending_job_id,'lastTickId',last_tick_id) FROM eb_planner_schedule WHERE engagement_id=?", snapshot.snapshot_id, principal.engagementId);
  // 滚动裁剪历史恢复快照（每项目每主体保留最近 8 份且永不删除已被 eb_manager_recoveries 引用的快照），防止长周期运行导致 SQLite 无限膨胀。
  const stale = await tx.sql.all<{ snapshot_id: string }>(
    `SELECT s.snapshot_id FROM eb_manager_recovery_snapshots s
     WHERE s.engagement_id=? AND s.principal_id=? AND s.snapshot_id<>?
       AND NOT EXISTS (SELECT 1 FROM eb_manager_recoveries r WHERE r.engagement_id=s.engagement_id AND r.snapshot_id=s.snapshot_id)
     ORDER BY s.snapshot_seq DESC LIMIT 100 OFFSET ?`,
    principal.engagementId, principal.id, snapshot.snapshot_id, MAX_RETAINED_RECOVERY_SNAPSHOTS - 1,
  );
  for (const row of stale) {
    await tx.sql.run("DELETE FROM eb_manager_recovery_items WHERE snapshot_id=?", row.snapshot_id);
    await tx.sql.run("DELETE FROM eb_manager_recovery_snapshots WHERE snapshot_id=?", row.snapshot_id);
  }
  return snapshot;
}

export async function currentRecoveryBlockers(tx: EbTransaction, engagementId: string): Promise<string[]> {
  const queries = [
    ["run", "SELECT run_id AS id FROM work_runs WHERE engagement_id=? AND status NOT IN ('completed','failed','cancelled','lost')"],
    ["effect", "SELECT effect_id AS id FROM eb_runtime_effects e WHERE engagement_id=? AND ((kind='stop' AND status<>'applied') OR (kind='launch' AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied')))"],
    ["action", "SELECT a.action_id AS id FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status IN ('unknown','authorized')"],
    ["provider", "SELECT provider_attempt_id AS id FROM eb_provider_requests WHERE engagement_id=? AND status IN ('begun','unknown')"],
    ["delivery", "SELECT delivery_id AS id FROM eb_recovery_deliveries WHERE engagement_id=? AND result_body IS NULL"],
    ["publication", "SELECT upload_id AS id FROM artifact_publications WHERE engagement_id=? AND phase<>'committed'"],
  ];
  const result: string[] = [];
  for (const [domain, sql] of queries) for (const row of await tx.sql.all<{ id: string }>(sql!, engagementId)) result.push(`${domain}:${row.id}`);
  return result.sort();
}
