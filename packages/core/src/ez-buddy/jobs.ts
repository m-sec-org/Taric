import { assertCurrentProductPlan } from "./engagement.js";
import { isTargetAssignmentJobKind } from "./job-kinds.js";
import { bindProviderJob } from "./provider-budget.js";
import { credentialMetadata } from "./credentials.js";
import type { EbPrincipal, EbFence, EbJobExecution, EbJobEnqueueRequest, EbJobCommitRequest, EbAssignmentCreateRequest, EbTaskManifest, JsonObject, JsonValue } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import type { AuthorityStore } from "../store.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { coverageDimensions } from "../coverage.js";
import type { CoverageCell } from "../coverage.js";
import { uuidv7 } from "../identity.js";
import type { EbTransaction } from "./transaction.js";
import { createEbTransaction, transactionStore } from "./transaction.js";
import { historicalExecution, insertEffect, requireReclaimCleanup } from "./effects.js";
import { digest } from "./digest.js";
import { PROCESSING_ROLES, requireNewExecution, requireControl, requireProcessingSource, validateJobProcessingBinding, validateProcessingBinding, priorRequest, rememberRequest } from "./processing-authorization.js";
import type { JobRow } from "./processing-authorization.js";
import { countOccupiedSolverJobs } from "./planner-capacity.js";
import { activateHypothesesForMaterializedAssignment, assertHypothesisBinding } from "./hypotheses.js";

export const inputDigest = (value: JsonObject): string => digest(value);
export async function readCurrentJob(sql: AuthoritySqlDriver, jobId: string): Promise<JobRow> {
  const job = await sql.get<JobRow>("SELECT * FROM eb_jobs WHERE job_id=?", jobId);
  if (!job) throw new DomainError("conflict", "任务不存在");
  return job;
}
export async function bindJobRun(sql: AuthoritySqlDriver, jobId: string, runId: string): Promise<void> {
  const changed = await sql.run("UPDATE eb_jobs SET active_run_ref=?,status='running' WHERE job_id=? AND status NOT IN ('completed','cancelled','deferred_queued') AND (hold_reason IS NULL OR hold_reason<>'capacity_deferred')", runId, jobId);
  if (changed.changes !== 1) throw new DomainError("stale_version", "任务已完成、已取消或尚未就绪，不能绑定执行");
}
async function insertJob(tx: EbTransaction, principal: EbPrincipal, kind: string, input: JsonObject, budget: JsonObject, workItem: JsonObject): Promise<JobRow> {
  const item = await transactionStore(tx).createRecord({ ...workItem, engagement_id: principal.engagementId, kind: "work_item", status: "queued" }, "L2");
  const jobId = uuidv7();
  await tx.sql.run("INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status) VALUES(?,?,?,?,?,?,?,'queued')", jobId, principal.engagementId, item.id, kind, inputDigest(input), JSON.stringify(input), JSON.stringify(budget));
  return readCurrentJob(tx.sql, jobId);
}
export async function enqueueJob(tx: EbTransaction, principal: EbPrincipal, request: EbJobEnqueueRequest): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.job.enqueue", request);
  if (prior) return prior;
  await requireControl(tx.sql, principal.engagementId, principal.id);
  const role = Object.hasOwn(PROCESSING_ROLES, request.kind) ? PROCESSING_ROLES[request.kind as keyof typeof PROCESSING_ROLES] : undefined;
  if (!role || request.kind === "retester") throw new DomainError("authorization_error", "该任务种类没有行政处理权限，Solver 与 Retester 必须经过正式分派");
  if (request.inputDigest !== inputDigest(request.input)) throw new DomainError("validation_error", "冻结输入摘要不符");
  const job = await insertJob(tx, principal, request.kind, request.input, request.budget, { title: "行政处理任务", acceptance_criteria: ["按批准来源和策略完成处理"] });
  await tx.sql.run("INSERT INTO eb_processing_bindings(job_id,work_item_id,authorization_ref,role) VALUES(?,?,?,?)", job.job_id, job.work_item_id, request.processingAuthorizationRef, role);
  await validateJobProcessingBinding(tx, principal, job);
  await bindProviderJob(tx, principal, job, request.processingAuthorizationRef);
  return rememberRequest(tx, principal, "eb.job.enqueue", request, { jobId: job.job_id, workItemId: job.work_item_id });
}

const TERMINAL_SOLVER_ASSIGNMENT_PHASES = new Set(["verified_complete", "verified_blocked", "handed_off", "cancelled", "completed", "closed"]);
export { isTargetAssignmentJobKind } from "./job-kinds.js";
type AssignmentRow = { assignment_id: string; engagement_id: string; job_id: string; scope_revision: string; deadline_at: string; task_manifest: string; control_revision: number; phase: string };
async function record(sql: AuthoritySqlDriver, engagementId: string, id: string, kind: string): Promise<JsonObject> {
  const row = await sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=? AND kind=?", id, engagementId, kind);
  if (!row) throw new DomainError("authorization_error", "任务引用不属于当前项目或类型不符");
  return JSON.parse(row.body) as JsonObject;
}
function dimension(value: JsonObject): string {
  return coverageDimensions(value as unknown as CoverageCell);
}
export async function validateAssignment(sql: AuthoritySqlDriver, engagementId: string, scopeRevision: string, taskManifest: EbTaskManifest, deadlineAt: string): Promise<JsonObject> {
  await assertHypothesisBinding(sql, engagementId, taskManifest);
  const product = await sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND kind='engagement'", engagementId);
  const metadata = product ? JSON.parse(product.body).eb_workbench : undefined;
  if (metadata) {
    await assertCurrentProductPlan(sql, engagementId, metadata);
    const projection = await sql.get<{ manifest_ref: string }>("SELECT manifest_ref FROM eb_coverage_projections WHERE engagement_id=? AND plan_revision=? AND scope_revision=?", engagementId, metadata.currentPlanRevision, scopeRevision);
    if (metadata.currentScopeRevision !== scopeRevision || !projection || projection.manifest_ref !== taskManifest.coverageManifestRef) throw new DomainError("stale_version", "分派必须绑定产品当前计划与范围");
  }
  const now = Date.parse(await sql.now());
  if (Date.parse(deadlineAt) <= now) throw new DomainError("stale_version", "分派期限已过期");
  const revision = await record(sql, engagementId, scopeRevision, "scope_revision");
  const scope = await record(sql, engagementId, String(revision.scope_ref), "scope");
  const policy = revision.policy as JsonObject;
  if (scope.current_revision_ref !== scopeRevision || scope.policy_digest !== revision.policy_digest || scope.revision_state !== "approved" || revision.approval_status !== "approved" || now < Date.parse(String(policy.valid_from)) || now >= Date.parse(String(policy.valid_until))) throw new DomainError("stale_version", "分派范围已失效或不再是当前批准版本");
  const roe = await requireProcessingSource(sql, engagementId, String(revision.roe_artifact_ref));
  if (roe.version !== revision.roe_artifact_version || roe.content_hash !== revision.roe_content_hash) throw new DomainError("stale_version", "分派授权正文摘要或版本已失效");
  const manifest = await record(sql, engagementId, taskManifest.coverageManifestRef, "coverage_manifest");
  if (manifest.scope_revision_ref !== scopeRevision || manifest.policy_digest !== revision.policy_digest) throw new DomainError("stale_version", "覆盖清单与固定范围不符");
  if (taskManifest.species === "retester") {
    // Retester 分派：零静态覆盖单元，assetScope 冻结复测资产，retest 由 FindingCandidate 投影，rosterName 由 Authority 唯一分配。
    if (!Array.isArray(taskManifest.coverageCellRefs) || taskManifest.coverageCellRefs.length !== 0) throw new DomainError("validation_error", "retester 分派不能绑定静态覆盖单元");
    if (!Array.isArray(taskManifest.assetScope) || taskManifest.assetScope.length !== 1) throw new DomainError("validation_error", "retester 分派必须冻结唯一复测资产");
    const currentScope = await sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", engagementId, scopeRevision);
    const scopeAssetIds = currentScope ? JSON.parse(currentScope.body).assetIds as string[] : [];
    await record(sql, engagementId, taskManifest.assetScope[0]!, "resource");
    if (!Array.isArray(scopeAssetIds) || !scopeAssetIds.includes(taskManifest.assetScope[0]!)) throw new DomainError("authorization_error", "retester 复测资产不在当前范围修订内");
    if (!taskManifest.retest || typeof taskManifest.retest.candidateId !== "string" || !taskManifest.rosterName?.trim()) throw new DomainError("validation_error", "retester 分派缺少复测输入或花名册名");
  } else if (taskManifest.species === "adaptive") {
    if (!Array.isArray(taskManifest.coverageCellRefs) || taskManifest.coverageCellRefs.length !== 0) throw new DomainError("validation_error", "adaptive 分派不能绑定静态覆盖单元");
    if (!Array.isArray(taskManifest.assetScope) || taskManifest.assetScope.length === 0) throw new DomainError("validation_error", "adaptive 分派必须冻结非空 assetScope");
    const currentScope = await sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", engagementId, scopeRevision);
    const scopeAssetIds = currentScope ? JSON.parse(currentScope.body).assetIds as string[] : [];
    for (const assetId of taskManifest.assetScope) {
      await record(sql, engagementId, assetId, "resource");
      if (!Array.isArray(scopeAssetIds) || !scopeAssetIds.includes(assetId)) throw new DomainError("authorization_error", "adaptive 分派资产不在当前范围修订内");
    }
    if (taskManifest.positiveTargetCellRefs !== undefined) {
      if (!Array.isArray(taskManifest.positiveTargetCellRefs) || taskManifest.positiveTargetCellRefs.length > 16 || new Set(taskManifest.positiveTargetCellRefs).size !== taskManifest.positiveTargetCellRefs.length) {
        throw new DomainError("validation_error", "adaptive 分派 positiveTargetCellRefs 数量超限或存在重复");
      }
      const expected = new Set((manifest.expected_cells as JsonObject[]).map((cell) => dimension({ ...cell, scope_revision_ref: scopeRevision, policy_digest: revision.policy_digest })));
      for (const ref of taskManifest.positiveTargetCellRefs) {
        const cell = await record(sql, engagementId, ref, "coverage");
        if (cell.scope_revision_ref !== scopeRevision || cell.policy_digest !== revision.policy_digest || !expected.has(dimension(cell))) {
          throw new DomainError("stale_version", "adaptive 目标阳性覆盖单元不属于固定清单或范围");
        }
        if (typeof cell.resource_ref !== "string" || !taskManifest.assetScope.includes(cell.resource_ref)) {
          throw new DomainError("authorization_error", "adaptive 目标阳性覆盖单元所属资产不在 assetScope 内");
        }
      }
    }
  } else {
    if (taskManifest.positiveTargetCellRefs !== undefined) {
      throw new DomainError("validation_error", "非 adaptive 分派不允许携带 positiveTargetCellRefs");
    }
    if (!Array.isArray(taskManifest.coverageCellRefs) || taskManifest.coverageCellRefs.length === 0) throw new DomainError("validation_error", "非 adaptive 分派必须绑定至少一个覆盖单元");
    const expected = new Set((manifest.expected_cells as JsonObject[]).map((cell) => dimension({ ...cell, scope_revision_ref: scopeRevision, policy_digest: revision.policy_digest })));
    for (const ref of taskManifest.coverageCellRefs) {
      const cell = await record(sql, engagementId, ref, "coverage");
      if (cell.scope_revision_ref !== scopeRevision || cell.policy_digest !== revision.policy_digest || !expected.has(dimension(cell))) throw new DomainError("stale_version", "覆盖单元不属于固定清单或范围");
    }
  }
  for (const ref of taskManifest.sourceRefs) await requireProcessingSource(sql, engagementId, ref);
  if (!Array.isArray(taskManifest.credentialRefs)) throw new DomainError("validation_error", "分派必须明确冻结凭据集合");
  if (taskManifest.credentialRefs.length) {
    const current = await sql.get<{ body: string }>("SELECT body FROM eb_scope_revisions WHERE engagement_id=? AND scope_revision=?", engagementId, scopeRevision);
    const rule = current ? JSON.parse(current.body).credentialUseRule : undefined;
    const control = await requireControl(sql, engagementId, undefined, true);
    for (const ref of taskManifest.credentialRefs) {
      if (rule?.mode !== "named_refs_only" || !rule.allowedRefs.includes(ref)) throw new DomainError("authorization_error", "分派凭据没有被当前范围明确批准");
      await credentialMetadata(sql, engagementId, control.owner_host, ref);
    }
  }
  return revision;
}
export async function createAssignment(
  tx: EbTransaction,
  principal: EbPrincipal,
  request: EbAssignmentCreateRequest,
  options?: { skipConcurrencyCheck?: boolean; jobKind?: "solver" | "retester"; /** continuation 继承前身绑定：verifying 假设随之转移到后继分派，已确认的节点跳过。 */ inheritHypotheses?: boolean },
): Promise<JsonObject> {
  const prior = await priorRequest(tx, principal, "eb.assignment.create", request);
  if (prior) return prior;
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id, true);
  if (control.revision !== request.expectedRevision) throw new DomainError("stale_version", "分派控制面修订已过期");
  const revision = await validateAssignment(tx.sql, principal.engagementId, request.scopeRevision, request.taskManifest, request.deadlineAt);
  if (!options?.skipConcurrencyCheck) {
    const engagementRow = await tx.sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=?", principal.engagementId, principal.engagementId);
    const planRevision = engagementRow ? (JSON.parse(engagementRow.body) as { eb_workbench?: { currentPlanRevision?: string } }).eb_workbench?.currentPlanRevision : undefined;
    if (planRevision) {
      const planRow = await tx.sql.get<{ body: string }>("SELECT body FROM eb_test_plans WHERE engagement_id=? AND plan_revision=?", principal.engagementId, planRevision);
      const limit = planRow ? Number((JSON.parse(planRow.body) as { concurrencyLimit?: unknown }).concurrencyLimit) : NaN;
      if (Number.isSafeInteger(limit) && limit > 0) {
        if (tx.sql.backend === "postgresql") {
          await tx.sql.get("SELECT pg_advisory_xact_lock(hashtextextended(?,0)) AS locked", `eb-capacity:${principal.engagementId}`);
        }
        const solverJobs = await tx.sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=? AND kind IN ('solver','retester')", principal.engagementId);
        const occupied = await countOccupiedSolverJobs(tx.sql, principal.engagementId, solverJobs);
        if (occupied + 1 > limit) throw new DomainError("conflict", "分派并发容量不足");
      }
    }
  }
  const input: JsonObject = { taskManifest: request.taskManifest, scopeRevision: request.scopeRevision, deadlineAt: request.deadlineAt };
  const job = await insertJob(tx, principal, options?.jobKind ?? "solver", input, request.budget, { title: request.taskManifest.title, goal: request.taskManifest.objective, acceptance_criteria: request.taskManifest.acceptanceCriteria, scope_ref: revision.scope_ref, scope_revision_ref: request.scopeRevision, policy_digest: revision.policy_digest });
  await bindProviderJob(tx, principal, job, request.processingAuthorizationRef);
  const assignmentId = uuidv7();
  await tx.sql.run("INSERT INTO eb_assignments(assignment_id,job_id,engagement_id,scope_revision,deadline_at,task_manifest,control_revision,revision) VALUES(?,?,?,?,?,?,?,?)", assignmentId, job.job_id, principal.engagementId, request.scopeRevision, request.deadlineAt, JSON.stringify(request.taskManifest), control.revision, control.revision);
  // 分派物化即绑定清单声明的假设（进入 verifying），不推迟到作业被领取
  await activateHypothesesForMaterializedAssignment(tx.sql, principal.engagementId, assignmentId, request.taskManifest.hypothesisNodeIds ?? [], { inherit: options?.inheritHypotheses === true });
  return rememberRequest(tx, principal, "eb.assignment.create", request, { assignmentId, jobId: job.job_id, workItemId: job.work_item_id, revision: control.revision });
}
export async function validateSolverJob(sql: AuthoritySqlDriver, job: JobRow): Promise<AssignmentRow> {
  const assignment = await sql.get<AssignmentRow>("SELECT * FROM eb_assignments WHERE job_id=? AND engagement_id=?", job.job_id, job.engagement_id);
  if (!assignment) throw new DomainError("authorization_error", "Solver 任务缺少正式分派");
  if (TERMINAL_SOLVER_ASSIGNMENT_PHASES.has(assignment.phase)) throw new DomainError("conflict", `分派已处于终态（${assignment.phase}），禁止领取或继续执行`);
  const control = await requireControl(sql, job.engagement_id, undefined, true);
  if (control.revision < assignment.control_revision) throw new DomainError("stale_version", "分派修订尚未生效");
  const expected = { taskManifest: JSON.parse(assignment.task_manifest), scopeRevision: assignment.scope_revision, deadlineAt: assignment.deadline_at };
  if (inputDigest(expected) !== job.input_digest || inputDigest(JSON.parse(job.input_body)) !== job.input_digest) throw new DomainError("stale_version", "分派冻结输入与任务绑定不符");
  await validateAssignment(sql, job.engagement_id, assignment.scope_revision, expected.taskManifest, assignment.deadline_at);
  return assignment;
}
export async function claimJobWorkRun(tx: EbTransaction, principal: EbPrincipal, job: JobRow): Promise<{ runId: string; fence: EbJobExecution["fence"] }> {
  if (job.engagement_id !== principal.engagementId) throw new DomainError("authorization_error", "任务不属于当前项目");
  const control = await requireNewExecution(tx.sql, principal.engagementId, principal.id);
  if (job.status === "completed") throw new DomainError("conflict", "已完成任务不能重新领取");
  if (job.status === "cancelled") throw new DomainError("conflict", "已取消任务不能重新领取");
  if (job.status === "deferred_queued" || job.hold_reason === "capacity_deferred") throw new DomainError("conflict", "被并发容量推迟的分派尚未就绪（hold_reason=capacity_deferred）");
  if (job.next_attempt_at && job.next_attempt_at > await tx.sql.now()) throw new DomainError("conflict", "任务尚未到重试时间");
  const assignment = isTargetAssignmentJobKind(job.kind) ? await validateSolverJob(tx.sql, job) : undefined;
  if (!assignment) await validateJobProcessingBinding(tx, principal, job);
  if (job.kind === "planner" && JSON.parse(job.input_body).version === "eb.planner.job-input/1" && job.active_run_ref) throw new DomainError("stale_version", "正式规划任务不能重新领取旧执行");
  const active = job.active_run_ref ? await transactionStore(tx).getWorkRun(job.active_run_ref) : undefined;
  if (active?.status === "completed") throw new DomainError("conflict", "执行已完成，任务必须对账");
  const takeover = active && !["failed", "cancelled", "completed", "lost"].includes(String(active.status));
  const run = await transactionStore(tx).claimWorkRun({ ...(takeover ? { run_id: String(active.run_id) } : {}), engagement_id: principal.engagementId, work_item_id: job.work_item_id, host_id: principal.id, agent_id: `eb:${job.kind}` });
  return { runId: String(run.run_id), fence: { workItemId: job.work_item_id, runId: String(run.run_id), attemptId: String(run.attempt_ref), generation: Number(run.generation), owner: principal.id, managerEpoch: control.manager_epoch } };
}
export async function claimJob(tx: EbTransaction, principal: EbPrincipal, jobId: string): Promise<EbJobExecution> {
  const job = await readCurrentJob(tx.sql, jobId);
  const run = await claimJobWorkRun(tx, principal, job);
  return { jobId, workItemId: job.work_item_id, kind: job.kind as EbJobExecution["kind"], fence: run.fence, input: JSON.parse(job.input_body) as JsonObject };
}
export async function validateExecution(tx: EbTransaction, principal: EbPrincipal, execution: EbJobExecution): Promise<JobRow> {
  const job = await readCurrentJob(tx.sql, execution.jobId);
  if (job.engagement_id !== principal.engagementId || job.kind !== execution.kind || job.work_item_id !== execution.workItemId || execution.fence.workItemId !== execution.workItemId || job.input_digest !== inputDigest(execution.input)) throw new DomainError("stale_version", "提交执行与冻结任务类别或输入不符");
  await tx.assertFence(principal, execution.fence, job.input_digest);
  await requireControl(tx.sql, principal.engagementId, principal.id);
  if (isTargetAssignmentJobKind(job.kind)) await validateSolverJob(tx.sql, job);
  else await validateJobProcessingBinding(tx, principal, job);
  return job;
}
/** 后续领域处理器在已有事务内调用，结果与执行终态一并提交。 */
export async function commitJobResult(tx: EbTransaction, principal: EbPrincipal, execution: EbJobExecution, result: JsonObject): Promise<JsonObject> {
  const resultDigest = inputDigest(result);
  const job = await validateExecution(tx, principal, execution);
  const resultRef = uuidv7();
  await tx.sql.run("INSERT INTO eb_job_results(result_ref,job_id,execution_body,result_body,result_digest,submitted_by) VALUES(?,?,?,?,?,?)", resultRef, job.job_id, JSON.stringify(execution), JSON.stringify(result), resultDigest, principal.id);
  await transactionStore(tx).transitionWorkRun(execution.fence.runId, execution.fence.generation, principal.id, "completed", { engagement_id: principal.engagementId });
  await tx.sql.run("UPDATE eb_jobs SET status='completed',result_ref=?,active_run_ref=NULL WHERE job_id=? AND active_run_ref=?", resultRef, job.job_id, execution.fence.runId);
  const item = await transactionStore(tx).get(job.work_item_id);
  await transactionStore(tx).compareAndSet(job.work_item_id, Number(item!.version), { status: "completed" }, "L2");
  return { jobId: job.job_id, resultRef, resultDigest, result };
}
/** 恢复专用结果提交只消费已经验签的历史来源，不恢复旧租约或目标权限。 */
export async function commitRecoveredJobResult(tx: EbTransaction, principal: EbPrincipal, fence: EbFence, result: JsonObject): Promise<JsonObject> {
  const { run, runBody, attemptBody } = await historicalExecution(tx.sql, principal.engagementId, fence);
  const job = await tx.sql.get<JobRow>("SELECT * FROM eb_jobs WHERE work_item_id=? AND engagement_id=?", fence.workItemId, principal.engagementId);
  if (!job || job.active_run_ref !== fence.runId || run.generation !== fence.generation || runBody.attempt_ref !== fence.attemptId || job.status === "completed" || ["completed", "failed", "cancelled", "lost"].includes(run.status)) throw new DomainError("stale_version", "恢复报告不能替换当前任务或已终结执行");
  if (job.kind === "planner" && JSON.parse(job.input_body).version === "eb.planner.job-input/1") throw new DomainError("authorization_error", "正式规划任务不能使用恢复结果旁路");
  const execution = { jobId: job.job_id, workItemId: job.work_item_id, fence, input: JSON.parse(job.input_body) };
  const resultRef = uuidv7(), resultDigest = inputDigest(result), now = await tx.sql.now();
  await tx.sql.run("INSERT INTO eb_job_results(result_ref,job_id,execution_body,result_body,result_digest,submitted_by) VALUES(?,?,?,?,?,?)", resultRef, job.job_id, JSON.stringify(execution), JSON.stringify(result), resultDigest, principal.id);
  const changed = await tx.sql.run("UPDATE work_runs SET status='completed',body=?,updated_at=? WHERE run_id=? AND generation=? AND status=?", JSON.stringify({ ...runBody, status: "completed", ended_at: now }), now, fence.runId, fence.generation, run.status);
  if (changed.changes !== 1) throw new DomainError("stale_version", "恢复结果执行 CAS 失败");
  await tx.sql.run("UPDATE attempts SET status='completed',body=?,updated_at=? WHERE attempt_id=? AND generation=?", JSON.stringify({ ...attemptBody, status: "completed", ended_at: now }), now, fence.attemptId, fence.generation);
  await tx.sql.run("UPDATE eb_jobs SET status='completed',result_ref=?,active_run_ref=NULL WHERE job_id=? AND active_run_ref=?", resultRef, job.job_id, fence.runId);
  const item = await transactionStore(tx).get(job.work_item_id);
  await transactionStore(tx).compareAndSet(job.work_item_id, Number(item!.version), { status: "completed" }, "L2");
  return { jobId: job.job_id, resultRef, resultDigest, result };
}
export async function commitJob(tx: EbTransaction, principal: EbPrincipal, request: EbJobCommitRequest): Promise<JsonObject> {
  const job = await readCurrentJob(tx.sql, request.execution.jobId);
  if (job.kind === "review" && JSON.parse(job.input_body).version === "eb.reviewer.execution/1") throw new DomainError("authorization_error", "Reviewer 结果必须通过 eb.review.execution.result 提交");
  if (job.kind === "planner" && JSON.parse(job.input_body).version === "eb.planner.job-input/1") throw new DomainError("authorization_error", "正式规划结果只能由原子决定提交");
  const prior = await priorRequest(tx, principal, "eb.job.commit", request);
  if (prior) return prior;
  return rememberRequest(tx, principal, "eb.job.commit", request, await commitJobResult(tx, principal, request.execution, request.result));
}
export async function queryJob(tx: EbTransaction, principal: EbPrincipal, jobId: string): Promise<JsonObject> {
  const job = await readCurrentJob(tx.sql, jobId);
  if (job.engagement_id !== principal.engagementId) throw new DomainError("authorization_error", "任务不属于当前项目");
  const result = job.result_ref ? await tx.sql.get<{ result_body: string; result_digest: string }>("SELECT result_body,result_digest FROM eb_job_results WHERE result_ref=? AND job_id=?", job.result_ref, jobId) : undefined;
  const binding = await tx.sql.get<{ plan_revision: string; authorization_ref: string; approval_body: string; rates_body: string; deadline_at: string }>("SELECT * FROM eb_provider_job_bindings WHERE job_id=? AND engagement_id=?", jobId, principal.engagementId);
  const run = job.active_run_ref ? await tx.sql.get<{ run_id: string; owner_host: string; generation: number; body: string }>("SELECT run_id,owner_host,generation,body FROM work_runs WHERE run_id=? AND engagement_id=?", job.active_run_ref, principal.engagementId) : undefined;
  const runBody = run ? JSON.parse(run.body) : undefined;
  const providerBinding = binding ? { planRevision: binding.plan_revision, processingAuthorizationRef: binding.authorization_ref, approval: JSON.parse(binding.approval_body) as JsonObject, rates: JSON.parse(binding.rates_body) as JsonObject, deadlineAt: binding.deadline_at } : undefined;
  const fence = run ? { workItemId: job.work_item_id, runId: String(run.run_id), attemptId: String(runBody.attempt_ref), generation: Number(run.generation), owner: run.owner_host, managerEpoch: Number(runBody.eb_manager_epoch) } : undefined;
  return { jobId, workItemId: job.work_item_id, status: job.status, ...(providerBinding ? { providerBinding } : {}), ...(fence ? { fence } : {}), ...(result ? { resultRef: job.result_ref!, resultDigest: result.result_digest, result: JSON.parse(result.result_body) as JsonValue } : {}) };
}
/** 所有领取入口都经过此处，包括既有 work.claim/reclaim。 */
export async function prepareJobClaim(sql: AuthoritySqlDriver, workItemId: string, hostId: string, runId: string, store: AuthorityStore): Promise<{ job: JobRow; managerEpoch: number; recoveryIncarnation: string; supervisorIncarnation: string } | undefined> {
  const job = await sql.get<JobRow>("SELECT * FROM eb_jobs WHERE work_item_id=?", workItemId);
  if (!job) return undefined;
  const control = await requireNewExecution(sql, job.engagement_id, hostId);
  if (job.status === "completed" || inputDigest(JSON.parse(job.input_body)) !== job.input_digest) throw new DomainError("stale_version", "任务已完成或冻结输入不符");
  if (job.status === "cancelled") throw new DomainError("conflict", "已取消任务不能重新领取");
  if (job.status === "deferred_queued" || job.hold_reason === "capacity_deferred") throw new DomainError("conflict", "被并发容量推迟的分派尚未就绪（hold_reason=capacity_deferred）");
  if (job.next_attempt_at && job.next_attempt_at > await sql.now()) throw new DomainError("conflict", "任务尚未到重试时间");
  if (job.kind === "planner" && JSON.parse(job.input_body).version === "eb.planner.job-input/1") {
    if (job.active_run_ref) throw new DomainError("stale_version", "正式规划任务不能重新领取旧执行");
    const rowTenantId = (job as JobRow & { tenant_id?: string }).tenant_id;
    const principal: EbPrincipal = { role: "host", id: hostId, engagementId: job.engagement_id, ...(typeof rowTenantId === "string" && rowTenantId ? { tenantId: rowTenantId } : {}) };
    await validateJobProcessingBinding(await createEbTransaction(sql, principal, "eb.job.claim", store), principal, job);
  }
  if (job.active_run_ref) {
    const workbenchRow = await sql.get<{ body: string }>("SELECT body FROM records WHERE id=?", job.engagement_id);
    const workbenchValue = workbenchRow ? (JSON.parse(workbenchRow.body) as { eb_workbench?: unknown }).eb_workbench : undefined;
    const workbench = workbenchValue !== null && typeof workbenchValue === "object" ? { id: job.engagement_id } : undefined;
    if (workbench && await sql.get("SELECT effect_id FROM eb_runtime_effects WHERE run_id=? AND kind='stop'", job.active_run_ref)) throw new DomainError("stale_version", "已停止的原执行不能恢复或重新领取");
    const active = await sql.get<{ status: string; lease_expires_at: string }>("SELECT status,lease_expires_at FROM work_runs WHERE run_id=?", job.active_run_ref);
    if (active && !["completed", "failed", "cancelled", "lost"].includes(active.status) && active.lease_expires_at <= await sql.now()) await requireReclaimCleanup(sql, job.active_run_ref);
    if (active && (!["failed", "cancelled"].includes(active.status) && job.active_run_ref !== runId || active.status === "completed" || active.status === "lost")) throw new DomainError("conflict", "当前任务只能接管未终结的原执行");
  }
  if (isTargetAssignmentJobKind(job.kind)) await validateSolverJob(sql, job);
  else await validateProcessingBinding(sql, job, hostId);
  return { job, managerEpoch: control.manager_epoch, recoveryIncarnation: control.recovery_incarnation, supervisorIncarnation: control.supervisor_incarnation };
}
function isHostInProcessCandidateJob(job: JobRow): boolean {
  if (job.kind !== "planner" && job.kind !== "review") return false;
  const input = JSON.parse(job.input_body) as JsonObject;
  return typeof input.candidateId === "string"
    && typeof input.consumerKind === "string"
    && typeof input.intakeSequence === "number"
    && typeof input.policyRevision === "string";
}
function isModelAuditBoardJob(job: JobRow): boolean {
  if (job.kind !== "board") return false;
  try {
    const input = JSON.parse(job.input_body) as JsonObject;
    const obs = input.observation;
    return Boolean(
      obs
      && typeof obs === "object"
      && !Array.isArray(obs)
      && (obs as JsonObject).phase === "model_audit",
    );
  } catch {
    return false;
  }
}
export async function finishJobClaim(sql: AuthoritySqlDriver, job: JobRow, runId: string): Promise<void> {
  await requireNewExecution(sql, job.engagement_id);
  await bindJobRun(sql, job.job_id, runId);
  const assignment = isTargetAssignmentJobKind(job.kind) ? await validateSolverJob(sql, job) : undefined;
  const control = await requireNewExecution(sql, job.engagement_id, undefined, isTargetAssignmentJobKind(job.kind));
  // 启动门关闭时的行政处理、宿主进程内候选消费作业与宿主机直通 board 作业无物理 Worker，不写 launch effect；
  // 具备批准 Provider 绑定的 model_audit 作业经 WorkerChannel + inherit_readonly 运行，必须写持久 launch effect。
  const isHostDirectBoardJob = job.kind === "board"
    && !(isModelAuditBoardJob(job) && Boolean(await sql.get("SELECT job_id FROM eb_provider_job_bindings WHERE engagement_id=? AND job_id=?", job.engagement_id, job.job_id)));
  if (control.launch_gate !== "open" || isHostInProcessCandidateJob(job) || isHostDirectBoardJob) return;
  const run = await sql.get<{ generation: number; owner_host: string; body: string }>("SELECT * FROM work_runs WHERE run_id=?", runId);
  const body = JSON.parse(run!.body);
  await insertEffect(sql, { effectId: uuidv7(), engagementId: job.engagement_id, assignmentId: assignment?.assignment_id ?? null, fence: { workItemId: job.work_item_id, runId, attemptId: body.attempt_ref, generation: run!.generation, owner: run!.owner_host, managerEpoch: control.manager_epoch }, kind: "launch", revision: control.revision, identity: { state: "unbound" }, idempotencyKey: `launch:${body.attempt_ref}` });
}
export async function authorizeProcessingRead(tx: EbTransaction, principal: EbPrincipal, execution: EbJobExecution, sourceRef: string): Promise<JsonObject> {
  const job = await validateExecution(tx, principal, execution);
  const binding = await tx.sql.get<{ authorization_ref: string }>("SELECT authorization_ref FROM eb_processing_bindings WHERE job_id=?", job.job_id);
  if (!binding) throw new DomainError("authorization_error", "目标执行不能使用行政读取权限");
  const row = await tx.sql.get<{ body: string; source_hashes: string }>("SELECT body,source_hashes FROM eb_processing_authorizations WHERE authorization_ref=? AND engagement_id=?", binding.authorization_ref, principal.engagementId);
  const authorization = row ? JSON.parse(row.body) as { sourceRefs: string[] } : undefined;
  if (!authorization?.sourceRefs.includes(sourceRef)) throw new DomainError("authorization_error", "来源不在当前行政处理批准集合中");
  const source = await requireProcessingSource(tx.sql, principal.engagementId, sourceRef);
  const hashes = JSON.parse(row!.source_hashes) as JsonObject;
  if (hashes[sourceRef] !== source.content_hash) throw new DomainError("stale_version", "来源正文摘要与批准时不符");
  return source;
}
