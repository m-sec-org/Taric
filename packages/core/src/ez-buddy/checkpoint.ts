import type { EbPrincipal, EbCheckpointCommitRequest, EbCheckpointLatestRequest, JsonObject, JsonValue } from "@taric/schemas";
import type { AuthorityStore } from "../store.js";
import type { EbTransaction } from "./transaction.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";

/** 单份检查点严格上限：64 KiB（canonical JSON 字节）。 */
export const CHECKPOINT_MAX_BYTES = 65_536;
/** 凭据键（归一化后精确匹配）：检查点只允许 credentialRef 等标识引用，绝不携带凭据值。 */
const CHECKPOINT_CREDENTIAL_KEYS = new Set([
  "authorization", "proxyauthorization", "cookie", "setcookie", "password", "passwd", "secret", "clientsecret",
  "token", "accesstoken", "refreshtoken", "sessiontoken", "idtoken", "apikey", "accesskey", "secretkey",
  "privatekey", "credential", "credentials", "credentialvalue", "secretvalue", "bearer", "sessionsecret",
]);
/** 隐藏推理字段：与通用 checkpoint 合同一致的递归禁止集合。 */
const CHECKPOINT_REASONING_KEYS = new Set(["reasoning", "hidden_reasoning", "chain_of_thought", "thoughts", "internal_reasoning", "private_reasoning"]);

function normalizeKey(key: string): string { return key.toLowerCase().replace(/[^a-z0-9]/g, ""); }

function scanForbidden(value: unknown, path: string): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) { for (const [index, item] of value.entries()) scanForbidden(item, `${path}[${index}]`); return; }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (CHECKPOINT_REASONING_KEYS.has(key)) throw new DomainError("validation_error", `checkpoint 禁止隐藏推理字段（hidden reasoning）：${path}.${key}`);
    if (CHECKPOINT_CREDENTIAL_KEYS.has(normalizeKey(key))) throw new DomainError("validation_error", `checkpoint 禁止凭据键（credential key）：${path}.${key}`);
    scanForbidden(item, `${path}.${key}`);
  }
}

/** 宿主侧检查点安全校验：≤64 KiB 且递归拒绝凭据键与隐藏推理字段。 */
export function assertCheckpointPayload(checkpoint: JsonObject): void {
  scanForbidden(checkpoint, "checkpoint");
  const bytes = Buffer.byteLength(canonicalJson(checkpoint), "utf8");
  if (bytes > CHECKPOINT_MAX_BYTES) throw new DomainError("validation_error", `checkpoint 超过 64 KiB 上限（65536 字节，实际 ${bytes}）`);
}

const HOST_BOUND_FIELDS = ["work_item_ref", "work_run_ref", "attempt_ref", "generation", "scope_ref", "scope_version", "scope_revision_ref", "policy_digest", "target_version", "work_item_version", "owner", "lease_expires_at", "task_session_ref"] as const;

/**
 * eb.checkpoint.commit：复用 Core checkpoint.propose 的宿主绑定补齐与 checkpoint.commit
 * （AuthorityStore.commitCheckpoint → checkpoints 表）的持久化合同，叠加 64 KiB 与凭据/推理拒绝。
 */
export async function commitEbCheckpoint(store: AuthorityStore, principal: EbPrincipal, input: EbCheckpointCommitRequest): Promise<JsonObject> {
  if (principal.role !== "host") throw new DomainError("authorization_error", "检查点提交只能由批准宿主代理");
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "检查点提交身份与项目绑定不符");
  assertCheckpointPayload(input.checkpoint);
  const run = await store.getWorkRun(input.runId);
  if (!run || run.engagement_id !== input.engagementId) throw new DomainError("conflict", "检查点引用的 WorkRun 不存在于当前项目");
  for (const field of HOST_BOUND_FIELDS) {
    if (input.checkpoint[field] !== undefined)
      throw new DomainError("validation_error", `checkpoint ${field} 由宿主绑定补齐，调用方不得自行声明`);
  }
  const content: JsonObject = {
    ...input.checkpoint,
    work_item_ref: run.work_item_id as JsonValue,
    work_run_ref: input.runId,
    attempt_ref: run.attempt_ref as JsonValue,
    generation: input.generation,
    target_version: run.target_version as JsonValue,
    work_item_version: run.work_item_version as JsonValue,
    scope_version: run.scope_version as JsonValue,
    owner: run.owner as JsonValue,
    lease_expires_at: run.lease_expires_at as JsonValue,
  };
  if (run.scope_ref !== undefined) content.scope_ref = run.scope_ref as JsonValue;
  if (typeof run.scope_revision_ref === "string") { content.scope_revision_ref = run.scope_revision_ref; content.policy_digest = run.policy_digest as JsonValue; }
  if (typeof run.task_session_ref === "string") content.task_session_ref = run.task_session_ref;
  assertCheckpointPayload(content);
  return await store.commitCheckpoint(input.runId, input.generation, principal.id, content as unknown as Record<string, unknown>) as JsonObject;
}

const SAVED_WRAPPER_FIELDS = new Set(["checkpoint_id", "run_id", "base_read_seq", "checkpoint_digest"]);

export function checkpointContentOf(saved: JsonObject): JsonObject {
  const content: JsonObject = {};
  for (const [key, value] of Object.entries(saved)) if (!SAVED_WRAPPER_FIELDS.has(key)) content[key] = value;
  return content;
}

/** eb.checkpoint.latest：回读 run 最新检查点并复核持久化摘要完整性。 */
export async function latestEbCheckpoint(tx: EbTransaction, principal: EbPrincipal, input: EbCheckpointLatestRequest): Promise<JsonObject> {
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "检查点读取身份与项目绑定不符");
  const run = await tx.sql.get<{ run_id: string; checkpoint_id: string | null }>("SELECT run_id,checkpoint_id FROM work_runs WHERE run_id=? AND engagement_id=?", input.runId, input.engagementId);
  if (!run) throw new DomainError("conflict", "检查点引用的 WorkRun 不存在于当前项目");
  const row = await tx.sql.get<{ checkpoint_id: string; generation: number; body: string; created_at: string }>("SELECT checkpoint_id,generation,body,created_at FROM checkpoints WHERE run_id=? ORDER BY created_at DESC, checkpoint_id DESC LIMIT 1", input.runId);
  if (!row) return { found: false, runId: input.runId, checkpointRef: null, checkpoint: null, digest: null, verified: false };
  const saved = JSON.parse(row.body) as JsonObject;
  const content = checkpointContentOf(saved);
  const recomputed = digest(content);
  return { found: true, runId: input.runId, checkpointRef: row.checkpoint_id, generation: row.generation, checkpoint: content, digest: recomputed, verified: typeof saved.checkpoint_digest === "string" && saved.checkpoint_digest === recomputed, createdAt: row.created_at };
}
