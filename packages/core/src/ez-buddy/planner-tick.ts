import type { EbPlannerTickRequest, EbProcessingAuthorizeRequest, EbPrincipal, JsonObject, PlannerSnapshotBudget, PlannerSnapshotHeader, PlannerTickHoldReason } from "@taric/schemas";
import { isTargetAssignmentJobKind } from "./job-kinds.js";
import { uuidv7 } from "../identity.js";
import { validateContract, ContractValidationError as DomainError } from "../validation.js";
import type { EbTransaction } from "./transaction.js";
import { transactionStore } from "./transaction.js";
import type { EbControlRow, EzBuddyConfiguration } from "./types.js";
import { priorRequest, rememberRequest, assertActiveEngagement, type JobRow } from "./processing-authorization.js";
import { countOccupiedSolverJobs, promoteDeferredSolverJobs } from "./planner-capacity.js";
import { plannerSnapshot, plannerAuthorizationContext, plannerBudgetItems, validateAdvisoryBrief } from "./planner-snapshot.js";
import { productEngagement } from "./engagement.js";
import { queryPlan, queryScope } from "./engagement-scope.js";
import { enqueueJob, inputDigest } from "./jobs.js";
import { requireReclaimCleanup } from "./effects.js";
import { autoDeferExhaustedLeads } from "./leads.js";
import { retireCancelledAssignment } from "./finding-candidates.js";

/** 调度周期和调度租约共用产品常量，不替代执行 Fence。 */
export const PLANNER_TICK_INTERVAL_MS = 30000;
type Schedule = { engagement_id: string; owner_host: string; manager_epoch: number; recovery_incarnation: string; execution_generation: number; lease_until: string; next_tick_at: string; pending_job_id: string | null; last_tick_id: string | null; revision: number };
type Semantic = { semantic_digest: string; snapshot_id: string; snapshot_digest: string; job_id: string };
type Retry = { root_job_id: string; successor_job_id: string | null; retry_ordinal: number; failed_at: string; next_attempt_at: string };

/** 运行时仅阻断真实风险事实；恢复盘点的健康活动执行不是全局停机条件。 */
export async function unresolvedExecution(
  tx: EbTransaction,
  engagementId: string,
  control: EbControlRow,
  now: string,
  options?: { allowSiblingStopping?: boolean; selfRunId?: string | null },
): Promise<boolean> {
  const sql = tx.sql;
  const allowSiblingStopping = options?.allowSiblingStopping === true;
  const selfRunId = options?.selfRunId ?? "";
  // 已隔离（unknown）的 Provider 请求只在实时风险仍存续时阻断：运行行缺失、运行未终态、或缺少同 (run, attempt) 的 stop=applied
  // 物理停止证明（与下方 effect 判定同一证明口径）。终态运行且停止证明已满足的 unknown 请求对 tick 已收敛，
  // 否则一次 Solver/Planner 流中断（执行准入已经关闭）会把 Planner 永久钉在 unresolved_execution hold。
  if (await sql.get(
    `SELECT 1 FROM eb_provider_requests p LEFT JOIN work_runs w ON w.run_id=p.run_id
     WHERE p.engagement_id=? AND p.status='unknown'
       AND (w.run_id IS NULL OR w.status NOT IN ('completed','failed','cancelled','lost')
         OR NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=p.run_id AND s.attempt_id=p.attempt_id AND s.kind='stop' AND s.status='applied'))
     LIMIT 1`,
    engagementId,
  )) return true;
  if (await sql.get("SELECT 1 FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status='unknown' LIMIT 1", engagementId)) return true;
  // 当同一 (run_id, attempt_id) 已取得 stop=applied 物理停止证明且 run 已终态时，过期的 launch=applying 不再视为未决执行（P0-2）。
  // 在流式并发 Planner 在途续租/启动（allowSiblingStopping=true）期间，同宿主同代际且租约未过期的兄弟 Solver/Reviewer 正常 100ms 停容器过渡
  // （kind='stop' 且 status IN ('requested','applying') 未过期）不得误杀正在调用模型的 Planner（防止制造 unknown provider 死锁）；
  // eb.planner.tick 与非 hold 的 eb.planner.commit 仍保持 allowSiblingStopping=false 全严格校验；
  // eb.planner.commit 提交 hold 时允许兄弟任务处于正常停止收尾态（不修改业务状态）。
  const effectSql = allowSiblingStopping
    ? `SELECT 1 FROM eb_runtime_effects e JOIN work_runs w ON w.run_id=e.run_id
       WHERE e.engagement_id=? AND (
         e.status='unknown'
         OR (e.kind='stop' AND e.status<>'applied' AND NOT (
           e.run_id<>? AND e.status IN ('requested','applying')
           AND (e.status='requested' OR e.claim_expires_at>?)
           AND w.owner_host=? AND CAST(${sql.jsonValue("w.body", "eb_manager_epoch")} AS BIGINT)=?
           AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at>?
         ))
         OR (e.status='applying' AND e.claim_expires_at<=? AND NOT (
           e.kind='launch' AND w.status IN ('completed','failed','cancelled','lost')
           AND EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied')
         ))
         OR (e.kind='launch' AND w.status IN ('completed','failed','cancelled','lost')
           AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied')
           AND NOT (
             e.run_id<>? AND w.status IN ('completed','failed','cancelled')
             AND w.owner_host=? AND CAST(${sql.jsonValue("w.body", "eb_manager_epoch")} AS BIGINT)=?
             AND w.lease_expires_at IS NOT NULL AND w.lease_expires_at>?
             AND (
               w.status='completed'
               OR EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status IN ('requested','applying') AND (s.status='requested' OR s.claim_expires_at>?))
             )
           )
         )
       ) LIMIT 1`
    : "SELECT 1 FROM eb_runtime_effects e JOIN work_runs w ON w.run_id=e.run_id WHERE e.engagement_id=? AND (e.status='unknown' OR (e.kind='stop' AND e.status<>'applied') OR (e.status='applying' AND e.claim_expires_at<=? AND NOT (e.kind='launch' AND w.status IN ('completed','failed','cancelled','lost') AND EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied'))) OR (e.kind='launch' AND w.status IN ('completed','failed','cancelled','lost') AND NOT EXISTS (SELECT 1 FROM eb_runtime_effects s WHERE s.run_id=e.run_id AND s.attempt_id=e.attempt_id AND s.kind='stop' AND s.status='applied'))) LIMIT 1";
  const hasBadEffect = allowSiblingStopping
    ? await sql.get(effectSql, engagementId, selfRunId, now, control.owner_host, control.manager_epoch, now, now, selfRunId, control.owner_host, control.manager_epoch, now, now)
    : await sql.get(effectSql, engagementId, now);
  if (hasBadEffect) return true;
  const authorizedActions = await sql.all<{ body: string }>("SELECT a.body FROM action_intents a JOIN work_runs w ON w.run_id=a.run_id WHERE w.engagement_id=? AND a.status='authorized'", engagementId);
  if (authorizedActions.some(action => {
    const deadline = (JSON.parse(action.body) as { tool_binding?: { permit?: { reservation?: { deadlineAt?: unknown } } } }).tool_binding?.permit?.reservation?.deadlineAt;
    return deadline === undefined || deadline === null || typeof deadline !== "string" || deadline <= now;
  })) return true;
  if (await sql.get("SELECT 1 FROM eb_provider_requests WHERE engagement_id=? AND status='begun' AND deadline_at<=? LIMIT 1", engagementId, now)) return true;
  const runs = await sql.all<{ run_id: string; status: string; lease_expires_at: string | null; owner_host: string; generation: number; body: string }>("SELECT * FROM work_runs WHERE engagement_id=? AND (status NOT IN ('completed','failed','cancelled') OR EXISTS (SELECT 1 FROM eb_provider_requests p WHERE p.run_id=work_runs.run_id AND p.status='begun'))", engagementId);
  for (const run of runs) {
    const body = JSON.parse(run.body);
    if (run.status === "lost") {
      if (await sql.get("SELECT 1 FROM eb_provider_requests WHERE run_id=? AND status='begun' LIMIT 1", run.run_id)) return true;
      try { await requireReclaimCleanup(sql, run.run_id); }
      catch (error) { if (error instanceof DomainError && error.code === "conflict") return true; throw error; }
      continue;
    }
    if (["unknown", "completed", "failed", "cancelled"].includes(run.status) || !run.lease_expires_at || run.lease_expires_at <= now || run.owner_host !== control.owner_host || body.eb_manager_epoch !== control.manager_epoch || body.eb_recovery_incarnation !== control.recovery_incarnation) return true;
    const attempt = await sql.get<{ generation: number; status: string; lease_expires_at: string; owner_host: string; body: string }>("SELECT * FROM attempts WHERE attempt_id=? AND run_id=?", body.attempt_ref, run.run_id);
    if (!attempt || attempt.generation !== run.generation || attempt.lease_expires_at !== run.lease_expires_at || attempt.owner_host !== run.owner_host || !["claimed", "running", "checkpointed", "blocked"].includes(attempt.status)) return true;
  }
  return false;
}

export async function plannerTick(tx: EbTransaction, principal: EbPrincipal, request: EbPlannerTickRequest, config: EzBuddyConfiguration): Promise<JsonObject> {
  validateContract("ebPlannerTickRequest", request);
  if (request.advisoryBrief !== undefined) validateAdvisoryBrief(request.advisoryBrief);
  if (principal.role !== "host" || principal.engagementId !== request.engagementId) throw new DomainError("authorization_error", "Planner tick 只允许同项目批准主机");
  const control = await tx.sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", principal.engagementId);
  if (!control || control.owner_host !== principal.id) throw new DomainError("authorization_error", "Planner tick 不属于当前监管主机");
  const prior = await priorRequest(tx, principal, "eb.planner.tick", request);
  if (prior) { tx.auditSuppressed = true; return prior; }
  if (request.managerEpoch !== control.manager_epoch || request.recoveryIncarnation !== control.recovery_incarnation || request.executionGeneration !== control.execution_generation) throw new DomainError("stale_version", "Planner tick 控制代际已过期");
  const now = await tx.sql.now(), later = new Date(Date.parse(now) + PLANNER_TICK_INTERVAL_MS).toISOString();
  // 所有内部准入读取同一个 Authority 时间，原始驱动不被修改。
  tx.sql = new Proxy(tx.sql, { get(target, property) { if (property === "now") return async () => now; const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value; } });
  let state = await tx.sql.get<Schedule>("SELECT * FROM eb_planner_schedule WHERE engagement_id=?", principal.engagementId);
  const sameIdentity = state?.owner_host === principal.id && state.manager_epoch === control.manager_epoch && state.recovery_incarnation === control.recovery_incarnation && state.execution_generation === control.execution_generation;
  let due = !state || !sameIdentity || now >= state.next_tick_at;
  let evaluated = false;
  const tickId = uuidv7();
  const finish = async (outcome: JsonObject): Promise<JsonObject> => {
    const nextTickAt = evaluated ? later : state?.next_tick_at ?? now;
    const leaseUntil = evaluated ? later : state?.lease_until ?? now;
    const result = { version: "eb.planner.tick/1", engagementId: principal.engagementId, tickId, evaluatedAt: now, nextTickAt, leaseUntil, managerEpoch: control.manager_epoch, recoveryIncarnation: control.recovery_incarnation, executionGeneration: control.execution_generation, ...outcome };
    validateContract("ebPlannerTickResult", result);
    if (!state) {
      await tx.sql.run("INSERT INTO eb_planner_schedule(engagement_id,owner_host,manager_epoch,recovery_incarnation,execution_generation,lease_until,next_tick_at,pending_job_id,last_tick_id,revision) VALUES(?,?,?,?,?,?,?,?,?,0)", principal.engagementId, principal.id, control.manager_epoch, control.recovery_incarnation, control.execution_generation, leaseUntil, nextTickAt, null, tickId);
    } else {
      const changed = await tx.sql.run("UPDATE eb_planner_schedule SET lease_until=?,next_tick_at=?,last_tick_id=?,revision=revision+1 WHERE engagement_id=? AND revision=?", leaseUntil, nextTickAt, tickId, principal.engagementId, state.revision);
      if (changed.changes !== 1) throw new DomainError("conflict", "Planner tick 回执状态并发冲突");
    }
    return rememberRequest(tx, principal, "eb.planner.tick", request, result);
  };
  const hold = (reason: PlannerTickHoldReason) => finish({ outcome: "hold", reason });
  const earlyHold = async (reason: PlannerTickHoldReason) => {
    // 未到期和未获得租约的请求只存回执；到期准入评估推进一次时刻。
    if (due && (!state || !sameIdentity || now >= state.lease_until)) evaluated = true;
    return hold(reason);
  };
  const existing = async (semantic: Semantic): Promise<JsonObject> => {
    const job = await tx.sql.get<JobRow>("SELECT * FROM eb_jobs WHERE job_id=? AND engagement_id=?", semantic.job_id, principal.engagementId);
    if (!job || job.kind !== "planner" || !["queued", "running", "completed"].includes(job.status)) throw new DomainError("conflict", "Planner 语义索引缺少真实任务");
    return finish({ outcome: "existing", semanticDigest: semantic.semantic_digest, snapshotId: semantic.snapshot_id, snapshotDigest: semantic.snapshot_digest, jobId: job.job_id, workItemId: job.work_item_id, jobState: job.status });
  };
  const failPending = async (job: JobRow, semantic: Semantic): Promise<JsonObject | null> => {
    const run = await tx.sql.get<{ status: string }>("SELECT status FROM work_runs WHERE run_id=?", job.active_run_ref);
    const stop = await tx.sql.get<{ status: string }>(`SELECT e.status FROM eb_runtime_effects e JOIN work_runs w ON e.run_id=w.run_id AND e.attempt_id=${tx.sql.jsonValue("w.body", "attempt_ref")} WHERE e.engagement_id=? AND e.run_id=? AND e.kind='stop'`, principal.engagementId, job.active_run_ref);
    const providers = await tx.sql.all<{ status: string }>("SELECT status FROM eb_provider_requests WHERE job_id=?", job.job_id);
    // Provider 为 error、已隔离的 unknown（本分支已断言运行终态且 stop=applied，流中断的请求不会再结算）或已落盘宿主核验的
    // output_invalid 观察且全部终态结算（无 begun）时允许释放 pending_job_id 进入既有 1 次重试（P0-1）；
    // 仍未结算时经 earlyHold 推进 nextTickAt 防 0ms 热循环（P0-3）。
    let retryableProgress: { progress_id: string; reason: string | null; stage: string | null } | undefined;
    if (providers.some(provider => provider.status === "completed")) {
      const progressRows = await tx.sql.all<{ progress_id: string; receipt_body: string }>("SELECT progress_id,receipt_body FROM eb_planner_progress WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
      for (const row of progressRows) {
        const observation = (JSON.parse(row.receipt_body) as { observation?: { reason?: string; stage?: string } }).observation;
        if (observation?.reason === "output_invalid" || observation?.reason === "interrupted" && observation.stage === "commit") {
          retryableProgress = { progress_id: row.progress_id, reason: observation.reason ?? null, stage: observation.stage ?? null };
          break;
        }
      }
    }
    const settledFailure = providers.length > 0 && (
      providers.every(provider => provider.status === "error" || provider.status === "unknown")
      || Boolean(retryableProgress) && providers.every(provider => provider.status === "error" || provider.status === "unknown" || provider.status === "completed")
    );
    if (!run || !["failed", "cancelled", "lost"].includes(run.status) || stop?.status !== "applied" || providers.length !== 0 && !settledFailure) return earlyHold("unresolved_execution");
    // 流式并发规划优化：若原规划因并发 Solver/Review 推进 controlRevision 导致 commit 阶段 CAS 失配（已实证非模型故障），
    // 立即释放 pending_job_id 并允许立刻基于最新快照重规划（零 30 秒空等，不误消耗模型错误重试额度）。
    const jobInput = JSON.parse(job.input_body) as { controlRevision?: number };
    const isBenignCasDrift = retryableProgress?.reason === "interrupted"
      && retryableProgress?.stage === "commit"
      && typeof jobInput.controlRevision === "number"
      && control.revision !== jobInput.controlRevision;
    if (isBenignCasDrift) {
      await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=? WHERE job_id=? AND status<>'completed'", now, job.job_id);
      await tx.sql.run("UPDATE eb_planner_schedule SET pending_job_id=NULL,next_tick_at=?,lease_until=? WHERE engagement_id=? AND revision=?", now, now, principal.engagementId, state!.revision);
      state!.pending_job_id = null;
      state!.next_tick_at = now;
      state!.lease_until = now;
      // 继续在本次 tick 直接基于新控制修订重算快照与派发（若并发已满则由后续 capacity_full 拦截）。
      return null;
    }
    const used = await tx.sql.get<Retry>("SELECT root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at FROM eb_planner_retries WHERE engagement_id=? AND successor_job_id=?", principal.engagementId, job.job_id);
    const due = new Date(Date.parse(now) + PLANNER_TICK_INTERVAL_MS).toISOString();
    await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL,next_attempt_at=? WHERE job_id=? AND status<>'completed'", due, job.job_id);
    if (used) {
      await tx.sql.run("UPDATE eb_planner_schedule SET pending_job_id=NULL,next_tick_at=? WHERE engagement_id=? AND revision=?", due, principal.engagementId, state!.revision);
      state!.pending_job_id = null;
      state!.next_tick_at = due;
      return hold("retry_exhausted");
    }
    await tx.sql.run("INSERT INTO eb_planner_retries(engagement_id,root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at) VALUES(?,?,NULL,1,?,?) ON CONFLICT(engagement_id,root_job_id) DO UPDATE SET failed_at=excluded.failed_at,next_attempt_at=excluded.next_attempt_at", principal.engagementId, job.job_id, now, due);
    await tx.sql.run("UPDATE eb_planner_schedule SET pending_job_id=NULL,next_tick_at=? WHERE engagement_id=? AND revision=?", due, principal.engagementId, state!.revision);
    state!.pending_job_id = null;
    state!.next_tick_at = due;
    return hold("not_due");
  };
  await assertActiveEngagement(tx.sql, principal.engagementId);
  const product = await productEngagement(transactionStore(tx), tx.sql, principal.engagementId);
  if (product.status === "paused") return earlyHold("paused");
  if (control.launch_gate !== "open" || product.status !== "running") return earlyHold("not_ready");
  const plan = await queryPlan(tx, principal.engagementId), scope = await queryScope(tx, principal.engagementId);
  if (!plan.autoDispatch) return earlyHold("auto_dispatch_disabled");
  if (now < scope.validFrom || !scope.validUntil || now >= scope.validUntil) return earlyHold("scope_window");
  const stored = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, request.processingAuthorizationRef);
  if (!stored) throw new DomainError("authorization_error", "Planner 授权不属于当前项目");
  const authorization = JSON.parse(stored.body) as EbProcessingAuthorizeRequest;
  if (authorization.policyDigest !== request.policyDigest) throw new DomainError("authorization_error", "Planner 策略摘要不符");
  const solver = await tx.sql.get<{ body: string }>("SELECT body FROM eb_processing_authorizations WHERE engagement_id=? AND authorization_ref=?", principal.engagementId, authorization.plannerSnapshotPolicy?.solverProcessingAuthorizationRef ?? "");
  if (!solver) throw new DomainError("authorization_error", "Planner 缺少独立 Solver 授权");
  if (now >= authorization.expiresAt || now >= JSON.parse(solver.body).expiresAt || now >= plan.budgets.deadlineAt) return earlyHold("authorization_expired");
  const context = await plannerAuthorizationContext(tx, principal, request.processingAuthorizationRef, request.policyDigest);
  const jobs = await tx.sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=?", principal.engagementId);
  const budgets = (await plannerBudgetItems(tx, principal.engagementId, context, request.processingAuthorizationRef, jobs)).map(item => item.value as PlannerSnapshotBudget);
  if (budgets.some(item => item.overdrawn)) return earlyHold("budget_unavailable");
  const root = budgets.find(item => item.accountId === principal.engagementId)!, auth = budgets.find(item => item.accountId === `authorization:${request.processingAuthorizationRef}`)!;
  const budget = { tokens: 0, bytes: 0, costMicros: 0, currency: auth.limits.currency };
  for (const key of ["tokens", "bytes", "costMicros"] as const) budget[key] = Math.min(auth.limits[key], root.limits[key] - root.consumed[key] - root.reserved[key], auth.limits[key] - auth.consumed[key] - auth.reserved[key]);
  if ([budget.tokens, budget.bytes, budget.costMicros].some(value => !Number.isSafeInteger(value) || value <= 0)) return earlyHold("budget_unavailable");
  if (await unresolvedExecution(tx, principal.engagementId, control, now)) return earlyHold("unresolved_execution");
  if (state && !sameIdentity) {
    const changed = await tx.sql.run("UPDATE eb_planner_schedule SET owner_host=?,manager_epoch=?,recovery_incarnation=?,execution_generation=?,revision=revision+1 WHERE engagement_id=? AND revision=?", principal.id, control.manager_epoch, control.recovery_incarnation, control.execution_generation, principal.engagementId, state.revision);
    if (changed.changes !== 1) throw new DomainError("conflict", "Planner 调度身份接管并发冲突");
    state = (await tx.sql.get<Schedule>("SELECT * FROM eb_planner_schedule WHERE engagement_id=?", principal.engagementId))!;
  }
  if (state?.pending_job_id) {
    const job = jobs.find(job => job.job_id === state!.pending_job_id);
    const semantic = await tx.sql.get<Semantic>("SELECT * FROM eb_planner_semantics WHERE engagement_id=? AND job_id=?", principal.engagementId, state.pending_job_id);
    if (!job || !semantic) throw new DomainError("conflict", "Planner pending 任务或语义绑定损坏");
    if (job.status === "failed") {
      const handled = await failPending(job, semantic);
      if (handled !== null) return handled;
      due = true;
    } else if (["queued", "running"].includes(job.status)) {
      if (job.status === "running") {
        const run = await tx.sql.get<{ status: string }>("SELECT status FROM work_runs WHERE run_id=?", job.active_run_ref);
        if (run && ["failed", "cancelled", "lost"].includes(run.status)) {
          const handled = await failPending(job, semantic);
          if (handled !== null) return handled;
          due = true;
        } else {
          return existing(semantic);
        }
      } else {
        return existing(semantic);
      }
    } else {
      if (job.status !== "completed") throw new DomainError("conflict", "Planner pending 状态损坏");
      await tx.sql.run("UPDATE eb_planner_schedule SET pending_job_id=NULL WHERE engagement_id=? AND revision=?", principal.engagementId, state.revision);
      state.pending_job_id = null;
    }
  }
  await promoteDeferredSolverJobs(tx.sql, principal.engagementId, plan.concurrencyLimit, jobs);
  if (!due) return hold("not_due");
  if (state && sameIdentity && now < state.lease_until) return hold("lease_busy");
  if (!state) {
    await tx.sql.run("INSERT INTO eb_planner_schedule(engagement_id,owner_host,manager_epoch,recovery_incarnation,execution_generation,lease_until,next_tick_at,pending_job_id,last_tick_id,revision) VALUES(?,?,?,?,?,?,?,NULL,NULL,0)", principal.engagementId, principal.id, control.manager_epoch, control.recovery_incarnation, control.execution_generation, later, now);
  } else {
    const changed = await tx.sql.run("UPDATE eb_planner_schedule SET owner_host=?,manager_epoch=?,recovery_incarnation=?,execution_generation=?,lease_until=?,revision=revision+1 WHERE engagement_id=? AND revision=?", principal.id, control.manager_epoch, control.recovery_incarnation, control.execution_generation, later, principal.engagementId, state.revision);
    if (changed.changes !== 1) {
      state = await tx.sql.get<Schedule>("SELECT * FROM eb_planner_schedule WHERE engagement_id=?", principal.engagementId);
      const winner = state?.pending_job_id ? await tx.sql.get<Semantic>("SELECT * FROM eb_planner_semantics WHERE engagement_id=? AND job_id=?", principal.engagementId, state.pending_job_id) : undefined;
      return winner ? existing(winner) : hold("lease_busy");
    }
  }
  state = (await tx.sql.get<Schedule>("SELECT * FROM eb_planner_schedule WHERE engagement_id=?", principal.engagementId))!;
  evaluated = true;
  // Solver Run 已物理终止且从未提交结果时释放并发槽并关闭分派，交由新规划决定按权威事实重派。
  for (const job of jobs) {
    if (!isTargetAssignmentJobKind(job.kind) || job.status !== "running" || !job.active_run_ref) continue;
    const run = await tx.sql.get<{ status: string }>("SELECT status FROM work_runs WHERE run_id=?", job.active_run_ref);
    if (!run || !["failed", "cancelled", "lost"].includes(run.status)) continue;
    const changed = await tx.sql.run("UPDATE eb_jobs SET status='failed',active_run_ref=NULL WHERE job_id=? AND status='running'", job.job_id);
    if (changed.changes === 1) { job.status = "failed"; job.active_run_ref = null; }
    await tx.sql.run("UPDATE eb_assignments SET phase='cancelled',revision=revision+1 WHERE engagement_id=? AND job_id=? AND phase='executing'", principal.engagementId, job.job_id);
    const cancelled = await tx.sql.get<{ assignment_id: string }>("SELECT assignment_id FROM eb_assignments WHERE engagement_id=? AND job_id=?", principal.engagementId, job.job_id);
    if (cancelled) {
      await autoDeferExhaustedLeads(tx, principal, cancelled.assignment_id);
      await retireCancelledAssignment(tx, principal.engagementId, cancelled.assignment_id, `planner_tick_cleanup:${job.job_id}`);
    }
  }
  await promoteDeferredSolverJobs(tx.sql, principal.engagementId, plan.concurrencyLimit, jobs);
  const snapshot = await plannerSnapshot(tx, principal, { engagementId: principal.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: request.processingAuthorizationRef, policyDigest: request.policyDigest, limit: 200, ...(request.advisoryBrief !== undefined ? { advisoryBrief: request.advisoryBrief } : {}) }, config);
  const header = snapshot.header as unknown as PlannerSnapshotHeader;
  let retryRoot: string | null = null;
  const matched = await tx.sql.get<Semantic>("SELECT * FROM eb_planner_semantics WHERE engagement_id=? AND semantic_digest=?", principal.engagementId, header.semanticDigest);
  if (matched) {
    const matchedJob = await tx.sql.get<JobRow>("SELECT * FROM eb_jobs WHERE job_id=? AND engagement_id=?", matched.job_id, principal.engagementId);
    if (matchedJob?.status === "failed") {
      const used = await tx.sql.get<Retry>("SELECT root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at FROM eb_planner_retries WHERE engagement_id=? AND successor_job_id=?", principal.engagementId, matchedJob.job_id);
      if (used) return hold("retry_exhausted");
      const open = await tx.sql.get<Retry>("SELECT root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at FROM eb_planner_retries WHERE engagement_id=? AND root_job_id=? AND successor_job_id IS NULL", principal.engagementId, matchedJob.job_id);
      if (!open) return hold("retry_exhausted");
      if (now < open.next_attempt_at) return hold("not_due");
      retryRoot = open.root_job_id;
    } else return existing(matched);
  }
  // 未完成 Solver Job 与其存活 Run 按 Job 去重；审核完成的已停 Worker 不占新执行槽。
  const occupied = await countOccupiedSolverJobs(tx.sql, principal.engagementId, jobs);
  if (occupied >= plan.concurrencyLimit) return hold("capacity_full");
  const input = { version: "eb.planner.job-input/1", snapshotId: header.snapshotId, snapshotDigest: header.snapshotDigest, semanticDigest: header.semanticDigest, scopeRevision: header.scopeRevision, planRevision: header.planRevision, controlRevision: header.controlRevision, productRevision: header.productRevision, managerEpoch: header.managerEpoch, executionGeneration: header.executionGeneration, processingAuthorizationRef: request.processingAuthorizationRef, policyDigest: request.policyDigest, promptDigest: context.authorization.plannerSnapshotPolicy!.promptDigest, modelRef: context.authorization.plannerSnapshotPolicy!.modelRef, solverProcessingAuthorizationRef: context.authorization.plannerSnapshotPolicy!.solverProcessingAuthorizationRef, ...(context.authorization.plannerSnapshotPolicy!.modelProfileAuthorizations ? { modelProfileAuthorizations: context.authorization.plannerSnapshotPolicy!.modelProfileAuthorizations } : {}), deadlineAt: new Date(Math.min(...[plan.budgets.deadlineAt, scope.validUntil!, authorization.expiresAt, context.solver.expiresAt].map(Date.parse))).toISOString() };
  validateContract("plannerJobInput", input);
  const job = await enqueueJob(tx, principal, { engagementId: principal.engagementId, requestId: uuidv7(), kind: "planner", input, inputDigest: inputDigest(input), processingAuthorizationRef: request.processingAuthorizationRef, budget });
  await tx.sql.run("INSERT INTO eb_planner_semantics(engagement_id,semantic_digest,snapshot_id,snapshot_digest,job_id) VALUES(?,?,?,?,?) ON CONFLICT(engagement_id,semantic_digest) DO UPDATE SET snapshot_id=excluded.snapshot_id,snapshot_digest=excluded.snapshot_digest,job_id=excluded.job_id", principal.engagementId, header.semanticDigest, header.snapshotId, header.snapshotDigest, job.jobId);
  if (retryRoot) {
    const changed = await tx.sql.run("UPDATE eb_planner_retries SET successor_job_id=? WHERE engagement_id=? AND root_job_id=? AND successor_job_id IS NULL AND next_attempt_at<=?", job.jobId, principal.engagementId, retryRoot, now);
    if (changed.changes !== 1) throw new DomainError("conflict", "Planner 后继责任绑定 CAS 失败");
  }
  await tx.sql.run("UPDATE eb_planner_schedule SET pending_job_id=? WHERE engagement_id=? AND revision=?", job.jobId, principal.engagementId, state.revision);
  return finish({ outcome: "queued", semanticDigest: header.semanticDigest, snapshotId: header.snapshotId, snapshotDigest: header.snapshotDigest, jobId: job.jobId!, workItemId: job.workItemId! });
}
