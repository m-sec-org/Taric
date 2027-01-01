import type {
  EbHypothesisCandidate, EbHypothesisClosure, EbHypothesisItem, EbHypothesisQueryRequest, EbHypothesisQueryResult, EbHypothesisStatus, EbHypothesisSyncRequest, EbHypothesisSyncResult,
  EbPrincipal, JsonObject,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { digest } from "./digest.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { decodeCursor, encodeCursor } from "./manager-snapshot.js";
import type { EzBuddyConfiguration } from "./types.js";

/**
 * 威胁假设状态机（Authority 唯一事实源）：
 * - `untested` --分派物化绑定--> `verifying` --Reviewer 审结--> `confirmed` / `refuted_with_boundary`
 * - 非审终态（stop_* / 隔离 / 执行收口）从 `active_assignment_ids` 释放，没有活动分派的 `verifying` 回到 `untested`
 * - 范围修订推进时，`refuted_with_boundary` 自动重开为 `untested`；`confirmed` 与 `out_of_scope` 不受影响
 * 零写放大：`eb.hypothesis.sync` 只在真实插入 / 更新 / 重开 / 自愈时写请求回执与审计事件。
 */
export const EB_HYPOTHESIS_STATUSES: readonly EbHypothesisStatus[] = ["untested", "verifying", "confirmed", "refuted_with_boundary", "out_of_scope"];
export const MAX_HYPOTHESIS_CANDIDATES = 32;
const TERMINAL_ASSIGNMENT_PHASES = new Set(["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"]);
/** 封板口径的终态（reporting.ts 同样把 manual_review / deadline_exceeded 视为不再执行）：这些分派不再算假设的活动分派。 */
const RELEASED_ASSIGNMENT_PHASES = new Set([...TERMINAL_ASSIGNMENT_PHASES, "manual_review", "deadline_exceeded"]);
const NON_ASSIGNABLE: Partial<Record<EbHypothesisStatus, string>> = { out_of_scope: "范围外假设不得绑定分派验证", confirmed: "已确认的假设不得再次绑定分派验证" };
/** 规划决策可绑定的假设状态（与 Planner systemPrompt 的资格规则一致，由 Authority 强制）。 */
const DISPATCHABLE: ReadonlySet<EbHypothesisStatus> = new Set(["untested", "refuted_with_boundary"]);
const CLOSURE_KEY: Readonly<Record<EbHypothesisStatus, keyof EbHypothesisQueryResult["closure"]>> = {
  untested: "untested", verifying: "verifying", confirmed: "confirmed", refuted_with_boundary: "refutedWithBoundary", out_of_scope: "outOfScope",
};
const SYNC_OPERATION = "eb.hypothesis.sync";
const QUERY_OPERATION = "eb.hypothesis.query";

type HypothesisRow = {
  engagement_id: string; node_id: string; stride_category: string; title: string; status: EbHypothesisStatus; revision: number;
  active_assignment_ids: string; evidence_refs: string; boundary_note: string | null; last_scope_revision: string; updated_at: string;
};
export type HypothesisReviewItem = { itemId: string; verdict: string; evidenceRefs?: string[] };
type Sql = EbTransaction["sql"];
/** 一次状态迁移的目标状态（数组字段由 transition 规范化后落库）。 */
type HypothesisState = {
  status: EbHypothesisStatus; activeAssignmentIds: readonly string[]; evidenceRefs: readonly string[]; boundaryNote: string | null; lastScopeRevision: string;
  strideCategory?: string; title?: string;
};
const stateOf = (row: HypothesisRow): HypothesisState => ({
  status: row.status, activeAssignmentIds: parseIds(row.active_assignment_ids), evidenceRefs: parseIds(row.evidence_refs), boundaryNote: row.boundary_note, lastScopeRevision: row.last_scope_revision,
});

function parseIds(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch { return []; }
}
const uniqueSorted = (values: readonly string[]) => [...new Set(values)].sort();

function item(row: HypothesisRow): EbHypothesisItem {
  return {
    nodeId: row.node_id, strideCategory: row.stride_category, title: row.title, status: row.status, revision: Number(row.revision),
    activeAssignmentIds: parseIds(row.active_assignment_ids), evidenceRefs: parseIds(row.evidence_refs), boundaryNote: row.boundary_note,
    lastScopeRevision: row.last_scope_revision, updatedAt: row.updated_at,
  };
}

async function rowsFor(sql: Sql, engagementId: string, nodeIds: readonly string[]): Promise<HypothesisRow[]> {
  if (!nodeIds.length) return [];
  return sql.all<HypothesisRow>(`SELECT * FROM eb_threat_hypotheses WHERE engagement_id=? AND node_id IN (${nodeIds.map(() => "?").join(",")})`, engagementId, ...nodeIds);
}

/** 单行状态迁移：revision 由 SQL 侧自增，同一事务内的连续迁移不依赖内存中的旧 revision。 */
async function transition(sql: Sql, row: HypothesisRow, next: HypothesisState, now: string): Promise<void> {
  await sql.run(
    "UPDATE eb_threat_hypotheses SET status=?,revision=revision+1,active_assignment_ids=?,evidence_refs=?,boundary_note=?,last_scope_revision=?,updated_at=?,stride_category=?,title=? WHERE engagement_id=? AND node_id=?",
    next.status, JSON.stringify(uniqueSorted(next.activeAssignmentIds)), JSON.stringify(uniqueSorted(next.evidenceRefs)), next.boundaryNote, next.lastScopeRevision, now,
    next.strideCategory ?? row.stride_category, next.title ?? row.title, row.engagement_id, row.node_id,
  );
}

/** 假设收敛计数（全项目按状态），供 Planner 快照 header 与只读查询共用。 */
export async function hypothesisClosureOf(sql: Sql, engagementId: string): Promise<EbHypothesisClosure> {
  const closure: EbHypothesisClosure = { untested: 0, verifying: 0, confirmed: 0, refutedWithBoundary: 0, outOfScope: 0 };
  for (const row of await sql.all<{ status: EbHypothesisStatus; value: number }>("SELECT status,COUNT(*) AS value FROM eb_threat_hypotheses WHERE engagement_id=? GROUP BY status", engagementId)) {
    closure[CLOSURE_KEY[row.status]] = Number(row.value);
  }
  return closure;
}

/** 当前把某分派记为活动分派的 verifying 假设节点（continuation 无条件继承用）。 */
export async function activeHypothesisNodeIdsForAssignment(sql: Sql, engagementId: string, assignmentId: string): Promise<string[]> {
  const rows = await sql.all<HypothesisRow>("SELECT * FROM eb_threat_hypotheses WHERE engagement_id=? AND status='verifying'", engagementId);
  return uniqueSorted(rows.filter(row => parseIds(row.active_assignment_ids).includes(assignmentId)).map(row => row.node_id));
}

/** 规划决策引用的假设必须已知：在派发前拒绝未知节点，而不是等 createAssignment 之后才失败。 */
export async function assertKnownHypothesisNodeIds(sql: Sql, engagementId: string, nodeIds: readonly string[], reject: (message: string) => never): Promise<void> {
  if (!nodeIds.length) return;
  const known = new Set((await rowsFor(sql, engagementId, nodeIds)).map(row => row.node_id));
  const unknown = nodeIds.filter(nodeId => !known.has(nodeId));
  if (unknown.length) reject(`假设不存在或不属于当前项目：${unknown.join("、")}`);
}

/**
 * 在 createAssignment 之前把假设验证注入分派清单：为每个假设追加 `【假设验证 <nodeId>】<title>` 验收项并冻结 hypothesisBriefs，
 * 使作业 input_digest 一次绑定（之后不可变）；返回新清单，不改写入参。
 */
export async function enrichAdaptiveManifestWithHypotheses<T extends { acceptanceCriteria: string[] }>(sql: Sql, engagementId: string, manifest: T, hypothesisNodeIds?: readonly string[]): Promise<T> {
  if (!hypothesisNodeIds?.length) return manifest;
  const nodeIds = uniqueSorted(hypothesisNodeIds);
  const byNode = new Map((await rowsFor(sql, engagementId, nodeIds)).map(row => [row.node_id, row]));
  if (byNode.size !== nodeIds.length) throw new DomainError("conflict", `假设不存在或不属于当前项目：${nodeIds.filter(nodeId => !byNode.has(nodeId)).join("、")}`);
  // 已确认的结论不得被后续决策降级；验证中的假设已有活动分派，不得重复绑定
  const ineligible = nodeIds.filter(nodeId => !DISPATCHABLE.has(byNode.get(nodeId)!.status));
  if (ineligible.length) throw new DomainError("conflict", `假设只能派发 untested 或 refuted_with_boundary 的节点：${ineligible.map(nodeId => `${nodeId}（${byNode.get(nodeId)!.status}）`).join("、")}`);
  const base = manifest.acceptanceCriteria.length;
  const briefs = nodeIds.map((nodeId, index) => {
    const row = byNode.get(nodeId)!;
    return { nodeId, strideCategory: row.stride_category, title: row.title, criterionItemIds: [`criterion:${base + index + 1}`] };
  });
  return {
    ...manifest,
    acceptanceCriteria: [...manifest.acceptanceCriteria, ...briefs.map(brief => `【假设验证 ${brief.nodeId}】${brief.title}`)],
    hypothesisNodeIds: nodeIds,
    hypothesisCriterionItemIds: briefs.map(brief => brief.criterionItemIds[0]!),
    hypothesisBriefs: briefs,
  };
}

/** 分派清单引用的假设必须已由 sync 落在当前项目；验收项 id 必须落在 criterion:1..N 内。 */
export async function assertHypothesisBinding(sql: Sql, engagementId: string, manifest: { acceptanceCriteria: string[]; hypothesisNodeIds?: string[]; hypothesisCriterionItemIds?: string[] }): Promise<void> {
  const nodeIds = manifest.hypothesisNodeIds ?? [];
  if (!nodeIds.length) return;
  const criterionIds = manifest.hypothesisCriterionItemIds ?? [];
  if (criterionIds.some(itemId => !/^criterion:[1-9][0-9]*$/.test(itemId) || Number(itemId.slice("criterion:".length)) > manifest.acceptanceCriteria.length)) throw new DomainError("validation_error", "假设绑定的验收项必须是分派验收标准范围内的 criterion:N");
  const known = new Set((await rowsFor(sql, engagementId, nodeIds)).map(row => row.node_id));
  const unknown = nodeIds.filter(nodeId => !known.has(nodeId));
  if (unknown.length) throw new DomainError("validation_error", `假设不存在或不属于当前项目：${unknown.join("、")}`);
}

/**
 * 分派物化后的假设绑定：分派进入 active_assignment_ids，假设进入 verifying（可重复调用，幂等）。
 * 默认拒绝 confirmed / out_of_scope 与仍在验证中的假设；continuation 以 inherit 继承前身绑定时不拒绝（已确认的节点直接跳过）。
 */
export async function activateHypothesesForMaterializedAssignment(sql: Sql, engagementId: string, assignmentId: string, nodeIds: readonly string[], options: { inherit?: boolean } = {}): Promise<string[]> {
  if (!nodeIds.length) return [];
  const now = await sql.now();
  const rows = await rowsFor(sql, engagementId, nodeIds);
  const byNode = new Map(rows.map(row => [row.node_id, row]));
  const activated: string[] = [];
  for (const nodeId of uniqueSorted(nodeIds)) {
    const row = byNode.get(nodeId);
    if (!row) throw new DomainError("validation_error", `假设不存在或不属于当前项目：${nodeId}`);
    if (NON_ASSIGNABLE[row.status]) {
      if (options.inherit) continue;
      throw new DomainError("conflict", `${nodeId}：${NON_ASSIGNABLE[row.status]}`);
    }
    const actives = parseIds(row.active_assignment_ids);
    if (row.status === "verifying" && !actives.includes(assignmentId) && !options.inherit) throw new DomainError("conflict", `${nodeId}：假设正在另一条分派中验证，不得重复绑定`);
    if (row.status === "verifying" && actives.includes(assignmentId)) continue;
    // 重新验证只保留上一轮的边界说明，证据引用随新一轮作废
    await transition(sql, row, { ...stateOf(row), status: "verifying", activeAssignmentIds: [...actives, assignmentId], evidenceRefs: [] }, now);
    activated.push(nodeId);
  }
  return activated;
}

/**
 * 自愈：活动分派全部不再执行（终态、manual_review、deadline_exceeded 或已不存在）的 verifying 假设回到 untested。
 * 在 sync 与每次新冻结快照创建时调用：宿主按候选集缓存 sync，不能依赖它兜底，否则陈旧的 verifying 会进入 hypothesisClosure。
 */
export async function healStaleVerifyingHypotheses(sql: Sql, engagementId: string, now: string): Promise<string[]> {
  const verifying = await sql.all<HypothesisRow>("SELECT * FROM eb_threat_hypotheses WHERE engagement_id=? AND status='verifying'", engagementId);
  if (!verifying.length) return [];
  const assignmentIds = uniqueSorted(verifying.flatMap(row => parseIds(row.active_assignment_ids)));
  const phases = new Map((await sql.all<{ assignment_id: string; phase: string }>(
    `SELECT assignment_id,phase FROM eb_assignments WHERE engagement_id=?${assignmentIds.length ? ` AND assignment_id IN (${assignmentIds.map(() => "?").join(",")})` : ""}`, engagementId, ...assignmentIds,
  )).map(row => [row.assignment_id, row.phase]));
  const released: string[] = [];
  for (const row of verifying) {
    const actives = parseIds(row.active_assignment_ids);
    // 按分派逐个移除：仍在执行的分派保持绑定，只有全部活动分派都不再执行时假设才回到 untested
    const remaining = actives.filter(id => phases.has(id) && !RELEASED_ASSIGNMENT_PHASES.has(phases.get(id)!));
    if (actives.length && remaining.length === actives.length) continue;
    await transition(sql, row, remaining.length
      ? { ...stateOf(row), activeAssignmentIds: remaining }
      : { ...stateOf(row), status: "untested", activeAssignmentIds: [], evidenceRefs: [], boundaryNote: null }, now);
    released.push(row.node_id);
  }
  return released;
}

/** 非审终态释放：把分派从所有假设的 active_assignment_ids 移除；不再有活动分派的 verifying 假设回到 untested。 */
export async function releaseHypothesisActiveAssignment(sql: Sql, engagementId: string, assignmentId: string): Promise<string[]> {
  const now = await sql.now();
  const rows = await sql.all<HypothesisRow>("SELECT * FROM eb_threat_hypotheses WHERE engagement_id=? AND status='verifying'", engagementId);
  const released: string[] = [];
  for (const row of rows) {
    const actives = parseIds(row.active_assignment_ids);
    if (!actives.includes(assignmentId)) continue;
    const remaining = actives.filter(id => id !== assignmentId);
    await transition(sql, row, remaining.length
      ? { ...stateOf(row), activeAssignmentIds: remaining }
      : { ...stateOf(row), status: "untested", activeAssignmentIds: [], evidenceRefs: [], boundaryNote: null }, now);
    released.push(row.node_id);
  }
  return released;
}

/**
 * Reviewer 审结回写（验收项级确认语义）：清单绑定的验收项全部 verified -> confirmed；
 * 存在 blocked -> refuted_with_boundary 并显式记录边界；其它结论不作结论，仅释放该分派。
 * 只回写当前确实把该分派记为活动分派的假设；写回不递增 eb_engagement_control.revision。
 */
export async function applyHypothesisReviewOutcome(
  sql: Sql, engagementId: string, assignment: { assignmentId: string; scopeRevision: string },
  manifest: { hypothesisNodeIds?: string[]; hypothesisCriterionItemIds?: string[] }, reviewerItems: readonly HypothesisReviewItem[], evidenceRefs: readonly string[],
): Promise<string[]> {
  const nodeIds = manifest.hypothesisNodeIds ?? [];
  if (!nodeIds.length) return [];
  const bound = manifest.hypothesisCriterionItemIds ? reviewerItems.filter(entry => manifest.hypothesisCriterionItemIds!.includes(entry.itemId)) : [...reviewerItems];
  const concluded: string[] = [];
  // 没有任何绑定验收项的审结不作结论，但必须把该分派从活动分派中移除，否则终态分派会滞留在 active_assignment_ids
  if (!bound.length) return await releaseHypothesisActiveAssignment(sql, engagementId, assignment.assignmentId);
  const blocked = bound.filter(entry => entry.verdict === "blocked").map(entry => entry.itemId);
  const confirmed = bound.every(entry => entry.verdict === "verified");
  const evidence = uniqueSorted([...bound.flatMap(entry => entry.evidenceRefs ?? []), ...evidenceRefs]);
  const now = await sql.now();
  for (const row of await rowsFor(sql, engagementId, nodeIds)) {
    const actives = parseIds(row.active_assignment_ids);
    if (!actives.includes(assignment.assignmentId)) continue;
    const remaining = actives.filter(id => id !== assignment.assignmentId);
    if (confirmed) {
      await transition(sql, row, { ...stateOf(row), status: "confirmed", activeAssignmentIds: remaining, evidenceRefs: evidence, boundaryNote: null, lastScopeRevision: assignment.scopeRevision }, now);
    } else if (blocked.length) {
      await transition(sql, row, {
        ...stateOf(row), status: "refuted_with_boundary", activeAssignmentIds: remaining, evidenceRefs: evidence, lastScopeRevision: assignment.scopeRevision,
        boundaryNote: `在分派 ${assignment.assignmentId} 的有界验证内未获确认：验收项 ${blocked.join("、")} 为 blocked；该结论仅适用于本次分派边界，不代表范围外或其它条件下不成立。`,
      }, now);
    } else {
      await transition(sql, row, remaining.length
        ? { ...stateOf(row), activeAssignmentIds: remaining }
        : { ...stateOf(row), status: "untested", activeAssignmentIds: [], evidenceRefs: [], boundaryNote: null }, now);
    }
    concluded.push(row.node_id);
  }
  return concluded;
}

export async function syncHypotheses(tx: EbTransaction, principal: EbPrincipal, input: EbHypothesisSyncRequest): Promise<EbHypothesisSyncResult> {
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "假设同步只允许同项目身份");
  const prior = await priorRequest(tx, principal, SYNC_OPERATION, input as unknown as JsonObject);
  if (prior) { tx.auditSuppressed = true; return prior as unknown as EbHypothesisSyncResult; }
  await requireControl(tx.sql, principal.engagementId, principal.id);
  if (input.candidates.length > MAX_HYPOTHESIS_CANDIDATES) throw new DomainError("validation_error", `单次同步最多 ${MAX_HYPOTHESIS_CANDIDATES} 个候选假设`);
  if (new Set(input.candidates.map(candidate => candidate.nodeId)).size !== input.candidates.length) throw new DomainError("validation_error", "候选假设节点重复");
  if (input.candidates.some(candidate => !candidate.nodeId.trim() || !candidate.strideCategory.trim() || !candidate.title.trim())) throw new DomainError("validation_error", "候选假设必须携带非空节点、STRIDE 类别与标题");
  const now = await tx.sql.now();
  const existing = new Map((await tx.sql.all<HypothesisRow>("SELECT * FROM eb_threat_hypotheses WHERE engagement_id=?", principal.engagementId)).map(row => [row.node_id, row]));
  const changed = { insertedNodeIds: [] as string[], updatedNodeIds: [] as string[], reopenedNodeIds: [] as string[], releasedNodeIds: [] as string[], descopedNodeIds: [] as string[] };
  for (const candidate of [...input.candidates].sort((a, b) => a.nodeId.localeCompare(b.nodeId))) {
    const row = existing.get(candidate.nodeId);
    if (!row) {
      await tx.sql.run(
        "INSERT INTO eb_threat_hypotheses(engagement_id,node_id,stride_category,title,status,revision,active_assignment_ids,evidence_refs,boundary_note,last_scope_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        principal.engagementId, candidate.nodeId, candidate.strideCategory.trim(), candidate.title.trim(), "untested", 1, "[]", "[]", null, input.scopeRevision, now,
      );
      changed.insertedNodeIds.push(candidate.nodeId);
      continue;
    }
    const strideCategory = candidate.strideCategory.trim(), title = candidate.title.trim();
    if (row.stride_category !== strideCategory || row.title !== title) {
      await transition(tx.sql, row, { ...stateOf(row), strideCategory, title }, now);
      // 同一轮内后续的重开必须基于更新后的行，否则会把旧标题写回
      existing.set(candidate.nodeId, { ...row, stride_category: strideCategory, title });
      changed.updatedNodeIds.push(candidate.nodeId);
    }
  }
  const candidateIds = new Set(input.candidates.map(candidate => candidate.nodeId));
  for (const row of existing.values()) {
    // 范围修订推进：只有带边界的否结论需要在新范围内重新验证
    if (row.status === "refuted_with_boundary" && row.last_scope_revision !== input.scopeRevision) {
      await transition(tx.sql, row, { ...stateOf(row), status: "untested", activeAssignmentIds: [], evidenceRefs: [], lastScopeRevision: input.scopeRevision }, now);
      changed.reopenedNodeIds.push(row.node_id);
      continue;
    }
    // 候选集退出当前威胁模型：从未派发且没有活动分派的 untested 假设转为 out_of_scope，不再抬高收敛计数，也不能再被派发；
    // 候选重新出现时重开为 untested。已有验证或审结历史的假设保留原状态。
    if (!candidateIds.has(row.node_id)) {
      if (row.status === "untested" && parseIds(row.active_assignment_ids).length === 0) {
        await transition(tx.sql, row, { ...stateOf(row), status: "out_of_scope", boundaryNote: "当前威胁模型的候选集已不再包含该假设；未被派发验证，不代表已被否定。" }, now);
        changed.descopedNodeIds.push(row.node_id);
      }
    } else if (row.status === "out_of_scope") {
      await transition(tx.sql, row, { ...stateOf(row), status: "untested", boundaryNote: null }, now);
      changed.reopenedNodeIds.push(row.node_id);
    }
  }
  // 自愈：活动分派全部不再执行的 verifying 假设不得滞留到封板
  changed.releasedNodeIds.push(...await healStaleVerifyingHypotheses(tx.sql, principal.engagementId, now));
  const mutated = Object.values(changed).some(list => list.length > 0);
  const result: EbHypothesisSyncResult = { engagementId: principal.engagementId, mutated, candidateDigest: input.candidateDigest, scopeRevision: input.scopeRevision, ...changed };
  if (!mutated) { tx.auditSuppressed = true; return result; }
  tx.auditMetadata = { hypothesisSync: "mutated", inserted: changed.insertedNodeIds.length, updated: changed.updatedNodeIds.length, reopened: changed.reopenedNodeIds.length, released: changed.releasedNodeIds.length, descoped: changed.descopedNodeIds.length };
  return rememberRequest(tx, principal, SYNC_OPERATION, input as unknown as JsonObject, result as unknown as JsonObject) as unknown as EbHypothesisSyncResult;
}

export async function queryHypotheses(tx: EbTransaction, principal: EbPrincipal, input: EbHypothesisQueryRequest, config: EzBuddyConfiguration): Promise<EbHypothesisQueryResult> {
  if (principal.engagementId !== input.engagementId) throw new DomainError("authorization_error", "假设查询只允许同项目身份");
  const cursorPrincipal = { ...principal, id: digest(principal.id) };
  const filters = digest({ nodeId: input.nodeId ?? null, status: input.status ?? null } as JsonObject);
  const limit = input.limit ?? 100;
  let readSeq = Number((await tx.sql.get<{ seq: number | string }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  let after: string | null = null;
  const cursorFor = (seq: number, nodeId: string) => encodeCursor({
    operation: QUERY_OPERATION, engagementId: cursorPrincipal.engagementId, principalId: cursorPrincipal.id, principalRole: cursorPrincipal.role, readSeq: seq, filters, afterNodeId: nodeId,
  }, config);
  if (input.cursor) {
    const cursor = decodeCursor(input.cursor, QUERY_OPERATION, cursorPrincipal, config);
    if (cursor.filters !== filters || Number(cursor.readSeq) > readSeq || typeof cursor.afterNodeId !== "string" || !cursor.afterNodeId) throw new DomainError("invalid_cursor", "假设游标与筛选或水位不符");
    readSeq = Number(cursor.readSeq);
    after = cursor.afterNodeId;
    if (input.cursor !== cursorFor(readSeq, after)) throw new DomainError("invalid_cursor", "假设游标编码不符");
  }
  const conditions = ["engagement_id=?"];
  const values: string[] = [principal.engagementId];
  if (input.nodeId !== undefined) { conditions.push("node_id=?"); values.push(input.nodeId); }
  if (input.status !== undefined) { conditions.push("status=?"); values.push(input.status); }
  if (after !== null) { conditions.push("node_id>?"); values.push(after); }
  const where = conditions.join(" AND ");
  const count = Number((await tx.sql.get<{ value: number }>(`SELECT COUNT(*) AS value FROM eb_threat_hypotheses WHERE ${where}`, ...values))!.value);
  const rows = await tx.sql.all<HypothesisRow>(`SELECT * FROM eb_threat_hypotheses WHERE ${where} ORDER BY node_id ASC LIMIT ?`, ...values, limit + 1);
  const selected = rows.slice(0, limit);
  const nextCursor = rows.length > limit && selected.length ? cursorFor(readSeq, selected.at(-1)!.node_id) : null;
  return { engagementId: principal.engagementId, readSeq, count, items: selected.map(item), nextCursor, closure: await hypothesisClosureOf(tx.sql, principal.engagementId) };
}
