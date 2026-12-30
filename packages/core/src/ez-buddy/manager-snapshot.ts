import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { EbPrincipal, JsonObject, JsonValue } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { uuidv7 } from "../identity.js";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import { canonicalJson } from "./digest.js";

export type RecoverySnapshot = { snapshot_id: string; engagement_id: string; principal_id: string; manager_epoch: number; recovery_incarnation: string; read_seq: number; control_revision: number; completed: number; fingerprint: string | null; change_token: string | null; items_pruned: number };
export type RecoverySnapshotState = { readSeq: number; fingerprint: string };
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

const PLANNER_SCHEDULE_COLUMNS = ["engagement_id", "owner_host", "manager_epoch", "recovery_incarnation", "execution_generation", "lease_until", "next_tick_at", "pending_job_id", "last_tick_id"] as const;
const MAX_RETAINED_RECOVERY_SNAPSHOTS = 8;

function normalizeScalar(value: unknown): JsonValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "bigint") return String(value);
  return value as JsonValue;
}

function normalizeRow(row: Record<string, unknown> | undefined): JsonObject {
  const out: JsonObject = {};
  if (!row) return out;
  for (const key of Object.keys(row).sort()) out[key] = normalizeScalar(row[key]);
  return out;
}

/** O(1) 轻量变更探针：跨 11 个恢复域聚合计数、状态校验和与最大键（SQLite/PG 双兼容，零全表物化，不含全局 events）。 */
export async function computeRecoveryChangeToken(sql: AuthoritySqlDriver, engagementId: string): Promise<string> {
  const probes: ReadonlyArray<readonly [string, string]> = [
    ["job", "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN status='queued' THEN 1 WHEN status='deferred_queued' THEN 3 WHEN status='running' THEN 7 WHEN status='completed' THEN 15 WHEN status='cancelled' THEN 31 ELSE 63 END),0) AS s, COALESCE(SUM(CASE WHEN active_run_ref IS NOT NULL THEN 1 ELSE 0 END),0) AS a, MAX(job_id) AS m1, MAX(COALESCE(active_run_ref,'')) AS m2, MAX(COALESCE(result_ref,'')) AS m3, MAX(COALESCE(next_attempt_at,'')) AS m4 FROM eb_jobs WHERE engagement_id=?"],
    ["work_run", "SELECT COUNT(*) AS c, COALESCE(SUM(generation),0) AS g, COALESCE(SUM(COALESCE(read_seq,0)),0) AS r, COALESCE(SUM(CASE WHEN status='claimed' THEN 1 WHEN status='running' THEN 3 WHEN status='completed' THEN 7 WHEN status='failed' THEN 15 WHEN status='cancelled' THEN 31 WHEN status='lost' THEN 63 ELSE 127 END),0) AS s, MAX(run_id) AS m1, MAX(COALESCE(lease_expires_at,'')) AS m2, MAX(COALESCE(checkpoint_id,'')) AS m3 FROM work_runs WHERE engagement_id=?"],
    ["attempt", "SELECT COUNT(*) AS c, COALESCE(SUM(generation),0) AS g, COALESCE(SUM(CASE WHEN status='claimed' THEN 1 WHEN status='running' THEN 3 WHEN status='completed' THEN 7 WHEN status='failed' THEN 15 WHEN status='cancelled' THEN 31 ELSE 63 END),0) AS s, MAX(attempt_id) AS m1, MAX(COALESCE(lease_expires_at,'')) AS m2 FROM attempts WHERE engagement_id=?"],
    ["effect", "SELECT COUNT(*) AS c, COALESCE(SUM(request_revision),0) AS r, COALESCE(SUM(CASE WHEN status='requested' THEN 1 WHEN status='applying' THEN 3 WHEN status='applied' THEN 7 WHEN status='unknown' THEN 15 ELSE 31 END),0) AS s, MAX(effect_id) AS m1, MAX(COALESCE(claim_ref,'')) AS m2, MAX(COALESCE(receipt_ref,'')) AS m3, MAX(COALESCE(applied_at,'')) AS m4, MAX(COALESCE(identity_hash,'')) AS m5 FROM eb_runtime_effects WHERE engagement_id=?"],
    ["action", "SELECT COUNT(*) AS c, COALESCE(SUM(generation),0) AS g, COALESCE(SUM(CASE WHEN status='recommended' THEN 1 WHEN status='authorized' THEN 3 WHEN status='executed' THEN 7 WHEN status='denied' THEN 15 WHEN status='unknown' THEN 31 ELSE 63 END),0) AS s, MAX(action_id) AS m1, MAX(COALESCE(updated_at,'')) AS m2 FROM action_intents WHERE run_id IN (SELECT run_id FROM work_runs WHERE engagement_id=?)"],
    ["delivery", "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN recovery_ref IS NOT NULL THEN 1 ELSE 0 END),0) AS r, MAX(delivery_id) AS m1, MAX(COALESCE(recovery_ref,'')) AS m2 FROM eb_recovery_deliveries WHERE engagement_id=?"],
    ["publication", "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN phase='committed' THEN 1 ELSE 0 END),0) AS p, MAX(upload_id) AS m1, MAX(COALESCE(phase,'')) AS m2, MAX(COALESCE(content_ref,'')) AS m3 FROM artifact_publications WHERE engagement_id=?"],
    ["session", "SELECT COUNT(*) AS c, COALESCE(SUM(COALESCE(generation,0)),0) AS g, MAX(session_id) AS m1, MAX(COALESCE(work_run_id,'')) AS m2, MAX(COALESCE(attempt_id,'')) AS m3 FROM artifact_sessions WHERE engagement_id=?"],
    ["history", "SELECT COUNT(*) AS c, COALESCE(SUM(sequence),0) AS s, COALESCE(SUM(revision),0) AS r, MAX(session_id) AS m1, MAX(COALESCE(head_hash,'')) AS m2 FROM eb_history_heads WHERE engagement_id=?"],
    ["context", "SELECT COUNT(*) AS c, COALESCE(SUM(revision),0) AS r, MAX(session_id) AS m1 FROM eb_context_heads WHERE engagement_id=?"],
    ["planner_schedule", "SELECT COUNT(*) AS c, COALESCE(MAX(revision),0) AS r, MAX(COALESCE(next_tick_at,'')) AS m1, MAX(COALESCE(lease_until,'')) AS m2, MAX(COALESCE(pending_job_id,'')) AS m3, MAX(COALESCE(last_tick_id,'')) AS m4 FROM eb_planner_schedule WHERE engagement_id=?"],
  ];
  const hasher = createHash("sha256");
  for (const [name, query] of probes) {
    const row = await sql.get<Record<string, unknown>>(query, engagementId);
    hasher.update(`\n${name}:${canonicalJson(normalizeRow(row))}`);
  }
  return `sha256:${hasher.digest("hex")}`;
}

/** 计算当前 11 域投影的精确只读指纹（不含全局 events.readSeq 与 control.revision，供稳态复用；冷启动门由调用方额外核对 readSeq 与 control_revision）。 */
export async function computeRecoverySnapshotState(tx: EbTransaction, principal: EbPrincipal, control: EbControlRow): Promise<RecoverySnapshotState> {
  const readSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  const hasher = createHash("sha256");
  hasher.update(canonicalJson({
    engagementId: principal.engagementId,
    principalId: principal.id,
    managerEpoch: control.manager_epoch,
    recoveryIncarnation: control.recovery_incarnation,
  }));
  for (const domain of domains) {
    const selectColumns = "body" in domain ? [...domain.columns, "body"] : domain.columns;
    const whereClause = "where" in domain ? domain.where : "engagement_id=?";
    const rows = await tx.sql.all<Record<string, unknown>>(
      `SELECT ${selectColumns.join(",")} FROM ${domain.table} WHERE ${whereClause} ORDER BY ${domain.id}`,
      principal.engagementId,
    );
    hasher.update(`\n${domain.domain}:`);
    for (const row of rows) {
      const projected: JsonObject = {};
      for (const column of domain.columns) projected[column] = normalizeScalar(row[column]);
      if ("body" in domain) {
        const parsed = typeof row.body === "string" ? JSON.parse(row.body) as Record<string, unknown> : {};
        for (const key of domain.body) projected[key] = normalizeScalar(parsed[key]);
      }
      hasher.update(canonicalJson(projected));
    }
  }
  const scheduleRows = await tx.sql.all<Record<string, unknown>>(
    `SELECT ${PLANNER_SCHEDULE_COLUMNS.join(",")} FROM eb_planner_schedule WHERE engagement_id=? ORDER BY engagement_id`,
    principal.engagementId,
  );
  hasher.update("\nplanner_schedule:");
  for (const row of scheduleRows) {
    const projected: JsonObject = {};
    for (const column of PLANNER_SCHEDULE_COLUMNS) projected[column] = normalizeScalar(row[column]);
    hasher.update(canonicalJson(projected));
  }
  return { readSeq, fingerprint: `sha256:${hasher.digest("hex")}` };
}

/** 读取当前控制器最新未裁剪恢复快照（供 launch_gate='open' O(1) change_token 快路径与 fingerprint 慢路径复用）。 */
export async function findLatestUnprunedRecoverySnapshot(tx: EbTransaction, principal: EbPrincipal, control: EbControlRow): Promise<RecoverySnapshot | undefined> {
  return tx.sql.get<RecoverySnapshot>(
    "SELECT * FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=? AND manager_epoch=? AND recovery_incarnation=? AND items_pruned=0 ORDER BY snapshot_seq DESC LIMIT 1",
    principal.engagementId, principal.id, control.manager_epoch, control.recovery_incarnation,
  );
}

/** launch_gate='closed' 冷恢复严格复用：要求控制身份、control_revision、read_seq、未裁剪标记与 11 域精确指纹全部一致。 */
export async function findReusableRecoverySnapshot(tx: EbTransaction, principal: EbPrincipal, control: EbControlRow, state: RecoverySnapshotState): Promise<RecoverySnapshot | undefined> {
  const latest = await tx.sql.get<RecoverySnapshot>(
    "SELECT * FROM eb_manager_recovery_snapshots WHERE engagement_id=? AND principal_id=? ORDER BY snapshot_seq DESC LIMIT 1",
    principal.engagementId, principal.id,
  );
  if (!latest) return undefined;
  if (
    latest.items_pruned !== 0
    || latest.manager_epoch !== control.manager_epoch
    || latest.recovery_incarnation !== control.recovery_incarnation
    || latest.control_revision !== control.revision
    || latest.read_seq !== state.readSeq
    || latest.fingerprint !== state.fingerprint
  ) return undefined;
  return latest;
}

export async function createRecoverySnapshot(tx: EbTransaction, principal: EbPrincipal, control: EbControlRow, precomputed?: RecoverySnapshotState, precomputedChangeToken?: string): Promise<RecoverySnapshot> {
  const state = precomputed ?? await computeRecoverySnapshotState(tx, principal, control);
  const changeToken = precomputedChangeToken ?? await computeRecoveryChangeToken(tx.sql, principal.engagementId);
  const snapshot: RecoverySnapshot = { snapshot_id: uuidv7(), engagement_id: principal.engagementId, principal_id: principal.id, manager_epoch: control.manager_epoch, recovery_incarnation: control.recovery_incarnation, read_seq: state.readSeq, control_revision: control.revision, completed: 0, fingerprint: state.fingerprint, change_token: changeToken, items_pruned: 0 };
  await tx.sql.run("INSERT INTO eb_manager_recovery_snapshots(snapshot_id,engagement_id,principal_id,manager_epoch,recovery_incarnation,read_seq,control_revision,completed,fingerprint,change_token,items_pruned) VALUES(?,?,?,?,?,?,?,0,?,?,0)", snapshot.snapshot_id, snapshot.engagement_id, snapshot.principal_id, snapshot.manager_epoch, snapshot.recovery_incarnation, snapshot.read_seq, snapshot.control_revision, snapshot.fingerprint, snapshot.change_token);
  for (const domain of domains) {
    const fields = domain.columns.map(column => `'${column}',${column}`);
    if ("body" in domain) for (const key of domain.body) fields.push(`'${key}',json_extract(body,'$.${key}')`);
    await tx.sql.run(`INSERT INTO eb_manager_recovery_items(snapshot_id,domain,item_id,body) SELECT ?,?,${domain.id},json_object(${fields.join(",")}) FROM ${domain.table} WHERE ${"where" in domain ? domain.where : "engagement_id=?"}`, snapshot.snapshot_id, domain.domain, principal.engagementId);
  }
  await tx.sql.run("INSERT INTO eb_manager_recovery_items(snapshot_id,domain,item_id,body) SELECT ?,'planner_schedule',engagement_id,json_object('engagementId',engagement_id,'ownerHost',owner_host,'managerEpoch',manager_epoch,'recoveryIncarnation',recovery_incarnation,'executionGeneration',execution_generation,'leaseUntil',lease_until,'nextTickAt',next_tick_at,'pendingJobId',pending_job_id,'lastTickId',last_tick_id) FROM eb_planner_schedule WHERE engagement_id=?", snapshot.snapshot_id, principal.engagementId);
  // 滚动裁剪历史恢复快照（每项目每主体保留最近 8 份）：
  // 1) 未被 eb_manager_recoveries 引用的超限旧快照直接删除明细与头行；
  // 2) 已被 eb_manager_recoveries 引用的超限旧快照仅裁剪明细并置 items_pruned=1（保护外键审计记录同时防止明细滞留）。
  const stale = await tx.sql.all<{ snapshot_id: string; referenced: number }>(
    `SELECT s.snapshot_id,
            CASE WHEN EXISTS (SELECT 1 FROM eb_manager_recoveries r WHERE r.engagement_id=s.engagement_id AND r.snapshot_id=s.snapshot_id) THEN 1 ELSE 0 END AS referenced
     FROM eb_manager_recovery_snapshots s
     WHERE s.engagement_id=? AND s.principal_id=? AND s.snapshot_id<>? AND s.items_pruned=0
     ORDER BY s.snapshot_seq DESC LIMIT 100 OFFSET ?`,
    principal.engagementId, principal.id, snapshot.snapshot_id, MAX_RETAINED_RECOVERY_SNAPSHOTS - 1,
  );
  for (const row of stale) {
    await tx.sql.run("DELETE FROM eb_manager_recovery_items WHERE snapshot_id=?", row.snapshot_id);
    if (row.referenced === 1) {
      await tx.sql.run("UPDATE eb_manager_recovery_snapshots SET items_pruned=1 WHERE snapshot_id=?", row.snapshot_id);
    } else {
      await tx.sql.run("DELETE FROM eb_manager_recovery_snapshots WHERE snapshot_id=?", row.snapshot_id);
    }
  }
  return snapshot;
}

export async function currentRecoveryBlockers(tx: EbTransaction, engagementId: string): Promise<string[]> {
  const queries = [
    ["run", "SELECT run_id AS id FROM work_runs WHERE engagement_id=? AND status NOT IN ('completed','failed','cancelled','lost')"],
    ["effect", "SELECT effect_id AS id FROM eb_runtime_effects e WHERE engagement_id=? AND ((kind='stop' AND status<>'applied') OR (kind='launch' AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied')))"],
    ["action", "SELECT a.action_id AS id FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status IN ('unknown','authorized')"],
    // 已隔离（unknown）的 Provider 请求与 planner-tick 的 unresolvedExecution 同一口径：运行终态且同 (run, attempt) 已有 stop=applied
    // 证明时不再是恢复/封板阻断（请求本身保持隔离不改写）；live 运行上的 unknown 仍然 fail-closed。
    ["provider", `SELECT p.provider_attempt_id AS id FROM eb_provider_requests p WHERE p.engagement_id=? AND p.status IN ('begun','unknown')
      AND NOT (p.status='unknown' AND EXISTS (SELECT 1 FROM work_runs w JOIN eb_runtime_effects s ON s.run_id=w.run_id AND s.attempt_id=p.attempt_id AND s.kind='stop' AND s.status='applied' WHERE w.run_id=p.run_id AND w.status IN ('completed','failed','cancelled','lost')))`],
    ["delivery", "SELECT delivery_id AS id FROM eb_recovery_deliveries WHERE engagement_id=? AND result_body IS NULL"],
    ["publication", "SELECT upload_id AS id FROM artifact_publications WHERE engagement_id=? AND phase<>'committed'"],
  ];
  const result: string[] = [];
  for (const [domain, sql] of queries) for (const row of await tx.sql.all<{ id: string }>(sql!, engagementId)) result.push(`${domain}:${row.id}`);
  return result.sort();
}
