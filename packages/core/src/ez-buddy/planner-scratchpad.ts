import type { EbPrincipal, PlannerArchivedScratchpadEntry, PlannerScratchpadEntry, PlannerScratchpadPayload, PlannerScratchpadQueryRequest, PlannerScratchpadQueryResult, PlannerScratchpadUpdate } from "@taric/schemas";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";
import type { EbTransaction } from "./transaction.js";

/** 便签正文（entries[].text 的 UTF-8 字节之和）的 Authority 上限；超限按给定顺序淘汰最旧条目。 */
export const PLANNER_SCRATCHPAD_MAX_BYTES = 8192;

type ScratchpadRow = { revision: number | bigint; entries: string; archived: string };

const normalize = (entries: readonly PlannerScratchpadEntry[]): PlannerScratchpadEntry[] => entries.map(entry => ({ id: entry.id, text: entry.text }));

/** 按给定顺序保留最新条目至 maxBytes：从最旧一侧确定性淘汰，直到正文总字节不超过上限（单条上限由合同保证不超过 maxBytes）。 */
export function truncatePlannerScratchpadEntries(
  entries: readonly PlannerScratchpadEntry[],
  maxBytes: number = PLANNER_SCRATCHPAD_MAX_BYTES,
): { retained: PlannerScratchpadEntry[]; evicted: PlannerScratchpadEntry[] } {
  const sizes = entries.map(entry => Buffer.byteLength(entry.text, "utf8"));
  let total = sizes.reduce((sum, bytes) => sum + bytes, 0);
  let cursor = 0;
  while (entries.length - cursor > 0 && total > maxBytes) {
    total -= sizes[cursor]!;
    cursor += 1;
  }
  return { retained: normalize(entries.slice(cursor)), evicted: normalize(entries.slice(0, cursor)) };
}

/** 在规划决定事务内应用便签整表更新：域级 CAS 只比对 eb_planner_scratchpads.revision，不触碰 eb_engagement_control.revision；冲突抛 conflict(scratchpad_revision_conflict) 由宿主重规划。 */
export async function applyPlannerScratchpadUpdate(tx: EbTransaction, engagementId: string, update: PlannerScratchpadUpdate): Promise<{ revision: number; archived: PlannerArchivedScratchpadEntry[] }> {
  const seen = new Set<string>();
  for (const entry of update.entries) {
    if (seen.has(entry.id)) throw new DomainError("validation_error", `scratchpad 条目 id 重复：${entry.id}`);
    seen.add(entry.id);
  }
  const current = await tx.sql.get<ScratchpadRow>("SELECT revision, archived FROM eb_planner_scratchpads WHERE engagement_id=?", engagementId);
  const currentRevision = current ? Number(current.revision) : 0;
  if (currentRevision !== update.expectedRevision) {
    throw new DomainError("conflict", `scratchpad_revision_conflict：当前=${currentRevision}，决定=${update.expectedRevision}`);
  }
  const { retained, evicted } = truncatePlannerScratchpadEntries(update.entries);
  const revision = currentRevision + 1;
  if (!Number.isSafeInteger(revision)) throw new DomainError("conflict", "scratchpad 修订已经超出安全整数范围");
  const archivedAt = await tx.sql.now();
  // 被淘汰条目保留 recoveryEntry 作为 12-08 §7.8 恢复入口，不进入快照头与 semanticDigest。
  const newlyArchived: PlannerArchivedScratchpadEntry[] = evicted.map(entry => ({ engagementId, revision, entry, recoveryEntry: `scratchpad-archive:${engagementId}:r${revision}:${entry.id}`, archivedAt }));
  const archived = current ? [...(JSON.parse(current.archived) as PlannerArchivedScratchpadEntry[]), ...newlyArchived] : newlyArchived;
  if (current) {
    const changed = await tx.sql.run("UPDATE eb_planner_scratchpads SET revision=?, entries=?, archived=?, updated_at=? WHERE engagement_id=? AND revision=?", revision, canonicalJson(retained), canonicalJson(archived), archivedAt, engagementId, currentRevision);
    if (changed.changes !== 1) throw new DomainError("conflict", `scratchpad_revision_conflict：便签修订在事务内已变更（期望 ${currentRevision}）`);
  } else {
    await tx.sql.run("INSERT INTO eb_planner_scratchpads(engagement_id,revision,entries,archived,updated_at) VALUES(?,?,?,?,?)", engagementId, revision, canonicalJson(retained), canonicalJson(archived), archivedAt);
  }
  return { revision, archived: newlyArchived };
}

/** 从 Authority 表读取便签并投影为快照头载荷；无行或 revision 0 且无条目时返回 undefined，保持旧快照摘要兼容。 */
export async function readPlannerScratchpadPayload(tx: EbTransaction, engagementId: string): Promise<PlannerScratchpadPayload | undefined> {
  const row = await tx.sql.get<ScratchpadRow>("SELECT revision, entries FROM eb_planner_scratchpads WHERE engagement_id=?", engagementId);
  if (!row) return undefined;
  const revision = Number(row.revision);
  const entries = normalize(JSON.parse(row.entries) as PlannerScratchpadEntry[]);
  if (revision === 0 && entries.length === 0) return undefined;
  return { revision, entries, maxBytes: PLANNER_SCRATCHPAD_MAX_BYTES, digest: digest({ revision, entries }) };
}

export async function queryPlannerScratchpad(tx: EbTransaction, principal: EbPrincipal, request: PlannerScratchpadQueryRequest): Promise<PlannerScratchpadQueryResult> {
  validateContract("plannerScratchpadQueryRequest", request);
  if (principal.role !== "host" || request.engagementId !== principal.engagementId) throw new DomainError("authorization_error", "规划便签只允许同项目批准主机读取");
  tx.auditSuppressed = true;
  const row = await tx.sql.get<ScratchpadRow>("SELECT revision, entries, archived FROM eb_planner_scratchpads WHERE engagement_id=?", request.engagementId);
  if (!row) return { engagementId: request.engagementId, revision: 0, entries: [], archived: [], maxBytes: PLANNER_SCRATCHPAD_MAX_BYTES };
  return {
    engagementId: request.engagementId,
    revision: Number(row.revision),
    entries: normalize(JSON.parse(row.entries) as PlannerScratchpadEntry[]),
    archived: JSON.parse(row.archived) as PlannerArchivedScratchpadEntry[],
    maxBytes: PLANNER_SCRATCHPAD_MAX_BYTES,
  };
}
