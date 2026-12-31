import { expect, test } from "bun:test";
import { EZ_BUDDY_WORKBENCH_VERSION, operationContract } from "@taric/schemas";
import { validateContract } from "@taric/core";
import { createHash } from "node:crypto";
import { digest, uuidv7 } from "../../core/dist/index.js";
import { ackEbEffect, claimEbStop, currentEbManager, physicalProof, prepareEbReport, signEbPhysical, uploadEbArtifact, withEbAuthority } from "../../core/test/helpers/ez-buddy.mjs";
import { PLANNER_SYSTEM, prepareDecision, prepareDecisionFor, completeModelAuditWatermark } from "./helpers/planner-decision.js";
import { closeCoverageGaps } from "./helpers/coverage-closure.js";
import { createPlannerAssignment, preparePlannerWorkbench } from "./helpers/planner.js";

const REPORTING_OPERATIONS = [
  "eb.finalization.seal",
  "eb.finalization.reopen",
  "eb.finalization.query",
  "eb.source.open",
  "eb.source.page",
  "eb.source.freeze",
  "eb.source.query",
  "eb.residual.disposition",
  "eb.residual.query",
] as const;
const reviewPolicyDigest = digest({ version: 1, maxItemsPerShard: 8, maxRedactedBytesPerShard: 262144, maxInputTokensPerShard: 66000, maxConcurrentShards: 2, promptTokens: 100, outputTokens: 100 });

async function prepareSuccessfulReview(f: Parameters<Parameters<typeof withEbAuthority>[0]>[0]) {
  const p = await preparePlannerWorkbench(f, 1, 1, { promptDigest: digest(PLANNER_SYSTEM) });
  const assignment = await createPlannerAssignment(f, p);
  const local = { ...f, engagementId: p.engagementId, host: p.host };
  const report = await prepareEbReport(local, { assignment });
  const evidence = await uploadEbArtifact(local, report.sessionId, "成功收敛后的可审核证据", report.host, { chunkBytes: 4 });
  let previousHash: string | null = null;
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    const appended = await local.dispatch("eb.history.append", local.host, { engagementId: p.engagementId, requestId: uuidv7(), sessionId: report.sessionId, branchId: "main", sequence, previousHash, event: { 内容: `审核历史${sequence}` } });
    previousHash = appended.hash;
  }
  const criteria = ["只访问回环目标"];
  const content = {
    ...report.content,
    checklistResults: criteria.map((_, index) => ({ itemId: `criterion:${index + 1}`, conclusion: "已验证", evidenceRefs: [evidence.content_ref] })),
    evidenceRefs: [{ ref: evidence.content_ref, hash: evidence.content_hash }],
  };
  const { reportBytesBase64: _reportBytes, ...reportFields } = content;
  const reportRequest = { ...reportFields, reportArtifactRef: report.artifact.content_ref, payloadHash: digest(content) };
  const accepted = await local.dispatch("eb.report.accept", report.host, reportRequest);
  const query = { engagementId: p.engagementId, reviewCaseId: String(accepted.reviewCaseId) };
  const frozen = await local.dispatch("eb.review.freeze", local.host, { ...query, requestId: uuidv7(), expectedSnapshotRevision: 0, sourceWatermark: content.historyWatermark });
  const snapshot = (await local.dispatch("eb.review.query", local.host, query)).currentSnapshot!;
  const authorization = await local.dispatch("eb.processing.authorize", f.operator, {
    engagementId: p.engagementId, requestId: uuidv7(), roles: ["reviewer"], sourceRefs: [evidence.content_ref],
    expiresAt: new Date(Date.now() + 600_000).toISOString(), budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" }, policyDigest: reviewPolicyDigest,
  });
  const input = {
    version: "eb.reviewer.execution/1", executionId: `reviewer:${uuidv7()}`, reviewCaseId: query.reviewCaseId,
    shardId: `${assignment.assignmentId}:r1:shard-1`, assignmentId: assignment.assignmentId, reviewerPrincipal: "独立审核员",
    snapshotRevision: frozen.snapshotRevision, snapshotHash: frozen.snapshotHash, reportRevision: accepted.reportRevision,
    sourceWatermark: content.historyWatermark.throughSequence, attemptId: report.execution.fence.attemptId,
    manifestHash: snapshot.taskManifestHash, policyDigest: reviewPolicyDigest, itemIds: ["criterion:1"],
    leaseExpiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
  const { requestDigest: _digest, ...intentBody } = input;
  input.requestDigest = digest(intentBody);
  const job = await local.dispatch("eb.job.enqueue", local.host, { engagementId: p.engagementId, requestId: `job:${input.executionId}`, kind: "review", input, inputDigest: digest(input), processingAuthorizationRef: authorization.processingAuthorizationRef, budget: { tokens: 100, bytes: 1000, costMicros: 100, currency: "USD" } });
  const execution = await local.dispatch("eb.job.claim", local.host, { engagementId: p.engagementId, jobId: job.jobId });
  const result = {
    version: 1, shardId: input.shardId, assignmentId: snapshot.assignmentId, reviewerPrincipal: input.reviewerPrincipal,
    reportRevision: snapshot.reportRevision, sourceWatermark: snapshot.historyWatermark.throughSequence,
    attemptId: snapshot.solverFence.attemptId, snapshotHash: snapshot.snapshotHash, manifestHash: snapshot.taskManifestHash,
    policyDigest: reviewPolicyDigest, items: [{ itemId: "criterion:1", verdict: "verified" as const }],
  };
  return { p, local, report, accepted, query, frozen, snapshot, input, execution, result };
}

test("最终化、来源与残余操作注册为当前严格合同", () => {
  for (const operation of REPORTING_OPERATIONS) {
    expect(operationContract(operation)).toMatchObject({
      operation,
      extension_contract_version: EZ_BUDDY_WORKBENCH_VERSION,
    });
  }
  expect(operationContract("eb.finalization.seal")).toMatchObject({ roles: ["host"], mutates_authority: true });
  expect(operationContract("eb.finalization.reopen")).toMatchObject({ roles: ["operator"], mutates_authority: true });
  expect(operationContract("eb.source.open")).toMatchObject({ roles: ["host"], mutates_authority: false });
  expect(operationContract("eb.source.page")).toMatchObject({ roles: ["host"], mutates_authority: false });
  expect(operationContract("eb.source.freeze")).toMatchObject({ roles: ["host"], mutates_authority: false });
  expect(operationContract("eb.residual.disposition")).toMatchObject({ roles: ["operator"], mutates_authority: true });
});

test("封板完整校验候选未知停止与残余后冻结来源", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready", { beforeTick: closeCoverageGaps });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const plannerStop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const baseIntent = {
      requestId: "封板请求:完整",
      expectedRevision: control.revision,
      engagementId: p.engagementId,
      executionGeneration: control.executionGeneration,
      scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision,
      candidateIntakeWatermark: 0,
      dispositionWatermark: 0,
      // 覆盖闭合占位分派已处置：残余清单摘要取真实预检值，才能走到后续的物理停止校验
      residualManifestDigest: String((await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration })).residualManifestDigest),
      plannerDecisionRef: receipt.decisionId,
    };

    const preflightRequest = { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration };
    const preflight = await f.dispatch("eb.finalization.preflight", p.host, preflightRequest);
    // 覆盖闭合：从未分派的单元已由零产物取消分派处置，预检只剩已处置残余、无阻断
    const residualDigestOf = (value: { residuals: Array<{ subjectId: string; dispositionStatus: string }> }) => digest(value.residuals.map(({ subjectId, dispositionStatus }) => ({ subjectId, dispositionStatus })));
    expect(preflight).toMatchObject({ plannerJobId: receipt.jobId, plannerDecisionRef: receipt.decisionId, scopeRevision: baseIntent.scopeRevision, taskManifestRevision: baseIntent.taskManifestRevision, residualManifestDigest: residualDigestOf(preflight), candidateIntakeWatermark: 0, dispositionWatermark: 0, blockers: [] });
    expect((preflight.residuals as Array<{ dispositionStatus: string }>).length).toBeGreaterThan(0);
    expect((preflight.residuals as Array<{ dispositionStatus: string }>).every(residual => residual.dispositionStatus === "accepted_with_limitations")).toBe(true);
    await expect(f.dispatch("eb.finalization.preflight", p.actor, preflightRequest)).rejects.toMatchObject({ code: "authorization_error" });
    await expect(f.dispatch("eb.finalization.preflight", p.host, { ...preflightRequest, expectedRevision: control.revision + 1 })).rejects.toMatchObject({ code: "stale_version" });

    await expect(f.dispatch("eb.finalization.seal", p.host, { ...baseIntent, plannerDecisionRef: "" })).rejects.toMatchObject({ code: "finalization_intent_required" });
    await f.driver.run("UPDATE eb_runtime_effects SET status='unknown' WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='stop'", p.engagementId, request.execution.fence.runId, request.execution.fence.attemptId);
    await expect(f.dispatch("eb.finalization.seal", p.host, baseIntent)).rejects.toMatchObject({ code: "physical_stop_unknown" });
    await f.driver.run("UPDATE eb_runtime_effects SET status='applied' WHERE engagement_id=? AND run_id=? AND attempt_id=? AND kind='stop'", p.engagementId, request.execution.fence.runId, request.execution.fence.attemptId);

    await f.driver.run(
      "INSERT INTO action_intents(action_id,run_id,generation,status,body,updated_at) VALUES(?,?,?,?,?,?)",
      "动作:残余", request.execution.fence.runId, request.execution.fence.generation, "unknown", JSON.stringify({ status: "unknown", host_id: p.host.id }), "2026-11-21T00:00:00.000Z",
    );
    await expect(f.dispatch("eb.finalization.seal", p.host, baseIntent)).rejects.toMatchObject({ code: "residual_incomplete" });

    const residual = await f.dispatch("eb.residual.disposition", f.operator, {
      requestId: "残余请求:动作", expectedRevision: control.revision, engagementId: p.engagementId,
      subjectId: "动作:残余", subjectRevision: digest({ status: "unknown", host_id: p.host.id }),
      kind: "action", evidenceRefs: [], reason: "历史动作无法复核，保留未知事实",
      limitations: ["不计入已验证结论"], approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
    });
    expect(residual).toMatchObject({ originalStatus: "unknown", dispositionStatus: "accepted_with_limitations" });
    const residualManifest = residualDigestOf(await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration }));
    const afterResidual = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const source = { ref: p.artifact.content_ref, hash: `sha256:${createHash("sha256").update(p.bytes).digest("hex")}`, watermark: p.artifact.version, visibility: "shared", assignmentId: null };
    await f.dispatch("eb.candidate.intake", p.host, {
      requestId: "候选请求:缺口", engagementId: p.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:缺口", sourceRefs: [source], sourceWatermark: p.artifact.version,
      createdAt: "2026-11-21T00:00:00.000Z", expiresAt: "2099-11-21T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:封板",
    });
    await expect(f.dispatch("eb.finalization.seal", p.host, { ...baseIntent, expectedRevision: afterResidual.revision, candidateIntakeWatermark: 1, dispositionWatermark: 0, residualManifestDigest: residualManifest })).rejects.toMatchObject({ code: "candidate_incomplete" });
    await f.dispatch("eb.candidate.dispose", f.operator, {
      requestId: "候选处置:缺口", engagementId: p.engagementId, candidateId: "候选:缺口", expectedRevision: 1,
      disposition: { kind: "excluded", reason: "补齐候选处置缺口", authorizationRef: "测试授权", limitationRef: "限制:缺口" },
    });
    for (let index = 1; index <= 401; index += 1) {
      await f.dispatch("eb.candidate.intake", p.host, {
        requestId: `候选请求:${index}`, engagementId: p.engagementId, executionGeneration: control.executionGeneration,
        candidateId: `候选:${index}`, sourceRefs: [source], sourceWatermark: p.artifact.version,
        createdAt: "2026-11-21T00:00:00.000Z", expiresAt: "2099-11-21T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:封板",
      });
      await f.dispatch("eb.candidate.dispose", f.operator, {
        requestId: `候选处置:${index}`, engagementId: p.engagementId, candidateId: `候选:${index}`, expectedRevision: 1,
        disposition: { kind: "excluded", reason: "测试用途，不进入结论", authorizationRef: "测试授权", limitationRef: "限制:测试" },
      });
    }
    const beforeSeal = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const intent = { ...baseIntent, expectedRevision: beforeSeal.revision, candidateIntakeWatermark: 402, dispositionWatermark: 402, residualManifestDigest: residualManifest };
    // 悬空执行花名册成员（queued/working/settling 的 Solver/Retester）在封板路径上硬阻断，而不只是 preflight 提示
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: "roster:seal-dangling", name: "solver-seal-ghost", roleKind: "solver", state: "queued",
      workGroupId: null, assignmentId: "01900000-0000-7000-8000-0000000000fe", currentNodeId: null, modelProfileRef: null,
    });
    await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict", message: "roster_dangling:solver-seal-ghost" });
    await f.dispatch("eb.roster.upsert", p.host, {
      engagementId: p.engagementId, requestId: "roster:seal-dangling-retired", name: "solver-seal-ghost", roleKind: "solver", state: "retired",
      workGroupId: null, assignmentId: "01900000-0000-7000-8000-0000000000fe", currentNodeId: null, modelProfileRef: null,
    });
    const sealed = await f.dispatch("eb.finalization.seal", p.host, intent);
    expect(sealed).toMatchObject({ phase: "source_set_frozen", launchGate: "closed", executionGeneration: control.executionGeneration });
    expect(String(sealed.sourceManifestDigest)).toMatch(/^sha256:/);

    const opened = await f.dispatch("eb.source.open", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration });
    const pages = [];
    let cursor: string | null = null;
    do {
      const page = await f.dispatch("eb.source.page", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId, cursor, limit: 2 });
      pages.push(page);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    expect(pages.at(-1)).toMatchObject({ complete: true, nextCursor: null });
    const frozen = await f.dispatch("eb.source.freeze", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId });
    expect(frozen.digest).toBe(sealed.sourceManifestDigest);
    const corruptCursor = (pages[0].nextCursor ?? "").replace(/^./, value => value === "A" ? "B" : "A");
    await expect(f.dispatch("eb.source.page", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId, cursor: corruptCursor, limit: 2 })).rejects.toMatchObject({ code: "invalid_cursor" });
    const skipCursorBody = JSON.parse(Buffer.from(pages[0].nextCursor ?? "", "base64url").toString("utf8")) as { scanned: number };
    skipCursorBody.scanned = opened.total - 200;
    const skipCursor = Buffer.from(JSON.stringify(skipCursorBody)).toString("base64url");
    await expect(f.dispatch("eb.source.page", p.host, { engagementId: p.engagementId, snapshotId: opened.snapshotId, cursor: skipCursor, limit: 200 })).rejects.toMatchObject({ code: "invalid_cursor" });

    await f.dispatch("eb.candidate.intake", p.host, {
      requestId: "候选请求:迟到", engagementId: p.engagementId, executionGeneration: control.executionGeneration,
      candidateId: "候选:迟到", sourceRefs: [source], sourceWatermark: p.artifact.version,
      createdAt: "2026-11-21T01:00:00.000Z", expiresAt: "2099-11-21T00:00:00.000Z", consumerKind: "planner", policyRevision: "候选策略:封板",
    });
    expect(await f.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration })).toMatchObject({ digest: sealed.sourceManifestDigest });
    const late = await f.dispatch("eb.candidate.barrier", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration, expectedIntakeWatermark: 403 });
    expect(late).toMatchObject({ count: 403, unresolvedCount: 1 });

    const reopened = await f.dispatch("eb.finalization.reopen", f.operator, {
      requestId: "重开请求:一", expectedRevision: beforeSeal.revision + 1, engagementId: p.engagementId,
      reason: "需要追加授权测试", scopeRevision: request.decision.scopeRevision,
    });
    expect(reopened).toMatchObject({ phase: "reopened", launchGate: "closed", executionGeneration: control.executionGeneration + 1 });
    expect(await f.dispatch("eb.finalization.query", p.host, { engagementId: p.engagementId })).toMatchObject({ executionGeneration: control.executionGeneration + 1, historicalSourceManifestDigest: sealed.sourceManifestDigest });
    expect(await f.driver.get("SELECT COUNT(*) AS count FROM eb_source_manifests")).toEqual({ count: 1 });
  });
}, 60_000);

test("来源分页合同允许字符串状态水位", () => {
  expect(() => validateContract("ebSourcePage", {
    snapshotId: "019a0000-0000-7000-8000-000000000004",
    sourceReadSeq: 10,
    entries: [],
    nextCursor: null,
    complete: true,
    incomplete: false,
    authorityReadSeq: 10,
    executionReadSeq: 3,
    artifactCatalogWatermark: 4,
    artifactIndexWatermark: 4,
    historyDurableWatermark: 5,
    historySidecarStatus: "complete",
    historyIndexStatus: "complete",
  })).not.toThrow();
});

test("资产重写清空当前范围计划指针后旧意图不能封板", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready", { beforeTick: closeCoverageGaps });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const product = await p.query();
    await p.call("eb.asset.put", { requestId: uuidv7(), expectedRevision: product.revision, assets: [{ kind: "url", canonicalTarget: "http://127.0.0.1/", tags: [] }] });
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    await expect(f.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:旧指针", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: digest([]), plannerDecisionRef: receipt.decisionId,
    })).rejects.toMatchObject({ code: "stale_version" });
  });
}, 60_000);

test("封板要求没有排队运行Job、活动执行或待重试，终态失败不再阻断", async () => {
  await withEbAuthority(async f => {
    const { p, request } = await prepareDecision(f, "seal_ready", { beforeTick: closeCoverageGaps });
    const receipt = await f.dispatch("eb.planner.commit", p.host, request);
    const local = { ...f, engagementId: p.engagementId, host: p.host };
    const stop = await claimEbStop(local, { execution: request.execution });
    await ackEbEffect(local, stop.target, stop.claim);
    const control = await f.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const intent = {
      requestId: "封板请求:任务收敛", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: request.decision.scopeRevision,
      taskManifestRevision: request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: String((await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration })).residualManifestDigest), plannerDecisionRef: receipt.decisionId,
    };
    for (const status of ["queued", "running"]) {
      await f.driver.run("UPDATE eb_jobs SET status=? WHERE job_id=?", status, request.execution.jobId);
      await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict" });
    }
    await f.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=?", request.execution.jobId);
    await f.driver.run("UPDATE eb_jobs SET active_run_ref=? WHERE job_id=?", request.execution.fence.runId, request.execution.jobId);
    await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict" });
    await f.driver.run("UPDATE eb_jobs SET active_run_ref=NULL WHERE job_id=?", request.execution.jobId);
    await f.driver.run("INSERT INTO eb_planner_retries(engagement_id,root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at) VALUES(?,?,NULL,1,?,?)", p.engagementId, request.execution.jobId, new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
    await expect(f.dispatch("eb.finalization.seal", p.host, intent)).rejects.toMatchObject({ code: "conflict" });
    await f.driver.run("DELETE FROM eb_planner_retries WHERE engagement_id=? AND root_job_id=?", p.engagementId, request.execution.jobId);
    // 早于已提交 seal_ready 规划任务的历史语义重试记录（已被更新语义取代）不得永久阻断封板。
    const earlierJobId = uuidv7();
    await f.driver.run(
      "INSERT INTO eb_jobs(rowid,job_id,engagement_id,work_item_id,kind,input_digest,input_body,active_run_ref,next_attempt_at,result_ref,budget_body,status,tenant_id) SELECT (SELECT MIN(rowid)-1 FROM eb_jobs WHERE engagement_id=eb_jobs.engagement_id), ?, engagement_id, ?, 'planner', input_digest, input_body, NULL, NULL, NULL, budget_body, 'failed', tenant_id FROM eb_jobs WHERE job_id=?",
      earlierJobId, uuidv7(), request.execution.jobId,
    );
    await f.driver.run("INSERT INTO eb_planner_retries(engagement_id,root_job_id,successor_job_id,retry_ordinal,failed_at,next_attempt_at) VALUES(?,?,NULL,1,?,?)", p.engagementId, earlierJobId, new Date().toISOString(), new Date(Date.now() + 60000).toISOString());
    const preflightSuperseded = await f.dispatch("eb.finalization.preflight", p.host, { engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration });
    expect((preflightSuperseded.blockers as string[]).some(b => b.startsWith("planner_retry:"))).toBe(false);
    // 业务重试吸收后的终态失败/取消任务在域状态收敛时不得阻断封板。
    for (const status of ["failed", "cancelled"]) {
      await f.driver.run("UPDATE eb_jobs SET status=? WHERE job_id=?", status, request.execution.jobId);
      expect(await f.dispatch("eb.finalization.seal", p.host, intent)).toMatchObject({ phase: "source_set_frozen", launchGate: "closed" });
      await f.driver.run("UPDATE eb_jobs SET status='completed' WHERE job_id=?", request.execution.jobId);
    }
  });
}, 60_000);

test("成功Solver final与Reviewer Job自然清空执行指针后可以封板", async () => {
  await withEbAuthority(async f => {
    const ready = await prepareSuccessfulReview(f);
    const { p, local, report, accepted, query, frozen, snapshot, input, execution, result } = ready;
    await local.dispatch("eb.review.execution.begin", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, execution });
    await local.dispatch("eb.review.execution.result", local.host, { engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, expectedRevision: 0, result });
    const reviewerStop = await claimEbStop(local, { execution });
    await ackEbEffect(local, reviewerStop.target, reviewerStop.claim);

    const manager = await currentEbManager(local);
    const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
    const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
    const proof = await physicalProof(local);
    await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", { ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof }));
    const assignment = await local.dispatch("eb.assignment.query", local.host, { engagementId: p.engagementId, assignmentId: snapshot.assignmentId });
    const decision = { version: 1, decisionId: uuidv7(), revision: 1, kind: "stop" as const, assignmentId: snapshot.assignmentId, reviewCaseId: query.reviewCaseId, snapshotHash: frozen.snapshotHash, reason: "审核通过并停止旧执行" };
    await local.dispatch("eb.assignment.decision.apply", local.host, {
      engagementId: p.engagementId, requestId: uuidv7(), expectedAssignmentRevision: assignment.revision, decision,
      physicalStop: { assignmentId: snapshot.assignmentId, decisionId: decision.decisionId, runId: snapshot.solverFence.runId, attemptId: snapshot.solverFence.attemptId, generation: snapshot.solverFence.generation, managerEpoch: snapshot.solverFence.managerEpoch, ...proof.observation },
    });

    const planner = await prepareDecisionFor(f, p, "seal_ready");
    const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
    const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);
    await completeModelAuditWatermark(f, p);
    const control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:成功任务收敛", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: planner.request.decision.scopeRevision,
      taskManifestRevision: planner.request.decision.planRevision, candidateIntakeWatermark: 0, dispositionWatermark: 0,
      residualManifestDigest: digest([]), plannerDecisionRef: plannerReceipt.decisionId,
    });
    expect(sealed).toMatchObject({ phase: "source_set_frozen", launchGate: "closed" });
    expect(await f.driver.get("SELECT active_run_ref FROM eb_jobs WHERE job_id=?", report.execution.jobId)).toEqual({ active_run_ref: null });
    expect(await f.driver.get("SELECT active_run_ref FROM eb_jobs WHERE job_id=?", execution.jobId)).toEqual({ active_run_ref: null });
  });
}, 60_000);

test("manual_review unknown Reviewer 残余处置后可封板且封板来源清单排除未审核 review/report", async () => {
  await withEbAuthority(async f => {
    const ready = await prepareSuccessfulReview(f);
    const { p, local, report, accepted, query, snapshot, input, execution } = ready;
    const begun = await local.dispatch("eb.review.execution.begin", local.host, {
      engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId, execution,
    });
    await local.dispatch("eb.review.execution.unknown", local.host, {
      engagementId: p.engagementId, requestId: uuidv7(), executionId: input.executionId,
      expectedRevision: begun.revision, reason: "Reviewer 输出缺少 JSON",
    });
    const reviewerStop = await claimEbStop(local, { execution });
    await local.dispatch("eb.execution.reconcile", local.host, signEbPhysical("eb.execution.reconcile", {
      ...await currentEbManager(local),
      requestId: uuidv7(),
      fence: execution.fence,
      effectId: reviewerStop.target.effectId,
      claimRef: reviewerStop.claim.claimRef,
      observation: await physicalProof(local, { state: "unbound" }, "absent"),
      outcome: "cancelled",
    }));
    const manager = await currentEbManager(local);
    const solverTarget = { ...manager, effectId: String(accepted.stopEffectId), runId: report.execution.fence.runId, kind: "stop" as const, fence: report.execution.fence };
    const solverClaim = await local.dispatch("eb.effect.claim", local.host, { ...solverTarget, requestId: uuidv7() });
    const proof = await physicalProof(local);
    await local.dispatch("eb.effect.ack", local.host, signEbPhysical("eb.effect.ack", {
      ...solverTarget, requestId: uuidv7(), claimRef: solverClaim.claimRef, physicalIdentity: { state: "unbound" }, status: "applied" as const, proof,
    }));

    const planner = await prepareDecisionFor(f, p, "seal_ready");
    const plannerReceipt = await local.dispatch("eb.planner.commit", p.host, planner.request);
    const plannerStop = await claimEbStop(local, { execution: planner.request.execution });
    await ackEbEffect(local, plannerStop.target, plannerStop.claim);

    let control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preBefore = await local.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration,
    });
    expect(preBefore.blockers.some((b: string) => b.includes(`独立审核执行尚未收敛：${input.executionId}`))).toBe(true);

    for (const residual of preBefore.residuals.filter((x: { kind: string; dispositionStatus: string }) => x.kind === "terminal" && x.dispositionStatus === "not_disposed")) {
      control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
      await local.dispatch("eb.residual.disposition", f.operator, {
        engagementId: p.engagementId, requestId: uuidv7(), expectedRevision: control.revision,
        kind: residual.kind, subjectId: residual.subjectId, subjectRevision: residual.subjectRevision,
        reason: "Reviewer 输出无效进入 manual_review，操作员保留限制披露",
        evidenceRefs: [snapshot.reportArtifactRef],
        limitations: ["该分派未经完整独立审核，不纳入已验证主体"],
        approvedPolicyDigest: String(p.scope.scope.digest), expiresAt: null,
      });
    }

    await completeModelAuditWatermark(f, p);
    control = await local.dispatch("eb.authority.query", p.host, { engagementId: p.engagementId });
    const preAfter = await local.dispatch("eb.finalization.preflight", p.host, {
      engagementId: p.engagementId, expectedRevision: control.revision, executionGeneration: control.executionGeneration,
    });
    expect(preAfter.blockers).toEqual([]);

    const sealed = await local.dispatch("eb.finalization.seal", p.host, {
      requestId: "封板请求:manual_review残余处置", expectedRevision: control.revision, engagementId: p.engagementId,
      executionGeneration: control.executionGeneration, scopeRevision: planner.request.decision.scopeRevision,
      taskManifestRevision: planner.request.decision.planRevision,
      candidateIntakeWatermark: preAfter.candidateIntakeWatermark,
      dispositionWatermark: preAfter.dispositionWatermark,
      residualManifestDigest: preAfter.residualManifestDigest,
      plannerDecisionRef: plannerReceipt.decisionId,
    });
    expect(sealed).toMatchObject({ phase: "source_set_frozen", launchGate: "closed" });

    const source = await local.dispatch("eb.source.query", p.host, { engagementId: p.engagementId, executionGeneration: control.executionGeneration });
    const reviewEntry = source.entries.find((e: { kind: string; sourceId: string }) => e.kind === "review" && e.sourceId === query.reviewCaseId);
    const reportEntry = source.entries.find((e: { kind: string; sourceId: string }) => e.kind === "report" && e.sourceId === `${snapshot.reportId}@${snapshot.reportRevision}`);
    expect(reviewEntry?.inclusion).toBe("excluded");
    expect(reportEntry?.inclusion).toBe("excluded");
  });
}, 60_000);
