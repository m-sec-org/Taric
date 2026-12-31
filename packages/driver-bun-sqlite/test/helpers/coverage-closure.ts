import { uuidv7 } from "@taric/core";
import { createPlannerAssignment } from "./planner.js";

type F = Parameters<Parameters<typeof import("../../core/test/helpers/ez-buddy.mjs").withEbAuthority>[0]>[0];
type Workbench = Awaited<ReturnType<typeof import("./planner.js").preparePlannerWorkbench>>;

/**
 * 覆盖闭合夹具助手：封板要求每个非 tested / not_applicable 的覆盖单元，其最新覆盖分派都有有效残余处置（`coverage_incomplete:<cellId>`）。
 * 对从未分派的单元补一个“零报告、零产物”的 cancelled 分派（关联任务取消、不再绑定活动执行），并以空证据 + 限制说明处置，
 * 走的正是权威的零产物反死锁路径。`keepCellIds` 里的单元由夹具自己的分派负责覆盖，不在此处理。
 */
export async function closeCoverageGaps(f: F, p: Workbench, options: { keepCellIds?: readonly string[] } = {}): Promise<string[]> {
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const keep = new Set(options.keepCellIds ?? []);
  const coverage = await local.dispatch("eb.coverage.query", local.host, {
    engagementId: p.engagementId, scopeRevision: p.scope.scope.scopeRevision, planRevision: p.plan.plan.planRevision,
  }) as { bindings: Array<{ cellId: string; status: string }> };
  const covering = (await f.driver.all<{ assignment_id: string; task_manifest: string }>("SELECT assignment_id,task_manifest FROM eb_assignments WHERE engagement_id=? ORDER BY rowid DESC", p.engagementId))
    .map(assignment => ({ assignmentId: assignment.assignment_id, cells: ((JSON.parse(assignment.task_manifest) as { coverageCellRefs?: string[] }).coverageCellRefs ?? []) }));
  const closed: string[] = [];
  for (const cell of coverage.bindings) {
    if (cell.status === "tested" || cell.status === "not_applicable" || keep.has(cell.cellId)) continue;
    // 已有分派覆盖的单元由该夹具自己的流程负责处置；这里只补从未分派的单元
    if (covering.some(assignment => assignment.cells.includes(cell.cellId))) continue;
    const created = await createPlannerAssignment(f, p, p.projected.bindings.findIndex(binding => binding.cellId === cell.cellId));
    await f.driver.run("UPDATE eb_assignments SET phase='cancelled' WHERE assignment_id=?", created.assignmentId);
    await f.driver.run("UPDATE eb_jobs SET status='cancelled',hold_reason=NULL,active_run_ref=NULL WHERE job_id=?", created.jobId);
    const residual = await local.dispatch("eb.residual.query", local.host, { engagementId: p.engagementId, subjectId: created.assignmentId }) as { subjectRevision: string; kind: "action" | "terminal" };
    await local.dispatch("eb.residual.disposition", f.operator, {
      requestId: uuidv7(), expectedRevision: (await local.dispatch("eb.authority.query", local.host, { engagementId: p.engagementId })).revision,
      engagementId: p.engagementId, subjectId: created.assignmentId, subjectRevision: residual.subjectRevision, kind: residual.kind,
      evidenceRefs: [], reason: "占位分派未执行，保留限制供最终化披露。", limitations: ["该覆盖单元未执行，不代表新增测试结论。"],
      approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    });
    closed.push(cell.cellId);
  }
  return closed;
}
