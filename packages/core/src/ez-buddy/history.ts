import { createHash } from "node:crypto";
import { createHmac, timingSafeEqual } from "node:crypto";
import { InvalidCursorError } from "../cursor-key.js";
import type {
  EbContextAbortRequest,
  EbContextCommitRequest,
  EbContextCommitResult,
  EbContextInstallRequest,
  EbContextInstallResult,
  EbContextOperationGetRequest,
  EbContextOperationState,
  EbContextPrepareRequest,
  EbContextPrepareResult,
  EbContextQueryRequest,
  EbContextQueryResult,
  EbContextRecoveryListRequest,
  EbContextRecoveryListResult,
  EbContextSummaryRecordRequest,
  EbContextSummaryRecordResult,
  EbFence,
  EbHistoryAppendRequest,
  EbHistoryAppendResult,
  EbHistoryBarrierRequest,
  EbHistoryBarrierResult,
  EbHistoryBranchCreateRequest,
  EbHistoryBranchCreateResult,
  EbHistoryDispositionRequest,
  EbHistoryDispositionResult,
  EbHistoryFrontierRequest,
  EbHistoryRecallRequest,
  EbHistoryRecallResult,
  EbHistorySearchItem,
  EbHistorySearchRequest,
  EbHistoryFrontierResult,
  EbHistorySessionOpenRequest,
  EbHistorySessionOpenResult,
  EbHistorySourceRef,
  EbPrincipal,
  JsonObject,
  JsonValue,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { digest, assertJsonValue, canonicalJson } from "./digest.js";
import { decodeContextRevisionRow, encodeContextRevisionBody, type ContextRevisionStorageRow } from "./context-codec.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";

type HistoryHead = { sequence: number; head_hash: string | null; durable_head: string | null; revision: number };
type HistorySegment = { sequence: number; event_id: string; parent_event_id: string | null; content_hash: string; previous_hash: string | null; content_ref: string; descriptor_digest: string; body: string; ready: number };
type CompactionRow = {
  engagement_id: string; session_id: string; branch_id: string; operation_id: string; request_id: string; fence_body: string;
  base_revision: number; retain_from_event_id: string; through_sequence: number; host_sections: string; original_event_ids: string;
  retained_event_ids: string; discarded_event_ids: string; state: "prepared" | "summary_generated" | "committed" | "aborted";
  summary_manifest_id: string | null; context_revision: number | null; body: string;
};

const SUMMARY_SECTIONS = ["scope", "confirmedFacts", "undigestedLeads", "authSession", "negativeResults", "unpersistedObservations", "currentPosition", "nextActions"] as const;

function requirePrincipalScope(principal: EbPrincipal, engagementId: string): void {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", "历史权威只接受当前项目的可信主机");
}

function requireMainBranch(branchId: string): asserts branchId is "main" {
  if (branchId !== "main") throw new DomainError("validation_error", "P0 历史只支持 main 分支");
}

function requireSequence(sequence: number, field: string): void {
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new DomainError("validation_error", `${field} 必须是非负安全整数`);
}

function requireFence(fence: EbFence): void {
  if (!fence || typeof fence !== "object") throw new DomainError("validation_error", "历史 fence 无效");
  for (const key of ["workItemId", "runId", "attemptId", "owner"] as const) if (typeof fence[key] !== "string" || !fence[key]) throw new DomainError("validation_error", `历史 fence.${key} 无效`);
  for (const key of ["generation", "managerEpoch"] as const) if (!Number.isSafeInteger(fence[key]) || fence[key] < 0) throw new DomainError("validation_error", `历史 fence.${key} 无效`);
}

function parseJson<T>(value: string, label: string): T {
  try { return JSON.parse(value) as T; } catch { throw new DomainError("conflict", `${label} 损坏`); }
}

async function requireSession(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<{ mode: string; work_run_id: string | null; attempt_id: string | null; generation: number | null; owner_host: string | null }> {
  if (!sessionId.trim()) throw new DomainError("validation_error", "历史会话标识不能为空");
  const row = await tx.sql.get<{ mode: string; work_run_id: string | null; attempt_id: string | null; generation: number | null; owner_host: string | null }>("SELECT mode,work_run_id,attempt_id,generation,owner_host FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  if (!row) throw new DomainError("authorization_error", "历史会话没有持久 Artifact 绑定");
  if (row.owner_host !== null && row.owner_host !== principal.id) throw new DomainError("authorization_error", "历史会话属于其他主机");
  return row;
}

async function requireOpenGate(tx: EbTransaction, principal: EbPrincipal): Promise<void> {
  const row = await tx.sql.get<{ owner_host: string; launch_gate: string }>("SELECT owner_host,launch_gate FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (!row || row.owner_host !== principal.id) throw new DomainError("authorization_error", "生命周期控制面不属于当前主机");
  if (row.launch_gate !== "open") throw new DomainError("stale_version", "启动门已关闭，不能安装迟到的上下文");
}

async function ensureHistorySession(tx: EbTransaction, principal: EbPrincipal, sessionId: string, fence?: EbFence): Promise<void> {
  const artifact = await requireSession(tx, principal, sessionId);
  const existing = await tx.sql.get<{ work_run_id: string | null; body: string }>("SELECT work_run_id,body FROM eb_history_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  const body = canonicalJson({ fence: fence ?? null });
  if (!existing) {
    await tx.sql.run("INSERT INTO eb_history_sessions(engagement_id,session_id,work_run_id,active_branch,body) VALUES(?,?,?,'main',?)", principal.engagementId, sessionId, artifact.work_run_id, body);
    await tx.sql.run("INSERT INTO eb_history_branches(engagement_id,session_id,branch_id,parent_branch_id,fork_event_id,body) VALUES(?,?, 'main',NULL,NULL,?) ON CONFLICT(engagement_id,session_id,branch_id) DO NOTHING", principal.engagementId, sessionId, canonicalJson({ active: true }));
    return;
  }
  if (existing.work_run_id !== null && artifact.work_run_id !== null && existing.work_run_id !== artifact.work_run_id) throw new DomainError("conflict", "历史会话已绑定其他 WorkRun");
  const current = parseJson<{ fence: EbFence | null }>(existing.body, "历史会话");
  if (fence) {
    if (current.fence && digest(current.fence) !== digest(fence)) throw new DomainError("conflict", "历史会话 fence 已变化");
    await tx.sql.run("UPDATE eb_history_sessions SET work_run_id=COALESCE(?,work_run_id),body=? WHERE engagement_id=? AND session_id=?", artifact.work_run_id, body, principal.engagementId, sessionId);
  }
}

async function readHead(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<HistoryHead> {
  await ensureHistorySession(tx, principal, sessionId);
  await tx.sql.run("INSERT INTO eb_history_heads(engagement_id,session_id,branch_id,sequence,head_hash,durable_head,revision) VALUES(?,?, 'main',0,NULL,NULL,0) ON CONFLICT(engagement_id,session_id,branch_id) DO NOTHING", principal.engagementId, sessionId);
  return (await tx.sql.get<HistoryHead>("SELECT sequence,head_hash,durable_head,revision FROM eb_history_heads WHERE engagement_id=? AND session_id=? AND branch_id='main'", principal.engagementId, sessionId)) ?? { sequence: 0, head_hash: null, durable_head: null, revision: 0 };
}

function sourceRef(engagementId: string, sessionId: string, sequence: number, hash: string): EbHistorySourceRef {
  return { ref: `history:${engagementId}:${sessionId}:main:${sequence}`, hash, watermark: sequence, visibility: "shared", assignmentId: null };
}

function appendResult(request: EbHistoryAppendRequest, ref: EbHistorySourceRef, watermark: number): EbHistoryAppendResult {
  return { ...ref, sessionId: request.sessionId, branchId: "main", sequence: request.sequence, watermark, sourceRef: { ...ref } };
}

async function advanceHead(tx: EbTransaction, principal: EbPrincipal, sessionId: string, head: HistoryHead): Promise<HistoryHead> {
  let sequence = head.sequence;
  let headHash = head.head_hash;
  let durableHead = head.durable_head ?? head.head_hash;
  while (true) {
    const next = await tx.sql.get<HistorySegment>("SELECT sequence,event_id,parent_event_id,content_hash,previous_hash,content_ref,descriptor_digest,body,ready FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, sessionId, sequence + 1);
    if (!next || next.ready !== 1) break;
    if ((sequence === 0 && next.previous_hash !== null) || (sequence > 0 && next.previous_hash !== headHash)) break;
    sequence = next.sequence;
    headHash = next.content_hash;
    durableHead = next.event_id;
  }
  if (sequence !== head.sequence || headHash !== head.head_hash || durableHead !== head.durable_head) await tx.sql.run("UPDATE eb_history_heads SET sequence=?,head_hash=?,durable_head=?,revision=revision+1 WHERE engagement_id=? AND session_id=? AND branch_id='main'", sequence, headHash, durableHead, principal.engagementId, sessionId);
  return { sequence, head_hash: headHash, durable_head: durableHead, revision: head.revision + (sequence !== head.sequence || headHash !== head.head_hash || durableHead !== head.durable_head ? 1 : 0) };
}

export async function appendHistory(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryAppendRequest): Promise<EbHistoryAppendResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireMainBranch(request.branchId);
  if (!Number.isSafeInteger(request.sequence) || request.sequence < 1) throw new DomainError("validation_error", "历史 sequence 必须从 1 开始");
  const prior = await priorRequest(tx, principal, "eb.history.append", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbHistoryAppendResult;
  assertJsonValue(request.event);
  if (Array.isArray(request.event) || request.event === null) throw new DomainError("validation_error", "历史 event 必须是 JSON 对象");
  const canonicalEvent = canonicalJson(request.event);
  await requireSession(tx, principal, request.sessionId);
  const head = await readHead(tx, principal, request.sessionId);
  const hash = digest(request.event);
  const ref = sourceRef(principal.engagementId, request.sessionId, request.sequence, hash);
  const existing = await tx.sql.get<HistorySegment>("SELECT sequence,event_id,parent_event_id,content_hash,previous_hash,content_ref,descriptor_digest,body,ready FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sessionId, request.sequence);
  if (existing) {
    if (existing.content_hash !== hash || existing.previous_hash !== request.previousHash || existing.body !== canonicalEvent) throw new DomainError("idempotency_conflict", "历史序号已绑定不同原文");
    const current = await readHead(tx, principal, request.sessionId);
    return appendResult(request, ref, current.sequence);
  }
  if (request.sequence <= head.sequence) throw new DomainError("conflict", "历史序号已经越过当前连续水位");
  const previous = request.sequence > 1 ? await tx.sql.get<{ content_hash: string; event_id: string }>("SELECT content_hash,event_id FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sessionId, request.sequence - 1) : undefined;
  if (previous && request.previousHash !== previous.content_hash) throw new DomainError("conflict", "历史 previousHash 与前一段不符");
  await tx.sql.run("INSERT INTO eb_history_segments(engagement_id,session_id,sequence,branch_id,event_id,parent_event_id,content_ref,content_hash,previous_hash,descriptor_digest,body,ready) VALUES(?,?,?,?,?,?,?,?,?,?,?,1)", principal.engagementId, request.sessionId, request.sequence, "main", ref.ref, previous?.event_id ?? null, ref.ref, hash, request.previousHash, digest({ ref: ref.ref, event: request.event }), canonicalEvent);
  const advanced = await advanceHead(tx, principal, request.sessionId, head);
  const output = appendResult(request, ref, advanced.sequence);
  await rememberRequest(tx, principal, "eb.history.append", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function historyBarrier(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryBarrierRequest): Promise<EbHistoryBarrierResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireMainBranch(request.branchId);
  requireSequence(request.throughSequence, "throughSequence");
  const head = await readHead(tx, principal, request.sessionId);
  const advanced = await advanceHead(tx, principal, request.sessionId, head);
  return { sessionId: request.sessionId, branchId: "main", complete: advanced.sequence >= request.throughSequence, watermark: advanced.sequence, headHash: advanced.head_hash as string | null };
}

export async function openHistorySession(tx: EbTransaction, principal: EbPrincipal, request: EbHistorySessionOpenRequest): Promise<EbHistorySessionOpenResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireFence(request.fence);
  const prior = await priorRequest(tx, principal, "eb.history.session.open", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbHistorySessionOpenResult;
  const artifact = await requireSession(tx, principal, request.sessionId);
  if (artifact.work_run_id !== null && artifact.work_run_id !== request.fence.runId) throw new DomainError("conflict", "历史会话与 WorkRun 不匹配");
  await ensureHistorySession(tx, principal, request.sessionId, request.fence);
  const head = await readHead(tx, principal, request.sessionId);
  const output: EbHistorySessionOpenResult = { sessionId: request.sessionId, branchId: "main", activeBranch: "main", revision: head.revision, sourceWatermark: head.sequence, state: "open" };
  await rememberRequest(tx, principal, "eb.history.session.open", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function createHistoryBranch(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryBranchCreateRequest): Promise<EbHistoryBranchCreateResult> {
  requirePrincipalScope(principal, request.engagementId);
  const prior = await priorRequest(tx, principal, "eb.history.branch.create", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbHistoryBranchCreateResult;
  await ensureHistorySession(tx, principal, request.sessionId);
  if (request.parentBranchId !== "main") throw new DomainError("validation_error", "当前压缩只允许从 main 建立记录分支");
  await tx.sql.run("INSERT INTO eb_history_branches(engagement_id,session_id,branch_id,parent_branch_id,fork_event_id,body) VALUES(?,?,?,?,?,?) ON CONFLICT(engagement_id,session_id,branch_id) DO NOTHING", principal.engagementId, request.sessionId, request.branchId, request.parentBranchId, request.forkEventId, canonicalJson({ active: false }));
  const output: EbHistoryBranchCreateResult = { sessionId: request.sessionId, branchId: request.branchId, parentBranchId: request.parentBranchId, forkEventId: request.forkEventId, activeBranch: "main" };
  await rememberRequest(tx, principal, "eb.history.branch.create", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function historyFrontier(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryFrontierRequest): Promise<EbHistoryFrontierResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireMainBranch(request.branchId);
  const head = await readHead(tx, principal, request.sessionId);
  const advanced = await advanceHead(tx, principal, request.sessionId, head);
  const rows = await tx.sql.all<{ sequence: number }>("SELECT sequence FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' ORDER BY sequence", principal.engagementId, request.sessionId);
  const present = new Set(rows.map(row => Number(row.sequence)));
  const max = rows.length ? Number(rows[rows.length - 1]!.sequence) : advanced.sequence;
  const gaps: number[] = [];
  for (let sequence = advanced.sequence + 1; sequence <= max; sequence += 1) if (!present.has(sequence)) gaps.push(sequence);
  const authority = await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events WHERE payload LIKE ?", `%${request.sessionId}%`);
  return { sessionId: request.sessionId, branchId: "main", activeBranch: "main", durableThrough: advanced.sequence, durableHead: advanced.head_hash, gaps, authorityReadSeq: Number(authority?.seq ?? 0), executionReadSeq: 0, artifactCatalogWatermark: 0, artifactIndexWatermark: 0, indexStatus: "available", sidecarStatus: "available", incomplete: gaps.length > 0 };
}

function contextBody(sessionId: string, revision: number, sourceWatermark: number, messages: JsonValue[], valueDigest: string, metadata: JsonObject = {}): JsonObject {
  return { sessionId, revision, sourceWatermark, digest: valueDigest, messages, ...metadata };
}

async function readContext(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<EbContextQueryResult> {
  await ensureHistorySession(tx, principal, sessionId);
  const head = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  if (!head) { const empty: JsonValue[] = []; return { sessionId, revision: 0, digest: digest(empty), sourceWatermark: 0, messages: empty }; }
  return readContextRevision(tx, principal.engagementId, sessionId, head.revision);
}

/** 读取并核验指定会话修订（head 或历史 revision）的上下文原文：标识、摘要或原文损坏一律 fail-closed；eb.checkpoint.get 据此按检查点回读历史修订而非 head。 */
export async function readContextRevision(tx: EbTransaction, engagementId: string, sessionId: string, revision: number): Promise<EbContextQueryResult> {
  const row = await tx.sql.get<ContextRevisionStorageRow>("SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", engagementId, sessionId, revision);
  if (!row) throw new DomainError("conflict", "上下文指针缺少对应修订原文");
  const body = await decodeContextRevisionRow(row) as { sessionId: string; revision: number; sourceWatermark: number; digest: string; messages: JsonValue[]; summaryManifestId?: string; originalEventIds?: string[] };
  if (body.sessionId !== sessionId || body.revision !== revision || !Array.isArray(body.messages) || !/^sha256:[a-f0-9]{64}$/.test(body.digest)) throw new DomainError("conflict", "上下文修订原文损坏");
  assertJsonValue(body.messages);
  if (body.digest !== digest(body.messages)) throw new DomainError("conflict", "上下文修订摘要不一致");
  if (body.summaryManifestId !== undefined && !body.summaryManifestId.trim()) throw new DomainError("conflict", "上下文摘要标识无效");
  if (body.originalEventIds !== undefined && (!Array.isArray(body.originalEventIds) || body.originalEventIds.some(id => !id.trim()))) throw new DomainError("conflict", "上下文原始事件闭包无效");
  return { sessionId, revision: body.revision, digest: body.digest, sourceWatermark: body.sourceWatermark, messages: body.messages, ...(body.summaryManifestId !== undefined ? { summaryManifestId: body.summaryManifestId } : {}), ...(body.originalEventIds !== undefined ? { originalEventIds: body.originalEventIds } : {}) };
}

/** 规范定义的连续链摘要：chain(k) = sha256(prevChain + ":" + digest_k)，首版 prevChain 为空串；确定性且与压缩编码无关。 */
export function contextChainDigest(previousChainDigest: string | null, valueDigest: string): string {
  return `sha256:${createHash("sha256").update(`${previousChainDigest ?? ""}:${valueDigest}`).digest("hex")}`;
}

/** 读取某会话连续的链摘要序列（revision 1..N），缺失的历史修订按同一公式由原文摘要补算，保证连续链不断裂。 */
export async function contextChainDigests(tx: EbTransaction, engagementId: string, sessionId: string, throughRevision?: number): Promise<Map<number, string>> {
  const rows = await tx.sql.all<{ revision: number; body: string; body_compressed: Uint8Array | Buffer | null; storage_encoding: string | null; chain_digest: string | null }>(
    `SELECT revision,body,body_compressed,storage_encoding,chain_digest FROM eb_context_revisions WHERE engagement_id=? AND session_id=? ${throughRevision !== undefined ? "AND revision<=?" : ""} ORDER BY revision`,
    ...(throughRevision !== undefined ? [engagementId, sessionId, throughRevision] : [engagementId, sessionId]),
  );
  const chains = new Map<number, string>();
  let previous: string | null = null;
  for (const [index, row] of rows.entries()) {
    if (row.revision !== index + 1) throw new DomainError("conflict", "上下文修订序列不连续");
    const body = await decodeContextRevisionRow(row) as { digest?: unknown };
    if (typeof body.digest !== "string") throw new DomainError("conflict", "上下文修订原文损坏");
    previous = contextChainDigest(previous, body.digest);
    if (row.chain_digest !== null && row.chain_digest !== previous) throw new DomainError("conflict", "上下文修订链摘要与原文不符");
    chains.set(row.revision, previous);
  }
  return chains;
}

async function nextChainDigest(tx: EbTransaction, engagementId: string, sessionId: string, currentRevision: number, valueDigest: string): Promise<string> {
  const previous = currentRevision > 0 ? (await contextChainDigests(tx, engagementId, sessionId, currentRevision)).get(currentRevision) ?? null : null;
  return contextChainDigest(previous ?? null, valueDigest);
}

async function hydrateContextInstallResult(tx: EbTransaction, engagementId: string, receipt: JsonObject): Promise<EbContextInstallResult> {
  const { sessionId, revision, digest: receiptDigest, sourceWatermark, messages } = receipt;
  if (typeof sessionId !== "string" || !Number.isSafeInteger(revision) || Number(revision) < 1 || typeof receiptDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(receiptDigest) || !Number.isSafeInteger(sourceWatermark) || Number(sourceWatermark) < 0) {
    throw new DomainError("conflict", "上下文回执损坏");
  }
  const rev = Number(revision);
  const wm = Number(sourceWatermark);
  // 向后兼容升级前已落库含 messages 的 5 键回执，同时剔除任何多余键。
  if (Array.isArray(messages)) {
    assertJsonValue(messages);
    if (digest(messages) !== receiptDigest) throw new DomainError("conflict", "上下文回执摘要不一致");
    return { sessionId, revision: rev, digest: receiptDigest, sourceWatermark: wm, messages };
  }
  const row = await tx.sql.get<ContextRevisionStorageRow>("SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", engagementId, sessionId, rev);
  if (!row) throw new DomainError("conflict", "上下文回执缺少对应修订原文");
  const body = await decodeContextRevisionRow(row) as { sessionId?: unknown; revision?: unknown; sourceWatermark?: unknown; digest?: unknown; messages?: unknown };
  if (body.sessionId !== sessionId || body.revision !== rev || body.sourceWatermark !== wm || body.digest !== receiptDigest || !Array.isArray(body.messages)) {
    throw new DomainError("conflict", "上下文修订原文损坏");
  }
  assertJsonValue(body.messages);
  if (digest(body.messages) !== receiptDigest) throw new DomainError("conflict", "上下文修订摘要不一致");
  return { sessionId, revision: rev, digest: receiptDigest, sourceWatermark: wm, messages: body.messages };
}

export async function installContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextInstallRequest): Promise<EbContextInstallResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireSequence(request.expectedRevision, "expectedRevision");
  requireSequence(request.sourceWatermark, "sourceWatermark");
  assertJsonValue(request.messages);
  if (!Array.isArray(request.messages)) throw new DomainError("validation_error", "messages 必须是 JSON 数组");
  const prior = await priorRequest(tx, principal, "eb.context.install", request as unknown as JsonObject);
  if (prior) return hydrateContextInstallResult(tx, request.engagementId, prior);
  await requireSession(tx, principal, request.sessionId);
  await requireOpenGate(tx, principal);
  const barrier = await historyBarrier(tx, principal, { engagementId: request.engagementId, sessionId: request.sessionId, branchId: "main", throughSequence: request.sourceWatermark });
  if (!barrier.complete) throw new DomainError("conflict", "历史原文尚未连续归档，不能安装上下文");
  const current = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", request.engagementId, request.sessionId);
  const currentRevision = current?.revision ?? 0;
  const valueDigest = digest(request.messages);
  if (currentRevision !== request.expectedRevision) {
    const latest = currentRevision > 0 ? await tx.sql.get<ContextRevisionStorageRow>("SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", request.engagementId, request.sessionId, currentRevision) : undefined;
    if (latest) {
      const body = await decodeContextRevisionRow(latest) as { sessionId?: unknown; revision?: unknown; sourceWatermark?: unknown; digest?: unknown; messages?: unknown };
      if (body.sourceWatermark === request.sourceWatermark && body.digest === valueDigest) {
        if (body.sessionId !== request.sessionId || body.revision !== currentRevision || !Array.isArray(body.messages)) throw new DomainError("conflict", "上下文修订原文损坏");
        assertJsonValue(body.messages);
        if (digest(body.messages) !== valueDigest) throw new DomainError("conflict", "上下文修订摘要不一致");
        const compactReceipt = { sessionId: request.sessionId, revision: currentRevision, digest: valueDigest, sourceWatermark: request.sourceWatermark };
        const output = { ...compactReceipt, messages: body.messages } satisfies EbContextInstallResult;
        await rememberRequest(tx, principal, "eb.context.install", request as unknown as JsonObject, compactReceipt as unknown as JsonObject);
        return output;
      }
    }
    throw new DomainError("conflict", "ContextRevision expectedRevision 已过期");
  }
  const revision = currentRevision + 1;
  const compactReceipt = { sessionId: request.sessionId, revision, digest: valueDigest, sourceWatermark: request.sourceWatermark };
  const output = { ...compactReceipt, messages: request.messages } satisfies EbContextInstallResult;
  const encoded = await encodeContextRevisionBody(contextBody(request.sessionId, revision, request.sourceWatermark, request.messages, valueDigest));
  await tx.sql.run("INSERT INTO eb_context_revisions(engagement_id,session_id,revision,body,body_compressed,storage_encoding,chain_digest) VALUES(?,?,?,?,?,?,?)", request.engagementId, request.sessionId, revision, encoded.body, Buffer.from(encoded.bodyCompressed.buffer, encoded.bodyCompressed.byteOffset, encoded.bodyCompressed.byteLength), encoded.storageEncoding, await nextChainDigest(tx, request.engagementId, request.sessionId, currentRevision, valueDigest));
  if (!current) await tx.sql.run("INSERT INTO eb_context_heads(engagement_id,session_id,revision) VALUES(?,?,?)", request.engagementId, request.sessionId, revision);
  else { const changed = await tx.sql.run("UPDATE eb_context_heads SET revision=? WHERE engagement_id=? AND session_id=? AND revision=?", revision, request.engagementId, request.sessionId, currentRevision); if (changed.changes !== 1) throw new DomainError("stale_version", "ContextRevision 并发提交失败"); }
  await rememberRequest(tx, principal, "eb.context.install", request as unknown as JsonObject, compactReceipt as unknown as JsonObject);
  return output;
}

export async function queryContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextQueryRequest): Promise<EbContextQueryResult> {
  requirePrincipalScope(principal, request.engagementId);
  return readContext(tx, principal, request.sessionId);
}

function toolCalls(event: JsonObject): string[] {
  if (event.type !== "message_end") return [];
  const message = event.message as JsonObject | undefined;
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.filter((part): part is JsonObject => Boolean(part && typeof part === "object" && !Array.isArray(part) && (part as JsonObject).type === "toolCall" && typeof (part as JsonObject).id === "string")).map(part => String(part.id));
}

function toolResultId(event: JsonObject): string | null {
  if (event.type !== "message_end") return null;
  const message = event.message as JsonObject | undefined;
  if (!message || message.role !== "toolResult" || typeof message.toolCallId !== "string") return null;
  return message.toolCallId;
}

async function assertBoundary(tx: EbTransaction, principal: EbPrincipal, sessionId: string, throughSequence: number, retainFromEventId: string): Promise<number> {
  const target = await tx.sql.get<{ sequence: number }>("SELECT sequence FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND event_id=?", principal.engagementId, sessionId, retainFromEventId);
  if (!target) throw new DomainError("history_ingest_gap", "切分点缺少已归档原文事件");
  const cut = Number(target.sequence);
  if (cut < 1 || cut > throughSequence) throw new DomainError("invalid_compaction_boundary", "切分点超出压缩水位");
  const rows = await tx.sql.all<{ sequence: number; body: string }>("SELECT sequence,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence<=? ORDER BY sequence", principal.engagementId, sessionId, throughSequence);
  const pending = new Set<string>();
  for (const row of rows) {
    const event = parseJson<JsonObject>(row.body, "历史事件");
    const sequence = Number(row.sequence);
    if (sequence < cut) {
      for (const id of toolCalls(event)) pending.add(id);
      const result = toolResultId(event);
      if (result) pending.delete(result);
    }
  }
  if (pending.size) {
    for (const row of rows) {
      if (Number(row.sequence) < cut) continue;
      const event = parseJson<JsonObject>(row.body, "历史事件");
      const result = toolResultId(event);
      if (result && pending.has(result)) throw new DomainError("invalid_compaction_boundary", "切分点落在 assistant(toolCall) 与 toolResult 之间");
    }
  }
  return cut;
}

function compactionOutput(row: CompactionRow): EbContextOperationState {
  return { sessionId: row.session_id, operationId: row.operation_id, state: row.state, baseRevision: row.base_revision, retainFromEventId: row.retain_from_event_id, throughSequence: row.through_sequence, originalEventIds: parseJson<string[]>(row.original_event_ids, "originalEventIds"), retainedEventIds: parseJson<string[]>(row.retained_event_ids, "retainedEventIds"), discardedEventIds: parseJson<string[]>(row.discarded_event_ids, "discardedEventIds"), summaryManifestId: row.summary_manifest_id, contextRevision: row.context_revision };
}

export async function prepareContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextPrepareRequest): Promise<EbContextPrepareResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireFence(request.fence);
  requireSequence(request.baseRevision, "baseRevision");
  requireSequence(request.throughSequence, "throughSequence");
  assertJsonValue(request.hostSections);
  const prior = await priorRequest(tx, principal, "eb.context.prepare", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbContextPrepareResult;
  const artifact = await requireSession(tx, principal, request.sessionId);
  if (artifact.work_run_id !== null && artifact.work_run_id !== request.fence.runId) throw new DomainError("conflict", "压缩请求与历史会话 WorkRun 不匹配");
  await ensureHistorySession(tx, principal, request.sessionId, request.fence);
  const head = await readHead(tx, principal, request.sessionId);
  const advanced = await advanceHead(tx, principal, request.sessionId, head);
  if (advanced.sequence < request.throughSequence) throw new DomainError("history_ingest_gap", "原文屏障存在缺口，禁止摘要");
  const current = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", request.engagementId, request.sessionId);
  const currentRevision = current?.revision ?? 0;
  if (currentRevision !== request.baseRevision) throw new DomainError("stale_version", "压缩基线 ContextRevision 已过期");
  const cut = await assertBoundary(tx, principal, request.sessionId, request.throughSequence, request.retainFromEventId);
  const originalEventIds: string[] = [];
  const retainedEventIds: string[] = [];
  const discardedEventIds: string[] = [];
  for (let sequence = 1; sequence <= request.throughSequence; sequence += 1) {
    const row = await tx.sql.get<{ event_id: string }>("SELECT event_id FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sessionId, sequence);
    if (!row) throw new DomainError("history_ingest_gap", "原文事件缺失");
    originalEventIds.push(row.event_id);
    if (sequence >= cut) retainedEventIds.push(row.event_id); else discardedEventIds.push(row.event_id);
  }
  const output: EbContextPrepareResult = { sessionId: request.sessionId, operationId: request.operationId, state: "prepared", baseRevision: request.baseRevision, retainFromEventId: request.retainFromEventId, throughSequence: request.throughSequence, originalEventIds, retainedEventIds, discardedEventIds, hostSections: request.hostSections };
  await tx.sql.run("INSERT INTO eb_history_compactions(engagement_id,session_id,branch_id,operation_id,request_id,fence_body,base_revision,retain_from_event_id,through_sequence,host_sections,original_event_ids,retained_event_ids,discarded_event_ids,state,body) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?, 'prepared',?)", principal.engagementId, request.sessionId, "main", request.operationId, request.requestId, canonicalJson(request.fence), request.baseRevision, request.retainFromEventId, request.throughSequence, canonicalJson(request.hostSections), canonicalJson(originalEventIds), canonicalJson(retainedEventIds), canonicalJson(discardedEventIds), canonicalJson(output));
  await rememberRequest(tx, principal, "eb.context.prepare", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function recordContextSummary(tx: EbTransaction, principal: EbPrincipal, request: EbContextSummaryRecordRequest): Promise<EbContextSummaryRecordResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireFence(request.fence);
  const prior = await priorRequest(tx, principal, "eb.context.summary.record", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbContextSummaryRecordResult;
  const row = await tx.sql.get<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? AND session_id=? AND operation_id=?", principal.engagementId, request.sessionId, request.operationId);
  if (!row) throw new DomainError("conflict", "压缩操作不存在");
  if (row.state === "committed" || row.state === "aborted") throw new DomainError("conflict", "压缩操作已处置");
  if (row.state !== "prepared") throw new DomainError("conflict", "摘要已记录");
  if (canonicalJson(request.fence) !== row.fence_body) throw new DomainError("authorization_error", "摘要请求与压缩操作 fence 不符");
  const host = parseJson<JsonObject>(row.host_sections, "hostSections");
  const sections = request.summary.sections;
  if (!sections || typeof sections !== "object" || Array.isArray(sections)) throw new DomainError("validation_error", "摘要 sections 无效");
  const keys = Object.keys(sections).sort();
  const expected = [...SUMMARY_SECTIONS].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) throw new DomainError("validation_error", "摘要必须固定包含 8 个段落");
  if (digest((sections as JsonObject).scope) !== digest(host.scope) || digest((sections as JsonObject).undigestedLeads) !== digest(host.undigestedLeads)) throw new DomainError("conflict", "模型不得改写宿主不可变摘要段");
  const original = parseJson<string[]>(row.original_event_ids, "originalEventIds");
  if (digest(request.summary.originalEventIds) !== digest(original)) throw new DomainError("conflict", "摘要 originalEventIds 与准备阶段不一致");
  const manifestBody = { ...request.summary, summaryManifestId: request.summaryManifestId, operationId: request.operationId, sessionId: request.sessionId };
  await tx.sql.run("INSERT INTO eb_summary_manifests(engagement_id,session_id,manifest_id,operation_id,body) VALUES(?,?,?,?,?)", principal.engagementId, request.sessionId, request.summaryManifestId, request.operationId, canonicalJson(manifestBody));
  const changed = await tx.sql.run("UPDATE eb_history_compactions SET state='summary_generated',summary_manifest_id=? WHERE engagement_id=? AND session_id=? AND operation_id=? AND state='prepared'", request.summaryManifestId, principal.engagementId, request.sessionId, request.operationId);
  if (changed.changes !== 1) throw new DomainError("stale_version", "压缩状态并发变化");
  const output: EbContextSummaryRecordResult = { sessionId: request.sessionId, operationId: request.operationId, state: "summary_generated", summaryManifestId: request.summaryManifestId };
  await rememberRequest(tx, principal, "eb.context.summary.record", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function commitContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextCommitRequest): Promise<EbContextCommitResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireFence(request.fence);
  requireSequence(request.baseRevision, "baseRevision");
  const prior = await priorRequest(tx, principal, "eb.context.commit", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbContextCommitResult;
  const row = await tx.sql.get<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? AND session_id=? AND operation_id=?", principal.engagementId, request.sessionId, request.operationId);
  if (!row) throw new DomainError("conflict", "压缩操作不存在");
  if (row.state === "aborted") throw new DomainError("conflict", "压缩操作已终止");
  if (row.state !== "summary_generated" && row.state !== "committed") throw new DomainError("conflict", "压缩操作尚未生成摘要");
  if (canonicalJson(request.fence) !== row.fence_body) throw new DomainError("authorization_error", "压缩提交与操作 fence 不符");
  const sessionFence = await tx.sql.get<{ body: string }>("SELECT body FROM eb_history_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, request.sessionId);
  if (!sessionFence) throw new DomainError("conflict", "压缩会话不存在");
  const sessionBody = parseJson<{ fence: EbFence | null }>(sessionFence.body, "压缩会话");
  if (!sessionBody.fence || digest(sessionBody.fence) !== digest(request.fence)) throw new DomainError("authorization_error", "压缩提交与会话 fence 不符");
  if (row.state === "committed") return parseJson<EbContextCommitResult>(row.body, "压缩提交结果");
  if (row.summary_manifest_id !== request.summaryManifestId) throw new DomainError("conflict", "提交与摘要 manifest 不匹配");
  const manifest = await tx.sql.get<{ body: string }>("SELECT body FROM eb_summary_manifests WHERE engagement_id=? AND session_id=? AND manifest_id=?", principal.engagementId, request.sessionId, request.summaryManifestId);
  if (!manifest) throw new DomainError("history_ingest_gap", "摘要 manifest 缺失");
  const manifestBody = parseJson<EbContextSummaryRecordRequest["summary"]>(manifest.body, "摘要 manifest");
  const context = request.context;
  if (!context || typeof context !== "object" || Array.isArray(context)) throw new DomainError("validation_error", "压缩 context 无效");
  const messages = (context as JsonObject).messages;
  if (!Array.isArray(messages)) throw new DomainError("validation_error", "压缩 messages 必须是数组");
  assertJsonValue(messages);
  const digestValue = digest(messages);
  if ((context as JsonObject).digest !== undefined && (context as JsonObject).digest !== digestValue) throw new DomainError("conflict", "压缩 context digest 不匹配");
  const sourceWatermark = (context as JsonObject).sourceWatermark;
  if (!Number.isSafeInteger(sourceWatermark) || Number(sourceWatermark) !== row.through_sequence) throw new DomainError("conflict", "压缩 sourceWatermark 与准备阶段不一致");
  if ((context as JsonObject).summaryManifestId !== request.summaryManifestId) throw new DomainError("conflict", "压缩 context 与摘要 manifest 不匹配");
  const originalEventIds = manifestBody.originalEventIds;
  if (digest((context as JsonObject).originalEventIds) !== digest(originalEventIds)) throw new DomainError("conflict", "压缩 originalEventIds 与摘要不一致");
  const current = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", request.engagementId, request.sessionId);
  const currentRevision = current?.revision ?? 0;
  if (currentRevision !== request.baseRevision) throw new DomainError("stale_version", "ContextRevision 并发提交失败");
  const revision = currentRevision + 1;
  const output = { sessionId: request.sessionId, revision, digest: digestValue, sourceWatermark: Number(sourceWatermark), messages, summaryManifestId: request.summaryManifestId, originalEventIds } satisfies EbContextCommitResult;
  const encoded = await encodeContextRevisionBody(contextBody(request.sessionId, revision, Number(sourceWatermark), messages, digestValue, { summaryManifestId: request.summaryManifestId, originalEventIds }));
  await tx.sql.run("INSERT INTO eb_context_revisions(engagement_id,session_id,revision,body,body_compressed,storage_encoding,chain_digest) VALUES(?,?,?,?,?,?,?)", request.engagementId, request.sessionId, revision, encoded.body, Buffer.from(encoded.bodyCompressed.buffer, encoded.bodyCompressed.byteOffset, encoded.bodyCompressed.byteLength), encoded.storageEncoding, await nextChainDigest(tx, request.engagementId, request.sessionId, currentRevision, digestValue));
  if (!current) await tx.sql.run("INSERT INTO eb_context_heads(engagement_id,session_id,revision) VALUES(?,?,?)", request.engagementId, request.sessionId, revision);
  else { const changed = await tx.sql.run("UPDATE eb_context_heads SET revision=? WHERE engagement_id=? AND session_id=? AND revision=?", revision, request.engagementId, request.sessionId, currentRevision); if (changed.changes !== 1) throw new DomainError("stale_version", "ContextRevision 并发提交失败"); }
  await tx.sql.run("UPDATE eb_history_compactions SET state='committed',context_revision=?,body=? WHERE engagement_id=? AND session_id=? AND operation_id=? AND state='summary_generated'", revision, canonicalJson(output), request.engagementId, request.sessionId, request.operationId);
  await rememberRequest(tx, principal, "eb.context.commit", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function getContextOperation(tx: EbTransaction, principal: EbPrincipal, request: EbContextOperationGetRequest): Promise<EbContextOperationState> {
  requirePrincipalScope(principal, request.engagementId);
  const row = await tx.sql.get<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? AND session_id=? AND operation_id=?", principal.engagementId, request.sessionId, request.operationId);
  if (!row) throw new DomainError("conflict", "压缩操作不存在");
  return compactionOutput(row);
}

export async function abortContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextAbortRequest): Promise<EbContextOperationState> {
  requirePrincipalScope(principal, request.engagementId);
  const prior = await priorRequest(tx, principal, "eb.context.abort", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbContextOperationState;
  const row = await tx.sql.get<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? AND session_id=? AND operation_id=?", principal.engagementId, request.sessionId, request.operationId);
  if (!row) throw new DomainError("conflict", "压缩操作不存在");
  if (row.state === "committed") throw new DomainError("conflict", "已提交 ContextRevision 是持久事实，不能回滚");
  if (row.state !== "aborted") { const changed = await tx.sql.run("UPDATE eb_history_compactions SET state='aborted' WHERE engagement_id=? AND session_id=? AND operation_id=? AND state<> 'committed'", principal.engagementId, request.sessionId, request.operationId); if (changed.changes !== 1) throw new DomainError("stale_version", "压缩状态并发变化"); }
  const output = compactionOutput((await tx.sql.get<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? AND session_id=? AND operation_id=?", principal.engagementId, request.sessionId, request.operationId))!);
  await rememberRequest(tx, principal, "eb.context.abort", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function recoveryListContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextRecoveryListRequest): Promise<EbContextRecoveryListResult> {
  requirePrincipalScope(principal, request.engagementId);
  const rows = request.sessionId
    ? await tx.sql.all<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? AND session_id=? ORDER BY operation_id", principal.engagementId, request.sessionId)
    : await tx.sql.all<CompactionRow>("SELECT * FROM eb_history_compactions WHERE engagement_id=? ORDER BY session_id,operation_id", principal.engagementId);
  return { operations: rows.map(compactionOutput) };
}

export type EbHistoryRecallCursorState = {
  v: 1;
  operation: "eb.history.recall";
  principalId: string;
  engagementId: string;
  sessionId: string;
  artifactRef: string;
  policyRevision: number;
  offset: number;
  readSeq: number;
  leadId?: string;
};

type RecallCatalogRow = {
  content_ref?: string;
  history_content_class?: string;
  category?: string;
  payload_kind?: string;
  storage_mode?: string;
  media_type?: string;
  content_status?: string;
  integrity_status?: string;
  content_hash?: string;
  byte_length?: number;
  work_run_id?: string | null;
};

export type PreparedHistoryRecall = {
  sessionId: string;
  artifactRef: string;
  offset: number;
  length: number;
  totalBytes: number;
  contentHash: string;
  contentStatus: string;
  policyRevision: number;
  readSeq: number;
  indexStatus: string;
  incomplete: boolean;
};

/** Recall cursors are host-issued, HMAC-signed authorization tickets; the internal chunk cursor never crosses this boundary. */
export function encodeHistoryRecallCursor(state: EbHistoryRecallCursorState, secret: Buffer): string {
  const body = Buffer.from(JSON.stringify(state), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  return `v1.${body}.${signature}`;
}

export function decodeHistoryRecallCursor(value: string, secret: Buffer): EbHistoryRecallCursorState {
  const [version, body, signature, extra] = value.split(".");
  if (version !== "v1" || !body || !signature || extra) throw new InvalidCursorError("invalid history recall cursor");
  const expected = createHmac("sha256", secret).update(body).digest();
  const supplied = Buffer.from(signature, "base64url");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new InvalidCursorError("invalid history recall cursor");
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed.v !== 1 || parsed.operation !== "eb.history.recall") throw new Error();
    return parsed as unknown as EbHistoryRecallCursorState;
  } catch {
    throw new InvalidCursorError("invalid history recall cursor");
  }
}

async function requireRecallSession(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<{ mode: string; work_run_id: string | null; attempt_id: string | null; generation: number | null; owner_host: string | null }> {
  const session = await requireSession(tx, principal, sessionId);
  if (session.mode !== "run-bound" && session.mode !== "host-session") throw new DomainError("authorization_error", "历史回忆会话模式无效");
  return session;
}

async function requireRecallNotRevoked(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<void> {
  const revoked = await tx.sql.get("SELECT 1 AS revoked FROM eb_history_recall_dispositions WHERE engagement_id=? AND session_id=? AND principal_id=? AND disposition='revoked'", principal.engagementId, sessionId, principal.id);
  if (revoked) throw new DomainError("authorization_error", "历史回忆读取权限已被当前授权撤销");
}

const RECALL_TERMINAL_ASSIGNMENT_PHASES = ["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"];

/**
 * 线索证据回忆授权：已结案分派的执行证据必须绑定非终态线索且工件确属其 evidenceRefs；
 * 每一页都重验当前线索状态，线索终态处置后下一页立即拒绝。撤销与策略修订模型不变。
 */
async function requireRecallLeadBinding(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryRecallRequest, artifactWorkRunId: string | null | undefined): Promise<void> {
  let terminal = false;
  if (artifactWorkRunId) {
    const run = await tx.sql.get<{ work_item_id: string }>("SELECT work_item_id FROM work_runs WHERE engagement_id=? AND run_id=?", principal.engagementId, artifactWorkRunId);
    const job = run ? await tx.sql.get<{ job_id: string }>("SELECT job_id FROM eb_jobs WHERE work_item_id=?", run.work_item_id) : undefined;
    const assignment = job ? await tx.sql.get<{ phase: string }>("SELECT phase FROM eb_assignments WHERE job_id=?", job.job_id) : undefined;
    terminal = assignment !== undefined && RECALL_TERMINAL_ASSIGNMENT_PHASES.includes(assignment.phase);
  }
  if (request.leadId === undefined) {
    if (terminal) throw new DomainError("authorization_error", "已结案分派的证据回忆必须绑定非终态线索");
    return;
  }
  const lead = await tx.sql.get<{ status: string; body: string }>("SELECT status,body FROM eb_leads WHERE engagement_id=? AND lead_id=?", principal.engagementId, request.leadId);
  if (!lead || ["verified", "dismissed", "superseded"].includes(lead.status)) throw new DomainError("authorization_error", "回忆绑定的线索不存在或已终态");
  const body = JSON.parse(lead.body) as { evidenceRefs?: Array<{ ref?: string }> };
  if (!body.evidenceRefs?.some((source) => source.ref === request.artifactRef)) throw new DomainError("authorization_error", "回忆工件不属于绑定线索的证据引用");
}

async function recallCatalogRow(tx: EbTransaction, principal: EbPrincipal, sessionId: string, artifactRef: string): Promise<RecallCatalogRow> {
  if (!artifactRef.trim() || artifactRef.length > 512) throw new DomainError("validation_error", "回忆 artifactRef 无效");
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM artifact_catalog WHERE engagement_id=? AND session_id=? AND content_ref=?", principal.engagementId, sessionId, artifactRef);
  if (!row) throw new DomainError("authorization_error", "回忆工件不属于当前会话授权范围");
  const body = parseJson<RecallCatalogRow>(row.body, "回忆 Artifact 目录");
  if (body.history_content_class !== "execution_history") throw new DomainError("authorization_error", "回忆工件未标记为执行历史");
  if (body.category === "task_credential" || body.payload_kind !== "text" || body.storage_mode !== "taric_stored") throw new DomainError("authorization_error", "回忆工件类别不在只读回忆合同内");
  if (typeof body.content_hash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(body.content_hash) || !Number.isSafeInteger(body.byte_length) || body.byte_length! < 0) throw new DomainError("conflict", "回忆工件元数据损坏");
  return body;
}

async function recallIndexStatus(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<{ indexStatus: string; incomplete: boolean }> {
  const row = await tx.sql.get<{ index_status?: string }>("SELECT index_status FROM artifact_history_watermarks WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  const indexStatus = row?.index_status ?? "unavailable";
  return { indexStatus, incomplete: indexStatus !== "current" };
}

export async function prepareHistoryRecall(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryRecallRequest, cursorSecret: Buffer): Promise<PreparedHistoryRecall | EbHistoryRecallResult> {
  requirePrincipalScope(principal, request.engagementId);
  const session = await requireRecallSession(tx, principal, request.sessionId);
  await requireRecallNotRevoked(tx, principal, request.sessionId);
  const artifact = await recallCatalogRow(tx, principal, request.sessionId, request.artifactRef);
  if (session.work_run_id !== null && artifact.work_run_id != null && artifact.work_run_id !== session.work_run_id) throw new DomainError("authorization_error", "回忆工件不属于当前执行会话");
  await requireRecallLeadBinding(tx, principal, request, artifact.work_run_id);
  const policyRevision = await tx.engagementRevision(principal.engagementId);
  const readSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))?.seq ?? 0);
  const index = await recallIndexStatus(tx, principal, request.sessionId);
  const limitations: string[] = [...index.incomplete ? ["history_index_offline"] : []];
  const gap = (reason: string): EbHistoryRecallResult => ({ sessionId: request.sessionId, artifactRef: request.artifactRef, availability: "unavailable", disposition: "active", data: "", offset: 0, byteLength: 0, totalBytes: artifact.byte_length!, contentHash: artifact.content_hash!, nextCursor: null, limitations: [...limitations, reason], incomplete: true, indexStatus: index.indexStatus });
  if (artifact.content_status !== "available" || artifact.integrity_status !== "verified") return gap("artifact_content_unavailable");
  if (artifact.byte_length === 0) return { sessionId: request.sessionId, artifactRef: request.artifactRef, availability: "available", disposition: "active", data: "", offset: 0, byteLength: 0, totalBytes: 0, contentHash: artifact.content_hash!, nextCursor: null, limitations, incomplete: index.incomplete, indexStatus: index.indexStatus };
  const requestedLength = request.length ?? 16 * 1024;
  if (!Number.isSafeInteger(requestedLength) || requestedLength < 1 || requestedLength > 16 * 1024) throw new DomainError("validation_error", "回忆单页长度必须介于 1 与 16384 字节之间");
  let offset = request.offset ?? 0;
  if (request.cursor) {
    const cursor = decodeHistoryRecallCursor(request.cursor, cursorSecret);
    if (cursor.principalId !== principal.id || cursor.engagementId !== principal.engagementId || cursor.sessionId !== request.sessionId || cursor.artifactRef !== request.artifactRef || (cursor.leadId ?? undefined) !== request.leadId) throw new InvalidCursorError("history recall cursor is bound to another request");
    if (cursor.policyRevision !== policyRevision) throw new InvalidCursorError("history recall cursor policy revision has changed");
    if (request.offset !== undefined && request.offset !== cursor.offset) throw new InvalidCursorError("history recall cursor offset mismatch");
    offset = cursor.offset;
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= artifact.byte_length!) throw new DomainError("validation_error", "回忆 offset 超出工件边界");
  return { sessionId: request.sessionId, artifactRef: request.artifactRef, offset, length: requestedLength, totalBytes: artifact.byte_length!, contentHash: artifact.content_hash!, contentStatus: artifact.content_status!, policyRevision, readSeq, indexStatus: index.indexStatus, incomplete: index.incomplete };
}

export async function commitHistoryRecall(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryRecallRequest, prepared: PreparedHistoryRecall, page: { byte_offset?: number; byte_length?: number; data?: string; content_hash?: string }, cursorSecret: Buffer): Promise<EbHistoryRecallResult> {
  requirePrincipalScope(principal, request.engagementId);
  await requireRecallSession(tx, principal, request.sessionId);
  await requireRecallNotRevoked(tx, principal, request.sessionId);
  const artifact = await recallCatalogRow(tx, principal, request.sessionId, request.artifactRef);
  await requireRecallLeadBinding(tx, principal, request, artifact.work_run_id);
  if (artifact.content_hash !== prepared.contentHash || artifact.byte_length !== prepared.totalBytes || artifact.content_status !== "available" || artifact.integrity_status !== "verified") throw new DomainError("conflict", "回忆工件在分页期间发生变化");
  const policyRevision = await tx.engagementRevision(principal.engagementId);
  if (policyRevision !== prepared.policyRevision) throw new InvalidCursorError("history recall policy revision has changed");
  const index = await recallIndexStatus(tx, principal, request.sessionId);
  const offset = Number(page.byte_offset ?? prepared.offset);
  const byteLength = Number(page.byte_length ?? 0);
  if (!Number.isSafeInteger(offset) || offset !== prepared.offset || !Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > 16 * 1024 || offset + byteLength > prepared.totalBytes) throw new DomainError("conflict", "回忆分页回执超出授权读取范围");
  if (page.content_hash !== prepared.contentHash) throw new DomainError("conflict", "回忆分页内容摘要不匹配");
  const nextOffset = offset + byteLength;
  const nextCursor = nextOffset < prepared.totalBytes
    ? encodeHistoryRecallCursor({ v: 1, operation: "eb.history.recall", principalId: principal.id, engagementId: principal.engagementId, sessionId: request.sessionId, artifactRef: request.artifactRef, policyRevision, offset: nextOffset, readSeq: prepared.readSeq, ...(request.leadId !== undefined ? { leadId: request.leadId } : {}) }, cursorSecret)
    : null;
  tx.auditMetadata = { session_id: request.sessionId, artifact_ref: request.artifactRef, byte_offset: offset, byte_length: byteLength, content_hash: prepared.contentHash };
  return { sessionId: request.sessionId, artifactRef: request.artifactRef, availability: "available", disposition: "active", data: String(page.data ?? ""), offset, byteLength, totalBytes: prepared.totalBytes, contentHash: prepared.contentHash, nextCursor, limitations: index.incomplete ? ["history_index_offline"] : [], incomplete: index.incomplete, indexStatus: index.indexStatus };
}

export async function searchHistoryCandidates(tx: EbTransaction, principal: EbPrincipal, request: EbHistorySearchRequest): Promise<{ indexStatus: string }> {
  requirePrincipalScope(principal, request.engagementId);
  if (request.branchId !== undefined && request.branchId !== "main") throw new DomainError("validation_error", "历史回忆搜索只支持 main 分支");
  if (!request.query.trim() || request.query.length > 256) throw new DomainError("validation_error", "历史搜索 query 必须是 1..256 字符");
  if (request.limit !== undefined && (!Number.isSafeInteger(request.limit) || request.limit < 1 || request.limit > 100)) throw new DomainError("validation_error", "历史搜索 limit 必须介于 1 与 100");
  await requireRecallSession(tx, principal, request.sessionId);
  await requireRecallNotRevoked(tx, principal, request.sessionId);
  const index = await recallIndexStatus(tx, principal, request.sessionId);
  return { indexStatus: index.indexStatus };
}

export async function bindSearchEventIds(tx: EbTransaction, principal: EbPrincipal, sessionId: string, items: Array<{ eventId: string | null; artifactRef: string; snippet: string }>): Promise<EbHistorySearchItem[]> {
  await requireRecallNotRevoked(tx, principal, sessionId);
  const bound: EbHistorySearchItem[] = [];
  for (const item of items) {
    if (item.eventId === null) {
      const row = await tx.sql.get<{ event_id: string }>("SELECT event_id FROM events WHERE event_type='artifact.content.committed' AND subject_id=? ORDER BY commit_seq LIMIT 1", item.artifactRef);
      bound.push({ eventId: row?.event_id ?? null, artifactRef: item.artifactRef, snippet: item.snippet });
    } else bound.push(item);
  }
  return bound;
}

export async function disposeHistoryRecall(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryDispositionRequest): Promise<EbHistoryDispositionResult> {
  if (principal.role !== "operator" || principal.engagementId !== request.engagementId) throw new DomainError("authorization_error", "历史回忆处置只接受当前项目操作员");
  const prior = await priorRequest(tx, principal, "eb.history.disposition", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbHistoryDispositionResult;
  const session = await tx.sql.get<{ mode: string; owner_host: string | null }>("SELECT mode,owner_host FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, request.sessionId);
  if (!session) throw new DomainError("authorization_error", "历史回忆会话没有持久 Artifact 绑定");
  const target = request.principalId ?? session.owner_host;
  if (!target || !target.trim()) throw new DomainError("validation_error", "历史回忆处置缺少目标主机");
  const recordedAt = new Date().toISOString();
  await tx.sql.run("INSERT INTO eb_history_recall_dispositions(engagement_id,session_id,principal_id,disposition,request_id,recorded_at,body) VALUES(?,?,?,?,?,?,?) ON CONFLICT(engagement_id,session_id,principal_id) DO UPDATE SET disposition=excluded.disposition,request_id=excluded.request_id,recorded_at=excluded.recorded_at,body=excluded.body",
    principal.engagementId, request.sessionId, target, "revoked", request.requestId, recordedAt, canonicalJson({ action: request.action, principalId: target, requestId: request.requestId }));
  tx.auditMetadata = { session_id: request.sessionId, disposition: "revoked", principal_id: target };
  const output: EbHistoryDispositionResult = { sessionId: request.sessionId, disposition: "revoked", principalId: target, recordedAt };
  await rememberRequest(tx, principal, "eb.history.disposition", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}
