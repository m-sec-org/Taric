import { expect, test } from "bun:test";
import { createPrincipal, uuidv7, validateContract, plannerContentFromAssistant, ContractValidationError, digest } from "../../core/dist/index.js";
import { withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { prepareQueuedDecision, prepareDecisionFor } from "./helpers/planner-decision.js";

const makeShard = (assetId: string, idx: number, overrides: Record<string, unknown> = {}) => ({
  assetScope: [assetId],
  directiveBrief: `批量自适应分片 ${idx + 1}`,
  sourceRefs: [],
  predecessorAssignmentIds: [],
  priorEvidenceRefs: [],
  contextIds: [],
  budget: { tokens: 200, bytes: 2000, costMicros: 2000 },
  ...overrides,
});

/** §7.15 工作组必填组级字段：groupBudget 取各分片预算之和（恰好覆盖）。 */
const groupFields = (groupSlug: string, shards: Array<{ budget: { tokens: number; bytes: number; costMicros: number } }>) => ({
  groupSlug,
  directiveBrief: `${groupSlug} 组级指令`,
  groupBudget: shards.reduce((sum, shard) => ({ tokens: sum.tokens + shard.budget.tokens, bytes: sum.bytes + shard.budget.bytes, costMicros: sum.costMicros + shard.budget.costMicros }), { tokens: 0, bytes: 0, costMicros: 0 }),
  completionMode: "quorum_wake",
});

const makeScratchpad = (revision: number, entries: Array<{ id: string; text: string }>, maxBytes = 4096) => ({
  revision,
  entries,
  maxBytes,
  digest: digest({ revision, entries }),
});

async function seedOccupiedSolver(f: any, p: any) {
  const fakeJobId = uuidv7();
  const binding = await f.driver.get(
    "SELECT plan_revision,approval_body,rates_body,deadline_at FROM eb_provider_job_bindings WHERE engagement_id=? LIMIT 1",
    p.engagementId,
  );
  await f.driver.run(
    "INSERT INTO eb_jobs(job_id,engagement_id,work_item_id,kind,input_digest,input_body,budget_body,status) VALUES(?,?,?,?,?,?,?,'queued')",
    fakeJobId, p.engagementId, uuidv7(), "solver", digest({}), "{}", JSON.stringify({ tokens: 1, bytes: 1, costMicros: 1, currency: "USD" }),
  );
  await f.driver.run(
    "INSERT INTO eb_provider_job_bindings(job_id,engagement_id,plan_revision,authorization_ref,approval_body,rates_body,deadline_at) VALUES(?,?,?,?,?,?,?)",
    fakeJobId, p.engagementId, binding.plan_revision, p.solver.processingAuthorizationRef, binding.approval_body, binding.rates_body, binding.deadline_at,
  );
  await f.driver.run(
    "INSERT OR IGNORE INTO eb_provider_budget_accounts(account_id,engagement_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros) VALUES(?,?,?,?,?,?,?)",
    `authorization:${p.solver.processingAuthorizationRef}`, p.engagementId, p.engagementId, "USD", p.budget.tokens, p.budget.bytes, p.budget.costMicros,
  );
  await f.driver.run(
    "INSERT INTO eb_provider_budget_accounts(account_id,engagement_id,parent_id,currency,token_limit,byte_limit,cost_limit_micros) VALUES(?,?,?,?,?,?,?)",
    `job:${fakeJobId}`, p.engagementId, `authorization:${p.solver.processingAuthorizationRef}`, "USD", 1, 1, 1,
  );
  return fakeJobId;
}

async function stopPlannerAndResetSchedule(f: any, p: any, execution: any, controlRevision: number) {
  const launch = await f.driver.get(
    "SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'",
    p.engagementId, execution.fence.runId,
  );
  await f.driver.run(
    "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    uuidv7(), p.engagementId, null, execution.fence.runId, execution.fence.attemptId, launch.fence_body,
    "stop", "applied", launch.manager_epoch, controlRevision, launch.identity_body, launch.identity_hash,
    `stop:${execution.fence.attemptId}`, `receipt:${uuidv7()}`, new Date().toISOString(),
  );
  await f.driver.run(
    "UPDATE eb_planner_schedule SET pending_job_id=NULL,next_tick_at='1970-01-01T00:00:00.000Z',lease_until='1970-01-01T00:00:00.000Z' WHERE engagement_id=?",
    p.engagementId,
  );
}

test("dispatch_adaptive_batch 逐片原子槽位预留与排队且不超卖并发槽位", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 3, assetCount: 2 });
    const assetId = p.assets.assets[0].assetId;
    const shards = Array.from({ length: 5 }, (_, i) => makeShard(assetId, i, { workGroupId: "wg-b3", rosterName: `b3-${i}` }));
    const content = { kind: "dispatch_adaptive_batch", targets: [], reason: "批量下发 5 片，仅剩 2 槽", workGroupId: "wg-b3", ...groupFields("wg-b3", shards), shards };
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content,
      afterClaim: async (_f: any, pp: any) => {
        await seedOccupiedSolver(_f, pp);
      },
    }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("dispatch_adaptive_batch");
    expect(receipt.currentControlRevision).toBe(request.decision.expectedRevision);
    expect(receipt.effect.kind).toBe("adaptive_batch_assignments");
    expect(receipt.effect.readyCount).toBe(2);
    expect(receipt.effect.deferredCount).toBe(3);
    expect(receipt.effect.shards.slice(0, 2).map((s: any) => s.dispatchState)).toEqual(["queued_ready", "queued_ready"]);
    // 排队分片统一为 queued + hold_reason=capacity_deferred（不再写入 deferred_queued 状态），且不占并发槽
    expect(receipt.effect.shards.slice(2).map((s: any) => s.dispatchState)).toEqual(["capacity_deferred", "capacity_deferred", "capacity_deferred"]);
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND status='deferred_queued'", p.engagementId)).toEqual({ count: 0 });
    const occupiedRow = await f.driver.get(
      "SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND kind='solver' AND status IN ('queued','running') AND hold_reason IS NULL",
      p.engagementId,
    );
    expect(occupiedRow.count).toBe(3);
    await expect(f.dispatch("eb.job.claim", p.host, {
      engagementId: p.engagementId,
      jobId: receipt.effect.shards[2].jobId,
    })).rejects.toMatchObject({ code: "conflict" });
  });
});

test("stop_assignment、stop_work_group 与 switch_model_profile 合同与检查点边界校验", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 3, assetCount: 1 });
    const assetId = p.assets.assets[0].assetId;
    const batch = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content: {
        kind: "dispatch_adaptive_batch",
        targets: [],
        reason: "创建工作组",
        workGroupId: "wg-s",
        ...groupFields("wg-s", [makeShard(assetId, 0), makeShard(assetId, 1)]),
        shards: [makeShard(assetId, 0), makeShard(assetId, 1)],
      },
    }, queued);
    const batchReceipt = await f.dispatch("eb.planner.commit", p.host, batch.request);
    await stopPlannerAndResetSchedule(f, p, batch.request.execution, batchReceipt.currentControlRevision);
    const s0 = batchReceipt.effect.shards[0];
    const s1 = batchReceipt.effect.shards[1];

    // stop_assignment 对 queued 直接取消，且后续 eb.job.claim 必须拒绝并保持 cancelled 不变（I1）
    const stopQ = await prepareDecisionFor(f, p, "stop_assignment", {
      content: { kind: "stop_assignment", targets: [], reason: "取消排队分派", assignmentId: s1.assignmentId, settlementRounds: 2 },
    });
    const stopQReceipt = await f.dispatch("eb.planner.commit", p.host, stopQ.request);
    expect(stopQReceipt.effect).toMatchObject({ kind: "assignment_stop_requested", nextPhase: "cancelled", settlementRounds: 2 });
    expect(stopQReceipt.currentControlRevision).toBe(stopQ.request.decision.expectedRevision);
    await expect(f.dispatch("eb.job.claim", p.host, {
      engagementId: p.engagementId,
      jobId: s1.jobId,
    })).rejects.toMatchObject({ code: "conflict" });
    const cancelledJobRow = await f.driver.get<{ status: string; active_run_ref: string | null }>(
      "SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?",
      s1.jobId,
    );
    expect(cancelledJobRow).toEqual({ status: "cancelled", active_run_ref: null });
    await stopPlannerAndResetSchedule(f, p, stopQ.request.execution, stopQReceipt.currentControlRevision);

    // stop_work_group 将运行中分派推入 settling
    await f.driver.run("UPDATE eb_jobs SET status='running' WHERE job_id=?", s0.jobId);
    const stopGrp = await prepareDecisionFor(f, p, "stop_work_group", {
      content: { kind: "stop_work_group", targets: [], reason: "停止工作组", workGroupId: "wg-s", settlementRounds: 3 },
    });
    const stopGrpReceipt = await f.dispatch("eb.planner.commit", p.host, stopGrp.request);
    expect(stopGrpReceipt.effect).toMatchObject({
      kind: "work_group_stop_requested",
      workGroupId: "wg-s",
      settlementRounds: 3,
      cancelledAssignmentIds: [],
      settlingAssignmentIds: [s0.assignmentId],
    });
    await stopPlannerAndResetSchedule(f, p, stopGrp.request.execution, stopGrpReceipt.currentControlRevision);

    // 切至 waiting 检查点后允许 switch_model_profile
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      name: "worker-a",
      roleKind: "solver",
      state: "waiting",
      workGroupId: "wg-s",
      assignmentId: null,
      currentNodeId: null,
      modelProfileRef: "solver-fast",
    });
    const okSwitch = await prepareDecisionFor(f, p, "switch_model_profile", {
      content: {
        kind: "switch_model_profile",
        targets: [],
        reason: "检查点切换档位",
        rosterName: "worker-a",
        targetModelProfileRef: "solver-deep",
        checkpointRef: "ckpt-1",
      },
    });
    const okReceipt = await f.dispatch("eb.planner.commit", p.host, okSwitch.request);
    expect(okReceipt.effect).toMatchObject({
      kind: "model_profile_switched",
      rosterName: "worker-a",
      previousModelProfileRef: "solver-fast",
      targetModelProfileRef: "solver-deep",
      memberRevision: 2,
    });
    await stopPlannerAndResetSchedule(f, p, okSwitch.request.execution, okReceipt.currentControlRevision);

    // switch_model_profile 在 working 状态被拒绝（推进控制修订避免命中上一 semanticDigest）
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      name: "worker-a",
      roleKind: "solver",
      state: "working",
      workGroupId: "wg-s",
      assignmentId: null,
      currentNodeId: null,
      modelProfileRef: "solver-deep",
    });
    await f.driver.run("DELETE FROM eb_planner_semantics WHERE engagement_id=?", p.engagementId);
    const badSwitch = await prepareDecisionFor(f, p, "switch_model_profile", {
      content: {
        kind: "switch_model_profile",
        targets: [],
        reason: "尝试回合中切换模型",
        rosterName: "worker-a",
        targetModelProfileRef: "solver-fast",
        checkpointRef: "ckpt-2",
      },
    });
    await expect(f.dispatch("eb.planner.commit", p.host, badSwitch.request)).rejects.toMatchObject({ code: "conflict" });
  });
});

test("scratchpad 只从 Authority 表读取：纳入 snapshotDigest 并排除 semanticDigest，客户端 scratchpad 入参被拒绝，校验未脱敏 forkSource 被拒绝", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2 });
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const create = (extra: Record<string, unknown> = {}) => f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 50,
      ...extra,
    });
    // 未写入便签时快照头保持 undefined（向后兼容旧快照摘要）
    const snap0 = await create();
    expect(snap0.header.scratchpad).toBeUndefined();

    const padA = makeScratchpad(1, [{ id: "n1", text: "便签 A" }], 8192);
    const padB = makeScratchpad(2, [{ id: "n1", text: "便签 B" }], 8192);
    await f.driver.run("INSERT INTO eb_planner_scratchpads(engagement_id,revision,entries,archived,updated_at) VALUES(?,?,?,?,?)", p.engagementId, 1, JSON.stringify(padA.entries), "[]", new Date().toISOString());
    const snap1 = await create();
    expect(snap1.header.scratchpad).toEqual(padA);
    await f.driver.run("UPDATE eb_planner_scratchpads SET revision=2, entries=? WHERE engagement_id=?", JSON.stringify(padB.entries), p.engagementId);
    const snap2 = await create();
    expect(snap2.header.scratchpad).toEqual(padB);
    expect(snap2.header.snapshotDigest).not.toBe(snap1.header.snapshotDigest);
    expect(snap2.header.semanticDigest).toBe(snap1.header.semanticDigest);

    // 客户端不再被信任：create 与 read 模式携带 scratchpad 均被合同拒绝
    await expect(create({ scratchpad: padA })).rejects.toMatchObject({ code: "validation_error" });
    await expect(f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "read", snapshotId: snap1.header.snapshotId, snapshotDigest: snap1.header.snapshotDigest, limit: 10,
      scratchpad: padA,
    })).rejects.toMatchObject({ code: "validation_error" });

    // ContextForkSource 合同校验：redacted: true 放行，false / depth 越界拒绝
    const forkOk = {
      predecessorAssignmentId: uuidv7(),
      predecessorRosterName: "parent-1",
      contextRevisionRef: "ctx:1",
      contextHeadHash: `sha256:${"a".repeat(64)}`,
      historyWatermark: 2,
      redactedSummaryRef: `sha256:${"b".repeat(64)}`,
      redacted: true,
      forkDepth: 1,
    };
    const validContent = {
      kind: "dispatch_adaptive", targets: [], reason: "检查点分支", ...makeShard(p.assets.assets[0].assetId, 0, { forkSource: forkOk }),
    };
    expect(() => validateContract("plannerDecisionContent", validContent)).not.toThrow();
    expect(plannerContentFromAssistant({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: JSON.stringify(validContent) }] })).toEqual(validContent);
    expect(() => validateContract("plannerDecisionContent", { ...validContent, forkSource: { ...forkOk, redacted: false } })).toThrow(ContractValidationError);
    expect(() => validateContract("plannerDecisionContent", { ...validContent, forkSource: { ...forkOk, forkDepth: 4 } })).toThrow(ContractValidationError);

    // 跨项目 predecessorAssignmentId 被 authorization_error 拒绝
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive", { content: validContent }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "authorization_error" });
  });
});

test("I3: dispatch_adaptive_batch 在 clamp 软上限下仍先核验 solverCap 并拒绝超授权分片", async () => {
  await withEbAuthority(async (f: any) => {
    const dispatch = f.dispatch;
    f.dispatch = (op: string, principal: any, req: any) => dispatch(
      op,
      principal,
      op === "eb.plan.commit"
        ? {
            ...req,
            revision: {
              ...req.revision,
              budgets: {
                ...req.revision.budgets,
                perAssignmentSoftCap: { tokens: 400, bytes: 4000, costMicros: 4000 },
              },
            },
          }
        : req,
    );
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 3, assetCount: 1 });
    const assetId = p.assets.assets[0].assetId;
    const solverTokenCap = Number(p.solver.budget?.tokens ?? p.budget.tokens);
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content: {
        kind: "dispatch_adaptive_batch",
        targets: [],
        reason: "超 solverCap 分片在 clamp 模式下也必须拒绝",
        // groupBudget 恰好覆盖分片预算：拒绝只能来自 solverCap，而不是组级预算
        ...groupFields("wg-cap", [makeShard(assetId, 0, { budget: { tokens: solverTokenCap + 1, bytes: 2000, costMicros: 2000 } })]),
        shards: [makeShard(assetId, 0, { budget: { tokens: solverTokenCap + 1, bytes: 2000, costMicros: 2000 } })],
      },
    }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({ code: "conflict" });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_assignments")).toEqual({ count: 0 });
  });
});

test("I4: switch_model_profile 拒绝与花名册成员当前绑定不一致的 assignmentId", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 3, assetCount: 1 });
    const batch = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content: {
        kind: "dispatch_adaptive_batch",
        targets: [],
        reason: "创建分派用于验证 assignmentId 绑定一致性",
        ...groupFields("wg-bind", [makeShard(p.assets.assets[0].assetId, 0)]),
        shards: [makeShard(p.assets.assets[0].assetId, 0)],
      },
    }, queued);
    const batchReceipt = await f.dispatch("eb.planner.commit", p.host, batch.request);
    await stopPlannerAndResetSchedule(f, p, batch.request.execution, batchReceipt.currentControlRevision);
    const assignmentId = batchReceipt.effect.shards[0].assignmentId;

    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      name: "worker-bind",
      roleKind: "solver",
      state: "waiting",
      workGroupId: null,
      assignmentId: null,
      currentNodeId: null,
      modelProfileRef: "solver-fast",
    });
    const mismatched = await prepareDecisionFor(f, p, "switch_model_profile", {
      content: {
        kind: "switch_model_profile",
        targets: [],
        reason: "提交不匹配的 assignmentId 应拒绝",
        rosterName: "worker-bind",
        targetModelProfileRef: "solver-deep",
        checkpointRef: "ckpt-mismatch",
        assignmentId,
      },
    });
    await expect(f.dispatch("eb.planner.commit", p.host, mismatched.request)).rejects.toMatchObject({
      code: "conflict",
    });
    const member = await f.driver.get<{ model_profile_ref: string; revision: number }>(
      "SELECT model_profile_ref,revision FROM eb_roster_members WHERE engagement_id=? AND name='worker-bind'",
      p.engagementId,
    );
    expect(member).toEqual({ model_profile_ref: "solver-fast", revision: 1 });
  });
});

test("queued+hold_reason=capacity_deferred 在并发槽位空闲时按 FIFO 清空 hold_reason 提升为可执行（含 not_due、due 与 dead-solver 同 tick 清理）", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 3, assetCount: 1 });
    const assetId = p.assets.assets[0].assetId;
    const shards = Array.from({ length: 5 }, (_, i) => makeShard(assetId, i, { workGroupId: "wg-promote" }));
    let seededJobId = "";
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content: {
        kind: "dispatch_adaptive_batch",
        targets: [],
        reason: "批量下发 5 片验证 capacity_deferred FIFO 提升",
        workGroupId: "wg-promote",
        ...groupFields("wg-promote", shards),
        shards,
      },
      afterClaim: async (_f: any, pp: any) => {
        seededJobId = await seedOccupiedSolver(_f, pp);
      },
    }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.effect.readyCount).toBe(2);
    expect(receipt.effect.deferredCount).toBe(3);

    const shardRows = receipt.effect.shards as Array<{ shardIndex: number; jobId: string; assignmentId: string; dispatchState: string }>;
    const ready0 = shardRows[0]!;
    const ready1 = shardRows[1]!;
    const deferredSorted = [...shardRows.slice(2)].sort((a, b) => a.jobId.localeCompare(b.jobId));
    const [d0, d1, d2] = deferredSorted as [typeof shardRows[number], typeof shardRows[number], typeof shardRows[number]];

    const beforeD0 = await f.driver.get<{ phase: string; revision: number }>(
      "SELECT phase,revision FROM eb_assignments WHERE assignment_id=?",
      d0.assignmentId,
    );
    expect(beforeD0?.phase).toBe("queued");

    // 停掉原 planner run 但保留 next_tick_at 在未来（触发 not_due）
    const plannerLaunch = await f.driver.get(
      "SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'",
      p.engagementId,
      request.execution.fence.runId,
    );
    await f.driver.run(
      "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      uuidv7(), p.engagementId, null, request.execution.fence.runId, request.execution.fence.attemptId, plannerLaunch.fence_body,
      "stop", "applied", plannerLaunch.manager_epoch, receipt.currentControlRevision, plannerLaunch.identity_body, plannerLaunch.identity_hash,
      `stop:${request.execution.fence.attemptId}`, `receipt:${uuidv7()}`, new Date().toISOString(),
    );
    await f.driver.run(
      "UPDATE eb_planner_schedule SET pending_job_id=NULL WHERE engagement_id=?",
      p.engagementId,
    );

    // 释放 1 个并发槽位（seeded solver 终态），occupied 降至 2 < 3
    await f.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=?", seededJobId);

    // 1) 在 not_due 时调用 eb.planner.tick：仍应返回 hold(not_due)，且只按 FIFO 提升 1 个 capacity_deferred（d0）
    const ctrl1 = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const auth1 = await p.call("eb.processing.authorize", p.authorizationInput);
    const tickNotDue = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: ctrl1.managerEpoch,
      recoveryIncarnation: ctrl1.recoveryIncarnation,
      executionGeneration: ctrl1.executionGeneration,
      processingAuthorizationRef: auth1.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
    });
    expect(tickNotDue).toMatchObject({ outcome: "hold", reason: "not_due" });

    const jobD0 = await f.driver.get<{ status: string; hold_reason: string | null }>("SELECT status,hold_reason FROM eb_jobs WHERE job_id=?", d0.jobId);
    const jobD1 = await f.driver.get<{ status: string; hold_reason: string | null }>("SELECT status,hold_reason FROM eb_jobs WHERE job_id=?", d1.jobId);
    const jobD2 = await f.driver.get<{ status: string; hold_reason: string | null }>("SELECT status,hold_reason FROM eb_jobs WHERE job_id=?", d2.jobId);
    expect(jobD0).toEqual({ status: "queued", hold_reason: null });
    expect(jobD1).toEqual({ status: "queued", hold_reason: "capacity_deferred" });
    expect(jobD2).toEqual({ status: "queued", hold_reason: "capacity_deferred" });

    const afterD0 = await f.driver.get<{ phase: string; revision: number }>(
      "SELECT phase,revision FROM eb_assignments WHERE assignment_id=?",
      d0.assignmentId,
    );
    expect(afterD0).toEqual({ phase: "executing", revision: beforeD0!.revision + 1 });

    const occupiedAfter1 = await f.driver.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND kind='solver' AND status IN ('queued','running') AND hold_reason IS NULL",
      p.engagementId,
    );
    expect(occupiedAfter1?.count).toBe(3);

    // 被提升的 d0 现在可以被 eb.job.claim 正常领取
    const claimedD0 = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: d0.jobId });
    expect(claimedD0.jobId).toBe(d0.jobId);

    // 2) 推进时钟至 due，释放 1 个槽位（ready0 完成），再把 running 的 d0 标为 dead work_run + stop=applied，
    //    验证同 tick 内 dead-solver 清理 + 剩余 2 个 capacity_deferred（d1、d2）同时提升并触发 capacity_full
    await f.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=?", ready0.jobId);
    await f.driver.run("UPDATE eb_assignments SET phase='verified_complete' WHERE assignment_id=?", ready0.assignmentId);

    const d0Launch = await f.driver.get(
      "SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'",
      p.engagementId,
      claimedD0.fence.runId,
    );
    await f.driver.run(
      "UPDATE work_runs SET status='failed' WHERE run_id=?",
      claimedD0.fence.runId,
    );
    await f.driver.run(
      "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      uuidv7(), p.engagementId, d0.assignmentId, claimedD0.fence.runId, claimedD0.fence.attemptId, d0Launch.fence_body,
      "stop", "applied", d0Launch.manager_epoch, ctrl1.controlRevision, d0Launch.identity_body, d0Launch.identity_hash,
      `stop:${claimedD0.fence.attemptId}`, `receipt:${uuidv7()}`, new Date().toISOString(),
    );

    // 再确认 ready1 也存在（当前活跃仅 ready1 = 1，释放出 2 个槽位刚好提升 d1 和 d2）
    expect((await f.driver.get<{ status: string }>("SELECT status FROM eb_jobs WHERE job_id=?", ready1.jobId))?.status).toBe("queued");

    f.setClock(new Date(Date.parse(queued.nextTickAt) + 1000).toISOString());
    const auth2 = await p.call("eb.processing.authorize", p.authorizationInput);
    const ctrl2 = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const tickDue = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1",
      engagementId: p.engagementId,
      requestId: uuidv7(),
      managerEpoch: ctrl2.managerEpoch,
      recoveryIncarnation: ctrl2.recoveryIncarnation,
      executionGeneration: ctrl2.executionGeneration,
      processingAuthorizationRef: auth2.processingAuthorizationRef,
      policyDigest: p.authorizationInput.policyDigest,
    });
    expect(tickDue).toMatchObject({ outcome: "hold", reason: "capacity_full" });

    // d0 已被 dead-solver 清理
    expect((await f.driver.get<{ status: string; active_run_ref: string | null }>("SELECT status,active_run_ref FROM eb_jobs WHERE job_id=?", d0.jobId))).toEqual({ status: "failed", active_run_ref: null });
    expect((await f.driver.get<{ phase: string }>("SELECT phase FROM eb_assignments WHERE assignment_id=?", d0.assignmentId))?.phase).toBe("cancelled");

    // d1 与 d2 已被同时 FIFO 提升为 queued / executing
    expect((await f.driver.get<{ status: string }>("SELECT status FROM eb_jobs WHERE job_id=?", d1.jobId))?.status).toBe("queued");
    expect((await f.driver.get<{ status: string }>("SELECT status FROM eb_jobs WHERE job_id=?", d2.jobId))?.status).toBe("queued");
    expect((await f.driver.get<{ phase: string }>("SELECT phase FROM eb_assignments WHERE assignment_id=?", d1.assignmentId))?.phase).toBe("executing");
    expect((await f.driver.get<{ phase: string }>("SELECT phase FROM eb_assignments WHERE assignment_id=?", d2.assignmentId))?.phase).toBe("executing");

    const occupiedAfter2 = await f.driver.get<{ count: number }>(
      "SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND kind='solver' AND status IN ('queued','running') AND hold_reason IS NULL",
      p.engagementId,
    );
    expect(occupiedAfter2?.count).toBe(3);
  });
});
