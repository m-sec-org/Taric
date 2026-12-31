import { expect, test } from "bun:test";
import { ackEbEffect, claimEbStop, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareDecisionFor, prepareQueuedDecision } from "./helpers/planner-decision.js";

const shard = (assetId: string, idx: number, overrides: Record<string, unknown> = {}) => ({
  assetScope: [assetId], directiveBrief: `分片 ${idx + 1}`, sourceRefs: [], predecessorAssignmentIds: [], priorEvidenceRefs: [], contextIds: [],
  budget: { tokens: 200, bytes: 2000, costMicros: 2000 }, ...overrides,
});
const groupBudget = (count: number) => ({ tokens: 200 * count, bytes: 2000 * count, costMicros: 2000 * count });
const batch = (assetId: string, count: number, overrides: Record<string, unknown> = {}) => ({
  // workGroupId 仍是 stop_work_group / 花名册的工作组标识；groupSlug 是 §7.15 新增的组级字段（分片默认花名 ${groupSlug}-${idx + 1}）
  kind: "dispatch_adaptive_batch", targets: [], reason: "工作组批量派发", workGroupId: "wg-sqli", groupSlug: "wg-sqli", directiveBrief: "对 SQLi 工作组做批量布尔对照验证",
  groupBudget: groupBudget(count), completionMode: "quorum_wake", shards: Array.from({ length: count }, (_, index) => shard(assetId, index)), ...overrides,
});

/** 每个场景独立项目：创建规划工作台并提交一次 dispatch_adaptive_batch，返回回执（或错误）与夹具。 */
async function commitBatch(f: any, options: { concurrencyLimit: number }, content: (assetId: string) => Record<string, unknown>) {
  const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: options.concurrencyLimit, assetCount: 1 });
  const assetId = String(p.assets.assets[0].assetId);
  const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", { content: content(assetId) }, queued);
  const result = await f.dispatch("eb.planner.commit", p.host, request).then(
    (value: any) => ({ ok: true as const, value }),
    (error: { code?: unknown; message?: unknown }) => ({ ok: false as const, error }),
  );
  return { p, assetId, request, result };
}

/** 推进到下一次规划到期（只向前拨时钟）并执行一次 tick，返回原始结果（hold 也返回）。 */
async function plannerTick(f: any, p: any, requestId: string) {
  const schedule = await f.driver.get("SELECT next_tick_at FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId);
  const due = Date.parse(schedule?.next_tick_at ?? "");
  if (Number.isFinite(due) && due > Date.parse(await f.driver.now())) f.setClock(new Date(due + 1000).toISOString());
  return tick(f, p, requestId);
}

async function tick(f: any, p: any, requestId: string) {
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId, managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
}

/** 规划运行提交后补记物理停止证明（否则下一次 tick 以 unresolved_execution hold，不会推进被推迟的分片）。 */
async function closePlannerRun(pf: any, request: any) {
  const stop = await claimEbStop(pf, { execution: request.execution });
  await ackEbEffect(pf, stop.target, stop.claim, { state: "unbound" }, "absent");
}

async function releaseUnclaimedJob(pf: any, jobId: string) {
  await pf.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=? AND status='queued' AND active_run_ref IS NULL", jobId);
}

test("dispatch_adaptive_batch 对齐 §7.15：第 9 个分片被合同拒绝，分片预算之和超过 groupBudget 被拒绝，缺少工作组字段被合同拒绝", async () => {
  // 每个拒绝模式使用独立 Authority 夹具（单租户只允许一个活动项目）
  const rejected = async (content: (assetId: string) => Record<string, unknown>) => {
    let outcome: { code?: unknown; message?: unknown } | undefined;
    await withEbAuthority(async (f: any) => {
      const { result } = await commitBatch(f, { concurrencyLimit: 4 }, content);
      if (result.ok) throw new Error("expected rejection");
      outcome = result.error;
    });
    if (!outcome) throw new Error("夹具未执行");
    return outcome;
  };
  expect(await rejected(assetId => batch(assetId, 9))).toMatchObject({ code: "validation_error" });
  expect(await rejected(assetId => batch(assetId, 3, { groupBudget: groupBudget(2) }))).toMatchObject({ code: "conflict", message: expect.stringContaining("groupBudget") });
  expect(await rejected(assetId => { const { groupSlug: _slug, ...withoutSlug } = batch(assetId, 2); return withoutSlug; })).toMatchObject({ code: "validation_error" });
});

test("4 片 concurrencyLimit=2：2 片就绪、2 片 queued+capacity_deferred（绝无 deferred_queued），花名册名按 groupSlug 自动编号并冻结工作组字段", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, result } = await commitBatch(f, { concurrencyLimit: 2 }, assetId => batch(assetId, 4));
    if (!result.ok) throw new Error("expected success");
    const effect = result.value.effect;
    expect(effect).toMatchObject({ kind: "adaptive_batch_assignments", readyCount: 2, deferredCount: 2 });
    const shards = effect.shards as Array<{ shardIndex: number; jobId: string; assignmentId: string; dispatchState: string; rosterName?: string }>;
    expect(shards.map(entry => entry.dispatchState)).toEqual(["queued_ready", "queued_ready", "capacity_deferred", "capacity_deferred"]);
    expect(shards.map(entry => entry.rosterName)).toEqual(["wg-sqli-1", "wg-sqli-2", "wg-sqli-3", "wg-sqli-4"]);

    const pf = { ...f, engagementId: p.engagementId, host: p.host };
    const rows = await pf.driver.all("SELECT job_id,status,hold_reason FROM eb_jobs WHERE engagement_id=? AND kind='solver' ORDER BY rowid", p.engagementId);
    expect(rows.map(row => [row.status, row.hold_reason])).toEqual([
      ["queued", null], ["queued", null], ["queued", "capacity_deferred"], ["queued", "capacity_deferred"],
    ]);
    expect(await pf.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND status='deferred_queued'", p.engagementId)).toEqual({ count: 0 });
    for (const entry of shards) {
      const manifest = JSON.parse((await pf.driver.get("SELECT task_manifest FROM eb_assignments WHERE assignment_id=?", entry.assignmentId)).task_manifest);
      expect(manifest).toMatchObject({ rosterName: `wg-sqli-${entry.shardIndex + 1}`, groupSlug: "wg-sqli", completionMode: "quorum_wake" });
    }
    // 显式 rosterName 的分片保留模型指定名，其余按 groupSlug 顺序编号
    await withEbAuthority(async (g: any) => {
      const named = await commitBatch(g, { concurrencyLimit: 4 }, assetId => batch(assetId, 3, { shards: [shard(assetId, 0), shard(assetId, 1, { rosterName: "sqli-expert" }), shard(assetId, 2)] }));
      if (!named.result.ok) throw new Error("expected success");
      expect((named.result.value.effect.shards as Array<{ rosterName?: string }>).map(entry => entry.rosterName)).toEqual(["wg-sqli-1", "sqli-expert", "wg-sqli-3"]);
    });
  });
});

test("capacity_deferred 作业不能领取；恢复快照投影 hold_reason；槽位释放后提升并清空 hold_reason；stop_work_group 取消时清空 hold_reason", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, request, result } = await commitBatch(f, { concurrencyLimit: 2 }, assetId => batch(assetId, 3));
    if (!result.ok) throw new Error("expected success");
    const shards = result.value.effect.shards as Array<{ jobId: string; assignmentId: string; dispatchState: string }>;
    const [ready0, ready1, deferred] = shards as [typeof shards[number], typeof shards[number], typeof shards[number]];
    const pf = { ...f, engagementId: p.engagementId, host: p.host };
    await closePlannerRun(pf, request);

    // 领取被拒（claim 与 bindJobRun 两道门）
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: deferred.jobId })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("capacity_deferred") });
    // 恢复快照投影 hold_reason，宿主据此不启动被推迟的分片
    const page = await f.dispatch("eb.manager.recovery.query", p.host, { engagementId: p.engagementId, limit: 100 });
    const projected = (page.items as Array<{ domain: string; record: Record<string, unknown> }>).filter(item => item.domain === "job").map(item => item.record);
    expect(projected.find(record => record.job_id === deferred.jobId)).toMatchObject({ status: "queued", hold_reason: "capacity_deferred" });
    expect(projected.find(record => record.job_id === ready0.jobId)).toMatchObject({ status: "queued", hold_reason: null });

    // 释放一个槽位：下一次 tick 把最早被推迟的分片提升为可执行（hold_reason=NULL，分派 executing），其余仍推迟
    await releaseUnclaimedJob(pf, ready0.jobId);
    // 未到期的 tick 同样先提升被推迟的分片
    expect(await tick(f, p, `tick:${deferred.jobId}`)).toMatchObject({ outcome: "hold", reason: "not_due" });
    expect(await pf.driver.get("SELECT status,hold_reason FROM eb_jobs WHERE job_id=?", deferred.jobId)).toEqual({ status: "queued", hold_reason: null });
    expect((await pf.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", deferred.assignmentId)).phase).toBe("executing");
    await expect(f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: deferred.jobId })).resolves.toMatchObject({ jobId: deferred.jobId });

    expect(request.requestId).toMatch(/^planner:commit:/);
    expect(ready1.dispatchState).toBe("queued_ready");
  });
  await withEbAuthority(async (f: any) => {
    const { p, request, result } = await commitBatch(f, { concurrencyLimit: 3 }, assetId => batch(assetId, 2));
    if (!result.ok) throw new Error("expected success");
    const [s0, s1] = result.value.effect.shards as Array<{ jobId: string; assignmentId: string; dispatchState: string }>;
    const pf = { ...f, engagementId: p.engagementId, host: p.host };
    await closePlannerRun(pf, request);
    // 规划器尚有余量时产生新一轮规划；领取后把 s1 标记为被容量推迟的分片（等价于槽位已满时排队的工作组分片），
    // stop_work_group 必须连同 hold_reason 一并取消，不留推迟残留
    const { request: stop } = await prepareDecisionFor(f, p, "stop_work_group", {
      content: { kind: "stop_work_group", targets: [], reason: "停止工作组", workGroupId: "wg-sqli", settlementRounds: 1 },
      afterClaim: async () => { await pf.driver.run("UPDATE eb_jobs SET hold_reason='capacity_deferred' WHERE job_id=?", s1.jobId); },
    }, await plannerTick(f, p, `tick:${s1.jobId}`));
    const receipt = await f.dispatch("eb.planner.commit", p.host, stop);
    expect(receipt.effect).toMatchObject({ kind: "work_group_stop_requested", workGroupId: "wg-sqli", cancelledAssignmentIds: [s0.assignmentId, s1.assignmentId] });
    expect(await pf.driver.get("SELECT status,hold_reason,active_run_ref FROM eb_jobs WHERE job_id=?", s1.jobId)).toEqual({ status: "cancelled", hold_reason: null, active_run_ref: null });
    expect((await pf.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", s1.assignmentId)).phase).toBe("cancelled");
  });
});
