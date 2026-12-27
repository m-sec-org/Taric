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
    const content = { kind: "dispatch_adaptive_batch", targets: [], reason: "批量下发 5 片，仅剩 2 槽", workGroupId: "wg-b3", shards };
    const { request } = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content,
      afterClaim: async (_f: any, pp: any) => {
        await seedOccupiedSolver(_f, pp);
      },
    }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt.kind).toBe("dispatch_adaptive_batch");
    expect(receipt.currentControlRevision).toBe(request.decision.expectedRevision + 5);
    expect(receipt.effect.kind).toBe("adaptive_batch_assignments");
    expect(receipt.effect.readyCount).toBe(2);
    expect(receipt.effect.deferredCount).toBe(3);
    expect(receipt.effect.shards.slice(0, 2).map((s: any) => s.dispatchState)).toEqual(["queued_ready", "queued_ready"]);
    expect(receipt.effect.shards.slice(2).map((s: any) => s.dispatchState)).toEqual(["deferred_queued", "deferred_queued", "deferred_queued"]);
    const occupiedRow = await f.driver.get(
      "SELECT COUNT(*) AS count FROM eb_jobs WHERE engagement_id=? AND kind='solver' AND status IN ('queued','running')",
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
    expect(stopQReceipt.currentControlRevision).toBe(stopQ.request.decision.expectedRevision + 1);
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

test("scratchpad 纳入 snapshotDigest 并排除 semanticDigest，校验未脱敏 forkSource 被拒绝", async () => {
  await withEbAuthority(async (f: any) => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 2 });
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const padA = makeScratchpad(1, [{ id: "n1", text: "便签 A" }]);
    const padB = makeScratchpad(2, [{ id: "n1", text: "便签 B" }]);

    const snap1 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 50,
      scratchpad: padA,
    });
    const snap2 = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 50,
      scratchpad: padB,
    });
    expect(snap1.header.scratchpad).toEqual(padA);
    expect(snap2.header.scratchpad).toEqual(padB);
    expect(snap2.header.snapshotDigest).not.toBe(snap1.header.snapshotDigest);
    expect(snap2.header.semanticDigest).toBe(snap1.header.semanticDigest);

    // 篡改摘要被拒绝
    await expect(f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
      processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 50,
      scratchpad: { ...padA, digest: `sha256:${"0".repeat(64)}` },
    })).rejects.toMatchObject({ code: "validation_error" });

    // read 模式禁止携带 scratchpad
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
