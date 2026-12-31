import type { AuthoritySqlDriver } from "../sql-driver.js";
import type { JobRow } from "./processing-authorization.js";
import { isTargetAssignmentJobKind } from "./job-kinds.js";

/** 同项目已读Job与所有非终态Run按Solver Job去重；不赋予执行或恢复权限。 */
export async function countOccupiedSolverJobs(sql: AuthoritySqlDriver, engagementId: string, jobs: readonly JobRow[]): Promise<number> {
  // 被容量推迟（hold_reason=capacity_deferred）的 queued 作业不占槽位，与旧 deferred_queued 语义一致
  const occupied = new Set(jobs.filter(job => isTargetAssignmentJobKind(job.kind) && ["queued", "running"].includes(job.status) && job.hold_reason !== "capacity_deferred").map(job => job.job_id));
  for (const row of await sql.all<{ job_id: string }>("SELECT j.job_id FROM eb_jobs j JOIN work_runs w ON w.work_item_id=j.work_item_id WHERE j.engagement_id=? AND j.kind IN ('solver','retester') AND w.status NOT IN ('completed','failed','cancelled','lost')", engagementId)) occupied.add(row.job_id);
  return occupied.size;
}

/**
 * 并发槽位空闲时按 FIFO（job_id 升序）将被容量推迟（status='queued', hold_reason='capacity_deferred'）的 Solver/Retester 作业提升为可执行（清空 hold_reason），
 * 同步将对应 eb_assignments.phase 由 queued 转为 executing，严格不超卖 concurrencyLimit。
 */
export async function promoteDeferredSolverJobs(
  sql: AuthoritySqlDriver,
  engagementId: string,
  concurrencyLimit: number,
  jobs?: JobRow[],
): Promise<string[]> {
  if (!Number.isSafeInteger(concurrencyLimit) || concurrencyLimit <= 0) return [];
  if (jobs && !jobs.some(job => isTargetAssignmentJobKind(job.kind) && job.status === "queued" && job.hold_reason === "capacity_deferred" && job.active_run_ref === null)) return [];
  const currentJobs = jobs ?? await sql.all<JobRow>("SELECT * FROM eb_jobs WHERE engagement_id=?", engagementId);
  const occupied = await countOccupiedSolverJobs(sql, engagementId, currentJobs);
  const availableSlots = Math.max(0, concurrencyLimit - occupied);
  if (availableSlots === 0) return [];
  const deferred = await sql.all<{ job_id: string }>(
    "SELECT job_id FROM eb_jobs WHERE engagement_id=? AND kind IN ('solver','retester') AND status='queued' AND hold_reason='capacity_deferred' AND active_run_ref IS NULL ORDER BY job_id ASC LIMIT ?",
    engagementId,
    availableSlots,
  );
  const promoted: string[] = [];
  for (const row of deferred) {
    const updatedJob = await sql.run(
      "UPDATE eb_jobs SET hold_reason=NULL WHERE job_id=? AND engagement_id=? AND kind IN ('solver','retester') AND status='queued' AND hold_reason='capacity_deferred' AND active_run_ref IS NULL",
      row.job_id,
      engagementId,
    );
    if (updatedJob.changes !== 1) continue;
    await sql.run(
      "UPDATE eb_assignments SET phase='executing',revision=revision+1 WHERE engagement_id=? AND job_id=? AND phase='queued'",
      engagementId,
      row.job_id,
    );
    promoted.push(row.job_id);
    if (jobs) {
      const target = jobs.find(item => item.job_id === row.job_id);
      if (target) { target.status = "queued"; target.hold_reason = null; }
    }
  }
  return promoted;
}
