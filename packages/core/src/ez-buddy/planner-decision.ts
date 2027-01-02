import { contextChainDigests } from "./history.js";
import type { EbPrincipal, EbTaskManifest, JsonObject, JsonValue, PerAssignmentSoftCap, PlannerAdaptiveBatchShard, PlannerContextForkSource, PlannerJobInput, PlannerSnapshotHeader, PlannerSnapshotItem, PlannerCommitRequest, PlannerProgressRequest, PlannerQueryRequest, PlannerDecisionContent, PlannerModelEvidence } from "@taric/schemas";
import { retireCancelledAssignment } from "./finding-candidates.js";
import { activateHypothesesForMaterializedAssignment, activeHypothesisNodeIdsForAssignment, assertKnownHypothesisNodeIds, enrichAdaptiveManifestWithHypotheses, releaseHypothesisActiveAssignment } from "./hypotheses.js";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { scopeTargetContains } from "../scope-revision.js";
import { canonicalJson, digest, providerRequestDigest } from "./digest.js";
import { serializeOrderedPlannerPrompt } from "./ordered-planner-prompt.js";
import { decodeContextRevisionRow, type ContextRevisionStorageRow } from "./context-codec.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import type { EbControlRow } from "./types.js";
import type { JobRow } from "./processing-authorization.js";
import { priorRequest, rememberRequest, requireControl } from "./processing-authorization.js";
import { countOccupiedSolverJobs } from "./planner-capacity.js";
import { applyPlannerScratchpadUpdate } from "./planner-scratchpad.js";
import { plannerAuthorizationContext, plannerBudgetItems, plannerSnapshotDigests, validateAdvisoryBrief, validatePlannerScratchpad } from "./planner-snapshot.js";
import { unresolvedExecution } from "./planner-tick.js";
import { createAssignment, commitJobResult, validateExecution, readCurrentJob } from "./jobs.js";
import { queryAssets, queryTestItems, queryScopeProjection } from "./engagement-scope.js";
import { queryCoverage } from "./engagement-coverage.js";
import { historicalExecution } from "./effects.js";
import { changeEngagementState } from "./engagement-control.js";
import { plannerAssignLead, plannerDisposeLead, autoDeferExhaustedLeads, MAX_LEAD_ATTEMPTS } from "./leads.js";
import { appendDomainEvent } from "./events.js";
import { assertTenantBinding } from "./tenant.js";
import { appendCollabBoardMessage } from "./collab.js";
import type { EbCollabBoardAppendRequest, PlannerJobInput as PlannerJobInputType } from "@taric/schemas";
import { declaredModelProfile, planRatesFor } from "./processing-authorization.js";
import { retesterRosterName } from "./retester.js";

const TERMINAL_ASSIGNMENT_PHASES = ["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"];
/** §7.2 检查点边界：continue_assignment 只允许前身花名册成员处于 waiting / waiting_continuation。 */
const CONTINUATION_CHECKPOINT_STATES = new Set(["waiting", "waiting_continuation"]);
/** 按新档位费率收敛后，后继 Run 至少可用的 token 数。 */
export const MIN_SUCCESSOR_TOKENS = 1000;
/** 分片/续跑声明的 modelProfileRef 解析为该档位的 Solver 处理授权（PlannerJobInput.modelProfileAuthorizations）；未声明或无档位授权时沿用默认 Solver 授权。 */
function processingAuthorizationForProfile(input: PlannerJobInputType, profileRef: string | null | undefined): string {
  return (profileRef && input.modelProfileAuthorizations?.find(item => item.profileId === profileRef)?.processingAuthorizationRef) || input.solverProcessingAuthorizationRef;
}
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

function validateForkSourceContent(forkSource: PlannerContextForkSource, label: string): void {
  if (forkSource.redacted !== true) {
    reject(`${label} forkSource 必须携带 redacted: true`);
  }
  if (!Number.isSafeInteger(forkSource.forkDepth) || forkSource.forkDepth < 1 || forkSource.forkDepth > 3) {
    reject(`${label} forkSource forkDepth 必须在 1 至 3 之间`);
  }
  if (!SHA256_DIGEST_RE.test(forkSource.contextHeadHash) || !SHA256_DIGEST_RE.test(forkSource.redactedSummaryRef)) {
    reject(`${label} forkSource 摘要格式无效`);
  }
  if (!forkSource.predecessorAssignmentId.trim() || !forkSource.contextRevisionRef.trim()) {
    reject(`${label} forkSource 来源标识不能为空`);
  }
  if (!Number.isSafeInteger(forkSource.historyWatermark) || forkSource.historyWatermark < 0) {
    reject(`${label} forkSource historyWatermark 必须为非负安全整数`);
  }
  if (forkSource.predecessorRosterName !== undefined && !forkSource.predecessorRosterName.trim()) {
    reject(`${label} forkSource predecessorRosterName 不能为空白`);
  }
}

function validateAdaptiveShardContent(shard: PlannerAdaptiveBatchShard, label: string): void {
  if (!Array.isArray(shard.assetScope) || shard.assetScope.length === 0 || shard.assetScope.length > 100 || new Set(shard.assetScope).size !== shard.assetScope.length) {
    reject(`${label} assetScope 必须包含1至100个唯一资产`);
  }
  if (!shard.directiveBrief.trim() || shard.directiveBrief.length > 4096) {
    reject(`${label} directiveBrief 必须非空且不超过4096个UTF-16字符`);
  }
  for (const key of ["tokens", "bytes", "costMicros"] as const) {
    if (!Number.isSafeInteger(shard.budget[key]) || shard.budget[key] <= 0) {
      reject(`${label}预算必须为正安全整数`);
    }
  }
  for (const field of ["rosterName", "workGroupId", "modelProfileRef"] as const) {
    const candidate = shard[field];
    if (candidate !== undefined && !candidate.trim()) reject(`${label}协同标识不能为空白`);
  }
  if (shard.forkSource !== undefined) {
    validateForkSourceContent(shard.forkSource, label);
  }
  if (shard.positiveTargetCellRefs !== undefined) {
    if (!Array.isArray(shard.positiveTargetCellRefs) || shard.positiveTargetCellRefs.length > 16) {
      reject(`${label} positiveTargetCellRefs 数量不得超过 16`);
    }
    if (new Set(shard.positiveTargetCellRefs).size !== shard.positiveTargetCellRefs.length) {
      reject(`${label} positiveTargetCellRefs 不能包含重复项`);
    }
    if (shard.positiveTargetCellRefs.some(cellId => typeof cellId !== "string" || !cellId.trim())) {
      reject(`${label} positiveTargetCellRefs 必须为非空字符串`);
    }
  }
}

async function validateAdaptiveShardRefs(
  tx: EbTransaction,
  principal: EbPrincipal,
  frozen: { items: PlannerSnapshotItem[] },
  context: { scope: { assetIds: string[] } },
  assets: Awaited<ReturnType<typeof queryAssets>>,
  coverage: Awaited<ReturnType<typeof queryCoverage>>,
  projection: Awaited<ReturnType<typeof queryScopeProjection>>,
  shard: PlannerAdaptiveBatchShard,
  label: string,
): Promise<string[]> {
  const sortedAssetScope = [...new Set(shard.assetScope)].sort();
  for (const assetId of sortedAssetScope) {
    const asset = assets.find(a => a.assetId === assetId);
    if (!asset || !context.scope.assetIds.includes(assetId)) {
      throw new DomainError("authorization_error", `${label}资产不在当前 scopeRevision 授权范围内：${assetId}`);
    }
    const oldAsset = frozen.items.find(item => item.domain === "asset" && item.id === assetId);
    const assetRecord = await transactionStore(tx).get(assetId);
    if (oldAsset?.domain !== "asset" || !assetRecord || oldAsset.value.version !== assetRecord.version) {
      throw new DomainError("stale_version", `${label}资产不在冻结快照中或版本已变化：${assetId}`);
    }
    const url = ["url", "service"].includes(asset.kind) ? new URL(asset.canonicalTarget) : undefined;
    const host = url ? url.hostname.replace(/^\[|\]$/g, "") : asset.canonicalTarget;
    if (url && (!projection.allowedProtocols.some(p => p === url.protocol.slice(0, -1)) || !projection.allowedPorts.includes(Number(url.port || (url.protocol === "https:" ? 443 : 80)))) || !projection.allowedHosts.some(t => scopeTargetContains(t, host)) || projection.excludedTargets.some(t => scopeTargetContains(t, host))) {
      throw new DomainError("authorization_error", `${label}资产不满足当前范围目标及协议：${assetId}`);
    }
  }
  const predecessors = new Set(shard.predecessorAssignmentIds);
  if (shard.forkSource !== undefined) {
    validateForkSourceContent(shard.forkSource, label);
    predecessors.add(shard.forkSource.predecessorAssignmentId);
  }
  for (const predId of predecessors) {
    const pred = await tx.sql.get<{ engagement_id: string }>(
      "SELECT engagement_id FROM eb_assignments WHERE assignment_id=?",
      predId,
    );
    if (!pred || pred.engagement_id !== principal.engagementId) {
      throw new DomainError("authorization_error", `${label}前置分派不存在或不属于当前项目：${predId}`);
    }
  }
  if (shard.forkSource !== undefined) {
    await validateForkSourceAuthority(tx, principal, shard.forkSource, label);
  }
  for (const ref of shard.priorEvidenceRefs) {
    const inCatalog = await tx.sql.get<{ engagement_id: string }>(
      "SELECT engagement_id FROM artifact_catalog WHERE content_ref=? AND engagement_id=?",
      ref,
      principal.engagementId,
    );
    const inRecords = inCatalog
      ? undefined
      : await tx.sql.get<{ engagement_id: string }>(
          "SELECT engagement_id FROM records WHERE id=? AND engagement_id=? AND kind='evidence'",
          ref,
          principal.engagementId,
        );
    if (!inCatalog && !inRecords) {
      throw new DomainError("authorization_error", `${label}历史证据引用不存在或不属于当前项目：${ref}`);
    }
  }
  for (const contextId of shard.contextIds) {
    // Taric 权威库未建 eb_operator_contexts 表；仅接受同项目 records(kind='operator_context') 记录，其余一律 fail-closed 拒绝。
    const ctxRecord = await tx.sql.get<{ engagement_id: string }>(
      "SELECT engagement_id FROM records WHERE id=? AND engagement_id=? AND kind='operator_context'",
      contextId,
      principal.engagementId,
    );
    if (!ctxRecord) {
      throw new DomainError("authorization_error", `${label}上下文引用不存在或不属于当前项目：${contextId}`);
    }
  }
  if (shard.positiveTargetCellRefs !== undefined) {
    if (shard.positiveTargetCellRefs.length > 16 || new Set(shard.positiveTargetCellRefs).size !== shard.positiveTargetCellRefs.length) {
      throw new DomainError("validation_error", `${label} positiveTargetCellRefs 超限或重复`);
    }
    for (const cellId of shard.positiveTargetCellRefs) {
      const binding = coverage.bindings.find(item => item.cellId === cellId);
      if (!binding) {
        throw new DomainError("authorization_error", `${label}目标阳性覆盖单元不在当前覆盖清单内：${cellId}`);
      }
      if (!sortedAssetScope.includes(binding.assetId)) {
        throw new DomainError("authorization_error", `${label}目标阳性覆盖单元所属资产不在 assetScope 内：${cellId}`);
      }
    }
  }
  return sortedAssetScope;
}

function buildAdaptiveTaskManifest(
  sortedAssetScope: string[],
  shard: PlannerAdaptiveBatchShard,
  coverageManifestRef: string,
  credentialRefs: string[],
  inheritedWorkGroupId?: string,
  group?: { groupSlug: string; completionMode: "incremental_wake" | "quorum_wake" },
): EbTaskManifest {
  const effectiveWorkGroupId = shard.workGroupId ?? inheritedWorkGroupId;
  return {
    title: `自适应任务：${sortedAssetScope.join(",")}`,
    objective: "仅在以下宿主冻结的 assetScope 与批准工具/范围/凭据内执行一次自适应探索任务，不得扩展目标或读取凭据正文；若遇确定性阻断，如实记录限制。冻结事实：" + canonicalJson({
      version: "eb.planner.adaptive-task/1",
      assetScope: sortedAssetScope,
      directiveBrief: shard.directiveBrief,
      predecessorAssignmentIds: shard.predecessorAssignmentIds,
      priorEvidenceRefs: shard.priorEvidenceRefs,
      contextIds: shard.contextIds,
      ...(shard.rosterName !== undefined ? { rosterName: shard.rosterName } : {}),
      ...(effectiveWorkGroupId !== undefined ? { workGroupId: effectiveWorkGroupId } : {}),
      ...(shard.modelProfileRef !== undefined ? { modelProfileRef: shard.modelProfileRef } : {}),
      ...(shard.forkSource !== undefined ? { forkSource: shard.forkSource } : {}),
      ...(shard.positiveTargetCellRefs !== undefined ? { positiveTargetCellRefs: [...shard.positiveTargetCellRefs] } : {}),
    }),
    acceptanceCriteria: [shard.directiveBrief],
    coverageManifestRef,
    coverageCellRefs: [],
    sourceRefs: [...shard.sourceRefs],
    credentialRefs,
    species: "adaptive",
    assetScope: sortedAssetScope,
    directiveBrief: shard.directiveBrief,
    ...(group !== undefined ? { groupSlug: group.groupSlug, completionMode: group.completionMode } : {}),
    predecessorAssignmentIds: [...shard.predecessorAssignmentIds],
    priorEvidenceRefs: [...shard.priorEvidenceRefs],
    contextIds: [...shard.contextIds],
    ...(shard.rosterName !== undefined ? { rosterName: shard.rosterName } : {}),
    ...(effectiveWorkGroupId !== undefined ? { workGroupId: effectiveWorkGroupId } : {}),
    ...(shard.modelProfileRef !== undefined ? { modelProfileRef: shard.modelProfileRef } : {}),
    ...(shard.forkSource !== undefined ? { forkSource: { ...shard.forkSource } } : {}),
    ...(shard.positiveTargetCellRefs !== undefined ? { positiveTargetCellRefs: [...shard.positiveTargetCellRefs] } : {}),
  };
}

type FrozenLeadItem = Extract<PlannerSnapshotItem, { domain: "lead" }>;
const BASE_LEAD_RETESTABLE_STATUSES: readonly string[] = Object.freeze(["not_tested", "tested_no_observation", "inconclusive", "blocked"]);
const POSITIVE_LEAD_RETESTABLE_STATUSES: readonly string[] = Object.freeze([...BASE_LEAD_RETESTABLE_STATUSES, "positive"]);

/** 按计划策略解析线索派生复验允许的覆盖单元状态：默认不含 positive，仅当 plan.leadRetestPolicy.allowPositiveLeadRetest === true 时允许。 */
export function resolveLeadRetestableStatuses(plan?: { leadRetestPolicy?: { allowPositiveLeadRetest?: boolean } }): readonly string[] {
  return plan?.leadRetestPolicy?.allowPositiveLeadRetest === true
    ? POSITIVE_LEAD_RETESTABLE_STATUSES
    : BASE_LEAD_RETESTABLE_STATUSES;
}

/** 默认线索派生复验允许的覆盖单元状态（不含 positive；如需对 positive 复测须在计划 leadRetestPolicy 显式启用）。 */
export const LEAD_RETESTABLE_STATUSES: readonly string[] = BASE_LEAD_RETESTABLE_STATUSES;
function frozenLeadItem(items: PlannerSnapshotItem[], leadId: string): FrozenLeadItem {
  const item = items.find((candidate): candidate is FrozenLeadItem => candidate.domain === "lead" && candidate.id === leadId);
  if (!item) reject("规划线索不在冻结快照的非终态线索域");
  return item!;
}

/**
 * ContextForkSource 五项 fail-closed 校验（① 同项目由前置分派循环保证）：
 * ② 前身分派必须有真实绑定该 sessionId 的 run-bound work_run，且 contextHeadHash 等于 contextRevisionRef 处的连续链摘要；
 * ③ redactedSummaryRef 必须已作为 context_summary 登记在被分支会话下；④ forkDepth 必须等于前身深度 + 1 且不超过 3（无分支前身为 1）；
 * ⑤ 子任务 assetScope 由上面的逐资产当前范围校验保证。
 */
async function validateForkSourceAuthority(tx: EbTransaction, principal: EbPrincipal, forkSource: PlannerContextForkSource, label: string): Promise<void> {
  const separator = forkSource.contextRevisionRef.lastIndexOf(":");
  const sessionId = separator > 0 ? forkSource.contextRevisionRef.slice(0, separator) : "";
  const revision = Number(separator > 0 ? forkSource.contextRevisionRef.slice(separator + 1) : NaN);
  if (!sessionId || !Number.isSafeInteger(revision) || revision < 1) throw new DomainError("validation_error", `${label}forkSource contextRevisionRef 必须是 <sessionId>:<revision>`);
  const predecessorJob = await tx.sql.get<{ job_id: string; work_item_id: string; task_manifest: string }>(
    "SELECT j.job_id,j.work_item_id,a.task_manifest FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.assignment_id=? AND a.engagement_id=?",
    forkSource.predecessorAssignmentId, principal.engagementId,
  );
  const boundRun = predecessorJob
    ? await tx.sql.get("SELECT 1 FROM artifact_sessions s JOIN work_runs r ON r.run_id=s.work_run_id WHERE s.engagement_id=? AND s.session_id=? AND s.mode='run-bound' AND r.work_item_id=?", principal.engagementId, sessionId, predecessorJob.work_item_id)
    : undefined;
  if (!predecessorJob || !boundRun) throw new DomainError("authorization_error", `${label}forkSource 前身分派没有绑定会话 ${sessionId} 的真实 work_run`);
  const chain = (await contextChainDigests(tx, principal.engagementId, sessionId, revision)).get(revision);
  if (chain === undefined || chain !== forkSource.contextHeadHash) throw new DomainError("authorization_error", `${label}forkSource contextHeadHash 与上下文修订链摘要不符`);
  // 脱敏摘要必须登记在被分支的那个会话下（与宿主按会话路径回读一致），其他会话的同名摘要不算
  const registered = await tx.sql.get("SELECT 1 FROM eb_committed_evidence_refs WHERE engagement_id=? AND session_id=? AND content_hash=? AND kind='context_summary'", principal.engagementId, sessionId, forkSource.redactedSummaryRef);
  if (!registered) throw new DomainError("conflict", `${label}forkSource 脱敏摘要 ${forkSource.redactedSummaryRef} 尚未登记在被分支会话 ${sessionId} 下`);
  const predecessorFork = (JSON.parse(predecessorJob.task_manifest) as { forkSource?: { forkDepth?: unknown } }).forkSource;
  const predecessorDepth = typeof predecessorFork?.forkDepth === "number" ? predecessorFork.forkDepth : 0;
  const expectedDepth = predecessorDepth === 0 ? 1 : predecessorDepth + 1;
  if (forkSource.forkDepth !== expectedDepth || expectedDepth > 3) throw new DomainError("validation_error", `${label}forkSource forkDepth 必须为前身深度 + 1（当前应为 ${expectedDepth}，上限 3）`);
}

function reject(message: string): never { throw new DomainError("conflict", message); }
const json = (value: unknown) => value as JsonValue;
const equal = (a: unknown, b: unknown) => canonicalJson(json(a)) === canonicalJson(json(b));
const object = (value: unknown): JsonObject => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return reject("规划证据不是严格对象");
  return value as JsonObject;
};
const exact = (value: JsonObject, keys: string[]) => { if (Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) reject("规划证据字段无效"); };

export async function plannerBasicAccess(tx: EbTransaction, principal: EbPrincipal, engagementId: string, jobId: string) {
  if (principal.role !== "host" || principal.engagementId !== engagementId) throw new DomainError("authorization_error", "规划操作只允许同项目宿主");
  const control = await tx.sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", engagementId);
  if (!control || control.owner_host !== principal.id) throw new DomainError("authorization_error", "规划操作不属于当前监管宿主");
  const job = await readCurrentJob(tx.sql, jobId);
  if (job.engagement_id !== engagementId || job.kind !== "planner") throw new DomainError("authorization_error", "规划任务不属于当前项目");
  const input = JSON.parse(job.input_body) as PlannerJobInput;
  validateContract("plannerJobInput", input);
  if (digest(json(input)) !== job.input_digest) reject("规划任务冻结输入损坏");
  return { control, job, input };
}

/** claim、renew、begin 和新决定共用当前批准上下文，历史回执读取不调用此函数。 */
export async function validatePlannerJob(
  tx: EbTransaction,
  principal: EbPrincipal,
  job: JobRow,
  options?: { allowSiblingStopping?: boolean },
) {
  const input = JSON.parse(job.input_body) as PlannerJobInput;
  validateContract("plannerJobInput", input);
  const control = await requireControl(tx.sql, principal.engagementId, principal.id, true);
  const context = await plannerAuthorizationContext(tx, principal, input.processingAuthorizationRef, input.policyDigest);
  const policy = context.authorization.plannerSnapshotPolicy!;
  if (digest(json(input)) !== job.input_digest || input.managerEpoch !== control.manager_epoch || input.executionGeneration !== control.execution_generation || input.planRevision !== context.plan.planRevision || input.scopeRevision !== context.scope.scopeRevision || input.promptDigest !== policy.promptDigest || input.modelRef !== policy.modelRef || input.solverProcessingAuthorizationRef !== policy.solverProcessingAuthorizationRef || !context.product.active || context.product.status !== "running" || !context.plan.autoDispatch || await tx.sql.now() >= input.deadlineAt) reject("规划任务的当前批准、代际或期限已失效");
  if (await unresolvedExecution(tx, principal.engagementId, control, await tx.sql.now(), {
    allowSiblingStopping: options?.allowSiblingStopping === true,
    selfRunId: job.active_run_ref,
  })) reject("规划执行存在真实未知或未收敛占用（unresolved_execution_blocking）");
  return { ...context, input, control };
}

export async function frozenPlannerInput(tx: EbTransaction, principal: EbPrincipal, input: PlannerJobInput) {
  const row = await tx.sql.get<{ header: string }>("SELECT header FROM eb_planner_snapshots WHERE snapshot_id=? AND engagement_id=? AND principal_id=?", input.snapshotId, principal.engagementId, principal.id);
  if (!row) reject("原规划快照不存在或归属无效");
  const header = JSON.parse(row.header) as PlannerSnapshotHeader;
  const items = (await tx.sql.all<{ body: string }>("SELECT body FROM eb_planner_snapshot_items WHERE snapshot_id=? ORDER BY ordinal", input.snapshotId)).map(r => JSON.parse(r.body) as PlannerSnapshotItem);
  validateContract("plannerSnapshotHeader", header);
  if (header.advisoryBrief !== undefined) validateAdvisoryBrief(header.advisoryBrief);
  if (header.scratchpad !== undefined) validatePlannerScratchpad(header.scratchpad);
  for (const item of items) validateContract("plannerSnapshotItem", item);
  const { snapshotDigest, semanticDigest, ...body } = header;
  if (!equal(plannerSnapshotDigests(body, items), { snapshotDigest, semanticDigest }) || items.length !== header.totalItems || snapshotDigest !== input.snapshotDigest || semanticDigest !== input.semanticDigest || header.controlRevision !== input.controlRevision || header.productRevision !== input.productRevision || header.scopeRevision !== input.scopeRevision || header.planRevision !== input.planRevision || header.processingAuthorizationRef !== input.processingAuthorizationRef || header.policyDigest !== input.policyDigest || header.managerEpoch !== input.managerEpoch || header.executionGeneration !== input.executionGeneration) reject("原规划输入与完整冻结快照不符");
  const fullPrompt = serializeOrderedPlannerPrompt({ header, items });
  const seal = await tx.sql.get<{ status: string; prompt: string | null; prompt_digest: string; byte_length: number; snapshot_digest: string }>("SELECT status,prompt,prompt_digest,byte_length,snapshot_digest FROM eb_state_fold_seals WHERE engagement_id=? AND snapshot_id=?", principal.engagementId, input.snapshotId);
  if (seal && seal.status === "sealed" && seal.prompt !== null) {
    if (seal.snapshot_digest !== input.snapshotDigest || digest(seal.prompt) !== seal.prompt_digest || Buffer.byteLength(seal.prompt, "utf8") > 262144 || seal.byte_length !== Buffer.byteLength(seal.prompt, "utf8")) reject("封板紧凑输入与冻结快照或摘要不符");
    return { header, items, prompt: seal.prompt };
  }
  return { header, items, prompt: fullPrompt };
}

export function plannerContentFromAssistant(message: JsonObject): PlannerDecisionContent {
  if (message.role !== "assistant" || message.stopReason !== "stop" || !Array.isArray(message.content)) reject("规划模型必须成功停止并返回完整消息");
  const parts = message.content.map(object);
  const texts = parts.filter(part => part.type === "text");
  if (texts.length !== 1 || parts.some(part => !["text", "thinking"].includes(String(part.type))) || typeof texts[0]!.text !== "string") reject("规划模型只能提供一个完整文本且不得调用工具");
  let content: unknown;
  try { content = JSON.parse(texts[0]!.text); } catch { return reject("规划模型文本不是唯一 JSON 对象"); }
  validateContract("plannerDecisionContent", content);
  const value = content as PlannerDecisionContent;
  if (!value.reason.trim() || value.reason.length > 4096) reject("规划模型说明必须非空且不超过4096个UTF-16字符");
  if (value.kind === "dispatch") {
    const assets = new Set<string>();
    const cells = new Set<string>();
    let count = 0;
    for (const target of value.targets) {
      if (assets.has(target.assetId)) reject("规划目标资产不能重复");
      assets.add(target.assetId);
      for (const testItemId of target.testItemIds) {
        const cell = `${target.assetId}/${testItemId}`;
        if (cells.has(cell)) reject("规划覆盖单元不能重复");
        cells.add(cell);
        count += 1;
        if (count > 100) reject("规划展开单元数量必须在1至100之间");
      }
    }
    if (count === 0) reject("规划展开单元数量必须在1至100之间");
    const leadIds = new Set<string>();
    for (const target of value.targets) for (const leadId of target.parentLeadIds ?? []) {
      if (leadIds.has(leadId)) reject("同一线索不能在一次派发中重复消化");
      leadIds.add(leadId);
    }
  }
  if (value.kind === "dispatch_adaptive") {
    validateAdaptiveShardContent(value, "adaptive 派发");
  }
  if (value.kind === "dispatch_adaptive_batch") {
    if (!Array.isArray(value.shards) || value.shards.length === 0 || value.shards.length > 100) {
      reject("adaptive 批量派发 shards 数量必须在1至100之间");
    }
    if (value.workGroupId !== undefined && !value.workGroupId.trim()) {
      reject("adaptive 批量派发 workGroupId 不能为空白");
    }
    for (const [idx, shard] of value.shards.entries()) {
      validateAdaptiveShardContent(shard, `adaptive 批量分片[${idx}]`);
    }
  }
  if (value.kind === "stop_assignment") {
    if (!value.assignmentId.trim()) reject("stop_assignment assignmentId 不能为空");
    if (value.settlementRounds !== undefined && (!Number.isSafeInteger(value.settlementRounds) || value.settlementRounds < 1 || value.settlementRounds > 8)) {
      reject("stop_assignment settlementRounds 必须在 1 至 8 之间");
    }
  }
  if (value.kind === "stop_work_group") {
    if (!value.workGroupId.trim()) reject("stop_work_group workGroupId 不能为空");
    if (value.settlementRounds !== undefined && (!Number.isSafeInteger(value.settlementRounds) || value.settlementRounds < 1 || value.settlementRounds > 8)) {
      reject("stop_work_group settlementRounds 必须在 1 至 8 之间");
    }
  }
  if (value.kind === "dispose_leads") {
    const leadIds = new Set<string>();
    for (const disposition of value.dispositions) {
      if (leadIds.has(disposition.leadId)) reject("同一线索不能重复处置");
      leadIds.add(disposition.leadId);
      if (!disposition.reason.trim() || disposition.reason.length > 4096) reject("线索处置理由必须非空且不超过4096个UTF-16字符");
    }
  }
  return value;
}

async function inputContext(tx: EbTransaction, principal: EbPrincipal, job: JobRow, input: PlannerJobInput, sessionId: string, revision: number) {
  const session = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  const run = job.active_run_ref ? await tx.sql.get<{ generation: number; body: string }>("SELECT generation,body FROM work_runs WHERE run_id=?", job.active_run_ref) : undefined;
  if (!session || session.mode !== "run-bound" || session.owner_host !== principal.id || session.work_run_id !== job.active_run_ref || !run || session.attempt_id !== JSON.parse(run.body).attempt_ref || session.generation !== run.generation) reject("规划模型会话未绑定原执行");
  const row = await tx.sql.get<ContextRevisionStorageRow>("SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", principal.engagementId, sessionId, revision);
  if (!row) reject("规划输入 Context 不存在");
  const context = await decodeContextRevisionRow(row) as { sessionId: string; revision: number; digest: string; sourceWatermark: number; messages: JsonObject[] };
  const frozen = await frozenPlannerInput(tx, principal, input);
  if (context.sessionId !== sessionId || context.revision !== revision || digest(context.messages) !== context.digest || context.messages.length !== 2 || frozen.prompt.length > 262144) reject("规划输入 Context 不完整或超限");
  const [system, user] = context.messages;
  exact(object(system), ["role", "content", "timestamp"]); exact(object(user), ["role", "content", "timestamp"]);
  if (system!.role !== "system" || system!.timestamp !== 0 || typeof system!.content !== "string" || digest(system!.content) !== input.promptDigest || user!.role !== "user" || !Number.isSafeInteger(user!.timestamp) || Number(user!.timestamp) < 0 || !equal(user!.content, [{ type: "text", text: frozen.prompt }])) reject("规划 Context 与批准 system 和原完整输入不符");
  return context;
}

async function settledAssistant(tx: EbTransaction, principal: EbPrincipal, job: JobRow, sessionId: string, sequence: number, providerAttemptId: string, allowError = false) {
  const provider = await tx.sql.get<{ body: string; status: string; job_id: string; host_id: string; run_id: string; attempt_id: string; generation: number; model_digest: string; request_digest: string; evidence_ref: string }>("SELECT * FROM eb_provider_requests WHERE engagement_id=? AND provider_attempt_id=?", principal.engagementId, providerAttemptId);
  const requestRows = await tx.sql.all<{ body: string }>("SELECT body FROM eb_provider_requests WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
  const nonFoldCount = requestRows.filter(row => (JSON.parse(row.body) as { request?: { purpose?: unknown } }).request?.purpose !== "state_fold").length;
  if (!provider || !(provider.status === "completed" || allowError && provider.status === "error") || provider.job_id !== job.job_id || provider.host_id !== principal.id || provider.run_id !== job.active_run_ref || nonFoldCount !== 1) reject("规划决定缺少唯一真实已结算 Provider");
  const session = await tx.sql.get<{ mode: string; work_run_id: string; attempt_id: string; generation: number; owner_host: string }>("SELECT * FROM artifact_sessions WHERE engagement_id=? AND session_id=?", principal.engagementId, sessionId);
  if (!session || session.mode !== "run-bound" || session.work_run_id !== provider.run_id || session.attempt_id !== provider.attempt_id || session.generation !== provider.generation || session.owner_host !== principal.id) reject("规划归档会话不属于真实Provider执行");
  const snapshot = JSON.parse(provider.body) as JsonObject, usage = object(snapshot.usage);
  if (typeof snapshot.terminalDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(snapshot.terminalDigest) || !provider.evidence_ref || usage.evidenceRef !== provider.evidence_ref) reject("规划 Provider 缺少已结算终态证据");
  const head = await tx.sql.get<{ sequence: number; head_hash: string }>("SELECT * FROM eb_history_heads WHERE engagement_id=? AND session_id=? AND branch_id='main'", principal.engagementId, sessionId);
  const segments = await tx.sql.all<{ sequence: number; body: string; previous_hash: string | null; content_hash: string }>("SELECT * FROM eb_history_segments WHERE engagement_id=? AND session_id=? AND branch_id='main' ORDER BY sequence", principal.engagementId, sessionId);
  let previous: string | null = null;
  for (const [index, segment] of segments.entries()) {
    if (segment.sequence !== index + 1 || segment.previous_hash !== previous || digest(JSON.parse(segment.body)) !== segment.content_hash) reject("规划 History 连续链损坏");
    previous = segment.content_hash;
  }
  if (!head || head.sequence !== sequence || segments.length !== sequence || head.head_hash !== previous) reject("规划 History 缺少当前连续屏障");
  const event = object(JSON.parse(segments.at(-1)!.body)); exact(event, ["type", "message"]);
  const message = object(event.message);
  if (event.type !== "message_end" || message.role !== "assistant" || digest(message) !== snapshot.terminalDigest) reject("规划 assistant 与真实已结算终态不符");
  return { message, provider, snapshot, segments };
}

async function modelEvidence(tx: EbTransaction, principal: EbPrincipal, job: JobRow, input: PlannerJobInput, evidence: PlannerModelEvidence, expectedFence: PlannerCommitRequest["execution"]["fence"]) {
  const context = await inputContext(tx, principal, job, input, evidence.sessionId, evidence.inputContextRevision);
  const settled = await settledAssistant(tx, principal, job, evidence.sessionId, evidence.assistantSequence, evidence.providerAttemptId);
  const head = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_context_heads WHERE engagement_id=? AND session_id=?", principal.engagementId, evidence.sessionId);
  const outputRow = await tx.sql.get<ContextRevisionStorageRow>("SELECT body,body_compressed,storage_encoding FROM eb_context_revisions WHERE engagement_id=? AND session_id=? AND revision=?", principal.engagementId, evidence.sessionId, evidence.outputContextRevision);
  const output = outputRow ? await decodeContextRevisionRow(outputRow) as { sourceWatermark?: unknown; messages?: JsonValue[]; digest?: unknown } : undefined;
  const binding = await tx.sql.get<{ approval_body: string; authorization_ref: string; plan_revision: string }>("SELECT * FROM eb_provider_job_bindings WHERE job_id=?", job.job_id);
  const approval = binding ? JSON.parse(binding.approval_body) : undefined;
  const fence = object(settled.snapshot.fence);
  if (!equal(fence, expectedFence)) reject("规划Provider与原活跃执行栅栏不符");
  const userEvent = evidence.assistantSequence > 1 ? JSON.parse(settled.segments[evidence.assistantSequence - 2]!.body) : undefined;
  if (!output || head?.revision !== evidence.outputContextRevision || evidence.outputContextRevision !== evidence.inputContextRevision + 1 || output.sourceWatermark !== evidence.assistantSequence || context.sourceWatermark !== evidence.assistantSequence - 1 || !Array.isArray(output.messages) || !equal(output.messages, [...context.messages, settled.message]) || digest(output.messages) !== output.digest || !userEvent || userEvent.type !== "message_end" || !equal(userEvent.message, context.messages[1]) || !approval || settled.provider.model_digest !== input.modelRef || settled.provider.request_digest !== providerRequestDigest(input.modelRef, context.messages, approval.maxOutputTokens) || binding!.authorization_ref !== input.processingAuthorizationRef || binding!.plan_revision !== input.planRevision || settled.snapshot.authorizationRef !== input.processingAuthorizationRef || fence.runId !== job.active_run_ref || fence.attemptId !== settled.provider.attempt_id || fence.generation !== settled.provider.generation || fence.owner !== principal.id) reject("规划 Context、Provider 请求及执行证据没有连续绑定");
  return plannerContentFromAssistant(settled.message);
}

export async function queryPlannerDecision(tx: EbTransaction, principal: EbPrincipal, request: PlannerQueryRequest): Promise<JsonObject> {
  validateContract("plannerQueryRequest", request);
  await plannerBasicAccess(tx, principal, request.engagementId, request.jobId);
  tx.auditSuppressed = true;
  const row = await tx.sql.get<{ decision_body: string; receipt_body: string }>("SELECT * FROM eb_planner_decisions WHERE engagement_id=? AND job_id=?", principal.engagementId, request.jobId);
  const progress = await tx.sql.get<{ receipt_body: string }>("SELECT receipt_body FROM eb_planner_progress WHERE engagement_id=? AND job_id=? ORDER BY observed_at DESC,progress_id DESC LIMIT 1", principal.engagementId, request.jobId);
  if (row) validateContract("plannerStoredCommitResult", JSON.parse(row.receipt_body));
  return row ? { ...request, state: "committed", decision: JSON.parse(row.decision_body), receipt: JSON.parse(row.receipt_body) } : progress ? { ...request, state: "host_blocked", progress: JSON.parse(progress.receipt_body) } : { ...request, state: "pending" };
}

export async function recordPlannerProgress(tx: EbTransaction, principal: EbPrincipal, request: PlannerProgressRequest): Promise<JsonObject> {
  validateContract("plannerProgressRequest", request);
  const { job, input } = await plannerBasicAccess(tx, principal, request.engagementId, request.jobId);
  const history = await historicalExecution(tx.sql, principal.engagementId, request.fence);
  if (history.run.work_item_id !== job.work_item_id) reject("规划观察不属于原任务执行");
  const observation = request.observation, reason = observation.reason;
  const requestId = `planner:progress:${request.fence.attemptId}:${reason}${reason === "interrupted" ? `:${observation.stage}` : ""}`;
  if (request.requestId !== requestId) reject("规划观察请求号无效");
  const prior = await priorRequest(tx, principal, "eb.planner.progress", json(request) as JsonObject);
  if (prior) return prior;
  if (await tx.sql.get("SELECT 1 FROM eb_planner_decisions WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id)) reject("已提交决定不能被观察覆盖");
  const nonFoldProviderForAttempt = async () => {
    const rows = await tx.sql.all<{ body: string }>("SELECT body FROM eb_provider_requests WHERE engagement_id=? AND attempt_id=?", principal.engagementId, request.fence.attemptId);
    return rows.some(row => (JSON.parse(row.body) as { request?: { purpose?: unknown } }).request?.purpose !== "state_fold");
  };
  if (reason === "input_too_large") {
    if ((await frozenPlannerInput(tx, principal, input)).prompt.length <= 262144 || await nonFoldProviderForAttempt()) reject("输入超限观察缺少真实证据");
  } else if (reason === "mandatory_input_too_large") {
    const seal = await tx.sql.get<{ status: string }>("SELECT status FROM eb_state_fold_seals WHERE engagement_id=? AND snapshot_id=?", principal.engagementId, input.snapshotId);
    if (!seal || seal.status !== "mandatory_input_too_large" || await nonFoldProviderForAttempt()) reject("必留区超限观察缺少真实封板证据");
  } else if (reason === "reservation_unavailable") {
    await inputContext(tx, principal, job, input, observation.sessionId, observation.inputContextRevision);
    if (await nonFoldProviderForAttempt()) reject("预留观察已经存在真实请求");
  } else if (reason === "output_invalid") {
    const settled = await settledAssistant(tx, principal, job, observation.sessionId, observation.assistantSequence, observation.providerAttemptId, true);
    let invalid = false;
    try { plannerContentFromAssistant(settled.message); } catch { invalid = true; }
    if (!invalid) reject("输出无效观察不能伪造合法模型结果");
  }
  const receipt = { version: "eb.planner.progress/1", engagementId: principal.engagementId, jobId: job.job_id, progressId: uuidv7(), observedAt: await tx.sql.now(), principalId: principal.id, attribution: "host_observed", observation };
  validateContract("plannerProgressReceipt", receipt);
  await tx.sql.run("INSERT INTO eb_planner_progress(engagement_id,job_id,progress_id,observed_at,receipt_body) VALUES(?,?,?,?,?)", principal.engagementId, job.job_id, receipt.progressId, receipt.observedAt, JSON.stringify(receipt));
  return rememberRequest(tx, principal, "eb.planner.progress", json(request) as JsonObject, json(receipt) as JsonObject);
}

export type PerAssignmentSoftCapPolicy = PerAssignmentSoftCap;
export type CommitPlannerDecisionOptions = { perAssignmentSoftCap?: PerAssignmentSoftCapPolicy };

/** 按可选单次分派预算软上限约束预算（默认 clamp 收敛；显式 mode="reject" 时越界拒绝）。 */
export function applyPerAssignmentSoftCap<T extends { tokens: number; bytes: number; costMicros: number }>(
  budget: T,
  softCap?: PerAssignmentSoftCapPolicy,
): T {
  if (!softCap) return budget;
  const next = { ...budget };
  for (const key of ["tokens", "bytes", "costMicros"] as const) {
    const cap = softCap[key];
    if (cap === undefined) continue;
    if (!Number.isSafeInteger(cap) || cap <= 0) {
      reject(`单次分派预算软上限必须为正安全整数（${key}）`);
    }
    if (next[key] > cap) {
      if (softCap.mode === "reject") {
        reject(`规划派发预算超出单作业软上限（${key}：请求=${next[key]}，软上限=${cap}）`);
      }
      next[key] = cap;
    }
  }
  return next;
}

export async function commitPlannerDecision(
  tx: EbTransaction,
  principal: EbPrincipal,
  request: PlannerCommitRequest,
  options?: CommitPlannerDecisionOptions,
): Promise<JsonObject> {
  validateContract("plannerCommitRequest", request);
  const { job, input, control } = await plannerBasicAccess(tx, principal, request.engagementId, request.execution.jobId);
  if (request.requestId !== `planner:commit:${job.job_id}` || request.decision.requestId !== request.requestId) reject("规划决定请求号必须绑定原任务");
  const prior = await priorRequest(tx, principal, "eb.planner.commit", json(request) as JsonObject);
  if (prior) {
    const success = await tx.sql.get<{ request_digest: string; receipt_body: string }>("SELECT request_digest,receipt_body FROM eb_planner_decisions WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
    if (!success || success.request_digest !== digest(json(request)) || !equal(JSON.parse(success.receipt_body), prior)) reject("规划历史回执缺少匹配的唯一成功决定");
    validateContract("plannerStoredCommitResult", prior);
    tx.auditSuppressed = true;
    return prior;
  }
  if (await tx.sql.get("SELECT 1 FROM eb_planner_decisions WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id)) throw new DomainError("idempotency_conflict", "同一规划任务已经有唯一决定");
  await validateExecution(tx, principal, request.execution);
  const context = await validatePlannerJob(tx, principal, job, { allowSiblingStopping: true });
  const frozen = await frozenPlannerInput(tx, principal, input);
  const semantic = await tx.sql.get("SELECT 1 FROM eb_planner_semantics WHERE engagement_id=? AND job_id=? AND snapshot_id=? AND snapshot_digest=?", principal.engagementId, job.job_id, input.snapshotId, input.snapshotDigest);
  const content = await modelEvidence(tx, principal, job, input, request.modelEvidence, request.execution.fence);
  const expected = { version: 1, requestId: request.requestId, engagementId: principal.engagementId, expectedRevision: input.controlRevision, snapshotDigest: input.snapshotDigest, scopeRevision: input.scopeRevision, planRevision: input.planRevision, ...content, policyDigest: input.policyDigest };
  if (!equal(request.decision, expected)) reject("规划完整决定与宿主原输入及模型内容不符");
  // 域级 CAS 拆分（第一步）：先经 modelEvidence 核实决策 kind，再按决策域执行精确校验。
  // 域级 CAS 解耦口径：
  // - hold 不修改业务状态，允许非控制面并发推进；
  // - pause_project / seal_ready 属于全局生命周期状态转换，仍强制严格 control.revision CAS；
  // - dispatch* / dispose_leads / continue_assignment 改由各自域级水位/行级 CAS（含 eb_residual_watermarks 与 concurrencyLimit 准入）保护。
  if (!semantic) {
    reject("规划决定的原快照语义索引已失效（semantic_mismatch）");
  }
  if ((content.kind === "pause_project" || content.kind === "seal_ready") && control.revision !== input.controlRevision) {
    reject(`规划决定的控制面修订已过期（control_revision_conflict）：当前=${control.revision}，快照=${input.controlRevision}`);
  }
  if (context.product.revision !== input.productRevision) {
    reject(`规划决定的产品修订已过期（product_revision_conflict）：当前=${context.product.revision}，快照=${input.productRevision}`);
  }
  if (await unresolvedExecution(tx, principal.engagementId, control, await tx.sql.now(), {
    allowSiblingStopping: content.kind !== "pause_project" && content.kind !== "seal_ready",
    selfRunId: job.active_run_ref,
  })) {
    reject("规划执行存在真实未知或未收敛占用（unresolved_execution_blocking）");
  }
  const jobs = await tx.sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=?", principal.engagementId);
  const budgets = (await plannerBudgetItems(tx, principal.engagementId, context, input.processingAuthorizationRef, jobs)).filter(item => item.domain === "budget").map(item => item.value);
  const rootBudget = budgets.find(value => value.accountId === principal.engagementId);
  const plannerAuthorizationBudget = budgets.find(value => value.accountId === `authorization:${input.processingAuthorizationRef}`);
  const plannerJobBudget = budgets.find(value => value.accountId === `job:${job.job_id}`);
  const requiredBudgets = [rootBudget, plannerAuthorizationBudget, plannerJobBudget];
  if (budgets.some(value => value.overdrawn)) reject("规划提交遇到超额账户");
  if (requiredBudgets.some(value => !value)) reject("规划提交遇到缺失的当前预算账户");
  if (content.kind === "pause_project" && requiredBudgets.some(value =>
    (["tokens", "bytes", "costMicros"] as const).some(key => value!.limits[key] - value!.reserved[key] - value!.consumed[key] <= 0)
  )) reject("规划暂停遇到零余额账户");
  const effectiveSoftCap = options?.perAssignmentSoftCap ?? context.plan.budgets.perAssignmentSoftCap;
  let effect: JsonObject = { kind: "none" };
  const decisionId = uuidv7(), decisionDigest = digest(json(request.decision));
  if (content.kind === "dispatch") {
    const assets = await queryAssets(tx, principal.engagementId);
    const testItems = await queryTestItems(tx, principal.engagementId, input.planRevision);
    const coverage = await queryCoverage(tx, principal.engagementId, input.scopeRevision, input.planRevision);
    const projection = await queryScopeProjection(tx, principal.engagementId, input.scopeRevision);
    const assignments = await tx.sql.all<{ task_manifest: string; phase: string; status: string }>("SELECT a.task_manifest,a.phase,j.status FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=?", principal.engagementId);
    const selected: { asset: typeof assets[number]; testItem: typeof testItems[number]; cell: typeof coverage.bindings[number] }[] = [];
    const cellIds = new Set<string>();
    // parentLeadIds 必须绑定冻结快照中 undigested 且资产一致的线索；当前修订必须仍与冻结事实一致。
    const parentLeads = new Map<string, { assetId: string; lead: FrozenLeadItem["value"] }>();
    for (const target of content.targets) for (const leadId of target.parentLeadIds ?? []) {
      const frozenLead = frozenLeadItem(frozen.items, leadId);
      if (frozenLead.value.status !== "undigested") reject("Planner 只能对 undigested 线索自动派生");
      if (frozenLead.value.assetId !== target.assetId) reject("线索资产与派发目标资产不一致");
      if (frozenLead.value.derivationAttempts >= MAX_LEAD_ATTEMPTS) reject(`线索已达 maxLeadAttempts=${MAX_LEAD_ATTEMPTS} 派生上限，禁止再次自动派生`);
      const current = await tx.sql.get<{ revision: number; status: string }>("SELECT revision,status FROM eb_leads WHERE engagement_id=? AND lead_id=?", principal.engagementId, leadId);
      if (!current || current.revision !== frozenLead.value.revision || current.status !== "undigested") reject("线索修订已变化，必须基于新快照重新规划");
      parentLeads.set(leadId, { assetId: target.assetId, lead: frozenLead.value });
    }
    for (const target of content.targets) for (const testItemId of target.testItemIds) {
      const asset = assets.find(a => a.assetId === target.assetId);
      const testItem = testItems.find(item => item.testItemId === testItemId);
      const matches = coverage.bindings.filter(c => c.assetId === target.assetId && c.testItemId === testItemId);
      if (matches.length !== 1) reject("规划目标必须精确对应唯一真实覆盖单元");
      const cell = matches[0]!;
      if (cellIds.has(cell.cellId)) reject("规划批次不能重复解析同一覆盖单元");
      cellIds.add(cell.cellId);
      const oldAsset = frozen.items.find(item => item.domain === "asset" && item.id === target.assetId);
      const oldItem = frozen.items.find(item => item.domain === "test_item" && item.id === testItemId);
      const oldCell = frozen.items.find(item => item.domain === "coverage" && item.id === cell.cellId);
      const assetRecord = asset ? await transactionStore(tx).get(asset.assetId) : undefined;
      const itemRow = await tx.sql.get<{ version: number }>("SELECT version FROM eb_test_items WHERE engagement_id=? AND test_item_id=?", principal.engagementId, testItemId);
      const native = await transactionStore(tx).get(cell.cellId);
      const leadRetestableStatuses = resolveLeadRetestableStatuses(context.plan);
      if (!asset || !testItem || oldAsset?.domain !== "asset" || oldItem?.domain !== "test_item" || oldCell?.domain !== "coverage" || oldAsset.value.version !== assetRecord?.version || oldItem.value.version !== itemRow?.version || oldCell.value.version !== native?.version || !((target.parentLeadIds?.length ?? 0) > 0 ? leadRetestableStatuses.includes(String(native?.status)) : native?.status === "not_tested") || frozen.header.coverageProof.manifestRef !== coverage.manifestRef || !context.scope.assetIds.includes(asset.assetId) || !testItem.applicableAssetIds.includes(asset.assetId) || !context.scope.allowedActionCategories.includes(testItem.actionCategory) || context.scope.forbiddenActions.includes(testItem.actionCategory)) reject("规划目标不属于当前可初次派发的单元或版本已变化");
      const url = ["url", "service"].includes(asset.kind) ? new URL(asset.canonicalTarget) : undefined;
      const host = url ? url.hostname.replace(/^\[|\]$/g, "") : asset.canonicalTarget;
      if (url && (!projection.allowedProtocols.some(p => p === url.protocol.slice(0, -1)) || !projection.allowedPorts.includes(Number(url.port || (url.protocol === "https:" ? 443 : 80)))) || !projection.allowedHosts.some(t => scopeTargetContains(t, host)) || projection.excludedTargets.some(t => scopeTargetContains(t, host))) reject("规划目标不满足当前范围目标及协议");
      if (assignments.some(a => { const refs = JSON.parse(a.task_manifest).coverageCellRefs; return Array.isArray(refs) && refs.includes(cell.cellId) && !["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"].includes(a.phase) && a.status !== "completed"; })) reject("规划单元已有未解决分派");
      if (assignments.filter(a => { const refs = JSON.parse(a.task_manifest).coverageCellRefs; return Array.isArray(refs) && refs.includes(cell.cellId) && a.phase === "cancelled"; }).length >= 2) reject("规划单元重试已达上限");
      selected.push({ asset, testItem, cell });
    }
    const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    selected.sort((a, b) => compare(a.asset.assetId, b.asset.assetId) || compare(a.testItem.testItemId, b.testItem.testItemId) || compare(a.cell.cellId, b.cell.cellId));
    const occupied = await countOccupiedSolverJobs(tx.sql, principal.engagementId, jobs);
    if (occupied + selected.length > context.plan.concurrencyLimit) reject("规划派发并发容量不足");
    if (!Number.isSafeInteger(control.revision + selected.length)) reject("规划控制修订已经超出安全整数范围");
    const root = budgets.find(b => b.accountId === principal.engagementId)!, auth = budgets.find(b => b.accountId === `authorization:${input.solverProcessingAuthorizationRef}`)!;
    const budget = applyPerAssignmentSoftCap(
      (() => {
        const raw = { tokens: 0, bytes: 0, costMicros: 0, currency: context.solver.budget.currency! };
        for (const key of ["tokens", "bytes", "costMicros"] as const) raw[key] = Math.min(Number(context.solver.budget[key]), root.limits[key] - root.reserved[key] - root.consumed[key], auth.limits[key] - auth.reserved[key] - auth.consumed[key]);
        return raw;
      })(),
      effectiveSoftCap,
    );
    if (budget.currency !== root.limits.currency || budget.currency !== auth.limits.currency || [budget.tokens, budget.bytes, budget.costMicros].some(v => !Number.isSafeInteger(v) || v <= 0)) reject("规划派发独立Solver预算不可用");
    const deadlineAt = new Date(Math.min(...[context.plan.budgets.deadlineAt, context.scope.validUntil!, context.solver.expiresAt, input.deadlineAt].map(Date.parse))).toISOString();
    let currentRevision = control.revision;
    const effects: JsonObject[] = [];
    const leadsByAsset = new Map<string, string[]>();
    for (const [leadId, parent] of parentLeads) {
      const list = leadsByAsset.get(parent.assetId) ?? [];
      list.push(leadId);
      leadsByAsset.set(parent.assetId, list);
    }
    const firstAssignmentByAsset = new Map<string, string>();
    for (const { asset, testItem, cell } of selected) {
      const credentialRefs = context.scope.credentialUseRule.mode === "named_refs_only" ? [...context.scope.credentialUseRule.allowedRefs] : [];
      const parentLeadIds = (leadsByAsset.get(asset.assetId) ?? []).sort();
      // 最小派单（白皮书第 8 节）：只注入线索简报，不复制前序会话历史；Worker 按 evidenceRefs 以 leadId 绑定按需回读原文。
      const leadBriefs = parentLeadIds.map(leadId => {
        const lead = parentLeads.get(leadId)!.lead;
        return { leadId, summary: lead.statement, limitations: [...lead.limitations], recoveryEntry: lead.recoveryEntry, evidenceRefs: lead.evidenceRefs };
      });
      const taskManifest = { title: `${parentLeadIds.length ? "线索派生验证" : "初次测试"}：${asset.assetId}／${testItem.testItemId}`, objective: (parentLeadIds.length ? "仅对以下宿主冻结事实执行一次线索派生复验。线索是 L0 待消化事实，不可当结论；不复制前序会话历史，按 leadBriefs.evidenceRefs 用 read_evidence_artifact 绑定 leadId 按需回读原文。只使用本次任务已批准的工具、范围、命名凭据和引用；不得扩展目标或读取凭据正文。若现有权限与材料不足以满足验收标准，记录真实阻断，不得猜测、绕过或宣称完成。冻结事实：" : "仅对以下宿主冻结事实执行一次初次测试。只使用本次任务已批准的工具、范围、命名凭据和引用；不得扩展目标或读取凭据正文。若现有权限与材料不足以满足验收标准，记录真实阻断，不得猜测、绕过或宣称完成。冻结事实：") + canonicalJson({ version: "eb.planner.solver-task/1", assetId: asset.assetId, canonicalTarget: asset.canonicalTarget, testItemId: testItem.testItemId, actionCategory: testItem.actionCategory, requiredEvidenceKinds: testItem.requiredEvidenceKinds }), acceptanceCriteria: [...testItem.acceptanceCriteria], coverageManifestRef: coverage.manifestRef, coverageCellRefs: [cell!.cellId], sourceRefs: [], credentialRefs, ...(parentLeadIds.length ? { parentLeadIds, leadBriefs } : {}) };
      const assignment = await createAssignment(tx, principal, { engagementId: principal.engagementId, requestId: `planner:assignment:${job.job_id}:${cell.cellId}`, expectedRevision: currentRevision, scopeRevision: input.scopeRevision, processingAuthorizationRef: input.solverProcessingAuthorizationRef, deadlineAt, budget, taskManifest });
      currentRevision = Number(assignment.revision);
      effects.push({ assetId: asset.assetId, testItemId: testItem.testItemId, cellId: cell.cellId, assignmentId: assignment.assignmentId!, jobId: assignment.jobId!, workItemId: assignment.workItemId! });
      if (!firstAssignmentByAsset.has(asset.assetId)) firstAssignmentByAsset.set(asset.assetId, String(assignment.assignmentId));
    }
    // 线索推进 assigned 与派生分派创建在同一 Authority 事务内提交；血缘写入修订审计链。
    const leadAssignments: JsonObject[] = [];
    for (const [leadId, parent] of [...parentLeads.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const assignmentId = firstAssignmentByAsset.get(parent.assetId);
      if (!assignmentId) reject("线索缺少对应资产的派生分派");
      const assigned = await plannerAssignLead(tx, principal, { leadId, expectedRevision: parent.lead.revision, assignmentId: assignmentId!, authorizationRef: input.processingAuthorizationRef });
      leadAssignments.push({ leadId, assignmentId: assignmentId!, revision: assigned.revision });
    }
    effect = { kind: "assignments", assignments: effects, ...(leadAssignments.length ? { leadAssignments } : {}) };
  } else if (content.kind === "dispatch_adaptive") {
    const assets = await queryAssets(tx, principal.engagementId);
    const coverage = await queryCoverage(tx, principal.engagementId, input.scopeRevision, input.planRevision);
    const projection = await queryScopeProjection(tx, principal.engagementId, input.scopeRevision);
    if (frozen.header.coverageProof.manifestRef !== coverage.manifestRef) {
      reject("adaptive 派发覆盖清单与冻结快照不符");
    }
    const sortedAssetScope = await validateAdaptiveShardRefs(tx, principal, frozen, context, assets, coverage, projection, content, "adaptive 派发");
    const occupied = await countOccupiedSolverJobs(tx.sql, principal.engagementId, jobs);
    if (occupied + 1 > context.plan.concurrencyLimit) reject("规划派发并发容量不足");
    if (!Number.isSafeInteger(control.revision + 1)) reject("规划控制修订已经超出安全整数范围");
    const root = budgets.find(b => b.accountId === principal.engagementId)!;
    // 声明了 modelProfileRef 的自适应分片从该档位的 Solver 授权账户扣减预算
    const solverAuthorizationRef = processingAuthorizationForProfile(input, content.modelProfileRef);
    const auth = budgets.find(b => b.accountId === `authorization:${solverAuthorizationRef}`);
    if (!auth) reject("adaptive 派发缺少 Solver 授权预算账户");
    const currency = context.solver.budget.currency!;
    if (currency !== root.limits.currency || currency !== auth.limits.currency) reject("adaptive 派发预算币种不匹配");
    for (const key of ["tokens", "bytes", "costMicros"] as const) {
      const rootRemaining = root.limits[key] - root.reserved[key] - root.consumed[key];
      const authRemaining = auth.limits[key] - auth.reserved[key] - auth.consumed[key];
      const solverCap = Number(context.solver.budget[key]);
      const requested = content.budget[key];
      if (!Number.isSafeInteger(requested) || requested <= 0 || requested > rootRemaining || requested > authRemaining || requested > solverCap) {
        reject(`adaptive 派发预算超出项目或授权剩余预算（${key}）`);
      }
    }
    const budget = applyPerAssignmentSoftCap(
      { tokens: content.budget.tokens, bytes: content.budget.bytes, costMicros: content.budget.costMicros, currency },
      effectiveSoftCap,
    );
    const deadlineAt = new Date(Math.min(...[context.plan.budgets.deadlineAt, context.scope.validUntil!, context.solver.expiresAt, input.deadlineAt].map(Date.parse))).toISOString();
    const credentialRefs = context.scope.credentialUseRule.mode === "named_refs_only" ? [...context.scope.credentialUseRule.allowedRefs] : [];
    // 假设验证在 createAssignment 之前注入清单（input_digest 一次绑定）；未知假设在派发前拒绝
    await assertKnownHypothesisNodeIds(tx.sql, principal.engagementId, content.hypothesisNodeIds ?? [], reject);
    const taskManifest = await enrichAdaptiveManifestWithHypotheses(tx.sql, principal.engagementId, buildAdaptiveTaskManifest(sortedAssetScope, content, coverage.manifestRef, credentialRefs), content.hypothesisNodeIds);
    const assignment = await createAssignment(tx, principal, {
      engagementId: principal.engagementId,
      requestId: `planner:adaptive:${job.job_id}`,
      expectedRevision: control.revision,
      scopeRevision: input.scopeRevision,
      processingAuthorizationRef: solverAuthorizationRef,
      deadlineAt,
      budget,
      taskManifest,
    });
    effect = {
      kind: "adaptive_assignment",
      assignmentId: assignment.assignmentId!,
      jobId: assignment.jobId!,
      workItemId: assignment.workItemId!,
      assetScope: sortedAssetScope,
      ...(content.rosterName !== undefined ? { rosterName: content.rosterName } : {}),
      ...(content.workGroupId !== undefined ? { workGroupId: content.workGroupId } : {}),
      ...(content.modelProfileRef !== undefined ? { modelProfileRef: content.modelProfileRef } : {}),
    };
  } else if (content.kind === "dispatch_adaptive_batch") {
    const assets = await queryAssets(tx, principal.engagementId);
    const coverage = await queryCoverage(tx, principal.engagementId, input.scopeRevision, input.planRevision);
    const projection = await queryScopeProjection(tx, principal.engagementId, input.scopeRevision);
    if (frozen.header.coverageProof.manifestRef !== coverage.manifestRef) {
      reject("adaptive 批量派发覆盖清单与冻结快照不符");
    }
    if (!Number.isSafeInteger(control.revision + content.shards.length)) reject("规划控制修订已经超出安全整数范围");
    const root = budgets.find(b => b.accountId === principal.engagementId)!;
    const auth = budgets.find(b => b.accountId === `authorization:${input.solverProcessingAuthorizationRef}`);
    if (!auth) reject("adaptive 批量派发缺少 Solver 授权预算账户");
    const currency = context.solver.budget.currency!;
    if (currency !== root.limits.currency || currency !== auth.limits.currency) reject("adaptive 批量派发预算币种不匹配");
    const validatedShards: Array<{ shard: PlannerAdaptiveBatchShard; sortedAssetScope: string[]; budget: { tokens: number; bytes: number; costMicros: number; currency: string }; processingAuthorizationRef: string }> = [];
    const totalRequested = { tokens: 0, bytes: 0, costMicros: 0 };
    for (const [idx, shard] of content.shards.entries()) {
      const sortedAssetScope = await validateAdaptiveShardRefs(tx, principal, frozen, context, assets, coverage, projection, shard, `adaptive 批量分片[${idx}]`);
      // 与 dispatch_adaptive 严格一致：先按原始请求预算核验 solverCap，再应用单作业软上限（防止 clamp 模式静默吞掉超授权预算请求）。
      for (const key of ["tokens", "bytes", "costMicros"] as const) {
        const solverCap = Number(context.solver.budget[key]);
        const requested = shard.budget[key];
        if (!Number.isSafeInteger(requested) || requested <= 0 || requested > solverCap) {
          reject(`adaptive 批量分片[${idx}]预算超出授权单作业上限（${key}）`);
        }
      }
      const shardBudget = applyPerAssignmentSoftCap(
        { tokens: shard.budget.tokens, bytes: shard.budget.bytes, costMicros: shard.budget.costMicros, currency },
        effectiveSoftCap,
      );
      // 声明了 modelProfileRef 的分片必须落在该档位 Solver 授权的剩余预算内
      const shardAuthorizationRef = processingAuthorizationForProfile(input, shard.modelProfileRef);
      const shardAuth = budgets.find(b => b.accountId === `authorization:${shardAuthorizationRef}`);
      if (!shardAuth) reject(`adaptive 批量分片[${idx}]缺少档位 Solver 授权预算账户`);
      for (const key of ["tokens", "bytes", "costMicros"] as const) {
        if (shardBudget[key] > shardAuth.limits[key] - shardAuth.reserved[key] - shardAuth.consumed[key]) reject(`adaptive 批量分片[${idx}]预算超出档位授权剩余预算（${key}）`);
        totalRequested[key] += shardBudget[key];
      }
      validatedShards.push({ shard, sortedAssetScope, budget: shardBudget, processingAuthorizationRef: shardAuthorizationRef });
    }
    // §7.15 工作组预算：分片预算之和不得超过 groupBudget
    for (const key of ["tokens", "bytes", "costMicros"] as const) {
      const groupLimit = Number(content.groupBudget[key]);
      if (!Number.isSafeInteger(groupLimit) || groupLimit <= 0) reject(`adaptive 批量派发 groupBudget 无效（${key}）`);
      if (totalRequested[key] > groupLimit) reject(`adaptive 批量派发分片预算之和超过 groupBudget（${key}）`);
    }
    for (const key of ["tokens", "bytes", "costMicros"] as const) {
      const rootRemaining = root.limits[key] - root.reserved[key] - root.consumed[key];
      const authRemaining = auth.limits[key] - auth.reserved[key] - auth.consumed[key];
      if (!Number.isSafeInteger(totalRequested[key]) || totalRequested[key] > rootRemaining || totalRequested[key] > authRemaining) {
        reject(`adaptive 批量派发总预算超出项目或授权剩余预算（${key}）`);
      }
    }
    // 逐片原子槽位预留：槽位内直接入可执行队列（queued_ready），超出槽位保持 queued 并以 hold_reason='capacity_deferred' 推迟（绝不整批拒绝、绝不超卖）。
    const occupied = await countOccupiedSolverJobs(tx.sql, principal.engagementId, jobs);
    const availableSlots = Math.max(0, context.plan.concurrencyLimit - occupied);
    const deadlineAt = new Date(Math.min(...[context.plan.budgets.deadlineAt, context.scope.validUntil!, context.solver.expiresAt, input.deadlineAt].map(Date.parse))).toISOString();
    const credentialRefs = context.scope.credentialUseRule.mode === "named_refs_only" ? [...context.scope.credentialUseRule.allowedRefs] : [];
    let currentRevision = control.revision;
    let readyCount = 0;
    let deferredCount = 0;
    const shardEffects: JsonObject[] = [];
    for (const [idx, entry] of validatedShards.entries()) {
      const effectiveWorkGroupId = entry.shard.workGroupId ?? content.workGroupId;
      // 未指定 rosterName 的分片按 groupSlug 顺序命名；sliceBrief 可覆盖工作组 directiveBrief
      const rosterName = entry.shard.rosterName ?? `${content.groupSlug}-${idx + 1}`;
      const shardWithIdentity = { ...entry.shard, rosterName, ...(entry.shard.sliceBrief !== undefined ? { directiveBrief: entry.shard.sliceBrief } : {}) };
      const taskManifest = await enrichAdaptiveManifestWithHypotheses(tx.sql, principal.engagementId, buildAdaptiveTaskManifest(entry.sortedAssetScope, shardWithIdentity, coverage.manifestRef, credentialRefs, content.workGroupId, { groupSlug: content.groupSlug, completionMode: content.completionMode }), entry.shard.hypothesisNodeIds);
      const dispatchState: "queued_ready" | "capacity_deferred" = idx < availableSlots ? "queued_ready" : "capacity_deferred";
      const assignment = await createAssignment(tx, principal, {
        engagementId: principal.engagementId,
        requestId: `planner:adaptive-batch:${job.job_id}:${idx}`,
        expectedRevision: currentRevision,
        scopeRevision: input.scopeRevision,
        processingAuthorizationRef: entry.processingAuthorizationRef,
        deadlineAt,
        budget: entry.budget,
        taskManifest,
      }, { skipConcurrencyCheck: dispatchState === "capacity_deferred" });
      currentRevision = Number(assignment.revision);
      if (dispatchState === "queued_ready") {
        readyCount += 1;
      } else {
        deferredCount += 1;
        // 统一 queued + hold_reason：宿主启动队列按 hold_reason 跳过，槽位释放后由 promoteDeferredSolverJobs 清空 hold_reason
        const deferredJob = await tx.sql.run("UPDATE eb_jobs SET hold_reason='capacity_deferred' WHERE job_id=? AND engagement_id=? AND status='queued' AND active_run_ref IS NULL AND hold_reason IS NULL", assignment.jobId!, principal.engagementId);
        if (deferredJob.changes !== 1) reject(`adaptive 批量分片[${idx}]排队状态 CAS 失败`);
        const queuedAssignment = await tx.sql.run("UPDATE eb_assignments SET phase='queued' WHERE assignment_id=? AND engagement_id=?", assignment.assignmentId!, principal.engagementId);
        if (queuedAssignment.changes !== 1) reject(`adaptive 批量分片[${idx}]分派排队状态 CAS 失败`);
      }
      shardEffects.push({
        shardIndex: idx,
        assignmentId: assignment.assignmentId!,
        jobId: assignment.jobId!,
        workItemId: assignment.workItemId!,
        assetScope: entry.sortedAssetScope,
        dispatchState,
        rosterName,
        ...(effectiveWorkGroupId !== undefined ? { workGroupId: effectiveWorkGroupId } : {}),
        ...(entry.shard.modelProfileRef !== undefined ? { modelProfileRef: entry.shard.modelProfileRef } : {}),
      });
    }
    effect = {
      kind: "adaptive_batch_assignments",
      shards: shardEffects,
      readyCount,
      deferredCount,
      ...(content.workGroupId !== undefined ? { workGroupId: content.workGroupId } : {}),
    };
  } else if (content.kind === "stop_assignment") {
    const target = await tx.sql.get<{ assignment_id: string; job_id: string; phase: string; revision: number }>(
      "SELECT assignment_id,job_id,phase,revision FROM eb_assignments WHERE assignment_id=? AND engagement_id=?",
      content.assignmentId,
      principal.engagementId,
    );
    if (!target) {
      throw new DomainError("authorization_error", `stop_assignment 分派不存在或不属于当前项目：${content.assignmentId}`);
    }
    if (TERMINAL_ASSIGNMENT_PHASES.includes(target.phase)) {
      reject(`stop_assignment 目标分派已处于终态：${target.phase}`);
    }
    if (!Number.isSafeInteger(control.revision + 1)) reject("规划控制修订已经超出安全整数范围");
    const targetJob = await tx.sql.get<{ status: string; active_run_ref: string | null }>(
      "SELECT status,active_run_ref FROM eb_jobs WHERE job_id=? AND engagement_id=?",
      target.job_id,
      principal.engagementId,
    );
    if (!targetJob) reject("stop_assignment 目标作业不存在");
    const settlementRounds = content.settlementRounds ?? 3;
    const cancelImmediately = (targetJob.status === "queued" || targetJob.status === "deferred_queued") && targetJob.active_run_ref === null;
    const nextPhase = cancelImmediately ? "cancelled" : "settling";
    if (cancelImmediately) {
      const cancelledJob = await tx.sql.run(
        "UPDATE eb_jobs SET status='cancelled',hold_reason=NULL WHERE job_id=? AND engagement_id=? AND status IN ('queued','deferred_queued') AND active_run_ref IS NULL",
        target.job_id,
        principal.engagementId,
      );
      if (cancelledJob.changes !== 1) reject("stop_assignment 目标作业取消 CAS 失败");
      await retireCancelledAssignment(tx, principal.engagementId, target.assignment_id, `planner_stop_assignment:${request.requestId}`);
      await releaseHypothesisActiveAssignment(tx.sql, principal.engagementId, target.assignment_id);
    }
    const updated = await tx.sql.run(
      "UPDATE eb_assignments SET phase=?,revision=revision+1 WHERE assignment_id=? AND engagement_id=? AND revision=?",
      nextPhase,
      target.assignment_id,
      principal.engagementId,
      target.revision,
    );
    if (updated.changes !== 1) reject("stop_assignment 分派修订 CAS 失败");
    effect = {
      kind: "assignment_stop_requested",
      assignmentId: target.assignment_id,
      jobId: target.job_id,
      settlementRounds,
      previousPhase: target.phase,
      nextPhase,
      revision: target.revision + 1,
    };
  } else if (content.kind === "stop_work_group") {
    if (!Number.isSafeInteger(control.revision + 1)) reject("规划控制修订已经超出安全整数范围");
    const rows = await tx.sql.all<{ assignment_id: string; job_id: string; phase: string; revision: number; task_manifest: string; job_status: string; active_run_ref: string | null }>(
      "SELECT a.assignment_id,a.job_id,a.phase,a.revision,a.task_manifest,j.status AS job_status,j.active_run_ref FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=?",
      principal.engagementId,
    );
    const groupRows = rows.filter(row => {
      if (TERMINAL_ASSIGNMENT_PHASES.includes(row.phase)) return false;
      try {
        return (JSON.parse(row.task_manifest) as { workGroupId?: string }).workGroupId === content.workGroupId;
      } catch {
        return false;
      }
    });
    if (groupRows.length === 0) {
      const rosterMatch = await tx.sql.get<{ name: string }>(
        "SELECT name FROM eb_roster_members WHERE engagement_id=? AND work_group_id=? LIMIT 1",
        principal.engagementId,
        content.workGroupId,
      );
      if (!rosterMatch) reject(`stop_work_group 工作组不存在或无可停止分派：${content.workGroupId}`);
    }
    const settlementRounds = content.settlementRounds ?? 3;
    const cancelledAssignmentIds: string[] = [];
    const settlingAssignmentIds: string[] = [];
    for (const row of groupRows) {
      const cancelImmediately = (row.job_status === "queued" || row.job_status === "deferred_queued") && row.active_run_ref === null;
      const nextPhase = cancelImmediately ? "cancelled" : "settling";
      if (cancelImmediately) {
        const cancelledJob = await tx.sql.run(
          "UPDATE eb_jobs SET status='cancelled',hold_reason=NULL WHERE job_id=? AND engagement_id=? AND status IN ('queued','deferred_queued') AND active_run_ref IS NULL",
          row.job_id,
          principal.engagementId,
        );
        if (cancelledJob.changes !== 1) reject(`stop_work_group 目标作业取消 CAS 失败：${row.job_id}`);
        cancelledAssignmentIds.push(row.assignment_id);
        await retireCancelledAssignment(tx, principal.engagementId, row.assignment_id, `planner_stop_work_group:${request.requestId}`);
        await releaseHypothesisActiveAssignment(tx.sql, principal.engagementId, row.assignment_id);
      } else {
        settlingAssignmentIds.push(row.assignment_id);
      }
      const updated = await tx.sql.run(
        "UPDATE eb_assignments SET phase=?,revision=revision+1 WHERE assignment_id=? AND engagement_id=? AND revision=?",
        nextPhase,
        row.assignment_id,
        principal.engagementId,
        row.revision,
      );
      if (updated.changes !== 1) reject(`stop_work_group 分派修订 CAS 失败：${row.assignment_id}`);
    }
    cancelledAssignmentIds.sort();
    settlingAssignmentIds.sort();
    effect = {
      kind: "work_group_stop_requested",
      workGroupId: content.workGroupId,
      settlementRounds,
      cancelledAssignmentIds,
      settlingAssignmentIds,
      revision: control.revision,
    };
  } else if (content.kind === "dispose_leads") {
    const dispositions: JsonObject[] = [];
    for (const disposition of content.dispositions) {
      const frozenLead = frozenLeadItem(frozen.items, disposition.leadId);
      const disposed = await plannerDisposeLead(tx, principal, { leadId: disposition.leadId, expectedRevision: frozenLead.value.revision, action: disposition.action, reason: disposition.reason, authorizationRef: input.processingAuthorizationRef });
      dispositions.push({ leadId: disposed.leadId, status: disposed.status, revision: disposed.revision });
    }
    effect = { kind: "lead_dispositions", dispositions };
  } else if (content.kind === "continue_assignment") {
    const review = await tx.sql.get<{ assignment_id: string; snapshot_hash: string | null; snapshot_body: string | null; phase: string }>("SELECT assignment_id,snapshot_hash,snapshot_body,phase FROM eb_review_cases WHERE engagement_id=? AND review_case_id=?", principal.engagementId, content.reviewCaseId);
    if (!review?.snapshot_body || !review.snapshot_hash || review.phase !== "awaiting_planner") reject("continuation缺少完整待规划审核快照");
    const snapshot = JSON.parse(review.snapshot_body) as { assignmentId?: string; solverFence?: JsonObject; missingChecklistItems?: string[]; reviewItems?: Array<{ itemId?: string }> };
    if (snapshot.assignmentId !== review.assignment_id || !snapshot.solverFence) reject("continuation审核快照缺少原执行绑定");
    const predecessor = await tx.sql.get<{ assignment_id: string; job_id: string; phase: string; revision: number; task_manifest: string; scope_revision: string }>("SELECT a.assignment_id,a.job_id,a.phase,a.revision,a.task_manifest,a.scope_revision FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE a.engagement_id=? AND a.assignment_id=?", principal.engagementId, review.assignment_id);
    const predecessorJob = predecessor ? await tx.sql.get<{ status: string; active_run_ref: string | null }>("SELECT status,active_run_ref FROM eb_jobs WHERE engagement_id=? AND job_id=?", principal.engagementId, predecessor.job_id) : undefined;
    if (!predecessor || !predecessorJob || predecessor.phase !== "awaiting_planner" || predecessorJob.status !== "completed" || predecessorJob.active_run_ref !== null) reject("continuation前身分派未完整停止");
    if (await tx.sql.get("SELECT 1 FROM eb_assignment_continuations WHERE engagement_id=? AND predecessor_assignment_id=?", principal.engagementId, predecessor.assignment_id)) reject("分派已有唯一后继continuation");
    const reviewers = await tx.sql.all<{ status: string; result_body: string | null; item_ids: string }>("SELECT status,result_body,item_ids FROM eb_reviewer_executions WHERE engagement_id=? AND review_case_id=?", principal.engagementId, content.reviewCaseId);
    if (!reviewers.length || reviewers.some(row => row.status !== "completed" || !row.result_body)) reject("continuation缺少完整独立审核结果");
    const nonVerified = new Set<string>(), covered = new Set<string>();
    for (const row of reviewers) {
      const result = JSON.parse(row.result_body!) as { items?: Array<{ itemId?: string; verdict?: string }> };
      for (const item of result.items ?? []) {
        if (typeof item.itemId !== "string") continue;
        covered.add(item.itemId);
        if (item.verdict !== "verified") nonVerified.add(item.itemId);
      }
    }
    for (const itemId of snapshot.missingChecklistItems ?? []) nonVerified.add(itemId);
    const expectedItems = (snapshot.reviewItems ?? []).map(item => item.itemId).filter((itemId): itemId is string => typeof itemId === "string").sort();
    if (JSON.stringify([...covered].sort()) !== JSON.stringify(expectedItems)) reject("continuation审核分片未完整覆盖快照");
    const expectedMissing = [...nonVerified].sort();
    if (expectedMissing.length === 0) reject("全部verified的报告不得绕过原继续门");
    if (JSON.stringify([...content.missingItemIds].sort()) !== JSON.stringify(expectedMissing)) reject("continuation_missing清单与权威审核事实不符");
    const fence = snapshot.solverFence as { runId?: string; attemptId?: string };
    if (typeof fence.runId !== "string" || typeof fence.attemptId !== "string") reject("审核快照缺少旧Run栅栏");
    const stop = await tx.sql.get<{ status: string; receipt_ref: string | null }>("SELECT status,receipt_ref FROM eb_runtime_effects WHERE engagement_id=? AND assignment_id=? AND run_id=? AND attempt_id=? AND kind='stop'", principal.engagementId, predecessor.assignment_id, fence.runId, fence.attemptId);
    if (!stop || stop.status !== "applied" || !stop.receipt_ref) reject("continuation旧Run缺少已确认物理停止");
    const run = await tx.sql.get<{ status: string }>("SELECT status FROM work_runs WHERE engagement_id=? AND run_id=?", principal.engagementId, fence.runId);
    if (!run || !["completed", "failed", "cancelled", "lost"].includes(run.status)) reject("continuation旧Run仍未终结");
    // §7.2 检查点边界：前身花名册成员必须处于 waiting / waiting_continuation（working、retired 等一律拒绝）
    const offBoundary = (await tx.sql.all<{ name: string; state: string }>("SELECT name,state FROM eb_roster_members WHERE engagement_id=? AND assignment_id=?", principal.engagementId, predecessor.assignment_id)).filter(member => !CONTINUATION_CHECKPOINT_STATES.has(member.state));
    if (offBoundary.length) reject(`continuation 前身花名册成员不在检查点边界：${offBoundary.map(member => `${member.name}=${member.state}`).join("、")}`);
    const predecessorRun = await tx.sql.get<{ generation: number; body: string; checkpoint_id: string | null }>("SELECT generation,body,checkpoint_id FROM work_runs WHERE run_id=?", fence.runId);
    if (!predecessorRun) reject("continuation 前身 Run 不存在");
    // checkpointRef 必须是前身 Run 已提交的真实检查点；缺省沿用前身 Run 最新检查点（无检查点则不带 resume 续跑）
    let checkpointRef: string | null;
    if (content.checkpointRef !== undefined) {
      const owned = await tx.sql.get<{ run_id: string }>("SELECT run_id FROM checkpoints WHERE checkpoint_id=?", content.checkpointRef);
      if (!owned || owned.run_id !== fence.runId) reject("continuation checkpointRef 不存在或不属于前身 Run");
      checkpointRef = content.checkpointRef;
    } else checkpointRef = predecessorRun.checkpoint_id;
    let completedSteps: string[] = [];
    if (checkpointRef) {
      const saved = await tx.sql.get<{ body: string }>("SELECT body FROM checkpoints WHERE checkpoint_id=?", checkpointRef);
      const parsed = saved ? JSON.parse(saved.body) as JsonObject : {};
      completedSteps = Array.isArray(parsed.completed_steps) ? parsed.completed_steps.filter((step): step is string => typeof step === "string") : [];
    }
    // 目标档位：显式 modelProfileRef（切档）或沿用前身 taskManifest.modelProfileRef；二者都从该档位的 Solver 授权扣减，避免 approvalRef 错配
    const oldManifest = JSON.parse(predecessor.task_manifest) as EbTaskManifest;
    const predecessorProfile = typeof oldManifest.modelProfileRef === "string" && oldManifest.modelProfileRef ? oldManifest.modelProfileRef : null;
    // 显式切档只能指向计划声明的档位；前身沿用的档位标签若未在计划中声明，则只是标签，按默认批准处理
    if (content.modelProfileRef !== undefined && !declaredModelProfile(context.plan, content.modelProfileRef)) reject(`continuation 目标模型档位未在当前计划声明：${content.modelProfileRef}`);
    const inheritedProfile = declaredModelProfile(context.plan, predecessorProfile) ? predecessorProfile : undefined;
    const targetProfile = content.modelProfileRef ?? inheritedProfile;
    const switched = targetProfile !== undefined && targetProfile !== inheritedProfile;
    const solverAuthorizationRef = processingAuthorizationForProfile(input, targetProfile);
    const root = budgets.find(b => b.accountId === principal.engagementId)!, auth = budgets.find(b => b.accountId === `authorization:${solverAuthorizationRef}`)!;
    const budget = applyPerAssignmentSoftCap(
      (() => {
        const raw = { tokens: 0, bytes: 0, costMicros: 0, currency: context.solver.budget.currency! };
        for (const key of ["tokens", "bytes", "costMicros"] as const) raw[key] = Math.min(Number(context.solver.budget[key]), root.limits[key] - root.reserved[key] - root.consumed[key], auth.limits[key] - auth.reserved[key] - auth.consumed[key]);
        return raw;
      })(),
      effectiveSoftCap,
    );
    if (budget.currency !== root.limits.currency || budget.currency !== auth.limits.currency || [budget.tokens, budget.bytes, budget.costMicros].some(value => !Number.isSafeInteger(value) || value <= 0)) reject("continuation独立Solver预算不可用");
    // 按目标档位费率收敛 tokens：授权剩余成本 ÷ 输出费率，且不低于 MIN_SUCCESSOR_TOKENS
    const outputMicrosPerMillion = planRatesFor(context.plan, "solver", targetProfile).outputMicrosPerMillion;
    if (outputMicrosPerMillion > 0) {
      const remainingCostMicros = auth.limits.costMicros - auth.reserved.costMicros - auth.consumed.costMicros;
      budget.tokens = Math.min(budget.tokens, Number((BigInt(remainingCostMicros) * 1_000_000n) / BigInt(outputMicrosPerMillion)));
    }
    if (budget.tokens < MIN_SUCCESSOR_TOKENS) reject("continuation 目标档位剩余成本预算不足以按新费率启动后继 Run");
    const deadlineAt = new Date(Math.min(...[context.plan.budgets.deadlineAt, context.scope.validUntil!, context.solver.expiresAt, input.deadlineAt].map(Date.parse))).toISOString();
    // 前身花名册成员随移交置 retired（终态），后继不得复用其名称：普通分片由宿主在启动时分配新成员，retester 分派按合同重新命名
    const { rosterName: _previousRosterName, ...manifestFields } = oldManifest;
    const taskManifest = {
      ...manifestFields,
      ...(oldManifest.species === "retester" ? { rosterName: retesterRosterName(uuidv7()) } : {}),
      ...(targetProfile ? { modelProfileRef: targetProfile } : {}),
      title: `continuation：${predecessor.assignment_id}`,
      objective: `${String(oldManifest.objective ?? "")}；本任务是权威审核确认missing后的新执行，前身为${predecessor.assignment_id}/${predecessor.job_id}/${fence.runId}。`,
    } as EbTaskManifest;
    const successor = await createAssignment(tx, principal, { engagementId: principal.engagementId, requestId: `planner:continuation:${job.job_id}:${predecessor.assignment_id}`, expectedRevision: control.revision, scopeRevision: input.scopeRevision, processingAuthorizationRef: solverAuthorizationRef, deadlineAt, budget, taskManifest }, { inheritHypotheses: true });
    const handedOff = await tx.sql.run("UPDATE eb_assignments SET phase='handed_off',revision=revision+1 WHERE engagement_id=? AND assignment_id=? AND revision=? AND phase='awaiting_planner'", principal.engagementId, predecessor.assignment_id, predecessor.revision);
    if (handedOff.changes !== 1) reject("continuation前身分派移交CAS失败");
    await retireCancelledAssignment(tx, principal.engagementId, predecessor.assignment_id, `continuation_handed_off:${successor.assignmentId}`);
    // 无条件继承：前身当前绑定的 verifying 假设（无论清单是否声明）全部转到后继分派，再把前身移出活动分派；后续 sync 自愈不会误判为终态
    const inheritedHypothesisNodeIds = [...new Set([...(oldManifest.hypothesisNodeIds ?? []), ...(await activeHypothesisNodeIdsForAssignment(tx.sql, principal.engagementId, predecessor.assignment_id))])].sort();
    await activateHypothesesForMaterializedAssignment(tx.sql, principal.engagementId, String(successor.assignmentId), inheritedHypothesisNodeIds, { inherit: true });
    await releaseHypothesisActiveAssignment(tx.sql, principal.engagementId, predecessor.assignment_id);
    await autoDeferExhaustedLeads(tx, principal, predecessor.assignment_id);
    await tx.sql.run("INSERT INTO eb_assignment_continuations(engagement_id,predecessor_assignment_id,predecessor_job_id,predecessor_run_id,successor_assignment_id,successor_job_id,review_case_id,snapshot_hash,decision_id,missing_item_ids,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", principal.engagementId, predecessor.assignment_id, predecessor.job_id, fence.runId, successor.assignmentId, successor.jobId, content.reviewCaseId, review.snapshot_hash, decisionId, canonicalJson(json(content.missingItemIds)), await tx.sql.now());
    // 带检查点的续跑同时登记为接力（全部 20 列）：宿主按 successorJobId 回读 resume 绑定并经 eb.checkpoint.get 读取该检查点的历史上下文
    const relayReclaimId = `continuation:${decisionId}`;
    if (checkpointRef) {
      if (await tx.sql.get("SELECT 1 FROM eb_run_relays WHERE engagement_id=? AND predecessor_run_id=?", principal.engagementId, fence.runId)) reject("continuation 前身 Run 已有接力登记，不能重复续跑");
      const runBody = JSON.parse(predecessorRun.body) as JsonObject;
      const manager = await tx.sql.get<{ manager_epoch: number; recovery_incarnation: string }>("SELECT manager_epoch,recovery_incarnation FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
      await tx.sql.run(
        "INSERT INTO eb_run_relays(engagement_id,reclaim_id,predecessor_run_id,predecessor_attempt_id,predecessor_generation,generation,checkpoint_id,resume_delta,decision,reason,successor_assignment_id,successor_job_id,successor_work_item_id,manager_epoch,recovery_incarnation,created_at,decided_at,session_id,processing_authorization_ref,completed_steps) VALUES(?,?,?,?,?,?,?,?, 'relay',?,?,?,?,?,?,?,?,?,?,?)",
        principal.engagementId, relayReclaimId, fence.runId, fence.attemptId, predecessorRun.generation, predecessorRun.generation + 1, checkpointRef, "{}", `continue_assignment:${content.reason}`,
        String(successor.assignmentId), String(successor.jobId), String(successor.workItemId), manager!.manager_epoch, manager!.recovery_incarnation, await tx.sql.now(), await tx.sql.now(),
        typeof runBody.task_session_ref === "string" ? runBody.task_session_ref : null, solverAuthorizationRef, JSON.stringify(completedSteps),
      );
    }
    if (switched) {
      const now = await tx.sql.now();
      const payload = { predecessorRunId: fence.runId, successorJobId: successor.jobId, checkpointRef, previousModelProfileRef: inheritedProfile ?? null, targetModelProfileRef: targetProfile };
      await appendCollabBoardMessage(tx, principal, {
        engagementId: principal.engagementId, requestId: `model-switch:${decisionId}`, messageId: uuidv7(), kind: "model_switched", authorMember: "planner", mentions: [],
        workGroupId: typeof oldManifest.workGroupId === "string" ? oldManifest.workGroupId : null, assignmentId: String(successor.assignmentId),
        sourceRefs: [digest(payload)], trustTier: "authority_system", confidence: "system",
        summary: `检查点续跑 ${predecessor.assignment_id} → ${String(successor.assignmentId)} 将模型档位由 ${inheritedProfile ?? "default"} 切换至 ${targetProfile}（检查点 ${checkpointRef ?? "无"}）`,
        correlationId: `model-switch:${decisionId}`, hopCount: 0, payloadDigest: digest(payload), createdAt: now,
      } satisfies EbCollabBoardAppendRequest);
    }
    effect = { kind: "assignment_continuation", predecessorAssignmentId: predecessor.assignment_id, successorAssignmentId: successor.assignmentId!, jobId: successor.jobId!, workItemId: successor.workItemId!, reviewCaseId: content.reviewCaseId, missingItemIds: [...content.missingItemIds].sort(), modelProfileRef: targetProfile ?? null, checkpointRef, relayReclaimId: checkpointRef ? relayReclaimId : "" };
  } else if (content.kind === "pause_project") {
    if (!Number.isSafeInteger(context.product.revision + 1) || !Number.isSafeInteger(control.revision + 1)) reject("规划暂停修订已经超出安全整数范围");
    effect = { kind: "project_paused", revision: context.product.revision + 1, controlRevision: control.revision + 1 };
  } else if (content.kind === "seal_ready") effect = { kind: "seal_intent" };

  // 便签更新与决定同事务：域级 CAS 冲突（scratchpad_revision_conflict）回滚整个决定，交由宿主基于新快照重规划。
  if (content.scratchpadUpdate !== undefined) await applyPlannerScratchpadUpdate(tx, principal.engagementId, content.scratchpadUpdate);

  const result = await commitJobResult(tx, principal, request.execution, { decisionId, decisionDigest, kind: content.kind, effect });
  if (content.kind === "pause_project") {
    const state = await changeEngagementState(tx, principal, { expectedRevision: context.product.revision, expectedControlRevision: control.revision, ownerHost: control.owner_host, managerEpoch: control.manager_epoch, recoveryIncarnation: control.recovery_incarnation }, "paused", "eb.planner.commit");
    if (!equal(effect, { kind: "project_paused", ...state })) reject("规划暂停实际修订与结果效果不符");
  }
  const actualControl = await requireControl(tx.sql, principal.engagementId, principal.id);
  const expectedRevision = control.revision + Number(effect.kind === "project_paused");
  if (actualControl.revision !== expectedRevision) reject("规划批次实际控制修订与效果不符");
  const receipt = { version: "eb.planner.commit/1", engagementId: principal.engagementId, jobId: job.job_id, decisionId, decisionDigest, kind: content.kind, resultRef: result.resultRef!, resultDigest: result.resultDigest!, currentControlRevision: actualControl.revision, effect };
  validateContract("plannerCommitResult", receipt);
  tx.auditMetadata = { decision_id: decisionId, decision_digest: decisionDigest, job_id: job.job_id, model_evidence: json(request.modelEvidence) };
  await tx.sql.run("INSERT INTO eb_planner_decisions(engagement_id,job_id,decision_id,request_id,request_digest,decision_body,receipt_body) VALUES(?,?,?,?,?,?,?)", principal.engagementId, job.job_id, decisionId, request.requestId, digest(json(request)), canonicalJson(json(request.decision)), canonicalJson(receipt));
  await tx.sql.run("UPDATE eb_planner_schedule SET pending_job_id=NULL,revision=revision+1 WHERE engagement_id=? AND pending_job_id=?", principal.engagementId, job.job_id);
  return rememberRequest(tx, principal, "eb.planner.commit", json(request) as JsonObject, receipt);
}
