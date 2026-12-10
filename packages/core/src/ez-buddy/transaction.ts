import { operationContract } from "@taric/schemas";
import type { EbPrincipal, EbFence, JsonObject } from "@taric/schemas";
import type { AuthoritySqlDriver } from "../sql-driver.js";
import { ContractValidationError as DomainError } from "../validation.js";
import { assertTenantBinding } from "./tenant.js";
import type { AuthorityStore } from "../store.js";
import { digest } from "./digest.js";
import type { JobRow } from "./processing-authorization.js";
import type { EbControlRow } from "./types.js";

export type EbTransaction = {
  sql: AuthoritySqlDriver;
  auditMetadata?: JsonObject;
  auditSuppressed?: boolean;
  assertFence(principal: EbPrincipal, fence: EbFence, inputDigest?: string): Promise<void>;
  engagementRevision(engagementId: string): Promise<number>;
};

const transactionStores = new WeakMap<EbTransaction, AuthorityStore>();
export function transactionStore(tx: EbTransaction): AuthorityStore {
  const store = transactionStores.get(tx);
  if (!store) throw new DomainError("conflict", "事务未绑定权威存储");
  return store;
}

/** 调用者必须是已通过真实 transport 授权的 Core 内部 handler。 */
export async function createEbTransaction(sql: AuthoritySqlDriver, principal: EbPrincipal, operation: string, store: AuthorityStore): Promise<EbTransaction> {
  const contract = operationContract(operation);
  if (!contract || !operation.startsWith("eb.") || !contract.roles.includes(principal.role)) throw new DomainError("authorization_error", "身份无权调用生命周期事务");
  const engagement = await sql.get<{ kind: string; body: string }>("SELECT kind,body FROM records WHERE id=? AND engagement_id=?", principal.engagementId, principal.engagementId);
  if (engagement?.kind !== "engagement") throw new DomainError("authorization_error", "项目归属不存在");
  await assertTenantBinding(sql, principal.engagementId, principal.tenantId);
  if (!new Set(["eb.engagement.archive", "eb.engagement.pause", "eb.engagement.resume", "eb.provider.settle", "eb.provider.unknown"]).has(operation) && operationContract(operation)?.mutates_authority && JSON.parse(engagement.body).status === "archived") throw new DomainError("conflict", "归档项目只读");
  const tx: EbTransaction = {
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
      if (body?.eb_manager_epoch !== undefined && (body.eb_manager_epoch !== fence.managerEpoch || body.eb_recovery_incarnation !== control.recovery_incarnation)) throw new DomainError("stale_version", "执行持久 epoch 或恢复 incarnation 已失效");
      const now = await sql.now();
      const active = ["claimed", "running", "checkpointed", "blocked"];
      if (!Number.isSafeInteger(fence.generation) || !run.lease_expires_at || run.lease_expires_at <= now || !active.includes(run.status)) throw new DomainError("stale_version", "WorkRun 已结束或租约已过期");
      if (run.owner_host !== actor.id) throw new DomainError("authorization_error", "WorkRun 不属于当前主机");
      const attempt = await sql.get<{ run_id: string; generation: number; owner_host: string; owner_agent: string; status: string; lease_expires_at: string; engagement_id: string; work_item_id: string; body: string }>("SELECT * FROM attempts WHERE attempt_id=?", fence.attemptId);
      if (!attempt || attempt.run_id !== fence.runId || attempt.generation !== fence.generation || attempt.owner_host !== actor.id || attempt.engagement_id !== actor.engagementId || attempt.work_item_id !== fence.workItemId || attempt.owner_agent !== run.owner_agent || attempt.lease_expires_at !== run.lease_expires_at || !active.includes(attempt.status) || (JSON.parse(attempt.body) as Record<string, unknown>).task_session_ref !== body?.task_session_ref) throw new DomainError("stale_version", "Attempt 归属或代际已过期");
      if (inputDigest !== undefined) {
        const job = await sql.get<JobRow>("SELECT * FROM eb_jobs WHERE work_item_id=? AND engagement_id=?", fence.workItemId, actor.engagementId);
        const item = await sql.get<{ body: string }>("SELECT body FROM records WHERE id=? AND engagement_id=? AND kind='work_item'", fence.workItemId, actor.engagementId);
        if (!job || !item || job.active_run_ref !== fence.runId || job.status === "completed" || job.input_digest !== inputDigest || digest(JSON.parse(job.input_body)) !== inputDigest || body?.eb_manager_epoch !== fence.managerEpoch) throw new DomainError("stale_version", "当前 Job、WorkItem 与冻结输入绑定不符");
      }
    },
  };
  transactionStores.set(tx, store);
  return tx;
}
