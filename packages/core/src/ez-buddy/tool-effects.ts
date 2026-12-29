import { isIP } from "node:net";
import { createHash } from "node:crypto";
import type { EbActionBeginRequest, EbActionIdentity, EbActionQueryRequest, EbActionResultRequest, EbActionUnknownRequest, EbActionEntry, EbPrincipal, EbToolEffectPermit, EbToolEffectReceipt, JsonObject } from "@taric/schemas";
import { ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import { digest } from "./digest.js";
import { validateScope } from "./scope-admission.js";
import { providerAccounts, settleToolReservation } from "./provider-budget.js";
import { catalogSource } from "./reports.js";
import type { CatalogSource } from "./reports.js";
import { historicalExecution } from "./effects.js";

type ToolBinding = { permit: EbToolEffectPermit; jobId: string; error?: string; receipt?: EbToolEffectReceipt; resultRef?: string; resultDigest?: string };
type ActionRow = { action_id: string; status: string; body: string };
type ReadAction = { row: ActionRow; binding: ToolBinding };
function output(action: ReadAction): JsonObject {
  const { row, binding } = action;
  let entry: EbActionEntry;
  if (binding.receipt) entry = { state: "result", receipt: binding.receipt };
  else if (row.status === "unknown") entry = { state: "unknown", permit: binding.permit, error: binding.error ?? "工具结果未知" };
  else if (row.status === "denied") entry = { state: "rejected", permit: binding.permit };
  else entry = { state: "permit", permit: binding.permit };
  return { actionId: row.action_id, jobId: binding.jobId, fence: binding.permit.fence, entry: entry as unknown as JsonObject };
}
async function read(tx: EbTransaction, actor: EbPrincipal, requestId: string): Promise<ReadAction | undefined> {
  const request = await tx.sql.get<{ operation: string; result: string }>("SELECT operation,result FROM eb_authority_requests WHERE engagement_id=? AND request_id=?", actor.engagementId, requestId);
  if (!request) return undefined;
  if (request.operation !== "eb.action.begin") throw new DomainError("idempotency_conflict", "请求号已经绑定其他权威操作");
  const actionId = String(JSON.parse(request.result).actionId);
  const row = await tx.sql.get<ActionRow>("SELECT action_id,status,body FROM action_intents WHERE action_id=?", actionId);
  const binding = row ? JSON.parse(row.body).tool_binding as ToolBinding | undefined : undefined;
  if (!row || !binding || binding.permit.scopeInput.engagementId !== actor.engagementId || binding.permit.requestId !== requestId) throw new DomainError("conflict", "工具请求缺少原生 Action 绑定");
  const control = await tx.sql.get<{ owner_host: string }>("SELECT owner_host FROM eb_engagement_control WHERE engagement_id=?", actor.engagementId);
  if (actor.role !== "host" || actor.id !== binding.permit.fence.owner && actor.id !== control?.owner_host) throw new DomainError("authorization_error", "工具回执仅对原宿主或当前恢复宿主可见");
  await historicalExecution(tx.sql, actor.engagementId, binding.permit.fence);
  return { row, binding };
}
function assertIdentity(action: ReadAction, input: EbActionIdentity): void {
  const permit = action.binding.permit;
  if (input.requestId !== permit.requestId || input.requestDigest !== permit.requestDigest || input.effectId !== permit.effectId) throw new DomainError("idempotency_conflict", "同一工具请求号已经绑定其他摘要或副作用");
}
export async function queryToolAction(tx: EbTransaction, actor: EbPrincipal, input: EbActionQueryRequest): Promise<JsonObject> {
  const action = await read(tx, actor, input.requestId);
  return action ? { found: true, ...output(action) } : { found: false };
}
export async function beginToolAction(tx: EbTransaction, actor: EbPrincipal, input: EbActionBeginRequest): Promise<JsonObject> {
  const permit = input.permit, existing = await read(tx, actor, permit.requestId);
  if (existing) {
    assertIdentity(existing, { engagementId: input.engagementId, ...permit });
    if (digest(existing.binding.permit.scopeInput) !== digest(permit.scopeInput)) throw new DomainError("idempotency_conflict", "工具请求号不能改绑范围输入");
    tx.auditSuppressed = true;
    return { created: false, ...output(existing) };
  }
  const checked = await validateScope(tx, actor, permit.scopeInput);
  if (input.engagementId !== permit.scopeInput.engagementId || permit.runId !== permit.fence.runId || digest(permit.fence) !== digest(permit.scopeInput.fence) || digest(permit.fence) !== digest(permit.admission.fence) || permit.requestDigest !== permit.scopeInput.requestDigest || permit.requestDigest !== permit.admission.requestDigest || permit.scopeRevision !== checked.scopeRevision || permit.admission.scopeRevision !== checked.scopeRevision || permit.admission.policyDigest !== checked.policyDigest) throw new DomainError("authorization_error", "工具许可的完整请求、栅栏或范围绑定不符");
  const now = Date.parse(await tx.sql.now()), expires = Date.parse(permit.admission.expiresAt), deadline = Date.parse(permit.reservation.deadlineAt);
  if (expires <= now || expires > Date.parse(checked.expiresAt) || deadline <= now || deadline > expires) throw new DomainError("stale_version", "工具许可或预算期限失效");
  for (const account of await providerAccounts(tx.sql, actor.engagementId, checked.jobId)) {
    const amount = permit.reservation;
    if (account.overdrawn || account.reserved_tokens + account.consumed_tokens + amount.tokens > account.token_limit || account.reserved_bytes + account.consumed_bytes + amount.bytes > account.byte_limit || account.reserved_cost_micros + account.consumed_cost_micros + amount.costMicros > account.cost_limit_micros) throw new DomainError("conflict", "工具请求超过冻结 Job 或祖先预算余额");
    const result = await tx.sql.run("UPDATE eb_provider_budget_accounts SET reserved_tokens=reserved_tokens+?,reserved_bytes=reserved_bytes+?,reserved_cost_micros=reserved_cost_micros+?,revision=revision+1 WHERE account_id=? AND revision=?", amount.tokens, amount.bytes, amount.costMicros, account.account_id, account.revision);
    if (result.changes !== 1) throw new DomainError("stale_version", "工具预算账户并发变化");
  }
  const actionId = uuidv7(), binding: ToolBinding = { permit, jobId: checked.jobId };
  const native = { action_id: actionId, run_id: permit.runId, generation: permit.fence.generation, mode: "authorized_autonomous" as const, target: permit.scopeInput.target, method: permit.scopeInput.method, host_id: actor.id, scope_revision_ref: checked.scopeRevision, policy_digest: checked.policyDigest, tool_binding: binding as unknown as JsonObject };
  await transactionStore(tx).recordActionIntent({ ...native, status: "recommended", rationale: "当前分派与范围的受限工具请求" });
  await transactionStore(tx).recordActionIntent({ ...native, status: "authorized", host_decision_ref: permit.admission.permitId });
  await tx.sql.run("INSERT INTO eb_authority_requests(engagement_id,request_id,operation,principal,request_hash,result) VALUES(?,?,?,?,?,?)", actor.engagementId, permit.requestId, "eb.action.begin", `${actor.role}:${actor.id}`, digest({ requestId: permit.requestId, requestDigest: permit.requestDigest, scopeInput: permit.scopeInput }), JSON.stringify({ actionId }));
  return { created: true, ...output((await read(tx, actor, permit.requestId))!) };
}
async function transition(tx: EbTransaction, actor: EbPrincipal, action: ReadAction, status: "unknown" | "executed" | "denied", binding: ToolBinding): Promise<ReadAction> {
  const prior = JSON.parse(action.row.body), permit = binding.permit;
  await transactionStore(tx).recordActionIntent({ action_id: action.row.action_id, run_id: permit.runId, generation: permit.fence.generation, mode: "authorized_autonomous", status, host_id: actor.id, host_decision_ref: prior.host_decision_ref, ...(binding.resultRef ? { result_ref: binding.resultRef } : {}), tool_binding: binding as unknown as JsonObject }, status === "executed" && action.row.status === "unknown");
  return (await read(tx, actor, permit.requestId))!;
}
export async function rejectToolAction(tx: EbTransaction, actor: EbPrincipal, input: EbActionIdentity): Promise<JsonObject> {
  const action = await read(tx, actor, input.requestId);
  if (!action) throw new DomainError("conflict", "发送前拒绝缺少已持久许可");
  if (actor.id !== action.binding.permit.fence.owner) throw new DomainError("authorization_error", "发送前拒绝仅可由原宿主登记");
  assertIdentity(action, input);
  if (action.row.status === "denied") {
    tx.auditSuppressed = true;
    return { created: false, ...output(action) };
  }
  if (action.row.status !== "authorized") throw new DomainError("conflict", "仅已授权且尚未确认结果的动作可登记发送前拒绝");
  const updated = await transition(tx, actor, action, "denied", action.binding);
  return { created: true, ...output(updated) };
}
export async function unknownToolAction(tx: EbTransaction, actor: EbPrincipal, input: EbActionUnknownRequest): Promise<JsonObject> {
  const action = await read(tx, actor, input.requestId);
  if (!action) throw new DomainError("conflict", "工具未知回执缺少已持久许可");
  assertIdentity(action, input);
  if (action.row.status === "denied") throw new DomainError("conflict", "发送前拒绝的工具动作不能改写");
  if (action.binding.receipt || action.row.status === "unknown") { tx.auditSuppressed = true; return { created: false, ...output(action) }; }
  return { created: true, ...output(await transition(tx, actor, action, "unknown", { ...action.binding, error: "工具结果未确认，禁止重放" })) };
}
export type ToolResultPreparation = { action: ReadAction; source: CatalogSource; requestHash: string; bindingHash: string; receipt?: EbToolEffectReceipt; evidence?: CatalogSource };
export async function prepareToolResult(tx: EbTransaction, actor: EbPrincipal, input: EbActionResultRequest): Promise<ToolResultPreparation> {
  const action = await read(tx, actor, input.requestId);
  if (!action) throw new DomainError("conflict", "工具结果缺少持久 Action");
  assertIdentity(action, input);
  if (action.row.status === "denied") throw new DomainError("conflict", "发送前拒绝的工具动作不能改写");
  if (action.binding.receipt && (action.binding.resultRef !== input.resultRef || action.binding.resultDigest !== input.resultDigest)) throw new DomainError("idempotency_conflict", "工具终态回执不能改写");
  const source = await catalogSource(tx, actor, input.resultRef);
  if (!source || Number(source.row.byte_length) > 65536) throw new DomainError("authorization_error", "工具结果必须指向同项目真实有界 Artifact");
  return { action, source, requestHash: digest(input), bindingHash: digest(action.binding as unknown as JsonObject) };
}
export async function verifyToolResult(prepared: ToolResultPreparation, readBytes: (source: CatalogSource) => Promise<Record<string, unknown>>): Promise<ToolResultPreparation> {
  const page = await readBytes(prepared.source), bytes = Buffer.from(String(page.data), "base64");
  if (page.content_ref !== prepared.source.ref || page.chunk_verified !== true || page.byte_offset !== 0 || bytes.length !== prepared.source.row.byte_length || page.next_cursor || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== prepared.source.row.content_hash) throw new DomainError("conflict", "工具结果 Artifact 不完整或摘要失效");
  let content: JsonObject;
  try { content = JSON.parse(bytes.toString("utf8")); } catch { throw new DomainError("validation_error", "工具结果 Artifact 必须是 JSON"); }
  const permit = prepared.action.binding.permit, receipt = content.receipt as EbToolEffectReceipt;
  if (!receipt || typeof receipt.result !== "object" || receipt.result === null || Array.isArray(receipt.result) || digest(content) !== digest({ version: "eb.action.result/1", engagementId: permit.scopeInput.engagementId, fence: permit.fence, receipt }) || receipt.requestId !== permit.requestId || receipt.requestDigest !== permit.requestDigest || receipt.effectId !== permit.effectId || Object.keys(receipt).sort().join(",") !== "effectId,requestDigest,requestId,result,usage") throw new DomainError("authorization_error", "工具结果 Artifact 没有绑定原始请求与完整执行栅栏");
  const usage = receipt.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage) || Object.keys(usage).sort().join(",") !== "byteSource,requestBytes,responseBytes" || usage.byteSource !== "transport" || !Number.isSafeInteger(usage.requestBytes) || usage.requestBytes < 0 || !Number.isSafeInteger(usage.responseBytes) || usage.responseBytes < 0 || !Number.isSafeInteger(usage.requestBytes + usage.responseBytes) || usage.requestBytes + usage.responseBytes > permit.reservation.bytes) throw new DomainError("authorization_error", "工具结果实际传输用量无效或超出原预留");
  return { ...prepared, receipt };
}
/** >8KiB 预览截断扩展（T7 受控回读指引）：字段固定、guidance 逐字一致、totalBytes 指向完整证据工件。 */
const PREVIEW_TRUNCATION_GUIDANCE = "如需核对截断部分，请先 `search_session_history` 再分页调用 `read_evidence_artifact`";
function validTruncationExtension(body: JsonObject): boolean {
  const capture = body.capture;
  return body.truncated === true && Number.isSafeInteger(body.totalBytes) && Number(body.totalBytes) > Number(body.byteLength) && body.guidance === PREVIEW_TRUNCATION_GUIDANCE
    && Boolean(capture && typeof capture === "object" && !Array.isArray(capture))
    && Object.keys(capture as JsonObject).sort().join(",") === "body,customResponseHeaders"
    && (capture as JsonObject).body === "redacted_full"
    && ["not_captured", "captured_redacted"].includes(String((capture as JsonObject).customResponseHeaders));
}

export async function prepareToolEvidence(tx: EbTransaction, actor: EbPrincipal, prepared: ToolResultPreparation): Promise<ToolResultPreparation> {
  const receipt = prepared.receipt!, permit = prepared.action.binding.permit, result = receipt.result, body = result.body as JsonObject;
  const bodyKeys = body && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : "";
  const truncatedPreview = bodyKeys === "artifactRef,byteLength,capture,charset,guidance,kind,mediaType,text,totalBytes,truncated";
  if (Object.keys(result).sort().join(",") !== "body,finalUrl,location,status" || !Number.isSafeInteger(result.status) || Number(result.status) < 100 || Number(result.status) > 599 || result.finalUrl !== permit.scopeInput.target || !body || typeof body !== "object" || Array.isArray(body) || !(bodyKeys === "artifactRef,byteLength,charset,kind,mediaType,text" || truncatedPreview) || body.kind !== "text" || typeof body.text !== "string" || Buffer.byteLength(body.text) > 8192 || typeof body.mediaType !== "string" || !body.mediaType || typeof body.charset !== "string" || !body.charset || body.byteLength !== receipt.usage.responseBytes || typeof body.artifactRef !== "string") throw new DomainError("authorization_error", "HTTP 结果结构或实际响应实体长度不符合严格合同");
  if (truncatedPreview && !validTruncationExtension(body)) throw new DomainError("authorization_error", "HTTP 截断预览扩展不符合严格合同");
  if (result.location !== null) {
    let location: URL; try { location = new URL(String(result.location)); } catch { throw new DomainError("authorization_error", "HTTP 重定向观察地址无效"); }
    if (typeof result.location !== "string" || Buffer.byteLength(result.location) > 2048 || Number(result.status) < 300 || Number(result.status) > 399 || !["http:", "https:"].includes(location.protocol) || location.username || location.password || result.location.includes("?") || result.location.includes("#")) throw new DomainError("authorization_error", "HTTP 重定向观察不得携带身份、查询或片段");
  }
  const source = await catalogSource(tx, actor, body.artifactRef);
  if (!source || source.row.work_run_id !== permit.fence.runId || source.row.attempt_id !== permit.fence.attemptId || source.row.generation !== permit.fence.generation) throw new DomainError("authorization_error", "HTTP 完整证据必须属于原执行且字节长度必须相符");
  if (truncatedPreview && Number(source.row.byte_length) !== Number(body.totalBytes)) throw new DomainError("authorization_error", "HTTP 截断预览 totalBytes 必须等于完整证据工件字节长度");
  const session = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", actor.engagementId, source.sessionId);
  const historical = await historicalExecution(tx.sql, actor.engagementId, permit.fence);
  if (!session || session.mode !== "run-bound" || session.work_run_id !== permit.fence.runId || session.attempt_id !== permit.fence.attemptId || session.generation !== permit.fence.generation || session.owner_host !== permit.fence.owner || historical.attemptBody.task_session_ref !== source.sessionId) throw new DomainError("authorization_error", "HTTP 完整证据没有原始执行会话归属");
  return { ...prepared, evidence: source };
}
export async function verifyToolEvidence(prepared: ToolResultPreparation, readBytes: (source: CatalogSource, cursor?: string) => Promise<Record<string, unknown>>): Promise<ToolResultPreparation> {
  const source = prepared.evidence!;
  if (Number(source.row.byte_length) > 8 * 1048576) throw new DomainError("authorization_error", "HTTP 完整证据超过宿主响应上限");
  const parts: Buffer[] = [];
  const hash = createHash("sha256"); let cursor: string | undefined, length = 0;
  do {
    const page = await readBytes(source, cursor), bytes = Buffer.from(String(page.data), "base64");
    if (page.content_ref !== source.ref || page.content_hash !== source.row.content_hash || page.chunk_verified !== true || page.byte_offset !== length || page.byte_length !== bytes.length || bytes.length === 0 && Number(source.row.byte_length) !== 0) throw new DomainError("conflict", "HTTP 完整证据分页或正文校验失败");
    length += bytes.length; if (length > Number(source.row.byte_length)) throw new DomainError("conflict", "HTTP 完整证据超出已保存实体长度");
    parts.push(bytes); hash.update(bytes); cursor = typeof page.next_cursor === "string" ? page.next_cursor : undefined;
  } while (cursor);
  if (length !== source.row.byte_length || `sha256:${hash.digest("hex")}` !== source.row.content_hash) throw new DomainError("conflict", "HTTP 完整证据实体长度或摘要不符");
  let envelope: JsonObject;
  try { envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))); } catch { throw new DomainError("authorization_error", "HTTP 完整证据必须是严格 UTF-8 JSON"); }
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new DomainError("authorization_error", "HTTP 完整证据必须是对象");
  const permit = prepared.action.binding.permit, receipt = prepared.receipt!, body = receipt.result.body as JsonObject;
  const request = envelope.request as JsonObject, response = envelope.response as JsonObject, network = envelope.network as JsonObject;
  const object = (value: unknown): value is JsonObject => Boolean(value && typeof value === "object" && !Array.isArray(value));
  const { capture, ...evidenceFields } = envelope;
  if (Object.keys(evidenceFields).sort().join(",") !== "engagementId,fence,jobId,network,request,requestDigest,requestId,response,usage,version" || envelope.version !== "eb.http.evidence/1" || envelope.engagementId !== permit.scopeInput.engagementId || envelope.jobId !== prepared.action.binding.jobId || digest(envelope.fence as JsonObject) !== digest(permit.fence) || envelope.requestId !== permit.requestId || envelope.requestDigest !== permit.requestDigest || digest(envelope.usage as JsonObject) !== digest(receipt.usage)) throw new DomainError("authorization_error", "HTTP 证据正文没有绑定原始 Job、请求、用量和完整执行栅栏");
  if (capture !== undefined && (!object(capture) || Object.keys(capture).sort().join(",") !== "body,customResponseHeaders" ||
    capture.body !== "redacted_full" || !["not_captured", "captured_redacted"].includes(String(capture.customResponseHeaders)))) {
    throw new DomainError("authorization_error", "HTTP 证据采集说明不符合严格合同");
  }
  if (body.truncated === true && (!object(capture) || digest(body.capture as JsonObject) !== digest(capture))) throw new DomainError("authorization_error", "HTTP 截断预览采集说明必须与完整证据一致");
  const capturedHeaders = object(capture) && capture.customResponseHeaders === "captured_redacted";
  if (capturedHeaders) {
    const headers = response?.customResponseHeaders;
    if (!object(headers) || !Object.keys(headers).length || Object.values(headers).some(value => typeof value !== "string" || !value || (value as string).length > 2048)) throw new DomainError("authorization_error", "HTTP 白名单自定义响应头缺失或无效");
  }
  const requestKeys = object(request) ? Object.keys(request) : [];
  const allowedRequestKeys = new Set(["bodyHash", "byteLength", "method", "url", "rawRequestTarget"]);
  const validRawRequestTarget = request?.rawRequestTarget === undefined || (typeof request.rawRequestTarget === "string" && Buffer.byteLength(request.rawRequestTarget, "utf8") <= 8192);
  const requestValid = object(request)
    && ["bodyHash", "byteLength", "method", "url"].every(k => Object.hasOwn(request, k))
    && requestKeys.every(k => allowedRequestKeys.has(k))
    && validRawRequestTarget
    && request.method === permit.scopeInput.method
    && request.url === permit.scopeInput.target
    && request.byteLength === receipt.usage.requestBytes
    && typeof request.bodyHash === "string"
    && /^sha256:[0-9a-f]{64}$/.test(request.bodyHash);
  const responseKeys = object(response) ? Object.keys(response) : [];
  const allowedResponseKeys = new Set(["bodyHash", "byteLength", "charset", "location", "mediaType", "status", "text", "elapsedMs", "passiveSignals", ...(capturedHeaders ? ["customResponseHeaders"] : [])]);
  const validElapsedMs = response?.elapsedMs === undefined || (typeof response.elapsedMs === "number" && Number.isFinite(response.elapsedMs) && response.elapsedMs >= 0);
  const validPassiveSignals = response?.passiveSignals === undefined || object(response.passiveSignals) || Array.isArray(response.passiveSignals);
  const responseValid = object(response)
    && ["bodyHash", "byteLength", "charset", "location", "mediaType", "status", "text"].every(k => Object.hasOwn(response, k))
    && responseKeys.every(k => allowedResponseKeys.has(k))
    && validElapsedMs
    && validPassiveSignals
    && response.status === receipt.result.status
    && response.location === receipt.result.location
    && response.byteLength === receipt.usage.responseBytes
    && response.byteLength === body.byteLength
    && response.mediaType === body.mediaType
    && response.charset === body.charset
    && typeof response.text === "string"
    && response.text.startsWith(String(body.text))
    && typeof response.bodyHash === "string"
    && /^sha256:[0-9a-f]{64}$/.test(response.bodyHash);
  if (!requestValid || !responseValid) throw new DomainError("authorization_error", "HTTP 实体计数、原始摘要或脱敏预览与持久证据不符");
  if (!object(network) || Object.keys(network).sort().join(",") !== "address,connectedAt,family,port,resolvedAt" || typeof network.address !== "string" || isIP(network.address) !== network.family || network.port !== permit.scopeInput.port || typeof network.resolvedAt !== "string" || !network.resolvedAt.endsWith("Z") || !Number.isFinite(Date.parse(network.resolvedAt)) || typeof network.connectedAt !== "string" || !network.connectedAt.endsWith("Z") || !Number.isFinite(Date.parse(network.connectedAt))) throw new DomainError("authorization_error", "HTTP 真实对端或连接时间出处无效");
  return prepared;
}
export async function commitToolResult(tx: EbTransaction, actor: EbPrincipal, input: EbActionResultRequest, prepared: ToolResultPreparation): Promise<JsonObject> {
  const action = await read(tx, actor, input.requestId), source = await catalogSource(tx, actor, input.resultRef);
  if (!action || !source || source.catalogDigest !== prepared.source.catalogDigest || prepared.requestHash !== digest(input) || !prepared.receipt) throw new DomainError("stale_version", "工具结果在验证后变化");
  assertIdentity(action, input);
  if (action.row.status === "denied") throw new DomainError("conflict", "发送前拒绝的工具动作不能改写");
  const evidence = prepared.evidence && await catalogSource(tx, actor, prepared.evidence.ref);
  if (!evidence || evidence.catalogDigest !== prepared.evidence!.catalogDigest) throw new DomainError("stale_version", "HTTP 完整证据目录在结算前变化");
  await prepareToolEvidence(tx, actor, prepared);
  if (input.resultDigest !== digest(prepared.receipt.result)) throw new DomainError("idempotency_conflict", "工具结果摘要与真实正文不符");
  if (action.binding.receipt) { tx.auditSuppressed = true; return { created: false, ...output(action) }; }
  if (digest(action.binding as unknown as JsonObject) !== prepared.bindingHash) throw new DomainError("stale_version", "工具状态在读取结果期间改变");
  const { permit, jobId } = action.binding;
  await settleToolReservation(tx.sql, actor.engagementId, jobId, permit.reservation, prepared.receipt.usage.requestBytes + prepared.receipt.usage.responseBytes);
  const updated = await transition(tx, actor, action, "executed", { ...action.binding, receipt: prepared.receipt, resultRef: input.resultRef, resultDigest: input.resultDigest });
  return { created: true, ...output(updated) };
}
