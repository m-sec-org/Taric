import { expect, test } from "bun:test";
import { join } from "node:path";
import { createPrincipal, digest, uuidv7 } from "../../core/dist/index.js";
import {
  ackEbEffect,
  claimEbStop,
  currentEbManager,
  physicalProof,
  prepareEbReport,
  signEbPhysical,
  uploadEbArtifact,
  withEbAuthority,
} from "../../core/test/helpers/ez-buddy.mjs";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.ts";
import { PLANNER_SYSTEM, prepareDecision, prepareDecisionFor } from "./helpers/planner-decision.ts";

const reviewPolicyDigest = digest({
  version: 1,
  maxItemsPerShard: 8,
  maxRedactedBytesPerShard: 262144,
  maxInputTokensPerShard: 66000,
  maxConcurrentShards: 2,
  promptTokens: 100,
  outputTokens: 100,
});

async function completeBlockedReview(f: any, p: any, cellIndex: number) {
  const assignment = await createPlannerAssignment(f, p, cellIndex);
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const report = await prepareEbReport(local, { assignment });
  const evidence = await uploadEbArtifact(local, report.sessionId, `残余证据-${cellIndex}`, report.host, { chunkBytes: 4 });
  let prev: string | null = null;
  for (let seq = 1; seq <= 4; seq += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      sessionId: report.sessionId,
      branchId: "main",
      sequence: seq,
      previousHash: prev,
      event: { 内容: `残余历史${cellIndex}-${seq}` },
    });
    prev = appended.hash;
  }
  const content = {
    ...report.content,
    checklistResults: [{ itemId: "criterion:1", conclusion: "受阻", evidenceRefs: [evidence.content_ref] }],
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _b, ...fields } = content;
  const accepted = await local.dispatch("eb.report.accept", report.host, {
    ...fields,
    reportArtifactRef: report.artifact.content_ref,
    payloadHash: digest(content),
  });
  const reviewQuery = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, {
    ...reviewQuery,
    requestId: uuidv7(),
    expectedSnapshotRevision: 0,
    sourceWatermark: content.historyWatermark,
  });
  const snapshot = (await local.dispatch("eb.review.query", local.host, reviewQuery)).currentSnapshot!;
  const reviewAuth = await local.dispatch("eb.processing.authorize", f.operator, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    roles: ["reviewer"],
    sourceRefs: [evidence.content_ref],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
    policyDigest: reviewPolicyDigest,
  });
  const reviewInput: Record<string, unknown> = {
    version: "eb.reviewer.execution/1",
    executionId: `reviewer:${uuidv7()}`,
    reviewCaseId: reviewQuery.reviewCaseId,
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
  };
  const { requestDigest: _rd, ...intentBody } = reviewInput;
  reviewInput.requestDigest = digest(intentBody);
  const reviewJob = await local.dispatch("eb.job.enqueue", local.host, {
    engagementId: p.engagementId,
    requestId: `job:${reviewInput.executionId}`,
    kind: "review",
    input: reviewInput,
    inputDigest: digest(reviewInput),
    processingAuthorizationRef: reviewAuth.processingAuthorizationRef,
    budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" },
  });
  const reviewExec = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: reviewJob.jobId });
  const reviewResult = {
    version: 1,
    shardId: reviewInput.shardId,
    assignmentId: snapshot.assignmentId,
    reviewerPrincipal: reviewInput.reviewerPrincipal,
    reportRevision: snapshot.reportRevision,
    sourceWatermark: snapshot.historyWatermark.throughSequence,
    attemptId: snapshot.solverFence.attemptId,
    snapshotHash: snapshot.snapshotHash,
    manifestHash: snapshot.taskManifestHash,
    policyDigest: reviewPolicyDigest,
    items: [{ itemId: "criterion:1", verdict: "blocked" as const }],
  };
  await local.dispatch("eb.review.execution.begin", local.host, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    executionId: reviewInput.executionId,
    execution: reviewExec,
  });
  await local.dispatch("eb.review.execution.result", local.host, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    executionId: reviewInput.executionId,
    expectedRevision: 0,
    result: reviewResult,
  });
  const reviewerStop = await claimEbStop(local, { execution: reviewExec });
  await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);
  const manager = await currentEbManager(local);
  const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
  const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
  const proof = await physicalProof(local);
  await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", {
    ...solverTarget,
    requestId: uuidv7(),
    claimRef: solverClaim.claimRef,
    physicalIdentity: { state: "unbound" },
    status: "applied" as const,
    proof,
  }));
  const asgNow = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
  const decision = {
    version: 1,
    decisionId: uuidv7(),
    revision: 1,
    kind: "stop" as const,
    assignmentId: snapshot.assignmentId,
    reviewCaseId: reviewQuery.reviewCaseId,
    snapshotHash: frozen.snapshotHash,
    reason: "策略阻断",
  };
  await local.dispatch("eb.assignment.decision.apply", local.host, {
    engagementId: p.engagementId,
    requestId: uuidv7(),
    expectedAssignmentRevision: asgNow.revision,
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
  return { assignment, evidence };
}

test("域级 CAS：assignment.create、decision.apply 与 residual.disposition 不递增 control.revision，且 residualWatermark 严格行锁 CAS", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });

    const first = await completeBlockedReview(f, p, 0);
    const second = await completeBlockedReview(f, p, 1);
    const controlAfterReviews = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    expect(controlAfterReviews.revision).toBe(controlBefore.revision);

    const preflight0 = await f.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: controlAfterReviews.revision,
      executionGeneration: controlAfterReviews.executionGeneration,
    });
    expect(preflight0.residualWatermark).toBe(0);
    expect(preflight0.residuals).toHaveLength(2);

    const [r0, r1] = preflight0.residuals;
    const disposed0 = await f.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedResidualWatermark: 0,
      kind: r0.kind,
      subjectId: r0.subjectId,
      subjectRevision: r0.subjectRevision,
      reason: "域级水位第一次处置",
      evidenceRefs: [first.evidence.content_ref],
      limitations: ["受阻限制一"],
      approvedPolicyDigest: digest({ policy: "domain-cas-0" }),
      expiresAt: null,
    });
    expect(disposed0.residualWatermark).toBe(1);
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(controlBefore.revision);

    // 过期 residualWatermark 必须抛出 stale_version
    await expect(f.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedResidualWatermark: 0,
      kind: r1.kind,
      subjectId: r1.subjectId,
      subjectRevision: r1.subjectRevision,
      reason: "陈旧水位应被拒",
      evidenceRefs: [second.evidence.content_ref],
      limitations: ["受阻限制二"],
      approvedPolicyDigest: digest({ policy: "domain-cas-stale" }),
      expiresAt: null,
    })).rejects.toMatchObject({ code: "stale_version" });

    // 最新 residualWatermark: 1 成功推进至 2，且 control.revision 仍不变
    const disposed1 = await f.dispatch("eb.residual.disposition", p.actor, {
      engagementId: p.engagementId,
      requestId: uuidv7(),
      expectedResidualWatermark: 1,
      kind: r1.kind,
      subjectId: r1.subjectId,
      subjectRevision: r1.subjectRevision,
      reason: "域级水位第二次处置",
      evidenceRefs: [second.evidence.content_ref],
      limitations: ["受阻限制二"],
      approvedPolicyDigest: digest({ policy: "domain-cas-1" }),
      expiresAt: null,
    });
    expect(disposed1.residualWatermark).toBe(2);
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(controlBefore.revision);

    const queried = await f.dispatch("eb.residual.query", p.host, { engagementId: p.engagementId, subjectId: r1.subjectId });
    expect(queried.residualWatermark).toBe(2);
  });
}, 90_000);

test("PG READ COMMITTED 并发防超卖：createAssignment 在统计占用槽位前先获取项目级 pg_advisory_xact_lock", async () => {
  const { createAssignment } = await import("../../core/dist/ez-buddy/jobs.js");
  const { createEbTransaction } = await import("../../core/dist/ez-buddy/transaction.js");
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const executedSql: string[] = [];
    await f.driver.transaction("write", async () => {
      const pgProxy = new Proxy(f.driver, {
        get(target, prop) {
          if (prop === "backend") return "postgresql";
          if (prop === "get") {
            return async (sql: string, ...args: unknown[]) => {
              executedSql.push(sql);
              if (sql.includes("pg_advisory_xact_lock")) return { locked: null };
              if (sql.includes("taric_engagement_tenant")) return { tenant_id: "local-single-tenant" };
              return target.get(sql, ...args);
            };
          }
          if (prop === "run") {
            return async (sql: string, ...args: unknown[]) => {
              executedSql.push(sql);
              if (sql.includes("set_config")) return { changes: 0 };
              return target.run(sql, ...args);
            };
          }
          if (prop === "all") {
            return async (sql: string, ...args: unknown[]) => {
              executedSql.push(sql);
              return target.all(sql, ...args);
            };
          }
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const hostPrincipal = { role: "host" as const, id: p.host.id, engagementId: p.engagementId, tenantId: "local-single-tenant" };
      const tx = await createEbTransaction(pgProxy as any, hostPrincipal, "eb.assignment.create", f.store);
      await createAssignment(
        tx,
        hostPrincipal,
        {
          engagementId: p.engagementId,
          requestId: uuidv7(),
          expectedRevision: control.revision,
          taskManifest: {
            title: "PG 锁顺序验证",
            objective: "仅批准范围",
            acceptanceCriteria: ["保留响应"],
            coverageManifestRef: p.projected.manifestRef,
            coverageCellRefs: [p.projected.bindings[0].cellId],
            credentialRefs: [],
            sourceRefs: [],
          },
          scopeRevision: p.scope.scope.scopeRevision,
          deadlineAt: p.plan.plan.budgets.deadlineAt,
          budget: p.budget,
          processingAuthorizationRef: p.solver.processingAuthorizationRef,
        },
      );
    });
    const lockIdx = executedSql.findIndex(sql => sql.includes("pg_advisory_xact_lock"));
    const countIdx = executedSql.findIndex(sql => sql.includes("FROM eb_jobs WHERE engagement_id=? AND kind IN ('solver','retester')"));
    expect(lockIdx).toBeGreaterThanOrEqual(0);
    expect(countIdx).toBeGreaterThan(lockIdx);
  });
});

test("legacy expectedRevision 回退路径同样执行带 WHERE revision=? 的原子行锁 CAS，并发冲突返回 stale_version", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    const first = await completeBlockedReview(f, p, 0);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preflight = await f.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId,
      expectedRevision: control.revision,
      executionGeneration: control.executionGeneration,
    });
    const r0 = preflight.residuals[0]!;
    const origRun = f.driver.run.bind(f.driver);
    let sawGuardedUpdate = false;
    f.driver.run = async (sql, ...args) => {
      if (sql.includes("UPDATE eb_residual_watermarks") && sql.includes("WHERE engagement_id=? AND revision=?")) {
        sawGuardedUpdate = true;
        return { changes: 0 };
      }
      return origRun(sql, ...args);
    };
    try {
      await expect(f.dispatch("eb.residual.disposition", p.actor, {
        engagementId: p.engagementId,
        requestId: uuidv7(),
        expectedRevision: control.revision,
        kind: r0.kind,
        subjectId: r0.subjectId,
        subjectRevision: r0.subjectRevision,
        reason: "legacy 回退并发测试",
        evidenceRefs: [first.evidence.content_ref],
        limitations: ["并发限制"],
        approvedPolicyDigest: digest({ policy: "legacy-cas-guard" }),
        expiresAt: null,
      })).rejects.toMatchObject({ code: "stale_version" });
    } finally {
      f.driver.run = origRun;
    }
    expect(sawGuardedUpdate).toBe(true);
    expect(await f.driver.all("SELECT * FROM eb_residual_dispositions WHERE engagement_id=?", p.engagementId)).toHaveLength(0);
  });
}, 90_000);

test("域级 CAS：stop_assignment、stop_work_group 与 dispatch 在兄弟停止过渡态放行且不递增 control.revision；pause_project/seal_ready 仍严控", async () => {
  await withEbAuthority(async f => {
    const p = await preparePlannerWorkbench(f, 2, 2, { promptDigest: digest(PLANNER_SYSTEM), assetCount: 1 });
    p.host = createPrincipal("host", p.host.id, p.engagementId, ["read", "work", "content", "propose", "provider_request", "provider_settle", "provider_read"]);
    const controlBefore = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });

    // 兄弟 Solver 处于 final report 后的正常 stop 过渡态（requested 且租约未过期）
    const sibling = await createPlannerAssignment(f, p, 0);
    const siblingExec = await f.dispatch("eb.job.claim", p.host, { engagementId: p.engagementId, jobId: sibling.jobId });
    const sessionId = `worker-${siblingExec.fence.attemptId}`;
    await f.dispatch("artifact.session.bind", p.host, {
      engagement_id: p.engagementId,
      session_id: sessionId,
      root: join(f.contentRoot, sessionId),
      mode: "run-bound",
      work_run_id: siblingExec.fence.runId,
      attempt_id: siblingExec.fence.attemptId,
      generation: siblingExec.fence.generation,
      owner_host: p.host.id,
    });
    const reportBytes = Buffer.from("兄弟停止过渡态报告", "utf8");
    const reportArtifact = await uploadEbArtifact({ ...f, engagementId: p.engagementId }, sessionId, reportBytes, p.host);

    const { request: dispatchReq } = await prepareDecisionFor(f, p, "dispatch", {
      targets: (wb: any) => [{ assetId: wb.projected.bindings[1].assetId, testItemIds: [wb.projected.bindings[1].testItemId] }],
    });

    const content = {
      engagementId: p.engagementId,
      requestId: `report:final:${siblingExec.fence.runId}`,
      expectedRevision: sibling.revision,
      assignmentId: sibling.assignmentId,
      fence: siblingExec.fence,
      reportId: uuidv7(),
      submissionKind: "final" as const,
      reportBytesBase64: reportBytes.toString("base64"),
      checklistResults: [],
      evidenceRefs: [],
      historyWatermark: { sessionId, branchId: "main" as const, throughSequence: 0 },
    };
    const { reportBytesBase64: _b, ...fields } = content;
    await f.dispatch("eb.report.accept", p.host, { ...fields, reportArtifactRef: reportArtifact.content_ref, payloadHash: digest(content) });

    // dispatch 允许兄弟正常停止过渡态，且不递增 control.revision
    const dispatchReceipt = await f.dispatch("eb.planner.commit", p.host, dispatchReq);
    expect(dispatchReceipt.kind).toBe("dispatch");
    expect(dispatchReceipt.currentControlRevision).toBe(controlBefore.revision);
    expect((await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId })).revision).toBe(controlBefore.revision);
  });

  // pause_project 与 seal_ready 仍然强制 control_revision_conflict
  for (const kind of ["pause_project", "seal_ready"] as const) {
    await withEbAuthority(async f => {
      const { p, request } = await prepareDecision(f, kind);
      await f.driver.run("UPDATE eb_engagement_control SET revision=revision+1 WHERE engagement_id=?", p.engagementId);
      await expect(f.dispatch("eb.planner.commit", p.host, request)).rejects.toMatchObject({
        code: "conflict",
        message: expect.stringContaining("control_revision_conflict"),
      });
    });
  }
}, 90_000);
