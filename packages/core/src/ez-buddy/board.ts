import type {
  EbBoardChange,
  EbBoardCommitInput,
  EbBoardItem,
  EbBoardProposal,
  EbBoardScope,
  EbBoardSnapshot,
  EbCandidateSourceRef,
  EbPrincipal,
  JsonObject,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { digest } from "./digest.js";
import { rememberRequest, priorRequest, requireControl, requireNewExecution } from "./processing-authorization.js";
import { validateArtifactSource, validatePrivateAssignment } from "./source-acl.js";
import { commitJobResult } from "./jobs.js";

export type BoardRow = {
  engagement_id: string;
  scope_id: string;
  assignment_id: string | null;
  execution_generation: number;
  revision: number;
  processed_watermark: number;
  items: string;
  freshness: string;
  gap_refs: string;
  tokenizer_digest: string;
};

const tokenizerDigest = digest({ revision: "board/1", meter: "utf8-bytes" });

export function boardSnapshot(row: BoardRow): EbBoardSnapshot {
  return {
    engagementId: row.engagement_id,
    scopeId: row.scope_id,
    assignmentId: row.assignment_id,
    executionGeneration: row.execution_generation,
    revision: row.revision,
    processedWatermark: row.processed_watermark,
    items: JSON.parse(row.items) as EbBoardItem[],
    freshness: row.freshness as EbBoardSnapshot["freshness"],
    gapRefs: JSON.parse(row.gap_refs) as string[],
    tokenizerDigest: row.tokenizer_digest,
  };
}

async function readBoard(tx: EbTransaction, input: EbBoardScope): Promise<BoardRow> {
  const row = await tx.sql.get<BoardRow>(
    "SELECT * FROM eb_boards WHERE engagement_id=? AND scope_id=?",
    input.engagementId,
    input.scopeId,
  );
  if (!row) throw new DomainError("validation_error", "看板尚未开放");
  return row;
}

async function validateScope(tx: EbTransaction, principal: EbPrincipal, input: EbBoardScope, mode: "read" | "mutate" | "execute" = "read"): Promise<void> {
  const control = mode === "read"
    ? await requireControl(tx.sql, principal.engagementId, principal.id)
    : await requireNewExecution(tx.sql, principal.engagementId, principal.id, mode === "execute");
  if (!control || control.execution_generation !== input.executionGeneration || control.owner_host !== principal.id) {
    throw new DomainError("stale_version", "看板代际或监管主机不一致");
  }
  if (input.assignmentId) {
    const assignment = await tx.sql.get<{ engagement_id: string }>(
      "SELECT engagement_id FROM eb_assignments WHERE assignment_id=?",
      input.assignmentId,
    );
    if (!assignment || assignment.engagement_id !== principal.engagementId) throw new DomainError("authorization_error", "看板分工不属于当前项目");
  }
}

export async function openBoard(tx: EbTransaction, principal: EbPrincipal, input: EbBoardScope): Promise<EbBoardSnapshot> {
  await validateScope(tx, principal, input, "mutate");
  const existing = await tx.sql.get<BoardRow>(
    "SELECT * FROM eb_boards WHERE engagement_id=? AND scope_id=?",
    input.engagementId,
    input.scopeId,
  );
  if (existing) {
    if (existing.assignment_id !== input.assignmentId || existing.execution_generation !== input.executionGeneration) {
      throw new DomainError("board_cas_conflict", "看板归属或代际不能改变");
    }
    return boardSnapshot(existing);
  }
  const created: EbBoardSnapshot = {
    ...input,
    revision: 0,
    processedWatermark: 0,
    items: [],
    freshness: "current",
    gapRefs: [],
    tokenizerDigest,
  };
  await tx.sql.run(
    "INSERT INTO eb_boards(engagement_id,scope_id,assignment_id,execution_generation,revision,processed_watermark,items,freshness,gap_refs,tokenizer_digest) VALUES(?,?,?,?,?,?,?,?,?,?)",
    input.engagementId,
    input.scopeId,
    input.assignmentId,
    input.executionGeneration,
    0,
    0,
    "[]",
    "current",
    "[]",
    tokenizerDigest,
  );
  return created;
}

export async function readBoardSnapshot(tx: EbTransaction, principal: EbPrincipal, input: EbBoardScope): Promise<EbBoardSnapshot> {
  await validateScope(tx, principal, input);
  const row = await readBoard(tx, input);
  if (!row) throw new DomainError("validation_error", "看板尚未开放");
  if (row.assignment_id !== input.assignmentId) throw new DomainError("source_acl_denied", "看板分工归属不一致");
  return boardSnapshot(row);
}

function applyBoardChanges(items: readonly EbBoardItem[], proposal: EbBoardProposal): EbBoardItem[] {
  const current = new Map(items.map((item) => [item.id, structuredClone(item)]));
  for (const change of proposal.changes) {
    if (change.op === "retire") {
      if (!current.delete(change.itemId)) throw new DomainError("stale_board_item", "看板条目不存在");
      continue;
    }
    const oldIds = change.op === "merge" ? change.itemIds : change.op === "update" ? [change.itemId] : [];
    if (oldIds.some((id) => !current.has(id))) throw new DomainError("stale_board_item", "看板旧条目不存在");
    if (current.has(change.item.id) && !oldIds.includes(change.item.id)) throw new DomainError("duplicate_board_item", "看板新标识冲突");
    if (change.op === "update" && change.item.id !== change.itemId) throw new DomainError("validation_error", "更新条目不能替换标识");
    if (change.op === "merge" && oldIds.some((id) => !change.item.supersedes.includes(id))) throw new DomainError("missing_supersession", "合并条目缺少替代关系");
    for (const id of oldIds) current.delete(id);
    current.set(change.item.id, structuredClone(change.item));
  }
  return [...current.values()].sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

async function validateBoardSource(tx: EbTransaction, engagementId: string, source: EbCandidateSourceRef): Promise<void> {
  try {
    const catalog = await validateArtifactSource(tx, engagementId, source);
    if (source.visibility === "assignment_private") await validatePrivateAssignment(tx, engagementId, source.assignmentId!, catalog);
  } catch (error) {
    if (error instanceof DomainError && error.code === "authorization_error") throw new DomainError("source_acl_denied", "看板来源 ACL 无效");
    throw error;
  }
}

async function validateProposal(tx: EbTransaction, input: EbBoardCommitInput, proposal: EbBoardProposal): Promise<EbBoardItem[]> {
  const items = applyBoardChanges(JSON.parse((await readBoard(tx, input)).items) as EbBoardItem[], proposal);
  const encoder = new TextEncoder();
  if (items.length > 32 || items.some((item) => encoder.encode(item.text).length > 2048)) throw new DomainError("board_budget_exceeded", "看板条目数或单条字节超限");
  for (const change of proposal.changes) {
    if (change.op !== "retire") {
      const item = change.item;
      if (item.visibility === "shared" && item.assignmentId !== null || item.visibility === "assignment_private" && !item.assignmentId) {
        throw new DomainError("source_acl_denied", "看板条目可见性与归属不一致");
      }
      for (const source of item.sourceRefs) {
        await validateBoardSource(tx, input.engagementId, source);
        if (item.visibility === "shared" && source.visibility !== "shared") throw new DomainError("source_acl_denied", "共享看板不能引用私有来源");
        if (item.visibility === "assignment_private" && source.visibility === "assignment_private" && source.assignmentId !== item.assignmentId) throw new DomainError("source_acl_denied", "私有看板来源不属于该分工");
      }
    } else {
      for (const source of change.sourceRefs) await validateBoardSource(tx, input.engagementId, source);
    }
  }
  return items;
}

export async function commitBoard(tx: EbTransaction, principal: EbPrincipal, input: EbBoardCommitInput): Promise<EbBoardSnapshot> {
  const prior = await priorRequest(tx, principal, "eb.board.patch", input as unknown as JsonObject);
  if (prior) return prior as unknown as EbBoardSnapshot;
  await validateScope(tx, principal, input, "execute");
  const row = await readBoard(tx, input);
  if (!row) throw new DomainError("validation_error", "看板尚未开放");
  if (row.assignment_id !== input.assignmentId || row.execution_generation !== input.executionGeneration) throw new DomainError("source_acl_denied", "看板归属不一致");
  if (input.baseRevision !== row.revision) throw new DomainError("board_cas_conflict", "看板 base revision 已过期");
  if (!Number.isSafeInteger(input.assignmentRevision) || input.assignmentRevision < 1 || input.eventFrom < 1 || input.eventThrough < input.eventFrom || input.eventFrom <= row.processed_watermark) {
    throw new DomainError("validation_error", "看板事件窗口无效");
  }
  if (input.assignmentId) {
    const assignment = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", input.engagementId, input.assignmentId);
    if (!assignment || assignment.revision !== input.assignmentRevision) throw new DomainError("stale_version", "看板分工 revision 已过期");
  }
  const items = await validateProposal(tx, input, input.proposal);
  const next: EbBoardSnapshot = {
    ...input,
    revision: row.revision + 1,
    processedWatermark: input.eventThrough,
    items,
    freshness: "current",
    gapRefs: [],
    tokenizerDigest,
  };
  await tx.sql.run(
    "INSERT INTO eb_board_versions VALUES(?,?,?,?,?)",
    input.engagementId,
    input.scopeId,
    next.revision,
    input.inputDigest,
    JSON.stringify(next),
  );
  await tx.sql.run(
    "INSERT INTO eb_board_operations VALUES(?,?,?,?,?)",
    input.engagementId,
    input.scopeId,
    input.requestId,
    digest(input as unknown as JsonObject),
    JSON.stringify(next),
  );
  const job = await tx.sql.get<{ job_id: string; work_item_id: string; kind: string; input_body: string }>(
    "SELECT job_id,work_item_id,kind,input_body FROM eb_jobs WHERE engagement_id=? AND work_item_id=?",
    input.engagementId,
    input.fence.workItemId,
  );
  if (!job) throw new DomainError("job_not_found", "看板任务不存在");
  const executionInput = JSON.parse(job.input_body) as JsonObject;
  if (digest(executionInput) !== input.inputDigest) throw new DomainError("stale_version", "看板输入摘要与任务不符");
  await commitJobResult(tx, principal, {
    jobId: job.job_id,
    workItemId: job.work_item_id,
    kind: job.kind as "board",
    fence: input.fence,
    input: executionInput,
  }, next as unknown as JsonObject);
  await tx.sql.run(
    "UPDATE eb_boards SET revision=?,processed_watermark=?,items=?,freshness='current',gap_refs='[]',tokenizer_digest=? WHERE engagement_id=? AND scope_id=? AND revision=?",
    next.revision,
    next.processedWatermark,
    JSON.stringify(items),
    tokenizerDigest,
    input.engagementId,
    input.scopeId,
    row.revision,
  );
  return rememberRequest(tx, principal, "eb.board.patch", input as unknown as JsonObject, next as unknown as JsonObject) as unknown as EbBoardSnapshot;
}
