import { expect, test } from "bun:test";
import { digest, uuidv7, validateContract, ContractValidationError } from "../../core/dist/index.js";
import { currentEbManager, physicalProof, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import { prepareDecisionFor, prepareQueuedDecision } from "./helpers/planner-decision.js";
import { join } from "node:path";

type F = Parameters<Parameters<typeof withEbAuthority>[0]>[0];
type P = Awaited<ReturnType<typeof preparePlannerWorkbench>>;

const SQLI = "tree-tamper-sqli-extract";
const SSRF = "tree-info-leak-ssrf-probe";
const XSS = "tree-tamper-xss-reflected";
const candidates = [SQLI, SSRF, XSS].map(nodeId => ({ nodeId, strideCategory: "Tampering", title: `假设 ${nodeId}` }));
const 审核策略 = { maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, promptTokens: 100, outputTokens: 100 };
const 审核策略摘要 = digest({ version: 1, ...审核策略, maxConcurrentShards: 2 });

const syncHypotheses = (f: F, p: P) => f.dispatch("eb.hypothesis.sync", p.host, { engagementId: p.engagementId, requestId: uuidv7(), scopeRevision: p.scope.scope.scopeRevision, candidateDigest: digest(candidates), candidates });
const hypotheses = async (f: F, p: P) => (await f.dispatch("eb.hypothesis.query", p.host, { engagementId: p.engagementId })).items as Array<{ nodeId: string; status: string; activeAssignmentIds: string[] }>;
const manifestOf = async (f: F, p: P, assignmentId: string) => JSON.parse((await f.driver.get<{ task_manifest: string }>("SELECT task_manifest FROM eb_assignments WHERE engagement_id=? AND assignment_id=?", p.engagementId, assignmentId)).task_manifest) as Record<string, unknown>;
const adaptiveContent = (assetId: string, overrides: Record<string, unknown> = {}) => ({
  kind: "dispatch_adaptive", targets: [], reason: "有界验证高优先未测假设", assetScope: [assetId], directiveBrief: "验证 SQL 注入与 SSRF 假设并收集最小证据",
  sourceRefs: [], predecessorAssignmentIds: [], priorEvidenceRefs: [], contextIds: [], budget: { tokens: 500, bytes: 5000, costMicros: 5000 }, ...overrides,
});
const makeShard = (assetId: string, idx: number, overrides: Record<string, unknown> = {}) => ({
  assetScope: [assetId], directiveBrief: `批量自适应分片 ${idx + 1}`, sourceRefs: [], predecessorAssignmentIds: [], priorEvidenceRefs: [], contextIds: [],
  budget: { tokens: 400, bytes: 4000, costMicros: 4000 }, ...overrides,
});

test("plannerDecisionContent 接受 dispatch_adaptive / 批量分片的 hypothesisNodeIds（上限 4），拒绝超限与空元素", () => {
  const assetId = uuidv7();
  expect(validateContract("plannerDecisionContent", adaptiveContent(assetId, { hypothesisNodeIds: [SQLI, SSRF] }))).toBeUndefined();
  expect(() => validateContract("plannerDecisionContent", adaptiveContent(assetId, { hypothesisNodeIds: [SQLI, SSRF, XSS, "tree-a", "tree-b"] }))).toThrow(ContractValidationError);
  expect(() => validateContract("plannerDecisionContent", adaptiveContent(assetId, { hypothesisNodeIds: [""] }))).toThrow(ContractValidationError);
});

test("dispatch_adaptive 与 WorkGroup 批量分片携带 hypothesisNodeIds：createAssignment 前注入 hypothesisBriefs 与验收项，假设进入 verifying，未知假设被拒绝", async () => {
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 4, assetCount: 1, async beforeTick(_f, workbench) { await syncHypotheses(f, workbench); } });
    const assetId = p.assets.assets[0].assetId;

    const decision = await prepareDecisionFor(f, p, "dispatch_adaptive", { content: adaptiveContent(assetId, { hypothesisNodeIds: [SQLI, SSRF] }) }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, decision.request);
    expect(receipt.effect).toMatchObject({ kind: "adaptive_assignment" });
    const assignmentId = String(receipt.effect.assignmentId);

    // 未知假设：决策在派发前被拒绝（新一轮规划 tick），不创建分派
    await stopPlannerAndResetSchedule(f, p, decision.request.execution, receipt.currentControlRevision);
    const unknown = await prepareDecisionFor(f, p, "dispatch_adaptive", { content: adaptiveContent(assetId, { hypothesisNodeIds: ["tree-does-not-exist"] }) });
    await expect(f.dispatch("eb.planner.commit", p.host, unknown.request)).rejects.toMatchObject({ code: "conflict" });

    // enrichment 发生在 createAssignment 之前：冻结清单（input_digest 绑定）已含 hypothesisBriefs 与追加的验收项
    const manifest = await manifestOf(f, p, assignmentId);
    // 节点按 nodeId 规范序绑定：SSRF 排在 SQLI 之前，验收项依次追加
    expect(manifest.hypothesisNodeIds).toEqual([SSRF, SQLI]);
    expect(manifest.hypothesisBriefs).toEqual([
      { nodeId: SSRF, strideCategory: "Tampering", title: `假设 ${SSRF}`, criterionItemIds: ["criterion:2"] },
      { nodeId: SQLI, strideCategory: "Tampering", title: `假设 ${SQLI}`, criterionItemIds: ["criterion:3"] },
    ]);
    expect(manifest.hypothesisCriterionItemIds).toEqual(["criterion:2", "criterion:3"]);
    expect((manifest.acceptanceCriteria as string[]).slice(1)).toEqual([`【假设验证 ${SSRF}】假设 ${SSRF}`, `【假设验证 ${SQLI}】假设 ${SQLI}`]);
    // 冻结输入与作业摘要一致：作业可领取
    const claimed = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: String(receipt.effect.jobId) });
    expect(claimed.jobId).toBe(String(receipt.effect.jobId));
    const bound = await hypotheses(f, p);
    expect(bound.filter(item => item.status === "verifying").map(item => item.nodeId).sort()).toEqual([SSRF, SQLI].sort());
    expect(bound.find(item => item.nodeId === XSS)?.status).toBe("untested");

    // 快照 header 暴露假设收敛计数，供 Planner 封板前判断
    const auth = await p.call("eb.processing.authorize", p.authorizationInput);
    const snapshot = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "create", requestId: uuidv7(), processingAuthorizationRef: auth.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 200 });
    expect(snapshot.header.hypothesisClosure).toEqual({ untested: 1, verifying: 2, confirmed: 0, refutedWithBoundary: 0, outOfScope: 0 });
  });
}, 120_000);

test("dispatch_adaptive_batch 的 WorkGroup 分片逐片绑定各自 hypothesisNodeIds", async () => {
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 4, assetCount: 1, async beforeTick(_f, workbench) { await syncHypotheses(f, workbench); } });
    const assetId = p.assets.assets[0].assetId;
    const shards = [makeShard(assetId, 0, { hypothesisNodeIds: [SQLI] }), makeShard(assetId, 1, { hypothesisNodeIds: [SSRF, XSS] })];
    const decision = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content: { kind: "dispatch_adaptive_batch", targets: [], reason: "按假设拆分工作组验证", workGroupId: "wg-hyp", groupSlug: "hyp", directiveBrief: "假设验证组", groupBudget: { tokens: 800, bytes: 8000, costMicros: 8000 }, completionMode: "quorum_wake", shards },
    }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, decision.request);
    const effects = receipt.effect.shards as Array<{ assignmentId: string }>;
    expect(effects).toHaveLength(2);
    expect((await manifestOf(f, p, effects[0]!.assignmentId)).hypothesisBriefs).toEqual([expect.objectContaining({ nodeId: SQLI, criterionItemIds: ["criterion:2"] })]);
    expect((await manifestOf(f, p, effects[1]!.assignmentId)).hypothesisBriefs).toEqual([expect.objectContaining({ nodeId: SSRF }), expect.objectContaining({ nodeId: XSS })]);
    const bound = await hypotheses(f, p);
    expect(bound.every(item => item.status === "verifying")).toBe(true);
    expect(bound.find(item => item.nodeId === XSS)!.activeAssignmentIds).toEqual([effects[1]!.assignmentId]);
  });
}, 120_000);

/** 与 ez-buddy-planner-full-actions-and-scratchpad 相同：登记规划 Run 的 stop 回执并重置调度，允许下一轮规划 tick。 */
async function stopPlannerAndResetSchedule(f: F, p: P, execution: { fence: { runId: string; attemptId: string } }, controlRevision: number) {
  const launch = await f.driver.get<{ fence_body: string; manager_epoch: number; identity_body: string; identity_hash: string }>("SELECT fence_body,manager_epoch,identity_body,identity_hash FROM eb_runtime_effects WHERE engagement_id=? AND run_id=? AND kind='launch'", p.engagementId, execution.fence.runId);
  await f.driver.run(
    "INSERT INTO eb_runtime_effects(effect_id,engagement_id,assignment_id,run_id,attempt_id,fence_body,kind,status,manager_epoch,request_revision,identity_body,identity_hash,idempotency_key,receipt_ref,applied_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    uuidv7(), p.engagementId, null, execution.fence.runId, execution.fence.attemptId, launch!.fence_body, "stop", "applied", launch!.manager_epoch, controlRevision, launch!.identity_body, launch!.identity_hash,
    `stop:${execution.fence.attemptId}`, `receipt:${uuidv7()}`, new Date().toISOString(),
  );
  await f.driver.run("UPDATE eb_planner_schedule SET pending_job_id=NULL,next_tick_at='1970-01-01T00:00:00.000Z',lease_until='1970-01-01T00:00:00.000Z' WHERE engagement_id=?", p.engagementId);
}

/** 走完 报告受理 -> 审核冻结 -> 分片审核 blocked -> Reviewer 运行物理收口，使分派进入 awaiting_planner。 */
async function blockedReviewAwaitingPlanner(f: F, p: P, assignment: { assignmentId: string; jobId: string; revision: number }) {
  const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
  const sessionId = `worker-${execution.fence.attemptId}`;
  await f.dispatch("artifact.session.bind", p.host, { engagement_id: p.engagementId, session_id: sessionId, root: f.engagementSessionRoot(p.engagementId, sessionId), mode: "run-bound", work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id });
  const reportBytes = Buffer.from("缺少验收证据的首次报告", "utf8");
  const reportArtifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, sessionId, reportBytes, p.host);
  let previousHash: string | null = null;
  for (const sequence of [1, 2]) {
    const appended = await f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence, previousHash, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "首次报告" }] } } });
    previousHash = appended.hash;
  }
  const content = { engagementId: p.engagementId, requestId: `final:${execution.fence.runId}`, expectedRevision: assignment.revision, assignmentId: assignment.assignmentId, fence: execution.fence, reportId: uuidv7(), submissionKind: "final" as const, reportBytesBase64: reportBytes.toString("base64"), checklistResults: [], evidenceRefs: [], historyWatermark: { sessionId, branchId: "main" as const, throughSequence: 2 } };
  const { reportBytesBase64: _bytes, ...fields } = content;
  const accepted = await f.dispatch("eb.report.accept", p.host, { ...fields, reportArtifactRef: reportArtifact.content_ref, payloadHash: digest(content) });
  const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  await f.dispatch("eb.review.freeze", p.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await f.dispatch("eb.review.query", p.host, query)).currentSnapshot!;
  const authorization = await p.call("eb.processing.authorize", { requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: 审核策略摘要 });
  const intent = {
    version: "eb.reviewer.execution/1" as const, executionId: `reviewer:${uuidv7()}`, reviewCaseId: query.reviewCaseId, shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`, assignmentId: assignment.assignmentId,
    reviewerPrincipal: "独立审核员", reportRevision: Number(accepted.reportRevision), sourceWatermark: 2, attemptId: execution.fence.attemptId, snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash,
    manifestHash: snapshot.taskManifestHash, policyDigest: 审核策略摘要, itemIds: snapshot.reviewItems.map(item => item.itemId), leaseExpiresAt: p.plan.plan.budgets.deadlineAt,
  };
  const { requestDigest: _digest, ...intentBody } = intent;
  const reviewerIntent = { ...intent, requestDigest: digest(intentBody) };
  const reviewerJob = await f.dispatch("eb.job.enqueue", p.host, { engagementId: p.engagementId, requestId: `job:${reviewerIntent.executionId}`, kind: "review", input: reviewerIntent, inputDigest: digest(reviewerIntent), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const reviewerExecution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: reviewerJob.jobId });
  await f.dispatch("eb.review.execution.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewerIntent.executionId, execution: reviewerExecution });
  await f.dispatch("eb.review.execution.result", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewerIntent.executionId, expectedRevision: 0, result: {
    version: 1, shardId: reviewerIntent.shardId, assignmentId: assignment.assignmentId, reviewerPrincipal: reviewerIntent.reviewerPrincipal, reportRevision: reviewerIntent.reportRevision, sourceWatermark: reviewerIntent.sourceWatermark,
    attemptId: reviewerIntent.attemptId, snapshotHash: reviewerIntent.snapshotHash, manifestHash: reviewerIntent.manifestHash, policyDigest: reviewerIntent.policyDigest,
    items: snapshot.reviewItems.map(item => ({ itemId: item.itemId, verdict: "blocked" as const })),
  } });
  // Reviewer 运行的物理收口（与 ez-buddy-planner-continuation 相同的最小链路）
  const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
  const reviewerFence = reviewerExecution.fence;
  const reviewerEffectId = uuidv7();
  await f.dispatch("eb.effect.request", p.host, { engagementId: p.engagementId, requestId: uuidv7(), ...manager, effectId: reviewerEffectId, runId: reviewerFence.runId, kind: "stop" as const, fence: reviewerFence, mode: "ensure" as const, physicalIdentity: { state: "unbound" as const } });
  const reviewerTarget = { ...manager, engagementId: p.engagementId, effectId: reviewerEffectId, runId: reviewerFence.runId, fence: reviewerFence, kind: "stop" as const };
  const reviewerClaim = await f.dispatch("eb.effect.claim", p.host, { ...reviewerTarget, requestId: uuidv7() });
  const proof = () => physicalProof({ ...f, engagementId: p.engagementId }, { state: "unbound" }, "absent");
  await f.dispatch("eb.effect.ack", p.host, signEbPhysical("eb.effect.ack", { ...reviewerTarget, requestId: uuidv7(), claimRef: reviewerClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof: await proof() }));
  await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...manager, engagementId: p.engagementId, requestId: uuidv7(), fence: reviewerFence, effectId: reviewerEffectId, claimRef: reviewerClaim.claimRef, observation: await proof(), outcome: "cancelled" as const }));
  // Solver 运行的物理收口
  const solverEffectId = String(accepted.stopEffectId);
  const solverTarget = { ...manager, engagementId: p.engagementId, effectId: solverEffectId, runId: execution.fence.runId, fence: execution.fence, kind: "stop" as const };
  const solverClaim = await f.dispatch("eb.effect.claim", p.host, { ...solverTarget, requestId: uuidv7() });
  await f.dispatch("eb.effect.ack", p.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof: await proof() }));
  await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...manager, engagementId: p.engagementId, requestId: uuidv7(), fence: execution.fence, effectId: solverEffectId, claimRef: solverClaim.claimRef, observation: await proof(), outcome: "cancelled" as const }));
  return { query, snapshot, execution };
}

test("continue_assignment 无条件把后继分派绑定进 active_assignment_ids：后续 sync 不会把假设错误重置为 untested", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest("你是只读规划器，只返回一次受限 JSON 决定。") });
    await syncHypotheses(f, p);
    const predecessor = await createPlannerAssignment(f, p, 0, p.budget, { hypothesisNodeIds: [SQLI], hypothesisCriterionItemIds: ["criterion:1"] });
    expect((await hypotheses(f, p)).find(item => item.nodeId === SQLI)).toMatchObject({ status: "verifying", activeAssignmentIds: [predecessor.assignmentId] });
    const { query, snapshot } = await blockedReviewAwaitingPlanner(f, p, predecessor);
    expect((await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: predecessor.assignmentId })).phase).toBe("awaiting_planner");

    const authorization = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const queued = await f.dispatch("eb.planner.tick", p.host, { version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch, recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration, processingAuthorizationRef: authorization.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest });
    const plannerSnap = await f.dispatch("eb.planner.snapshot", p.host, { engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 100 });
    const frozenReview = plannerSnap.items.find((item: { domain: string; id: string }) => item.domain === "review" && item.id === query.reviewCaseId);
    const content = { kind: "continue_assignment" as const, reviewCaseId: query.reviewCaseId, missingItemIds: frozenReview.value.missingItemIds, targets: [], reason: "独立审核确认缺少验收证据，需要新执行补证" };
    const decision = await prepareDecisionFor(f, p, "continue_assignment", { content }, queued);
    const receipt = await f.dispatch("eb.planner.commit", p.host, decision.request);
    const successor = receipt.effect as { successorAssignmentId: string };

    // 后继分派继承假设绑定：活动分派只剩后继，状态仍为 verifying
    const sqli = (await hypotheses(f, p)).find(item => item.nodeId === SQLI)!;
    expect(sqli).toMatchObject({ status: "verifying", activeAssignmentIds: [successor.successorAssignmentId] });
    expect((await manifestOf(f, p, successor.successorAssignmentId)).hypothesisNodeIds).toEqual([SQLI]);
    // 自愈不得把仍在验证的假设重置
    expect(await syncHypotheses(f, p)).toMatchObject({ mutated: false, releasedNodeIds: [] });
    expect((await hypotheses(f, p)).find(item => item.nodeId === SQLI)).toMatchObject({ status: "verifying", activeAssignmentIds: [successor.successorAssignmentId] });
  });
}, 180_000);

test("批量分片引用未知假设时与单条派发同口径以 conflict 拒绝，且不创建任何分派", async () => {
  await withEbAuthority(async f => {
    const { p, queued } = await prepareQueuedDecision(f, { count: 1, concurrencyLimit: 4, assetCount: 1, async beforeTick(_f, workbench) { await syncHypotheses(f, workbench); } });
    const assetId = p.assets.assets[0].assetId;
    const decision = await prepareDecisionFor(f, p, "dispatch_adaptive_batch", {
      content: { kind: "dispatch_adaptive_batch", targets: [], reason: "引用不存在的假设", workGroupId: "wg-hyp", groupSlug: "hyp", directiveBrief: "假设验证组", groupBudget: { tokens: 800, bytes: 8000, costMicros: 8000 }, completionMode: "quorum_wake",
        shards: [makeShard(assetId, 0, { hypothesisNodeIds: ["tree-does-not-exist"] })] },
    }, queued);
    await expect(f.dispatch("eb.planner.commit", p.host, decision.request)).rejects.toMatchObject({ code: "conflict" });
    expect((await hypotheses(f, p)).every(item => item.status === "untested" && item.activeAssignmentIds.length === 0)).toBe(true);
  });
}, 120_000);
