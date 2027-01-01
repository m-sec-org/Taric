import { expect, test } from "bun:test";
import { createPrincipal, digest, uuidv7, validateContract } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { approvedProvidersWithDeep, collectPlannerPages, DEEP_PROFILE, preparePlannerWorkbench } from "./helpers/planner.js";
import { prepareDecisionFor } from "./helpers/planner-decision.js";
import { join } from "node:path";

const sha = (value: unknown) => digest(value);
const 审核策略 = { maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 };
const 审核策略摘要 = sha({ version: 1, ...审核策略 });
const DEFAULT_APPROVED = { approvalRef: "测试批准模型", modelDigest: `sha256:${"b".repeat(64)}`, endpointDigest: `sha256:${"c".repeat(64)}`, rateVersion: "测试费率一", currency: "USD", contextLimit: 10000, maxOutputTokens: 1000, thinking: "required", rates: { inputMicrosPerMillion: 1000000, outputMicrosPerMillion: 2000000, cacheReadMicrosPerMillion: 1000000, cacheWriteMicrosPerMillion: 1000000 } };
const SYSTEM = "你是只读规划器，只返回一次受限 JSON 决定。";

/** 每个场景独立 Authority 夹具：部署批准清单含默认与 deep 两档，计划声明 deep 档位，plannerSnapshotPolicy 携带 deep 的 Solver 授权。 */
const withProfiles = (run: (f: any, p: any) => Promise<void>) => withEbAuthority(async (f: any) => {
  const p = await preparePlannerWorkbench(f, 1, 2, { promptDigest: sha(SYSTEM), profiles: [DEEP_PROFILE] });
  await run(f, p);
}, { approvedProviders: approvedProvidersWithDeep([DEFAULT_APPROVED]) });

/** 创建前身分派；modelProfileRef 存在时从该档位的 Solver 授权派发并冻结进 taskManifest。 */
async function createPredecessor(f: any, p: any, modelProfileRef?: string) {
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  return f.dispatch("eb.assignment.create", p.host, {
    engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: control.revision,
    taskManifest: { title: "切档前身", objective: "仅批准范围", acceptanceCriteria: ["保留响应"], coverageManifestRef: p.projected.manifestRef, coverageCellRefs: [p.projected.bindings[0].cellId], credentialRefs: [], sourceRefs: [], ...(modelProfileRef ? { modelProfileRef } : {}) },
    scopeRevision: p.scope.scope.scopeRevision, deadlineAt: p.plan.plan.budgets.deadlineAt, budget: p.budget,
    processingAuthorizationRef: modelProfileRef ? p.profileSolvers[0].processingAuthorizationRef : p.solver.processingAuthorizationRef,
  });
}

/** 补记物理停止（effect claim/ack + reconcile）。 */
async function completeStop(f: any, p: any, fence: Record<string, unknown>, effectId?: string) {
  const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
  const target = { ...manager, engagementId: p.engagementId, effectId: effectId ?? uuidv7(), runId: fence.runId, fence, kind: "stop" as const };
  if (!effectId) await f.dispatch("eb.effect.request", p.host, { engagementId: p.engagementId, requestId: uuidv7(), ...manager, effectId: target.effectId, runId: fence.runId, kind: "stop", fence, mode: "ensure", physicalIdentity: { state: "unbound" } });
  const claim = await f.dispatch("eb.effect.claim", p.host, { ...target, requestId: uuidv7() });
  const proof = await physicalProof({ ...f, engagementId: p.engagementId }, { state: "unbound" }, "absent");
  await f.dispatch("eb.effect.ack", p.host, signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied", proof }));
  await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...manager, engagementId: p.engagementId, requestId: uuidv7(), fence, effectId: target.effectId, claimRef: claim.claimRef, observation: proof, outcome: "cancelled" }));
}

type Predecessor = {
  assignment: { assignmentId: string; jobId: string };
  execution: { fence: { runId: string; attemptId: string; generation: number } };
  sessionId: string;
  checkpointRef: string;
  contextDigest: string;
  reviewCaseId: string;
};

/**
 * 真实前身：领取 -> 花名册 working -> 会话 revision 1 时提交检查点 -> 会话前进到 revision 2
 * -> 报告受理（missing）-> 独立审核 blocked -> 物理停止 -> 分派 awaiting_planner、成员 waiting_continuation。
 */
async function awaitingPlannerPredecessor(f: any, p: any, options: { modelProfileRef?: string } = {}): Promise<Predecessor> {
  const pf = { ...f, engagementId: p.engagementId };
  const assignment = await createPredecessor(f, p, options.modelProfileRef);
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  const sessionId = `worker-${execution.fence.attemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: sessionId, root: f.engagementSessionRoot(p.engagementId, sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
  await f.dispatch("eb.roster.upsert", p.host, { engagementId: p.engagementId, requestId: uuidv7(), name: "scout-switch", roleKind: "solver", state: "working", workGroupId: "wg-switch", assignmentId: assignment.assignmentId, currentNodeId: null, modelProfileRef: options.modelProfileRef ?? null });
  const messages = [{ role: "system", content: "系统提示", timestamp: 0 }, { role: "user", content: "复验请求", timestamp: 1 }];
  let previousHash: string | null = null;
  const append = (sequence: number, hash: string | null, message: Record<string, unknown>) => f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence, previousHash: hash, event: { type: "message_end", message } });
  for (const [index, message] of messages.entries()) previousHash = (await append(index + 1, previousHash, message)).hash;
  const context1 = await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 0, sourceWatermark: 2, messages });
  const checkpoint = await f.dispatch("eb.checkpoint.commit", p.host, {
    engagementId: p.engagementId, runId: execution.fence.runId, generation: execution.fence.generation,
    // 与 EZ 宿主 createCheckpointService 相同的检查点内容形状（Core checkpoint 合同要求显式的空结果字段）
    checkpoint: {
      source_read_seq: 0, completed_steps: ["step-1"], next_steps: [], unresolved_work: [],
      observation_refs: [], evidence_refs: [], negative_results: [], host_decision_refs: [], external_action_state: "none",
      budget: {}, draft_refs: [], handoff_refs: [], action_refs: [], tool_result_refs: [],
      context_manifest: { read_seq: 0, context_snapshot_id: uuidv7(), builder_version: "ez-buddy-checkpoint/1", adapter_manifest: { sessionId, contextRevision: Number(context1.revision), contextDigest: String(context1.digest), sourceWatermark: 2, summaryManifestId: null, trigger: "periodic" } },
    },
  });
  const assistant = { role: "assistant", content: "阶段结论", timestamp: 2 };
  await append(3, previousHash, assistant);
  await f.dispatch("eb.context.install", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, expectedRevision: 1, sourceWatermark: 3, messages: [...messages, assistant] });
  const reportBytes = Buffer.from("缺少验收证据的首次报告", "utf8");
  const reportArtifact = await uploadEbArtifact(pf, sessionId, reportBytes, p.host);
  const content = {
    engagementId: p.engagementId, requestId: `final:${execution.fence.runId}`, expectedRevision: assignment.revision, assignmentId: assignment.assignmentId,
    fence: execution.fence, reportId: uuidv7(), submissionKind: "final" as const, reportBytesBase64: reportBytes.toString("base64"),
    checklistResults: [], evidenceRefs: [], historyWatermark: { sessionId, branchId: "main" as const, throughSequence: 3 },
  };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", p.host, { ...fields, reportArtifactRef: reportArtifact.content_ref, payloadHash: sha(content) });
  const reviewCaseId = String(accepted.reviewCaseId);
  const query = { engagementId: p.engagementId, reviewCaseId };
  await f.dispatch("eb.review.freeze", p.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await f.dispatch("eb.review.query", p.host, query)).currentSnapshot!;
  const reviewerAuthorization = await p.call("eb.processing.authorize", { requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: 审核策略摘要 });
  const intent = {
    version: "eb.reviewer.execution/1" as const, executionId: `reviewer:${uuidv7()}`, reviewCaseId, shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`,
    assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员", reportRevision: Number(accepted.reportRevision), sourceWatermark: 3,
    attemptId: execution.fence.attemptId, snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash,
    manifestHash: snapshot.taskManifestHash, policyDigest: 审核策略摘要, itemIds: snapshot.reviewItems.map((item: any) => item.itemId), leaseExpiresAt: p.plan.plan.budgets.deadlineAt,
  };
  const { requestDigest: _requestDigest, ...intentBody } = intent;
  const reviewerIntent = { ...intent, requestDigest: sha(intentBody) };
  const reviewerJob = await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: `job:${reviewerIntent.executionId}`, kind: "review", input: reviewerIntent, inputDigest: sha(reviewerIntent), processingAuthorizationRef: reviewerAuthorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const reviewerExecution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: reviewerJob.jobId });
  await f.dispatch("eb.review.execution.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewerIntent.executionId, execution: reviewerExecution });
  const blocked = { version: 1 as const, shardId: reviewerIntent.shardId, assignmentId: assignment.assignmentId, reviewerPrincipal: reviewerIntent.reviewerPrincipal, reportRevision: reviewerIntent.reportRevision, sourceWatermark: reviewerIntent.sourceWatermark, attemptId: reviewerIntent.attemptId, snapshotHash: reviewerIntent.snapshotHash, manifestHash: reviewerIntent.manifestHash, policyDigest: reviewerIntent.policyDigest, items: snapshot.reviewItems.map((item: any) => ({ itemId: item.itemId, verdict: "blocked" as const })) };
  await f.dispatch("eb.review.execution.result", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewerIntent.executionId, expectedRevision: 0, result: blocked });
  await completeStop(f, p, reviewerExecution.fence);
  await completeStop(f, p, execution.fence, accepted.stopEffectId);
  expect((await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: assignment.assignmentId })).phase).toBe("awaiting_planner");
  return { assignment, execution, sessionId, checkpointRef: String(checkpoint.checkpoint_id), contextDigest: String(context1.digest), reviewCaseId };
}

/** 新一轮规划：推进到下一次到期并返回可领取的规划作业、冻结快照条目与目标审核条目。 */
async function nextPlannerRound(f: any, p: any, reviewCaseId?: string) {
  const schedule = await f.driver.get("SELECT next_tick_at FROM eb_planner_schedule WHERE engagement_id=?", p.engagementId);
  const due = Date.parse(schedule?.next_tick_at ?? "");
  if (Number.isFinite(due) && due > Date.parse(await f.driver.now())) f.setClock(new Date(due + 1000).toISOString());
  const auth = await p.call("eb.processing.authorize", p.authorizationInput);
  const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
  const queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
  if (queued.outcome !== "queued") throw new Error(`规划器未产生快照：${queued.reason}`);
  const first = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 100 });
  const { items } = await collectPlannerPages(f, p, first);
  const review = reviewCaseId ? items.find((item: any) => item.domain === "review" && item.id === reviewCaseId) : undefined;
  if (reviewCaseId && !review) throw new Error("快照缺少目标审核条目");
  return { queued, review };
}

/** 在独立夹具上提交一次 continue_assignment，返回回执（或错误）与场景对象。 */
async function attempt(options: { predecessor?: { modelProfileRef?: string }; beforeCommit?: (f: any, p: any, w: Predecessor, review: any) => Promise<void>; content: (w: Predecessor, review: any) => Record<string, unknown>; after?: (f: any, p: any, w: Predecessor, outcome: { ok: true; value: any } | { ok: false; error: any }, request: any) => Promise<void> }) {
  await withProfiles(async (f, p) => {
    const w = await awaitingPlannerPredecessor(f, p, options.predecessor);
    const { queued, review } = await nextPlannerRound(f, p, w.reviewCaseId);
    await options.beforeCommit?.(f, p, w, review);
    const { request } = await prepareDecisionFor(f, p, "continue_assignment", { content: options.content(w, review) }, queued);
    const outcome = await f.dispatch("eb.planner.commit", p.host, request).then(
      (value: any) => ({ ok: true as const, value }),
      (error: { code?: unknown; message?: unknown }) => ({ ok: false as const, error }),
    );
    await options.after?.(f, p, w, outcome, request);
  });
}

const continuation = (w: Predecessor, review: any, extra: Record<string, unknown> = {}) => ({ kind: "continue_assignment", targets: [], reason: "检查点续跑", reviewCaseId: w.reviewCaseId, missingItemIds: review.value.missingItemIds, ...extra });

test("switch_model_profile 已从规划决定合同移除，checkpointRef 只属于 continue_assignment", () => {
  expect(() => validateContract("plannerDecisionContent", { kind: "switch_model_profile", targets: [], reason: "切档", rosterName: "scout", targetModelProfileRef: "deep", checkpointRef: "ckpt" })).toThrow();
  expect(() => validateContract("plannerDecisionContent", continuation({ reviewCaseId: uuidv7() } as Predecessor, { value: { missingItemIds: ["criterion:1"] } }, { checkpointRef: "ckpt", modelProfileRef: "deep" }))).not.toThrow();
  expect(() => validateContract("plannerDecisionContent", { kind: "hold", targets: [], reason: "等待", checkpointRef: "ckpt" })).toThrow();
  expect(() => validateContract("plannerDecisionContent", { kind: "dispatch", targets: [], reason: "派发", modelProfileRef: "deep" })).toThrow();
});

test("continue_assignment 切档：未知检查点、未声明档位、working 与 retired 成员分别被拒绝", async () => {
  const rejected = async (options: Parameters<typeof attempt>[0] & { code: string; message: string }) => {
    let seen: { code?: unknown; message?: unknown } | undefined;
    await attempt({ ...options, after: async (_f, _p, _w, outcome) => { if (outcome.ok) throw new Error("expected rejection"); seen = outcome.error; } });
    if (!seen) throw new Error("夹具未执行");
    expect(seen).toMatchObject({ code: options.code, message: expect.stringContaining(options.message) });
  };
  await rejected({ content: w => continuation(w, { value: { missingItemIds: ["criterion:1"] } }, { modelProfileRef: "deep", checkpointRef: "ckpt-unknown" }), code: "conflict", message: "checkpointRef" });
  // 显式切档只能指向计划声明的档位
  await rejected({ content: (w, review) => continuation(w, review, { modelProfileRef: "ultra", checkpointRef: w.checkpointRef }), code: "conflict", message: "未在当前计划声明" });
  await rejected({
    beforeCommit: async (f, p, w) => { await f.driver.run("UPDATE eb_roster_members SET state='working' WHERE engagement_id=? AND assignment_id=?", p.engagementId, w.assignment.assignmentId); },
    content: (w, review) => continuation(w, review, { modelProfileRef: "deep", checkpointRef: w.checkpointRef }), code: "conflict", message: "检查点边界",
  });
  await rejected({
    beforeCommit: async (f, p, w) => { await f.driver.run("UPDATE eb_roster_members SET state='retired' WHERE engagement_id=? AND assignment_id=?", p.engagementId, w.assignment.assignmentId); },
    content: (w, review) => continuation(w, review, { modelProfileRef: "deep", checkpointRef: w.checkpointRef }), code: "conflict", message: "检查点边界",
  });
});

test("continue_assignment 切档到 deep：快照暴露 latestCheckpointRef，成功后登记 20 列接力、按目标档位授权扣减预算且下一轮快照正常", async () => {
  await attempt({
    beforeCommit: async (f, p, w, review) => {
      // 报告受理后成员处于检查点边界；审核条目暴露前身 Run 最新检查点
      expect((await f.driver.get("SELECT state FROM eb_roster_members WHERE engagement_id=? AND assignment_id=?", p.engagementId, w.assignment.assignmentId)).state).toBe("waiting_continuation");
      expect(review.value.latestCheckpointRef).toBe(w.checkpointRef);
      expect(review.value.missingItemIds).toEqual(["criterion:1"]);
    },
    content: (w, review) => continuation(w, review, { modelProfileRef: "deep", checkpointRef: w.checkpointRef }),
    after: async (f, p, w, outcome, request) => {
      if (!outcome.ok) throw new Error(String(outcome.error.message));
      const pf = { ...f, engagementId: p.engagementId, host: p.host };
      const effect = outcome.value.effect;
      const deepAccount = `authorization:${p.profileSolvers[0].processingAuthorizationRef}`;
      expect(effect).toMatchObject({ kind: "assignment_continuation", modelProfileRef: "deep", checkpointRef: w.checkpointRef });
      expect(effect.relayReclaimId).toMatch(/^continuation:/);
      // 后继预算账户挂在 deep 档位授权账户之下（父链 root -> deep 授权 -> 作业），与前身默认授权账户分离
      expect(await pf.driver.get("SELECT parent_id FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", p.engagementId, `job:${effect.jobId}`)).toEqual({ parent_id: deepAccount });
      expect(await pf.driver.get("SELECT parent_id FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", p.engagementId, deepAccount)).toEqual({ parent_id: p.engagementId });
      // 前身作业挂在默认 Solver 授权下，后继作业不与之共用账户
      expect(await pf.driver.get("SELECT parent_id FROM eb_provider_budget_accounts WHERE engagement_id=? AND account_id=?", p.engagementId, `job:${w.assignment.jobId}`)).toEqual({ parent_id: `authorization:${p.solver.processingAuthorizationRef}` });
      // Provider 绑定冻结 deep 档位的批准模型
      expect(JSON.parse((await pf.driver.get("SELECT approval_body FROM eb_provider_job_bindings WHERE job_id=?", effect.jobId)).approval_body)).toMatchObject({ approvalRef: DEEP_PROFILE.approvalRef, modelDigest: DEEP_PROFILE.modelDigest });
      // 全部 20 列接力登记：resume_delta '{}'、generation = 前身 + 1、检查点与后继绑定
      const relay = await pf.driver.get("SELECT * FROM eb_run_relays WHERE engagement_id=? AND successor_job_id=?", p.engagementId, effect.jobId);
      // 表共 20 个业务列（另有租户列 tenant_id）：本次登记全部写入，不留 NULL 业务列（checkpoint_id 例外，可为 null）
      const businessColumns = ["engagement_id", "reclaim_id", "predecessor_run_id", "predecessor_attempt_id", "predecessor_generation", "generation", "checkpoint_id", "resume_delta", "decision", "reason", "successor_assignment_id", "successor_job_id", "successor_work_item_id", "manager_epoch", "recovery_incarnation", "created_at", "decided_at", "session_id", "processing_authorization_ref", "completed_steps"];
      expect(Object.keys(relay).sort()).toEqual([...businessColumns, "tenant_id"].sort());
      for (const column of businessColumns) expect(relay[column], column).not.toBeNull();
      expect(relay).toMatchObject({
        decision: "relay", resume_delta: "{}", checkpoint_id: w.checkpointRef, predecessor_run_id: w.execution.fence.runId, predecessor_attempt_id: w.execution.fence.attemptId,
        generation: w.execution.fence.generation + 1, predecessor_generation: w.execution.fence.generation, successor_assignment_id: effect.successorAssignmentId,
        processing_authorization_ref: p.profileSolvers[0].processingAuthorizationRef, session_id: w.sessionId, reclaim_id: effect.relayReclaimId,
      });
      expect(JSON.parse(relay.completed_steps)).toEqual(["step-1"]);
      // 后继分派冻结 deep 档位、绑定 deep 授权；前身移交且成员 retired；写入 model_switched 协同留言
      const successor = await pf.driver.get("SELECT task_manifest,job_id,phase FROM eb_assignments WHERE assignment_id=?", effect.successorAssignmentId);
      expect(JSON.parse(successor.task_manifest)).toMatchObject({ modelProfileRef: "deep" });
      expect(JSON.parse((await pf.driver.get("SELECT input_body FROM eb_jobs WHERE job_id=?", successor.job_id)).input_body)).toMatchObject({ taskManifest: { modelProfileRef: "deep" } });
      expect(await pf.driver.get("SELECT authorization_ref FROM eb_provider_job_bindings WHERE job_id=?", successor.job_id)).toEqual({ authorization_ref: p.profileSolvers[0].processingAuthorizationRef });
      expect((await pf.driver.get("SELECT phase FROM eb_assignments WHERE assignment_id=?", w.assignment.assignmentId)).phase).toBe("handed_off");
      expect((await pf.driver.get("SELECT state FROM eb_roster_members WHERE engagement_id=? AND assignment_id=?", p.engagementId, w.assignment.assignmentId)).state).toBe("retired");
      expect(await pf.driver.get("SELECT COUNT(*) AS count FROM eb_collab_messages WHERE engagement_id=? AND kind='model_switched'", p.engagementId)).toEqual({ count: 1 });
      // 切档后的下一轮规划快照正常生成：plannerBudgetItems 按后继作业的档位核对历史批准与费率，不报 conflict
      const stop = await claimEbStop(pf, { execution: request.execution });
      await ackEbEffect(pf, stop.target, stop.claim, { state: "unbound" }, "absent");
      const next = await nextPlannerRound(f, p);
      expect(next.queued.outcome).toBe("queued");
    },
  });
});

test("未指定 modelProfileRef 的续跑沿用前身 deep 档位授权（不切档不留言）；eb.checkpoint.get 返回检查点定位的 revision 1 而非 head", async () => {
  await attempt({
    predecessor: { modelProfileRef: "deep" },
    content: (w, review) => continuation(w, review, { checkpointRef: w.checkpointRef }),
    after: async (f, p, w, outcome) => {
      if (!outcome.ok) throw new Error(String(outcome.error.message));
      const pf = { ...f, engagementId: p.engagementId };
      const effect = outcome.value.effect;
      expect(effect).toMatchObject({ kind: "assignment_continuation", modelProfileRef: "deep", checkpointRef: w.checkpointRef });
      const successor = await pf.driver.get("SELECT input_body FROM eb_jobs WHERE job_id=?", effect.jobId);
      expect(JSON.parse(successor.input_body)).toMatchObject({ taskManifest: { modelProfileRef: "deep" } });
      expect(await pf.driver.get("SELECT authorization_ref FROM eb_provider_job_bindings WHERE job_id=?", effect.jobId)).toEqual({ authorization_ref: p.profileSolvers[0].processingAuthorizationRef });
      expect(await pf.driver.get("SELECT COUNT(*) AS count FROM eb_collab_messages WHERE engagement_id=? AND kind='model_switched'", p.engagementId)).toEqual({ count: 0 });
      // eb.checkpoint.get：只允许登记的 successorJobId 且 checkpointRef 一致；返回 revision 1 的上下文，而会话 head 已是 revision 2
      await expect(f.dispatch("eb.checkpoint.get", p.host, { engagementId: p.engagementId, checkpointRef: w.checkpointRef, successorJobId: w.assignment.jobId })).rejects.toMatchObject({ code: "authorization_error" });
      await expect(f.dispatch("eb.checkpoint.get", p.host, { engagementId: p.engagementId, checkpointRef: "ckpt-other", successorJobId: effect.jobId })).rejects.toMatchObject({ code: "authorization_error" });
      const checkpoint = await f.dispatch("eb.checkpoint.get", p.host, { engagementId: p.engagementId, checkpointRef: w.checkpointRef, successorJobId: effect.jobId });
      expect(checkpoint).toMatchObject({ verified: true, sessionId: w.sessionId, contextRevision: 1, contextDigest: w.contextDigest, completedSteps: ["step-1"], predecessorRunId: w.execution.fence.runId });
      expect(checkpoint.context.messages).toEqual([{ role: "system", content: "系统提示", timestamp: 0 }, { role: "user", content: "复验请求", timestamp: 1 }]);
      expect((await f.dispatch("eb.context.query", p.host, { engagementId: p.engagementId, sessionId: w.sessionId })).revision).toBe(2);
      // 未持久化 checkpoint_digest 的记录不能声称已核验（与 eb.checkpoint.latest 一致；宿主对 verified≠true 的检查点拒绝接力）
      await f.driver.run("UPDATE checkpoints SET body=json_remove(body,'$.checkpoint_digest') WHERE checkpoint_id=?", w.checkpointRef);
      await expect(f.dispatch("eb.checkpoint.get", p.host, { engagementId: p.engagementId, checkpointRef: w.checkpointRef, successorJobId: effect.jobId })).resolves.toMatchObject({ verified: false, contextRevision: 1 });
    },
  });
});
