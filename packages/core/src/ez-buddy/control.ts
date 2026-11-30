import type { EbPrincipal, EbRunReclaimRequest, EbRunRelayRequest, EbRunRelayQueryRequest, EbCandidateConsumerRecoverRequest, EbProcessingQueryRequest, EbTaskManifest, JsonObject, JsonValue } from "@taric/schemas";
import type { EbTransaction } from "./transaction.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { uuidv7 } from "../identity.js";
import { digest } from "./digest.js";
import { currentManager, requireReclaimCleanup } from "./effects.js";
import { priorRequest, rememberRequest } from "./processing-authorization.js";
import { createAssignment } from "./jobs.js";
import { checkpointContentOf } from "./checkpoint.js";

type RelayRow = { engagement_id: string; reclaim_id: string; predecessor_run_id: string; predecessor_attempt_id: string; predecessor_generation: number; generation: number; checkpoint_id: string | null; resume_delta: string; decision: string; reason: string | null; successor_assignment_id: string | null; successor_job_id: string | null; successor_work_item_id: string | null; manager_epoch: number; recovery_incarnation: string; created_at: string; decided_at: string | null; session_id: string | null; processing_authorization_ref: string | null; completed_steps: string };

function relayRecord(row: RelayRow): JsonObject {
  return {
    reclaimId: row.reclaim_id, predecessorRunId: row.predecessor_run_id, predecessorAttemptId: row.predecessor_attempt_id,
    predecessorGeneration: row.predecessor_generation, generation: row.generation, checkpointRef: row.checkpoint_id,
    resumeDelta: JSON.parse(row.resume_delta) as JsonObject, decision: row.decision, reason: row.reason,
    successorAssignmentId: row.successor_assignment_id, successorJobId: row.successor_job_id, successorWorkItemId: row.successor_work_item_id,
    sessionId: row.session_id, processingAuthorizationRef: row.processing_authorization_ref,
    completedSteps: JSON.parse(row.completed_steps) as JsonValue, createdAt: row.created_at, decidedAt: row.decided_at,
  };
}

async function readCheckpoint(tx: EbTransaction, checkpointId: string | null): Promise<{ content: JsonObject; digest: string; verified: boolean } | null> {
  if (!checkpointId) return null;
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM checkpoints WHERE checkpoint_id=?", checkpointId);
  if (!row) return null;
  const saved = JSON.parse(row.body) as JsonObject;
  const content = checkpointContentOf(saved);
  const recomputed = digest(content);
  return { content, digest: recomputed, verified: saved.checkpoint_digest === recomputed };
}

/**
 * eb.run.reclaim：租约过期/崩溃 Run 在物理停止确认并对账终态后的 fence 推进转移。
 * 前身 Run 保持终态身份与 checkpoint 永不复活；本转移登记 generation+1 的 reclaim 并标注
 * replan_required，由 Planner 通过 eb.run.relay 决定接力或阻塞。绝不静默续跑。
 */
export async function reclaimExpiredRun(tx: EbTransaction, principal: EbPrincipal, request: EbRunReclaimRequest): Promise<JsonObject> {
  await currentManager(tx, principal, request);
  const existing = await tx.sql.get<RelayRow>("SELECT * FROM eb_run_relays WHERE engagement_id=? AND predecessor_run_id=?", principal.engagementId, request.runId);
  if (existing) return { ...relayRecord(existing), replanRequired: existing.decision === "pending" };
  const run = await tx.sql.get<{ run_id: string; work_item_id: string; status: string; generation: number; checkpoint_id: string | null; body: string }>("SELECT run_id,work_item_id,status,generation,checkpoint_id,body FROM work_runs WHERE run_id=? AND engagement_id=?", request.runId, principal.engagementId);
  if (!run) throw new DomainError("conflict", "reclaim 引用的 WorkRun 不存在于当前项目");
  if (!["cancelled", "lost"].includes(run.status)) throw new DomainError("conflict", "只有物理确认并终态对账后的 Run 才能 reclaim 推进 fence");
  await requireReclaimCleanup(tx.sql, request.runId);
  const runBody = JSON.parse(run.body) as JsonObject;
  const checkpoint = await readCheckpoint(tx, run.checkpoint_id);
  const currentSeq = Number((await tx.sql.get<{ seq: number }>("SELECT COALESCE(MAX(commit_seq),0) AS seq FROM events"))!.seq);
  const fromSeq = checkpoint ? Number(checkpoint.content.source_read_seq ?? 0) : 0;
  const changed = await tx.sql.all<{ subject_id: string | null }>("SELECT DISTINCT subject_id FROM events WHERE commit_seq>? AND commit_seq<=? AND subject_id IS NOT NULL ORDER BY subject_id LIMIT 500", fromSeq, currentSeq);
  const totalChangedSubjects = Number((await tx.sql.get<{ count: number }>("SELECT COUNT(DISTINCT subject_id) AS count FROM events WHERE commit_seq>? AND commit_seq<=? AND subject_id IS NOT NULL", fromSeq, currentSeq))!.count);
  const pendingActions = await tx.sql.all<{ action_id: string }>("SELECT action_id FROM action_intents WHERE run_id=? AND status IN ('unknown','authorized') ORDER BY action_id", request.runId);
  const resumeDelta: JsonObject = {
    from_read_seq: fromSeq, to_read_seq: currentSeq,
    added_ids: [], updated_ids: changed.map(row => String(row.subject_id)), removed_ids: [],
    scope_changes: [], dependency_changes: [], pending_actions: pendingActions.map(row => row.action_id),
    blocked: false, replan_required: true, reasons: ["lease_expired_reclaim"],
    ...(totalChangedSubjects > changed.length ? { truncated: true, total_changed_subjects: totalChangedSubjects } : {}),
  };
  const job = await tx.sql.get<{ job_id: string }>("SELECT job_id FROM eb_jobs WHERE work_item_id=? AND engagement_id=?", run.work_item_id, principal.engagementId);
  const binding = job ? await processingBinding(tx, job.job_id) : undefined;
  const reclaimId = uuidv7();
  const generation = run.generation + 1;
  const sessionId = typeof runBody.task_session_ref === "string" ? runBody.task_session_ref : null;
  const completedSteps = checkpoint && Array.isArray(checkpoint.content.completed_steps) ? checkpoint.content.completed_steps : [];
  const control = await tx.sql.get<{ manager_epoch: number; recovery_incarnation: string }>("SELECT manager_epoch,recovery_incarnation FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  await tx.sql.run("INSERT INTO eb_run_relays(engagement_id,reclaim_id,predecessor_run_id,predecessor_attempt_id,predecessor_generation,generation,checkpoint_id,resume_delta,decision,manager_epoch,recovery_incarnation,created_at,session_id,processing_authorization_ref,completed_steps) VALUES(?,?,?,?,?,?,?,?, 'pending',?,?,?,?,?,?)",
    principal.engagementId, reclaimId, request.runId, String(runBody.attempt_ref ?? ""), run.generation, generation, run.checkpoint_id, JSON.stringify(resumeDelta), control!.manager_epoch, control!.recovery_incarnation, await tx.sql.now(), sessionId, binding?.authorization_ref ?? null, JSON.stringify(completedSteps));
  const row = (await tx.sql.get<RelayRow>("SELECT * FROM eb_run_relays WHERE engagement_id=? AND reclaim_id=?", principal.engagementId, reclaimId))!;
  return { ...relayRecord(row), replanRequired: true };
}

/** eb.run.relay：Planner 对 reclaim 登记的接力（绑定 predecessorRunId）或阻塞决策。 */
export async function decideRunRelay(tx: EbTransaction, principal: EbPrincipal, request: EbRunRelayRequest): Promise<JsonObject> {
  await currentManager(tx, principal, request);
  const row = await tx.sql.get<RelayRow>("SELECT * FROM eb_run_relays WHERE engagement_id=? AND predecessor_run_id=?", principal.engagementId, request.predecessorRunId);
  if (!row) throw new DomainError("conflict", "接力决策缺少 reclaim 登记");
  if (row.decision !== "pending") throw new DomainError("conflict", "reclaim 已有唯一接力决策，不能重复或改判");
  const predecessorRun = await tx.sql.get<{ work_item_id: string; status: string }>("SELECT work_item_id,status FROM work_runs WHERE run_id=? AND engagement_id=?", request.predecessorRunId, principal.engagementId);
  if (!predecessorRun || !["cancelled", "lost"].includes(predecessorRun.status)) throw new DomainError("conflict", "前身 Run 必须保持终态");
  if (request.decision === "block") {
    const changed = await tx.sql.run("UPDATE eb_run_relays SET decision='blocked',reason=?,decided_at=? WHERE engagement_id=? AND reclaim_id=? AND decision='pending'", request.reason, await tx.sql.now(), principal.engagementId, row.reclaim_id);
    if (changed.changes !== 1) throw new DomainError("conflict", "接力决策并发冲突");
    return { decision: "blocked", predecessorRunId: request.predecessorRunId, reclaimId: row.reclaim_id, reason: request.reason };
  }
  const job = await tx.sql.get<{ job_id: string; budget_body: string }>("SELECT job_id,budget_body FROM eb_jobs WHERE work_item_id=? AND engagement_id=?", predecessorRun.work_item_id, principal.engagementId);
  const assignment = job ? await tx.sql.get<{ assignment_id: string; scope_revision: string; deadline_at: string; task_manifest: string }>("SELECT assignment_id,scope_revision,deadline_at,task_manifest FROM eb_assignments WHERE job_id=? AND engagement_id=?", job.job_id, principal.engagementId) : undefined;
  const binding = job ? await processingBinding(tx, job.job_id) : undefined;
  if (!job || !assignment || !binding) throw new DomainError("conflict", "接力缺少前身 Solver 分派与处理授权绑定");
  const oldManifest = JSON.parse(assignment.task_manifest) as EbTaskManifest;
  const taskManifest: EbTaskManifest = { ...oldManifest, title: `relay：${request.predecessorRunId}`, objective: `${oldManifest.objective}；本任务接力自 ${request.predecessorRunId}（检查点 ${row.checkpoint_id ?? "无"}），已完成步骤以检查点为准，禁止重复执行。` };
  const control = await tx.sql.get<{ revision: number }>("SELECT revision FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  let successor: JsonObject;
  try {
    successor = await createAssignment(tx, principal, {
      engagementId: principal.engagementId, requestId: `run-relay:${row.reclaim_id}`, expectedRevision: control!.revision,
      taskManifest, scopeRevision: assignment.scope_revision, deadlineAt: assignment.deadline_at,
      budget: JSON.parse(job.budget_body) as JsonObject, processingAuthorizationRef: binding.authorization_ref,
    });
  } catch (error) {
    const code = error instanceof DomainError ? error.code : "unknown";
    // stale_version 视为可重试的瞬时 CAS/控制面冲突；其余分类为永久冲突，落 blocked 诊断，绝不遗留无限 pending。
    if (code === "stale_version") throw error;
    const reason = `createAssignment_permanent_conflict:${code}:${error instanceof Error ? error.message : String(error)}`;
    const blocked = await tx.sql.run("UPDATE eb_run_relays SET decision='blocked',reason=?,decided_at=? WHERE engagement_id=? AND reclaim_id=? AND decision='pending'", reason, await tx.sql.now(), principal.engagementId, row.reclaim_id);
    if (blocked.changes !== 1) throw new DomainError("conflict", "接力决策并发冲突");
    return { decision: "blocked", predecessorRunId: request.predecessorRunId, reclaimId: row.reclaim_id, reason };
  }
  const changed = await tx.sql.run("UPDATE eb_run_relays SET decision='relay',reason=?,successor_assignment_id=?,successor_job_id=?,successor_work_item_id=?,decided_at=? WHERE engagement_id=? AND reclaim_id=? AND decision='pending'",
    request.reason, String(successor.assignmentId), String(successor.jobId), String(successor.workItemId), await tx.sql.now(), principal.engagementId, row.reclaim_id);
  if (changed.changes !== 1) throw new DomainError("conflict", "接力决策并发冲突");
  return { decision: "relay", predecessorRunId: request.predecessorRunId, reclaimId: row.reclaim_id, checkpointRef: row.checkpoint_id, completedSteps: JSON.parse(row.completed_steps) as JsonValue, successorAssignmentId: String(successor.assignmentId), successorJobId: String(successor.jobId), successorWorkItemId: String(successor.workItemId) };
}

export async function queryRunRelay(tx: EbTransaction, principal: EbPrincipal, request: EbRunRelayQueryRequest): Promise<JsonObject> {
  if (principal.engagementId !== request.engagementId) throw new DomainError("authorization_error", "接力查询身份与项目绑定不符");
  if ((request.predecessorRunId === undefined) === (request.successorJobId === undefined)) throw new DomainError("validation_error", "接力查询必须且只能提供 predecessorRunId 或 successorJobId 之一");
  const row = request.predecessorRunId !== undefined
    ? await tx.sql.get<RelayRow>("SELECT * FROM eb_run_relays WHERE engagement_id=? AND predecessor_run_id=?", principal.engagementId, request.predecessorRunId)
    : await tx.sql.get<RelayRow>("SELECT * FROM eb_run_relays WHERE engagement_id=? AND successor_job_id=?", principal.engagementId, request.successorJobId);
  return row ? { found: true, record: relayRecord(row) } : { found: false, record: null };
}

async function processingBinding(tx: EbTransaction, jobId: string): Promise<{ authorization_ref: string } | undefined> {
  return await tx.sql.get<{ authorization_ref: string }>("SELECT authorization_ref FROM eb_provider_job_bindings WHERE job_id=?", jobId)
    ?? await tx.sql.get<{ authorization_ref: string }>("SELECT authorization_ref FROM eb_processing_bindings WHERE job_id=?", jobId);
}

type CandidateRow = { candidate_id: string; revision: number; consumer_state: string; consumer_job_id: string | null };
type ConsumerJobRow = { job_id: string; status: string; active_run_ref: string | null; result_ref: string | null; input_body: string };

async function runTerminal(sql: EbTransaction["sql"], runId: string | null): Promise<"terminal" | "live" | "expired" | "absent"> {
  if (!runId) return "absent";
  const run = await sql.get<{ status: string; lease_expires_at: string | null }>("SELECT status,lease_expires_at FROM work_runs WHERE run_id=?", runId);
  if (!run) return "absent";
  if (["completed", "failed", "cancelled", "lost"].includes(run.status)) return "terminal";
  if (!run.lease_expires_at || run.lease_expires_at <= await sql.now()) return "expired";
  return "live";
}

/**
 * eb.candidate.consumer.recover：候选消费者崩溃窗口恢复。
 * ① claim→eb.candidate.claim 之间崩溃的孤儿 Job；② candidate.claim→stage/commit 之间崩溃的
 * running 候选。只有受托 Job 已终态（或无物理执行）才释放/回退；租约过期但物理未确认的保持
 * fail-closed，等待物理清理后再恢复。已完成受托（lead_delegated）的 running 候选绝不回滚。
 */
export async function recoverCandidateConsumers(tx: EbTransaction, principal: EbPrincipal, request: EbCandidateConsumerRecoverRequest): Promise<JsonObject> {
  await currentManager(tx, principal, request);
  const prior = await priorRequest(tx, principal, "eb.candidate.consumer.recover", request as unknown as JsonObject);
  if (prior) return prior;
  const recovered: JsonObject[] = [], blocked: JsonObject[] = [];
  const candidates = await tx.sql.all<CandidateRow>("SELECT candidate_id,revision,consumer_state,consumer_job_id FROM eb_candidates WHERE engagement_id=? AND consumer_state='running' AND consumer_job_id IS NOT NULL ORDER BY candidate_id", principal.engagementId);
  for (const candidate of candidates) {
    const job = await tx.sql.get<ConsumerJobRow>("SELECT job_id,status,active_run_ref,result_ref,input_body FROM eb_jobs WHERE job_id=? AND engagement_id=?", candidate.consumer_job_id, principal.engagementId);
    if (!job) { blocked.push({ candidateId: candidate.candidate_id, reason: "consumer_job_missing" }); continue; }
    if (job.status === "completed") continue; // 受托线索项交由操作员处置，属正常 running。
    const physical = await runTerminal(tx.sql, job.active_run_ref);
    if (physical === "live") continue;
    if (physical === "expired") { blocked.push({ candidateId: candidate.candidate_id, jobId: job.job_id, reason: "physical_stop_unconfirmed" }); continue; }
    if (!["failed", "cancelled"].includes(job.status)) {
      const changed = await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=NULL WHERE job_id=? AND status IN ('queued','running')", job.job_id);
      if (changed.changes !== 1) { blocked.push({ candidateId: candidate.candidate_id, jobId: job.job_id, reason: "job_cas_conflict" }); continue; }
    } else if (job.active_run_ref) {
      await tx.sql.run("UPDATE eb_jobs SET active_run_ref=NULL WHERE job_id=? AND status IN ('failed','cancelled')", job.job_id);
    }
    const reset = await tx.sql.run("UPDATE eb_candidates SET consumer_state='pending',consumer_job_id=NULL,revision=revision+1 WHERE engagement_id=? AND candidate_id=? AND revision=? AND consumer_state='running'", principal.engagementId, candidate.candidate_id, candidate.revision);
    if (reset.changes !== 1) { blocked.push({ candidateId: candidate.candidate_id, reason: "candidate_cas_conflict" }); continue; }
    recovered.push({ candidateId: candidate.candidate_id, jobId: job.job_id, reason: "stranded_consumer_reset" });
  }
  // 孤儿 Job：已领取但从未写入候选责任（claim 与 candidate.claim 之间崩溃），
  // 含对账后已 failed 但仍绑定终态执行的遗留引用（planner 收口保留 active_run_ref 供重试诊断）。
  const jobs = await tx.sql.all<ConsumerJobRow>("SELECT job_id,status,active_run_ref,result_ref,input_body FROM eb_jobs WHERE engagement_id=? AND status IN ('queued','running','failed','cancelled') AND kind IN ('planner','review') AND active_run_ref IS NOT NULL ORDER BY job_id", principal.engagementId);
  for (const job of jobs) {
    let candidateId: unknown;
    try { candidateId = (JSON.parse(job.input_body) as JsonObject).candidateId; } catch { continue; }
    if (typeof candidateId !== "string" || !candidateId) continue;
    const candidate = await tx.sql.get<CandidateRow>("SELECT candidate_id,revision,consumer_state,consumer_job_id FROM eb_candidates WHERE engagement_id=? AND candidate_id=?", principal.engagementId, candidateId);
    if (!candidate || candidate.consumer_job_id === job.job_id) continue;
    if (candidate.consumer_job_id !== null) continue;
    const physical = await runTerminal(tx.sql, job.active_run_ref);
    if (physical === "live") continue;
    if (physical === "expired") { blocked.push({ candidateId, jobId: job.job_id, reason: "physical_stop_unconfirmed" }); continue; }
    if (["queued", "running"].includes(job.status)) {
      const changed = await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=NULL WHERE job_id=? AND status IN ('queued','running')", job.job_id);
      if (changed.changes === 1) recovered.push({ candidateId, jobId: job.job_id, reason: "orphan_consumer_job_failed" });
    } else {
      const changed = await tx.sql.run("UPDATE eb_jobs SET active_run_ref=NULL WHERE job_id=? AND status IN ('failed','cancelled')", job.job_id);
      if (changed.changes === 1) recovered.push({ candidateId, jobId: job.job_id, reason: "orphan_consumer_run_ref_released" });
    }
  }
  return rememberRequest(tx, principal, "eb.candidate.consumer.recover", request as unknown as JsonObject, { recovered, blocked });
}

/** eb.processing.query：冷恢复校验 10 的当前处理授权有效性与剩余预算只读投影。 */
export async function queryProcessingAuthorization(tx: EbTransaction, principal: EbPrincipal, request: EbProcessingQueryRequest): Promise<JsonObject> {
  if (principal.engagementId !== request.engagementId) throw new DomainError("authorization_error", "处理授权查询身份与项目绑定不符");
  const row = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE authorization_ref=? AND engagement_id=?", request.authorizationRef, principal.engagementId);
  if (!row) return { found: false, authorizationRef: request.authorizationRef };
  const body = JSON.parse(row.body) as { roles?: string[]; expiresAt?: string; budget?: Record<string, number | string>; policyDigest?: string };
  const usage = await tx.sql.get<{ tokens: number; bytes: number; cost_micros: number }>("SELECT COALESCE(SUM(COALESCE(p.actual_tokens,p.reserved_tokens)),0) AS tokens, COALESCE(SUM(COALESCE(p.actual_bytes,p.reserved_bytes)),0) AS bytes, COALESCE(SUM(COALESCE(p.actual_cost_micros,p.reserved_cost_micros)),0) AS cost_micros FROM eb_provider_requests p JOIN eb_provider_job_bindings b ON b.job_id=p.job_id AND b.engagement_id=p.engagement_id WHERE b.authorization_ref=? AND p.engagement_id=?", request.authorizationRef, principal.engagementId);
  const budget = (body.budget ?? {}) as Record<string, number | string>;
  const spent = { tokens: Number(usage?.tokens ?? 0), bytes: Number(usage?.bytes ?? 0), costMicros: Number(usage?.cost_micros ?? 0) };
  const remaining: JsonObject = {};
  for (const key of ["tokens", "bytes", "costMicros"] as const) {
    if (typeof budget[key] === "number") remaining[key] = Number(budget[key]) - spent[key];
  }
  const expired = typeof body.expiresAt !== "string" || Date.parse(body.expiresAt) <= Date.parse(await tx.sql.now());
  return { found: true, authorizationRef: request.authorizationRef, roles: body.roles ?? [], expiresAt: body.expiresAt ?? null, budget: budget as JsonObject, policyDigest: body.policyDigest ?? null, spent, remaining, expired };
}
