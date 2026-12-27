import type {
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
import type { JobRow } from "./processing-authorization.js";
import { validateProcessingSources } from "./processing-sources.js";
import { commitJobResult, validateExecution } from "./jobs.js";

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
  if (input.scopeId === "engagement:shared" && input.assignmentId === null) {
    // 跨分派共享看板只读聚合：仅聚合当前项目同一代际内 visibility === "shared" 的脱敏条目，严格隔离私有观察。
    const rows = await tx.sql.all<BoardRow>(
      "SELECT * FROM eb_boards WHERE engagement_id=? AND execution_generation=? ORDER BY scope_id",
      input.engagementId,
      input.executionGeneration,
    );
    const sharedItems: EbBoardItem[] = [];
    const seenIds = new Set<string>();
    let maxRevision = 0;
    let maxWatermark = 0;
    for (const row of rows) {
      if (row.revision > maxRevision) maxRevision = row.revision;
      if (row.processed_watermark > maxWatermark) maxWatermark = row.processed_watermark;
      const items = JSON.parse(row.items) as EbBoardItem[];
      for (const item of items) {
        if (item.visibility === "shared" && !seenIds.has(item.id)) {
          seenIds.add(item.id);
          sharedItems.push(item);
        }
      }
    }
    return {
      engagementId: input.engagementId,
      scopeId: input.scopeId,
      assignmentId: null,
      executionGeneration: input.executionGeneration,
      revision: maxRevision,
      processedWatermark: maxWatermark,
      items: sharedItems.slice(0, 64),
      freshness: "current",
      gapRefs: [],
      tokenizerDigest,
    };
  }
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

async function validateProposal(tx: EbTransaction, input: EbBoardCommitInput, proposal: EbBoardProposal, job: JobRow, frozenSources: EbCandidateSourceRef[]): Promise<EbBoardItem[]> {
  const items = applyBoardChanges(JSON.parse((await readBoard(tx, input)).items) as EbBoardItem[], proposal);
  const encoder = new TextEncoder();
  if (items.length > 32 || items.some((item) => encoder.encode(item.text).length > 2048)) throw new DomainError("board_budget_exceeded", "看板条目数或单条字节超限");
  const sources = proposal.changes.flatMap((change) => change.op === "retire" ? change.sourceRefs : change.item.sourceRefs);
  for (const source of sources) {
    if (source.visibility === "assignment_private" && source.assignmentId !== input.assignmentId) throw new DomainError("source_acl_denied", "私有来源不属于当前看板分派");
    if (!frozenSources.some((frozen) => frozen !== null && typeof frozen === "object" && frozen.ref === source.ref && frozen.hash === source.hash && frozen.watermark === source.watermark && frozen.visibility === source.visibility && frozen.assignmentId === source.assignmentId)) throw new DomainError("source_acl_denied", "来源不在看板任务的冻结集合中");
  }
  try {
    await validateProcessingSources(tx, job, sources);
  } catch (error) {
    if (error instanceof DomainError && error.code === "authorization_error") throw new DomainError("source_acl_denied", "看板来源 ACL 或固定批准集合无效");
    throw error;
  }
  for (const change of proposal.changes) {
    if (change.op !== "retire") {
      const item = change.item;
      if (item.visibility === "shared" && item.assignmentId !== null || item.visibility === "assignment_private" && (!item.assignmentId || item.assignmentId !== input.assignmentId)) {
        throw new DomainError("source_acl_denied", "看板条目可见性与归属不一致");
      }
      for (const source of item.sourceRefs) {
        if (item.visibility === "shared" && source.visibility !== "shared") throw new DomainError("source_acl_denied", "共享看板不能引用私有来源");
        if (item.visibility === "assignment_private" && source.visibility === "assignment_private" && source.assignmentId !== item.assignmentId) throw new DomainError("source_acl_denied", "私有看板来源不属于该分工");
      }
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
  const job = await tx.sql.get<JobRow>(
    "SELECT * FROM eb_jobs WHERE engagement_id=? AND work_item_id=?",
    input.engagementId,
    input.fence.workItemId,
  );
  if (!job) throw new DomainError("job_not_found", "看板任务不存在");
  if (job.kind !== "board") throw new DomainError("authorization_error", "看板只能由固定看板任务提交");
  const executionInput = JSON.parse(job.input_body) as JsonObject;
  if (digest(executionInput) !== input.inputDigest) throw new DomainError("stale_version", "看板输入摘要与任务不符");
  const fields = ["engagementId", "scopeId", "assignmentId", "executionGeneration", "baseRevision", "assignmentRevision", "eventFrom", "eventThrough"] as const;
  if (fields.some((field) => executionInput[field] !== input[field]) || !Array.isArray(executionInput.sourceRefs)) throw new DomainError("authorization_error", "看板提交与任务冻结范围或事件窗口不符");
  const execution = { jobId: job.job_id, workItemId: job.work_item_id, kind: "board" as const, fence: input.fence, input: executionInput };
  await validateExecution(tx, principal, execution);
  const items = await validateProposal(tx, input, input.proposal, job, executionInput.sourceRefs as unknown as EbCandidateSourceRef[]);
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
    "INSERT INTO eb_board_versions(engagement_id,scope_id,revision,input_digest,body) VALUES(?,?,?,?,?)",
    input.engagementId,
    input.scopeId,
    next.revision,
    input.inputDigest,
    JSON.stringify(next),
  );
  await tx.sql.run(
    "INSERT INTO eb_board_operations(engagement_id,scope_id,request_id,payload_hash,body) VALUES(?,?,?,?,?)",
    input.engagementId,
    input.scopeId,
    input.requestId,
    digest(input as unknown as JsonObject),
    JSON.stringify(next),
  );
  await commitJobResult(tx, principal, execution, next as unknown as JsonObject);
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
