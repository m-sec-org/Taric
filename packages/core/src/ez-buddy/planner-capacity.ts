import type { AuthoritySqlDriver } from "../sql-driver.js";
import type { JobRow } from "./processing-authorization.js";

/** 同项目已读Job与所有非终态Run按Solver Job去重；不赋予执行或恢复权限。 */
export async function countOccupiedSolverJobs(sql: AuthoritySqlDriver, engagementId: string, jobs: readonly JobRow[]): Promise<number> {
  const occupied = new Set(jobs.filter(job => job.kind === "solver" && ["queued", "running"].includes(job.status)).map(job => job.job_id));
  for (const row of await sql.all<{ job_id: string }>("SELECT j.job_id FROM eb_jobs j JOIN work_runs w ON w.work_item_id=j.work_item_id WHERE j.engagement_id=? AND j.kind='solver' AND w.status NOT IN ('completed','failed','cancelled','lost')", engagementId)) occupied.add(row.job_id);
  return occupied.size;
}
