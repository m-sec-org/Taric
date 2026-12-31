import { expect, test } from "bun:test";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecisionFor } from "./helpers/planner-decision.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

test("零线索项目受理报告与审核裁决后必须推进可审计业务水位并阻塞封板；50 条 roster 与 20 条 collab_board 不造成自追尾；空观察 complete 推进水位解封", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const assignment = await createPlannerAssignment(f, p);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const report = await prepareEbReport(local, { assignment });
    const evidence = await uploadEbArtifact(local, report.sessionId, "零线索场景可审核证据", report.host, { chunkBytes: 4 });
    let previousHash: string | null = null;
    for (let sequence = 1; sequence <= 4; sequence += 1) {
      const appended = await local.dispatch("eb.history.append", local.host, {
        engagementId: p.engagementId,
        requestId: uuidv7(),
        sessionId: report.sessionId,
        branchId: "main",
        sequence,
        previousHash,
        event: { 内容: `历史${sequence}` },
      });
      previousHash = appended.hash;
    }
    const content = {
      ...report.content,
      checklistResults: [{ itemId: "criterion:1", conclusion: "已验证", evidenceRefs: [evidence.content_ref] }],
      evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
    };
    const { reportBytesBase64: _bytes, ...fields } = content;
    const accepted = await local.dispatch("eb.report.accept", report.host, {
      ...fields,
      reportArtifactRef: report.artifact.content_ref,
      payloadHash: digest(content),
    });

    // 确认项目 0 条线索，但 eb.report.accept 已同事务写入 domain="report" 事件，auditableEventWatermark > 0
    const leads = await local.dispatch("eb.lead.query", local.host, { engagementId: p.engagementId, limit: 20 });
    expect(leads.items).toHaveLength(0);
    const barrierAfterReport = await local.dispatch("eb.audit.observation.barrier", local.host, { engagementId: p.engagementId });
    expect(barrierAfterReport.auditableEventWatermark).toBeGreaterThan(0);
    expect(barrierAfterReport.auditedWatermark).toBe(0);

    // 完成独立审核与 review_decision，确认 review_decision 也同事务推进可审计水位
    const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
    const frozen = await local.dispatch("eb.review.freeze", local.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
    const snapshot = (await local.dispatch("eb.review.query", local.host, query)).currentSnapshot!;
    const authorization = await local.dispatch("eb.processing.authorize", f.operator, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      roles: ["reviewer"],
      sourceRefs: [evidence.content_ref],
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
      policyDigest: reviewPolicyDigest,
    });
    const revInput = {
      version: "eb.reviewer.execution/1",
      executionId: `reviewer:${uuidv7()}`,
      reviewCaseId: query.reviewCaseId,
      shardId: `${assignment.assignmentId}:r${accepted.reportRevision}:shard-1`,
      assignmentId: assignment.assignmentId,
      reviewerPrincipal: "独立审核员",
      snapshotRevision: frozen.snapshotRevision,
      snapshotHash: frozen.snapshotHash,
      reportRevision: accepted.reportRevision,
      sourceWatermark: content.historyWatermark.throughSequence,
      attemptId: report.execution.fence.attemptId,
      manifestHash: snapshot.taskManifestHash,
      policyDigest: reviewPolicyDigest,
      itemIds: ["criterion:1"],
      leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    } as Record<string, unknown>;
    const { requestDigest: _rd, ...revBody } = revInput;
    revInput.requestDigest = digest(revBody);
    const revJob = await local.dispatch("eb.job.enqueue", local.host, {
      engagementId: p.engagementId,
      requestId: `job:${revInput.executionId}`,
      kind: "review",
      input: revInput,
      inputDigest: digest(revInput),
      processingAuthorizationRef: authorization.processingAuthorizationRef,
      budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    });
    const revExec = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: revJob.jobId });
    const revResult = {
      version: 1,
      shardId: revInput.shardId,
      assignmentId: snapshot.assignmentId,
      reviewerPrincipal: revInput.reviewerPrincipal,
      reportRevision: snapshot.reportRevision,
      sourceWatermark: snapshot.historyWatermark.throughSequence,
      attemptId: snapshot.solverFence.attemptId,
      snapshotHash: snapshot.snapshotHash,
      manifestHash: snapshot.taskManifestHash,
      policyDigest: reviewPolicyDigest,
      items: [{ itemId: "criterion:1", verdict: "verified" as const }],
    };
    await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: revInput.executionId, execution: revExec });
    await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: revInput.executionId, expectedRevision: 0, result: revResult });
    const reviewerStop = await claimEbStop(local, { execution: revExec });
    await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
    const manager = await currentEbManager(local);
    const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
    const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
    const proof = await physicalProof(local);
    await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    const assignmentAfter = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: query.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "审核通过并停止旧执行" };
    await local.dispatch("eb.assignment.decision.apply", local.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedAssignmentRevision: assignmentAfter.revision,
      decision,
      physicalStop: {
        assignmentId: snapshot.assignmentId,
        decisionId: decision.decisionId,
        runId: snapshot.solverFence.runId,
        attemptId: snapshot.solverFence.attemptId,
        generation: snapshot.solverFence.generation,
        managerEpoch: snapshot.solverFence.managerEpoch,
        ...proof.observation,
      },
    });

    const barrierAfterDecision = await local.dispatch("eb.audit.observation.barrier", local.host, { engagementId: p.engagementId });
    expect(barrierAfterDecision.auditableEventWatermark).toBeGreaterThan(barrierAfterReport.auditableEventWatermark);
    const businessWatermark = Number(barrierAfterDecision.auditableEventWatermark);

    // 写入 50 条 roster 与 20 条 collab_board 事件：绝不得推高 auditableEventWatermark
    for (let i = 0; i < 50; i += 1) {
      await local.dispatch("eb.roster.upsert", local.host, {
        engagementId: p.engagementId,
        requestId: `roster-noise-${i}`,
        name: `solver-noise-${i % 5}`,
        roleKind: "solver",
        state: i % 2 === 0 ? "working" : "waiting",
        workGroupId: "wg-web",
        assignmentId: null,
        currentNodeId: null,
        modelProfileRef: null,
      });
    }
    // 噪声成员最终不得悬空：仍处 working 的执行成员会被 roster_dangling 阻断封板（SP-4 Task 3），这里按真实生命周期显式退役。
    for (const name of ["solver-noise-1", "solver-noise-3"]) {
      await local.dispatch("eb.roster.upsert", local.host, {
        engagementId: p.engagementId,
        requestId: `roster-noise-retired-${name}`,
        name,
        roleKind: "solver",
        state: "retired",
        workGroupId: "wg-web",
        assignmentId: null,
        currentNodeId: null,
        modelProfileRef: null,
      });
    }
    for (let i = 0; i < 20; i += 1) {
      await local.dispatch("eb.collab.board.append", local.host, {
        engagementId: p.engagementId,
        requestId: `collab-noise-${i}`,
        messageId: uuidv7(),
        kind: "milestone_handoff",
        authorMember: "observer",
        mentions: [],
        workGroupId: null,
        assignmentId: null,
        sourceRefs: [digest(`noise-${i}`)],
        trustTier: "model_summary",
        confidence: "inferred",
        summary: `协同噪音消息 ${i}`,
        correlationId: `noise-${i}`,
        hopCount: 0,
        payloadDigest: digest({ noise: i }),
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      });
    }
    const barrierAfterNoise = await local.dispatch("eb.audit.observation.barrier", local.host, { engagementId: p.engagementId });
    expect(barrierAfterNoise.auditableEventWatermark).toBe(businessWatermark);

    // Planner 提交 seal_ready 后，即使从未写入任何审计观察，也不得因 auditLaneActive === false 放行封板
    const planner = await prepareDecisionFor(f, p, "seal_ready");
    const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
    const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });

    const preflightBlocked = await local.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preflightBlocked.blockers).toContain("observer_watermark_lag");
    await expect(local.dispatch("eb.finalization.seal", p.host, {
      requestId: "seal:blocked-by-lag",
      expectedRevision: control.revision,
      engagementId: p.engagementId,
      executionGeneration: control.executionGeneration,
      scopeRevision: planner.request.decision.scopeRevision,
      taskManifestRevision: planner.request.decision.planRevision,
      candidateIntakeWatermark: 0,
      dispositionWatermark: 0,
      residualManifestDigest: preflightBlocked.residualManifestDigest,
      plannerDecisionRef: plannerReceipt.decisionId,
    })).rejects.toMatchObject({ code: "conflict" });

    // 入队一条 model_audit 作业并完成（0 条观察），调用 eb.audit.observation.complete 推进权威水位
    const auditAuth = await local.dispatch("eb.processing.authorize", f.operator, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      roles: ["board"],
      sourceRefs: [],
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
      policyDigest: digest({ lane: "model_audit_complete_test" }),
      subjectPrincipal: p.host.id,
    });
    const board = await local.dispatch("eb.board.open", p.host, {
      engagementId: p.engagementId,
      scopeId: "observer-audit:engagement",
      assignmentId: null,
      executionGeneration: control.executionGeneration,
    });
    const auditInput = {
      engagementId: p.engagementId,
      scopeId: "observer-audit:engagement",
      assignmentId: null,
      executionGeneration: control.executionGeneration,
      baseRevision: board.revision,
      assignmentRevision: 1,
      eventFrom: 1,
      eventThrough: businessWatermark,
      sourceRefs: [{ ref: "domain-event:1", hash: digest("ev-1"), watermark: 1, visibility: "shared", assignmentId: null }],
      policyRevision: "board/1",
      board,
      observation: { phase: "model_audit", scopeRevision: planner.request.decision.scopeRevision },
      processingAuthorizationRef: auditAuth.processingAuthorizationRef,
      budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
    };
    const auditJob = await local.dispatch("eb.job.enqueue", p.host, {
      engagementId: p.engagementId,
      requestId: `model-audit:${control.executionGeneration}:${businessWatermark}:a0`,
      kind: "board",
      input: auditInput,
      inputDigest: digest(auditInput),
      processingAuthorizationRef: auditAuth.processingAuthorizationRef,
      budget: { tokens: 1000, bytes: 10000, costMicros: 1000, currency: "USD" },
    });
    const auditExec = await local.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: auditJob.jobId });
    await local.dispatch("eb.job.commit", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      execution: auditExec,
      result: { mode: "NO_CHANGE", processedWatermark: businessWatermark },
    });

    // 与冻结 input.eventThrough 不一致的 eventThrough 必须被拒绝
    await expect(local.dispatch("eb.audit.observation.complete", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      jobId: auditJob.jobId,
      eventThrough: businessWatermark + 1,
    })).rejects.toMatchObject({ code: "validation_error" });

    // 按冻结 eventThrough 完成审计（即便 0 条 auditObservations），推进权威水位并解封
    // 在调用 complete 之前，barrier 必须暴露 unreconciledCompletedJob（防 C-2 死锁恢复）
    const barrierBeforeComplete = await local.dispatch("eb.audit.observation.barrier", local.host, { engagementId: p.engagementId });
    expect(barrierBeforeComplete.unreconciledCompletedJob).toEqual({
      jobId: auditJob.jobId,
      eventThrough: businessWatermark,
    });

    const completed = await local.dispatch("eb.audit.observation.complete", p.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      jobId: auditJob.jobId,
      eventThrough: businessWatermark,
    });
    expect(completed.auditedWatermark).toBe(businessWatermark);
    expect(completed.completedRuns).toBe(1);

    const barrierDone = await local.dispatch("eb.audit.observation.barrier", local.host, { engagementId: p.engagementId });
    expect(barrierDone.auditedWatermark).toBe(businessWatermark);
    expect(barrierDone.completedRuns).toBe(1);
    expect(barrierDone.unreconciledCompletedJob).toBeNull();

    // 封板预检清零，成功 seal
    const preflightClear = await local.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    expect(preflightClear.blockers).toEqual([]);
    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "seal:after-audit-complete",
      expectedRevision: control.revision,
      engagementId: p.engagementId,
      executionGeneration: control.executionGeneration,
      scopeRevision: planner.request.decision.scopeRevision,
      taskManifestRevision: planner.request.decision.planRevision,
      candidateIntakeWatermark: 0,
      dispositionWatermark: 0,
      residualManifestDigest: preflightClear.residualManifestDigest,
      plannerDecisionRef: plannerReceipt.decisionId,
    });
    expect(sealed.phase).toBe("source_set_frozen");
  });
});
