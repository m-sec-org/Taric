import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { isTargetAssignmentJobKind } from "./job-kinds.js";
import type { EbPrincipal, EbFence, EbCurrentManager, EbRuntimeIdentity, EbPhysicalProof, EbPhysicalObservation, EbEffectTarget, EbEffectRequest, EbEffectClaimRequest, EbEffectAckRequest, EbExecutionReconcileRequest, JsonObject } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import type { EbTransaction } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import { transactionStore } from "./transaction.js";
import { requireNewExecution, requireControl, priorRequest, rememberRequest, validateJobProcessingBinding } from "./processing-authorization.js";
import { autoDeferExhaustedLeads } from "./leads.js";
import { retireCancelledAssignment } from "./finding-candidates.js";
import { releaseHypothesisActiveAssignment } from "./hypotheses.js";
import { canonicalJson, digest } from "./digest.js";
import { ContractValidationError as DomainError } from "../validation.js";

export type EffectRow = { effect_id: string; engagement_id: string; assignment_id: string | null; run_id: string; attempt_id: string; fence_body: string; kind: string; status: string; manager_epoch: number; request_revision: number; identity_body: string; identity_hash: string; claim_ref: string | null; claim_epoch: number | null; claim_recovery_incarnation: string | null; claim_host: string | null; claim_expires_at: string | null; receipt_ref: string | null };
type ExecutionRow = { run_id: string; work_item_id: string; engagement_id: string; generation: number; owner_host: string; status: string; lease_expires_at: string; body: string };
export async function currentManager(tx: EbTransaction, principal: EbPrincipal, request: EbCurrentManager): Promise<EbControlRow> {
  const control = await requireControl(tx.sql, principal.engagementId, principal.id);
  if (request.engagementId !== principal.engagementId || request.managerEpoch !== control.manager_epoch || request.recoveryIncarnation !== control.recovery_incarnation) throw new DomainError("stale_version", "当前控制器 epoch 或恢复 incarnation 已过期");
  return control;
}
export async function historicalExecution(sql: AuthoritySqlDriver, engagementId: string, fence: EbFence): Promise<{ run: ExecutionRow; attempt: ExecutionRow; runBody: JsonObject; attemptBody: JsonObject }> {
  const run = await sql.get<ExecutionRow>("SELECT * FROM work_runs WHERE run_id=? AND engagement_id=?", fence.runId, engagementId);
  const attempt = await sql.get<ExecutionRow>("SELECT * FROM attempts WHERE attempt_id=? AND engagement_id=?", fence.attemptId, engagementId);
  const attemptBody = attempt ? JSON.parse(attempt.body) as JsonObject : undefined;
  const runBody = run ? JSON.parse(run.body) as JsonObject : undefined;
  if (!run || !attempt || attempt.run_id !== fence.runId || attempt.work_item_id !== fence.workItemId || run.work_item_id !== fence.workItemId || attempt.generation !== fence.generation || attempt.owner_host !== fence.owner || attemptBody?.eb_manager_epoch !== fence.managerEpoch || typeof attemptBody.eb_recovery_incarnation !== "string") throw new DomainError("stale_version", "历史完整执行栅栏与持久 Attempt 不符");
  return { run, attempt, runBody: runBody!, attemptBody };
}
export async function insertEffect(sql: AuthoritySqlDriver, input: { effectId: string; engagementId: string; assignmentId: string | null; fence: EbFence; kind: "launch" | "stop"; revision: number; identity: EbRuntimeIdentity; idempotencyKey: string }): Promise<void> {
  await sql.run("INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key) VALUES(?,?,?,?,?,?,?,'requested',?,?,?,?,?)", input.effectId, input.engagementId, input.assignmentId, input.fence.runId, input.fence.attemptId, JSON.stringify(input.fence), input.kind, input.fence.managerEpoch, input.revision, JSON.stringify(input.identity), digest(input.identity), input.idempotencyKey);
}
function effectResult(row: EffectRow): JsonObject { return { effectId: row.effect_id, status: row.status, physicalIdentity: JSON.parse(row.identity_body), receiptRef: row.receipt_ref }; }
async function readEffect(tx: EbTransaction, principal: EbPrincipal, target: EbEffectTarget): Promise<EffectRow> {
  const row = await tx.sql.get<EffectRow>("SELECT * FROM eb_runtime_effects WHERE effect_id=? AND engagement_id=?", target.effectId, principal.engagementId);
  if (!row || row.run_id !== target.runId || row.kind !== target.kind || row.attempt_id !== target.fence.attemptId || digest(JSON.parse(row.fence_body)) !== digest(target.fence) || target.runId !== target.fence.runId) throw new DomainError("stale_version", "副作用与完整历史栅栏不符");
  await historicalExecution(tx.sql, principal.engagementId, target.fence);
  return row;
}
async function launchFence(tx: EbTransaction, principal: EbPrincipal, fence: EbFence): Promise<void> {
  await requireNewExecution(tx.sql, principal.engagementId, principal.id, true);
  if (await tx.sql.get("SELECT effect_id FROM eb_runtime_effects WHERE run_id=? AND attempt_id=? AND kind='stop'", fence.runId, fence.attemptId)) throw new DomainError("stale_version", "执行已经请求停止，禁止继续启动");
  const job = await tx.sql.get<import("./processing-authorization.js").JobRow>("SELECT * FROM eb_jobs WHERE work_item_id=? AND engagement_id=?", fence.workItemId, principal.engagementId);
  if (!job) throw new DomainError("authorization_error", "只有正式执行 Job 启动意图可以启动");
  await tx.assertFence(principal, fence, job.input_digest);
  const store = transactionStore(tx);
  const run = await store.getWorkRun(fence.runId);
  const { validateSolverJob } = await import("./jobs.js");
  if (isTargetAssignmentJobKind(job.kind)) await validateSolverJob(tx.sql, job);
  else await validateJobProcessingBinding(tx, principal, job);
  if (!run) throw new DomainError("stale_version", "启动执行不存在");
}
function assertClaim(row: EffectRow, principal: EbPrincipal, request: EbCurrentManager & { claimRef: string }, now: string): void {
  if (row.status !== "applying" || row.claim_ref !== request.claimRef || row.claim_epoch !== request.managerEpoch || row.claim_recovery_incarnation !== request.recoveryIncarnation || row.claim_host !== principal.id || !row.claim_expires_at || row.claim_expires_at <= now) throw new DomainError("stale_version", "副作用领取已失效或不属于当前控制器");
}
export async function verifyPhysical(tx: EbTransaction, control: EbControlRow, operation: string, request: JsonObject, proof: EbPhysicalProof, config?: EzBuddyConfiguration): Promise<void> {
  if (!config) throw new DomainError("invalid_receipt", "缺少可信监管配置");
  const unsigned = structuredClone(request);
  const key = operation === "eb.effect.request" ? "bindingProof" : operation === "eb.effect.ack" ? "proof" : "observation";
  delete (unsigned[key] as JsonObject).signature;
  const expected = createHmac("sha256", config.reconciliationKey).update(canonicalJson({ protocol: "ez-buddy-physical/1", operation, request: unsigned })).digest();
  const actual = Buffer.from(proof.signature, "hex");
  const now = Date.parse(await tx.sql.now()), observed = Date.parse(proof.observedAt), expires = Date.parse(proof.expiresAt);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected) || proof.observerSupervisorIncarnation !== control.supervisor_incarnation || !Number.isFinite(observed) || !Number.isFinite(expires) || observed > now || now - observed > 30000 || expires <= observed || expires > observed + 30000 || now >= expires) throw new DomainError("invalid_receipt", "监管证明签名、当前观察者或时效无效");
  const used = await tx.sql.get("SELECT receipt_id FROM eb_physical_receipts WHERE operation=? AND receipt_id=?", operation, proof.receiptId);
  if (used) throw new DomainError("invalid_receipt", "该操作的物理证明已被使用");
  validatePhysicalObservation(proof.observation);
}
export function validatePhysicalObservation(observation: EbPhysicalObservation): void {
  const { identity, outcome } = observation;
  if ((outcome === "running" || outcome === "exited") && (identity.state !== "bound" || !identity.processStartIdentity) || outcome === "running" && observation.treeExited || outcome === "never_started" && (identity.state !== "bound" || identity.processStartIdentity !== null) || outcome === "absent" && (identity.state !== "unbound" || !observation.inventoryDigest || !observation.treeExited || !observation.channelsClosed || !observation.ownedJobsReconciled)) throw new DomainError("invalid_receipt", "物理观察与真实启动身份或完整盘点不符");
  if (observation.isolationProfile === "inherit_readonly") {
    if (typeof observation.pid !== "number" || !Number.isSafeInteger(observation.pid) || observation.pid < 1 || typeof observation.processGroupExited !== "boolean" || typeof observation.ipcClosed !== "boolean") {
      throw new DomainError("invalid_receipt", "inherit_readonly 物理观察缺少合法 pid、processGroupExited 或 ipcClosed");
    }
    if (outcome === "exited" && (!observation.processGroupExited || !observation.ipcClosed || !observation.treeExited || !observation.channelsClosed)) {
      throw new DomainError("invalid_receipt", "inherit_readonly 已退出证明必须确认 processGroupExited、ipcClosed、treeExited 与 channelsClosed");
    }
  }
}
export function cleanupComplete(observation: EbPhysicalObservation): boolean {
  const base = ["exited", "never_started", "absent"].includes(observation.outcome) && observation.treeExited && observation.channelsClosed && observation.ownedJobsReconciled;
  if (!base) return false;
  if (observation.isolationProfile === "inherit_readonly") {
    return typeof observation.pid === "number" && Number.isSafeInteger(observation.pid) && observation.pid >= 1 && observation.processGroupExited === true && observation.ipcClosed === true;
  }
  return true;
}
async function ownedActions(tx: EbTransaction, fence: EbFence, observation: EbPhysicalObservation): Promise<void> {
  const rows = await tx.sql.all<{ action_id: string; status: string; body: string }>("SELECT * FROM action_intents WHERE run_id=? AND generation=?", fence.runId, fence.generation);
  const ids = rows.map((r) => r.action_id).sort();
  const unresolved = rows.filter((r) => ["unknown", "authorized"].includes(r.status)).map((r) => r.action_id).sort();
  if (digest(ids) !== digest([...observation.ownedActionIds].sort()) || digest(unresolved) !== digest([...observation.unresolvedActionIds].sort())) throw new DomainError("invalid_receipt", "物理证明未逐项盘点原执行的归属动作");
}
async function rememberPhysical(tx: EbTransaction, operation: string, request: JsonObject, row: EffectRow, proof: EbPhysicalProof): Promise<string> {
  const receiptRef = `${operation}:${proof.receiptId}`;
  await tx.sql.run("INSERT INTO eb_physical_receipts(operation,receipt_id,engagement_id,effect_id,claim_ref,request_hash,signature,body) VALUES(?,?,?,?,?,?,?,?)", operation, proof.receiptId, row.engagement_id, row.effect_id, row.claim_ref, digest(request), proof.signature, JSON.stringify({ request, fence: JSON.parse(row.fence_body), identityHash: row.identity_hash, receiptRef }));
  return receiptRef;
}
async function syncStopIdentity(tx: EbTransaction, row: EffectRow): Promise<EffectRow> {
  if (row.kind !== "stop") return row;
  const launch = await tx.sql.get<EffectRow>("SELECT * FROM eb_runtime_effects WHERE run_id=? AND attempt_id=? AND kind='launch'", row.run_id, row.attempt_id);
  if (launch && launch.identity_hash !== row.identity_hash) {
    if (JSON.parse(row.identity_body).state !== "unbound") throw new DomainError("conflict", "停止身份与已登记启动身份不符");
    await tx.sql.run("UPDATE eb_runtime_effects SET identity_body=?,identity_hash=? WHERE effect_id=?", launch.identity_body, launch.identity_hash, row.effect_id);
    return { ...row, identity_body: launch.identity_body, identity_hash: launch.identity_hash };
  }
  return row;
}
export async function requestEffect(tx: EbTransaction, principal: EbPrincipal, request: EbEffectRequest, config?: EzBuddyConfiguration): Promise<JsonObject> {
  const op = "eb.effect.request", prior = await priorRequest(tx, principal, op, request);
  if (prior) return prior;
  const control = await currentManager(tx, principal, request);
  const existing = await tx.sql.get<EffectRow>("SELECT * FROM eb_runtime_effects WHERE effect_id=?", request.effectId);
  if (!existing) {
    const execution = await historicalExecution(tx.sql, principal.engagementId, request.fence);
    const job = await tx.sql.get<{ kind: string }>("SELECT kind FROM eb_jobs WHERE work_item_id=? AND engagement_id=?", request.fence.workItemId, principal.engagementId);
    if (request.mode !== "ensure" || request.kind !== "stop" || !job || request.physicalIdentity.state !== "unbound" || request.runId !== request.fence.runId || execution.runBody.attempt_ref !== request.fence.attemptId) throw new DomainError("authorization_error", "只能为真实历史执行补建停止意图");
    const assignment = await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_assignments a JOIN eb_jobs j ON j.job_id=a.job_id WHERE j.work_item_id=? AND a.engagement_id=?", request.fence.workItemId, principal.engagementId);
    if (isTargetAssignmentJobKind(job.kind) && !assignment) throw new DomainError("authorization_error", "Solver 历史执行缺少真实分派");
    await insertEffect(tx.sql, { effectId: request.effectId, engagementId: principal.engagementId, assignmentId: assignment?.assignment_id ?? null, fence: request.fence, kind: "stop", revision: control.revision, identity: { state: "unbound" }, idempotencyKey: `cleanup:${request.fence.attemptId}` });
  }
  let row = await syncStopIdentity(tx, await readEffect(tx, principal, request));
  if (request.mode === "ensure") {
    if (existing && digest(request.physicalIdentity) !== row.identity_hash) throw new DomainError("conflict", "副作用身份不能由 ensure 改写");
  } else {
    assertClaim(row, principal, request, await tx.sql.now());
    await verifyPhysical(tx, control, op, request, request.bindingProof, config);
    if (digest(request.physicalIdentity) !== digest(request.bindingProof.observation.identity)) throw new DomainError("invalid_receipt", "绑定证明身份不符");
    const old = JSON.parse(row.identity_body) as EbRuntimeIdentity;
    if (old.state === "bound" && (digest({ ...old, processStartIdentity: null }) !== digest({ ...request.physicalIdentity, processStartIdentity: null }) || old.processStartIdentity !== null && old.processStartIdentity !== request.physicalIdentity.processStartIdentity)) throw new DomainError("conflict", "物理容器或已绑定启动身份不可替换");
    if (row.kind === "launch") await launchFence(tx, principal, request.fence);
    if (row.kind === "stop" && old.state === "unbound") {
      const launch = await tx.sql.get<EffectRow>("SELECT * FROM eb_runtime_effects WHERE run_id=? AND attempt_id=? AND kind='launch'", row.run_id, row.attempt_id);
      if (launch && JSON.parse(launch.identity_body).state === "bound" && launch.identity_hash !== digest(request.physicalIdentity)) throw new DomainError("conflict", "停止绑定不能替换已知启动身份");
    }
    const hash = digest(request.physicalIdentity);
    const changed = await tx.sql.run("UPDATE eb_runtime_effects SET identity_body=?,identity_hash=? WHERE effect_id=? AND status='applying' AND claim_ref=? AND identity_hash=? AND claim_epoch=? AND claim_recovery_incarnation=?", JSON.stringify(request.physicalIdentity), hash, row.effect_id, request.claimRef, row.identity_hash, request.managerEpoch, request.recoveryIncarnation);
    if (changed.changes !== 1) throw new DomainError("stale_version", "物理身份绑定 CAS 失败");
    row = { ...row, identity_body: JSON.stringify(request.physicalIdentity), identity_hash: hash };
    await rememberPhysical(tx, op, request, row, request.bindingProof);
  }
  return rememberRequest(tx, principal, op, request, effectResult(row));
}
export async function claimEffect(tx: EbTransaction, principal: EbPrincipal, request: EbEffectClaimRequest): Promise<JsonObject> {
  const op = "eb.effect.claim", prior = await priorRequest(tx, principal, op, request);
  if (prior) return prior;
  await currentManager(tx, principal, request);
  const row = await syncStopIdentity(tx, await readEffect(tx, principal, request));
  if (row.kind === "launch") await launchFence(tx, principal, request.fence);
  const now = await tx.sql.now();
  if (row.status === "applied" || row.status === "applying" && row.claim_epoch === request.managerEpoch && row.claim_recovery_incarnation === request.recoveryIncarnation && row.claim_expires_at! > now) throw new DomainError("conflict", "副作用已完成或领取尚未过期");
  const claimRef = randomUUID(), claimExpiresAt = new Date(Date.parse(now) + 30000).toISOString();
  const changed = await tx.sql.run("UPDATE eb_runtime_effects SET status='applying',claim_ref=?,claim_epoch=?,claim_recovery_incarnation=?,claim_host=?,claim_expires_at=? WHERE effect_id=? AND status=? AND identity_hash=?", claimRef, request.managerEpoch, request.recoveryIncarnation, principal.id, claimExpiresAt, row.effect_id, row.status, row.identity_hash);
  if (changed.changes !== 1) throw new DomainError("stale_version", "副作用领取 CAS 失败");
  return rememberRequest(tx, principal, op, request, { effectId: row.effect_id, runId: row.run_id, kind: row.kind, fence: JSON.parse(row.fence_body), status: "applying", claimRef, claimExpiresAt, physicalIdentity: JSON.parse(row.identity_body), identityHash: row.identity_hash });
}
async function applyObservation(tx: EbTransaction, principal: EbPrincipal, request: EbCurrentManager & { claimRef: string }, row: EffectRow, proof: EbPhysicalProof, status: string, operation: string, fullRequest: JsonObject): Promise<EffectRow> {
  assertClaim(row, principal, request, await tx.sql.now());
  if (row.identity_hash !== digest(proof.observation.identity)) throw new DomainError("invalid_receipt", "观察身份与持久副作用身份不符");
  await ownedActions(tx, JSON.parse(row.fence_body), proof.observation);
  if (status === "applied") {
    if (row.kind === "stop" && !cleanupComplete(proof.observation) || row.kind === "launch" && proof.observation.outcome !== "running") throw new DomainError("invalid_receipt", "副作用尚未取得完整物理完成证明");
    if (row.kind === "launch") await launchFence(tx, principal, JSON.parse(row.fence_body));
  }
  const receiptRef = await rememberPhysical(tx, operation, fullRequest, row, proof);
  const changed = await tx.sql.run("UPDATE eb_runtime_effects SET status=?,receipt_ref=?,applied_at=? WHERE effect_id=? AND status='applying' AND claim_ref=? AND identity_hash=? AND claim_epoch=? AND claim_recovery_incarnation=?", status, receiptRef, status === "applied" ? await tx.sql.now() : null, row.effect_id, request.claimRef, row.identity_hash, request.managerEpoch, request.recoveryIncarnation);
  if (changed.changes !== 1) throw new DomainError("stale_version", "副作用确认 CAS 失败");
  return { ...row, status, receipt_ref: receiptRef };
}
export async function ackEffect(tx: EbTransaction, principal: EbPrincipal, request: EbEffectAckRequest, config?: EzBuddyConfiguration): Promise<JsonObject> {
  const op = "eb.effect.ack", prior = await priorRequest(tx, principal, op, request);
  if (prior) return prior;
  const control = await currentManager(tx, principal, request);
  const row = await syncStopIdentity(tx, await readEffect(tx, principal, request));
  await verifyPhysical(tx, control, op, request, request.proof, config);
  if (digest(request.physicalIdentity) !== digest(request.proof.observation.identity)) throw new DomainError("invalid_receipt", "请求身份与物理观察不符");
  return rememberRequest(tx, principal, op, request, effectResult(await applyObservation(tx, principal, request, row, request.proof, request.status, op, request)));
}
export async function reconcileExecution(tx: EbTransaction, principal: EbPrincipal, request: EbExecutionReconcileRequest, config?: EzBuddyConfiguration): Promise<JsonObject> {
  const op = "eb.execution.reconcile", prior = await priorRequest(tx, principal, op, request);
  if (prior) return prior;
  const control = await currentManager(tx, principal, request);
  const execution = await historicalExecution(tx.sql, principal.engagementId, request.fence);
  if (execution.run.generation !== request.fence.generation || execution.runBody.attempt_ref !== request.fence.attemptId) throw new DomainError("stale_version", "历史 Attempt 已被后继执行替代");
  let row = await readEffect(tx, principal, { effectId: request.effectId, runId: request.fence.runId, fence: request.fence, kind: "stop" });
  if (JSON.parse(row.identity_body).state === "unbound") row = await syncStopIdentity(tx, row);
  await verifyPhysical(tx, control, op, request, request.observation, config);
  if (row.identity_hash !== digest(request.observation.observation.identity) || !cleanupComplete(request.observation.observation)) throw new DomainError("invalid_receipt", "旧执行没有匹配完整物理清理证明");
  await ownedActions(tx, request.fence, request.observation.observation);
  // 只有完整可信停止证明才能补记已发生的身份，不改变启动状态或授予启动权。
  const launch = await tx.sql.get<EffectRow>("SELECT * FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='launch'", principal.engagementId, request.fence.runId, request.fence.attemptId);
  if (launch && launch.identity_hash !== row.identity_hash) {
    if (digest(JSON.parse(launch.fence_body)) !== digest(request.fence) || JSON.parse(launch.identity_body).state !== "unbound" || JSON.parse(row.identity_body).state !== "bound" || !["requested", "applying"].includes(launch.status)) throw new DomainError("invalid_receipt", "历史启动身份不能被停止证明替换");
    const changed = await tx.sql.run("UPDATE eb_runtime_effects SET identity_body=?,identity_hash=? WHERE effect_id=? AND identity_hash=? AND status=? AND fence_body=?", row.identity_body, row.identity_hash, launch.effect_id, launch.identity_hash, launch.status, launch.fence_body);
    if (changed.changes !== 1) throw new DomainError("stale_version", "停止事实身份补记 CAS 失败");
  }
  if (row.status === "applied") {
    if (row.claim_ref !== request.claimRef || !await hasCleanupReceipt(tx.sql, row)) throw new DomainError("stale_version", "已确认清理回执的领取来源不符");
    await rememberPhysical(tx, op, request, row, request.observation);
  } else row = await applyObservation(tx, principal, request, row, request.observation, "applied", op, request);
  const terminal = ["completed", "failed", "cancelled", "lost"].includes(execution.run.status);
  const runStatus = terminal ? execution.run.status : request.outcome;
  const now = await tx.sql.now();
  if (!terminal) {
    const changed = await tx.sql.run("UPDATE work_runs SET status=?,body=?,updated_at=? WHERE run_id=? AND generation=? AND status=?", runStatus, JSON.stringify({ ...execution.runBody, status: runStatus, ended_at: now }), now, request.fence.runId, request.fence.generation, execution.run.status);
    if (changed.changes !== 1) throw new DomainError("stale_version", "旧执行终结 CAS 失败");
    await tx.sql.run("UPDATE attempts SET status=?,body=?,updated_at=? WHERE attempt_id=? AND generation=?", runStatus, JSON.stringify({ ...execution.attemptBody, status: runStatus, ended_at: now }), now, request.fence.attemptId, request.fence.generation);
    await transactionStore(tx).sealExecutionSidecars(request.fence.runId, request.fence.generation, "物理恢复收敛");
  }
  const plannerJob = await tx.sql.get<{ job_id: string; result_ref: string | null; status: string }>("SELECT job_id,result_ref,status FROM eb_jobs WHERE engagement_id=? AND active_run_ref=? AND kind='planner'", principal.engagementId, request.fence.runId);
  if (plannerJob && plannerJob.result_ref === null && plannerJob.status !== "completed") {
    const changed = await tx.sql.run("UPDATE eb_jobs SET status='failed',next_attempt_at=NULL WHERE job_id=? AND status IN ('running','failed')", plannerJob.job_id);
    if (changed.changes !== 1) throw new DomainError("stale_version", "Planner 失败收口 CAS 失败");
  }
  // Solver 物理确认后的即时收口：释放并发槽并关闭分派（与 planner-tick 的兜底清理幂等互补）。
  // 只在持久物理清理证明核验通过后执行；线索按既有 autoDefer 合同保留，绝不删除。
  const solverJob = await tx.sql.get<{ job_id: string; status: string }>("SELECT job_id,status FROM eb_jobs WHERE engagement_id=? AND active_run_ref=? AND kind IN ('solver','retester')", principal.engagementId, request.fence.runId);
  if (solverJob && solverJob.status !== "completed") {
    const changed = await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=NULL WHERE job_id=? AND status<>'completed'", solverJob.job_id);
    if (changed.changes === 1) {
      await tx.sql.run("UPDATE eb_assignments SET phase='cancelled',revision=revision+1 WHERE engagement_id=? AND job_id=? AND phase='executing'", principal.engagementId, solverJob.job_id);
      const cancelled = await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_assignments WHERE engagement_id=? AND job_id=?", principal.engagementId, solverJob.job_id);
      if (cancelled) {
        await autoDeferExhaustedLeads(tx, principal, cancelled.assignment_id);
        await retireCancelledAssignment(tx, principal.engagementId, cancelled.assignment_id, `execution_reconcile:${request.effectId}`);
        await releaseHypothesisActiveAssignment(tx.sql, principal.engagementId, cancelled.assignment_id);
      }
    }
  }
  // Review 物理确认后的收口：
  // - 若尚未开始审核执行（无 eb_reviewer_executions 且无 eb_provider_requests 记录），安全重入队以便下一轮重新 claim；
  // - 若已开始审核执行或已发起 Provider 请求，fail-closed 标记 failed/unknown 并转入 manual_review，严禁重放 Provider。
  const reviewJob = await tx.sql.get<{ job_id: string; status: string }>("SELECT job_id,status FROM eb_jobs WHERE engagement_id=? AND active_run_ref=? AND kind='review'", principal.engagementId, request.fence.runId);
  if (reviewJob && reviewJob.status !== "completed") {
    const reviewerRows = await tx.sql.all<{ execution_id: string; review_case_id: string; assignment_id: string; status: string }>("SELECT execution_id,review_case_id,assignment_id,status FROM eb_reviewer_executions WHERE engagement_id=? AND job_id=?", principal.engagementId, reviewJob.job_id);
    const hasProviderRequest = await tx.sql.get("SELECT 1 FROM eb_provider_requests WHERE engagement_id=? AND job_id=? LIMIT 1", principal.engagementId, reviewJob.job_id);
    if (reviewerRows.length === 0 && !hasProviderRequest) {
      await tx.sql.run("UPDATE eb_jobs SET status='queued',active_run_ref=NULL,next_attempt_at=NULL WHERE job_id=? AND status<>'completed'", reviewJob.job_id);
    } else {
      await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=NULL WHERE job_id=? AND status<>'completed'", reviewJob.job_id);
      for (const rev of reviewerRows) {
        if (rev.status === "begun") {
          await tx.sql.run("UPDATE eb_reviewer_executions SET status='unknown',revision=revision+1,updated_at=? WHERE engagement_id=? AND execution_id=? AND status='begun'", now, principal.engagementId, rev.execution_id);
        }
        await tx.sql.run("UPDATE eb_review_cases SET phase='manual_review' WHERE review_case_id=? AND engagement_id=?", rev.review_case_id, principal.engagementId);
        await tx.sql.run("UPDATE eb_assignments SET phase='manual_review',revision=revision+1 WHERE assignment_id=? AND engagement_id=?", rev.assignment_id, principal.engagementId);
        // 与 Reviewer 隔离同口径：转入 manual_review 的分派不再验证假设，立即释放 verifying 绑定
        await releaseHypothesisActiveAssignment(tx.sql, principal.engagementId, rev.assignment_id);
      }
    }
  }
  const otherJob = await tx.sql.get<{ job_id: string; status: string }>("SELECT job_id,status FROM eb_jobs WHERE engagement_id=? AND active_run_ref=? AND kind IN ('retester','board')", principal.engagementId, request.fence.runId);
  if (otherJob && otherJob.status !== "completed") {
    await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=NULL WHERE job_id=? AND status<>'completed'", otherJob.job_id);
  }
  return rememberRequest(tx, principal, op, request, { executionTerminal: true, launchAllowed: false, receiptRef: row.receipt_ref!, runStatus });
}
async function hasCleanupReceipt(sql: AuthoritySqlDriver, row: EffectRow): Promise<boolean> {
  if (!row.receipt_ref || row.status !== "applied" || row.kind !== "stop") return false;
  const receipts = await sql.all<{ operation: string; body: string }>("SELECT operation,body FROM eb_physical_receipts WHERE effect_id=? AND claim_ref=?", row.effect_id, row.claim_ref);
  return receipts.some((receipt) => {
    const body = JSON.parse(receipt.body);
    const proof = receipt.operation === "eb.effect.ack" ? body.request.proof : receipt.operation === "eb.execution.reconcile" ? body.request.observation : undefined;
    return body.receiptRef === row.receipt_ref && digest(body.fence) === digest(JSON.parse(row.fence_body)) && body.identityHash === row.identity_hash && proof && cleanupComplete(proof.observation) && digest(proof.observation.identity) === row.identity_hash;
  });
}
export async function requireReclaimCleanup(sql: AuthoritySqlDriver, runId: string): Promise<void> {
  const run = await sql.get<ExecutionRow>("SELECT * FROM work_runs WHERE run_id=?", runId);
  if (!run) throw new DomainError("stale_version", "接管来源执行不存在");
  const body = JSON.parse(run.body);
  const row = await sql.get<EffectRow>("SELECT * FROM eb_runtime_effects WHERE run_id=? AND attempt_id=? AND kind='stop'", runId, body.attempt_ref);
  const fence = { workItemId: run.work_item_id, runId, attemptId: body.attempt_ref, generation: run.generation, owner: run.owner_host, managerEpoch: body.eb_manager_epoch };
  if (!row || digest(JSON.parse(row.fence_body)) !== digest(fence) || !await hasCleanupReceipt(sql, row)) throw new DomainError("conflict", "失联执行尚无匹配旧完整栅栏的持久物理清理证明");
}
