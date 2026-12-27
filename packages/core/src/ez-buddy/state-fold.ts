import type { EbPrincipal, EbStateFoldPolicy, EbStateFoldPlanRequest, EbStateFoldCommitRequest, EbStateFoldExpandRequest, EbStateFoldResurrectRequest, EbStateFoldQueryRequest, EbStateFoldSealRequest, EbStateFoldSummaryView, EbStateFoldSummaryState, EbPlannerCompactModelInput, JsonObject, JsonValue, PlannerSnapshotHeader, PlannerSnapshotItem } from "@taric/schemas";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { canonicalJson, digest } from "./digest.js";
import { serializeOrderedCompactPlannerPrompt, serializeOrderedPlannerPrompt } from "./ordered-planner-prompt.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import { historicalExecution } from "./effects.js";
import { readCurrentJob } from "./jobs.js";
import { plannerSnapshotDigests, validateAdvisoryBrief, validatePlannerScratchpad } from "./planner-snapshot.js";
import { buildContextPack } from "../context.js";
import { nonTerminalLeadProtection } from "./leads.js";

/** 模式 C 固定折叠策略：Authority 端唯一权威常量，宿主不可改写。 */
export const EZ_STATE_FOLD_POLICY: EbStateFoldPolicy = {
  version: "ez-state-fold-policy/1",
  coldAfterPlanningRounds: 4,
  minColdNodes: 12,
  foldCooldownMs: 120000,
  maxSummaryBlocks: 8,
  maxSummaryTextBytes: 1024,
  compactInputLimitBytes: 48 * 1024,
};
const COMPACT_LIMIT = EZ_STATE_FOLD_POLICY.compactInputLimitBytes;
const FULL_LIMIT = 256 * 1024;
const TERMINAL_PHASES = ["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"];
const json = (value: unknown) => value as JsonValue;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
function reject(message: string): never { throw new DomainError("conflict", message); }
function hostOnly(principal: EbPrincipal, engagementId: string) {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", "状态折叠只允许同项目批准主机");
}

/**
 * 待消化线索唯一权威接入点：直接读取非终态 eb_leads（含 deferred），
 * 返回受保护资产/分派与全部线索 ID；不存在第二套线索状态。
 */
async function undigestedLeadProtection(tx: EbTransaction, engagementId: string) {
  return nonTerminalLeadProtection(tx, engagementId);
}

type NodeRow = { engagement_id: string; node_id: string; node_kind: "asset" | "assignment"; asset_id: string | null; last_active_round: number; source_digest: string; folded_summary_id: string | null; resurrected_at_round: number | null; body: string };
type SummaryRow = { engagement_id: string; summary_id: string; mode: "incremental" | "full"; policy_version: string; group_key: string; source_node_ids: string; source_digest: string; state: EbStateFoldSummaryState; summary_text: string; recovery_entries: string; limitations: string; created_at_round: number; created_at: string };
type StateRow = { engagement_id: string; planning_round: number; last_folded_at: string | null; last_fold_mode: string | null; last_folded_round: number };

function summaryView(row: SummaryRow, engagementId: string): EbStateFoldSummaryView {
  const sourceNodeIds = JSON.parse(row.source_node_ids) as string[];
  const recoveryEntries = JSON.parse(row.recovery_entries) as string[];
  const limitations = JSON.parse(row.limitations) as string[];
  const nodeKind: "asset" | "assignment" = row.group_key.startsWith("asset:") ? "asset" : "assignment";
  const assetId = row.group_key.startsWith("asset:") ? row.group_key.slice(6) : null;
  return {
    summaryId: row.summary_id, mode: row.mode, policyVersion: row.policy_version, groupKey: row.group_key,
    nodeKind, assetId: assetId === "none" ? null : assetId, sourceNodeIds, sourceDigest: row.source_digest, state: row.state,
    digest: digest(json({ groupKey: row.group_key, sourceNodeIds, sourceDigest: row.source_digest, summaryText: row.summary_text, recoveryEntries, limitations })),
    summaryText: row.summary_text, recoveryEntries, limitations, createdAtRound: row.created_at_round, createdAt: row.created_at,
    expand: { operation: "eb.state.fold.expand", engagementId, summaryId: row.summary_id },
  };
}

function resolveAssignmentAssetIds(
  cells: readonly string[],
  rawAssetScope: unknown,
  cellToAsset: ReadonlyMap<string, string>,
): string[] {
  const fromCells = [...new Set(cells.map(cell => cellToAsset.get(cell)).filter((id): id is string => Boolean(id)))].sort();
  if (fromCells.length > 0) return fromCells;
  if (!Array.isArray(rawAssetScope)) return [];
  return [...new Set(rawAssetScope.filter((id): id is string => typeof id === "string" && id.trim().length > 0))].sort();
}

/**
 * 在每个新冻结 Planner 快照创建时推进 planningRound 并同步状态图节点。
 * 轮次只由“新冻结快照”这一已提交事实推进；幂等重放、重试与折叠失败都不推进轮次。
 * 节点源正文变化或重新受活跃保护时自动复活，并把关联旧摘要标记 superseded_partial。
 */
export async function syncStateFoldNodes(tx: EbTransaction, engagementId: string, items: PlannerSnapshotItem[]): Promise<number> {
  const sql = tx.sql;
  await sql.run("INSERT INTO eb_state_fold_state(engagement_id,planning_round,last_folded_round) VALUES(?,1,0) ON CONFLICT(engagement_id) DO UPDATE SET planning_round=planning_round+1", engagementId);
  const round = Number((await sql.get<{ planning_round: number }>("SELECT planning_round FROM eb_state_fold_state WHERE engagement_id=?", engagementId))!.planning_round);
  const coverageByAsset = new Map<string, JsonValue[]>();
  const cellToAsset = new Map<string, string>();
  for (const item of items) if (item.domain === "coverage") {
    const value = item.value as JsonObject;
    const assetId = String(value.assetId);
    cellToAsset.set(String(value.cellId), assetId);
    const list = coverageByAsset.get(assetId) ?? [];
    list.push(json(value));
    coverageByAsset.set(assetId, list);
  }
  const boardItems: JsonObject[] = [];
  for (const item of items) if (item.domain === "board") for (const boardItem of (item.value as JsonObject).items as JsonObject[]) boardItems.push(boardItem);
  const boardByAsset = new Map<string, JsonObject[]>();
  const boardByAssignment = new Map<string, JsonObject[]>();
  for (const boardItem of boardItems) {
    for (const assetRef of (boardItem.assetRefs as string[]) ?? []) {
      const list = boardByAsset.get(assetRef) ?? [];
      list.push(boardItem);
      boardByAsset.set(assetRef, list);
    }
    if (boardItem.assignmentId) {
      const list = boardByAssignment.get(String(boardItem.assignmentId)) ?? [];
      list.push(boardItem);
      boardByAssignment.set(String(boardItem.assignmentId), list);
    }
  }
  // 活跃保护集合：非终态 Assignment/Run/ReviewCase 及其直接关联资产；待消化线索（任务 9 接入点）。
  const leadProtection = await undigestedLeadProtection(tx, engagementId);
  const protectedAssets = new Set<string>(leadProtection.protectedAssetIds);
  const protectedAssignments = new Set<string>(leadProtection.protectedAssignmentIds);
  const assignmentAssets = new Map<string, string[]>();
  for (const item of items) if (item.domain === "assignment") {
    const value = item.value as JsonObject;
    const cells = Array.isArray(value.coverageCellRefs) ? value.coverageCellRefs as string[] : [];
    const assetIds = resolveAssignmentAssetIds(cells, value.assetScope, cellToAsset);
    assignmentAssets.set(String(value.assignmentId), assetIds);
    if (!TERMINAL_PHASES.includes(String(value.phase))) {
      protectedAssignments.add(String(value.assignmentId));
      for (const assetId of assetIds) protectedAssets.add(assetId);
    }
  }
  for (const item of items) if (item.domain === "review") {
    const value = item.value as JsonObject;
    const assignmentId = String(value.assignmentId);
    protectedAssignments.add(assignmentId);
    for (const assetId of assignmentAssets.get(assignmentId) ?? []) protectedAssets.add(assetId);
  }
  // 已结案 Assignment 直接来自权威表（冻结快照 items 已排除它们），构成可折叠历史节点。
  const terminalAssignments = await sql.all<{ assignment_id: string; job_id: string; scope_revision: string; phase: string; revision: number; deadline_at: string; task_manifest: string }>(
    `SELECT a.assignment_id,a.job_id,a.scope_revision,a.phase,a.revision,a.deadline_at,a.task_manifest FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=? AND j.status='completed' AND a.phase IN (${TERMINAL_PHASES.map(() => "?").join(",")})`, engagementId, ...TERMINAL_PHASES);
  const terminalByAsset = new Map<string, string[]>();
  type Candidate = { nodeId: string; nodeKind: "asset" | "assignment"; assetId: string | null; body: JsonObject; protected: boolean };
  const candidates: Candidate[] = [];
  for (const item of items) if (item.domain === "asset") {
    const value = item.value as JsonObject;
    const assetId = String(value.assetId);
    const body = { asset: json(value), coverage: coverageByAsset.get(assetId) ?? [], boardItems: boardByAsset.get(assetId) ?? [], terminalAssignmentIds: terminalByAsset.get(assetId) ?? [] };
    candidates.push({ nodeId: `asset:${assetId}`, nodeKind: "asset", assetId, body, protected: protectedAssets.has(assetId) });
  }
  for (const assignment of terminalAssignments) {
    const manifest = JSON.parse(assignment.task_manifest) as { coverageCellRefs?: string[]; species?: string; assetScope?: string[] };
    const cells = Array.isArray(manifest.coverageCellRefs) ? manifest.coverageCellRefs : [];
    const assetIds = resolveAssignmentAssetIds(cells, manifest.assetScope, cellToAsset);
    const primaryAssetId = assetIds[0] ?? null;
    for (const assetId of assetIds) {
      const list = terminalByAsset.get(assetId) ?? [];
      list.push(assignment.assignment_id);
      terminalByAsset.set(assetId, list);
    }
    const review = await sql.get<{ review_case_id: string; phase: string }>("SELECT review_case_id,phase FROM eb_review_cases WHERE engagement_id=? AND assignment_id=?", engagementId, assignment.assignment_id);
    const adaptiveFields: JsonObject = manifest.species === "adaptive"
      ? {
          species: "adaptive",
          ...(Array.isArray(manifest.assetScope) ? { assetScope: assetIds } : {}),
        }
      : {};
    const body = { assignment: { assignmentId: assignment.assignment_id, jobId: assignment.job_id, scopeRevision: assignment.scope_revision, phase: assignment.phase, revision: assignment.revision, deadlineAt: assignment.deadline_at, coverageCellRefs: cells, ...adaptiveFields }, review: review ? { reviewCaseId: review.review_case_id, phase: review.phase } : null, boardItems: boardByAssignment.get(assignment.assignment_id) ?? [] };
    candidates.push({ nodeId: `assignment:${assignment.assignment_id}`, nodeKind: "assignment", assetId: primaryAssetId, body, protected: protectedAssignments.has(assignment.assignment_id) });
  }
  // 资产节点 body 含 terminalAssignmentIds，需在终结分派收集完成后重算。
  for (const candidate of candidates) if (candidate.nodeKind === "asset") {
    const assetId = candidate.assetId!;
    candidate.body = { ...candidate.body, terminalAssignmentIds: terminalByAsset.get(assetId) ?? [] };
  }
  const existing = new Map((await sql.all<NodeRow>("SELECT * FROM eb_state_fold_nodes WHERE engagement_id=?", engagementId)).map(row => [row.node_id, row]));
  for (const candidate of candidates) {
    const sourceDigest = digest(json(candidate.body));
    const body = canonicalJson(json(candidate.body));
    const prior = existing.get(candidate.nodeId);
    if (!prior) {
      await sql.run("INSERT INTO eb_state_fold_nodes(engagement_id,node_id,node_kind,asset_id,last_active_round,source_digest,folded_summary_id,resurrected_at_round,body) VALUES(?,?,?,?,?,?,NULL,NULL,?)", engagementId, candidate.nodeId, candidate.nodeKind, candidate.assetId, round, sourceDigest, body);
      continue;
    }
    const changed = prior.source_digest !== sourceDigest;
    if (candidate.protected || changed) {
      if (prior.folded_summary_id) {
        await sql.run("UPDATE eb_state_fold_summaries SET state='superseded_partial' WHERE engagement_id=? AND summary_id=? AND state='active'", engagementId, prior.folded_summary_id);
        await sql.run("UPDATE eb_state_fold_nodes SET folded_summary_id=NULL,resurrected_at_round=?,last_active_round=?,source_digest=?,body=? WHERE engagement_id=? AND node_id=?", round, round, sourceDigest, body, engagementId, candidate.nodeId);
      } else {
        await sql.run("UPDATE eb_state_fold_nodes SET last_active_round=?,source_digest=?,body=? WHERE engagement_id=? AND node_id=?", round, sourceDigest, body, engagementId, candidate.nodeId);
      }
    }
  }
  return round;
}

type PlanGroup = { groupKey: string; nodeKind: "asset" | "assignment"; assetId: string | null; sourceNodeIds: string[]; sourceDigest: string };
function groupNodes(nodes: NodeRow[]): PlanGroup[] {
  const groups = new Map<string, NodeRow[]>();
  for (const node of nodes) {
    const key = `${node.node_kind}:${node.asset_id ?? "none"}`;
    const list = groups.get(key) ?? [];
    list.push(node);
    groups.set(key, list);
  }
  return [...groups.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([groupKey, members]) => {
    members.sort((a, b) => a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0);
    const nodeKind = members[0]!.node_kind;
    const assetId = members[0]!.asset_id;
    return { groupKey, nodeKind, assetId, sourceNodeIds: members.map(member => member.node_id), sourceDigest: digest(json(members.map(member => [member.node_id, member.source_digest]))) };
  });
}

async function computePlan(tx: EbTransaction, engagementId: string) {
  const sql = tx.sql;
  const policy = EZ_STATE_FOLD_POLICY;
  const state = await sql.get<StateRow>("SELECT * FROM eb_state_fold_state WHERE engagement_id=?", engagementId);
  const round = state?.planning_round ?? 0;
  const now = Date.parse(await sql.now());
  const cooldownRemainingMs = state?.last_folded_at ? Math.max(0, policy.foldCooldownMs - (now - Date.parse(state.last_folded_at))) : 0;
  const nodes = await sql.all<NodeRow>("SELECT * FROM eb_state_fold_nodes WHERE engagement_id=?", engagementId);
  const summaries = await sql.all<SummaryRow>("SELECT * FROM eb_state_fold_summaries WHERE engagement_id=?", engagementId);
  const active = summaries.filter(summary => summary.state === "active");
  const superseded = summaries.filter(summary => summary.state === "superseded_partial");
  const coldAll = nodes.filter(node => round - node.last_active_round >= policy.coldAfterPlanningRounds);
  const coldUnfolded = coldAll.filter(node => node.folded_summary_id === null);
  const activeProtectedNodeIds = nodes.filter(node => node.last_active_round === round).map(node => node.node_id).sort();
  const base = { planningRound: round, policy, cooldownRemainingMs, lastFoldedAt: state?.last_folded_at ?? null, coldNodeCount: coldUnfolded.length, activeProtectedNodeIds, undigestedLeadIds: (await undigestedLeadProtection(tx, engagementId)).leadIds };
  if (cooldownRemainingMs > 0) return { ...base, status: "cooldown_active" as const, mode: "incremental" as const, deferredColdNodeCount: 0, pendingGroups: [] as PlanGroup[], pendingSources: [] as JsonObject[], reusableSummaryIds: [] as string[] };
  const gate = coldUnfolded.length >= policy.minColdNodes || active.length >= policy.maxSummaryBlocks;
  const staleRatio = active.length + superseded.length > 0 ? superseded.length / (active.length + superseded.length) : 0;
  const mode: "incremental" | "full" = active.length > policy.maxSummaryBlocks || staleRatio >= 0.3 ? "full" : "incremental";
  if (!gate) return { ...base, status: "idle" as const, mode, deferredColdNodeCount: coldUnfolded.length, pendingGroups: [] as PlanGroup[], pendingSources: [] as JsonObject[], reusableSummaryIds: [] as string[] };
  const groups = groupNodes(mode === "full" ? coldAll : coldUnfolded);
  const reusableSummaryIds: string[] = [];
  const pendingGroups: PlanGroup[] = [];
  for (const group of groups) {
    const reuse = active.find(summary => summary.group_key === group.groupKey && summary.source_digest === group.sourceDigest);
    if (reuse) reusableSummaryIds.push(reuse.summary_id);
    else pendingGroups.push(group);
  }
  reusableSummaryIds.sort();
  const nodeById = new Map(nodes.map(node => [node.node_id, node]));
  const pendingSources: JsonObject[] = [];
  for (const group of pendingGroups) for (const nodeId of group.sourceNodeIds) {
    const node = nodeById.get(nodeId)!;
    pendingSources.push({ nodeId, nodeKind: node.node_kind, assetId: node.asset_id, body: JSON.parse(node.body) as JsonObject });
  }
  return { ...base, status: pendingGroups.length > 0 ? "pending" as const : "idle" as const, mode, deferredColdNodeCount: 0, pendingGroups, pendingSources, reusableSummaryIds };
}

export async function planStateFold(tx: EbTransaction, principal: EbPrincipal, request: EbStateFoldPlanRequest): Promise<JsonObject> {
  validateContract("ebStateFoldPlanRequest", request);
  hostOnly(principal, request.engagementId);
  tx.auditSuppressed = true;
  const plan = await computePlan(tx, principal.engagementId);
  const result = { version: "eb.state.fold.plan/1", engagementId: principal.engagementId, ...plan };
  validateContract("ebStateFoldPlanResult", result);
  return result as unknown as JsonObject;
}

export async function commitStateFold(tx: EbTransaction, principal: EbPrincipal, request: EbStateFoldCommitRequest): Promise<JsonObject> {
  validateContract("ebStateFoldCommitRequest", request);
  hostOnly(principal, request.engagementId);
  const prior = await priorRequest(tx, principal, "eb.state.fold.commit", json(request) as JsonObject);
  if (prior) return prior;
  const sql = tx.sql;
  const engagementId = principal.engagementId;
  const state = await sql.get<StateRow>("SELECT * FROM eb_state_fold_state WHERE engagement_id=?", engagementId);
  if (!state || request.planningRound !== state.planning_round) throw new DomainError("stale_version", "折叠提交轮次与当前规划轮次不符");
  if (request.policyVersion !== EZ_STATE_FOLD_POLICY.version) throw new DomainError("validation_error", "折叠策略版本不符");
  const now = await sql.now();
  if (state.last_folded_at && Date.parse(now) - Date.parse(state.last_folded_at) < EZ_STATE_FOLD_POLICY.foldCooldownMs) reject("冷却期内禁止重复折叠提交");
  const plan = await computePlan(tx, engagementId);
  if (request.mode !== plan.mode || plan.status !== "pending") reject("折叠提交与当前确定性计划不符");
  const expected = canonicalJson(json(plan.pendingGroups));
  const actual = canonicalJson(json(request.groups.map(group => ({ groupKey: group.groupKey, nodeKind: group.nodeKind, assetId: group.assetId, sourceNodeIds: group.sourceNodeIds, sourceDigest: group.sourceDigest }))));
  if (expected !== actual) reject("折叠提交分组与确定性计划逐字不符");
  const execution = await historicalExecution(sql, engagementId, request.fence);
  const job = await readCurrentJob(sql, request.jobId);
  if (job.engagement_id !== engagementId || job.kind !== "planner" || job.work_item_id !== execution.run.work_item_id) reject("折叠生成必须绑定原规划任务执行");
  const committedSummaryIds: string[] = [], foldedNodeIds: string[] = [];
  const seenAttempts = new Set<string>();
  for (const group of request.groups) {
    if (bytes(group.summaryText) > EZ_STATE_FOLD_POLICY.maxSummaryTextBytes) reject("折叠摘要正文超过固定字节上限");
    if (await sql.get("SELECT 1 FROM eb_state_fold_summaries WHERE engagement_id=? AND summary_id=?", engagementId, group.summaryId)) reject("折叠摘要标识已存在");
    // 每个分组必须绑定一个独立、未被消费的受控 Provider 尝试（裁决 3）。
    if (seenAttempts.has(group.providerAttemptId)) reject("折叠提交在同一请求内重复使用同一 Provider 尝试");
    seenAttempts.add(group.providerAttemptId);
    if (await sql.get("SELECT 1 FROM eb_state_fold_generations WHERE engagement_id=? AND provider_attempt_id=?", engagementId, group.providerAttemptId)) reject("折叠 Provider 尝试已被其他摘要消费");
    const provider = await sql.get<{ status: string; job_id: string; run_id: string; attempt_id: string; generation: number; body: string }>("SELECT status,job_id,run_id,attempt_id,generation,body FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", engagementId, group.providerAttemptId);
    const providerRequest = provider ? (JSON.parse(provider.body) as JsonObject).request as JsonObject | undefined : undefined;
    if (!provider || provider.status !== "completed" || provider.job_id !== request.jobId || provider.run_id !== request.fence.runId || provider.attempt_id !== request.fence.attemptId || provider.generation !== request.fence.generation || !providerRequest || providerRequest.purpose !== "state_fold") reject("折叠摘要缺少同执行受控已结算 Provider");
    await sql.run("INSERT INTO eb_state_fold_summaries(engagement_id,summary_id,mode,policy_version,group_key,source_node_ids,source_digest,state,summary_text,recovery_entries,limitations,created_at_round,created_at) VALUES(?,?,?,?,?,?,?,'active',?,?,?,?,?)", engagementId, group.summaryId, request.mode, request.policyVersion, group.groupKey, canonicalJson(json(group.sourceNodeIds)), group.sourceDigest, group.summaryText, canonicalJson(json(group.recoveryEntries)), canonicalJson(json(group.limitations)), state.planning_round, now);
    await sql.run("INSERT INTO eb_state_fold_generations(engagement_id,summary_id,provider_attempt_id,job_id,run_id,attempt_id,generation,created_at) VALUES(?,?,?,?,?,?,?,?)", engagementId, group.summaryId, group.providerAttemptId, request.jobId, request.fence.runId, request.fence.attemptId, request.fence.generation, now);
    for (const nodeId of group.sourceNodeIds) {
      // 整体整理时把组成员（含已折叠节点）重新指向合并后的摘要，避免旧碎片指针残留。
      await sql.run("UPDATE eb_state_fold_nodes SET folded_summary_id=? WHERE engagement_id=? AND node_id=?", group.summaryId, engagementId, nodeId);
      foldedNodeIds.push(nodeId);
    }
    committedSummaryIds.push(group.summaryId);
  }
  const retiredSummaryIds: string[] = [];
  if (request.mode === "full") {
    // 整体整理：同分组被合并摘要取代的旧 active 碎片先标 superseded_partial，再统一淘汰。
    for (const group of request.groups) {
      const replaced = await sql.all<{ summary_id: string }>("SELECT summary_id FROM eb_state_fold_summaries WHERE engagement_id=? AND group_key=? AND state='active' AND summary_id<>?", engagementId, group.groupKey, group.summaryId);
      for (const row of replaced) await sql.run("UPDATE eb_state_fold_summaries SET state='superseded_partial' WHERE engagement_id=? AND summary_id=?", engagementId, row.summary_id);
    }
    const stale = await sql.all<{ summary_id: string }>("SELECT summary_id FROM eb_state_fold_summaries WHERE engagement_id=? AND state='superseded_partial'", engagementId);
    for (const row of stale) {
      await sql.run("UPDATE eb_state_fold_summaries SET state='retired' WHERE engagement_id=? AND summary_id=?", engagementId, row.summary_id);
      retiredSummaryIds.push(row.summary_id);
    }
  }
  await sql.run("UPDATE eb_state_fold_state SET last_folded_at=?,last_fold_mode=?,last_folded_round=? WHERE engagement_id=?", now, request.mode, state.planning_round, engagementId);
  const result = { version: "eb.state.fold.commit/1", engagementId, planningRound: state.planning_round, mode: request.mode, committedSummaryIds, reusedSummaryIds: plan.reusableSummaryIds, supersededSummaryIds: [] as string[], retiredSummaryIds, foldedNodeIds, committedAt: now };
  validateContract("ebStateFoldCommitResult", result);
  return rememberRequest(tx, principal, "eb.state.fold.commit", json(request) as JsonObject, result as unknown as JsonObject);
}

export async function expandStateFold(tx: EbTransaction, principal: EbPrincipal, request: EbStateFoldExpandRequest): Promise<JsonObject> {
  validateContract("ebStateFoldExpandRequest", request);
  hostOnly(principal, request.engagementId);
  tx.auditSuppressed = true;
  const row = await tx.sql.get<SummaryRow>("SELECT * FROM eb_state_fold_summaries WHERE engagement_id=? AND summary_id=?", principal.engagementId, request.summaryId);
  if (!row) reject("折叠摘要不存在");
  const sourceNodeIds = JSON.parse(row.source_node_ids) as string[];
  const nodes = [];
  for (const nodeId of sourceNodeIds) {
    const node = await tx.sql.get<NodeRow>("SELECT * FROM eb_state_fold_nodes WHERE engagement_id=? AND node_id=?", principal.engagementId, nodeId);
    if (node) nodes.push({ nodeId: node.node_id, nodeKind: node.node_kind, assetId: node.asset_id, body: JSON.parse(node.body) as JsonObject });
  }
  const result = { version: "eb.state.fold.expand/1", engagementId: principal.engagementId, summary: summaryView(row, principal.engagementId), nodes };
  validateContract("ebStateFoldExpandResult", result);
  return result as unknown as JsonObject;
}

export async function resurrectStateFold(tx: EbTransaction, principal: EbPrincipal, request: EbStateFoldResurrectRequest): Promise<JsonObject> {
  validateContract("ebStateFoldResurrectRequest", request);
  hostOnly(principal, request.engagementId);
  const prior = await priorRequest(tx, principal, "eb.state.fold.resurrect", json(request) as JsonObject);
  if (prior) return prior;
  const sql = tx.sql;
  const engagementId = principal.engagementId;
  const state = await sql.get<StateRow>("SELECT * FROM eb_state_fold_state WHERE engagement_id=?", engagementId);
  const round = state?.planning_round ?? 0;
  const resurrectedNodeIds: string[] = [], supersededSummaryIds: string[] = [];
  for (const nodeId of request.nodeIds) {
    const node = await sql.get<NodeRow>("SELECT * FROM eb_state_fold_nodes WHERE engagement_id=? AND node_id=?", engagementId, nodeId);
    if (!node) reject("复活节点不存在");
    if (node.folded_summary_id) {
      await sql.run("UPDATE eb_state_fold_summaries SET state='superseded_partial' WHERE engagement_id=? AND summary_id=? AND state='active'", engagementId, node.folded_summary_id);
      supersededSummaryIds.push(node.folded_summary_id);
    }
    await sql.run("UPDATE eb_state_fold_nodes SET folded_summary_id=NULL,resurrected_at_round=?,last_active_round=? WHERE engagement_id=? AND node_id=?", round, round, engagementId, nodeId);
    resurrectedNodeIds.push(nodeId);
  }
  const result = { version: "eb.state.fold.resurrect/1", engagementId, planningRound: round, resurrectedNodeIds, supersededSummaryIds };
  validateContract("ebStateFoldResurrectResult", result);
  return rememberRequest(tx, principal, "eb.state.fold.resurrect", json(request) as JsonObject, result as unknown as JsonObject);
}

export async function queryStateFold(tx: EbTransaction, principal: EbPrincipal, request: EbStateFoldQueryRequest): Promise<JsonObject> {
  validateContract("ebStateFoldQueryRequest", request);
  hostOnly(principal, request.engagementId);
  tx.auditSuppressed = true;
  const sql = tx.sql;
  const engagementId = principal.engagementId;
  const state = await sql.get<StateRow>("SELECT * FROM eb_state_fold_state WHERE engagement_id=?", engagementId);
  const nodes = await sql.all<NodeRow>("SELECT * FROM eb_state_fold_nodes WHERE engagement_id=?", engagementId);
  const summaries = await sql.all<SummaryRow>("SELECT * FROM eb_state_fold_summaries WHERE engagement_id=? ORDER BY summary_id", engagementId);
  const result = { version: "eb.state.fold.query/1", engagementId, planningRound: state?.planning_round ?? 0, undigestedLeadIds: (await undigestedLeadProtection(tx, engagementId)).leadIds, foldedNodeIds: nodes.filter(node => node.folded_summary_id !== null).map(node => node.node_id), resurrectedNodeIds: nodes.filter(node => node.resurrected_at_round !== null).map(node => node.node_id), summaries: summaries.map(row => summaryView(row, engagementId)) };
  validateContract("ebStateFoldQueryResult", result);
  return result as unknown as JsonObject;
}

const DOMAIN_ORDER = ["scope", "plan", "asset", "test_item", "coverage", "assignment", "job", "run", "effect", "action", "provider", "review", "budget", "history", "board", "candidate", "lead", "collab_board", "roster"];
const COMPACT_URGENT_COLLAB_KINDS = new Set(["operator_guidance", "audit_alert", "stall_triage", "approval_needed"]);
const MAX_COMPACT_MANDATORY_COLLAB = 6;
const UNTESTED = ["not_tested", "queued", "in_progress", "blocked", "blocked_by_control"];
function sortItems(items: PlannerSnapshotItem[]): PlannerSnapshotItem[] {
  return [...items].sort((a, b) => DOMAIN_ORDER.indexOf(a.domain) - DOMAIN_ORDER.indexOf(b.domain) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
function itemKey(item: { domain: string; id: string }) { return `${item.domain}:${item.id}`; }

function omittedRanges(omitted: Array<{ domain: string; id: string; value?: JsonValue }>, boardOmitted: JsonObject[], omittedSummaries: Array<{ summaryId: string; digest: string }>): EbPlannerCompactModelInput["omissions"]["omittedRanges"] {
  const byDomain = new Map<string, Array<{ domain: string; id: string; value?: JsonValue }>>();
  for (const item of omitted) {
    const list = byDomain.get(item.domain) ?? [];
    list.push(item);
    byDomain.set(item.domain, list);
  }
  const ranges: EbPlannerCompactModelInput["omissions"]["omittedRanges"] = [];
  for (const [domain, list] of [...byDomain.entries()].sort(([a], [b]) => DOMAIN_ORDER.indexOf(a) - DOMAIN_ORDER.indexOf(b))) {
    list.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    ranges.push({ domain, count: list.length, firstId: list[0]!.id, lastId: list.at(-1)!.id, digest: digest(json(list)) });
  }
  if (boardOmitted.length) {
    const sortedBoard = [...boardOmitted].sort((a, b) => String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
    ranges.push({ domain: "board_item", count: sortedBoard.length, firstId: String(sortedBoard[0]!.id), lastId: String(sortedBoard.at(-1)!.id), digest: digest(json(sortedBoard)) });
  }
  if (omittedSummaries.length) ranges.push({ domain: "fold_summary", count: omittedSummaries.length, firstId: omittedSummaries[0]!.summaryId, lastId: omittedSummaries.at(-1)!.summaryId, digest: digest(json(omittedSummaries)) });
  return ranges;
}

function minimalResumeDelta(from: number, to: number): JsonObject {
  return { from_read_seq: from, to_read_seq: to, added_ids: [], updated_ids: [], removed_ids: [], scope_changes: [], dependency_changes: [], pending_actions: [], blocked: false, replan_required: false, reasons: [] };
}
/** resume_delta 不可用或被裁剪时的显式降级声明：绝不以“空 delta”伪装“无变化”。 */
function degradedResumeDelta(from: number, to: number, reason: string): JsonObject {
  return { ...minimalResumeDelta(from, to), truncated: true, degraded: true, reasons: [reason] };
}
function boundResumeDelta(delta: JsonObject): JsonObject {
  const cap = 50;
  let truncated = false;
  const bound = (value: JsonValue): JsonValue => {
    if (!Array.isArray(value)) return value;
    if (value.length > cap) { truncated = true; return value.slice(0, cap); }
    return value;
  };
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(delta)) result[key] = bound(value as JsonValue);
  if (truncated) result.truncated = true;
  return result;
}

/** 确定性装配 Planner 紧凑输入：必留区 + 折叠摘要区 + 省略声明区，严禁静默截断。 */
function assembleCompact(header: PlannerSnapshotHeader, items: PlannerSnapshotItem[], nodes: NodeRow[], summaries: SummaryRow[], resumeDelta: JsonObject, engagementId: string, leadProtection: Awaited<ReturnType<typeof nonTerminalLeadProtection>>): { prompt: string; omittedCount: number; mandatoryByteLength: number } {
  const foldedAssets = new Set(nodes.filter(node => node.node_kind === "asset" && node.folded_summary_id).map(node => node.asset_id!));
  const foldedAssignments = new Set(nodes.filter(node => node.node_kind === "assignment" && node.folded_summary_id).map(node => node.node_id.slice("assignment:".length)));
  const foldedJobs = new Set<string>();
  for (const node of nodes) if (node.node_kind === "assignment" && node.folded_summary_id) {
    const body = JSON.parse(node.body) as JsonObject;
    const assignment = body.assignment as JsonObject | undefined;
    if (assignment?.jobId) foldedJobs.add(String(assignment.jobId));
  }
  const activeAssignments = new Set<string>(leadProtection.protectedAssignmentIds);
  for (const item of items) {
    const value = item.value as JsonObject;
    if (item.domain === "assignment" && !TERMINAL_PHASES.includes(String(value.phase))) activeAssignments.add(String(value.assignmentId));
    if (item.domain === "review") activeAssignments.add(String(value.assignmentId));
  }
  const mandatory: PlannerSnapshotItem[] = [];
  const optional: PlannerSnapshotItem[] = [];
  const collabItems: PlannerSnapshotItem[] = [];
  const boardOmittedBase: JsonObject[] = [];
  type BoardEntry = { item: PlannerSnapshotItem; mandatoryBoardItems: JsonObject[]; trimmableBoardItems: JsonObject[] };
  const boardEntries: BoardEntry[] = [];
  for (const item of items) {
    const value = item.value as JsonObject;
    if (item.domain === "asset") {
      if (!foldedAssets.has(item.id)) mandatory.push(item);
    } else if (item.domain === "assignment") {
      if (!foldedAssignments.has(item.id)) mandatory.push(item);
    } else if (item.domain === "job") {
      if (!foldedJobs.has(item.id)) mandatory.push(item);
    } else if (item.domain === "coverage") {
      const actionable = (value.gaps as JsonValue[]).length > 0 || UNTESTED.includes(String(value.status));
      // 已折叠资产的非行动覆盖单元由 keptKeys 差集显式声明省略；其余非行动单元可裁剪，行动单元必留。
      if (actionable) mandatory.push(item);
      else if (!foldedAssets.has(String(value.assetId))) optional.push(item);
    } else if (item.domain === "test_item") {
      optional.push(item);
    } else if (item.domain === "roster") {
      optional.push(item);
    } else if (item.domain === "collab_board") {
      collabItems.push(item);
    } else if (item.domain === "board") {
      const mandatoryBoardItems: JsonObject[] = [];
      const trimmableBoardItems: JsonObject[] = [];
      const scopeAssignmentId = typeof value.assignmentId === "string" && value.assignmentId ? value.assignmentId : null;
      for (const boardItem of value.items as JsonObject[]) {
        const refs = (boardItem.assetRefs as string[]) ?? [];
        const itemAssignmentId = typeof boardItem.assignmentId === "string" && boardItem.assignmentId ? boardItem.assignmentId : scopeAssignmentId;
        const hitsColdAsset = refs.length > 0 && refs.every(ref => foldedAssets.has(ref)) && !itemAssignmentId;
        const hitsFoldedAssignment = Boolean(itemAssignmentId && foldedAssignments.has(itemAssignmentId));
        if (hitsColdAsset || hitsFoldedAssignment) {
          boardOmittedBase.push(boardItem);
        } else if (itemAssignmentId && !activeAssignments.has(itemAssignmentId)) {
          // 已结案分派的 Observer/历史看板条目在紧凑预算吃紧时按旧到新受控裁剪，并进入 board_item 显式省略声明。
          trimmableBoardItems.push(boardItem);
        } else {
          mandatoryBoardItems.push(boardItem);
        }
      }
      boardEntries.push({ item, mandatoryBoardItems, trimmableBoardItems });
    } else {
      mandatory.push(item);
    }
  }
  // 协同留言板按紧急度与新旧排序：仅最新 MAX_COMPACT_MANDATORY_COLLAB 条紧急消息固定入必留区，其余进入可选区按旧到新裁剪。
  const collabSeq = (item: PlannerSnapshotItem) => Number((item.value as JsonObject).sequence ?? 0);
  const isUrgentCollab = (item: PlannerSnapshotItem) => {
    const value = item.value as JsonObject;
    const mentions = Array.isArray(value.mentions) ? value.mentions as string[] : [];
    return mentions.includes("planner") || COMPACT_URGENT_COLLAB_KINDS.has(String(value.kind));
  };
  const urgentCollab = collabItems.filter(isUrgentCollab).sort((a, b) => collabSeq(b) - collabSeq(a) || a.id.localeCompare(b.id));
  const mandatoryCollab = urgentCollab.slice(0, MAX_COMPACT_MANDATORY_COLLAB);
  const optionalCollab = [...urgentCollab.slice(MAX_COMPACT_MANDATORY_COLLAB), ...collabItems.filter(item => !isUrgentCollab(item))]
    .sort((a, b) => collabSeq(b) - collabSeq(a) || a.id.localeCompare(b.id));
  mandatory.push(...mandatoryCollab);
  // 可选区保留优先级（尾部优先裁剪）：roster > test_item > collab_board(新->旧) > 非行动 coverage。
  const optionalRank = (item: PlannerSnapshotItem): number => {
    if (item.domain === "roster") return 0;
    if (item.domain === "test_item") return 1;
    if (item.domain === "collab_board") return 2;
    return 3;
  };
  const prioritizedOptional = [...optional, ...optionalCollab].sort((a, b) => optionalRank(a) - optionalRank(b) || (a.domain === "collab_board" ? collabSeq(b) - collabSeq(a) : a.id.localeCompare(b.id)));
  const activeSummaries = summaries.filter(summary => summary.state === "active").sort((a, b) => b.created_at_round - a.created_at_round || (a.summary_id < b.summary_id ? -1 : 1));
  const summaryEntries = activeSummaries.map(row => {
    const view = summaryView(row, engagementId);
    return { summaryId: view.summaryId, groupKey: view.groupKey, state: view.state, digest: view.digest, summaryText: view.summaryText, recoveryEntries: view.recoveryEntries, limitations: view.limitations, expand: view.expand };
  });
  const totalTrimmableBoardCount = boardEntries.reduce((sum, entry) => sum + entry.trimmableBoardItems.length, 0);
  const serialize = (keptOptional: PlannerSnapshotItem[], keptSummaries: typeof summaryEntries, keptTrimmableBoardCount: number, resume: JsonObject): { prompt: string; omittedCount: number } => {
    const boardItemsForPrompt: PlannerSnapshotItem[] = [];
    const boardOmitted: JsonObject[] = [...boardOmittedBase];
    let dropRemaining = Math.max(0, totalTrimmableBoardCount - keptTrimmableBoardCount);
    for (const entry of boardEntries) {
      const value = entry.item.value as JsonObject;
      const dropHere = Math.min(dropRemaining, entry.trimmableBoardItems.length);
      dropRemaining -= dropHere;
      if (dropHere > 0) boardOmitted.push(...entry.trimmableBoardItems.slice(0, dropHere));
      const keptHere = [...entry.mandatoryBoardItems, ...entry.trimmableBoardItems.slice(dropHere)];
      boardItemsForPrompt.push({ ...entry.item, value: { ...value, items: keptHere } } as unknown as PlannerSnapshotItem);
    }
    const keptItems = sortItems([...mandatory, ...boardItemsForPrompt, ...keptOptional]);
    const keptKeys = new Set(keptItems.map(itemKey));
    const omittedItems = items.filter(item => !keptKeys.has(itemKey(item))).map(item => ({ domain: item.domain, id: item.id, value: json(item.value) }));
    const keptSummaryIds = new Set(keptSummaries.map(entry => entry.summaryId));
    const omittedSummaries = activeSummaries.filter(row => !keptSummaryIds.has(row.summary_id)).map(row => ({ summaryId: row.summary_id, digest: summaryView(row, engagementId).digest }));
    const ranges = omittedRanges(omittedItems, boardOmitted, omittedSummaries);
    let omittedCount = omittedItems.length + boardOmitted.length + omittedSummaries.length;
    if (resume.truncated === true || resume.degraded === true) {
      ranges.push({ domain: "resume_delta", count: 1, firstId: null, lastId: null, digest: digest(json({ truncated: resume.truncated === true, degraded: resume.degraded === true, reasons: resume.reasons ?? [] })) });
      omittedCount += 1;
    }
    const compact: EbPlannerCompactModelInput = {
      version: "eb.planner.model-input/3",
      snapshot: { header, items: keptItems },
      undigestedLeads: {
        total: leadProtection.leadIds.length,
        leadIds: leadProtection.leadIds,
        topK: leadProtection.rows.slice(0, 8).map(lead => ({ leadId: lead.leadId, status: lead.status, priority: lead.priority, assetId: lead.assetId, statement: lead.body.statement, recoveryEntry: lead.body.recoveryEntry, limitations: lead.body.limitations })),
        query: { operation: "eb.lead.query" as const, engagementId, limit: 100 },
      },
      resumeDelta: resume,
      foldSummaries: keptSummaries,
      omissions: { omittedCount, omittedRanges: ranges, expandableSummaryIds: activeSummaries.map(row => row.summary_id), declared: true },
    };
    return { prompt: serializeOrderedCompactPlannerPrompt(compact), omittedCount };
  };
  const mandatoryCore = serialize([], [], 0, minimalResumeDelta(Number(resumeDelta.from_read_seq ?? 0), Number(resumeDelta.to_read_seq ?? header.authoritySeq)));
  const mandatoryByteLength = bytes(mandatoryCore.prompt);
  let keptOptional = [...prioritizedOptional];
  let keptSummaries = [...summaryEntries];
  let keptTrimmableBoardCount = totalTrimmableBoardCount;
  let resume = boundResumeDelta(resumeDelta);
  let current = serialize(keptOptional, keptSummaries, keptTrimmableBoardCount, resume);
  let guard = 0;
  while (bytes(current.prompt) > COMPACT_LIMIT && guard++ < 100000) {
    if (keptOptional.length) keptOptional = keptOptional.slice(0, -1);
    else if (keptTrimmableBoardCount > 0) keptTrimmableBoardCount -= 1;
    else if (keptSummaries.length) keptSummaries = keptSummaries.slice(0, -1);
    else if (resume.truncated !== true && Array.isArray(resume.added_ids) && (resume.added_ids as JsonValue[]).length > 0) resume = degradedResumeDelta(Number(resume.from_read_seq ?? 0), Number(resume.to_read_seq ?? header.authoritySeq), "resume_delta_budget_trimmed");
    else break;
    current = serialize(keptOptional, keptSummaries, keptTrimmableBoardCount, resume);
  }
  return { prompt: current.prompt, omittedCount: current.omittedCount, mandatoryByteLength };
}

export async function sealStateFold(tx: EbTransaction, principal: EbPrincipal, request: EbStateFoldSealRequest): Promise<JsonObject> {
  validateContract("ebStateFoldSealRequest", request);
  hostOnly(principal, request.engagementId);
  const sql = tx.sql;
  const engagementId = principal.engagementId;
  const prior = await priorRequest(tx, principal, "eb.state.fold.seal", json(request) as JsonObject);
  if (prior) return prior;
  const existing = await sql.get<{ status: string; prompt: string | null; prompt_digest: string; byte_length: number; mandatory_byte_length: number; omitted_count: number; snapshot_digest: string; created_at: string }>("SELECT * FROM eb_state_fold_seals WHERE engagement_id=? AND snapshot_id=?", engagementId, request.snapshotId);
  const row = await sql.get<{ header: string }>("SELECT header FROM eb_planner_snapshots WHERE snapshot_id=? AND engagement_id=? AND principal_id=?", request.snapshotId, engagementId, principal.id);
  if (!row) reject("封板快照不存在或归属无效");
  const header = JSON.parse(row.header) as PlannerSnapshotHeader;
  const items = (await sql.all<{ body: string }>("SELECT body FROM eb_planner_snapshot_items WHERE snapshot_id=? ORDER BY ordinal", request.snapshotId)).map(r => JSON.parse(r.body) as PlannerSnapshotItem);
  const { snapshotDigest, semanticDigest, ...body } = header;
  if (header.advisoryBrief !== undefined) validateAdvisoryBrief(header.advisoryBrief);
  if (header.scratchpad !== undefined) validatePlannerScratchpad(header.scratchpad);
  const digests = plannerSnapshotDigests(body, items);
  if (digests.snapshotDigest !== snapshotDigest || digests.semanticDigest !== semanticDigest || items.length !== header.totalItems) reject("封板快照与冻结摘要不符");
  const now = await sql.now();
  const finish = (status: "sealed" | "full_view_fallback" | "mandatory_input_too_large", prompt: string | null, promptDigest: string, byteLength: number, mandatoryByteLength: number, omittedCount: number) => {
    const result = { version: "eb.state.fold.seal/1", engagementId, snapshotId: request.snapshotId, snapshotDigest, status, promptDigest, byteLength, mandatoryByteLength, omittedCount, prompt, committedAt: now };
    validateContract("ebStateFoldSealResult", result);
    return result as unknown as JsonObject;
  };
  if (existing) return finish(existing.status as "sealed", existing.prompt, existing.prompt_digest, existing.byte_length, existing.mandatory_byte_length, existing.omitted_count);
  const fullPrompt = serializeOrderedPlannerPrompt({ header, items });
  const fullBytes = bytes(fullPrompt);
  const nodes = await sql.all<NodeRow>("SELECT * FROM eb_state_fold_nodes WHERE engagement_id=?", engagementId);
  const summaries = await sql.all<SummaryRow>("SELECT * FROM eb_state_fold_summaries WHERE engagement_id=?", engagementId);
  // resume_delta 绑定同次冻结 readSeq；fromSeq 取上一份冻结快照的水位。
  const priorHeaders = (await sql.all<{ header: string }>("SELECT header FROM eb_planner_snapshots WHERE engagement_id=? AND principal_id=?", engagementId, principal.id)).map(r => JSON.parse(r.header) as PlannerSnapshotHeader);
  const resumeFromSeq = priorHeaders.map(h => h.authoritySeq).filter(seq => seq < header.authoritySeq).sort((a, b) => b - a)[0] ?? 0;
  let resumeDelta: JsonObject = minimalResumeDelta(resumeFromSeq, header.authoritySeq);
  try {
    const pack = await buildContextPack(transactionStore(tx), engagementId, 8192, { readSeq: header.authoritySeq, resumeFromSeq, principalId: principal.id });
    if (pack.resume_delta) resumeDelta = { ...pack.resume_delta } as unknown as JsonObject;
  } catch { resumeDelta = degradedResumeDelta(resumeFromSeq, header.authoritySeq, "resume_delta_build_failed"); }
  let status: "sealed" | "full_view_fallback" | "mandatory_input_too_large";
  let prompt: string | null;
  let promptDigest: string;
  let byteLength: number;
  let mandatoryByteLength: number;
  let omittedCount: number;
  if (fullBytes <= COMPACT_LIMIT) {
    status = "full_view_fallback"; prompt = null; promptDigest = digest(fullPrompt); byteLength = fullBytes; mandatoryByteLength = fullBytes; omittedCount = 0;
  } else {
    const assembled = assembleCompact(header, items, nodes, summaries, resumeDelta, engagementId, await undigestedLeadProtection(tx, engagementId));
    mandatoryByteLength = assembled.mandatoryByteLength;
    if (assembled.mandatoryByteLength > COMPACT_LIMIT) {
      if (fullBytes <= FULL_LIMIT && fullPrompt.length <= FULL_LIMIT) {
        status = "full_view_fallback"; prompt = null; promptDigest = digest(fullPrompt); byteLength = fullBytes; omittedCount = 0;
      } else {
        status = "mandatory_input_too_large"; prompt = null; promptDigest = digest(fullPrompt); byteLength = fullBytes; omittedCount = assembled.omittedCount;
      }
    } else {
      const finalBytes = bytes(assembled.prompt);
      // 必留区≤48KiB 仍不足以封板：降级 resume/省略声明等最终开销可能把 prompt 推过上限。
      // 封板前复核最终字节，超限则回退 full_view / mandatory_input_too_large，绝不 sealed 超尺寸。
      if (finalBytes > COMPACT_LIMIT) {
        if (fullBytes <= FULL_LIMIT && fullPrompt.length <= FULL_LIMIT) {
          status = "full_view_fallback"; prompt = null; promptDigest = digest(fullPrompt); byteLength = fullBytes; omittedCount = 0;
        } else {
          status = "mandatory_input_too_large"; prompt = null; promptDigest = digest(fullPrompt); byteLength = fullBytes; omittedCount = assembled.omittedCount;
        }
      } else {
        status = "sealed"; prompt = assembled.prompt; promptDigest = digest(assembled.prompt); byteLength = finalBytes; omittedCount = assembled.omittedCount;
      }
    }
  }
  await sql.run("INSERT INTO eb_state_fold_seals(engagement_id,snapshot_id,principal_id,snapshot_digest,status,prompt,prompt_digest,byte_length,mandatory_byte_length,omitted_count,policy_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", engagementId, request.snapshotId, principal.id, snapshotDigest, status, prompt, promptDigest, byteLength, mandatoryByteLength, omittedCount, EZ_STATE_FOLD_POLICY.version, now);
  const result = finish(status, prompt, promptDigest, byteLength, mandatoryByteLength, omittedCount);
  return rememberRequest(tx, principal, "eb.state.fold.seal", json(request) as JsonObject, result);
}
