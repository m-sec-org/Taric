import { operationContract } from "@taric/schemas";
import type { EbPrincipal, EbFence } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";
import type { EbControlRow } from "./types.js";

export type EbTransaction = {
  sql: AuthoritySqlDriver;
  assertFence(principal: EbPrincipal, fence: EbFence, inputDigest?: string): Promise<void>;
  engagementRevision(engagementId: string): Promise<number>;
};

/** 调用者必须是已通过真实 transport 授权的 Core 内部 handler。 */
export async function createEbTransaction(sql: AuthoritySqlDriver, principal: EbPrincipal, operation: string): Promise<EbTransaction> {
  const contract = operationContract(operation);
  if (!contract || !operation.startsWith("eb.") || !contract.roles.includes(principal.role)) throw new DomainError("authorization_error", "身份无权调用生命周期事务");
  const engagement = await sql.get<{ kind: string }>("SELECT kind FROM records WHERE id=? AND engagement_id=?", principal.engagementId, principal.engagementId);
  if (engagement?.kind !== "engagement") throw new DomainError("authorization_error", "项目归属不存在");
  return {
    sql,
    async engagementRevision(engagementId) {
      if (engagementId !== principal.engagementId) throw new DomainError("authorization_error", "事务不能跨项目读取修订");
      const control = await sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", engagementId);
      return control?.revision ?? 0;
    },
    async assertFence(actor, fence, inputDigest) {
      if (actor.role !== "host" || actor.role !== principal.role || actor.id !== principal.id || actor.engagementId !== principal.engagementId || fence.owner !== actor.id) throw new DomainError("authorization_error", "执行栅栏不属于当前主机");
      const control = await sql.get<EbControlRow>("SELECT * FROM eb_engagement_control WHERE engagement_id=?", actor.engagementId);
      if (!control || control.manager_epoch !== fence.managerEpoch) throw new DomainError("stale_version", "控制器 epoch 已过期");
      if (control.owner_host !== actor.id) throw new DomainError("authorization_error", "当前控制器属于其他主机");
      const run = await sql.get<{ engagement_id: string; work_item_id: string; generation: number; owner_host: string; owner_agent: string; status: string; lease_expires_at: string; body: string }>("SELECT * FROM work_runs WHERE run_id=?", fence.runId);
      const body = run ? JSON.parse(run.body) as Record<string, unknown> : undefined;
      if (!run || run.engagement_id !== actor.engagementId || run.work_item_id !== fence.workItemId || run.generation !== fence.generation || body?.attempt_ref !== fence.attemptId) throw new DomainError("stale_version", "WorkRun 或 Attempt 栅栏已过期");
      const now = await sql.now();
      const active = ["claimed", "running", "checkpointed", "blocked"];
      if (!Number.isSafeInteger(fence.generation) || !run.lease_expires_at || run.lease_expires_at <= now || !active.includes(run.status)) throw new DomainError("stale_version", "WorkRun 已结束或租约已过期");
      if (run.owner_host !== actor.id) throw new DomainError("authorization_error", "WorkRun 不属于当前主机");
      const attempt = await sql.get<{ run_id: string; generation: number; owner_host: string; owner_agent: string; status: string; lease_expires_at: string; engagement_id: string; work_item_id: string; body: string }>("SELECT * FROM attempts WHERE attempt_id=?", fence.attemptId);
      if (!attempt || attempt.run_id !== fence.runId || attempt.generation !== fence.generation || attempt.owner_host !== actor.id || attempt.engagement_id !== actor.engagementId || attempt.work_item_id !== fence.workItemId || attempt.owner_agent !== run.owner_agent || attempt.lease_expires_at !== run.lease_expires_at || !active.includes(attempt.status) || (JSON.parse(attempt.body) as Record<string, unknown>).task_session_ref !== body?.task_session_ref) throw new DomainError("stale_version", "Attempt 归属或代际已过期");
      if (inputDigest !== undefined) throw new DomainError("unsupported_capability", "Job 输入摘要核验尚未启用");
    },
  };
}
