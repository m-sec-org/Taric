import { expect, test } from "bun:test";
import { digest, uuidv7 } from "@taric/core";
import { createPrincipal } from "../../core/dist/index.js";
import { currentEbManager, physicalProof, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";
import { prepareDecisionFor } from "./helpers/planner-decision.js";
import { join } from "node:path";

const 哈希 = (value: unknown) => digest(value);
const 审核策略 = { maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, promptTokens: 100, outputTokens: 100 };
const 审核策略摘要 = 哈希({ version: 1, ...审核策略, maxConcurrentShards: 2 });

async function 补充完整停止(f, engagementId: string, host: { id: string }, fence: Record<string, unknown>) {
  const manager = await currentEbManager({ ...f, engagementId });
  const effectId = uuidv7();
  await f.dispatch("eb.effect.request", host, { engagementId, requestId: uuidv7(), ...manager, effectId, runId: fence.runId, kind: "stop" as const, fence, mode: "ensure" as const, physicalIdentity: { state: "unbound" as const } });
  const target = { ...manager, engagementId, effectId, runId: fence.runId, fence, kind: "stop" as const };
  const claim = await f.dispatch("eb.effect.claim", host, { ...target, requestId: uuidv7() });
  const proof = await physicalProof({ ...f, engagementId }, { state: "unbound" }, "absent");
  await f.dispatch("eb.effect.ack", host, signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
  await f.dispatch("eb.execution.reconcile", host, signEbPhysical("eb.execution.reconcile", { ...manager, engagementId, requestId: uuidv7(), fence, effectId, claimRef: claim.claimRef, observation: proof, outcome: "cancelled" as const }));
}

test("missing证据的权威continuation保留旧账目并创建可领取后继", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: 哈希("你是只读规划器，只返回一次受限 JSON 决定。") });
    const assignment = await createPlannerAssignment(f, p);
    const execution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: assignment.jobId });
    const sessionId = `worker-${execution.fence.attemptId}`;
    await f.dispatch("artifact.session.bind", p.host, {
      engagement_id: p.engagementId, session_id: sessionId, root: f.engagementSessionRoot(p.engagementId, sessionId), mode: "run-bound",
      work_run_id: execution.fence.runId, attempt_id: execution.fence.attemptId, generation: execution.fence.generation, owner_host: p.host.id,
    });
    const reportBytes = Buffer.from("缺少验收证据的首次报告", "utf8");
    const reportArtifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, sessionId, reportBytes, p.host);
    let previousHash: string | null = null;
    for (const sequence of [1, 2]) {
      const appended = await f.dispatch("eb.history.append", p.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId, branchId: "main", sequence, previousHash, event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `首次执行历史${sequence}` }], timestamp: sequence } } });
      previousHash = appended.hash;
    }
    const content = {
      engagementId: p.engagementId, requestId: `final:${execution.fence.runId}`, expectedRevision: assignment.revision, assignmentId: assignment.assignmentId,
      fence: execution.fence, reportId: uuidv7(), submissionKind: "final" as const, reportBytesBase64: reportBytes.toString("base64"),
      checklistResults: [], evidenceRefs: [], historyWatermark: { sessionId, branchId: "main" as const, throughSequence: 2 },
    };
    const { reportBytesBase64: _bytes, ...fields } = content;
    const accepted = await f.dispatch("eb.report.accept", p.host, { ...fields, reportArtifactRef: reportArtifact.content_ref, payloadHash: 哈希(content) });
    const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
    await f.dispatch("eb.review.freeze", p.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
    const snapshot = (await f.dispatch("eb.review.query", p.host, query)).currentSnapshot!;
    expect(snapshot.missingChecklistItems).toEqual(["criterion:1"]);
    const reviewerAuthorization = await p.call("eb.processing.authorize", {
      requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [], expiresAt: p.plan.plan.budgets.deadlineAt,
      budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: 审核策略摘要,
    });
    const intent = {
      version: "eb.reviewer.execution/1" as const, executionId: `reviewer:${uuidv7()}`, reviewCaseId: query.reviewCaseId,
      shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`, assignmentId: assignment.assignmentId,
      reviewerPrincipal: "独立审核员", reportRevision: Number(accepted.reportRevision), sourceWatermark: 2,
      attemptId: execution.fence.attemptId, snapshotRevision: snapshot.snapshotRevision, snapshotHash: snapshot.snapshotHash,
      manifestHash: snapshot.taskManifestHash, policyDigest: 审核策略摘要, itemIds: snapshot.reviewItems.map(item => item.itemId),
      leaseExpiresAt: p.plan.plan.budgets.deadlineAt,
    };
    const { requestDigest: _digest, ...intentBody } = intent;
    const reviewerIntent = { ...intent, requestDigest: 哈希(intentBody) };
    const reviewerJob = await f.dispatch("eb.job.enqueue", p.host, {
      engagementId: p.engagementId, requestId: `job:${reviewerIntent.executionId}`, kind: "review", input: reviewerIntent,
      inputDigest: 哈希(reviewerIntent), processingAuthorizationRef: reviewerAuthorization.processingAuthorizationRef,
      budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    });
    const reviewerExecution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: reviewerJob.jobId });
    await f.dispatch("eb.review.execution.begin", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewerIntent.executionId, execution: reviewerExecution });
    const blocked = {
      version: 1 as const, shardId: reviewerIntent.shardId, assignmentId: assignment.assignmentId, reviewerPrincipal: reviewerIntent.reviewerPrincipal,
      reportRevision: reviewerIntent.reportRevision, sourceWatermark: reviewerIntent.sourceWatermark, attemptId: reviewerIntent.attemptId,
      snapshotHash: reviewerIntent.snapshotHash, manifestHash: reviewerIntent.manifestHash, policyDigest: reviewerIntent.policyDigest,
      items: snapshot.reviewItems.map(item => ({ itemId: item.itemId, verdict: "blocked" as const })),
    };
    await f.dispatch("eb.review.execution.result", p.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: reviewerIntent.executionId, expectedRevision: 0, result: blocked });
    await 补充完整停止(f, p.engagementId, p.host, reviewerExecution.fence);
    expect((await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: assignment.assignmentId })).phase).toBe("awaiting_planner");

    const manager = await currentEbManager({ ...f, engagementId: p.engagementId });
    const target = { ...manager, effectId: String(accepted.stopEffectId), runId: execution.fence.runId, fence: execution.fence, kind: "stop" as const };
    const claim = await f.dispatch("eb.effect.claim", p.host, { ...target, requestId: uuidv7() });
    const proof = await physicalProof({ ...f, engagementId: p.engagementId }, { state: "unbound" }, "absent");
    await f.dispatch("eb.effect.ack", p.host, signEbPhysical("eb.effect.ack", { ...target, requestId: uuidv7(), claimRef: claim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    await f.dispatch("eb.execution.reconcile", p.host, signEbPhysical("eb.execution.reconcile", { ...manager, requestId: uuidv7(), fence: execution.fence, effectId: target.effectId, claimRef: claim.claimRef, observation: proof, outcome: "cancelled" }));
    const oldDecision = { version: 1 as const, decisionId: uuidv7(), revision: 1, kind: "continue" as const, assignmentId: assignment.assignmentId, reviewCaseId: query.reviewCaseId, snapshotHash: snapshot.snapshotHash, reason: "不能把blocked伪装verified" };
    await expect(f.dispatch("eb.assignment.decision.apply", p.host, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: Number((await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: assignment.assignmentId })).revision),
      decision: oldDecision, physicalStop: { ...proof.observation, assignmentId: assignment.assignmentId, decisionId: oldDecision.decisionId, runId: execution.fence.runId, attemptId: execution.fence.attemptId, generation: execution.fence.generation, managerEpoch: manager.managerEpoch },
    })).rejects.toMatchObject({ code: "conflict" });

    const authorization = await p.call("eb.processing.authorize", p.authorizationInput);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const queued = await f.dispatch("eb.planner.tick", p.host, {
      version: "eb.planner.tick/1", engagementId: p.engagementId, requestId: uuidv7(), managerEpoch: control.managerEpoch,
      recoveryIncarnation: control.recoveryIncarnation, executionGeneration: control.executionGeneration,
      processingAuthorizationRef: authorization.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest,
    });
    expect(queued.outcome).toBe("queued");
    const plannerSnap = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "read", snapshotId: queued.snapshotId, snapshotDigest: queued.snapshotDigest, limit: 100,
    });
    const frozenReview = plannerSnap.items.find((item: { domain: string; id: string }) => item.domain === "review" && item.id === query.reviewCaseId);
    expect(frozenReview?.value.missingItemIds).toEqual(["criterion:1"]);
    expect(frozenReview?.value.nonVerifiedItems).toEqual([{ itemId: "criterion:1", verdict: "blocked" }]);
    const decisionContent = { kind: "continue_assignment" as const, reviewCaseId: query.reviewCaseId, missingItemIds: frozenReview.value.missingItemIds, targets: [], reason: "独立审核确认缺少验收证据，需要新执行补证" };
    const request = (await prepareDecisionFor(f, p, "continue_assignment", { content: decisionContent }, queued)).request;

    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    expect(receipt).toMatchObject({ kind: "continue_assignment", effect: { kind: "assignment_continuation", predecessorAssignmentId: assignment.assignmentId, missingItemIds: ["criterion:1"] } });
    const successor = receipt.effect;
    expect((await f.dispatch("eb.assignment.query", p.host, { engagementId: p.engagementId, assignmentId: assignment.assignmentId })).phase).toBe("handed_off");
    // 已移交（handed_off）前身分派的历史审核案例不得继续作为 awaiting_planner 出现在后续 Planner 快照 review 域，避免 Planner 重复续派无法 seal_ready。
    const afterHandoffSnap = await f.dispatch("eb.planner.snapshot", p.host, {
      engagementId: p.engagementId, mode: "create", requestId: uuidv7(),
      processingAuthorizationRef: authorization.processingAuthorizationRef, policyDigest: p.authorizationInput.policyDigest, limit: 200,
    });
    expect(afterHandoffSnap.items.find((item: { domain: string; id: string }) => item.domain === "review" && item.id === query.reviewCaseId)).toBeUndefined();
    expect((await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: assignment.jobId })).status).toBe("completed");
    expect((await f.dispatch("eb.job.query", p.host, { engagementId: p.engagementId, jobId: successor.jobId })).status).toBe("queued");
    const successorExecution = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: successor.jobId });
    expect(successorExecution.fence.runId).not.toBe(execution.fence.runId);
    expect(successorExecution.fence.attemptId).not.toBe(execution.fence.attemptId);
    const lineage = await f.driver.get("SELECT * FROM eb_assignment_continuations WHERE engagement_id=?", p.engagementId);
    expect(lineage).toMatchObject({ predecessor_assignment_id: assignment.assignmentId, successor_assignment_id: successor.successorAssignmentId, review_case_id: query.reviewCaseId, snapshot_hash: snapshot.snapshotHash });
    const residual = await f.dispatch("eb.residual.query", p.host, { engagementId: p.engagementId, subjectId: assignment.assignmentId });
    expect(residual.subjectRevision).toMatch(/^sha256:[0-9a-f]{64}$/);
    const residualControl = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await f.dispatch("eb.residual.disposition", f.operator, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: residualControl.revision,
      subjectId: assignment.assignmentId, subjectRevision: residual.subjectRevision, kind: "terminal",
      evidenceRefs: [reportArtifact.content_ref], reason: "handed_off前身保留权威限制进入最终化清单",
      limitations: ["前身报告不作为已验证结论"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    });
    await f.dispatch("eb.job.commit", p.host, { engagementId: p.engagementId, requestId: uuidv7(), execution: successorExecution, result: { summary: "后继执行已收敛" } });
    await 补充完整停止(f, p.engagementId, p.host, successorExecution.fence);
    await f.closeAndReopen();
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    expect(await f.dispatch("eb.planner.commit", p.host, request)).toEqual(receipt);
  });
}, 30_000);
