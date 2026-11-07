import type {
  EbContextInstallRequest,
  EbContextInstallResult,
  EbContextQueryRequest,
  EbContextQueryResult,
  EbHistoryAppendRequest,
  EbHistoryAppendResult,
  EbHistoryBarrierRequest,
  EbHistoryBarrierResult,
  EbHistorySourceRef,
  EbPrincipal,
  JsonObject,
  JsonValue,
} from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { digest, assertJsonValue, canonicalJson } from "./digest.js";
import type { EbTransaction } from "./transaction.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";

type HistoryHead = { sequence: number; head_hash: string | null };
type HistorySegment = { sequence: number; content_hash: string; previous_hash: string | null; content_ref: string; body: string };

function requirePrincipalScope(principal: EbPrincipal, engagementId: string): void {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", "历史权威只接受当前项目的可信主机");
}

function requireMainBranch(branchId: string): asserts branchId is "main" {
  if (branchId !== "main") throw new DomainError("validation_error", "P0 历史只支持 main 分支");
}

function requireSequence(sequence: number, field: string): void {
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw new DomainError("validation_error", `${field} 必须是非负安全整数`);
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

async function readHead(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<HistoryHead> {
  await tx.sql.run("INSERT INTO eb_history_heads(engagement_id,session_id,branch_id,sequence,head_hash) VALUES(?,?,?,0,NULL) ON CONFLICT(engagement_id,session_id,branch_id) DO NOTHING", principal.engagementId, sessionId, "main");
  return (await tx.sql.get<HistoryHead>("SELECT sequence,head_hash FROM eb_history_heads WHERE engagement_id=? AND session_id=? AND branch_id='main'", principal.engagementId, sessionId)) ?? { sequence: 0, head_hash: null };
}

function sourceRef(engagementId: string, sessionId: string, sequence: number, hash: string): EbHistorySourceRef {
  return {
    ref: `history:${engagementId}:${sessionId}:main:${sequence}`,
    hash,
    watermark: sequence,
    visibility: "shared",
    assignmentId: null,
  };
}

function appendResult(request: EbHistoryAppendRequest, ref: EbHistorySourceRef, watermark: number): EbHistoryAppendResult {
  return { ...ref, sessionId: request.sessionId, branchId: "main", sequence: request.sequence, watermark, sourceRef: { ...ref } };
}

async function advanceHead(tx: EbTransaction, principal: EbPrincipal, sessionId: string, head: HistoryHead): Promise<HistoryHead> {
  let sequence = head.sequence;
  let headHash = head.head_hash;
  while (true) {
    const next = await tx.sql.get<HistorySegment>("SELECT sequence,content_hash,previous_hash,content_ref,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, sessionId, sequence + 1);
    if (!next) break;
    if ((sequence === 0 && next.previous_hash !== null) || (sequence > 0 && next.previous_hash !== headHash)) break;
    sequence = next.sequence;
    headHash = next.content_hash;
  }
  if (sequence !== head.sequence || headHash !== head.head_hash) await tx.sql.run("UPDATE eb_history_heads SET sequence=?,head_hash=? WHERE engagement_id=? AND session_id=? AND branch_id='main'", sequence, headHash, principal.engagementId, sessionId);
  return { sequence, head_hash: headHash };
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
  const existing = await tx.sql.get<HistorySegment>("SELECT sequence,content_hash,previous_hash,content_ref,body FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sessionId, request.sequence);
  if (existing) {
    if (existing.content_hash !== hash || existing.previous_hash !== request.previousHash || existing.body !== canonicalEvent) throw new DomainError("idempotency_conflict", "历史序号已绑定不同原文");
    const current = await readHead(tx, principal, request.sessionId);
    return appendResult(request, ref, current.sequence);
  }
  if (request.sequence <= head.sequence) throw new DomainError("conflict", "历史序号已经越过当前连续水位");
  const previous = request.sequence > 1 ? await tx.sql.get<{ content_hash: string }>("SELECT content_hash FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' AND sequence=?", principal.engagementId, request.sessionId, request.sequence - 1) : undefined;
  if (previous && request.previousHash !== previous.content_hash) throw new DomainError("conflict", "历史 previousHash 与前一段不符");
  await tx.sql.run("INSERT INTO eb_history_segments(engagement_id,session_id,sequence,branch_id,content_ref,content_hash,previous_hash,body) VALUES(?,?,?,?,?,?,?,?)", principal.engagementId, request.sessionId, request.sequence, "main", ref.ref, hash, request.previousHash, canonicalEvent);
  const advanced = await advanceHead(tx, principal, request.sessionId, head);
  const output = appendResult(request, ref, advanced.sequence);
  await rememberRequest(tx, principal, "eb.history.append", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function historyBarrier(tx: EbTransaction, principal: EbPrincipal, request: EbHistoryBarrierRequest): Promise<EbHistoryBarrierResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireMainBranch(request.branchId);
  requireSequence(request.throughSequence, "throughSequence");
  await requireSession(tx, principal, request.sessionId);
  const head = await readHead(tx, principal, request.sessionId);
  const advanced = await advanceHead(tx, principal, request.sessionId, head);
  return { sessionId: request.sessionId, branchId: "main", complete: advanced.sequence >= request.throughSequence, watermark: advanced.sequence, headHash: advanced.head_hash as string | null };
}

function contextBody(sessionId: string, revision: number, sourceWatermark: number, messages: JsonValue[], valueDigest: string): JsonObject {
  return { sessionId, revision, sourceWatermark, digest: valueDigest, messages };
}

async function readContext(tx: EbTransaction, principal: EbPrincipal, sessionId: string): Promise<EbContextQueryResult> {
  await requireSession(tx, principal, sessionId);
  const head = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  if (!head) {
    const empty: JsonValue[] = [];
    return { sessionId, revision: 0, digest: digest(empty), sourceWatermark: 0, messages: empty };
  }
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", principal.engagementId, sessionId, head.revision);
  if (!row) throw new DomainError("conflict", "上下文指针缺少对应修订原文");
  const body = JSON.parse(row.body) as { sessionId: string; revision: number; sourceWatermark: number; digest: string; messages: JsonValue[] };
  if (body.sessionId !== sessionId || body.revision !== head.revision || !Array.isArray(body.messages) || !/^sha256:[a-f0-9]{64}$/.test(body.digest)) throw new DomainError("conflict", "上下文修订原文损坏");
  assertJsonValue(body.messages);
  return { sessionId, revision: body.revision, digest: body.digest, sourceWatermark: body.sourceWatermark, messages: body.messages };
}

export async function installContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextInstallRequest): Promise<EbContextInstallResult> {
  requirePrincipalScope(principal, request.engagementId);
  requireSequence(request.expectedRevision, "expectedRevision");
  requireSequence(request.sourceWatermark, "sourceWatermark");
  assertJsonValue(request.messages);
  if (!Array.isArray(request.messages)) throw new DomainError("validation_error", "messages 必须是 JSON 数组");
  const prior = await priorRequest(tx, principal, "eb.context.install", request as unknown as JsonObject);
  if (prior) return prior as unknown as EbContextInstallResult;
  await requireSession(tx, principal, request.sessionId);
  await requireOpenGate(tx, principal);
  const barrier = await historyBarrier(tx, principal, { engagementId: request.engagementId, sessionId: request.sessionId, branchId: "main", throughSequence: request.sourceWatermark });
  if (!barrier.complete) throw new DomainError("conflict", "历史原文尚未连续归档，不能安装上下文");
  const current = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", request.engagementId, request.sessionId);
  const currentRevision = current?.revision ?? 0;
  const valueDigest = digest(request.messages);
  if (currentRevision !== request.expectedRevision) {
    const latest = currentRevision > 0 ? await tx.sql.get<{ body: string }>("SELECT body FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", request.engagementId, request.sessionId, currentRevision) : undefined;
    if (latest) {
      const body = JSON.parse(latest.body) as { sourceWatermark?: number; digest?: string };
      if (body.sourceWatermark === request.sourceWatermark && body.digest === valueDigest) return JSON.parse(latest.body) as EbContextInstallResult;
    }
    throw new DomainError("conflict", "ContextRevision expectedRevision 已过期");
  }
  const revision = currentRevision + 1;
  const output = { sessionId: request.sessionId, revision, digest: valueDigest, sourceWatermark: request.sourceWatermark, messages: request.messages } satisfies EbContextInstallResult;
  await tx.sql.run("INSERT INTO eb_context_revisions(engagement_id,session_id,revision,body) VALUES(?,?,?,?)", request.engagementId, request.sessionId, revision, JSON.stringify(contextBody(request.sessionId, revision, request.sourceWatermark, request.messages, valueDigest)));
  if (!current) await tx.sql.run("INSERT INTO eb_context_heads(engagement_id,session_id,revision) VALUES(?,?,?)", request.engagementId, request.sessionId, revision);
  else {
    const changed = await tx.sql.run("UPDATE eb_context_heads SET revision=? WHERE engagement_id=? AND session_id=? AND revision=?", revision, request.engagementId, request.sessionId, currentRevision);
    if (changed.changes !== 1) throw new DomainError("stale_version", "ContextRevision 并发提交失败");
  }
  await rememberRequest(tx, principal, "eb.context.install", request as unknown as JsonObject, output as unknown as JsonObject);
  return output;
}

export async function queryContext(tx: EbTransaction, principal: EbPrincipal, request: EbContextQueryRequest): Promise<EbContextQueryResult> {
  requirePrincipalScope(principal, request.engagementId);
  return readContext(tx, principal, request.sessionId);
}
